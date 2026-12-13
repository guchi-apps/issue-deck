#!/usr/bin/env bash
# リリースの統合検証（`run-release-verify.sh`）が残す検証証跡と、全体レビュー（`run-release-review.sh`）への
# 受け渡し（#4616）。
#
# 全体レビューのAIは読み取り専用で、依存関係もテスト環境も持たない。テストの実行をAIへ丸投げせず、
# 検証ランナーが設定済みコマンドを実行した結果をここへ残し、レビューはそれを読むだけにする。
#
# - 証跡は対象（リポジトリ・PR・base SHA・head SHA）ごとのファイルで、**base/headが完全に一致するものだけ**
#   読む。候補が更新された・mainが進んだときは別ファイルになり、旧証跡は再利用されない。
# - 証跡は統合状態（main base + release head）のもの。**head単体の合格ではなく、代用もしない。**
# - 失敗の種別（failureKind）は観測した事実だけで決める。決められなければ test_failed にせず unknown。

# evidence_file <owner/repo> <PR番号> <base SHA> <head SHA>
evidence_file() {
  local full_name="$1" pr="$2" base="$3" head="$4"
  local root="${ISSUE_DECK_RELEASE_EVIDENCE_ROOT:-${TMPDIR:-/tmp}/issue-deck-release-evidence}"
  printf '%s/%s-%s-%s-%s.json' "$root" "${full_name//\//_}" "$pr" "${base:0:12}" "${head:0:12}"
}

# evidence_fingerprint <owner/repo> <PR番号> <base SHA> <head SHA>: 対象に一致する証跡の「状態の指紋」を標準出力へ（#4632）
# 結果の状態・終了時刻・実行済み工程数を並べた文字列。全体レビューが保存したバッチ結果を、証跡の更新（running→passedなど）の
# あとに再利用してよいかの判定に使う。**対象のbase/headが一致する証跡が無い・読めないときは何も出さない**（空＝取得不能は
# 呼び出し側が「再利用せず再評価する」側へ倒す）
evidence_fingerprint() {
  local file
  file="$(evidence_file "$@")"
  [[ -s "$file" ]] || return 0
  jq -r --arg base "$3" --arg head "$4" \
    'select(.baseSha == $base and .headSha == $head) | "\(.outcome.state // "")|\(.finishedAt // "")|\((.steps // []) | length)"' \
    "$file" 2>/dev/null || true
}

