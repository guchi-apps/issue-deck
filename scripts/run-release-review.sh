#!/usr/bin/env bash
# リリースPR（base=main・head=release-main/v*）の差分全体のAIレビュー（#4238・#4212）。
#
# 呼ぶのはサブPCのpoller。DispatchJob（`RELEASE_REVIEW`）を取ったpollerが、tmuxの中で起動する。
# `base...head`の差分全体を読み取り専用のAI（担当はサーバー設定で決まり、`claude`か`codex`）へ渡し、
# 指摘・影響PR・影響ファイルを`/api/dispatch/report`の`releaseReview`として報告する。
#
#   scripts/run-release-review.sh --run <owner> <repo> <PR番号> <base SHA> <head SHA> <ジョブID> <agent> <claudeモデル> <codexモデル>
#
# **差分が大きいときはバッチに分けて順に確認し、最後にバッチをまたぐ相互作用を確認する**（#4615）。
# 入力へ載せた数（`inputFiles`）と、根拠つきで確認した実績（`fileReviews`）は別に報告する。
# サーバーは実績から確認済みの件数を数え、足りなければ「未確認範囲あり」として準備完了にしない。
# バッチの結果は`*.batches`へ保存し、完走後も残す（#4767）。同じbase・headの再実行は、中断・実行予算で残ったバッチを
# 続きから確認し、証跡に依存する結果だけを証跡の更新後にやり直す（確認済みのバッチは再利用する）。
# **担当・モデルが保存時と違う再実行は、保存を捨てて最初から確認する**（#5762。記録のモデルと実際の確認がずれないように）。
# **バッチは上限つきで並列に確認する**（#4769）。1本でも失敗したら新しいバッチは起動せず、実行中のものの完了を待って
# 結果を保存してから失敗を報告する（再実行は失敗したバッチから続ける）。
# **前回から差分が変わっていないファイルは、headをまたいで前回の確認を引き継ぎ、AIへ渡さない**（#5954）。
# 確認項目は前回の結果と合わせて相互作用の確認がリリース全体として判定する（`docs/multi-agent/release-verification.md`）。
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/lib/local-repo-resolve.sh
source "$SCRIPT_DIR/lib/local-repo-resolve.sh"
# shellcheck source=scripts/lib/clone-lock.sh
source "$SCRIPT_DIR/lib/clone-lock.sh"
# shellcheck source=scripts/lib/review-usage.sh
source "$SCRIPT_DIR/lib/review-usage.sh"
# shellcheck source=scripts/lib/release-progress.sh
source "$SCRIPT_DIR/lib/release-progress.sh"
# shellcheck source=scripts/lib/agent-cli.sh
source "$SCRIPT_DIR/lib/agent-cli.sh"
# shellcheck source=scripts/lib/release-evidence.sh
source "$SCRIPT_DIR/lib/release-evidence.sh"

WORK_ROOT="${ISSUE_DECK_RELEASE_REVIEW_ROOT:-${TMPDIR:-/tmp}/issue-deck-release-review}"
TIMEOUT_SECONDS="${ISSUE_DECK_RELEASE_REVIEW_TIMEOUT_SECONDS:-1800}"
HEARTBEAT_SECONDS="${ISSUE_DECK_RELEASE_REVIEW_HEARTBEAT_SECONDS:-60}"
# 1バッチのプロンプトへ入れる差分の上限（文字数）。超えた分は次のバッチへ送る。1ファイルが超えるときは分割する
# 1回の起動で実行するバッチ数の上限（実行予算）。残りは保存して、再実行が続きから確認する（#4615）
# 既定は100,000文字（#5702）。300,000文字・50ファイルの回はCodexが31〜50ファイルを読み切れず、指摘ゼロのまま未確認で止まりやすかった
DIFF_BUDGET_BYTES="${ISSUE_DECK_RELEASE_REVIEW_DIFF_BUDGET_BYTES:-100000}"
MAX_BATCHES_PER_RUN="${ISSUE_DECK_RELEASE_REVIEW_MAX_BATCHES_PER_RUN:-8}"
# 1バッチへ載せるファイル数の上限（#5597）。小さい変更が多いとバイト数だけでは1バッチのファイル数が膨らみ、AIが
# ファイル別の確認実績（`fileReviews`）を省略しやすいため、バイト数に加えてファイル数でも区切る
# 既定は15ファイル（#5702。旧既定50）
MAX_FILES_PER_BATCH="${ISSUE_DECK_RELEASE_REVIEW_MAX_FILES_PER_BATCH:-15}"
[[ "$MAX_FILES_PER_BATCH" =~ ^[0-9]+$ ]] && ((MAX_FILES_PER_BATCH >= 1)) || MAX_FILES_PER_BATCH=15
# Codexの推論の深さ（#5702）。指定しないと`reasoning effort: none`で走り、差分を読み切る前に打ち切っていた。
# バッチ・相互作用の確認・補完のすべて（`run_agent`）に効く。`default`は指定しない（CLIの既定に任せる）。Claudeには効かない
CODEX_REASONING_EFFORT="${ISSUE_DECK_RELEASE_REVIEW_CODEX_REASONING_EFFORT:-high}"
case "$CODEX_REASONING_EFFORT" in default | low | medium | high | xhigh) ;; *) CODEX_REASONING_EFFORT=high ;; esac
# 本体（バッチ）のClaudeの推論の深さ（`claude --effort`。#5957）。空（既定）は指定しない（CLIの既定に任せる）。
# low|medium|high|xhigh|max。不正値は指定しない
CLAUDE_EFFORT="${ISSUE_DECK_RELEASE_REVIEW_CLAUDE_EFFORT:-}"
case "$CLAUDE_EFFORT" in "" | low | medium | high | xhigh | max) ;; *) CLAUDE_EFFORT="" ;; esac
# 時間切れ（終了コード124・137）で失敗したバッチを、同じ持ち時間で1回だけやり直すか（#5709。1でやり直す・0でやり直さない）。
# 普段は数分で終わるバッチが1回だけ30分を使い切ることがあり（RC-97。同じ候補の1つ前のheadは2分で完了）、一過性の停滞を救う。
# Codexはやり直しの回だけ推論の深さを1段下げる（`lower_reasoning_effort`）。持ち時間は延ばさない（固まった回は延ばしても終わらない）
TIMEOUT_RETRY="${ISSUE_DECK_RELEASE_REVIEW_TIMEOUT_RETRY:-1}"
# 保存（`*.batches`）の掃除。3日より古いものに加え、新しい順にこの件数を超えた分を消す（ディスクを使い切らない。#4767）
KEEP_BATCH_DIRS="${ISSUE_DECK_RELEASE_REVIEW_KEEP_BATCH_DIRS:-20}"
# 実行結果（テスト・型検査・ビルド）の証跡を指す文言。`src/lib/release-review-reevaluation.ts`の`EVIDENCE_TEXT`と揃える
EVIDENCE_TEXT_PATTERN='統合検証|検証結果|検証証跡|証跡|実行結果|テスト|型検査|ビルド|running|連携先|資料未取得|権限不足|通信失敗|実設定不足|資料にありません|固定SHA|適用手順|デプロイ設定'
# 実行ホスト（サブPCのpoller）の稼働状態を指す文言（#4799）。`src/lib/release-review-reevaluation.ts`の`HOST_TEXT`と揃える
HOST_TEXT_PATTERN='poller|ポーラー|DeskMini|再起動|実機|起動時|実行ホスト|稼働コミット|host_compat'
# 同時に確認するバッチ数の上限（#4769）。1で従来どおり1本ずつ。相互作用の確認・実績の補完は全バッチの後に1本だけ走る
PARALLEL="${ISSUE_DECK_RELEASE_REVIEW_PARALLEL:-3}"
# AI 1回の呼び出しのターン数の上限（claudeの`--max-turns`。#4769）。0で上限なし。上限に達すると診断は`turn_limit`になる。
# Codex CLIの`exec`にはターン数を指定する引数が無いため、Codexは従来どおり時間（`TIMEOUT_SECONDS`）だけで止める
MAX_TURNS="${ISSUE_DECK_RELEASE_REVIEW_MAX_TURNS:-300}"
# `turn_limit`で失敗したバッチだけを1回やり直すときの、ターン数と時間の上限（#4785）。ターン数だけ上げても
# 時間（`TIMEOUT_SECONDS`）に先に当たると`timeout`へ置き換わるだけなので、時間も合わせて引き上げる
RETRY_MAX_TURNS="${ISSUE_DECK_RELEASE_REVIEW_RETRY_MAX_TURNS:-500}"
RETRY_TIMEOUT_SECONDS="${ISSUE_DECK_RELEASE_REVIEW_RETRY_TIMEOUT_SECONDS:-3000}"
# ファイル別の実績の取りこぼし（報告なし・根拠が空）を補う質問（#4768）。1回の起動で1回まで、対象のファイル数と時間に上限を置く
# 1回に聞く量が多いと、AIが差分を読み切れず「表示が省略された」と取得不能を返す（#5690。40ファイル・約139KBで28件）。
# 1回を小さくし、回数で総量を保つ
SUPPLEMENT_MAX_FILES="${ISSUE_DECK_RELEASE_REVIEW_SUPPLEMENT_MAX_FILES:-15}"
# 補完は、取りこぼしが解消するかこの回数に達するまで繰り返す（#5597）。残ったファイルは未確認として報告する
SUPPLEMENT_MAX_ROUNDS="${ISSUE_DECK_RELEASE_REVIEW_SUPPLEMENT_MAX_ROUNDS:-5}"
[[ "$SUPPLEMENT_MAX_ROUNDS" =~ ^[0-9]+$ ]] || SUPPLEMENT_MAX_ROUNDS=5
SUPPLEMENT_TIMEOUT_SECONDS="${ISSUE_DECK_RELEASE_REVIEW_SUPPLEMENT_TIMEOUT_SECONDS:-600}"
# 取りこぼしの補完（SUPPLEMENT）・バッチ間の相互作用の確認（INTEGRATION）だけを、本体（バッチ）と別のモデル・推論の深さで
# 走らせる（#5957）。空（既定）は本体と同じ。モデルは担当（claude/codex）ごとに分け、推論の深さは担当のものとして解釈する
# （claudeは`--effort`、codexは`model_reasoning_effort`）。不正な値は警告して本体と同じにする（`resolve_role_agent`）
SUPPLEMENT_CLAUDE_MODEL="${ISSUE_DECK_RELEASE_REVIEW_SUPPLEMENT_CLAUDE_MODEL:-}"
SUPPLEMENT_CODEX_MODEL="${ISSUE_DECK_RELEASE_REVIEW_SUPPLEMENT_CODEX_MODEL:-}"
SUPPLEMENT_EFFORT="${ISSUE_DECK_RELEASE_REVIEW_SUPPLEMENT_EFFORT:-}"
INTEGRATION_CLAUDE_MODEL="${ISSUE_DECK_RELEASE_REVIEW_INTEGRATION_CLAUDE_MODEL:-}"
INTEGRATION_CODEX_MODEL="${ISSUE_DECK_RELEASE_REVIEW_INTEGRATION_CODEX_MODEL:-}"
INTEGRATION_EFFORT="${ISSUE_DECK_RELEASE_REVIEW_INTEGRATION_EFFORT:-}"
# 前回から差分が変わっていないファイルの確認を、headをまたいで引き継ぐか（#5954。1で引き継ぐ・0で毎回全ファイルを読む）。
# 同じ候補でheadが変わるたびに約170ファイルを丸ごと読み直しており、前後で差分が同一のファイルが85〜98%あった。
# 費用の大半（キャッシュ書き込み・読み出し）は差分の読み込みなので、読む量そのものを減らす
CARRY_FILES="${ISSUE_DECK_RELEASE_REVIEW_CARRY_FILES:-1}"
# 中身の軽いファイル（docs・Markdown・更新履歴・版の行だけの変更・対になる本体が変わっていないと確かめられたテスト）を、本体と別の
# 「軽量バッチ」へ分け、軽いモデルで確認するか（#5958。1で分ける・0で従来どおり全ファイルを同じモデルで確認する）。
# 振り分けはパスと差分の形だけで機械的に決める（`light_file_kind`。AIに重さを判定させる段はそれ自体に費用がかかる）
LIGHT_FILES="${ISSUE_DECK_RELEASE_REVIEW_LIGHT_FILES:-1}"
# 軽量バッチのモデル・推論の深さ。空は本体と同じ（`resolve_role_agent`で補完・相互作用の確認と同じく解釈する）。
# Claudeの既定はsonnet。Codexは既定では本体と同じモデル・深さのまま（軽量バッチへ分けるだけ）
LIGHT_CLAUDE_MODEL="${ISSUE_DECK_RELEASE_REVIEW_LIGHT_CLAUDE_MODEL-sonnet}"
LIGHT_CODEX_MODEL="${ISSUE_DECK_RELEASE_REVIEW_LIGHT_CODEX_MODEL:-}"
LIGHT_EFFORT="${ISSUE_DECK_RELEASE_REVIEW_LIGHT_EFFORT:-}"
# 更新履歴とみなすパス。`src/lib/release-version-files.ts`の`CHANGELOG_PATTERN`と揃える
CHANGELOG_PATH_RE='(^|/)(changelog|release-notes|updates?-history)[^/]*$'
# コードとして読み込まれる拡張子（更新履歴の名前でも軽量にしない。#5958）
CODE_EXT_RE='\.(ts|tsx|js|jsx|mjs|cjs|py|sh|rb|go|rs|swift|kt|java|php|vue|svelte)$'
# テストのファイルのパス（小文字にしたパスへ当てる）。`is_test_path`と`write_test_pair_index`が使う
TEST_PATH_RE='\.(test|spec)\.[a-z0-9]+$|(^|/)__tests__/|^(tests?|e2e)/|(^|/)test_[^/]+\.py$|_test\.(py|go)$'
# 引き継いだファイルの根拠の固定の接頭辞（画面・調査・テストで拾う。後ろに`<SHA7>）：`が続く）
CARRY_EVIDENCE_PREFIX="前回の確認を引き継ぎ（差分同一・"
# 引き継ぎの記録（`$WORK_ROOT/carry/<owner__repo>/<head12>.json`）を残す件数。期限は`*.batches`と同じ3日
KEEP_CARRY_RECORDS="${ISSUE_DECK_RELEASE_REVIEW_KEEP_CARRY_RECORDS:-20}"
# AIが報告したパスを差分のパスへ揃える（#4768）。区切りを`/`へ、作業ディレクトリの絶対パス・先頭の`./`・`/`を除く。
# `src/lib/release-review-result.ts`の`normalizeReviewPath`と同じ規則（作業ディレクトリの除去はランナーだけ）
JQ_NPATH='def npath($wt): tostring | gsub("\\\\"; "/") | (if $wt != "" and startswith($wt + "/") then .[($wt | length) + 1:] else . end) | gsub("/(\\./)+"; "/") | gsub("/+"; "/") | sub("^(\\./|/)+"; "");'

# 完了報告の再送（#5475）。回数・間隔は合計がポーリング間隔を食い潰さない範囲に収める
REPORT_ATTEMPTS="${ISSUE_DECK_RELEASE_REVIEW_REPORT_ATTEMPTS:-3}"
REPORT_INTERVAL="${ISSUE_DECK_RELEASE_REVIEW_REPORT_INTERVAL:-3}"
# 再送しても届かなかった完了報告の保存先
PENDING_DIR="$WORK_ROOT/pending-reports"
JOB_ID=""
JOB_REPORTED=0
RUNNING_MESSAGE="全体レビューを準備しています"
HEARTBEAT_PID=""
WORKTREE=""
LOCAL_PATH=""
ERR_FILE=""
part_dir=""
# 並列に起動したバッチのプロセス（#4769）。想定外の終了で`cleanup`が止める
BATCH_PIDS=()
# 今回引き継いだファイル数と、引き継ぎ元のhead（#5954）。`plan_batches`が決める
carried_files=0
carry_src_head=""
# 今回軽量バッチへ回したファイル数と、軽量バッチの数（#5958）。`plan_batches`が決める
light_files=0
light_batches=0

# 実行失敗の診断（#4300）。**コードへの指摘ではなく「レビューを最後まで行えなかった理由」**で、
# 画面に出す。原因は観測できた事実だけで決め、決められなければ unknown（原因未特定）にする。
# 抜粋は末尾だけ・機密を伏せる（サーバー側でも同じ除去を通す。ここは外へ出す前の一次防御）。
diag_redact() {
  sed -E \
    -e 's/(Bearer|Basic)[[:space:]]+[A-Za-z0-9._~+\/=-]{8,}/\1 [除去]/Ig' \
    -e 's#op://[^[:space:]]+#op://[除去]#g' \
    -e 's#(https?://)[^[:space:]/@:]+(:[^[:space:]/@]*)?@#\1[除去]@#Ig' \
    -e 's/(gh[pousr]_|github_pat_|sk-ant-|sk-|xox[abprs]-|AKIA|AIza|eyJ)[A-Za-z0-9_.-]{8,}/[トークンを除去]/g' \
    -e 's/([A-Za-z0-9_]*(TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|AUTHORIZATION|CREDENTIAL)[A-Za-z0-9_]*)[[:space:]]*[=:][[:space:]]*[^[:space:]]+/\1=[除去]/Ig'
}

# diag_excerpt <ファイル>: 末尾30行・2000文字までを機密除去して返す（無ければ空）
diag_excerpt() {
  local file="${1:-}"
  [[ -n "$file" && -s "$file" ]] || return 0
  tail -n 30 "$file" 2>/dev/null | tr -d '\000' | diag_redact | tail -c 2000 || true
}

# diag_stage: 最後に確認できた工程（進捗ファイルの現在の工程）。無ければ空
diag_stage() {
  [[ -n "${RELEASE_PROGRESS_FILE:-}" && -s "$RELEASE_PROGRESS_FILE" ]] || return 0
  jq -r '.progress.step // empty' "$RELEASE_PROGRESS_FILE" 2>/dev/null || true
}

# diag_payload <原因> [終了コード] [抜粋ファイル] [工程]: releaseReviewとして報告するJSON
diag_payload() {
  local cause="$1" code="${2:-}" excerpt_file="${3:-}" stage="${4:-}"
  [[ -n "$stage" ]] || stage="$(diag_stage)"
  jq -nc --arg cause "$cause" --arg code "$code" --arg stage "$stage" --arg excerpt "$(diag_excerpt "$excerpt_file")" \
    '{diagnostic: ({cause: $cause}
      + (if $stage == "" then {} else {stage: $stage} end)
      + (if $code == "" then {} else {exitCode: ($code | tonumber)} end)
      + (if $excerpt == "" then {} else {excerpt: $excerpt} end))}' 2>/dev/null || true
}

# diag_ai_cause <終了コード> <ログ> [最終応答]: AI CLIが非0で終わったときの原因。事実が無ければ unknown。
# ターン数の上限（#4769）は、claudeが最終応答（標準出力）へ`Error: Reached max turns (N)`と書いて1で終わる。
# **claude CLI自身の出力の形（最後の非空行が行頭からこの1行）だけで判定する**（#4785）。レビュー本文に引用された
# 文字列では判定しない（本文の途中・末尾20行のどこかに当たるだけでは`turn_limit`にしない）
diag_ai_cause() {
  local code="$1" log="$2" out="${3:-}" f
  case "$code" in
    124 | 137) printf 'timeout'; return ;;
    126 | 127) printf 'launch_failed'; return ;;
  esac
  for f in "$log" "$out"; do
    if [[ -n "$f" && -s "$f" ]] && [[ "$(grep -v '^[[:space:]]*$' "$f" | tail -n 1)" =~ ^Error:\ Reached\ max\ turns(\ \([0-9]+\))?\.?[[:space:]]*$ ]]; then
      printf 'turn_limit'
      return
    fi
  done
  if [[ -s "$log" ]] && tail -n 60 "$log" | grep -qiE 'not logged in|please (log ?in|run .*login)|unauthorized|authentication (failed|error)|failed to authenticate|login reached its time limit|invalid (api key|token)|\b401\b|expired (token|session)'; then
    printf 'auth_failed'
    return
  fi
  # 最終応答（標準出力）へ出る認証エラー（#6436）。レビュー本文の引用で誤判定しないよう、
  # 最後の非空行が行頭から`Failed to authenticate`で始まる形だけを見る
  if [[ -n "$out" && -s "$out" ]] && [[ "$(grep -v '^[[:space:]]*$' "$out" | tail -n 1)" =~ ^(Failed\ to\ authenticate|Invalid\ API\ key|Please\ run\ /login|OAuth\ token\ has\ expired) ]]; then
    printf 'auth_failed'
    return
  fi
  printf 'unknown'
}

