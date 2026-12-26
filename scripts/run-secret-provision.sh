#!/usr/bin/env bash
# 設定「秘密値」で入力された秘密値を登録する（`DispatchJob.kind = SECRET_PROVISION`・#6452）。
#
#   scripts/run-secret-provision.sh <ジョブID> <ホスト名>
#
# 呼ぶのはpoller（`run_secret_provision_job`）。値を`POST /api/dispatch/sessions/secret-input`から1回だけ受け取り、
# `provision-secret.sh --guarded`へ標準入力で渡す。1Passwordへの登録とGitHubへの同期までで、デプロイは起こさない。
#
# **値を、ファイル・環境変数・引数・ログのどれにも置かない。** `provision-secret.sh`の出力も捨て、
# 失敗の理由は終了コードから決めた語（`secretFailure`）だけを報告する（文言は`secret-input.ts`が持つ）。
set +x
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/lib/review-usage.sh
source "$SCRIPT_DIR/lib/review-usage.sh"

JOB_ID="${1:-}"
HOST_NAME_VALUE="${2:-}"
PROVISION_SCRIPT="${ISSUE_DECK_PROVISION_SCRIPT:-$SCRIPT_DIR/provision-secret.sh}"
if [[ ! "$JOB_ID" =~ ^[a-z0-9]{8,32}$ || -z "$HOST_NAME_VALUE" ]]; then
  echo "Usage: scripts/run-secret-provision.sh <ジョブID> <ホスト名>" >&2
  exit 2
fi

APP_BASE_URL_VALUE="$(_review_usage_env_value APP_BASE_URL)"
DISPATCH_SECRET_VALUE="$(_review_usage_env_value DISPATCH_SECRET)"
if [[ -z "$APP_BASE_URL_VALUE" || -z "$DISPATCH_SECRET_VALUE" ]]; then
  echo "APP_BASE_URL / DISPATCH_SECRET が設定されていません。" >&2
  exit 1
fi

# 認証はコマンドライン引数に置かない（`ps`で見えるため）。本文（$2）に値を入れて呼ばないこと
api_post() {
  printf 'Authorization: Bearer %s\n' "$DISPATCH_SECRET_VALUE" |
    curl --silent --fail --max-time 60 --request POST --header @- \
      --header 'Content-Type: application/json' --data "$2" "${APP_BASE_URL_VALUE%/}$1" 2>/dev/null
}

# report <running|succeeded|failed> [失敗の語]
report() {
  local body attempt
  body="$(jq -n --arg jobId "$JOB_ID" --arg host "$HOST_NAME_VALUE" --arg status "$1" --arg failure "${2:-}" \
    '{jobId: $jobId, host: $host, status: $status} + (if $failure == "" then {} else {secretFailure: $failure} end)')"
  for attempt in 1 2 3; do
    if api_post /api/dispatch/report "$body" >/dev/null; then return 0; fi
    sleep "$attempt"
  done
  echo "報告に失敗しました（$1）" >&2
}

fail() {
  report failed "$1"
  echo "登録に失敗しました（$1）" >&2
  exit 1
}

report running

take_body="$(jq -n --arg jobId "$JOB_ID" --arg host "$HOST_NAME_VALUE" '{action: "take", jobId: $jobId, host: $host}')"
handover="$(api_post /api/dispatch/sessions/secret-input "$take_body")" || fail handover_failed
repository="$(printf '%s' "$handover" | jq -r '.repository // empty')" || fail handover_failed
key="$(printf '%s' "$handover" | jq -r '.key // empty')" || fail handover_failed
commit_sha="$(printf '%s' "$handover" | jq -r '.commitSha // empty')" || fail handover_failed
replace="$(printf '%s' "$handover" | jq -r '.replace == true')" || fail handover_failed
if [[ ! "$repository" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ || ! "$key" =~ ^[A-Z][A-Z0-9_]*$ || ! "$commit_sha" =~ ^[0-9a-f]{40}$ ]]; then
  fail handover_failed
fi

args=(--repo "$repository" --key "$key" --ref "$commit_sha" --from-stdin --guarded --no-deploy)
[[ "$replace" == true ]] && args+=(--force)
status=0
printf '%s' "$handover" | jq -j '.value' | bash "$PROVISION_SCRIPT" "${args[@]}" >/dev/null 2>&1 || status=$?
unset handover

# 終了コードの意味は`provision-secret.sh`の`--guarded`の説明にある
case "$status" in
  0) ;;
  10) fail read_failed ;;
  11) fail exists ;;
  12) fail github_check_failed ;;
  13) fail write_failed ;;
  14) fail sync_failed ;;
  *) fail unknown ;;
esac
report succeeded
echo "登録しました（$repository $key）"
