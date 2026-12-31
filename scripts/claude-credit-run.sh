#!/usr/bin/env bash
# `claude -p`の代わりに呼ぶラッパー（#5932）。サブスクに付く月次APIクレジットを先に使い、
# 残高切れ・キー不備のときはサブスク枠で実行し直す。引数・標準入出力・終了コードは`claude`と同じ。
#
# **キーが無ければ`exec claude "$@"`と同じ。** キーは`~/.config/issue-deck/claude-credit.env`
# （chmod 600）の`CLAUDE_CREDIT_API_KEY=...`の行から直接読む。`dispatch.env`には置かない
# （pollerが環境変数へ展開し、対話型の実装セッションにも渡るため）。キーはクレジットで実行する
# `claude`の1回にだけ`ANTHROPIC_API_KEY`として渡す。
#
# **対話型のセッションからは呼ばない。** 付与クレジットは対話型のClaude Codeには使えず、
# `ANTHROPIC_API_KEY`を渡すと購入クレジットが実費で減る。
#
# 再実行の前に呼び出し元が確かめたい・戻したいものは`CLAUDE_CREDIT_BEFORE_RETRY`にコマンドで渡す
# （非0で終われば再実行せず、1回目の失敗のまま返す）。
#
# 1回目が`--output-format json`で費用（`total_cost_usd`）を返していたら、2回目の`--max-budget-usd`は
# その分を引いた残りにする（残りが無ければ再実行しない）。最初からやり直すときは`CLAUDE_CREDIT_SPENT_FILE`が
# あれば1回目の費用を書き出す。標準出力は2回目のものだけになるので、費用を記録する呼び出し元はこれを足す（#5945）。
# `--resume`で続けるときは書き出さない（#6286）。CLI 2.1.346の実測で、`--resume`の`total_cost_usd`は
# 再開前を含む累計、`--max-budget-usd`はその回に使う分だけの上限だった。
#
# **途中まで進んだセッションは最初からやり直さない**（#6277）。プロンプトを標準入力で受けていて
# 転記に応答が残っていれば、`claude --resume <id>`で同じセッションをサブスク枠で続ける。
# その前に呼び出し元が確かめたいものは`CLAUDE_CREDIT_BEFORE_RESUME`に渡す（作業ツリーは戻さない
# ので、`CLAUDE_CREDIT_BEFORE_RETRY`とは分けてある）。続けられないときは従来どおり最初からやり直す。
#
# クレジットで実行したセッションIDは`sessions`へ残し、`scripts/lib/session-usage.sh`が
# モデル名へ`api-credit/`を付ける（サブスクの利用枠の換算から除くため）。
#
# **キーがあっても、使うかどうかは画面で選んだ使いどころに従う**（#6011）。実行のたびに
# issue-deckの`GET /api/dispatch/api-credit`へ問い合わせ（`dispatch.env`の`APP_BASE_URL`・
# `DISPATCH_SECRET`）、`use: false`ならキーを渡さずに実行する。応答の`mode`は`STATE_DIR/mode`へ残し、
# 届かないとき・旧いissue-deckのときはそれに従う（`never`ならキーを使わず、それ以外・記録なしは従来どおり）。
#
# 仕様は docs/multi-agent/claude-api-credit.md
set -uo pipefail

KEY_FILE="${ISSUE_DECK_CLAUDE_CREDIT_ENV:-$HOME/.config/issue-deck/claude-credit.env}"
STATE_DIR="${ISSUE_DECK_CLAUDE_CREDIT_STATE_DIR:-$HOME/.local/state/issue-deck/claude-credit}"
COOLDOWN_SECONDS=3600
DISPATCH_ENV_FILE="${ISSUE_DECK_DISPATCH_ENV:-$HOME/.config/issue-deck/dispatch.env}"
FAILURE_PATTERN='credit balance is too low|invalid x-api-key|invalid api key|authentication_error|permission_error|billing_error|rate_limit_error|API Error: (401|402|403|429)'