# review_report <running|succeeded|failed> <メッセージ> [releaseReview JSON]
review_report() {
  local status="$1" message="${2:-}" result="${3:-}"
  local app_base_url dispatch_secret host_name body progress="null"
  [[ -n "$JOB_ID" ]] || return 0
  # 実行中の報告は、heartbeatからも最新の工程を送れるようファイルから読む（#4277）
  if [[ "$status" == "running" && -s "$RELEASE_PROGRESS_FILE" ]]; then
    message="$(release_progress_message)"
    progress="$(release_progress_json)"
  fi
  app_base_url="$(_review_usage_env_value APP_BASE_URL)"
  dispatch_secret="$(_review_usage_env_value DISPATCH_SECRET)"
  [[ -n "$app_base_url" && -n "$dispatch_secret" ]] || return 0
  host_name="$(_review_usage_env_value DISPATCH_HOST_NAME)"
  [[ -n "$host_name" ]] || host_name="$(hostname -s 2>/dev/null || printf 'unknown')"
  command -v jq >/dev/null 2>&1 || return 0
  body="$(jq -nc --arg jobId "$JOB_ID" --arg host "$host_name" --arg status "$status" \
    --arg message "$message" --arg session "${TMUX_SESSION_NAME:-}" --arg result "$result" \
    --argjson progress "$progress" \
    '{jobId: $jobId, host: $host, status: $status}
      + (if $message == "" then {} else {message: $message} end)
      + (if $progress == null then {} else {progress: $progress} end)
      + (if $session == "" then {} else {tmuxSessionName: $session} end)
      + (if $result == "" then {} else {releaseReview: ($result | fromjson)} end)')" || return 0
  if [[ "$status" == "running" ]]; then
    # 実行中の報告は1回の失敗で構わない（次の周期で届く）
    review_post "$app_base_url" "$dispatch_secret" "$body" >/dev/null || true
    return 0
  fi
  # 完了の報告（#5475）: 1回の通信失敗で失われないよう再送する。4xxは何度送っても同じなので打ち切る
  local attempt code=000
  for ((attempt = 1; attempt <= REPORT_ATTEMPTS; attempt++)); do
    code="$(review_post "$app_base_url" "$dispatch_secret" "$body" || true)"
    [[ "$code" =~ ^2 ]] && { review_flush_pending; return 0; }
    [[ "$code" =~ ^4 ]] && return 0
    ((attempt < REPORT_ATTEMPTS)) && sleep "$REPORT_INTERVAL"
  done
  # 再送しても届かなかった: 結果を保存し、次の全体レビューの起動時に再報告する
  mkdir -p "$PENDING_DIR" 2>/dev/null && printf '%s' "$body" >"$PENDING_DIR/${JOB_ID}.json" 2>/dev/null || true
  return 0
}

# review_post <URL> <秘密> <本文>: 報告を1回送り、HTTPステータス（通信失敗は000）を標準出力へ出す
review_post() {
  # シークレットはコマンドライン引数に置かない（`ps`で見えるため）
  printf 'Authorization: Bearer %s\n' "$2" |
    curl --silent --max-time 10 --request POST --header @- \
      --header 'Content-Type: application/json' --data-binary "$3" \
      --output /dev/null --write-out '%{http_code}' "${1%/}/api/dispatch/report" 2>/dev/null || true
}

# 届かなかった完了報告（保存済み）を再送する。2xxか4xxなら削除する（4xxは再送しても変わらない）
review_flush_pending() {
  local f code app_base_url dispatch_secret
  [[ -d "$PENDING_DIR" ]] || return 0
  app_base_url="$(_review_usage_env_value APP_BASE_URL)"
  dispatch_secret="$(_review_usage_env_value DISPATCH_SECRET)"
  [[ -n "$app_base_url" && -n "$dispatch_secret" ]] || return 0
  for f in "$PENDING_DIR"/*.json; do
    [[ -f "$f" ]] || continue
    code="$(review_post "$app_base_url" "$dispatch_secret" "$(cat "$f")" || true)"
    [[ "$code" =~ ^[24] ]] && rm -f "$f"
  done
  return 0
}

heartbeat_start() {
  (
    while sleep "$HEARTBEAT_SECONDS"; do
      review_report running "$RUNNING_MESSAGE"
    done
  ) >/dev/null 2>&1 &
  HEARTBEAT_PID=$!
}

heartbeat_stop() {
  [[ -n "$HEARTBEAT_PID" ]] || return 0
  local child
  for child in $(pgrep -P "$HEARTBEAT_PID" 2>/dev/null || true); do
    kill "$child" 2>/dev/null || true
  done
  kill "$HEARTBEAT_PID" 2>/dev/null || true
  wait "$HEARTBEAT_PID" 2>/dev/null || true
  HEARTBEAT_PID=""
}

# kill_tree <PID>: プロセスとその子孫を止める（並列のバッチの`timeout`・AI CLIを残さない。#4769）
kill_tree() {
  local pid="$1" child
  for child in $(pgrep -P "$pid" 2>/dev/null || true); do
    kill_tree "$child"
  done
  kill "$pid" 2>/dev/null || true
}

# どの経路で終わっても終了を1回だけ報告する
finish() {
  local status="$1" message="$2" result="${3:-}"
  [[ "$JOB_REPORTED" -eq 0 ]] || return 0
  JOB_REPORTED=1
  heartbeat_stop
  # 担当をCodexへ戻した回は、実際に確認した担当を結果に添える（#6305）
  if [[ "$CODEX_FALLBACK_USED" -eq 1 ]]; then
    result="$(jq -c '. + {executedAgent: "codex"}' <<<"${result:-{\}}" 2>/dev/null || printf '%s' "$result")"
  fi
  review_report "$status" "$message" "$result"
}

cleanup() {
  local code=$?
  if ((code != 0)); then
    # 想定外の失敗。原因は特定できないので unknown とし、最後の工程とstderr末尾だけを残す
    finish failed "全体レビューの実行中に失敗しました（終了コード ${code}）。" \
      "$(diag_payload unknown "$code" "$ERR_FILE")"
  fi
  local pid
  for pid in "${BATCH_PIDS[@]}"; do
    kill_tree "$pid"
  done
  [[ -n "$ERR_FILE" ]] && rm -f "$ERR_FILE"
  [[ -n "${part_dir:-}" ]] && rm -rf "$part_dir"
  # DeepSeekの鍵（#6290）は使い終わったら消す
  [[ -n "${DEEPSEEK_KEY_DIR:-}" ]] && rm -rf "$DEEPSEEK_KEY_DIR"
  if [[ -n "$WORKTREE" && -n "$LOCAL_PATH" ]]; then
    clone_lock_run "$LOCAL_PATH" git -C "$LOCAL_PATH" worktree remove --force "$WORKTREE" >/dev/null 2>&1 || rm -rf "$WORKTREE"
  fi
  release_progress_cleanup
}

# AIの最終応答から最後のjsonコードブロック（無ければ全体）を取り出す。JSONでなければ非0
extract_result_json() {
  local file="$1" block
  block="$(awk '/^```json/{buf="";inblk=1;next} /^```/{if(inblk){last=buf;inblk=0};next} inblk{buf=buf $0 "\n"} END{printf "%s", last}' "$file")"
  [[ -n "$block" ]] || block="$(cat "$file")"
  jq -ce 'select(type == "object")' <<<"$block" 2>/dev/null
}

# 再レビューの文脈（前回の対象・結果・指摘・修正の対応内容）をサーバーから取る（#4559）。
# 取れなければ空を返す（旧サーバー・未設定でも従来どおり全体確認として動く）
fetch_review_context() {
  local app_base_url dispatch_secret
  [[ -n "$JOB_ID" ]] || return 1
  app_base_url="$(_review_usage_env_value APP_BASE_URL)"
  dispatch_secret="$(_review_usage_env_value DISPATCH_SECRET)"
  [[ -n "$app_base_url" && -n "$dispatch_secret" ]] || return 1
  printf 'Authorization: Bearer %s\n' "$dispatch_secret" |
    curl --silent --fail --max-time 20 --header @- --get --data-urlencode "jobId=$JOB_ID" \
      "${app_base_url%/}/api/dispatch/release-review-context" 2>/dev/null |
    jq -ce 'select(type == "object")' 2>/dev/null
}

# shared_token_prompt_text <context JSON> <連携先資料ディレクトリ> <PR一覧>: 共有トークンの非機密情報（#4975）
# サーバーが返した一覧のうち、候補の差分・連携先のコードに名前が出るものだけを渡す（必要最小限）。値は扱わない。
# 一覧を取得できなかったとき（`sharedTokens`が無い・null）は「未確認」と書き、「未登録」とは書かない
shared_token_matches() {
  local ctx="$1" dir="$2" prs="$3" hay
  jq -e '(.sharedTokens | type) == "array"' <<<"$ctx" >/dev/null 2>&1 || { printf 'null'; return 0; }
  # 差分や連携先コードは大きい（argvは1引数128KiBまで。#4316）。ファイル経由で`--rawfile`に渡す
  hay="$(mktemp "$dir/haystack.XXXXXX")"
  { printf '%s\n' "$prs"; git -C "$WORKTREE" diff "$base_sha...$head_sha" 2>/dev/null | head -c 2000000
    find "$dir" -type f ! -name prompt ! -name fingerprint ! -name 'haystack.*' -size -200k -exec cat {} + 2>/dev/null; } >"$hay"
  jq -c --rawfile hay "$hay" '[.sharedTokens[] | select(.name as $n | $hay | contains($n))]' <<<"$ctx"
  rm -f "$hay"
}

# shared_token_generation <matches JSON>: 設定世代（名前・更新日時・利用元の集合）。最終利用日時は含めない。
# 通常のAPI利用だけで最終利用日時が動いても、全未確認を再評価しない。順序はサーバーの返す順に依存させない
shared_token_generation() {
  local matched="$1"
  [[ "$matched" == "null" ]] && { printf 'unavailable'; return 0; }
  jq -c '[.[] | {name, updatedAt, consumers: (.consumers | sort)}] | sort_by(.name)' <<<"$matched"
}

shared_token_prompt_text() {
  local matched="$1"
  if [[ "$matched" == "null" ]]; then
    printf '\n## 共有トークンの登録状況\n\n今回は照会できていません（未確認）。**未登録という意味ではありません。** 登録の有無が結論に要る項目は未確認として分類し、資格情報の新規発行を前提にしないでください。\n'
    return 0
  fi
  printf '\n## 共有トークンの登録状況（値は含まない。候補・連携先のコードに名前が出るものだけ）\n\n'
  if [[ "$matched" == "[]" ]]; then
    printf 'コードに名前が出る共有トークンは、サーバーの登録に見つかりませんでした。**コードが読む環境変数がリポジトリのSecrets/環境変数で別に管理されている場合は、この一覧では分からず未確認です。**\n'
  else
    printf '%s\n\n登録の有無・更新日時・最終利用日時・利用元だけを示します。新規発行や値の取得は行いません。\n' "$matched"
  fi
}

# review_context_text <context JSON> <実効モード initial|rereview> <引き継げない理由> <修正差分のファイル一覧ファイル> <修正差分ファイル>
# 再レビュー（または前回記録つきの全体確認）の節を標準出力へ。前回の記録が無ければ何も出さない
review_context_text() {
  local ctx="$1" mode="$2" reason="$3" files_file="$4" diff_file="$5"
  jq -e '.previous != null' <<<"$ctx" >/dev/null 2>&1 || return 0
  if [[ "$mode" == "rereview" ]]; then
    printf '## 再レビュー（前回の結果の引き継ぎ）\n\nこれは再レビューです。前回の対象（PR #%s・head %s）で確認した結果と、そこから今回の対象までの修正差分を渡します。**変更の無い領域は有効な前回の記録を参照してよいですが、毎回無条件に引き継ぐのではなく、影響のある範囲は今回確認し直してください。**\n\n' \
      "$(jq -r '.previous.prNumber' <<<"$ctx")" "$(jq -r '.previous.headSha[0:12]' <<<"$ctx")"
  else
    printf '## 前回の記録（参考・今回は対象全体を確認する）\n\n前回の記録は残っていますが、**%s**。前回の確認結果は引き継がず、対象全体を確認してください。前回の指摘が今回も残っているかは確認し、同じ指摘であれば`previousId`を付けて報告します。\n\n' "${reason:-引き継げる条件ではありません}"
  fi
  printf '### 前回の止める指摘\n\n'
  jq -r '(.previousFindings // []) | if length == 0 then "（なし）" else .[] | "- `\(.id)` \(.file // "-")\(if .line then ":\(.line)" else "" end) \(.title) — \(.detail[0:300])\(if $fix[.id] then "（修正Issue #\($fix[.id])）" else "" end)" end' \
    --argjson fix "$(jq -c '.fixIssueByFinding // {}' <<<"$ctx")" <<<"$ctx"
  printf '\n### 修正の対応内容と検証根拠（修正系列の記録）\n\n'
  jq -r '(.fixHistory // []) | if length == 0 then "（記録なし）" else .[] | "- 修正Issue #\(.issueNumber)（修正PR \(if .fixPrNumber then "#\(.fixPrNumber)" else "なし" end)・状態 \(.status)）", (.findings[]? | "  - `\(.key)` \(.title)［\(.status)・再発\(.reopenCount)回］根拠: \((.resolution // "なし")[0:300])") end' <<<"$ctx"
  printf '\n### 前回の確認項目の結果\n\n'
  jq -r '.previous.statuses | to_entries | if length == 0 then "（なし）" else .[] | "- `\(.key)`: \(.value)" end' <<<"$ctx"
  if [[ -s "$files_file" ]]; then
    printf '\n### 前回の対象から今回までの修正差分\n\n変更ファイル:\n'
    head -n 200 "$files_file" | sed 's/^/- /'
    printf '\n```diff\n'
    cat "$diff_file"
    printf '\n```\n'
  fi
  if [[ "$mode" == "rereview" ]]; then
    cat <<'RULES'

### 再レビューの進め方

1. **前回の止める指摘ごとに**、解消したか（`resolved`・根拠必須）／未解消か（`unresolved`）を確認し、`previousFindings`へ出力する。未解消のものは`findings`にも`previousId`つきで入れる（止める条件を満たしていれば`"blocking": true`と根拠を付ける）
2. 修正差分と、それが影響する呼び出し元・関連機能を再確認する。**修正で新しく生じた問題があれば新規の指摘として出す**。新規の指摘には`discovery`を付ける（修正の結果生じた＝`fix_induced`、前回も見えたはずの見落とし＝`initial_miss`、今回の対象に追加された変更＝`scope_added`、判断できない＝`unknown`）。**修正差分に関係しない`initial_miss`は止めない提案（`"blocking": false`）にする**（認証・認可・データ境界・機密の露出〈`checkId`が`auth_boundary`〉は除く。修正差分のファイルを指していない・根拠で挙げていない`initial_miss`は、サーバー側でも提案へ降格する）
3. 修正差分の影響を受けない確認項目は、前回の結果を引き継いでよい（`"source": "carried_over"`）。**根拠には「なぜ今回の対象にも当てはまるか」を書く**。影響を受ける項目、前回に`unconfirmed`だった項目は今回確認する（`"source": "current"`）
4. 再確認した範囲と、その範囲を選んだ理由を`recheckScope`に書く
5. **前回に無かった重大な問題でも、見つけたら必ず報告する。** 前回未指摘であることを理由に無視しない

再レビューは合格の保証ではありません。現在の対象で必須項目に未確認が無く、止める指摘が無いときだけ合格です。
RULES
  fi
}

# review_decisions_text <context JSON>
# ユーザーが指摘ごとに付けた判断（#4657）の節を標準出力へ。判断が無ければ何も出さない（旧サーバーも同じ）
review_decisions_text() {
  local ctx="$1"
  jq -e '(.decisions // []) | length > 0' <<<"$ctx" >/dev/null 2>&1 || return 0
  printf '\n## ユーザーの判断（指摘ごとの採否・対応時期）\n\n'
  printf '次の指摘は、影響と根拠を見たうえでユーザーが採否・対応時期を決めています。**判断済みの指摘を、言い換えや重大度の付け直しだけで新しい指摘として出し直さないでください。**\n\n'
  jq -r '.decisions[] | "- `\(.id)` \(.title) — **\({"fix_now":"今回直す","post_release":"公開後に対応する","defer":"今回は見送る","reject":"指摘を採用しない"}[.decision])**（理由: \(.reason[0:300])\(if .impact then "／残る影響: \(.impact[0:200])" else "" end)\(if .scope then "／対象範囲: \(.scope[0:200])" else "" end)\(if .timing then "／実施時期: \(.timing[0:100])" else "" end)\(if .followUp then "／関連Issue: \(.followUp)" else "" end)）\(if .stale then "［判断後にmainが進んだため、前提の確認が必要］" else "" end)"' <<<"$ctx"
  cat <<'RULES'

- 同じ問題が今回も残っていれば、`findings`へ**`previousId`に上の指摘IDを付けて**入れてください（IDが変わると判断が外れ、ユーザーが同じ判断をやり直すことになります）
- 判断の前提（対象差分・影響の範囲・判断の根拠になった事実）が今回の差分で変わった場合だけ、その指摘に`premiseChanged`として**何が変わったか**を書いてください。前提が変わっていなければ`premiseChanged`を付けません
- 「公開後に対応する」と判断された作業（例: 本番公開後の共有タグ配布）を、同じ本体の公開前の完了条件として求め直さないでください
RULES
}

# plan_batches: `files`の差分を、`DIFF_BUDGET_BYTES`・`MAX_FILES_PER_BATCH`ごとのバッチ（`$batch_dir/b<N>.diff|.files`）へ詰める。
# 1ファイルが上限を超えるときは断片に分け、断片ごとに別バッチへ置く（黙って除外しない）。
# 差分を取得できなかったファイルは`runner.json`へ取得不能として残す。`batch_count`・`input_files`を設定する
plan_batches() {
  local use_carry="${1:-1}" file file_diff size k bi=1 used=0 count=0 fp kind
  # `src_stems`は`light_file_kind`へ名前で渡す（nameref）
  # shellcheck disable=SC2034
  local -A carry_fp=() src_stems=()
  local -a carried=() light=()
  : >"$batch_dir/runner.entries"
  : >"$batch_dir/fp.tsv"
  : >"$batch_dir/light.tsv"
  rm -f "$batch_dir"/b*.diff "$batch_dir"/b*.files "$batch_dir"/b*.light
  : >"$batch_dir/b1.diff"
  : >"$batch_dir/b1.files"
  input_files=0
  carried_files=0
  carry_src_head=""
  light_files=0
  light_batches=0
  # テストの対になる本体（同じ名前の、テストでない変更ファイル）を引けるようにする（#5958・#5981）
  if [[ "$LIGHT_FILES" == "1" ]]; then
    for file in "${files[@]}"; do
      is_test_path "$file" || src_stems["$(path_stem "$file")"]=1
    done
    write_test_pair_index
  fi
  if ((use_carry == 1)) && [[ -s "$batch_dir/carry.json" ]]; then
    carry_src_head="$(jq -r '.headSha // ""' "$batch_dir/carry.json")"
    while IFS=$'\t' read -r file fp; do
      [[ -n "$file" ]] && carry_fp["$file"]="$fp"
    done < <(jq -r '(.files // [])[] | [.file, .fp] | @tsv' "$batch_dir/carry.json")
  fi
  for file in "${files[@]}"; do
    if ! file_diff="$(git -C "$WORKTREE" diff "$base_sha...$head_sha" -- "$file" 2>/dev/null)"; then
      jq -nc --arg f "$file" '{file: $f, status: "unreadable", evidence: "差分を取得できませんでした（git diffが失敗）"}' >>"$batch_dir/runner.entries"
      continue
    fi
    size="${#file_diff}"
    if ((size == 0)); then
      jq -nc --arg f "$file" '{file: $f, status: "reviewed", evidence: "差分が空（内容の変更なし）をランナーが確認"}' >>"$batch_dir/runner.entries"
      continue
    fi
    fp="$(diff_fingerprint "$file_diff")"
    printf '%s\t%s\n' "$file" "$fp" >>"$batch_dir/fp.tsv"
    # 前回の確認時と差分が同一なら、AIへ渡さず前回の確認を引き継ぐ（#5954）
    if [[ -n "${carry_fp[$file]:-}" && "${carry_fp[$file]}" == "$fp" ]]; then
      carried+=("$file")
      continue
    fi
    input_files=$((input_files + 1))
    # 中身の軽いファイルは、本体のバッチの後ろへまとめて軽量バッチにする（#5958）
    if [[ "$LIGHT_FILES" == "1" ]]; then
      kind="$(light_file_kind "$file" "$file_diff" src_stems)"
      if [[ -n "$kind" ]]; then
        light+=("$file")
        printf '%s\t%s\n' "$file" "$kind" >>"$batch_dir/light.tsv"
        continue
      fi
    fi
    pack_file_diff "$file" "$file_diff"
  done
  # 軽量バッチは本体のバッチと混ぜない（1バッチを1つのモデルで確認するため）。印は`b<N>.light`
  if ((${#light[@]} > 0)); then
    if [[ -s "$batch_dir/b${bi}.files" ]]; then
      bi=$((bi + 1))
      : >"$batch_dir/b${bi}.diff"
      : >"$batch_dir/b${bi}.files"
      used=0
      count=0
    fi
    local first_light="$bi"
    for file in "${light[@]}"; do
      file_diff="$(git -C "$WORKTREE" diff "$base_sha...$head_sha" -- "$file" 2>/dev/null)" || file_diff=""
      pack_file_diff "$file" "$file_diff"
    done
    light_files="${#light[@]}"
    for ((k = first_light; k <= bi; k++)); do
      if [[ -s "$batch_dir/b${k}.files" ]]; then
        : >"$batch_dir/b${k}.light"
        light_batches=$((light_batches + 1))
      fi
    done
  fi
  # 末尾の空のバッチは捨てる
  [[ -s "$batch_dir/b${bi}.files" ]] || { rm -f "$batch_dir/b${bi}.diff" "$batch_dir/b${bi}.files"; bi=$((bi - 1)); }
  batch_count="$bi"
  ((${#carried[@]} > 0)) || return 0
  # 全ファイルが引き継ぎになるときは引き継がない（AIへ渡すバッチが0件になり、相互作用の確認の前提が崩れる）
  if ((input_files == 0)); then
    plan_batches 0
    return 0
  fi
  carried_files="${#carried[@]}"
  printf '%s\n' "${carried[@]}" | jq -Rnc --arg sha "${carry_src_head:0:7}" --arg prefix "$CARRY_EVIDENCE_PREFIX" \
    --slurpfile rec "$batch_dir/carry.json" '
      ($rec[0].files // [] | map({key: .file, value: .evidence}) | from_entries) as $ev
      | inputs | select(. != "")
      | {file: ., status: "reviewed", carried: true,
         evidence: ("\($prefix)\($sha)）：\($ev[.] // "")" | .[0:480])}' >>"$batch_dir/runner.entries"
}

# pack_file_diff <ファイル> <差分>: 1ファイルの差分を、予算・ファイル数の上限で現在のバッチへ詰める（`plan_batches`から呼ぶ）。
# 呼び出し元のローカル変数（`bi`・`used`・`count`）を更新する。1ファイルが予算を超えるときは断片ごとに専用のバッチを作る
pack_file_diff() {
  local file="$1" file_diff="$2" size off parts k
  size="${#file_diff}"
  if ((size > DIFF_BUDGET_BYTES)); then
    # 巨大ファイル: 断片ごとに専用のバッチを作る。全断片の確認が揃って初めて確認済みになる
    if [[ -s "$batch_dir/b${bi}.files" ]]; then
      bi=$((bi + 1))
      : >"$batch_dir/b${bi}.diff"
      : >"$batch_dir/b${bi}.files"
    fi
    parts=$(((size + DIFF_BUDGET_BYTES - 1) / DIFF_BUDGET_BYTES))
    for ((k = 0; k < parts; k++)); do
      off=$((k * DIFF_BUDGET_BYTES))
      printf '（%s の差分を分割して載せています: %d/%d）\n%s\n' "$file" "$((k + 1))" "$parts" "${file_diff:off:DIFF_BUDGET_BYTES}" >"$batch_dir/b${bi}.diff"
      printf '%s\t%d/%d\n' "$file" "$((k + 1))" "$parts" >"$batch_dir/b${bi}.files"
      bi=$((bi + 1))
      : >"$batch_dir/b${bi}.diff"
      : >"$batch_dir/b${bi}.files"
    done
    used=0
    count=0
    return 0
  fi
  if (((used + size > DIFF_BUDGET_BYTES) || count >= MAX_FILES_PER_BATCH)) && [[ -s "$batch_dir/b${bi}.files" ]]; then
    bi=$((bi + 1))
    : >"$batch_dir/b${bi}.diff"
    : >"$batch_dir/b${bi}.files"
    used=0
    count=0
  fi
  printf '%s\n' "$file_diff" >>"$batch_dir/b${bi}.diff"
  printf '%s\t\n' "$file" >>"$batch_dir/b${bi}.files"
  used=$((used + size))
  count=$((count + 1))
}

# is_test_path <パス>: テストのファイルか（`*.test.*`・`*.spec.*`・`__tests__/`・最上位の`tests/`・`test/`・`e2e/`・
# Pythonの`test_*.py`・`*_test.py`・Goの`*_test.go`）。スナップショット（`__snapshots__/`）は描画の変化を表すので含めない
is_test_path() {
  local p="${1,,}"
  [[ "$p" == *"/__snapshots__/"* ]] && return 1
  [[ "$p" =~ $TEST_PATH_RE ]]
}

# path_stem <パス>: テストと本体を対にするための名前（ファイル名の最初の`.`より前を小文字にし、`test_`・`_test`・`_spec`を除く）。
# ディレクトリは見ない（`tests/test_foo.py`と`app/foo.py`のように置き場が違う対も拾い、取りこぼしより重く見る側へ倒す）。
# **空の名前は返さない**（#5996）。`.gitignore`のように先頭が`.`のファイルは最初の`.`より前が空になり、連想配列の
# 添字に使うと`bad array subscript`で`set -e`がレビュー全体を落とす。空になるときはファイル名全体（小文字）を使う
path_stem() {
  local name="${1##*/}" b
  name="${name,,}"
  b="${name%%.*}"
  b="${b#test_}"
  b="${b%_test}"
  b="${b%_spec}"
  printf '%s' "${b:-$name}"
}

