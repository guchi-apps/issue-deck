#!/usr/bin/env bash
# StatusHubへ新しいアプリをオーナー専用で登録し直す（#6616）。
#
# 画面の「新規アプリを立ち上げる」が登録に失敗したときに、手作業Issueから呼ぶ。同じ内容なら
# 何度実行してもよい（登録済みは200で何も変わらない）。**内容を変えると409になる。**
#
# 使い方:
#   scripts/register-shared-login.sh --id sample-app --name 'サンプル' \
#     --redirect-uri https://sample.gucchii.com/auth/sso/callback
#
# 資格情報は1Passwordから読む（書き込み用トークンをサブシェルの中だけで使う）。値は出力しない。
set -euo pipefail

WRITER_ENV="${OP_WRITER_ENV:-$HOME/.config/issue-deck/op-writer.env}"
TOKEN_REF="op://apps/status-hub/access-registration-token"
BASE_URL="${ACCESS_API_URL:-https://admin.gucchii.com}"

ID="" NAME="" REDIRECT_URI=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --id) ID="$2"; shift 2 ;;
    --name) NAME="$2"; shift 2 ;;
    --redirect-uri) REDIRECT_URI="$2"; shift 2 ;;
    *) echo "unknown option: $1" >&2; exit 1 ;;
  esac
done
[[ -n "$ID" && -n "$NAME" && -n "$REDIRECT_URI" ]] || {
  echo "--id・--name・--redirect-uri は必須です" >&2; exit 1; }
[[ -r "$WRITER_ENV" ]] || { echo "1Passwordのトークンがありません: $WRITER_ENV" >&2; exit 1; }

token="$( set -a; . "$WRITER_ENV"; set +a; op read "$TOKEN_REF" </dev/null )" || {
  echo "資格情報を読めません: $TOKEN_REF" >&2; exit 1; }

body="$(jq -n --arg id "$ID" --arg name "$NAME" --arg uri "$REDIRECT_URI" \
  '{id: $id, name: $name, permissions: ["member"], redirectUris: [$uri]}')"

response="$(mktemp)"
trap 'rm -f "$response"' EXIT
# 資格情報はargv（プロセス一覧）へ載せず、標準入力の設定として渡す
status="$(printf 'header = "authorization: Bearer %s"\n' "$token" |
  curl -sS --max-time 30 --config - -o "$response" -w '%{http_code}' \
    -H 'content-type: application/json' --data-raw "$body" \
    "${BASE_URL%/}/api/access/v1/registrations")"
unset token

case "$status" in
  200) echo "StatusHubへ登録済みです（$ID。何も変えていません）" ;;
  201) echo "StatusHubへ登録しました（$ID。使えるのはオーナーだけです）" ;;
  *) echo "登録できませんでした（HTTP $status）: $(cat "$response")" >&2; exit 1 ;;
esac
