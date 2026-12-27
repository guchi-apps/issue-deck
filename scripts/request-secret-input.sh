#!/usr/bin/env bash
# 実装セッションが、秘密値（外部サービスのAPIキーなど）の入力を利用者へ依頼する（#6452）。
#
# IssueDeckの設定「秘密値」に入力欄が出て、利用者が値を送るとDeskMiniが1Passwordへ登録し、GitHubのsecretへ同期する。
# **値はこのスクリプトにもIssueにも書かない。** 登録が終わると、このセッションへ固定の1行が届く。
#
# 使い方:
#   scripts/request-secret-input.sh --repo <owner/repo> --issue <番号> --key <KEY> --purpose "<用途（日本語・1行）>" [--ref <ブランチ>]
#
#   --ref  マニフェスト（.github/secrets-manifest.tsv）を読むブランチ。既定は develop。
#          行を足したばかりなら、pushしたうえで作業ブランチ（issue-<番号>）を指定する
#
# 対象はSCOPEが`repo`・KINDが`secret`の行だけ。複数のキーが要るときはキーごとに1回ずつ呼ぶ。
# **依頼したら応答を終えて待つ。** 作業中のままだと、登録を知らせる1行が見送られる。
set -euo pipefail

usage="usage: $0 --repo <owner/repo> --issue <番号> --key <KEY> --purpose <用途> [--ref <ブランチ>]"
repository="" issue="" key="" purpose="" ref="develop"
while [[ $# -gt 0 ]]; do
  [[ $# -ge 2 ]] || { echo "$usage" >&2; exit 2; }
  case "$1" in
    --repo) repository="$2" ;;
    --issue) issue="$2" ;;
    --key) key="$2" ;;
    --purpose) purpose="$2" ;;
    --ref) ref="$2" ;;
    *) echo "$usage" >&2; exit 2 ;;
  esac
  shift 2
done
if [[ -z "$repository" || -z "$key" || -z "$purpose" || ! "$issue" =~ ^[1-9][0-9]*$ ]]; then
  echo "$usage" >&2
  exit 2
fi

env_file="${ISSUE_DECK_DISPATCH_ENV:-$HOME/.config/issue-deck/dispatch.env}"
[[ -f "$env_file" ]] || { echo "dispatch.envが見つかりません: $env_file" >&2; exit 1; }
# shellcheck disable=SC1090
source "$env_file"
[[ -n "${APP_BASE_URL:-}" && -n "${DISPATCH_SECRET:-}" ]] || { echo "APP_BASE_URL/DISPATCH_SECRETが未設定です" >&2; exit 1; }

body="$(jq -n --arg repository "$repository" --argjson issue "$issue" --arg key "$key" \
  --arg purpose "$purpose" --arg ref "$ref" \
  '{action: "request", repository: $repository, issue: $issue, key: $key, purpose: $purpose, ref: $ref}')"

response="$(printf 'Authorization: Bearer %s\n' "$DISPATCH_SECRET" |
  curl -sS --max-time 60 --header @- --header 'Content-Type: application/json' \
    --data "$body" --write-out '\n%{http_code}' "${APP_BASE_URL%/}/api/dispatch/sessions/secret-input")"
code="${response##*$'\n'}"
if [[ "$code" != 200 ]]; then
  message="$(printf '%s' "${response%$'\n'*}" | jq -r '.message // .error // empty' 2>/dev/null || true)"
  echo "依頼できませんでした（HTTP $code）: ${message:-応答を読めません}" >&2
  exit 1
fi
echo "$key の入力を依頼しました。利用者が設定「秘密値」で登録すると、このセッションへ連絡が届きます。応答を終えて待ってください。"
