#!/usr/bin/env bash
# 計画レビュー（G1）をDeepSeekで1回走らせ、最終応答をIssueへ投稿するランナー（#6290。docs/deepseek.md）。
#
# 呼ぶのは`scripts/start-plan-review.sh`が立てるtmuxセッションの中だけ。
#
#   run-deepseek-plan-review.sh --repo <owner/repo> --issue <番号> --prompt <file> \
#     --timeout <秒|0> --model <deepseek-*> --key-dir <dir>
#
# 出力のログへの保存は呼び出し元（`| tee`）が行う。
#
# **モデルには`gh`を持たせない**（`gh issue view`等はURL指定で他のリポジトリへ届き、`--repo`を塞いでも抜けられる）。
# そのため本文の取得（start-plan-review.shがプロンプトへ入れる）と投稿はこのランナーが行う。最終応答に
# `<!-- supervisor:plan-review -->`が無ければ投稿せず失敗で終わる（start-plan-review.shが失敗を報告する）。
# 鍵のディレクトリは成否にかかわらず消す。
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REVIEW_MARKER='<!-- supervisor:plan-review -->'
AGENT_MARKER='<!-- issue-deck-agent:reviewer -->'

REPOSITORY="" ISSUE_NUMBER="" PROMPT_FILE="" TIMEOUT_SECONDS="0" MODEL="" KEY_DIR=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --repo) REPOSITORY="$2"; shift 2 ;;
    --issue) ISSUE_NUMBER="$2"; shift 2 ;;
    --prompt) PROMPT_FILE="$2"; shift 2 ;;
    --timeout) TIMEOUT_SECONDS="$2"; shift 2 ;;
    --model) MODEL="$2"; shift 2 ;;
    --key-dir) KEY_DIR="$2"; shift 2 ;;
    *) echo "Error: 不明な引数です: $1" >&2; exit 2 ;;
  esac
done
if [[ -z "$REPOSITORY" || ! "$ISSUE_NUMBER" =~ ^[1-9][0-9]*$ || ! -f "$PROMPT_FILE" || -z "$KEY_DIR" ]]; then
  echo "Error: 引数が足りません。" >&2
  exit 2
fi

OUT_FILE="$(mktemp)"
BODY_FILE="$(mktemp)"
trap '[[ -n "$KEY_DIR" ]] && rm -rf "$KEY_DIR"; rm -f "$OUT_FILE" "$BODY_FILE"' EXIT

RUNNER=()
if [[ "$TIMEOUT_SECONDS" =~ ^[1-9][0-9]*$ ]] && command -v timeout >/dev/null 2>&1; then
  RUNNER=(timeout -k 60 "$TIMEOUT_SECONDS")
fi

echo "#$ISSUE_NUMBER: 計画レビューをDeepSeek（$MODEL）で実行します（$REPOSITORY）"
ISSUE_DECK_DEEPSEEK_MODEL="$MODEL" ISSUE_DECK_DEEPSEEK_KEY_FILE="$KEY_DIR/key" \
  ${RUNNER[@]+"${RUNNER[@]}"} "$SCRIPT_DIR/deepseek-claude-run.sh" -p <"$PROMPT_FILE" >"$OUT_FILE"
status=$?
cat "$OUT_FILE"
if [[ "$status" -ne 0 ]]; then
  echo "#$ISSUE_NUMBER: DeepSeekでの計画レビューが異常終了しました（終了コード $status）。" >&2
  exit "$status"
fi

# 最終応答を投稿する本文へ整える（前後の空白・コードフェンスを落とし、マーカーを確かめる）
if ! python3 - "$OUT_FILE" "$REVIEW_MARKER" "$AGENT_MARKER" >"$BODY_FILE" <<'PY'
import sys

path, review_marker, agent_marker = sys.argv[1:4]
text = open(path, encoding="utf-8", errors="replace").read().strip()
if text.startswith("```"):
    text = text.split("\n", 1)[1] if "\n" in text else ""
if text.endswith("```"):
    text = text[:-3]
text = text.strip()
if review_marker not in text:
    sys.exit(1)
if agent_marker not in text:
    text += "\n\n" + agent_marker
sys.stdout.write(text + "\n")
PY
then
  echo "#$ISSUE_NUMBER: 最終応答に $REVIEW_MARKER が無いため投稿しませんでした。" >&2
  exit 3
fi

if ! gh issue comment "$ISSUE_NUMBER" --repo "$REPOSITORY" --body-file "$BODY_FILE"; then
  echo "#$ISSUE_NUMBER: 計画レビューの投稿に失敗しました。" >&2
  exit 4
fi