key=""
if [[ -r "$KEY_FILE" ]]; then
  key="$(sed -n 's/^CLAUDE_CREDIT_API_KEY=//p' "$KEY_FILE" | tail -n 1)"
  key="${key//[$'\r\t "'\']/}"
fi
until="$(cat "$STATE_DIR/unavailable-until" 2>/dev/null || true)"
[[ "$until" =~ ^[0-9]+$ ]] || until=0

if [[ -z "$key" ]] || (( $(date +%s) < until )); then
  exec claude "$@"
fi

dispatch_env_value() {
  local name="$1"
  # 鍵はファイルを優先する（#6631）。差し替える前の値が環境変数に残ることがある
  if [[ -n "${!name:-}" ]] && [[ "$name" != DISPATCH_SECRET || ! -f "$DISPATCH_ENV_FILE" ]]; then printf '%s' "${!name}"; return 0; fi
  [[ -f "$DISPATCH_ENV_FILE" ]] || return 0
  # shellcheck disable=SC1090
  (set +eu; source "$DISPATCH_ENV_FILE" >/dev/null 2>&1; printf '%s' "${!name:-}")
}

# 画面で選んだ使いどころ（#6011）で、今回クレジットを使うか。0＝使う
POLICY_REASON="最後に聞いた設定が「使わない」"
credit_policy_allows() {
  local base secret body mode use
  base="$(dispatch_env_value APP_BASE_URL)"
  secret="$(dispatch_env_value DISPATCH_SECRET)"
  if [[ -n "$base" && -n "$secret" ]]; then
    # 鍵はコマンドライン引数に載せない（`ps`から見えるため）
    body="$(printf 'Authorization: Bearer %s\n' "$secret" |
      curl --silent --fail --max-time 5 --header @- "${base%/}/api/dispatch/api-credit" 2>/dev/null)" || body=""
    mode="$(jq -r '.mode // empty' <<<"$body" 2>/dev/null)"
    use="$(jq -r '.use | if type == "boolean" then tostring else empty end' <<<"$body" 2>/dev/null)"
    if [[ "$mode" =~ ^(always|auto|never)$ && -n "$use" ]]; then
      mkdir -p "$STATE_DIR" 2>/dev/null && printf '%s\n' "$mode" >"$STATE_DIR/mode" 2>/dev/null
      POLICY_REASON="$(jq -r '.reason // ""' <<<"$body" 2>/dev/null)"
      [[ "$use" == "true" ]]
      return
    fi
  fi
  # 届かない・旧いissue-deck。最後に聞いたモードが「使わない」なら使わない
  [[ "$(cat "$STATE_DIR/mode" 2>/dev/null)" != "never" ]]
}

if ! credit_policy_allows; then
  echo "claude-credit: 使いどころの設定によりサブスク枠で実行します（${POLICY_REASON}）" >&2
  exec claude "$@"
fi

# 記録を残せないとサブスク枠の換算に混ざるので、その場合はクレジットを使わない
session_id="$(python3 -c 'import uuid; print(uuid.uuid4())' 2>/dev/null || true)"
if [[ -z "$session_id" ]] || ! mkdir -p "$STATE_DIR" || ! printf '%s\n' "$session_id" >>"$STATE_DIR/sessions"; then
  echo "claude-credit: 実行の記録を残せないためサブスク枠で実行します" >&2
  exec claude "$@"
fi

tmp="$(mktemp -d)" || exec claude "$@"
trap 'rm -rf "$tmp"' EXIT
# `timeout`の打ち切りで先に死なず、`claude`の出力を出してから終わる
trap ':' TERM INT

# 再実行で同じ入力を渡せるように保存する
if [[ -t 0 ]]; then : >"$tmp/in"; else cat >"$tmp/in"; fi