# write_test_pair_index: テストと本体の対を確かめる材料を`$batch_dir`へ作る（#5981）。名前の一致だけでは、テストと本体の
# 名前が違う構成で、本体が変わったテストが軽量バッチへ回るため。
# - `repo.stems`: headにある本体（テストでないコードファイル）の名前。対の本体が実在すると確かめられないテストは軽くしない
# - `changed-refs.re`: このリリースで変わった本体を、テストの中身が参照している形（import・ファイル名・パス）。
#   `index`・`mod`・`__init__`は親ディレクトリ名でも引く
write_test_pair_index() {
  local file p stem key exts="${CODE_EXT_RE#'\.('}"
  exts="${exts%')$'}"
  git -C "$WORKTREE" ls-tree -r --name-only "$head_sha" 2>/dev/null | tr '[:upper:]' '[:lower:]' |
    grep -E -- "$CODE_EXT_RE" | grep -vE -- "$TEST_PATH_RE" |
    # `path_stem`と同じ名前にする（`.eslintrc.js`のように空になるときはファイル名全体。#5996）
    awk '{ n = $0; sub(/.*\//, "", n); s = n; sub(/\..*/, "", s); sub(/^test_/, "", s); sub(/_test$/, "", s); sub(/_spec$/, "", s); print (s == "" ? n : s) }' |
    sort -u >"$batch_dir/repo.stems" || : >"$batch_dir/repo.stems"
  : >"$batch_dir/changed-refs.re"
  for file in "${files[@]}"; do
    p="${file,,}"
    is_test_path "$file" && continue
    [[ "$p" =~ $CODE_EXT_RE ]] || continue
    stem="$(path_stem "$file")"
    local -a keys=("$stem")
    if [[ "$stem" =~ ^(index|mod|__init__)$ && "$p" == */* ]]; then
      key="${p%/*}"
      keys+=("${key##*/}")
    fi
    for key in "${keys[@]}"; do
      key="$(sed 's/[][\.*^$+?(){}|]/\\&/g' <<<"$key")"
      # 引用符で閉じるimport・パス／拡張子付きのファイル名／Python・複数名のimport行
      printf '%s\n' \
        "(/|[\"'\`])${key}(\\.[a-z0-9_-]+)*[\"'\`]" \
        "(^|[^a-z0-9_-])${key}(\\.[a-z0-9_-]+)*\\.(${exts})([^a-z0-9_]|\$)" \
        "^[[:space:]]*(from|import)([[:space:]]+|[[:space:]].*[ .,(])${key}([ .,)]|\$)" >>"$batch_dir/changed-refs.re"
    done
  done
}

# is_unchanged_pair_test <パス> <名前>: 対の本体が変わっていないと確かめられるテストか（#5981）。名前の対が変更ファイルに
# 無いことは呼び出し元が見る。ここでは、同じ名前の本体が実在し、テストの中身（削除されたテストは変更前）が
# 変わった本体を参照していないことを確かめる。読めないときは確かめられないので偽
is_unchanged_pair_test() {
  local file="$1" content
  grep -qxF -- "$2" "$batch_dir/repo.stems" || return 1
  content="$(git -C "$WORKTREE" show "$head_sha:$file" 2>/dev/null)" ||
    content="$(git -C "$WORKTREE" show "$base_sha:$file" 2>/dev/null)" || return 1
  ! grep -qiEf "$batch_dir/changed-refs.re" <<<"$content"
}

# 版の行（`"version": "…"`・iOSの`MARKETING_VERSION`/`CURRENT_PROJECT_VERSION`・TOMLの`version = "…"`）。awkの正規表現
VERSION_LINE_RE='^[+-][[:space:]]*("version"[[:space:]]*:[[:space:]]*"[^"]*",?|(MARKETING_VERSION|CURRENT_PROJECT_VERSION)[[:space:]]*=[[:space:]]*"?[^";[:space:]]+"?;?|version[[:space:]]*=[[:space:]]*"[^"]*")[[:space:]]*$'

# light_file_kind <パス> <差分> <本体の名前の連想配列の変数名>: 軽量バッチへ回すファイルなら種類（docs・changelog・version・test）を出す（#5958）。
# 振り分けはパスと差分の形だけで決める。どれにも当たらない・判断できないものは本体のバッチ（何も出さない）。常に0で返る
# - 除外（常に本体）: エージェントへの指示（`prompts/`・`.claude/`・`CLAUDE.md`・`AGENTS.md`・`SKILL.md`）、`.github/`（更新履歴を除く）、
#   DBのスキーマ・マイグレーション（`prisma/`・`migrations/`）。Markdownでも挙動を決めるもの
# - changelog: 更新履歴（`release-version-files.ts`の`CHANGELOG_PATTERN`と同じ名前）のうち、コードの拡張子でないもの
# - docs: `docs/`配下と、Markdown（`.md`・`.mdx`・`.markdown`。`requirements.txt`のような依存の一覧と紛れる`.txt`は含めない）
# - version: JSON・TOML・iOSの設定で、変更行がすべて版の行のもの（依存やスクリプトの変更が混ざれば本体）
# - test: テストのファイルで、対になる本体がこのリリースで変わっていないと確かめられるもの（同じ名前の変更ファイルが無く、
#   同じ名前の本体が実在し、中身が変更された本体を参照しない。#5981）。確かめられないテストと、本体と一緒に変わったテストは、期待値の書き換えで本体の挙動の変化を隠しうるので本体と同じバッチで読む
light_file_kind() {
  local file="$1" diff="$2" p="${1,,}"
  local -n stems_ref="$3"
  if [[ "$p" =~ (^|/)prompts/ || "$p" =~ ^\.claude/ || "$p" =~ (^|/)(claude|agents|skill)\.md$ ||
    "$p" =~ ^prisma/ || "$p" =~ (^|/)migrations?/ ]]; then
    return 0
  fi
  # 更新履歴でも、コードとして読み込まれるファイル（issue-deckの`src/lib/changelog.ts`など）は本体のバッチ。
  # 過去の候補では、ここへの指摘（文面が実装と食い違う）が軽いファイル全体への指摘の大半を占めた（#5958）
  if [[ "$p" =~ $CHANGELOG_PATH_RE && ! "$p" =~ $CODE_EXT_RE ]]; then
    printf 'changelog'
    return 0
  fi
  [[ "$p" =~ ^\.github/ ]] && return 0
  if [[ "$p" =~ ^docs/ || "$p" =~ \.(md|mdx|markdown)$ ]]; then
    printf 'docs'
    return 0
  fi
  if [[ "$p" =~ \.(json|toml|pbxproj)$ ]] &&
    awk -v re="$VERSION_LINE_RE" '/^(\+\+\+|---) /{next} /^[+-]/{n++; if ($0 !~ re) bad=1} END{exit !(n > 0 && !bad)}' <<<"$diff"; then
    printf 'version'
    return 0
  fi
  if is_test_path "$file"; then
    local stem
    stem="$(path_stem "$file")"
    if [[ -z "${stems_ref[$stem]:-}" ]] && is_unchanged_pair_test "$file" "$stem"; then
      printf 'test'
    fi
  fi
  return 0
}

# is_light_batch <バッチ番号>: 軽量バッチか（#5958）
is_light_batch() {
  [[ -e "$batch_dir/b${1}.light" ]]
}

# diff_fingerprint <1ファイルの差分>: 差分の指紋（#5954）。`index`行（blobのSHA）は除く——同じ変更でも
# 前後のコミットでblobが変わらないことはあるが、念のため内容の行だけで比べる
diff_fingerprint() {
  printf '%s' "$1" | sed '/^index /d' | sha256sum | cut -c1-32
}

# carry_record_dir: 引き継ぎの記録の置き場（リポジトリ単位。PR番号はまたぐ）
carry_record_dir() {
  printf '%s/carry/%s' "$WORK_ROOT" "${full_name//\//__}"
}

# prepare_carry <担当:モデル> <確認項目の版>: 引き継ぎ元の記録を`$batch_dir/carry.json`へ固定する（#5954）。
# 同じ`*.batches`の再実行で引き継ぎ元が変わるとバッチの割り振りが変わり、保存済みのバッチ結果と食い違うので、
# 一度決めた引き継ぎ元は使い続ける（担当・モデルが変われば`reset_batches_for_assignee`が保存ごと捨てる）。
# 引き継ぎ元は、担当・モデルと確認項目の版が今回と同じで、今回と別のheadを完走した記録のうち最新のもの
prepare_carry() {
  local assignee="$1" ver="$2" rec
  if [[ "$CARRY_FILES" != "1" ]]; then
    rm -f "$batch_dir/carry.json"
    return 0
  fi
  if [[ -s "$batch_dir/carry.json" ]]; then
    jq -e --arg a "$assignee" --arg v "$ver" '.assignee == $a and ((.checklistVersion // "") | tostring) == $v' \
      "$batch_dir/carry.json" >/dev/null 2>&1 && return 0
    rm -f "$batch_dir/carry.json"
  fi
  # 引き継ぎなしで確認を始めた保存へ、後から引き継ぎ元を足さない（割り振りが変わり保存済みのバッチ結果と食い違う）
  compgen -G "$batch_dir/r*.json" >/dev/null && return 0
  while IFS= read -r rec; do
    [[ -n "$rec" ]] || continue
    if jq -e --arg a "$assignee" --arg v "$ver" --arg h "$head_sha" \
      '.assignee == $a and ((.checklistVersion // "") | tostring) == $v and .headSha != $h and ((.files // []) | length) > 0' \
      "$rec" >/dev/null 2>&1; then
      cp "$rec" "$batch_dir/carry.json"
      return 0
    fi
  done < <(ls -1t "$(carry_record_dir)"/*.json 2>/dev/null || true)
}

# write_carry_record <担当:モデル> <まとめた結果>: 完走した確認から、次のheadへ引き継げるファイルを記録する（#5954）。
# 残すのは根拠つきの`reviewed`で、**そのファイルに指摘が無い**ものだけ（指摘のあったファイルは次回も読み直す）。
# 引き継いだファイルの根拠は接頭辞を外して元の根拠を残す（引き継ぎを重ねても接頭辞が積み上がらない）
write_carry_record() {
  local assignee="$1" merged="$2" out d keep="$KEEP_CARRY_RECORDS" n=0
  [[ "$CARRY_FILES" == "1" && -s "$batch_dir/fp.tsv" ]] || return 0
  d="$(carry_record_dir)"
  mkdir -p "$d"
  out="$d/${head_sha:0:12}.json"
  jq -c --arg a "$assignee" --arg v "${checklist_version:-}" --arg h "$head_sha" --arg b "$base_sha" --arg pr "$pr_number" \
    --arg prefix "$CARRY_EVIDENCE_PREFIX" --arg wt "$WORKTREE" --rawfile fps "$batch_dir/fp.tsv" "$JQ_NPATH"'
    ($fps | split("\n") | map(select(. != "") | split("\t") | {key: .[0], value: .[1]}) | from_entries) as $fp
    | ([ (.findings // [])[] | (.file // "") | npath($wt) | select(. != "") ] | unique) as $flagged
    | {assignee: $a, checklistVersion: $v, headSha: $h, baseSha: $b, prNumber: ($pr | tonumber? // null),
       checks: (.checks // []),
       files: [ (.fileReviews // [])[]
         | select(.status == "reviewed" and ((.evidence // "") | tostring | test("\\S")))
         | select($fp[.file] != null and (.file as $f | $flagged | index($f) | not))
         | {file, fp: $fp[.file],
            evidence: ((.evidence | tostring) | sub("^" + $prefix + "[0-9a-f]+）："; "") | .[0:480])} ]}' \
    <<<"$merged" >"$out.tmp" 2>/dev/null && mv "$out.tmp" "$out" || rm -f "$out.tmp"
  find "$d" -maxdepth 1 -name '*.json' -mtime +3 -delete 2>/dev/null || true
  [[ "$keep" =~ ^[0-9]+$ ]] && ((keep >= 1)) || keep=1
  while IFS= read -r out; do
    [[ -n "$out" ]] || continue
    n=$((n + 1))
    ((n > keep)) && rm -f "$out"
  done < <(ls -1t "$d"/*.json 2>/dev/null || true)
  return 0
}

# carry_integration_text: 引き継ぎがある回の、相互作用の確認への追加の指示（#5954）。
# バッチの`checks`は変更ファイル分だけの確認なので、前回の最終`checks`と合わせたリリース全体の判定をここで出させる
carry_integration_text() {
  ((carried_files > 0)) && [[ -s "$batch_dir/carry.json" ]] || return 0
  printf '\n## 前回の確認を引き継いだファイル\n\n'
  printf '次の%dファイルは、前回の確認（head %s）から差分が変わっていないため、今回のバッチへ載せず前回の確認を引き継いでいます。\n' \
    "$carried_files" "${carry_src_head:0:7}"
  jq -r 'select(.carried == true) | "- \(.file)"' "$batch_dir/runner.entries" | head -n 300
  printf '\n### 前回の確認項目の結果（引き継いだファイルを含むリリース全体での判定）\n\n'
  jq -r '(.checks // [])[] | "- `\(.id)` \(.status): \((.evidence // "") | tostring | .[0:300])"' "$batch_dir/carry.json"
  cat <<'RULES'

**バッチごとの`checks`は、今回バッチへ載せた（差分が変わった）ファイルだけの確認です。** `checks`は、上の前回の結果（引き継いだファイルの分）と
今回のバッチの結果を合わせた**リリース全体の判定**として、確認項目すべてについて出力してください。
今回変わったファイルが、引き継いだファイルの前提（呼び出し元・型・API・設定）を崩していないかは、作業ディレクトリのコードを読んで確かめます。
前回が未確認だった項目は、今回確認できたときだけ確認済みにし、確認できなければ未確認のまま根拠を書きます。
RULES
}

# batch_coverage_text <バッチ番号>: そのバッチの対象とファイル別の実績の出し方
batch_coverage_text() {
  local idx="$1" list
  list="$(cut -f1,2 "$batch_dir/b${idx}.files" | awk -F'\t' '{printf "- %s%s\n", $1, ($2 == "" ? "" : "（分割 " $2 "）")}')"
  printf '差分%dファイルを%dバッチに分けて確認しています。**これはバッチ%d/%dです。** 次のファイルの差分をこのバッチへ載せました:\n%s\n\n' \
    "${#files[@]}" "$batch_count" "$idx" "$batch_count" "$list"
  printf 'リリース全体の変更ファイル（他のバッチの分を含む。呼び出し元・関連コードを調べるときの参考）:\n%s\n\n' \
    "$(printf -- '- %s\n' "${files[@]:0:300}")"
  cat <<'RULES'
**ファイル別の確認実績を`fileReviews`へ出力してください。** このバッチへ載せたファイルそれぞれについて、
差分を読み、必要なら周辺コードも確認したうえで、`{"file": "パス", "status": "reviewed", "evidence": "読んだ箇所・確認した内容"}`を出します。
読めなかった・確認しきれなかったファイルは`"status": "unreadable"`（または出力しない）にし、理由を`evidence`へ書きます。
**根拠（`evidence`）の無い`reviewed`、差分を載せていないファイルの`reviewed`は確認済みとして数えません。** 差分が載っていることは確認の根拠になりません。
分割されたファイル（分割 k/m）は、この断片を読んだ根拠で出力してください（全断片が揃って初めて確認済みになります）。
このバッチ以外のファイルとの関係（呼び出し元・同じAPIの利用側など）は、作業ディレクトリのコードを読んで確認します。
`checks`は、このバッチの差分について確認項目ごとに出力します（バッチをまたぐ相互作用は、全バッチの後に別に確認します）。
RULES
  is_light_batch "$idx" || return 0
  printf '\n**このバッチは「軽量バッチ」です。** パスと差分の形から、中身の軽いファイルだけを集めています（種類: %s）。\n' \
    "$(awk -F'\t' 'NR == FNR {k[$1] = $2; next} ($1 in k) {print k[$1]}' "$batch_dir/light.tsv" "$batch_dir/b${idx}.files" | sort -u | paste -sd, - | sed 's/,/・/g')"
  cat <<'RULES'
- docs・Markdown・更新履歴: 書かれた手順・仕様・設定名・コマンドが、作業ディレクトリのコードと食い違っていないかを確かめます（誤った手順は運用事故につながります）。
- 版の行: 版の値が他の版ファイル・更新履歴と食い違っていないかを確かめます。
- テスト（このリリースで対になる本体が変わっていないもの）: 期待値の書き換え・削除・`skip`/`only`の追加・アサーションの弱体化で、
  既存の不具合や他のファイルの挙動の変化を通してしまっていないかを確かめます。テストが参照する本体のコードは作業ディレクトリで読めます。
軽量バッチでも根拠の書き方・指摘の基準は他のバッチと同じです。確認しきれなかったファイルは`unreadable`にし、推測で`reviewed`にしないでください。
RULES
}

# integration_coverage_text: 全バッチ後の相互作用確認の指示（差分は載せない）
integration_coverage_text() {
  printf '差分%dファイルは%dバッチに分けて確認済みです。**これは全バッチの後の「バッチをまたぐ相互作用の確認」です。** 差分の本文は載せていません。\n\n' \
    "${#files[@]}" "$batch_count"
  printf 'リリース全体の変更ファイル:\n%s\n\n' "$(printf -- '- %s\n' "${files[@]:0:300}")"
  cat <<'RULES'
下の「バッチごとの結果」は個別のバッチだけを見た確認結果です。**単純に集計せず、バッチをまたぐ問題を確認してください。**
- 別のバッチの変更同士が相反・不整合になっていないか（片方だけ反映された変更、関数・API・スキーマ変更に対する呼び出し元の更新漏れ）
- 各バッチの指摘・未確認の項目が、他のバッチの変更で解消または悪化していないか
作業ディレクトリ（対象のhead）の該当ファイルを`Read`・`Grep`・`Glob`で実際に読み、確認した箇所を`checks`の根拠へ書きます。
`checks`は確認項目すべてについて、リリース全体の観点で出力します。`fileReviews`は空配列で構いません（ファイル別の実績はバッチごとに記録済み）。
バッチごとの指摘はこちらで集約するため、ここでは**バッチをまたぐ新しい指摘だけ**を`findings`へ出します。
`unverifiedScope`は**リリース全体として最後に残る未確認範囲だけ**を書きます（無ければ`null`）。この値がバッチごとの「未確認範囲」に置き換わります。
`counterpartNotes`は、連携先の`counterpart.status`が`not_implemented`のものだけを注記として出します（無ければ空配列。バッチの注記はこちらで集約します）。
`crossRepoUnverified`は、全体の確認を終えても別リポジトリのコードが無くて確認できないものだけを書きます（無ければ空配列。バッチの記載はこちらで集約し、この確認で解消したものは落とします）。
バッチの時点で書かれた「他のバッチ・相互作用は未確認」は、全バッチとこの確認が済んだので書き写しません。バッチの未確認範囲のうち、他のバッチ・この確認・実行ホストの稼働情報で解消したものも落とし、解消できなかったものだけを理由とともに残します。
RULES
}

# integration_digest_text: 相互作用の確認へ渡す、バッチごとの結果の要約（差分の代わり）
integration_digest_text() {
  local idx
  for ((idx = 1; idx <= batch_count; idx++)); do
    printf '### バッチ%d/%d%s\n\n' "$idx" "$batch_count" "$(is_light_batch "$idx" && printf '（軽量バッチ: docs・テストなど）')"
    jq -r --arg files "$(cut -f1 "$batch_dir/b${idx}.files" | sort -u | paste -sd, -)" '
      "対象: \($files)\n所見: \((.summary // "")[0:800])\n",
      "指摘:",
      ((.findings // []) | if length == 0 then "- （なし）" else .[:20][] | "- \(.title // "-")（\(.file // "-")）: \((.detail // "")[0:200])" end),
      "確認項目:",
      ((.checks // []) | .[] | "- `\(.id)` \(.status): \((.evidence // "")[0:200])"),
      "未確認範囲: \((.unverifiedScope // "なし") | tostring | .[0:600])"' "$batch_dir/r${idx}.json"
    printf '\n'
  done
}

# missing_file_pairs: 保存済みのバッチ結果のうち、載せたファイルの根拠つきの`reviewed`が無いものを
# `$batch_dir/sup.pairs`（ファイル<TAB>バッチ番号）へ書く（#4768）。
# **AIが取得不能（unreadable）と返したものも聞き直す**（#5690）。理由の大半は「差分の表示が途中で省略された」という
# AI側の読み切れなさで、小さく聞き直せば読める。ランナー自身の`git diff`失敗（`runner.entries`）はバッチに載らないので対象外
missing_file_pairs() {
  local idx
  : >"$batch_dir/sup.pairs"
  for ((idx = 1; idx <= batch_count; idx++)); do
    [[ -s "$batch_dir/r${idx}.json" ]] || continue
    jq -r --arg wt "$WORKTREE" --arg idx "$idx" --rawfile files "$batch_dir/b${idx}.files" "$JQ_NPATH"'
      [ (.fileReviews // [])[] | select(type == "object")
        | {p: ((.file // "") | npath($wt)), s: .status, e: ((.evidence // "") | tostring)} ] as $rv
      | $files | split("\n") | map(select(. != "") | split("\t")[0]) | unique[]
      | . as $f
      | select(all($rv[]; .p != $f or ((.s == "reviewed" and (.e | test("\\S"))) | not)) or any($rv[]; .p == $f and .s == "unreadable"))
      | "\($f)\t\($idx)"' "$batch_dir/r${idx}.json" >>"$batch_dir/sup.pairs" 2>/dev/null || true
  done
}

# drop_resolved_pairs <補完の結果>: `sup.pairs`から、補完で根拠つきの`reviewed`が報告されたファイルを除く（#5597）。
# 残ったものが次の回の補完の対象になる。`unreadable`は解決扱いにせず次の回で聞き直す（#5690。回数の上限で止まる）
drop_resolved_pairs() {
  local resolved="$batch_dir/sup.resolved"
  jq -r --arg wt "$WORKTREE" "$JQ_NPATH"'
    (.fileReviews // [])[] | select(type == "object")
    | select(.status == "reviewed" and ((.evidence // "") | tostring | test("\\S")))
    | (.file // "") | npath($wt)' "$1" >"$resolved" 2>/dev/null || : >"$resolved"
  # `NR == FNR`は解決済みが空のとき2つ目のファイルまで読み込み側に回し、残りを全部消すため、ファイル名で分ける（#5690）
  awk -F'\t' 'FILENAME == ARGV[1] {r[$0] = 1; next} !($1 in r)' "$resolved" "$batch_dir/sup.pairs" >"$batch_dir/sup.pairs.next"
  mv "$batch_dir/sup.pairs.next" "$batch_dir/sup.pairs"
}

# plan_supplement: 補完の対象（`sup.files`）と差分（`sup.diff`）を作る。ファイル数は`SUPPLEMENT_MAX_FILES`、差分は
# `DIFF_BUDGET_BYTES`まで。分割したファイルは取りこぼした断片だけを載せる。入らなかったファイルは補完せず未確認に残す
plan_supplement() {
  local file idx part text used=0 n=0
  : >"$batch_dir/sup.files"
  : >"$batch_dir/sup.diff"
  while IFS= read -r file; do
    [[ -n "$file" ]] || continue
    ((n < SUPPLEMENT_MAX_FILES)) || break
    text=""
    while IFS= read -r idx; do
      part="$(awk -F'\t' -v f="$file" '$1 == f {print $2; exit}' "$batch_dir/b${idx}.files")"
      if [[ -n "$part" ]]; then
        text+="$(cat "$batch_dir/b${idx}.diff")"$'\n'
      else
        text+="$(git -C "$WORKTREE" diff "$base_sha...$head_sha" -- "$file" 2>/dev/null || true)"$'\n'
      fi
    done < <(awk -F'\t' -v f="$file" '$1 == f {print $2}' "$batch_dir/sup.pairs")
    ((used + ${#text} <= DIFF_BUDGET_BYTES)) || continue
    printf '%s' "$text" >>"$batch_dir/sup.diff"
    printf '%s\n' "$file" >>"$batch_dir/sup.files"
    used=$((used + ${#text}))
    n=$((n + 1))
  done < <(cut -f1 "$batch_dir/sup.pairs" | awk '!seen[$0]++')
}

# supplement_coverage_text: 取りこぼしたファイルだけを聞き直す指示（#4768）
supplement_coverage_text() {
  printf '**これはファイル別の確認実績の補完です。** バッチごとの確認で、次のファイルの確認実績（`fileReviews`）が報告されなかったか、根拠が空でした。下の差分には、このファイルの分だけを載せています（分割したファイルは取りこぼした断片だけ）:\n%s\n\n' \
    "$(sed 's/^/- /' "$batch_dir/sup.files")"
  cat <<'RULES'
上のファイルそれぞれについて、差分を読み、必要なら周辺コードも確認したうえで、`fileReviews`へ
`{"file": "上に書いたとおりのパス", "status": "reviewed", "evidence": "読んだ箇所・確認した内容"}`を出します。
読めなかった・確認しきれなかったファイルは`"status": "unreadable"`にし、理由を`evidence`へ書きます。根拠の無い`reviewed`は確認済みとして数えません。
確認項目（`checks`）はバッチごとに記録済みなので、**空配列にしてください**。新たに見つけた問題があれば`findings`へ入れます（無ければ空配列）。
RULES
}

# build_prompt <出力先> [部品のディレクトリ]: 部品（coverage・diff・prs・checklist…。既定は`$part_dir`）からプロンプトを組み立てる
build_prompt() {
  local out="$1" parts="${2:-$part_dir}"
  python3 - "$SCRIPT_DIR/prompts/release-review-agent.md" "$out" "$full_name" "$pr_number" "$base_sha" "$head_sha" \
    "$parts" <<'PY'
import sys
template, out, repo, pr, base, head, parts = sys.argv[1:8]
def part(name):
    try:
        return open(parts + "/" + name, encoding="utf-8", errors="replace").read()
    except FileNotFoundError:
        return ""
text = open(template, encoding="utf-8").read()
version = part("version").strip()
mode = part("mode").strip()
has_prev = part("hasprev").strip() == "yes"
has_decisions = part("hasdecisions").strip() == "yes"
if version:
    checklist, blocking = part("checklist"), part("blocking")
else:
    # サーバーから確認項目を取れなかったとき（旧サーバー・通信失敗）。項目別の記録は出せない
    checklist = "（確認項目を取得できませんでした。リリース全体として上の観点を確認してください）"
    blocking = ""
repl = {
    "{{REPOSITORY}}": repo, "{{PR_NUMBER}}": pr, "{{BASE_SHA}}": base, "{{HEAD_SHA}}": head,
    "{{VERIFICATION_EVIDENCE}}": part("evidence"),
    "{{COVERAGE}}": part("coverage"), "{{PULL_REQUESTS}}": part("prs"), "{{DIFF}}": part("diff"),
    "{{CHECKLIST_VERSION}}": version or "0",
    "{{CHECKLIST}}": checklist, "{{BLOCKING_POLICY}}": blocking, "{{REREVIEW}}": part("rereview"),
    "{{CHECK_SOURCE_HINT}}": ', "source": "current|carried_over"' if mode == "rereview" else "",
    "{{FINDING_HINT}}": ', "previousId": "前回の指摘ID（同じ指摘の再発のとき）", "discovery": "fix_induced|initial_miss|scope_added|unknown（新規のとき）", "stallCause": "unfixed|fix_ineffective|verification_insufficient|execution_failure|unknown（再発のとき）"' + (', "premiseChanged": "判断済みの指摘で、判断の前提が変わったときだけ何が変わったか"' if has_decisions else "") if has_prev else ', "previousId": "ユーザーが判断済みの指摘ID（同じ指摘のとき）", "premiseChanged": "判断済みの指摘で、判断の前提が変わったときだけ何が変わったか"' if has_decisions else "",
    "{{REREVIEW_FIELDS}}": ',\n  "previousFindings": [ { "id": "前回の指摘ID", "status": "resolved|unresolved", "evidence": "解消または未解消の根拠" } ],\n  "recheckScope": "再確認した範囲と選んだ理由"' if has_prev else "",
}
for key, value in repl.items():
    text = text.replace(key, value)
open(out, "w", encoding="utf-8").write(text)
PY
}

# lower_reasoning_effort <深さ>: 1段下げた推論の深さ（#5709）。lowと`default`（CLIの既定に任せる）はそのまま
lower_reasoning_effort() {
  case "$1" in
    xhigh) printf 'high' ;;
    high) printf 'medium' ;;
    medium) printf 'low' ;;
    *) printf '%s' "$1" ;;
  esac
}

# DeepSeekで実行するか（#6290。docs/deepseek.md）。`release_review_decide_deepseek`が決める
DEEPSEEK_ACTIVE=0
DEEPSEEK_MODEL=""
DEEPSEEK_KEY_DIR=""
DEEPSEEK_NOTE=""
DEEPSEEK_REVIEW_REASON=""
# DeepSeekへ回せないときに確認する担当の表示。空はClaudeの従来モデル（担当がCodexのジョブは`main`が入れる。#6305）
DEEPSEEK_FALLBACK_LABEL=""
# DeepSeekの回をCodexへ戻したか（結果に`executedAgent`を添える）
CODEX_FALLBACK_USED=0

# release_review_decide_deepseek <モデル> <owner/repo> <連携資料のディレクトリ> <共有トークンの照合結果> <文脈JSON>:
# 全体レビューに渡す資料がすべて公開と確かめられたときだけDeepSeekで実行する（判断1＝A: 非公開の資料がある回は
# ジョブの戻し先の担当で実行する）。戻すときは0を返して`DEEPSEEK_NOTE`に理由を残す。鍵を取得できないなど
# エラーにするときだけ非0（`DEEPSEEK_REVIEW_REASON`）。
#
# Claudeへ戻す回: 連携資料の取得に失敗した・Secrets/Variables名の照合結果がある・共有トークンの登録状況
# （利用元・更新日時）がある・利用者の判断理由（`decisions`）がある・資料に出るリポジトリを公開と確かめられない
release_review_decide_deepseek() {
  local model="$1" full_name="$2" dir="$3" shared="$4" ctx="$5" manifest="$3/manifest.json" rc=0 reason=""
  local -a repos=("$full_name" "guchi-apps/issue-deck")
  # shellcheck source=scripts/lib/deepseek-review.sh
  source "$SCRIPT_DIR/lib/deepseek-review.sh"
  if [[ "$(cat "$dir/fingerprint" 2>/dev/null)" == script-failed ]]; then
    reason="連携資料を取得できなかった"
  elif [[ -n "$shared" && "$shared" != "[]" && "$shared" != "null" ]]; then
    reason="共有トークンの登録状況を資料に含む"
  elif [[ -n "$ctx" ]] && jq -e '(.decisions // []) | length > 0' <<<"$ctx" >/dev/null 2>&1; then
    reason="利用者の判断理由を資料に含む"
  elif [[ -f "$manifest" ]] && jq -e '(.secretRegistrations // []) | length > 0' "$manifest" >/dev/null 2>&1; then
    reason="Secrets／Variablesの名前の照合結果を資料に含む"
  fi
  if [[ -z "$reason" && -f "$manifest" ]]; then
    local more
    if ! more="$(jq -r '[(.resolved // [])[]?.repository, (.apiContracts // [])[]?.provider,
        ((.linkedRepos // [])[]? | (.provider // .consumer))] | map(select(type == "string" and . != "")) | unique[]' "$manifest" 2>/dev/null)"; then
      reason="連携資料の一覧を読めなかった"
    else
      [[ -z "$more" ]] || mapfile -t -O "${#repos[@]}" repos <<<"$more"
    fi
  fi
  if [[ -n "$reason" ]]; then
    DEEPSEEK_NOTE="（${reason}ため、DeepSeekではなく${DEEPSEEK_FALLBACK_LABEL:-Claude（${claude_model}）}で確認します）"
    return 0
  fi
  deepseek_review_prepare "$model" "${repos[@]}" || rc=$?
  case "$rc" in
    0)
      DEEPSEEK_ACTIVE=1
      DEEPSEEK_MODEL="$model"
      DEEPSEEK_KEY_DIR="$DEEPSEEK_REVIEW_KEY_DIR"
      DEEPSEEK_NOTE="（公開リポジトリのため、DeepSeek（${model}）で確認します）"
      return 0
      ;;
    2)
      DEEPSEEK_NOTE="（${DEEPSEEK_REVIEW_REASON}ため、DeepSeekではなく${DEEPSEEK_FALLBACK_LABEL:-Claude（${claude_model}）}で確認します）"
      return 0
      ;;
    *) return 1 ;;
  esac
}

# run_agent <プロンプト> <出力> <ログ> [制限秒] [ターン数の上限] [Codexの推論の深さ]: AI CLIを読み取り専用で1回実行する。終了コードを返す
run_agent() {
  local prompt="$1" out="$2" log="$3" limit="${4:-$TIMEOUT_SECONDS}" max_turns="${5:-$MAX_TURNS}" effort="${6:-$CODEX_REASONING_EFFORT}"
  # **転記は残す**（#6334）。公開PRの行の使用量は転記から集計するため、Codexに`--ephemeral`を付けず、
  # DeepSeekは使い捨ての設定フォルダから転記を移させる
  case "$agent" in
  codex)
    local -a codex_args=(exec --sandbox read-only -m "$codex_model" --output-schema "$SCRIPT_DIR/prompts/release-review-result.schema.json" --output-last-message "$out" -C "$WORKTREE")
    [[ "$effort" == "default" ]] || codex_args+=(-c "model_reasoning_effort=\"$effort\"")
    (cd "$WORKTREE" && timeout -k 60 "$limit" "$codex_command" "${codex_args[@]}" <"$prompt" >"$log" 2>&1)
    ;;
  claude)
    local -a claude_args=(-p --model "$claude_model" --allowedTools Read Grep Glob)
    [[ "$max_turns" =~ ^[1-9][0-9]*$ ]] && claude_args+=(--max-turns "$max_turns")
    [[ -n "${claude_effort:-}" ]] && claude_args+=(--effort "$claude_effort")
    if [[ "$DEEPSEEK_ACTIVE" -eq 1 ]]; then
      # DeepSeek（#6290）は`claude-credit-run.sh`を通さない。モデルの指定・許可ツールはラッパーが決め直す
      (cd "$WORKTREE" && ISSUE_DECK_DEEPSEEK_MODEL="$DEEPSEEK_MODEL" ISSUE_DECK_DEEPSEEK_KEY_FILE="$DEEPSEEK_KEY_DIR/key" \
        ISSUE_DECK_DEEPSEEK_KEEP_TRANSCRIPT=1 \
        timeout -k 60 "$limit" "$SCRIPT_DIR/deepseek-claude-run.sh" "${claude_args[@]}" <"$prompt" >"$out" 2>"$log")
    else
      (cd "$WORKTREE" && timeout -k 60 "$limit" "$SCRIPT_DIR/claude-credit-run.sh" "${claude_args[@]}" <"$prompt" >"$out" 2>"$log")
    fi
    ;;
  *) agent_cli_unknown_kind "$agent" 2>"$log" ;;
  esac
}

# resolve_role_agent <役割の名前> <claudeモデルの指定> <codexモデルの指定> <推論の深さの指定>:
# 補完・相互作用の確認のモデルと推論の深さを「モデル<TAB>推論の深さ」で出す（#5957）。
# 指定が空・不正なものは本体（`claude_model`/`codex_model`と`claude_effort`/`CODEX_REASONING_EFFORT`）と同じにする。
# 不正な値でレビュー全体を失敗にはしない（補助の呼び出しの設定ミスで本体の確認まで止めない）
resolve_role_agent() {
  local label="$1" want_claude="$2" want_codex="$3" want_effort="$4" model effort
  case "$agent" in
  claude)
    model="$claude_model" effort="$claude_effort"
    if [[ -n "$want_claude" ]]; then
      [[ "$want_claude" =~ ^(fable|opus|sonnet|haiku)$ ]] && model="$want_claude" ||
        echo "warning: ${label}のClaudeモデルの指定が不正なため、本体と同じ${claude_model}で実行します: $want_claude" >&2
    fi
    if [[ -n "$want_effort" ]]; then
      [[ "$want_effort" =~ ^(low|medium|high|xhigh|max)$ ]] && effort="$want_effort" ||
        echo "warning: ${label}の推論の深さの指定が不正なため、本体と同じにします: $want_effort" >&2
    fi
    ;;
  codex)
    model="$codex_model" effort="$CODEX_REASONING_EFFORT"
    if [[ -n "$want_codex" ]]; then
      [[ "$want_codex" =~ ^[A-Za-z0-9._-]+$ ]] && model="$want_codex" ||
        echo "warning: ${label}のCodexモデルの指定が不正なため、本体と同じ${codex_model}で実行します: $want_codex" >&2
    fi
    if [[ -n "$want_effort" ]]; then
      [[ "$want_effort" =~ ^(default|low|medium|high|xhigh)$ ]] && effort="$want_effort" ||
        echo "warning: ${label}の推論の深さの指定が不正なため、本体と同じにします: $want_effort" >&2
    fi
    ;;
  esac
  printf '%s\t%s\n' "$model" "$effort"
}

# role_key <モデル> <推論の深さ>: 補完・相互作用の保存（`rsup.json`/`rint.json`）を作った設定の記録（#5957）。
# 本体と同じ設定は`main`（この記録を持たない版の保存も本体の設定で作られたものとして扱う）
role_key() {
  local main_model="$claude_model" main_effort="$claude_effort"
  [[ "$agent" == "codex" ]] && main_model="$codex_model" main_effort="$CODEX_REASONING_EFFORT"
  if [[ "$1" == "$main_model" && "$2" == "$main_effort" ]]; then
    printf 'main'
  else
    printf '%s:%s:%s' "$agent" "$1" "${2:-default}"
  fi
}

# reset_role_result <rsup|rint> <設定の記録>: 保存済みの補完・相互作用の結果を作った設定が今回と違えば捨てる（#5957。#5762と同じ考え）。
# バッチの結果は本体の設定のまま変わらないので残す
reset_role_result() {
  local name="$1" key="$2"
  if [[ "$(cat "$batch_dir/$name.assignee" 2>/dev/null || printf 'main')" != "$key" ]]; then
    rm -f "$batch_dir/$name.json" "$batch_dir/$name.fp" "$batch_dir/$name.hfp"
    [[ "$name" == "rsup" ]] && rm -f "$batch_dir/rsup.asked"
  fi
  printf '%s' "$key" >"$batch_dir/$name.assignee"
}

# run_agent_role <モデル> <推論の深さ> <プロンプト> <出力> <ログ> [制限秒]: 補完・相互作用の確認を、その役割のモデル・推論の深さで1回実行する（#5957）
run_agent_role() {
  local role_model="$1" role_effort="$2" rc=0
  shift 2
  case "$agent" in
  claude)
    local claude_model="$role_model" claude_effort="$role_effort"
    run_agent "$@" || rc=$?
    ;;
  codex)
    local codex_model="$role_model"
    run_agent "$1" "$2" "$3" "${4:-$TIMEOUT_SECONDS}" "$MAX_TURNS" "$role_effort" || rc=$?
    ;;
  *) run_agent "$@" || rc=$? ;;
  esac
  return "$rc"
}

# runner_host_prompt_text <owner/repo> <head SHA>: 実行ホスト（このランナーを起動したサブPCのpoller）の稼働情報の節（#4665）
# 「pollerの更新・再起動の証跡が無い」だけで項目を未確認にし、同じ更新要求が再レビューで繰り返されていたため、
# 確認できる事実（いま走っているpollerの版・候補を含むか）を渡す。**確認できないものは「確認できない」と書く**
runner_host_includes() {
  local full_name="$1" head="$2" root started includes="確認できない"
  root="$(cd "$SCRIPT_DIR/.." && pwd)"
  started="${POLLER_STARTED_COMMIT:-}"
  if [[ "$full_name" == "guchi-apps/issue-deck" && -n "$started" ]]; then
    if git -C "$root" merge-base --is-ancestor "$head" "$started" 2>/dev/null; then
      includes="含む（候補の変更はこのpollerで既に動いている）"
    elif git -C "$root" cat-file -e "${head}^{commit}" 2>/dev/null; then
      includes="含まない（pollerは候補より古い版で動いている）"
    fi
  elif [[ "$full_name" != "guchi-apps/issue-deck" ]]; then
    includes="対象外（pollerのコードはguchi-apps/issue-deckにあり、この候補はpollerを変えない）"
  fi
  printf '%s' "$includes"
}

# runner_host_fingerprint <owner/repo> <head SHA>: ホストの事実（起動時のコミット・候補を含むか）の指紋（#4799）。
# チェックアウトの現在のHEADは含めない（無関係なコミットで保存済みの結果が古くならないように）
runner_host_fingerprint() {
  printf '%s|%s' "${POLLER_STARTED_COMMIT:-}" "$(runner_host_includes "$1" "$2")"
}

runner_host_prompt_text() {
  local full_name="$1" head="$2" root started current includes
  root="$(cd "$SCRIPT_DIR/.." && pwd)"
  started="${POLLER_STARTED_COMMIT:-}"
  current="$(git -C "$root" rev-parse --short HEAD 2>/dev/null || true)"
  includes="$(runner_host_includes "$full_name" "$head")"
  printf '\n## 実行ホストの稼働情報（このレビューを起動したDeskMiniのpoller）\n\n'
  printf -- '- いま走っているpollerの版（起動時のコミット）: %s\n' "${started:-確認できない（申告の無い旧poller）}"
  printf -- '- チェックアウトの現在のHEAD: %s\n' "${current:-確認できない}"
  printf -- '- 起動時のコミットが候補headを含むか: %s\n\n' "$includes"
  printf '`host_compat`では、**コードの互換性**（旧pollerと新サーバー、新pollerと旧サーバーで動くか）と**実機の更新**（DeskMiniのpollerを更新・再起動する必要があるか）を分けて書きます。実機の更新が要ると書くのは、この候補にDeskMiniへ届く変更（`scripts/`など）があり、上の稼働情報で候補を含まないと分かる場合か、旧版のpollerでは動かない（非互換）と根拠を示せる場合だけです。サーバーへのデプロイだけで有効になる変更・互換性を確認できた変更に、更新・再起動を求めません。上の稼働情報で「含む」と分かっていれば、更新済みとして扱います。実機の更新が必要なときは、公開（mainへのマージ）の前に必要か公開後でよいかと、その理由を書きます。\n'
}

# result_depends_on_evidence <結果JSON>: その結果が統合検証の証跡（結果待ち・未確認）に左右されているか（#4632・#4767）
# **証跡を指す文言の未確認だけを依存に数える**（`reviewDependsOnEvidence`と同じ規則）。根拠の無い未確認は、何に
# 依存するか分からないので依存側へ倒す。poller更新のような運用の未確認・コードの未読は、証跡が更新されても変わらない
result_depends_on_evidence() {
  # 連携先の証跡を取得できた候補では、旧文言の未確認も含め全ての未確認を連携先の証跡の更新に依存させる（#4975）
  if [[ "${INTEGRATION_EVIDENCE_ACTIVE:-0}" == 1 ]]; then
    jq -e 'any(.checks[]?; .status == "unconfirmed") or ((.unverifiedScope // "") | tostring | length > 0)' "$1" >/dev/null 2>&1 && return 0
  fi
  jq -e --arg re "$EVIDENCE_TEXT_PATTERN" '
    any(.checks[]?; .status == "unconfirmed" and (((.evidence // "") | tostring) as $e | $e == "" or ($e | test($re; "i"))))
    or ((.unverifiedScope // "") | tostring | test($re; "i"))' "$1" >/dev/null 2>&1
}

# result_depends_on_host <結果JSON>: その結果が実行ホストの運用状態（pollerの更新・再起動）の未確認を持つか（#4799）
# 未確認の項目の根拠・未確認範囲が`HOST_TEXT_PATTERN`に当たるものだけ（`reviewDependsOnHost`と同じ規則）
result_depends_on_host() {
  jq -e --arg re "$HOST_TEXT_PATTERN" '
    any(.checks[]?; .status == "unconfirmed" and ((.evidence // "") | tostring | test($re; "i")))
    or ((.unverifiedScope // "") | tostring | test($re; "i"))' "$1" >/dev/null 2>&1
}

# invalidate_stale_batches <現在の証跡の指紋> [現在の確認項目の版]: 保存済みの結果のうち、やり直すものを捨てる（#4632・#4767）。
# やり直すのは「証跡に依存し、かつ保存時と指紋が違う（どちらかが取れない）」結果と、確認項目の版が今と違う結果だけ。
# それ以外（確認済み・証跡に依存しない未確認）は再利用する。相互作用の確認（`rint`）・実績の補完（`rsup`。#4768）も
# 同じ規則で捨てるほか、バッチを1つでもやり直すときは実行後に必ずやり直す（main側で捨てる）。
# 結果は`reuse_note`へ（画面のメッセージ用）。`batch_dir`は呼び出し元（main）のローカル変数を参照する
invalidate_stale_batches() {
  local cur_fp="$1" cur_ver="${2:-}" cur_hfp="${3:-}" f stem saved dropped=0 reused=0 dep_ev dep_host stale
  reuse_note=""
  for f in "$batch_dir"/r*.json; do
    [[ -e "$f" ]] || continue
    stem="${f%.json}"
    if [[ -n "$cur_ver" ]] && ! jq -e --arg v "$cur_ver" '(.checklistVersion // "" | tostring) == $v' "$f" >/dev/null 2>&1; then
      rm -f "$f" "$stem.fp" "$stem.hfp"
      [[ "$f" == */rint.json || "$f" == */rsup.json ]] || dropped=$((dropped + 1))
      continue
    fi
    dep_ev=0
    dep_host=0
    result_depends_on_evidence "$f" && dep_ev=1
    # 運用の未確認は、ホストの事実（起動時コミット・候補を含むか）が保存時と変わったら見直す（#4799）
    [[ -n "$cur_hfp" ]] && result_depends_on_host "$f" && dep_host=1
    if ((dep_ev == 0 && dep_host == 0)); then
      [[ "$f" == */rint.json || "$f" == */rsup.json ]] || reused=$((reused + 1))
      continue
    fi
    stale=0
    if ((dep_ev == 1)); then
      saved="$(cat "$stem.fp" 2>/dev/null || true)"
      [[ -n "$cur_fp" && -n "$saved" && "$saved" == "$cur_fp" ]] || stale=1
    fi
    if ((dep_host == 1)); then
      saved="$(cat "$stem.hfp" 2>/dev/null || true)"
      [[ -n "$saved" && "$saved" == "$cur_hfp" ]] || stale=1
    fi
    if ((stale == 0)); then
      [[ "$f" == */rint.json || "$f" == */rsup.json ]] || reused=$((reused + 1))
      continue
    fi
    rm -f "$f" "$stem.fp" "$stem.hfp"
    [[ "$f" == */rint.json || "$f" == */rsup.json ]] || dropped=$((dropped + 1))
  done
  if ((dropped > 0)); then
    rm -f "$batch_dir/rint.json" "$batch_dir/rint.fp" "$batch_dir/rint.hfp" "$batch_dir/rsup.json" "$batch_dir/rsup.fp" "$batch_dir/rsup.hfp"
    reuse_note="（検証証跡・実行ホストの状態が更新されたため、それに依存する${dropped}件を再評価します。確認済みの${reused}件は再利用）"
  fi
}

