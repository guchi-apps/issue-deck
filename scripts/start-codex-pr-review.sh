#!/usr/bin/env bash
# サブPCで認証済みのCodex CLIまたはClaude Code CLIを、PRの差分レビューに使う。対象はdevelop向けPR
# （Codex・#3990）と、mainへ直接マージするPR（Codex・Claude・#6704）。ファイル名は呼び出し元との
# 互換のためそのままにしている。
#
# 呼ぶのはサブPCのpoller。issue-deckのDispatchJob（`PR_REVIEW`・#3990）を取ったpollerが、tmuxの中で
# `--run`を起動する。**状態の正本はDispatchJob**で、このスクリプトが開始・生存報告・結果を報告する
# （`lib/pr-review-report.sh`）。GitHubへ残す判定印（`issue-deck-codex-review-verdict`）は、人が
# 読む結果の記録と、リリースPRの集計・画面のparserとの互換のためで、ジョブキューとしては使わない。
# かつての`--sweep`（全リポジトリのopen PRを巡回して要求印を拾う）は廃止した。
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/lib/local-repo-resolve.sh
source "$SCRIPT_DIR/lib/local-repo-resolve.sh"
# shellcheck source=scripts/lib/agent-cli.sh
source "$SCRIPT_DIR/lib/agent-cli.sh"
# shellcheck source=scripts/lib/session-usage.sh
source "$SCRIPT_DIR/lib/session-usage.sh"
# shellcheck source=scripts/lib/review-usage.sh
source "$SCRIPT_DIR/lib/review-usage.sh"
# shellcheck source=scripts/lib/pr-review-report.sh
source "$SCRIPT_DIR/lib/pr-review-report.sh"

VERDICT_PREFIX='issue-deck-codex-review-verdict:'
SOURCE_MARKER='<!-- issue-deck-source:codex-review-develop -->'
AGENT=codex
AGENT_LABEL=Codex
TIMEOUT_SECONDS="${ISSUE_DECK_CODEX_PR_REVIEW_TIMEOUT_SECONDS:-1800}"
WORK_ROOT="${ISSUE_DECK_CODEX_PR_REVIEW_ROOT:-${TMPDIR:-/tmp}/issue-deck-codex-pr-reviews}"

usage() {
  echo "Usage: scripts/start-codex-pr-review.sh --run <owner> <repo> <PR番号> <base SHA> <head SHA> [<ジョブID> [codex|claude]]" >&2
  echo "       scripts/start-codex-pr-review.sh --usage-flush <owner> <repo>" >&2
}

session_name_for() {
  local repo="$1" pr_number="$2" head_sha="$3"
  printf '%s' "${repo//[^A-Za-z0-9_-]/-}-${AGENT}-pr-review-${pr_number}-${head_sha:0:12}"
}

# ジョブへ報告済みか。**どの経路で終わっても、最後に1回だけ終了を報告する**（EXITトラップが
# 未報告なら「起動前の失敗」として報告する）。起動前に落ちても、30分待たずに原因が分かる（#3990）。
JOB_ID=""
JOB_REPORTED=0
JOB_FAILURE_NOTE="レビューの準備中に失敗しました"
TMUX_SESSION_NAME=""

report_finish() {
  local status="$1" message="$2" verdict="${3:-}"
  [[ "$JOB_REPORTED" -eq 0 ]] || return 0
  JOB_REPORTED=1
  pr_review_heartbeat_stop
  pr_review_report "$JOB_ID" "$status" "$message" "$verdict"
}

on_exit() {
  local code=$?
  if ((code != 0)); then
    report_finish failed "${JOB_FAILURE_NOTE}（終了コード ${code}）。DeskMiniの実行ログ（tmuxセッション ${TMUX_SESSION_NAME:-不明}）を確認してください。"
  fi
}

require_command() {
  command -v "$1" >/dev/null 2>&1 || {
    echo "Error: $1 コマンドが見つかりません。" >&2
    exit 1
  }
}

