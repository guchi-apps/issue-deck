#!/usr/bin/env bash
# iOSウィジェットの実描画（`DispatchJob.kind = IOS_WIDGET_SNAPSHOT`・#6025）を1件実行する。
#
#   scripts/run-ios-widget-snapshot.sh <ジョブID> <owner/repo> <コミットSHA> <ホスト名>
#
# 呼ぶのはpoller（`run_ios_widget_snapshot_job`）で、バックグラウンドで起こして待たない（巡回を止めないため）。
#
# 1. 対象リポジトリをジョブで指定されたコミットで一時ディレクトリへcloneする（本体のチェックアウトには触れない）
# 2. そのリポジトリの`ios/scripts/render-widget-snapshots.sh <出力先>`を実行する（Macでの描画はスクリプト側。
#    Mac自身ならその場で、DeskMiniならTailscale SSHでMacへ送って描く）
# 3. 出力先の`manifest.json`と画像を`POST /api/dispatch/ios-widget-snapshots`へ送る
# 4. 結果を`POST /api/dispatch/report`へ報告する（描画中は数分おきに`running`を送り、生存を知らせる）
#
# 認証情報（`APP_BASE_URL`・`DISPATCH_SECRET`）はpollerの環境か`~/.config/issue-deck/dispatch.env`から取る
# （`run-chat-codex.sh`と同じ）。
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/lib/review-usage.sh
source "$SCRIPT_DIR/lib/review-usage.sh"

JOB_ID="${1:-}"
REPOSITORY="${2:-}"
COMMIT_SHA="${3:-}"
HOST_NAME_VALUE="${4:-}"
RENDER_TIMEOUT_SECONDS="${ISSUE_DECK_WIDGET_SNAPSHOT_TIMEOUT_SECONDS:-1500}"
HEARTBEAT_SECONDS="${ISSUE_DECK_WIDGET_SNAPSHOT_HEARTBEAT_SECONDS:-120}"
# Next.jsのproxyを通る本文の上限（既定10MB）より小さく抑える
MAX_PAYLOAD_BYTES="${ISSUE_DECK_WIDGET_SNAPSHOT_MAX_PAYLOAD_BYTES:-9000000}"
RENDER_SCRIPT="ios/scripts/render-widget-snapshots.sh"

if [[ ! "$JOB_ID" =~ ^[a-z0-9]{8,32}$ || ! "$REPOSITORY" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ||
  ! "$COMMIT_SHA" =~ ^[0-9a-f]{40}$ || -z "$HOST_NAME_VALUE" ]]; then
  echo "Usage: scripts/run-ios-widget-snapshot.sh <ジョブID> <owner/repo> <コミットSHA> <ホスト名>" >&2
  exit 2
fi

APP_BASE_URL_VALUE="$(_review_usage_env_value APP_BASE_URL)"
DISPATCH_SECRET_VALUE="$(_review_usage_env_value DISPATCH_SECRET)"
if [[ -z "$APP_BASE_URL_VALUE" || -z "$DISPATCH_SECRET_VALUE" ]]; then
  echo "APP_BASE_URL / DISPATCH_SECRET が設定されていません。" >&2
  exit 1
fi

WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/issue-deck-widget-snapshot.XXXXXX")"
HEARTBEAT_PID=""
cleanup() {
  stop_heartbeat
  rm -rf "$WORK_DIR"
}
trap cleanup EXIT

# シークレットはコマンドライン引数に置かない（`ps`で見えるため）。本文はファイルで渡す（引数長の上限を避ける）
api_post() {
  local path="$1" body_file="$2"
  printf 'Authorization: Bearer %s\n' "$DISPATCH_SECRET_VALUE" |
    curl --silent --show-error --max-time 120 --request POST --header @- \
      --header 'Content-Type: application/json' --data-binary "@$body_file" \
      --write-out '%{http_code}' --output "$WORK_DIR/response.json" \
      "${APP_BASE_URL_VALUE%/}${path}" || printf '000'
}

# report <running|succeeded|failed> [メッセージ]
report() {
  local status="$1" message="${2:-}" code
  jq -n --arg jobId "$JOB_ID" --arg host "$HOST_NAME_VALUE" --arg status "$status" --arg message "$message" \
    '{jobId: $jobId, host: $host, status: $status} + (if $message == "" then {} else {message: $message} end)' \
    >"$WORK_DIR/report.json"
  code="$(api_post /api/dispatch/report "$WORK_DIR/report.json")"
  [[ "$code" =~ ^2 ]] || echo "報告に失敗しました（$status・HTTP $code）" >&2
}