# evidence_redact: 標準入力の機密を伏せて標準出力へ。失敗ログを証跡へ保存する前・AIのプロンプトへ渡す前に必ず通す（#4629）
#
# 既知の形式の列挙だけに頼らず、**構造**で伏せる:
#   - 名前に機密語（token・secret・password・key・auth・cred・cookie…）を含む「名前: 値」「名前=値」
#     （ヘッダー・環境変数・JSON・YAML・URLクエリ・引用符つき・ハイフンつきの名前、空白を含む値を含む）
#   - `X-*`ヘッダー（未知のベンダーの独自ヘッダーも）／`--password x`のようなCLI引数／12文字以上の値を持つ大文字の環境変数代入
#   - 秘密鍵ブロック・Bearer/Basic・URLの認証部・DB接続文字列・既知のトークン接頭辞・`op://`参照
# 伏せすぎる側に倒す（テスト出力の`key: …`なども伏せ得る）。冪等で、二重に通しても壊れない。
# 配布条件のマーカー: evidence_redact_v2（サブPCのpollerはこの関数があるチェックアウトだけ統合検証・全体レビューを受ける）
evidence_redact() {
  local s='token|tkn|secret|passwor?d|passphrase|phrase|pwd|[_-]pass|pass[_-]|key|auth|cred|cookie|signature|dsn|bearer|jwt|otp|session[-_]?id|[_-]sid|sid[_-]|database[-_]?url|connection[-_]?string'
  local q='("([^"\\]|\\.)*"|'"'"'([^'"'"'\\]|\\.)*'"'"')'
  evidence_redact_key_blocks | sed -E \
    -e 's#^-----END [A-Z ]*PRIVATE KEY-----$#[秘密鍵を除去]#' \
    -e 's/(Bearer|Basic)[[:space:]]+[A-Za-z0-9._~+\/=-]{8,}/\1 [除去]/Ig' \
    -e 's#op://[^[:space:]]+#op://[除去]#g' \
    -e 's#([A-Za-z][A-Za-z0-9+.-]*://)[^[:space:]/@:]+(:[^[:space:]/@]*)?@#\1[除去]@#Ig' \
    -e 's#((postgres(ql)?|mysql|mongodb(\+srv)?|redis|amqp)://)[^[:space:]]+#\1[除去]#Ig' \
    -e 's/(^|[^A-Za-z0-9])(gh[pousr]_|github_pat_|sk-ant-|sk-|sk_live_|sk_test_|xox[abprs]-|AKIA|AIza|eyJ)[A-Za-z0-9_.-]{8,}/\1[トークンを除去]/g' \
    -e "s/([\"']?)([A-Za-z0-9_-]*($s)[A-Za-z0-9_-]*)([\"']?)([[:space:]]*[:=][[:space:]]*)$q/\1\2\4\5\"[除去]\"/Ig" \
    -e "s/([\"']?)([A-Za-z0-9_-]*($s)[A-Za-z0-9_-]*)([\"']?)([[:space:]]*:[[:space:]]*)[^\"'[:space:]].*/\1\2\4\5[除去]/Ig" \
    -e "s/([\"']?)([A-Za-z0-9_-]*($s)[A-Za-z0-9_-]*)([\"']?)([[:space:]]*=[[:space:]]*)[^\"'[:space:]&][^&[:space:]]*/\1\2\4\5[除去]/Ig" \
    -e "s/(^|[[:space:]\"'])(x-[A-Za-z0-9-]+)([[:space:]]*:[[:space:]]*)[^\"'[:space:]].*/\1\2\3[除去]/Ig" \
    -e "s/(--?[A-Za-z0-9_-]*($s)[A-Za-z0-9_-]*)[[:space:]]+[^[:space:]=:[-][^[:space:]]*/\1 [除去]/Ig" \
    -e 's/([A-Z][A-Z0-9_]{2,}=)[^[:space:]]{12,}/\1[除去]/g' |
    evidence_redact_shape
}

# 秘密鍵ブロックを伏せる（#6330）。sedの行範囲は終了行を開始行の次の行から探すので、1行に収まる鍵
# （改行を`\n`で表した値など）やBEGINだけの出力で、末尾まで全行が消えていた。
#   - 1行にBEGINとENDがあれば、その範囲だけを伏せる
#   - ENDが後の行にあれば、そこまでの行をすべて落とす（行頭にログの接頭辞があっても残さない）
#   - ENDが無ければ、BEGINより後に続く鍵本文らしい行だけを落とし、そうでない行から先は残す
# mawkに無い`{n,}`は使わない
evidence_redact_key_blocks() {
  LC_ALL=C awk '
    function keyish(s,   t, n, i, part) {
      t = s
      gsub(/^[[:space:]"]+|[[:space:]",]+$/, "", t)
      if (t == "" || t ~ /^(Proc-Type|DEK-Info|Version|Comment):/) return 1
      if (length(t) >= 16 && t ~ /^[A-Za-z0-9+\/=]+$/) return 1
      n = split(s, part, /[^A-Za-z0-9+\/=]+/)
      for (i = 1; i <= n; i++) if (length(part[i]) >= 40) return 1
      return 0
    }
    function scan(line,   out, rest) {
      out = ""
      while (match(line, begin_re)) {
        out = out substr(line, 1, RSTART - 1) mark
        rest = substr(line, RSTART + RLENGTH)
        if (!match(rest, end_re)) { print out; open_block = 1; return }
        line = substr(rest, RSTART + RLENGTH)
      }
      print out line
    }
    function flush_unterminated(   i, body) {
      body = 1
      for (i = 1; i <= held; i++) {
        if (body && keyish(buf[i])) continue
        body = 0
        print buf[i]
      }
      held = 0
      open_block = 0
    }
    BEGIN {
      begin_re = "-----BEGIN [A-Z ]*PRIVATE KEY-----"
      end_re = "-----END [A-Z ]*PRIVATE KEY-----"
      mark = "[秘密鍵を除去]"
    }
    open_block {
      b = match($0, begin_re) ? RSTART : 0
      if (match($0, end_re) && (b == 0 || RSTART < b)) {
        rest = substr($0, RSTART + RLENGTH)
        held = 0
        open_block = 0
        if (rest != "") scan(rest)
        next
      }
      if (b == 0) { buf[++held] = $0; next }
      flush_unterminated()
    }
    { scan($0) }
    END { if (open_block) flush_unterminated() }
  '
}