# 利用者が画面で答えた確認事項（#6636）。Codexは読み取り専用でIssueを読めないため、ここで抜き出して
# 渡す。issue-deckのApp botか書き込み権限者の投稿だけを採る。取れなければ何も足さない
append_review_answers() {
  local full_name="$1" pr_number="$2" issue comments login bodies trusted='["issue-deck[bot]"]'
  issue="$(gh api "repos/${full_name}/pulls/${pr_number}" --jq '.head.ref' 2>/dev/null || true)"
  [[ "$issue" =~ ^issue-([0-9]+)$ ]] || return 0
  issue="${BASH_REMATCH[1]}"
  comments="$(gh api --paginate "repos/${full_name}/issues/${issue}/comments" 2>/dev/null | jq -sc --arg pr "$pr_number" 'add // [] | [.[] | select((.body // "") | contains("<!-- issue-deck-review-answers pr=" + $pr + " sha="))]' 2>/dev/null)" || return 0
  for login in $(jq -r '[.[].user.login] | unique | .[]' <<<"$comments" 2>/dev/null); do
    case "$(gh api "repos/${full_name}/collaborators/${login}/permission" --jq .permission 2>/dev/null || true)" in
      admin | write) trusted="$(jq -c --arg login "$login" '. + [$login]' <<<"$trusted")" ;;
    esac
  done
  # 同じコミットへ答え直した場合は、最後の1件だけを渡す
  bodies="$(jq -r --argjson trusted "$trusted" '[.[] | select(.user.login as $login | any($trusted[]; . == $login))]
    | group_by(.body | capture("issue-deck-review-answers pr=[0-9]+ sha=(?<sha>[^ ]+)").sha) | map(last) | sort_by(.created_at) | map(.body) | join("\n\n")' <<<"$comments" 2>/dev/null)" || return 0
  [[ -z "$bodies" ]] || printf '\n## 確認事項への回答\n\n%s' "$bodies"
}