# 1回目が途中まで進んでいたか（#6277）。プロンプトを標準入力で受け、転記に応答が1つでも
# 残っていれば、最初からやり直さず`--resume`で続ける。APIエラーも`assistant`の行
# （`isApiErrorMessage`）として残るため、それは応答に数えない（#6286）。プロンプトを引数で受けたときは
# 続きの指示と元のプロンプトが二重に渡るので、従来どおり最初からやり直す
can_resume() {
  local projects transcript
  [[ -s "$tmp/in" ]] || return 1
  projects="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects"
  transcript="$(find "$projects" -mindepth 2 -maxdepth 2 -name "$session_id.jsonl" -print -quit 2>/dev/null)"
  [[ -n "$transcript" ]] &&
    awk '/"type":"assistant"/ && !/"isApiErrorMessage":true/ { found = 1; exit } END { exit !found }' "$transcript"
}
RESUME_PROMPT="APIクレジットの残高が尽きたため、このセッションをサブスク枠で再開しました。中断した時点から作業を続けて最初の指示を最後まで進め、最初の指示が求める形式で最終出力を返してください。"

rc=0
ANTHROPIC_API_KEY="$key" claude --session-id "$session_id" "$@" <"$tmp/in" >"$tmp/out" 2>"$tmp/err" || rc=$?

# 成功・打ち切り（124・137・143）・クレジットが原因でない失敗は、そのまま返す
# **パイプで`grep -q`へ渡さない**（#6293）。`grep -q`が先に終了すると後ろの`tail`がSIGPIPEで落ち、
# `pipefail`でパイプライン全体が失敗＝一致していないことになる
if (( rc != 0 && rc != 124 && rc != 137 && rc != 143 )) &&
  grep -qiE "$FAILURE_PATTERN" <<<"$(tail -n 20 "$tmp/out"; tail -n 20 "$tmp/err")"; then
  printf '%s\n' "$(( $(date +%s) + COOLDOWN_SECONDS ))" >"$STATE_DIR/unavailable-until"
  spent="$(jq -r '.total_cost_usd | numbers' "$tmp/out" 2>/dev/null | tail -n 1)"
  args=("$@")
  affordable=1
  for (( i = 0; i + 1 < ${#args[@]}; i++ )); do
    [[ -n "$spent" && "${args[i]}" == "--max-budget-usd" ]] || continue
    args[i + 1]="$(awk -v b="${args[i + 1]}" -v s="$spent" 'BEGIN { printf "%.4f", b - s }')"
    awk -v r="${args[i + 1]}" 'BEGIN { exit !(r > 0) }' || affordable=0
  done
  if (( affordable )) && can_resume; then
    # 途中まで進んだセッションは捨てず、同じセッションをサブスク枠で続ける（#6277）
    if [[ -z "${CLAUDE_CREDIT_BEFORE_RESUME:-}" ]] || bash -c "$CLAUDE_CREDIT_BEFORE_RESUME" >&2; then
      # 切替時刻より後の応答はサブスク枠として数える（`scripts/lib/session-usage.sh`）
      printf '%s %s\n' "$session_id" "$(date +%s)" >>"$STATE_DIR/sessions"
      echo "claude-credit: APIクレジットが尽きたため、同じセッションをサブスク枠で続きから実行します（終了コード ${rc}）" >&2
      rc=0
      printf '%s\n' "$RESUME_PROMPT" | claude --resume "$session_id" "${args[@]}" || rc=$?
      exit "$rc"
    fi
    echo "claude-credit: 再開の条件を満たさないため、このまま終了します" >&2
  elif (( affordable )) && { [[ -z "${CLAUDE_CREDIT_BEFORE_RETRY:-}" ]] || bash -c "$CLAUDE_CREDIT_BEFORE_RETRY" >&2; }; then
    [[ -z "$spent" || -z "${CLAUDE_CREDIT_SPENT_FILE:-}" ]] || printf '%s\n' "$spent" >"$CLAUDE_CREDIT_SPENT_FILE"
    echo "claude-credit: APIクレジットで実行できないためサブスク枠で実行し直します（終了コード ${rc}）" >&2
    rc=0
    claude "${args[@]}" <"$tmp/in" || rc=$?
    exit "$rc"
  else
    echo "claude-credit: 再実行の条件を満たさないため、このまま終了します" >&2
  fi
fi

# 警告（stderr）を先に出す。`2>&1`で受ける呼び出し元は、最終応答より後ろの行も結果として拾う
cat "$tmp/err" >&2
cat "$tmp/out"
exit "$rc"
