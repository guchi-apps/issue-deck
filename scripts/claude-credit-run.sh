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
# 1回目が`--output-format json`で費用（`total_cost_usd`）を返していたら、やり直しの`--max-budget-usd`は
# その分を引いた残りにし（残りが無ければ再実行しない）、`CLAUDE_CREDIT_SPENT_FILE`があれば1回目の費用を
# 書き出す。標準出力は2回目のものだけになるので、費用を記録する呼び出し元はこれを足す（#5945）。
#
# クレジットで実行したセッションIDは`sessions`へ残し、`scripts/lib/session-usage.sh`が
# モデル名へ`api-credit/`を付ける（サブスクの利用枠の換算から除くため）。
#
# 仕様は docs/multi-agent/claude-api-credit.md
set -uo pipefail

KEY_FILE="${ISSUE_DECK_CLAUDE_CREDIT_ENV:-$HOME/.config/issue-deck/claude-credit.env}"
STATE_DIR="${ISSUE_DECK_CLAUDE_CREDIT_STATE_DIR:-$HOME/.local/state/issue-deck/claude-credit}"
COOLDOWN_SECONDS=3600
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

rc=0
ANTHROPIC_API_KEY="$key" claude --session-id "$session_id" "$@" <"$tmp/in" >"$tmp/out" 2>"$tmp/err" || rc=$?

# 成功・打ち切り（124・137・143）・クレジットが原因でない失敗は、そのまま返す
if (( rc != 0 && rc != 124 && rc != 137 && rc != 143 )) &&
  { tail -n 20 "$tmp/out"; tail -n 20 "$tmp/err"; } | grep -qiE "$FAILURE_PATTERN"; then
  printf '%s\n' "$(( $(date +%s) + COOLDOWN_SECONDS ))" >"$STATE_DIR/unavailable-until"
  spent="$(jq -r '.total_cost_usd | numbers' "$tmp/out" 2>/dev/null | tail -n 1)"
  args=("$@")
  affordable=1
  for (( i = 0; i + 1 < ${#args[@]}; i++ )); do
    [[ -n "$spent" && "${args[i]}" == "--max-budget-usd" ]] || continue
    args[i + 1]="$(awk -v b="${args[i + 1]}" -v s="$spent" 'BEGIN { printf "%.4f", b - s }')"
    awk -v r="${args[i + 1]}" 'BEGIN { exit !(r > 0) }' || affordable=0
  done
  if (( affordable )) && { [[ -z "${CLAUDE_CREDIT_BEFORE_RETRY:-}" ]] || bash -c "$CLAUDE_CREDIT_BEFORE_RETRY" >&2; }; then
    [[ -z "$spent" || -z "${CLAUDE_CREDIT_SPENT_FILE:-}" ]] || printf '%s\n' "$spent" >"$CLAUDE_CREDIT_SPENT_FILE"
    echo "claude-credit: APIクレジットで実行できないためサブスク枠で実行し直します（終了コード ${rc}）" >&2
    rc=0
    claude "${args[@]}" <"$tmp/in" || rc=$?
    exit "$rc"
  fi
  echo "claude-credit: 再実行の条件を満たさないため、このまま終了します" >&2
fi

# 警告（stderr）を先に出す。`2>&1`で受ける呼び出し元は、最終応答より後ろの行も結果として拾う
cat "$tmp/err" >&2
cat "$tmp/out"
exit "$rc"
