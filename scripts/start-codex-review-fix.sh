#!/usr/bin/env bash
# REVIEW_FIX専用。Codexは購読認証でファイル修正のみ行い、検証・commit・pushはこのスクリプトが管理する。
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/lib/local-repo-resolve.sh"
source "$SCRIPT_DIR/lib/agent-cli.sh"
source "$SCRIPT_DIR/lib/review-usage.sh"
source "$SCRIPT_DIR/lib/pr-review-report.sh"
source "$SCRIPT_DIR/lib/release-evidence.sh"
[[ $# == 6 ]] || { echo 'Usage: start-codex-review-fix.sh owner repo issue PR headSHA jobID' >&2; exit 1; }
owner="$1" repo="$2" issue="$3" pr="$4" sha="$5" JOB_ID="$6"
[[ "$owner/$repo" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ && "$issue" =~ ^[1-9][0-9]*$ && "$pr" =~ ^[1-9][0-9]*$ && "$sha" =~ ^[a-f0-9]{40,64}$ ]] || exit 1
full_name="$owner/$repo"
TMUX_SESSION_NAME="${repo}-review-fix-${issue}"
APP_BASE_URL="$(_review_usage_env_value APP_BASE_URL)"
DISPATCH_SECRET="$(_review_usage_env_value DISPATCH_SECRET)"
host_name="$(_review_usage_env_value DISPATCH_HOST_NAME)"
[[ -n "$host_name" ]] || host_name="$(hostname -s)"
workdir='' local_path='' output='' promptdir='' finished=0
# 失敗の引き継ぎ（#6691）に載せる、いまの工程と出力。
step='開始'
log="$(mktemp "${TMPDIR:-/tmp}/issue-deck-review-fix-log.XXXXXX")"
# run <コマンド…>: 画面に出しながら出力を残す。終了コードはコマンドのもの
run() { "$@" 2>&1 | tee -a "$log"; return "${PIPESTATUS[0]}"; }
fail() { echo "$*" | tee -a "$log" >&2; exit 1; }
# 伏せ字はサーバー側でも通すが、秘密値とホームのパスはホストから出す前に伏せる
failure_json() {
  local tail_text
  tail_text="$(tail -n 40 "$log" | tr -d '\000' | evidence_redact | sed "s#${HOME}#~#g" | tail -c 3000)"
  jq -nc --arg step "$step" --arg output "$tail_text" '{step:$step,output:$output}'
}
finish() {
  local code=$?
  [[ -z "$output" ]] || rm -f "$output"
  [[ -z "$promptdir" ]] || rm -rf "$promptdir"
  pr_review_heartbeat_stop
  if [[ "$finished" != 1 ]]; then
    pr_review_report "$JOB_ID" failed "Codexのレビュー修正が「${step}」で停止しました（終了コード $code）。" '' "$(failure_json || true)"
  fi
  rm -f "$log"
  [[ -z "$workdir" || -z "$local_path" ]] || git -C "$local_path" worktree remove --force "$workdir" >/dev/null 2>&1 || true
}
trap finish EXIT
validate() {
  [[ -n "$APP_BASE_URL" && -n "$DISPATCH_SECRET" ]] || return 1
  local payload
  payload="$(jq -nc --arg jobId "$JOB_ID" --arg host "$host_name" '{action:"validate",jobId:$jobId,host:$host}')"
  local response
  response="$(printf 'Authorization: Bearer %s\n' "$DISPATCH_SECRET" | curl -sS --max-time 30 -X POST -H @- -H 'Content-Type: application/json' --data-binary "$payload" "${APP_BASE_URL%/}/api/dispatch/review-fix")"
  if ! jq -e '.review | type == "string"' <<<"$response" >/dev/null; then
    jq -r '.error // "修正対象の検証に失敗しました"' <<<"$response" | tee -a "$log" >&2
    return 1
  fi
  printf '%s' "$response"
}
pr_review_report "$JOB_ID" running 'Codexでレビュー指摘を修正中です'
PR_REVIEW_RUNNING_MESSAGE='Codexでレビュー指摘を修正中です'
pr_review_heartbeat_start "$JOB_ID"
step='修正対象の確認'
review="$(validate | jq -er '.review')"
step='作業ツリーの準備'
local_path="$(local_repo_resolve_path "$full_name")"
# 同じIssueの既存worktree/セッションへは入らない。ロックは同じホストでの修正二重起動を防ぐ。
lock_root="${TMPDIR:-/tmp}/issue-deck-review-fix-locks"
mkdir -p "$lock_root"
exec 9>"$lock_root/${owner}-${repo}-${issue}.lock"
flock -n 9 || fail '同じIssueの修正が実行中です'
if tmux list-sessions -F '#{session_name}' 2>/dev/null | grep -qx "${repo}-issue-${issue}"; then fail '実装セッションが動いています'; fi
run git -C "$local_path" fetch --quiet origin "refs/heads/issue-${issue}"
[[ "$(git -C "$local_path" rev-parse FETCH_HEAD)" == "$sha" ]] || exit 1
workdir="$(mktemp -d "${TMPDIR:-/tmp}/issue-deck-review-fix.XXXXXX")"
rmdir "$workdir"
run git -C "$local_path" worktree add --detach "$workdir" "$sha" >/dev/null
# 既に導入済みの依存だけを共有する。新規依存やinstallは行わない。
[[ ! -d "$local_path/node_modules" ]] || ln -s "$local_path/node_modules" "$workdir/node_modules"
promptdir="$(mktemp -d "${TMPDIR:-/tmp}/issue-deck-review-fix-prompt.XXXXXX")"
printf '%s\n' "$review" > "$promptdir/review.md"
cat > "$promptdir/prompt.md" <<PROMPT
あなたは $full_name のIssue #$issue / PR #$pr のレビュー指摘を修正します。日本語で応答してください。
CLAUDE.mdとリポジトリの規約を読み、$promptdir/review.mdの指摘だけを修正してください。
「確認事項への利用者の回答」の節があれば、その点は判断済みなので回答に従ってください。
それ以外で人の判断が必要なら変更せず停止してください。依存追加は禁止です。
commit、push、PR作成、ラベル変更はしないでください。検証とpushは呼出元が行います。
レビューが「手作業Issueの起票漏れ」「手作業Issueの記載不足」を指摘している場合は、あなたはGitHubへ書けないため、
起票したい内容を $workdir/.issue-deck-manual-steps.json へJSON配列で書いてください（呼出元が検証して起票します）。
各要素は {"key":"小文字・数字・ハイフンの安定キー","targetRepository":"owner/repo（残作業を実施する対象）","title":"[手作業] <実行する場所>: <やること>","body":"本文"} です。
本文は docs/multi-agent/labels.md の手作業Issue雛形（この作業でできるようになること／前提条件／やること／完了の確認方法／関連）に従い、
AIで実施できる範囲は先に実施したうえで、人の操作が必要な残作業だけを書いてください。秘密値は書かないでください。
同じ内容の既存Issueがあれば呼出元が再利用します。起票だけで足りる場合はコードを変更しないでください。
修正できない場合は終了結果に REVIEW_FIX_BLOCKED と明記してください。
PROMPT
codex_command="$(agent_cli_codex_command)"
settings="$(curl -fsS --max-time 10 "${APP_BASE_URL%/}/api/settings/claude-model")"
model="$(jq -r '.workflowCodexModel // "auto"' <<<"$settings")"
effort="$(jq -r '.workflowCodexReasoningEffort // "default"' <<<"$settings")"
args=()
# 知らないモデル名は失敗にせず、--modelを付けない（CLIの既定。PRレビューと同じ。#5678）。
# ホストのチェックアウトがサーバーより古いと、世代交代で足された名前が届く。
case "$model" in auto) ;; gpt-6.2-astra|gpt-6.2-sol|gpt-6.1-terra|gpt-6-luna|gpt-6-astra|gpt-6-sol|gpt-5.6-terra|gpt-5.5|gpt-5.4) args+=(--model "$model");; *) printf 'Warning: 知らないCodexモデルのため、CLIの既定モデルで修正します: %q\n' "$model" >&2;; esac
case "$effort" in default) ;; low|medium|high|xhigh) args+=(-c "model_reasoning_effort=\"$effort\"");; *) exit 1;; esac
output="$(mktemp)"
# 書込みは隔離worktree内のみ。GitHubへの書込みはCodexに任せない。
step='Codexの修正'
run timeout "${ISSUE_DECK_CODEX_REVIEW_FIX_TIMEOUT_SECONDS:-1800}" "$codex_command" exec --sandbox workspace-write --ephemeral "${args[@]}" --output-last-message "$output" -C "$workdir" - < "$promptdir/prompt.md"
if grep -q 'REVIEW_FIX_BLOCKED' "$output"; then
  cat "$output" >> "$log"
  fail 'Codexが修正できないと判断しました'