# reset_batches_for_assignee <担当:モデル>: 保存（`*.batches`）を作った担当・モデルが今回と違えば、丸ごと捨てて
# 最初から確認する（#5762）。バッチ・相互作用・補完のすべてが対象で、前の担当・モデルの結果は引き継がない。
# 担当の記録が無い保存（この記録を持たない版が作ったもの）は、何で確認したか分からないので同じく捨てる。
# 捨てた結果があれば`assignee_note`へ（画面のメッセージ用）。`batch_dir`は呼び出し元（main）のローカル変数を参照する
reset_batches_for_assignee() {
  local assignee="$1"
  assignee_note=""
  [[ "$(cat "$batch_dir/assignee" 2>/dev/null || true)" == "$assignee" ]] && return 0
  compgen -G "$batch_dir/r*.json" >/dev/null && assignee_note="（担当・モデルが保存済みの結果と違うため、最初から確認し直します）"
  rm -rf "$batch_dir"
  mkdir -p "$batch_dir"
  printf '%s' "$assignee" >"$batch_dir/assignee"
}

# prune_batch_dirs: 古い保存（`*.batches`）を消す。3日より古いものと、新しい順に`KEEP_BATCH_DIRS`件を超えた分（#4767）。
# 使用中の保存は直前に`touch`して最新にしてから呼ぶ
prune_batch_dirs() {
  local keep="$KEEP_BATCH_DIRS" d n=0
  find "$WORK_ROOT" -maxdepth 1 -name '*.batches' -mtime +3 -exec rm -rf {} + 2>/dev/null || true
  [[ "$keep" =~ ^[0-9]+$ ]] && ((keep >= 1)) || keep=1
  while IFS= read -r d; do
    [[ -n "$d" ]] || continue
    n=$((n + 1))
    if ((n > keep)); then rm -rf "$d"; fi
  done < <(ls -1dt "$WORK_ROOT"/*.batches 2>/dev/null || true)
}

# merge_batch_results <未実施のバッチ数>: 保存済みのバッチ結果（と相互作用の確認・実績の補完）を1つの結果へまとめる。
# 確認項目は、**相互作用の確認が根拠つきで報告した結果を優先する**（バッチをまたいでリリース全体として判断したもの。#4768）。
# 相互作用の確認が無い・報告していない項目は、全バッチが根拠つきの確認済み・非該当を報告したときだけ確認済みにする
# （確認済みと非該当が混ざれば確認済み）。報告の無いバッチ・未確認と報告したバッチが残れば、その理由を添えて未確認にする。
# ファイルは、含まれる全バッチ（巨大ファイルは全断片）で根拠つきの`reviewed`が揃ったもの、または補完で根拠つきの
# `reviewed`が報告されたものだけを確認済みとして出す。AIが報告したパスは`npath`で差分のパスへ揃えてから照合する
merge_batch_results() {
  local pending="$1" reused="${2:-0}" rerun="${3:-0}" int_reused="${4:-false}" idx
  local -a batch_results=() all_results=() batch_idxs=()
  for ((idx = 1; idx <= batch_count; idx++)); do
    if [[ -s "$batch_dir/r${idx}.json" ]]; then
      batch_results+=("$batch_dir/r${idx}.json")
      batch_idxs+=("$idx")
    fi
  done
  all_results=("${batch_results[@]}")
  [[ -s "$batch_dir/rint.json" ]] && all_results+=("$batch_dir/rint.json")
  local targets_json expected_json runner_json idxs_json sup_json='{}' sup_findings='[]'
  targets_json="$(printf '%s\n' "${files[@]}" | jq -Rsc 'split("\n") | map(select(. != ""))')"
  expected_json="$(cut -f1 "$batch_dir"/b*.files 2>/dev/null | jq -Rsc 'split("\n") | map(select(. != "")) | group_by(.) | map({key: .[0], value: length}) | from_entries')"
  runner_json="$(jq -sc '.' "$batch_dir/runner.entries" 2>/dev/null || printf '[]')"
  idxs_json="$(printf '%s\n' "${batch_idxs[@]:-}" | jq -Rsc 'split("\n") | map(select(. != "") | tonumber)')"
  [[ ${#all_results[@]} -gt 0 ]] || { jq -nc --argjson targets "$targets_json" --argjson fr "$runner_json" --argjson b "$batch_count" --argjson p "$pending" --arg v "$checklist_version" \
    '"'"'{state: "passed", targetFiles: $targets, fileReviews: $fr, inputFiles: 0, batches: $b, pendingBatches: $p, reusedBatches: 0, rerunBatches: 0}
      + (if $v == "" then {} else {checklistVersion: ($v | tonumber), checklistVersionStamped: true} end)'"'"'; return 0; }
  # 補完の結果は、聞き直したファイルの分だけを使う
  if [[ -s "$batch_dir/rsup.json" && -s "$batch_dir/rsup.asked" ]]; then
    sup_json="$(jq -c --arg wt "$WORKTREE" --rawfile asked "$batch_dir/rsup.asked" "$JQ_NPATH"'
      ($asked | split("\n") | map(select(. != ""))) as $a
      | [ (.fileReviews // [])[] | select(type == "object")
          | {file: ((.file // "") | npath($wt)), status, evidence: ((.evidence // "") | tostring)}
          | select(.file as $f | any($a[]; . == $f)) ]
      | group_by(.file) | map({key: .[0].file, value: .}) | from_entries' "$batch_dir/rsup.json" 2>/dev/null || printf '{}')"
    sup_findings="$(jq -c '[(.findings // [])[] | select(type == "object")]' "$batch_dir/rsup.json" 2>/dev/null || printf '[]')"
  fi

  local file_reviews
  file_reviews="$( ((${#batch_results[@]} > 0)) && jq -sc --argjson expected "$expected_json" --argjson runner "$runner_json" \
    --argjson sup "$sup_json" --arg wt "$WORKTREE" "$JQ_NPATH"'
      def has_ev: (.evidence // "") | tostring | test("\\S");
      . as $rs
      | ($expected | to_entries | map(
          .key as $f | .value as $n
          | [ $rs[] | (.fileReviews // []) | map(select(type == "object" and ((.file // "") | npath($wt)) == $f)) ] as $per
          | [ $per[][] | select(.status == "unreadable") ] as $bad
          | [ $per[] | map(select(.status == "reviewed" and has_ev)) | select(length > 0) | .[0] ] as $ok
          | ($sup[$f] // []) as $s
          | [ $s[] | select(.status == "reviewed" and has_ev) ] as $sok
          # バッチの取得不能は、補完で聞き直して根拠つきで確認できたら確認済みにする（#5690）
          | if ($bad | length) > 0 and ($sok | length) == 0 then {file: $f, status: "unreadable", evidence: (($bad[0].evidence // "確認できませんでした") | tostring | .[0:300])}
            elif ($ok | length) >= $n then {file: $f, status: "reviewed", evidence: ($ok | map(.evidence | tostring) | join(" / ") | .[0:480])}
            elif ($sok | length) > 0 then {file: $f, status: "reviewed", evidence: ("補完で確認: " + $sok[0].evidence | .[0:480]), supplemented: true}
            elif ([ $s[] | select(.status == "unreadable") ] | length) > 0 then {file: $f, status: "unreadable", evidence: ((first($s[] | select(.status == "unreadable")).evidence // "確認できませんでした") | .[0:300])}
            else empty end
        )) + $runner' "${batch_results[@]}" || printf '%s' "$runner_json")"

  jq -sc --argjson pending "$pending" --argjson targets "$targets_json" \
    --argjson fileReviews "$file_reviews" --argjson inputFiles "$input_files" --argjson batches "$batch_count" \
    --argjson reused "$reused" --argjson rerun "$rerun" --argjson intReused "$int_reused" \
    --argjson nb "${#batch_results[@]}" --argjson idxs "$idxs_json" --argjson supFindings "$sup_findings" \
    --argjson carried "${carried_files:-0}" --arg carrySha "${carry_src_head:0:7}" \
    --argjson lightIdx "$(for ((idx = 1; idx <= batch_count; idx++)); do is_light_batch "$idx" && printf '%s\n' "$idx"; done | jq -Rsc 'split("\n") | map(select(. != "") | tonumber)')" \
    --argjson lightFiles "${light_files:-0}" '
    . as $rs
    | def uniq_by_key: group_by([((.title // "") | ascii_downcase | gsub("[\\s\\p{P}\\p{S}]"; "")), .file]) | map(sort_by(if .blocking == false then 1 else 0 end) | .[0]);
      def has_ev: (.evidence // "") | tostring | test("\\S");
      def settled: (.status == "confirmed" or .status == "not_applicable") and has_ev;
    ($rs[:$nb]) as $br
    | ($rs[$nb:]) as $ir
    | {
      state: (if any($rs[]; .state == "needs_check") or any($rs[], {findings: $supFindings}; (.findings // []) | any(.blocking == true)) then "needs_check" else "passed" end),
      summary: ((if $carried > 0 then ["[引き継ぎ] \($carried)ファイルは前回（\($carrySha)）の確認を引き継ぎました（差分が同一）。"] else [] end)
        + [ $rs | to_entries[] | . as $e | ($e.value.summary // "") | select(. != "") | "[\(if $e.key < $nb then "バッチ\($idxs[$e.key])\(if ($lightIdx | index($idxs[$e.key])) != null then "（軽量）" else "" end)" else "相互作用の確認" end)] \(.[0:1500])" ]
        | join("\n") | .[0:19000]),
      checklistVersion: ([ $rs[] | .checklistVersion // empty ] | first),
      checklistVersionStamped: (if any($rs[]; .checklistVersionStamped == true) then true else null end),
      checks: (
        [ $rs[] | (.checks // [])[] | select(type == "object") | .id ] | unique | map(
          . as $id
          | ([ $ir[] | (.checks // [])[] | select(type == "object" and .id == $id) ] | first) as $ic
          | [ $br[] | ([ (.checks // [])[] | select(type == "object" and .id == $id) ] | first) ] as $per
          # 実際のバッチ番号で引く（`$per`は保存済みの結果の並びで、結果の無いバッチを詰めている）
          | ($per | to_entries | map({key: ($idxs[.key] | tostring), value: .value}) | from_entries) as $pm
          | [ range(1; $batches + 1) as $b | ($pm[$b | tostring] // null) as $c
              | select($c == null or ($c | settled | not))
              | "\(if $batches > 1 then "バッチ\($b): " else "" end)\(if $c == null then "報告がありません（未実施または報告の無いバッチ）" else ($c.evidence // "根拠が報告されていません" | tostring | if test("\\S") then .[0:300] else "根拠が報告されていません" end) end)" ] as $open
          | if $ic != null and ($ic.status == "confirmed" or $ic.status == "not_applicable" or $ic.status == "unconfirmed") and ($ic | has_ev) then
              # バッチ側の未確認を上書きしたときは、その根拠も併記する（何を相互作用の確認で解消とみなしたかを追えるように）
              {id: $id, status: $ic.status,
               evidence: ("[相互作用の確認] \($ic.evidence)"
                 + (if $ic.status != "unconfirmed" and ($open | length) > 0 then "／バッチ側の未確認: \($open | join(" / "))" else "" end) | .[0:1400]),
               source: ($ic.source // "current")}
            elif $carried > 0 then
              # 引き継ぎがある回のバッチの`checks`は変更ファイル分だけの確認。前回分と統合した判定が無ければ確認済みにしない（#5954）
              {id: $id, status: "unconfirmed",
               evidence: ("引き継いだファイル分の確認が統合されていません（相互作用の確認がこの項目を報告していません）"
                 + (if ($open | length) > 0 then "／バッチ側の未確認: \($open | join(" / "))" else "" end) | .[0:1400])}
            else
              if ($open | length) > 0 then
                  {id: $id, status: "unconfirmed", evidence: ($open | join(" / ") | .[0:1400])}
                else
                  {id: $id, status: (if any($per[]; .status == "confirmed") then "confirmed" else "not_applicable" end),
                   evidence: ($per | map(.evidence | tostring) | join(" / ") | .[0:1400]),
                   source: (if all($per[]; .source == "carried_over") then "carried_over" else "current" end)}
                end
            end)),
      # 相互作用の確認があれば、その未確認範囲を全体の値にする（#4799）。全バッチの後にバッチの未確認範囲を読んで
      # 解消・残存を判断したもので、バッチの時点の「他のバッチは未確認」を持ち越さない
      unverifiedScope: ((if ($ir | length) > 0 then [ $ir[] | .unverifiedScope // empty ] else [ $rs[] | .unverifiedScope // empty ] end)
        | map(tostring | select(test("\\S"))) | join(" / ") | if . == "" then null else .[0:1900] end),
      counterpartNotes: ([ ($rs[], $ir[]) | (.counterpartNotes // [])[] | tostring ] | unique | .[0:20]),
      # 全バッチ後の確認が項目を報告していれば、その判断（解消・残存）を正にする。無ければバッチの記載を集約する（#5378）
      crossRepoUnverified: ((if any($ir[]; has("crossRepoUnverified")) then [ $ir[] | (.crossRepoUnverified // [])[] ] else [ $rs[] | (.crossRepoUnverified // [])[] ] end)
        | map(select(type == "object" and ((.repository // "") | tostring | test("^[A-Za-z0-9-]+/[A-Za-z0-9._-]+$"))))
        | unique_by([.repository, .checkId]) | .[0:20]),
      findings: ([ ($rs[] | (.findings // [])[]), $supFindings[] ] | uniq_by_key | .[0:50]),
      affectedPullRequests: ([ $rs[] | (.affectedPullRequests // [])[] ] | unique),
      affectedFiles: ([ $rs[] | (.affectedFiles // [])[] ] | unique | .[0:200]),
      previousFindings: ([ $rs[] | (.previousFindings // [])[] ] | group_by(.id) | map(
        (map(select(.status == "unresolved")) | first) // (map(select(.status == "resolved" and ((.evidence // "") | length) > 0)) | first) // .[0])),
      recheckScope: ([ $rs[] | .recheckScope // empty ] | join(" / ") | if . == "" then null else .[0:1400] end),
      targetFiles: $targets,
      fileReviews: $fileReviews,
      supplementedFiles: ([ $fileReviews[] | select(.supplemented == true) ] | length),
      inputFiles: $inputFiles,
      batches: $batches,
      pendingBatches: $pending,
      reusedBatches: $reused,
      rerunBatches: $rerun,
      # 前回の確認を引き継いだファイル数（#5954）。サーバーの`normalizeCoverage`は読まない（ランナーの記録用）。
      # 引き継いだファイルも`fileReviews`には根拠つきの`reviewed`で載るが、`inputFiles`には数えない
      carriedFiles: (if $carried > 0 then $carried else null end),
      # 軽量バッチ（#5958）へ回したファイル数とバッチ番号。サーバーは読まない（ランナーの記録用）。
      # 軽量バッチの実績・指摘・確認項目は、他のバッチと同じ規則で`fileReviews`・`findings`・`checks`へ集約する
      lightFiles: (if $lightFiles > 0 then $lightFiles else null end),
      lightBatches: (if ($lightIdx | length) > 0 then $lightIdx else null end),
      integrationReused: (if $batches > 1 then $intReused else null end)
    }
    | with_entries(select(.value != null))' "${all_results[@]}"
}

# batch_running_label <実行中のバッチ番号…>: 進捗の文面の「バッチ2/5」「バッチ2・3/5を並列で確認中」の部分（#4769）
batch_running_label() {
  if (($# <= 1)); then
    printf 'バッチ%s/%s' "${1:-?}" "$batch_count"
  else
    local joined="$1" i
    for i in "${@:2}"; do joined+="・$i"; done
    printf 'バッチ%s/%sを並列で確認中' "$joined" "$batch_count"
  fi
}

# batch_progress_message <モード> <agent> <モデル> <実施済み> <再利用> <失敗数> <全ファイル数> <実行中のバッチ番号…>:
# 進捗の文面。分母は全バッチ数（`batch_count`）に揃え、完了は再利用を含めて数える（「完了2/5（再利用1）」。#4785）。
# 失敗したバッチがあるときは、新しいバッチを起動せず実行中のものの完了を待っているので、その旨を出す
batch_progress_message() {
  local mode="$1" ag="$2" model="$3" executed="$4" reused="$5" failed="$6" total="$7"
  shift 7
  local done_count=$((executed + reused)) note=""
  ((reused > 0)) && note="（再利用${reused}）"
  if ((failed > 0)); then
    printf '全体レビュー（%s）: 失敗したバッチがあり、実行中の%s本の完了を待っています（%s・%s・%s・完了%s/%s%s・全%sファイル）' \
      "$mode" "$#" "$ag" "$model" "$(batch_running_label "$@")" "$done_count" "$batch_count" "$note" "$total"
  else
    printf '全体レビュー（%s）を実行中です（%s・%s・%s・完了%s/%s%s・全%sファイル）' \
      "$mode" "$ag" "$model" "$(batch_running_label "$@")" "$done_count" "$batch_count" "$note" "$total"
  fi
}

# run_batch_job <バッチ番号> <作業ディレクトリ>: 1バッチを確認し、結果を`r<N>.json`へ保存する（#4769）。
# 並列に起動されるため、親の状態（変数・`finish`・共通の出力ファイル）には触れない。成否は作業ディレクトリの
# `rc`（0＝保存済み）と、失敗時の`message`・`diag`へ書き、報告は親がまとめて行う
# stamp_checklist_version <結果JSONのファイル>: AIが`checklistVersion`を返さなかった結果に、ランナーが渡した確認項目の版を補う（#5241）。
# 版の欠落をサーバーが「旧ランナーの結果」と誤判定しないため。AIが返していればそのまま、補ったときだけ
# `checklistVersionStamped: true`の印を付ける（サーバーは止める指摘の判定を従来どおり保守側に倒す）。
# サーバーから版を取れていない（空）ときは何もしない。保存点（バッチ・相互作用・補完）すべてから呼ぶ
stamp_checklist_version() {
  local f="$1" tmp
  [[ -n "$checklist_version" && -s "$f" ]] || return 0
  tmp="$f.stamp"
  if jq -c --argjson v "$checklist_version" \
    'if (.checklistVersion | type) == "number" then . else . + {checklistVersion: $v, checklistVersionStamped: true} end' "$f" >"$tmp" 2>/dev/null && [[ -s "$tmp" ]]; then
    mv "$tmp" "$f"
  else
    rm -f "$tmp"
  fi
}

# save_failed_log <バッチ番号> <ログ> <出力> <timeout|failed>: 失敗したバッチのAI CLIのログを保存（`*.batches`）へ残す（#5709）。
# 画面へ送る診断は末尾30行の抜粋だけで、作業ディレクトリのログは次の実行で消えるため、時間切れの原因を後から調べられなかった。
# 保存の掃除（`prune_batch_dirs`）と同じ寿命で消える。機密は含みうるのでサブPCの外へは出さない
save_failed_log() {
  local idx="$1" log="$2" out="$3" kind="$4" dest
  [[ -n "${batch_dir:-}" && -d "$batch_dir" ]] || return 0
  dest="$batch_dir/b${idx}.${kind}.log"
  {
    printf '# %s バッチ%s %s（agent=%s）\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$idx" "$kind" "${agent:-}"
    [[ -s "$log" ]] && cat "$log"
    if [[ "$out" != "$log" && -s "$out" ]]; then
      printf '\n# 最終応答\n'
      cat "$out"
    fi
  } >"$dest" 2>/dev/null || true
}

run_batch_job() {
  local idx="$1" jd="$2" result_file="$batch_dir/r${idx}.json" rc=0 cause excerpt
  # どこで終わっても`rc`を残す（親は`rc`の有無で終了を判定する。#4785）
  trap '[[ -e "$jd/rc" ]] || printf 1 >"$jd/rc"' EXIT
  local prompt="$jd/prompt" out="$jd/out" log="$jd/log"
  # 軽量バッチは軽量のモデル・推論の深さで確認する（#5958）。このジョブは別プロセスなので、ここで上書きしても他のバッチに影響しない。
  # Claudeは`run_agent`が`claude_model`・`claude_effort`を読み、Codexは推論の深さを引数（`base_effort`）で渡す
  local base_effort="$CODEX_REASONING_EFFORT"
  if is_light_batch "$idx"; then
    case "$agent" in
      claude) local claude_model="$light_model" claude_effort="$light_effort" ;;
      codex) local codex_model="$light_model" && base_effort="$light_effort" ;;
    esac
  fi
  find "$part_dir" -maxdepth 1 -type f -exec cp {} "$jd/" \;
  batch_coverage_text "$idx" >"$jd/coverage"
  cp "$batch_dir/b${idx}.diff" "$jd/diff"
  if ! build_prompt "$prompt" "$jd"; then
    printf 'レビュー用のプロンプトを準備できませんでした（バッチ%s/%s・AI CLIは起動していません）' "$idx" "$batch_count" >"$jd/message"
    diag_payload unknown "" "$ERR_FILE" prepare >"$jd/diag"
    printf '1' >"$jd/rc"
    return 0
  fi
  run_agent "$prompt" "$out" "$log" "$TIMEOUT_SECONDS" "$MAX_TURNS" "$base_effort" || rc=$?
  local retried=0 used_turns="$MAX_TURNS"
  if ((rc != 0)) && [[ "$agent" == "claude" && "$(diag_ai_cause "$rc" "$log" "$out")" == turn_limit ]] && [[ "$RETRY_MAX_TURNS" =~ ^[1-9][0-9]*$ ]]; then
    # ターン数の上限で止まったバッチだけを、上限（ターン数・時間）を上げて1回だけやり直す（#4785）。
    # claude CLIの`-p`出力には実際に使ったターン数が出ないため、やり直したことと適用した上限だけを残す
    echo "バッチ${idx}がターン数の上限 ${MAX_TURNS} に達したため、上限 ${RETRY_MAX_TURNS}・${RETRY_TIMEOUT_SECONDS}秒でやり直します" >&2
    retried=1
    used_turns="$RETRY_MAX_TURNS"
    rc=0
    run_agent "$prompt" "$out" "$log" "$RETRY_TIMEOUT_SECONDS" "$RETRY_MAX_TURNS" "$base_effort" || rc=$?
  fi
  local timeout_retried=0 retry_effort="$base_effort"
  if ((rc == 124 || rc == 137)) && ((retried == 0)) && [[ "$TIMEOUT_RETRY" == "1" ]]; then
    # 時間切れのバッチを1回だけやり直す（#5709）。時間切れの回のログは原因を調べられるよう残してから上書きする
    save_failed_log "$idx" "$log" "$out" timeout
    [[ "$agent" == "codex" ]] && retry_effort="$(lower_reasoning_effort "$base_effort")"
    echo "バッチ${idx}が時間切れ（終了コード ${rc}）になったため、1回だけやり直します$([[ "$agent" == "codex" ]] && printf '（推論の深さ %s）' "$retry_effort")" >&2
    timeout_retried=1
    rc=0
    run_agent "$prompt" "$out" "$log" "$TIMEOUT_SECONDS" "$MAX_TURNS" "$retry_effort" || rc=$?
  fi
  if ((rc != 0)); then
    cause="$(diag_ai_cause "$rc" "$log" "$out")"
    excerpt="$log"
    [[ -s "$log" ]] || excerpt="$out"
    save_failed_log "$idx" "$log" "$out" failed
    printf '全体レビューを完走できませんでした（バッチ%s/%s・終了コード %s%s%s）' "$idx" "$batch_count" "$rc" \
      "$([[ "$cause" == turn_limit ]] && printf '・ターン数の上限 %s に到達%s' "$used_turns" "$([[ $retried == 1 ]] && printf '（上限を上げてやり直しても同じ）')")" \
      "$([[ "$cause" == timeout && $timeout_retried == 1 ]] && printf '・やり直しても時間切れ')" >"$jd/message"
    diag_payload "$cause" "$rc" "$excerpt" review >"$jd/diag"
    if [[ "$cause" == timeout && $timeout_retried == 1 ]]; then
      local timeout_diag
      timeout_diag="$(jq -c '.diagnostic += {timeoutRetried: true}' "$jd/diag" 2>/dev/null || true)"
      [[ -n "$timeout_diag" ]] && printf '%s' "$timeout_diag" >"$jd/diag"
    fi
    if [[ "$cause" == turn_limit ]]; then
      local diag_tmp
      diag_tmp="$(jq -c --argjson retried "$([[ $retried == 1 ]] && echo true || echo false)" --argjson turns "$used_turns" \
        '.diagnostic += {turnLimitRetried: $retried, maxTurns: $turns}' "$jd/diag" 2>/dev/null || true)"
      [[ -n "$diag_tmp" ]] && printf '%s' "$diag_tmp" >"$jd/diag"
    fi
    printf '%s' "$rc" >"$jd/rc"
    return 0
  fi
  if ! extract_result_json "$out" >"$result_file.tmp" || [[ ! -s "$result_file.tmp" ]]; then
    rm -f "$result_file.tmp"
    printf '全体レビューの結果（バッチ%s/%s）をJSONとして読めませんでした' "$idx" "$batch_count" >"$jd/message"
    diag_payload parse_failed "" "$out" finalize >"$jd/diag"
    printf '1' >"$jd/rc"
    return 0
  fi
  # 指紋を先に書く（結果だけが残り指紋の無い状態は、証跡に依存する結果なら再評価に倒れる）
  printf '%s' "$evidence_fp" >"${result_file%.json}.fp"
  printf '%s' "$host_fp" >"${result_file%.json}.hfp"
  stamp_checklist_version "$result_file.tmp"
  mv "$result_file.tmp" "$result_file"
  printf '0' >"$jd/rc"
}

# retry_note <ログファイル> <工程> <試行> <最大> [stderrファイル]: 一過性の失敗でやり直した事実を診断の抜粋へ残す（#5350）
# 原因の特定を妨げないよう、各試行のstderrをそのまま残す
retry_note() {
  local log="$1" what="$2" n="$3" max="$4" errf="${5:-}"
  {
    printf '[retry %s/%s] %s failed\n' "$n" "$max" "$what"
    [[ -n "$errf" && -s "$errf" ]] && tail -n 5 "$errf"
  } >>"$log" 2>/dev/null || true
  printf 'release-review: %s failed (attempt %s/%s)\n' "$what" "$n" "$max" >&2
}

retry_sleep() { sleep "${RELEASE_REVIEW_RETRY_DELAY:-2}"; }

main() {
  local owner="$1" repo="$2" pr_number="$3" base_sha="$4" head_sha="$5"
  JOB_ID="$6"
  local agent="$7" claude_model="${8:-}" codex_model="${9:-}" deepseek_model="${10:-}" codex_fallback="${11:-}"
  [[ "$codex_fallback" =~ ^[A-Za-z0-9._-]+$ ]] || codex_fallback=""
  local full_name="$owner/$repo" prompt_file output_file log_file ai_json
  local total_files=0 prs_text=""
  local -a files=() fix_files=() added_prs=() unrelated_prs=()
  local ctx_json="" ctx_mode="initial" effective_mode="initial" deny_reason="" prev_head="" fix_prs_json="[]"
  local checklist_version="" fix_diff_count=0
  local batch_dir="" batch_count=0 input_files=0 codex_command="" evidence_fp="" host_fp="" reuse_note="" assignee_note=""

  trap cleanup EXIT
  # 前回届かなかった完了報告があれば再送する（#5475）
  review_flush_pending
  # 想定外の失敗でstderrの末尾を診断へ載せるため、写しを取る（端末への出力はそのまま残る）
  ERR_FILE="$(mktemp "${TMPDIR:-/tmp}/issue-deck-release-review-err.XXXXXX")"
  exec 2> >(tee -a "$ERR_FILE" >&2)
  TMUX_SESSION_NAME="${TMUX_SESSION_NAME:-}"
  for tool in git jq timeout; do
    command -v "$tool" >/dev/null 2>&1 || { echo "Error: $tool コマンドが見つかりません。" >&2; exit 1; }
  done
  [[ "$pr_number" =~ ^[1-9][0-9]*$ && "$base_sha" =~ ^[0-9a-f]{40,64}$ && "$head_sha" =~ ^[0-9a-f]{40,64}$ ]] || {
    finish failed "PR番号またはSHAが不正です"
    return 0
  }
  case "$agent" in
    claude) [[ "$claude_model" =~ ^(fable|opus|sonnet)$ ]] || { finish failed "受け取ったClaudeモデルが不正です: $claude_model"; return 0; } ;;
    codex) [[ "$codex_model" =~ ^[A-Za-z0-9._-]+$ ]] || { finish failed "受け取ったCodexモデルが不正です: $codex_model"; return 0; } ;;
    *) finish failed "受け取った担当が不正です: $agent"; return 0 ;;
  esac
  # 本体のClaudeの推論の深さと、補完・相互作用の確認のモデル・推論の深さ（#5957）
  local claude_effort="$CLAUDE_EFFORT" sup_model sup_effort int_model int_effort
  IFS=$'\t' read -r sup_model sup_effort < <(resolve_role_agent 確認実績の補完 "$SUPPLEMENT_CLAUDE_MODEL" "$SUPPLEMENT_CODEX_MODEL" "$SUPPLEMENT_EFFORT")
  IFS=$'\t' read -r int_model int_effort < <(resolve_role_agent 相互作用の確認 "$INTEGRATION_CLAUDE_MODEL" "$INTEGRATION_CODEX_MODEL" "$INTEGRATION_EFFORT")
  # 軽量バッチ（docs・テストなど）のモデル・推論の深さ（#5958）
  local light_model light_effort
  IFS=$'\t' read -r light_model light_effort < <(resolve_role_agent 軽量バッチ "$LIGHT_CLAUDE_MODEL" "$LIGHT_CODEX_MODEL" "$LIGHT_EFFORT")

  release_progress_init '["prepare","diff","review","finalize"]'
  release_progress_set prepare 0 "$RUNNING_MESSAGE"
  review_report running "$RUNNING_MESSAGE"
  heartbeat_start
  LOCAL_PATH="$(local_repo_resolve_path "$full_name")"
  mkdir -p "$WORK_ROOT"
  WORKTREE="$WORK_ROOT/${repo}-${pr_number}-${head_sha:0:12}"
  rm -rf "$WORKTREE"
  # クローンを変更する操作は、統合検証と並行しても衝突しないようクローン単位のロックで直列化し、
  # 失敗の証拠（stderr）を握りつぶさず診断へ載せる（#5349）
  local prep_err
  prep_err="$(mktemp "${TMPDIR:-/tmp}/issue-deck-release-review-preperr.XXXXXX")"
  prepare_clone() {
    git -C "$LOCAL_PATH" worktree prune 2>>"$prep_err" || true
    git -C "$LOCAL_PATH" fetch --quiet origin main "$head_sha" 2>>"$prep_err" ||
      git -C "$LOCAL_PATH" fetch --quiet origin 2>>"$prep_err" ||
      echo "warning: git fetch に失敗しました" >>"$prep_err"
    git -C "$LOCAL_PATH" cat-file -e "${base_sha}^{commit}" 2>>"$prep_err" &&
      git -C "$LOCAL_PATH" cat-file -e "${head_sha}^{commit}" 2>>"$prep_err" || return 10
    git_retry 3 git -C "$LOCAL_PATH" worktree add --detach "$WORKTREE" "$head_sha" >/dev/null 2>>"$prep_err" || return 11
  }
  local prep_rc=0
  clone_lock_run "$LOCAL_PATH" prepare_clone || prep_rc=$?
  if ((prep_rc == 10)); then
    finish failed "対象のコミットを取得できません（base ${base_sha:0:7} / head ${head_sha:0:7}）" \
      "$(diag_payload target_missing "" "$prep_err" prepare)"
    rm -f "$prep_err"
    return 0
  elif ((prep_rc != 0)); then
    finish failed "レビュー用の作業ディレクトリを作成できませんでした（head ${head_sha:0:7}）" \
      "$(diag_payload target_missing "" "$prep_err" prepare)"
    rm -f "$prep_err"
    return 0
  fi
  rm -f "$prep_err"

  # AIのネットワーク権限を増やさず、候補が参照する固定タグの共有コードを先に用意する（#4690）。
  local dependency_dir
  dependency_dir="$(mktemp -d "$WORKTREE/.release-review-dependencies.XXXXXX")"
  python3 "$SCRIPT_DIR/release-review-dependencies.py" "$WORKTREE" "$SCRIPT_DIR/.." "$dependency_dir" >"$dependency_dir/prompt"
  # 別repoの連携先（Issue/PR）の実装・運用証跡も、利用者の送付なしに固定SHAで取得する（#4975）。失敗してもレビューは止めない
  local integration_dir
  integration_dir="$(mktemp -d "$WORKTREE/.release-review-integrations.XXXXXX")"
  python3 "$SCRIPT_DIR/release-review-integrations.py" "$WORKTREE" "$full_name" "$base_sha" "$head_sha" "$integration_dir" \
    >"$integration_dir/prompt" 2>/dev/null || {
    # 空資料にして正常扱いにしない。取得不能として資料と指紋へ残す
    printf '\n## 連携先の実装・運用証跡（ランナーが固定SHAで自動取得）\n\n連携先の自動取得スクリプトが異常終了しました。連携先の証跡は取得不能として扱い、関連する未確認を合格にも対象外にもしません。\n' >"$integration_dir/prompt"
    printf 'script-failed' >"$integration_dir/fingerprint"
  }

  # 差分の材料。ファイルごとの差分を、予算の範囲でバッチへ詰める（#4615）。
  # **入力へ載せることは確認の実績ではない。** 容量を超えた分は次のバッチで確認し、省略・黙った除外はしない
  release_progress_set diff 1 "リリースの差分を取得しています"
  review_report running ""
  # 差分の取得失敗を「差分なし・合格」に化けさせない（#5311）。プロセス置換では`git diff`の失敗が拾えず、
  # 空の一覧が「差分がありません」として合格になり、サーバーには版の無い（旧ランナー扱いの）結果として届いていた
  local diff_list diff_err try max_tries="${RELEASE_REVIEW_RETRY_MAX:-3}"
  diff_list="$(mktemp "${TMPDIR:-/tmp}/issue-deck-release-review-diff.XXXXXX")"
  diff_err="$(mktemp "${TMPDIR:-/tmp}/issue-deck-release-review-differr.XXXXXX")"
  # 取得失敗と「差分0件だがコミットはファイルを変更している」は、一過性の可能性があるので数回やり直す（#5350）。
  # 本当に差が無い（変更を持つコミットが無い）ときは、やり直さず従来どおり合格にする
  local diff_state="failed" changed_by_commits="unknown" diff_fail_msg=""
  for ((try = 1; try <= max_tries; try++)); do
    diff_state="failed"
    if git -C "$WORKTREE" diff --name-only "$base_sha...$head_sha" >"$diff_list" 2>"$diff_err.cur"; then
      mapfile -t files <"$diff_list"
      total_files="${#files[@]}"
      if ((total_files > 0)); then
        diff_state="ok"
        break
      fi
      changed_by_commits="unknown"
      if git -C "$WORKTREE" log --no-merges --name-only --format= "$base_sha..$head_sha" >"$diff_list" 2>>"$diff_err.cur"; then
        changed_by_commits="$(grep -c . "$diff_list" || true)"
      fi
      if [[ "$changed_by_commits" == "0" ]]; then
        diff_state="empty"
        break
      fi
      printf 'git diff --name-only %s...%s returned no files, but commits in %s..%s change files (%s).\n' \
        "${base_sha:0:7}" "${head_sha:0:7}" "${base_sha:0:7}" "${head_sha:0:7}" "${changed_by_commits:-unknown}" >>"$diff_err.cur"
      diff_fail_msg="リリースの差分が0件と判定されましたが、対象のコミットはファイルを変更しています。差分を正しく取得できていないため、レビューを完了できませんでした"
    else
      diff_fail_msg="リリースの差分を取得できませんでした（base ${base_sha:0:7} / head ${head_sha:0:7}）"
    fi
    retry_note "$diff_err" "git diff --name-only" "$try" "$max_tries" "$diff_err.cur"
    ((try < max_tries)) && retry_sleep
  done
  rm -f "$diff_err.cur"
  if [[ "$diff_state" == "failed" ]]; then
    finish failed "$diff_fail_msg" "$(diag_payload target_missing "" "$diff_err" diff)"
    rm -f "$diff_list" "$diff_err"
    return 0
  fi
  if [[ "$diff_state" == "empty" ]]; then
    rm -f "$diff_list" "$diff_err"
    finish succeeded "差分がありません" \
      "$(jq -nc '{state: "passed", summary: "mainとの差分がありません", findings: [], totalFiles: 0, reviewedFiles: 0, targetFiles: [], fileReviews: [], inputFiles: 0}')"
    return 0
  fi
  rm -f "$diff_list" "$diff_err"
  batch_dir="$WORK_ROOT/${repo}-${pr_number}-${base_sha:0:12}-${head_sha:0:12}-${DIFF_BUDGET_BYTES}-f${MAX_FILES_PER_BATCH}.batches"
  mkdir -p "$batch_dir"
  # バッチの割り振り（`plan_batches`）は、引き継ぎ元を確認項目の版で選ぶため、版を取得した後に行う（#5954）
  # 保存済みの結果は、証跡が更新されていれば証跡に依存するものだけ再評価する（#4632）。
  # 同じSHAでも、前回が統合検証の実行中に作った「未確認」を新しい証跡の下で使い続けない
  evidence_fp="$(evidence_fingerprint "$full_name" "$pr_number" "$base_sha" "$head_sha")"
  if [[ -n "$evidence_fp" ]]; then
    evidence_fp="${evidence_fp}:shared-$(cat "$dependency_dir/fingerprint")"
    evidence_fp="${evidence_fp}:integ-$(cat "$integration_dir/fingerprint" 2>/dev/null || true)"
  fi
  INTEGRATION_EVIDENCE_ACTIVE=0
  [[ -s "$integration_dir/fingerprint" ]] && INTEGRATION_EVIDENCE_ACTIVE=1
  prs_text="$(git -C "$WORKTREE" log --format='- %s' "$base_sha..$head_sha" | head -n 200)"

  # 再レビューの文脈（#4559）。引き継げるかは、サーバーの判定（base・版・履歴）に、ここで実測した事実
  # （前回の対象を取得できるか・修正と無関係なPRが加わっていないか）を重ねて決める
  ctx_json="$(fetch_review_context)" || ctx_json=""
  if [[ -n "$ctx_json" ]]; then
    ctx_mode="$(jq -r '.mode // "initial"' <<<"$ctx_json")"
    effective_mode="$ctx_mode"
    deny_reason="$(jq -r 'if .mode == "rereview" then "" else (.fullReviewReason // "") end' <<<"$ctx_json")"
    prev_head="$(jq -r '.previous.headSha // ""' <<<"$ctx_json")"
    checklist_version="$(jq -r '.checklistVersion // empty' <<<"$ctx_json")"
    fix_prs_json="$(jq -c '.fixPrNumbers // []' <<<"$ctx_json")"
  fi
  # 共有トークンの登録状況が変わったら、影響する未確認を再評価する（取得不能もその状態として指紋に入る）
  shared_matched="$(shared_token_matches "${ctx_json:-{\}}" "$integration_dir" "$prs_text")"
  if [[ -n "$evidence_fp" ]]; then
    evidence_fp="${evidence_fp}:tok-$(shared_token_generation "$shared_matched" | sha256sum | cut -c1-16)"
  fi
  # 公開リポジトリの全体レビューをDeepSeekで実行するか（#6290）。資料がすべて公開と確かめられた回だけ
  if [[ -n "$deepseek_model" && "$agent" == claude ]]; then
    DEEPSEEK_FALLBACK_LABEL="${codex_fallback:+Codex（${codex_fallback}）}"
    if ! release_review_decide_deepseek "$deepseek_model" "$full_name" "$integration_dir" "$shared_matched" "${ctx_json:-}"; then
      finish failed "DeepSeekで全体レビューを実行できませんでした: $DEEPSEEK_REVIEW_REASON" "$(diag_payload prepare_failed "" "" prepare)"
      return 0
    fi
    # 担当がCodexのジョブをDeepSeekへ回せない回は、Codexで確認する（#6305）。役割ごとのモデルも解き直す
    if [[ "$DEEPSEEK_ACTIVE" -eq 0 && -n "$codex_fallback" ]]; then
      agent=codex codex_model="$codex_fallback" CODEX_FALLBACK_USED=1
      # 実行中の担当表示もCodexにする（#6321）
      RELEASE_PROGRESS_EXECUTED_AGENT=codex
      release_progress_set diff 1 "$DEEPSEEK_NOTE"
      review_report running "$RUNNING_MESSAGE"
      IFS=$'\t' read -r sup_model sup_effort < <(resolve_role_agent 確認実績の補完 "$SUPPLEMENT_CLAUDE_MODEL" "$SUPPLEMENT_CODEX_MODEL" "$SUPPLEMENT_EFFORT")
      IFS=$'\t' read -r int_model int_effort < <(resolve_role_agent 相互作用の確認 "$INTEGRATION_CLAUDE_MODEL" "$INTEGRATION_CODEX_MODEL" "$INTEGRATION_EFFORT")
      IFS=$'\t' read -r light_model light_effort < <(resolve_role_agent 軽量バッチ "$LIGHT_CLAUDE_MODEL" "$LIGHT_CODEX_MODEL" "$LIGHT_EFFORT")
    fi
  fi
  local assignee_key
  assignee_key="$agent:$([[ "$agent" == "codex" ]] && printf '%s' "$codex_model" || printf '%s' "$claude_model")"
  # Claudeの推論の深さを指定した回は記録にも含める（未指定は従来の記録のまま。#5957）
  [[ "$agent" == "claude" && -n "$claude_effort" ]] && assignee_key+=":$claude_effort"
  # 軽量バッチへ分ける回は、その設定も記録に含める（#5958）。分けるかどうかでバッチの割り振りが変わり、軽量バッチの
  # モデルが変われば結果も変わるので、保存（`*.batches`）と引き継ぎ元はこの記録が同じものだけを使う
  [[ "$LIGHT_FILES" == "1" ]] && assignee_key+=":light=$(role_key "$light_model" "$light_effort")"
  # DeepSeekで確認する回は記録にも含める（#6290）。Claudeで確認した保存と混ぜない
  [[ "$DEEPSEEK_ACTIVE" -eq 1 ]] && assignee_key+=":deepseek=$DEEPSEEK_MODEL"
  reset_batches_for_assignee "$assignee_key"
  # 補完・相互作用の確認は、本体と別の設定で作った保存だけを捨てる（バッチの結果は残す。#5957）
  reset_role_result rsup "$(role_key "$sup_model" "$sup_effort")"
  reset_role_result rint "$(role_key "$int_model" "$int_effort")"
  touch "$batch_dir"
  prune_batch_dirs
  assignee_note+="$DEEPSEEK_NOTE"
  host_fp="$(runner_host_fingerprint "$full_name" "$head_sha")"
  prepare_carry "$assignee_key" "${checklist_version:-}"
  plan_batches
  invalidate_stale_batches "$evidence_fp" "$checklist_version" "$host_fp"
  reuse_note="${assignee_note}${reuse_note}"
  ((carried_files > 0)) &&
    reuse_note+="（前回から差分が変わっていない${carried_files}ファイルは前回（${carry_src_head:0:7}）の確認を引き継ぎ、${input_files}ファイルを確認します）"
  ((light_files > 0)) &&
    reuse_note+="（docs・テストなど${light_files}ファイルは軽量バッチ${light_batches}本で確認します・${light_model}）"
  mkdir -p "$WORK_ROOT"
  local fix_files_file="$WORK_ROOT/${repo}-${pr_number}-${head_sha:0:12}.fixfiles"
  local fix_diff_file="$WORK_ROOT/${repo}-${pr_number}-${head_sha:0:12}.fixdiff"
  : >"$fix_files_file"
  : >"$fix_diff_file"
  if [[ "$prev_head" =~ ^[0-9a-f]{40,64}$ ]]; then
    git -C "$LOCAL_PATH" fetch --quiet origin "$prev_head" 2>/dev/null || true
    if git -C "$LOCAL_PATH" cat-file -e "${prev_head}^{commit}" 2>/dev/null; then
      mapfile -t fix_files < <(git -C "$WORKTREE" diff --name-only "$prev_head" "$head_sha" 2>/dev/null)
      fix_diff_count="${#fix_files[@]}"
      printf '%s\n' "${fix_files[@]}" >"$fix_files_file"
      git -C "$WORKTREE" diff "$prev_head" "$head_sha" 2>/dev/null | head -c 100000 >"$fix_diff_file" || true
      mapfile -t added_prs < <(git -C "$WORKTREE" log --merges --format='%s' "$prev_head..$head_sha" 2>/dev/null |
        sed -nE 's/^Merge pull request #([0-9]+).*/\1/p' | sort -un)
      if ((${#added_prs[@]} > 0)); then
        mapfile -t unrelated_prs < <(jq -rn --argjson added "$(printf '%s\n' "${added_prs[@]}" | jq -Rsc 'split("\n") | map(select(. != "") | tonumber)')" \
          --argjson fix "$fix_prs_json" '$added - $fix | .[]')
      fi
      if [[ "$effective_mode" == "rereview" && ${#unrelated_prs[@]} -gt 0 ]]; then
        effective_mode="initial"
        deny_reason="修正と無関係なPR（$(printf '#%s ' "${unrelated_prs[@]}" | sed 's/ $//')）が加わったため、対象全体を確認します"
      fi
    elif [[ "$effective_mode" == "rereview" ]]; then
      effective_mode="initial"
      deny_reason="前回の対象（${prev_head:0:7}）を取得できないため、対象全体を確認します"
    fi
  fi

  prompt_file="$WORK_ROOT/${repo}-${pr_number}-${head_sha:0:12}.prompt"
  output_file="$WORK_ROOT/${repo}-${pr_number}-${head_sha:0:12}.out"
  log_file="$WORK_ROOT/${repo}-${pr_number}-${head_sha:0:12}.log"
  # 差分などの大きな本文は引数・環境変数に載せない（Linuxは1引数128KiBまでで、超えるとexecveが
  # E2BIG＝終了コード126になる。#4316）。ファイルへ書き、Pythonにはパスだけを渡す
  part_dir="$WORK_ROOT/${repo}-${pr_number}-${head_sha:0:12}.parts"
  rm -rf "$part_dir"
  mkdir -p "$part_dir"
  printf '%s' "$prs_text" >"$part_dir/prs"
  # 統合検証の証跡（#4616）。AIは読み取り専用でテストを実行できないため、同じ対象の結果だけを渡す
  evidence_prompt_text "$full_name" "$pr_number" "$base_sha" "$head_sha" >"$part_dir/evidence"
  runner_host_prompt_text "$full_name" "$head_sha" >>"$part_dir/evidence"
  cat "$dependency_dir/prompt" >>"$part_dir/evidence"
  cat "$integration_dir/prompt" >>"$part_dir/evidence"
  shared_token_prompt_text "$shared_matched" >>"$part_dir/evidence"
  if [[ -n "$checklist_version" ]]; then
    jq -r '.checklistPrompt // ""' <<<"$ctx_json" >"$part_dir/checklist"
    jq -r '.blockingPolicy // ""' <<<"$ctx_json" >"$part_dir/blocking"
  fi
  local ctx_safe="${ctx_json:-}"
  [[ -n "$ctx_safe" ]] || ctx_safe='{}'
  review_context_text "$ctx_safe" "$effective_mode" "$deny_reason" "$fix_files_file" "$fix_diff_file" >"$part_dir/rereview"
  review_decisions_text "$ctx_safe" >>"$part_dir/rereview"
  printf '%s' "${checklist_version:-}" >"$part_dir/version"
  printf '%s' "$effective_mode" >"$part_dir/mode"
  printf '%s' "$(jq -e '.previous != null' <<<"$ctx_safe" >/dev/null 2>&1 && echo yes || echo no)" >"$part_dir/hasprev"
  printf '%s' "$(jq -e '(.decisions // []) | length > 0' <<<"$ctx_safe" >/dev/null 2>&1 && echo yes || echo no)" >"$part_dir/hasdecisions"

  case "$agent" in
    codex)
      codex_command="$(agent_cli_codex_command)"
      command -v "$codex_command" >/dev/null 2>&1 || {
        finish failed "Codex CLIが見つかりません" "$(diag_payload launch_failed "" "" review)"
        return 0
      }
      ;;
    claude)
      command -v claude >/dev/null 2>&1 || {
        finish failed "claude CLIが見つかりません" "$(diag_payload launch_failed "" "" review)"
        return 0
      }
      ;;
    *)
      finish failed "受け取った担当が不正です: $agent"
      return 0
      ;;
  esac

  # バッチごとに確認する。保存済みの結果（同じbase・head・予算）は再利用して続きから再開する。
  # 確認するバッチは上限（`PARALLEL`）まで同時に起動する（#4769）。起動は番号順なので、実行予算で残るのは後ろのバッチ
  local mode_label executed=0 reused_batches=0 idx result_file rc remaining=0 parallel="$PARALLEL"
  local -a todo=() run_idxs=() run_pids=() failed_idxs=() keep_idxs=() keep_pids=()
  local next=0 k jd changed=1 fail_message="" fail_diag="" done_pid="" known pid
  [[ "$parallel" =~ ^[1-9][0-9]*$ ]] || parallel=3
  mode_label="$([[ "$effective_mode" == "rereview" ]] && echo 再レビュー || echo 全体確認)"
  for ((idx = 1; idx <= batch_count; idx++)); do
    result_file="$batch_dir/r${idx}.json"
    if [[ -s "$result_file" ]] && jq -e 'type == "object"' "$result_file" >/dev/null 2>&1; then
      reused_batches=$((reused_batches + 1))
      continue
    fi
    if ((${#todo[@]} >= MAX_BATCHES_PER_RUN)); then
      remaining=$((remaining + 1))
      continue
    fi
    todo+=("$idx")
  done
  while ((next < ${#todo[@]} && ${#failed_idxs[@]} == 0)) || ((${#run_idxs[@]} > 0)); do
    # 空きがあれば起動する。1本でも失敗したら新しいバッチは起動しない（実行中のものは完了を待って保存する）
    while ((next < ${#todo[@]} && ${#failed_idxs[@]} == 0 && ${#run_idxs[@]} < parallel)); do
      idx="${todo[next]}"
      next=$((next + 1))
      jd="$part_dir/b${idx}"
      rm -rf "$jd"
      mkdir -p "$jd"
      run_batch_job "$idx" "$jd" </dev/null &
      run_idxs+=("$idx")
      run_pids+=("$!")
      BATCH_PIDS=("${run_pids[@]}")
      changed=1
    done
    if ((changed == 1)); then
      RUNNING_MESSAGE="$(batch_progress_message "$mode_label" "$agent" "$([[ "$agent" == "codex" ]] && printf '%s' "$codex_model" || printf '%s' "$claude_model")" "$executed" "$reused_batches" "${#failed_idxs[@]}" "$total_files" "${run_idxs[@]}")${reuse_note}"
      release_progress_set review 2 "$RUNNING_MESSAGE" "" "$total_files"
      review_report running "$RUNNING_MESSAGE"
      changed=0
    fi
    keep_idxs=()
    keep_pids=()
    done_pid=""
    # 終了の判定は、各バッチが最後に書く`rc`ファイル（想定外の終了でもEXITトラップが書く）を先に見る。
    # 終わっているものが無いときだけ待つ。bash 5.1以上は`wait -n -p`が返す終了したジョブのPIDを使うので、
    # `kill -0`でPIDを見直すときのPID再利用の影響を受けない（#4785）。複数が同時に終わると`wait -n`は
    # 取りこぼすことがあるため、先に`rc`を見てから待つ
    finished_any=0
    for ((k = 0; k < ${#run_pids[@]}; k++)); do
      [[ -e "$part_dir/b${run_idxs[k]}/rc" ]] && finished_any=1
    done
    if ((finished_any == 0)); then
      if ((BASH_VERSINFO[0] > 5 || (BASH_VERSINFO[0] == 5 && BASH_VERSINFO[1] >= 1))); then
        # heartbeatも同じシェルの子ジョブなので、バッチ以外のPIDが返ったら無視して待ち直す（成否は`$jd/rc`で判定する）
        wait -n -p done_pid 2>/dev/null || true
        if [[ -n "$done_pid" ]]; then
          known=0
          for pid in "${run_pids[@]}"; do [[ "$pid" == "$done_pid" ]] && known=1; done
          ((known == 1)) || continue
        fi
      else
        sleep 0.5
      fi
    fi
    for ((k = 0; k < ${#run_pids[@]}; k++)); do
      if [[ -e "$part_dir/b${run_idxs[k]}/rc" || "${run_pids[k]}" == "$done_pid" ]]; then
        :
      elif ((finished_any == 0)) && ! ((BASH_VERSINFO[0] > 5 || (BASH_VERSINFO[0] == 5 && BASH_VERSINFO[1] >= 1))) && ! kill -0 "${run_pids[k]}" 2>/dev/null; then
        :
      else
        keep_idxs+=("${run_idxs[k]}")
        keep_pids+=("${run_pids[k]}")
        continue
      fi
      wait "${run_pids[k]}" 2>/dev/null || true
      idx="${run_idxs[k]}"
      jd="$part_dir/b${idx}"
      changed=1
      if [[ "$(cat "$jd/rc" 2>/dev/null || true)" == "0" ]]; then
        executed=$((executed + 1))
        continue
      fi
      failed_idxs+=("$idx")
    done
    run_idxs=("${keep_idxs[@]}")
    run_pids=("${keep_pids[@]}")
    BATCH_PIDS=("${run_pids[@]}")
  done
  if ((${#failed_idxs[@]} > 0)); then
    # 報告する失敗は番号の最も小さいバッチ。他のバッチの成否は文面に添える
    idx="$(printf '%s\n' "${failed_idxs[@]}" | sort -n | head -n 1)"
    jd="$part_dir/b${idx}"
    fail_message="$(cat "$jd/message" 2>/dev/null || true)"
    [[ -n "$fail_message" ]] || fail_message="全体レビューを完走できませんでした（バッチ${idx}/${batch_count}が異常終了しました）"
    fail_diag="$(cat "$jd/diag" 2>/dev/null || true)"
    [[ -n "$fail_diag" ]] || fail_diag="$(diag_payload unknown "" "$ERR_FILE" review)"
    ((${#failed_idxs[@]} > 1)) && fail_message+="（ほか$((${#failed_idxs[@]} - 1))本も失敗）"
    finish failed "${fail_message}。完了したバッチ（今回${executed}本・再利用${reused_batches}本）は保存済みで、再実行すると失敗したバッチから続けて確認します" "$fail_diag"
    return 0
  fi

  # ファイル別の実績の取りこぼし（報告なし・根拠が空）を、そのファイルだけを対象に1回だけ聞き直す（#4768）。
  # 補完に失敗しても全体レビューは止めない（残ったファイルは未確認として報告する）。バッチをやり直したら補完もやり直す
  local sup_file="$batch_dir/rsup.json"
  ((executed > 0)) && rm -f "$sup_file" "${sup_file%.json}.fp" "${sup_file%.json}.hfp" "$batch_dir/rsup.asked"
  if ((remaining == 0)) && [[ ! -s "$sup_file" ]]; then
    missing_file_pairs
    local sup_round
    for ((sup_round = 1; sup_round <= SUPPLEMENT_MAX_ROUNDS; sup_round++)); do
      [[ -s "$batch_dir/sup.pairs" ]] || break
      plan_supplement
      [[ -s "$batch_dir/sup.files" ]] || break
      RUNNING_MESSAGE="全体レビュー（${mode_label}）を実行中です（${agent}・${sup_model}・確認実績の補完 ${sup_round}/${SUPPLEMENT_MAX_ROUNDS}回目 $(wc -l <"$batch_dir/sup.files" | tr -d ' ')ファイル・全${total_files}ファイル）${reuse_note}"
      release_progress_set review 2 "$RUNNING_MESSAGE" "" "$total_files"
      review_report running "$RUNNING_MESSAGE"
      supplement_coverage_text >"$part_dir/coverage"
      cp "$batch_dir/sup.diff" "$part_dir/diff"
      rc=0
      if build_prompt "$prompt_file"; then
        rm -f "$output_file" "$log_file"
        run_agent_role "$sup_model" "$sup_effort" "$prompt_file" "$output_file" "$log_file" "$SUPPLEMENT_TIMEOUT_SECONDS" || rc=$?
      else
        rc=1
      fi
      if ((rc == 0)) && extract_result_json "$output_file" >"$sup_file.tmp" && [[ -s "$sup_file.tmp" ]]; then
        stamp_checklist_version "$sup_file.tmp"
        # 各回の結果は1つの`rsup.json`へ積み上げる（実績・指摘を連結し、聞き直したファイルも追記する）
        if [[ -s "$sup_file" ]]; then
          jq -sc '.[1] + {fileReviews: ((.[0].fileReviews // []) + (.[1].fileReviews // [])), findings: ((.[0].findings // []) + (.[1].findings // []))}' \
            "$sup_file" "$sup_file.tmp" >"$sup_file.merged" && mv "$sup_file.merged" "$sup_file"
          rm -f "$sup_file.tmp"
        else
          mv "$sup_file.tmp" "$sup_file"
        fi
        cat "$batch_dir/sup.files" >>"$batch_dir/rsup.asked"
        printf '%s' "$evidence_fp" >"${sup_file%.json}.fp"
        printf '%s' "$host_fp" >"${sup_file%.json}.hfp"
        drop_resolved_pairs "$sup_file"
      else
        rm -f "$sup_file.tmp"
        echo "確認実績の補完を完了できませんでした（${sup_round}回目・終了コード ${rc}）。取りこぼしたファイルは未確認として報告します" >&2
        break
      fi
    done
  fi

  # 全バッチが済んだら、バッチをまたぐ相互作用を別に確認する（バッチごとの合格の単純集計で済ませない）
  local need_integration=0 int_file="$batch_dir/rint.json" int_reused=false
  ((batch_count > 1)) && need_integration=1
  # 引き継ぎがある回は、残りが1バッチでも必ず確認する（バッチの`checks`は変更ファイル分だけで、前回分との統合はここで行う。#5954）
  ((carried_files > 0)) && need_integration=1
  # バッチを1つでも今回確認したら、相互作用の確認もやり直す（保存済みの相互作用は古いバッチ結果に基づく）
  ((executed > 0)) && rm -f "$int_file" "${int_file%.json}.fp" "${int_file%.json}.hfp"
  if ((need_integration == 1)) && [[ -s "$int_file" ]] && jq -e 'type == "object"' "$int_file" >/dev/null 2>&1; then
    int_reused=true
  fi
  if ((need_integration == 1 && remaining == 0)) && ! { [[ -s "$int_file" ]] && jq -e 'type == "object"' "$int_file" >/dev/null 2>&1; }; then
    RUNNING_MESSAGE="全体レビュー（${mode_label}）を実行中です（${agent}・${int_model}・バッチ間の相互作用を確認・全${total_files}ファイル）${reuse_note}"
    release_progress_set review 2 "$RUNNING_MESSAGE" "" "$total_files"
    review_report running "$RUNNING_MESSAGE"
    integration_coverage_text >"$part_dir/coverage"
    carry_integration_text >>"$part_dir/coverage"
    integration_digest_text >"$part_dir/diff"
    build_prompt "$prompt_file" || {
      finish failed "レビュー用のプロンプトを準備できませんでした（AI CLIは起動していません）" \
        "$(diag_payload unknown "" "$ERR_FILE" prepare)"
      return 0
    }
    rm -f "$output_file" "$log_file"
    rc=0
    run_agent_role "$int_model" "$int_effort" "$prompt_file" "$output_file" "$log_file" || rc=$?
    if ((rc != 0)); then
      finish failed "全体レビューを完走できませんでした（バッチ間の相互作用の確認・終了コード ${rc}）。バッチごとの結果は保存済みで、再実行すると続きから確認します" \
        "$(diag_payload "$(diag_ai_cause "$rc" "$log_file" "$output_file")" "$rc" "$([[ -s "$log_file" ]] && echo "$log_file" || echo "$output_file")" review)"
      return 0
    fi
    if ! extract_result_json "$output_file" >"$int_file.tmp" || [[ ! -s "$int_file.tmp" ]]; then
      rm -f "$int_file.tmp"
      finish failed "全体レビューの結果（相互作用の確認）をJSONとして読めませんでした" \
        "$(diag_payload parse_failed "" "$output_file" finalize)"
      return 0
    fi
    stamp_checklist_version "$int_file.tmp"
    mv "$int_file.tmp" "$int_file"
    printf '%s' "$evidence_fp" >"${int_file%.json}.fp"
    printf '%s' "$host_fp" >"${int_file%.json}.hfp"
  fi

  release_progress_set finalize 3 "全体レビューの結果を整理しています" "" "$total_files"
  review_report running ""
  # 確認できたファイル数は、AIが根拠つきで報告したファイル別の実績から数える（サーバーが再検証する）。
  # 入力へ載せた数は`inputFiles`として別に報告し、確認の実績とは混ぜない
  local fix_files_json added_json merged_json
  fix_files_json="$(jq -Rsc 'split("\n") | map(select(. != "")) | .[0:300]' <"$fix_files_file" 2>/dev/null || printf '[]')"
  added_json="$(printf '%s\n' "${added_prs[@]:-}" | jq -Rsc 'split("\n") | map(select(. != "") | tonumber)' 2>/dev/null || printf '[]')"
  merged_json="$(merge_batch_results "$remaining" "$reused_batches" "$executed" "$int_reused")" ||
    { finish failed "全体レビューの結果を整形できませんでした" "$(diag_payload parse_failed "" "" finalize)"; return 0; }
  ai_json="$(jq -c --argjson total "$total_files" \
    --argjson fixFiles "$fix_files_json" --argjson fixCount "$fix_diff_count" --argjson added "$added_json" \
    --arg deny "$deny_reason" \
    '. + {totalFiles: $total, fixDiffFiles: $fixFiles, fixDiffFileCount: $fixCount, addedPullRequests: $added}
      + (if $deny == "" then {} else {fullReviewReason: $deny} end)' <<<"$merged_json")" ||
    { finish failed "全体レビューの結果を整形できませんでした" "$(diag_payload parse_failed "" "" finalize)"; return 0; }
  rm -rf "$part_dir"
  # 全バッチを確認し終えた回だけ、次のheadへ引き継げる確認を記録する（#5954）
  ((remaining == 0)) && write_carry_record "$assignee_key" "$merged_json"
  # 保存は完走後も残す（#4767）。同じ対象の再評価・再実行が、確認済みのバッチを再利用できるようにする。
  # 掃除は次の起動の`prune_batch_dirs`（期限・件数）が行う
  finish succeeded "全体レビューを完了しました" "$ai_json"
}

if [[ "${1:-}" == "--run" ]]; then
  shift
  [[ $# -ge 9 ]] || {
    echo "Usage: scripts/run-release-review.sh --run <owner> <repo> <PR番号> <base SHA> <head SHA> <ジョブID> <agent> <claudeモデル> <codexモデル> [DeepSeekのモデル]" >&2
    exit 1
  }
  main "$@"
fi