# 名前に頼らない最後の砦: 大文字・小文字・数字をすべて含む32文字以上の不透明な値（API鍵・トークン）を伏せる。
# 小文字だけの16進（コミットSHA）やパス（/ . を含む）は対象外。perlが無ければ素通し（上の構造ルールは効く）
evidence_redact_shape() {
  if command -v perl >/dev/null 2>&1; then
    perl -pe 's/^(?=[A-Za-z0-9+\/]*[A-Z])(?=[A-Za-z0-9+\/]*[a-z])[A-Za-z0-9+\/]{40,}={0,2}$/[鍵本文を除去]/; s/(?<![A-Za-z0-9_\/.-])(?=[A-Za-z0-9_-]{32,}(?![A-Za-z0-9_\/.-]))(?=[A-Za-z0-9_-]*[A-Z])(?=[A-Za-z0-9_-]*[a-z])(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]+/[長い値を除去]/g'
  else
    cat
  fi
}

# evidence_classify_step <コマンド> <終了コード> [出力ファイル]: 失敗の種別を標準出力へ
#   dependency_install_failed / setup_missing / timeout / test_failed
# 出力ファイルがあれば、接続不達・コマンド無しの文言（環境の不足）を`test_failed`にせず`setup_missing`へ寄せる（#5561）
evidence_classify_step() {
  local command="$1" code="$2" output_file="${3:-}"
  case "$code" in
    124 | 137) printf 'timeout'; return ;;
    126 | 127) printf 'setup_missing'; return ;;
  esac
  if [[ "$command" =~ (^|[[:space:]\&\;])(pnpm|npm|yarn|bun)[[:space:]]+(install|ci|i)([[:space:]]|$) ||
    "$command" =~ pip[[:space:]]+install ]]; then
    printf 'dependency_install_failed'
    return
  fi
  if [[ -n "$output_file" && -r "$output_file" ]] &&
    tail -n 200 "$output_file" | tr -d '\000' |
      grep -Eq "P1001|Can't reach database server|ECONNREFUSED|command not found|Connection refused"; then
    printf 'setup_missing'
    return
  fi
  printf 'test_failed'
}

# evidence_init <owner/repo> <PR番号> <base SHA> <head SHA>: 空の証跡を作る（前回の同名ファイルは捨てる）
evidence_init() {
  local file
  file="$(evidence_file "$@")"
  mkdir -p "$(dirname "$file")"
  jq -nc --arg repo "$1" --argjson pr "$2" --arg base "$3" --arg head "$4" \
    --arg at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
    '{repository: $repo, prNumber: $pr, baseSha: $base, headSha: $head, mode: "integration",
      integrationTarget: ("main " + $base[0:7] + " + release head " + $head[0:7]),
      headOnly: "未実施（統合状態の結果で代用しない）",
      startedAt: $at, steps: [], outcome: {state: "running"}}' >"$file"
}