fi
rm -f "$output"
[[ "$(git -C "$workdir" rev-parse HEAD)" == "$sha" ]] || exit 1
cd "$workdir"
# 手作業Issueの起票依頼（構造化JSON）を取り出す。差分には含めない。
manual_steps='[]'
if [[ -f .issue-deck-manual-steps.json ]]; then
  manual_steps="$(jq -c '.' .issue-deck-manual-steps.json)" || fail '起票依頼のJSONが不正です'
  rm -f .issue-deck-manual-steps.json
fi
file_manual_steps() {
  local restart="$1" payload response
  payload="$(jq -nc --arg jobId "$JOB_ID" --arg host "$host_name" --argjson requests "$manual_steps" --argjson restart "$restart" '{action:"file-manual-steps",jobId:$jobId,host:$host,requests:$requests,restartReview:$restart}')"
  response="$(printf 'Authorization: Bearer %s\n' "$DISPATCH_SECRET" | curl -sS --max-time 120 -X POST -H @- -H 'Content-Type: application/json' --data-binary "$payload" "${APP_BASE_URL%/}/api/dispatch/review-fix")"
  if ! jq -e '.results | type == "array" and length > 0' <<<"$response" >/dev/null; then
    echo "手作業Issueの起票に失敗しました: $(jq -r '.error // "不明なエラー"' <<<"$response")" | tee -a "$log" >&2
    return 1
  fi
}
have_manual_steps=0
[[ "$(jq 'length' <<<"$manual_steps")" == 0 ]] || have_manual_steps=1
# 起票とリンクだけで解消する場合は、コード差分も空コミットも作らず、起票の検証と同一HEADの再レビュー起動で完了とする。
if [[ "$have_manual_steps" == 1 && -z "$(git status --porcelain -- . ':!node_modules')" ]]; then
  step='手作業Issueの起票'
  file_manual_steps true
  pr_review_report "$JOB_ID" succeeded '手作業Issueを起票・関連付けし、同じHEADで再レビューを起動しました。再レビューの結果を待ちます'
  finished=1
  exit 0