# `claude -p --output-format json`の結果から、使用量の報告に使う集計を作る。金額は入出力の内訳を
# 持たないので総額だけを渡す。
claude_print_usage_summary() {
  jq -c 'select(.session_id != null and .usage != null) | {threadId: .session_id, usage: {
    responses: (.num_turns // 1),
    inputTokens: (.usage.input_tokens // 0),
    cacheCreateTokens: (.usage.cache_creation_input_tokens // 0),
    cacheReadTokens: (.usage.cache_read_input_tokens // 0),
    outputTokens: (.usage.output_tokens // 0),
    costUsd: (.total_cost_usd // null)}}'
}

cleanup_review_worktree() {
  git -C "$1" worktree remove --force "$2" >/dev/null 2>&1 || rm -rf "$2"
}

run_review() {
  local owner="$1" repo="$2" pr_number="$3" base_sha="$4" head_sha="$5"
  JOB_ID="${6:-}"
  TMUX_SESSION_NAME="$(session_name_for "$repo" "$pr_number" "$head_sha")"
  trap on_exit EXIT
  local full_name="$owner/$repo" local_path workdir prompt_file output_file log_file
  local verdict_pattern codex_command="" cleanup_command codex_model reasoning_effort claude_model base_ref
  local events_file started_at ended_at exit_code run_status usage_summary resolved_model
  local issue_number head_ref comment_url comment_status

  require_command gh
  require_command git
  require_command timeout
  require_command jq
  if [[ "$AGENT" == claude ]]; then
    require_command claude
  else
    codex_command="$(agent_cli_codex_command)"
    require_command "$codex_command"
  fi
  # pollerが渡すAPP_BASE_URLから、PRレビュー専用の設定を読む。取得できない環境では従来どおり
  # Codex CLIの既定を使うため、ローカル単体実行や一時的なIssueDeck停止でレビューを止めない。
  codex_model=auto
  reasoning_effort=default
  claude_model=sonnet
  if [[ -n "${APP_BASE_URL:-}" ]]; then
    local settings_json
    settings_json="$(curl -fsS --max-time 5 "${APP_BASE_URL%/}/api/settings/claude-model" 2>/dev/null || true)"
    if [[ -n "$settings_json" ]]; then
      codex_model="$(jq -r '.workflowCodexModel // "auto"' <<<"$settings_json" 2>/dev/null || printf 'auto')"
      reasoning_effort="$(jq -r '.workflowCodexReasoningEffort // "default"' <<<"$settings_json" 2>/dev/null || printf 'default')"
      claude_model="$(jq -r '.workflowClaudeModel // "auto"' <<<"$settings_json" 2>/dev/null || printf 'auto')"
    fi
  fi
  case "$codex_model" in auto|gpt-6.2-astra|gpt-6.2-sol|gpt-6.1-terra|gpt-6-luna|gpt-6-astra|gpt-6-sol|gpt-5.6-terra|gpt-5.5|gpt-5.4) ;; *) codex_model=auto ;; esac
  # `auto`・DeepSeek・想定外の値はレビュー用の既定（sonnet）にする
  [[ "$claude_model" =~ ^(claude-[a-z0-9-]+|fable|opus|sonnet|haiku)$ ]] || claude_model=sonnet
  case "$reasoning_effort" in default|low|medium|high|xhigh) ;; *) reasoning_effort=default ;; esac
  [[ -f "$SCRIPT_DIR/prompts/codex-pr-review-agent.md" ]] || {
    echo "Error: PRレビュー用プロンプトがありません。" >&2
    exit 1
  }
  JOB_FAILURE_NOTE="レビューの準備に失敗しました（clone・設定・コマンド）"
  local_path="$(local_repo_resolve_path "$full_name")"
  mkdir -p "$WORK_ROOT"
  # 同じHEADをClaudeとCodexが同時にレビューしても取り合わないよう、Claudeは名前を分ける（#6704）。
  # Codexは従来の名前のまま（旧ログの補完`review_usage_backfill_logs`がこの形を読む）
  local work_name="${repo}-${pr_number}-${head_sha:0:12}"
  [[ "$AGENT" == codex ]] || work_name+="-${AGENT}"
  workdir="$WORK_ROOT/$work_name"
  prompt_file="$WORK_ROOT/$work_name.md"
  output_file="$WORK_ROOT/$work_name.out"
  log_file="$WORK_ROOT/$work_name.log"
  events_file="$WORK_ROOT/$work_name.events.jsonl"
  verdict_pattern="${VERDICT_PREFIX}(lgtm|needs-check|changes-requested) sha=${head_sha}"

  # EXITトラップはrun_review終了後に動くため、local変数の値をここで固定する。
  # 終了の報告（`on_exit`）も同じトラップで行う（トラップは1つしか持てない）。
  printf -v cleanup_command 'cleanup_review_worktree %q %q' "$local_path" "$workdir"
  trap "on_exit; $cleanup_command" EXIT
  JOB_FAILURE_NOTE="PRのコードの取得・レビュー用worktreeの作成に失敗しました"

  rm -rf "$workdir"
  # SHAそのもののfetchを許さないホストもあるため、GitHubが公開しているPR refとbaseブランチを取る。
  # baseは固定しない（`develop`を持たないmain単線のリポジトリがある。#6704）。
  # 取得後にhead SHAをworktreeへ指定することで、要求時点と異なる追いコミットは読まない。
  base_ref="$(gh api "repos/${full_name}/pulls/${pr_number}" --jq '.base.ref')"
  git check-ref-format "refs/heads/${base_ref}" || {
    echo "Error: PRのbaseブランチを取得できません: ${base_ref}" >&2
    exit 1
  }
  git -C "$local_path" fetch --quiet origin "$base_ref" "refs/pull/${pr_number}/head"
  git -C "$local_path" worktree add --detach "$workdir" "$head_sha" >/dev/null
  sed \
    -e "s|{{REPOSITORY}}|$full_name|g" \
    -e "s|{{PR_NUMBER}}|$pr_number|g" \
    -e "s|{{BASE_SHA}}|$base_sha|g" \
    -e "s|{{HEAD_SHA}}|$head_sha|g" \
    "$SCRIPT_DIR/prompts/codex-pr-review-agent.md" >"$prompt_file"
  append_review_answers "$full_name" "$pr_number" >>"$prompt_file"
  if [[ "$AGENT" == claude ]]; then
    # 判定印は`issue-deck-review-verdict`（画面のparserがClaudeのレビューとして読む）。
    # Claudeにはコマンドを実行させないので、差分はworktreeへ書き出して読ませる。
    # `sed -i`はGNU版とBSD版で書き方が違うので使わない（#6721）
    local prompt_body
    prompt_body="$(<"$prompt_file")"
    printf '%s\n' "${prompt_body//issue-deck-codex-review-verdict/issue-deck-review-verdict}" >"$prompt_file"
    # PRが同じ名前のシンボリックリンクを持っていても、リンク先へ書かないよう先に消す（#6721）
    rm -rf "$workdir/.issue-deck-review.diff"
    git -C "$workdir" diff "${base_sha}...${head_sha}" >"$workdir/.issue-deck-review.diff"
    printf '\n## 差分の読み方\n\nコマンドは実行できません。`git diff`の代わりに、作業ディレクトリの`.issue-deck-review.diff`（上記の差分そのもの）を読んでください。\n' >>"$prompt_file"
  fi

  # `--json`（Claudeは`--output-format json`）で使用量を取る（#3995）。出力には会話の本文も
  # 含まれるので、数値だけを取り出したら消す（下の`rm -f "$events_file"`）。
  started_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  # 画面で「どのモデルで走っているか」を読めるよう、実行中の報告へモデル名を添える（#3990）
  if [[ "$AGENT" == claude ]]; then
    resolved_model="$claude_model"
  else
    resolved_model="$(review_usage_codex_model "$codex_model")"
  fi
  PR_REVIEW_RUNNING_MESSAGE="${AGENT_LABEL}でレビューを実行中です（モデル: ${resolved_model:-既定}）"
  pr_review_report "$JOB_ID" running "$PR_REVIEW_RUNNING_MESSAGE"
  pr_review_heartbeat_start "$JOB_ID"
  JOB_FAILURE_NOTE="${AGENT_LABEL}の実行後の処理に失敗しました"
  exit_code=0
  if [[ "$AGENT" == claude ]]; then
    # 作業ディレクトリはPRのHEADなので、中身を信用しない（#6721）。
    # - `--setting-sources ""`: user・project・localの設定を読まない。PRの`.claude/`（hooks・許可規則）と
    #   `CLAUDE.md`が効かず、利用者の許可規則で読める範囲が広がることもない
    # - `--allowedTools`は渡さない: 作業ディレクトリ内の読み取りは許可なしで通り、外（シンボリックリンクの
    #   先を含む）は`-p`では拒否される
    (cd "$workdir" && timeout "$TIMEOUT_SECONDS" "$SCRIPT_DIR/claude-credit-run.sh" -p --model "$claude_model" \
      --output-format json --no-session-persistence --strict-mcp-config --setting-sources "" --tools Read,Grep,Glob \
      --disallowedTools Bash Edit Write NotebookEdit WebFetch WebSearch Task Agent \
      <"$prompt_file" >"$events_file" 2>"$log_file") || exit_code=$?
  else
    local -a codex_model_args=()
    [[ "$codex_model" = auto ]] || codex_model_args=(-m "$codex_model")
    [[ "$reasoning_effort" = default ]] || codex_model_args+=(--config "model_reasoning_effort=$reasoning_effort")
    timeout "$TIMEOUT_SECONDS" "$codex_command" exec --json --sandbox read-only --ephemeral "${codex_model_args[@]}" \
      --output-last-message "$output_file" -C "$workdir" <"$prompt_file" >"$events_file" 2>"$log_file" || exit_code=$?
  fi
  pr_review_heartbeat_stop
  ended_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  case "$exit_code" in
    0) run_status=completed ;;
    124) run_status=timeout ;;
    *) run_status=failed ;;
  esac
  if [[ "$AGENT" == claude ]]; then
    jq -r 'select(.is_error != true) | .result // empty' "$events_file" >"$output_file" 2>/dev/null || : >"$output_file"
    usage_summary="$(claude_print_usage_summary <"$events_file" 2>/dev/null || true)"
  fi
  ((exit_code == 0)) || : >"$output_file"
  if [[ "$AGENT" == codex ]]; then
    resolved_model="$(review_usage_codex_model "$codex_model")"
    usage_summary="$(codex_exec_usage_summary "$resolved_model" <"$events_file" 2>/dev/null || true)"
  fi
  rm -f "$events_file"
  local verdict="" failure_message=""
  if ! grep -qE "$verdict_pattern" "$output_file" 2>/dev/null; then
    case "$run_status" in
      timeout) failure_message="${AGENT_LABEL}が${TIMEOUT_SECONDS}秒以内に終わらなかったためタイムアウトしました。" ;;
      failed) failure_message="${AGENT_LABEL} CLIが失敗しました（終了コード ${exit_code}）。" ;;
      *) failure_message="${AGENT_LABEL}の出力から有効な判定（lgtm / needs-check / changes-requested）を読み取れませんでした。" ;;
    esac
    cat >"$output_file" <<EOF