# evidence_add_step <証跡ファイル> <コマンド> <passed|failed> <終了コード> <種別または空> <ログ末尾ファイル>
evidence_add_step() {
  local file="$1" command="$2" status="$3" code="$4" kind="$5" log_file="${6:-}" tail_text="" tmp
  [[ -f "$file" ]] || return 0
  [[ "$status" == "failed" && -s "$log_file" ]] && tail_text="$(tail -n 20 "$log_file" | tr -d '\000' | evidence_redact | tail -c 2000)"
  tmp="$(mktemp)"
  jq -c --arg command "$command" --arg status "$status" --argjson code "$code" --arg kind "$kind" \
    --arg tail "$tail_text" --arg at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
    '.steps += [{command: $command, status: $status, exitCode: $code, finishedAt: $at}
      + (if $kind == "" then {} else {failureKind: $kind} end)
      + (if $tail == "" then {} else {logTail: $tail} end)]' "$file" >"$tmp" && mv "$tmp" "$file" || rm -f "$tmp"
}

# evidence_finish <証跡ファイル> <passed|failed|needs_check> <failureKindまたは空> <詳細>
evidence_finish() {
  local file="$1" state="$2" kind="$3" detail="${4:-}" tmp
  [[ -f "$file" ]] || return 0
  tmp="$(mktemp)"
  jq -c --arg state "$state" --arg kind "$kind" --arg detail "$detail" --arg at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
    '.finishedAt = $at | .outcome = {state: $state}
      + (if $kind == "" then {} else {failureKind: $kind} end)
      + (if $detail == "" then {} else {detail: $detail} end)' "$file" >"$tmp" && mv "$tmp" "$file" || rm -f "$tmp"
}

# evidence_prompt_text <owner/repo> <PR番号> <base SHA> <head SHA>
# レビューのプロンプトへ入れる「検証証跡」の節を標準出力へ。対象が一致する証跡が無ければ未実施として書く
evidence_prompt_text() {
  local file
  file="$(evidence_file "$@")"
  printf '## 検証証跡（テスト・型検査・ビルド）\n\n'
  printf '**あなたはテスト・型検査・ビルドを実行しません**（依存関係とテスト環境が無い読み取り専用の環境です）。実行結果は検証ランナーが取得した次の証跡だけを根拠にしてください。\n\n'
  if [[ ! -s "$file" ]] || ! jq -e --arg base "$3" --arg head "$4" '.baseSha == $base and .headSha == $head' "$file" >/dev/null 2>&1; then
    printf '現在の対象（base %s / head %s）に一致する検証証跡は**まだありません**（統合検証が未実施・実行中・または記録に失敗）。\n\n' "${3:0:7}" "${4:0:7}"
    printf '**これは「テストに失敗した」でも「コードに不具合がある」でもありません。** テストを実行できなかったことを理由に、コードへの止める指摘を出さないでください。実行結果が必要な確認項目は`unconfirmed`にし、`unverifiedScope`に「統合検証の結果待ち」と書きます。\n'
    return 0
  fi
  jq -r '
    "- 対象: \(.repository) PR #\(.prNumber)\n- base（main）: \(.baseSha)\n- head（リリース）: \(.headSha)\n- 検証した状態: **\(.integrationTarget)**（統合状態）\n- head単体: \(.headOnly)\n- 開始: \(.startedAt)\(if .finishedAt then "・終了: \(.finishedAt)" else "" end)",
    "- 結果: **\(.outcome.state)**\(if .outcome.failureKind then "（種別: \(.outcome.failureKind)）" else "" end)\(if .outcome.detail then " — \(.outcome.detail)" else "" end)",
    "",
    "### 実行したコマンド",
    (if (.steps | length) == 0 then "（まだ実行したコマンドはありません）" else (.steps[] | "- `\(.command)` → \(.status)（終了コード \(.exitCode)・\(.finishedAt)）\(if .failureKind then "［\(.failureKind)］" else "" end)\(if .logTail then "\n```\n\(.logTail)\n```" else "" end)") end)
  ' "$file" | evidence_redact
  printf '\n種別の意味: `merge_conflict`＝統合時の競合／`dependency_install_failed`＝依存関係の取得失敗／`setup_missing`＝コマンドや設定が無い／`timeout`＝時間切れ／`test_failed`＝テスト・型検査・ビルドの不合格。**取得失敗・設定不足・時間切れは、コードの不具合の根拠にしません。** `running`は検証がまだ終わっていないことを表し、合格とは扱いません。\n'
}
