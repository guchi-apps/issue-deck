#!/usr/bin/env bash
# 異常終了した計画レビューのジョブを`failed`にする（#6293）。`start-plan-review.sh`がセッションの
# コマンドの末尾で呼ぶ。pollerはセッションが立った時点でジョブを成功にするため、ここで報告しないと
# 画面は「計画レビューを作成中」のままになる。
#
# 使い方: report-plan-review-failure.sh <ジョブID> <owner/repo> <issue番号> <開始時刻> <終了コード> <ログ>
#
# 指摘が投稿済みなら報告しない（失敗にすると、指摘の自動反映がそのジョブへ結び付かなくなる）。
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# 接続先と鍵の読み方（`_review_usage_env_value`）をほかのランナーと共有する
# shellcheck source=scripts/lib/review-usage.sh
source "$SCRIPT_DIR/lib/review-usage.sh"

if [[ $# -ne 6 ]]; then
  echo "Usage: $0 <ジョブID> <owner/repo> <issue番号> <開始時刻> <終了コード> <ログ>" >&2
  exit 2
fi
job_id="$1" repository="$2" issue_number="$3" since="$4" exit_code="$5" log_file="$6"

jq_filter="$(printf '.[] | select((.body | contains("<!-- supervisor:plan-review -->")) and .created_at >= "%s") | .id' "$since")"
# 確かめられない（GitHubに繋がらない）ときは、未投稿として報告する
found="$(gh api --paginate "repos/$repository/issues/$issue_number/comments?per_page=100" --jq "$jq_filter" 2>/dev/null)" || found=""
[[ -z "$found" ]] || exit 0

app_base_url="$(_review_usage_env_value APP_BASE_URL)"
dispatch_secret="$(_review_usage_env_value DISPATCH_SECRET)"
if [[ -z "$app_base_url" || -z "$dispatch_secret" ]]; then
  echo "警告: APP_BASE_URL・DISPATCH_SECRETが無いため、失敗を報告できません。" >&2
  exit 1
fi
host_name="$(_review_usage_env_value DISPATCH_HOST_NAME)"
[[ -n "$host_name" ]] || host_name="$(hostname -s 2>/dev/null || printf 'unknown')"

message="計画レビューが異常終了しました（終了コード $exit_code）: $(tail -c 1200 "$log_file" 2>/dev/null)"
body="$(jq -nc --arg jobId "$job_id" --arg host "$host_name" --arg message "$message" --argjson exitCode "$exit_code" \
  '{jobId: $jobId, host: $host, status: "failed", message: $message, exitCode: $exitCode}')" || exit 1

for attempt in 1 2 3; do
  # シークレットはコマンドライン引数に置かない（`ps`で見えるため）
  http="$(printf 'Authorization: Bearer %s\n' "$dispatch_secret" |
    curl --silent --max-time 15 --request POST --header @- \
      --header 'Content-Type: application/json' --data-binary "$body" \
      --output /dev/null --write-out '%{http_code}' "${app_base_url%/}/api/dispatch/report" 2>/dev/null)"
  case "$http" in
    2??) exit 0 ;;
    4??) break ;;
  esac
  [[ "$attempt" -eq 3 ]] || sleep "${ISSUE_DECK_REPORT_RETRY_SECONDS:-10}"
done
echo "警告: 計画レビューの失敗を報告できませんでした（HTTP ${http:-000}）。" >&2
exit 1