stop_heartbeat() {
  [[ -n "$HEARTBEAT_PID" ]] && kill "$HEARTBEAT_PID" 2>/dev/null || true
  HEARTBEAT_PID=""
}

fail() {
  echo "$1" >&2
  # 終わりの報告の後に`running`が届かないよう、先に生存報告を止める
  stop_heartbeat
  report failed "$1"
  exit 1
}

report running "描画を始めます（$REPOSITORY@${COMMIT_SHA:0:7}）"

# 描画は数分かかる。ジョブの生存時刻（10分で時間切れ）を保つため、終わるまで定期的に`running`を送る
(
  while sleep "$HEARTBEAT_SECONDS"; do
    report running "Macで描画しています（$REPOSITORY@${COMMIT_SHA:0:7}）"
  done
) &
HEARTBEAT_PID=$!

REPO_DIR="$WORK_DIR/repo"
OUT_DIR="$WORK_DIR/out"
if ! gh repo clone "$REPOSITORY" "$REPO_DIR" -- --quiet --filter=blob:none --no-checkout >"$WORK_DIR/clone.log" 2>&1 ||
  ! git -C "$REPO_DIR" checkout --quiet "$COMMIT_SHA" >>"$WORK_DIR/clone.log" 2>&1; then
  fail "リポジトリを取得できませんでした: $(tail -n 3 "$WORK_DIR/clone.log" | tr '\n' ' ' | cut -c1-400)"
fi
if [[ ! -f "$REPO_DIR/$RENDER_SCRIPT" ]]; then
  fail "このアプリには書き出しスクリプト（$RENDER_SCRIPT）がありません"
fi

if ! timeout "$RENDER_TIMEOUT_SECONDS" bash "$REPO_DIR/$RENDER_SCRIPT" "$OUT_DIR" >"$WORK_DIR/render.log" 2>&1; then
  fail "描画に失敗しました: $(grep -v '^[[:space:]]*$' "$WORK_DIR/render.log" | tail -n 6 | cut -c1-200 | tr '\n' ' ' | cut -c1-1500)"
fi
if ! jq -e '.snapshots | type == "array"' "$OUT_DIR/manifest.json" >/dev/null 2>&1; then
  fail "manifest.json が書き出されていません"
fi

# 本文を組み立てる。画像はbase64でファイル経由（1枚でも引数長の上限を超えうる）
jq -n --arg jobId "$JOB_ID" --arg host "$HOST_NAME_VALUE" --arg commitSha "$COMMIT_SHA" \
  --slurpfile manifest "$OUT_DIR/manifest.json" \
  '{jobId: $jobId, host: $host, commitSha: $commitSha, manifest: $manifest[0], images: {}}' >"$WORK_DIR/payload.json"
while IFS= read -r file; do
  # ファイル名はmanifestの値。出力先の外を指すものは送らない（サーバー側でも形を検証する）
  [[ "$file" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*\.png$ && -f "$OUT_DIR/$file" ]] || continue
  base64 <"$OUT_DIR/$file" | tr -d '\n' >"$WORK_DIR/image.b64"
  jq --arg file "$file" --rawfile data "$WORK_DIR/image.b64" '.images[$file] = $data' \
    "$WORK_DIR/payload.json" >"$WORK_DIR/payload.next.json"
  mv "$WORK_DIR/payload.next.json" "$WORK_DIR/payload.json"
done < <(jq -r '.snapshots[].file // empty' "$OUT_DIR/manifest.json")

size="$(wc -c <"$WORK_DIR/payload.json" | tr -d ' ')"
if ((size > MAX_PAYLOAD_BYTES)); then
  fail "画像の合計が大きすぎます（${size}バイト。上限${MAX_PAYLOAD_BYTES}バイト）"
fi

code="$(api_post /api/dispatch/ios-widget-snapshots "$WORK_DIR/payload.json")"
if [[ ! "$code" =~ ^2 ]]; then
  fail "画像を送れませんでした（HTTP $code）: $(jq -r '.message // .error // empty' "$WORK_DIR/response.json" 2>/dev/null | cut -c1-300)"
fi
saved="$(jq -r '.saved // 0' "$WORK_DIR/response.json")"
skipped="$(jq -r '.skipped // 0' "$WORK_DIR/response.json")"
message="${saved}枚の画像を取り込みました（${REPOSITORY}@${COMMIT_SHA:0:7}）"
((skipped > 0)) && message+="。${skipped}枚は形が合わず取り込みませんでした"
stop_heartbeat
report succeeded "$message"
echo "$message"