fi
step='差分の確認'
run git diff --check
# 実行可能な検証が無いリポジトリを成功扱いしない。
[[ -f package.json ]] || fail 'package.jsonの検証手順がありません。手動確認が必要です'
# 検証の定義・依存宣言の変更は自動適用せず、人へ渡す。
if ! git diff --quiet "$sha" -- package.json pnpm-lock.yaml package-lock.json yarn.lock; then
  fail '検証定義または依存宣言の変更を含むため停止しました'
fi
manager=npm
[[ ! -f pnpm-lock.yaml ]] || manager=pnpm
verified=0
for task in lint typecheck test; do
  if jq -e --arg task "$task" '.scripts[$task] | type == "string"' package.json >/dev/null; then
    step="検証（$task）"
    CI=true run timeout 600 "$manager" run "$task"
    verified=1
  fi
done
[[ "$verified" == 1 ]] || fail 'lint/typecheck/testの検証手順がありません'
step='commit・push'
[[ -n "$(git status --porcelain)" ]] || fail '修正差分がありません'
[[ "$(validate | jq -er '.review')" == "$review" ]] || fail 'レビュー内容が更新されたため停止しました'
# 共有用symlinkをgit addへ渡さない（対象repoの.gitignoreには依存しない）。
[[ ! -L node_modules ]] || rm node_modules
# 起票依頼があるときは、push前に起票する（pushが再レビューを起動するので、ここでは再レビューを起動しない）。
[[ "$have_manual_steps" != 1 ]] || file_manual_steps false
run git add -A
run git -c user.name='Codex' -c user.email='codex@openai.com' commit -m "レビュー指摘を修正する #${issue}"
# forceもrebaseも行わない。検証後の追いコミットは通常pushが拒否する。
[[ "$(git ls-remote origin "refs/heads/issue-${issue}" | cut -f1)" == "$sha" ]] || exit 1
[[ "$(validate | jq -er '.review')" == "$review" ]] || fail 'レビュー内容が更新されたため停止しました'
run git push origin "HEAD:refs/heads/issue-${issue}"
[[ "$(git ls-remote origin "refs/heads/issue-${issue}" | cut -f1)" == "$(git rev-parse HEAD)" ]] || exit 1
gh pr comment "$pr" --repo "$full_name" --body "Codexがレビュー指摘を修正し、検証後に同じブランチへpushしました。再レビューを待ちます。<!-- issue-deck-source:claude-review-fix -->"
pr_review_report "$JOB_ID" succeeded 'レビュー指摘の修正と検証・pushが完了しました。再レビューを待ちます'
finished=1