⚠️ ${AGENT_LABEL}によるレビューを完了できなかったか、有効な判定を取得できませんでした。DeskMiniの実行ログを確認してください。

<!-- ${VERDICT_PREFIX}failed sha=$head_sha -->
$SOURCE_MARKER
EOF
  else
    verdict="$(grep -oE "${VERDICT_PREFIX}(lgtm|needs-check|changes-requested) sha=${head_sha}" "$output_file" | tail -n 1 |
      sed -E "s/^${VERDICT_PREFIX}([a-z-]+) sha=.*$/\1/")"
    printf '\n%s\n' "$SOURCE_MARKER" >>"$output_file"
  fi
  comment_status=0
  comment_url="$(gh pr comment "$pr_number" --repo "$full_name" --body-file "$output_file")" || comment_status=$?
  [[ -n "$comment_url" ]] && printf '%s\n' "$comment_url"

  # ジョブへ結果を報告する（#3990）。**GitHubへ結果を記録できなかったときは成功にしない**
  # ——人がGitHubだけを見ても結果を読める状態を保つため、記録の失敗は状態として明示する。
  # 使用量の報告より先に行い、報告の失敗でレビューの結果を変えない。
  if [[ -n "$failure_message" ]]; then
    report_finish failed "$failure_message"
  elif ((comment_status != 0)); then
    report_finish failed "判定は ${verdict} でしたが、GitHubへレビュー結果を記録できませんでした。"
  else
    report_finish succeeded "${AGENT_LABEL}レビューが完了しました（${verdict}）" "$verdict"
  fi

  # 使用量の報告（#3995）。**判定の投稿より後に回し、失敗してもレビューの結果を変えない。**
  # 対象Issueはブランチ名`issue-<番号>`から解決する（取れなければPR番号だけで残る）。
  head_ref="$(gh api "repos/${full_name}/pulls/${pr_number}" --jq '.head.ref' 2>/dev/null || true)"
  issue_number=""
  [[ "$head_ref" =~ ^issue-([1-9][0-9]*)$ ]] && issue_number="${BASH_REMATCH[1]}"
  [[ "$comment_url" =~ ^https:// ]] || comment_url=""
  review_usage_record "$AGENT" "${AGENT}-pr-review" "$full_name" "$pr_number" "$head_sha" "$issue_number" \
    "$run_status" "$started_at" "$ended_at" "$resolved_model" "$comment_url" "$usage_summary"
  review_usage_flush
  return "$comment_status"
}

# 使用量の報告（#3995）の補完と送り直しだけを行う。pollerが巡回のたびに呼ぶ。
# 報告を入れる前の実行を「使用量の記録なし」として補完し、前回までに送れなかった報告
# （本番の不通・未デプロイの間に溜まったもの）をあわせて送り直す。GitHubには触れない。
usage_flush() {
  local owner="$1" repo="$2"
  mkdir -p "$WORK_ROOT"
  review_usage_backfill_logs "$WORK_ROOT" "$owner" "$repo"
  review_usage_flush
}

case "${1:-}" in
  --usage-flush)
    [[ $# -eq 3 ]] || { usage; exit 2; }
    usage_flush "$2" "$3"
    ;;
  --run)
    [[ $# -ge 6 && $# -le 8 ]] || { usage; exit 2; }
    case "${8:-codex}" in
      codex) ;;
      claude)
        AGENT=claude
        AGENT_LABEL=Claude
        VERDICT_PREFIX='issue-deck-review-verdict:'
        SOURCE_MARKER='<!-- issue-deck-source:claude-pr-review -->'
        ;;
      *) usage; exit 2 ;;
    esac
    run_review "$2" "$3" "$4" "$5" "$6" "${7:-}"
    ;;
  *)
    usage
    exit 2
    ;;
esac
