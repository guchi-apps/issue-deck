#!/usr/bin/env bash
# 計画の関門（G1・#1218）のセッションを起こすランチャー（#1855）。
#
# 使い方:
#   scripts/start-plan-review.sh <owner> <repo> <issue番号>
#   scripts/start-plan-review.sh --prepare-only <owner> <repo> <issue番号>
#
# 呼び出し経路:
#   ローカルセッションが計画を投稿（ExitPlanMode のフック → POST /api/dispatch/sessions/plan）
#     → ジョブキュー（kind=PLAN_REVIEW）→ scripts/subpc-dispatch-poller.sh → このスクリプト
#   issue-deckの画面「計画をレビュー」からも同じジョブが積まれる。
#
# **人が叩く入口は scripts/start-reviewer.sh --plan の方**（本体チェックアウトで対話セッションを
# 起こす）。こちらは自動起動用で、次の3点が違う。
#
#   作業ディレクトリ  対象リポジトリの `origin/develop` のスナップショット（detachedのworktree）。
#                     **本体チェックアウトを占有しない** — 本体で `git checkout develop` すると、
#                     `gh pr checkout` で作業中のレビュー・統合セッション（G2）のブランチを奪う。
#                     未コミットの変更があるだけで起動できなくなる問題も避けられる。
#                     ついでに、参照するコードが古いままになる問題（#1583）も起きない
#   実行             `claude -p` を1回。**レビュー1本で終わり、セッションごと畳む。**
#                     人が付き添う前提が無いので対話セッションにしない
#   許可ツール        Actionsの計画レビューと同じ許可リスト（`gh pr merge`・`gh issue edit` を
#                     含めない）。承認まで倒せないこと・自己承認の構図にならないことを構造で担保する
#                     （docs/multi-agent/gates.md「G1が承認しない理由」）
#
# **フック（session-notify.sh）は付けない。** 実装セッション用の経路（run-issue-session.sh）へ
# 載せると、同じIssueに受付コメント（#1119）と締めのコメント（#1119）が二重に出る。加えて、
# レビュー中に承認プロンプトが出ると`00.check-user`の理由ラベルが`01.check-plan`から
# `01.check-input`へ書き換わり、その後の`Stop`で**このIssueの`00.check-user`（＝計画の
# 承認待ち）ごと外れる**。G1は計画の承認待ちを解く役ではない。
#
# 代償として、このセッションは通知にもpollerのセッション報告にも自動回収にも乗らない。
# そこは**同時に走る本数の上限**（poller側の`DISPATCH_MAX_PLAN_REVIEWS`）と、
# 下の**実行時間の上限**の2つで受ける。
#
# セッション名は `<リポジトリ名>-plan-review-<番号>`。**実装セッションの `<リポジトリ名>-issue-<番号>`
# とは別の形にしてある** — pollerのセッション報告・本数の計上・停止/終了の突き合わせはすべて
# `-issue-` の規約に依存しており、そこへ混ざると「実装セッションのつもりで計画レビューを畳む」
# ことになる。
#
# 環境変数:
#   ISSUE_DECK_PLAN_REVIEW_BASE         プロンプト・ログ・参照スナップショットの置き場
#                                       （既定 ~/apps/issue-deck-worktrees/.plan-reviews）
#   ISSUE_DECK_PLAN_REVIEW_TIMEOUT_SECONDS
#                                       1本のレビューに被せる上限秒数（既定1800・0で無効）
#   ISSUE_DECK_PLAN_REVIEW_JOB_ID       ジョブID（pollerが渡す）。レビューが異常終了したら
#                                       `report-plan-review-failure.sh`がこのジョブを失敗にする（#6293）
#   ISSUE_DECK_SHARED_CONTEXT_DIR       共有知識リポジトリ（既定は ~/apps/_docs）
#   ISSUE_DECK_LAUNCHER_REEXEC          1なら同期コピーからの再実行を行わない（内部用・#1583）

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SCRIPT_DIR="$ROOT/scripts"

# 同期コピーから自分自身を実行し直すとき（#1583）にそのまま渡す。
ORIGINAL_ARGS=(${@+"$@"})

# 対応表の解決・検証は受け口・pollerと共有する（判定を二重に持たない）。
# shellcheck source=scripts/lib/local-repo-resolve.sh
source "$SCRIPT_DIR/lib/local-repo-resolve.sh"
# 起動スクリプト自身が古いままの場合の警告と、同期コピーの解決（#1274・#1438・#1583）。
# shellcheck source=scripts/lib/launcher-scripts-sync.sh
source "$SCRIPT_DIR/lib/launcher-scripts-sync.sh"
# 参照先を`origin/develop`のスナップショットにする（#1583）。仕組みは横断質問と共有するが、
# **置き場は分ける**（下の`ISSUE_DECK_QUESTION_BASE`の上書き）。
# shellcheck source=scripts/lib/question-refs.sh
source "$SCRIPT_DIR/lib/question-refs.sh"
# プロンプトの組み立て。**人の入口（start-reviewer.sh --plan）と共有する。**
# shellcheck source=scripts/lib/plan-review-prompt.sh
source "$SCRIPT_DIR/lib/plan-review-prompt.sh"
# フォルダの信頼確認（#1838）。未信頼のまま起こすとセッションが確認待ちで止まる。
# shellcheck source=scripts/lib/claude-trust.sh
source "$SCRIPT_DIR/lib/claude-trust.sh"
# APIの一時的な過負荷（529）で打ち切られにくくする（#1971）。実装セッションと同じ値を使う。
# shellcheck source=scripts/lib/claude-retries.sh
source "$SCRIPT_DIR/lib/claude-retries.sh"
# レビューに使うCLIの解決。実装セッションと同じ語（claude / codex）だけを受け取る。
# shellcheck source=scripts/lib/agent-cli.sh
source "$SCRIPT_DIR/lib/agent-cli.sh"

usage() {
  echo "Usage: scripts/start-plan-review.sh [--prepare-only] [--agent claude|codex] <owner> <repo> <issue番号>" >&2
}

# 走っている計画レビューのセッション名（`<リポジトリ名>-plan-review-<番号>`）。
# **`report_sessions`も`count_issue_sessions`もこの名前を拾わない**ので、本数を知る手掛かりは
# ここしか無い。pollerの同名の判定（`count_plan_review_sessions`）と規約を揃える。
plan_review_session_names() {
  tmux list-sessions -F '#{session_name}' 2>/dev/null |
    grep -E '^.+-plan-review-[1-9][0-9]*$' || true
}

# 同じリポジトリの計画レビューが（このIssue以外も含めて）走っているか。
plan_review_sessions_alive_for() {
  local safe_repo="$1"
  plan_review_session_names | grep -qE "^${safe_repo}-plan-review-[1-9][0-9]*$"
}

PREPARE_ONLY=0
REVIEW_AGENT="claude"
POSITIONAL=()
while [[ $# -gt 0 ]]; do
  arg="$1"
  case "$arg" in
    --prepare-only) PREPARE_ONLY=1 ;;
    --agent)
      shift
      if [[ $# -eq 0 ]]; then
        usage
        exit 1
      fi
      REVIEW_AGENT="$1"
      ;;
    --agent=*) REVIEW_AGENT="${arg#--agent=}" ;;
    -h | --help)
      usage
      exit 0
      ;;
    *) POSITIONAL+=("$arg") ;;
  esac
  shift
done
set -- ${POSITIONAL[@]+"${POSITIONAL[@]}"}

if [[ $# -ne 3 ]]; then
  usage
  exit 1
fi

OWNER="$1"
REPO="$2"
ISSUE_NUMBER="$3"
FULL_NAME="$OWNER/$REPO"

agent_cli_resolve_kind "$REVIEW_AGENT" || exit 1

# 置き場と名前。**参照スナップショット・プロンプト・ログをこの1か所へまとめる**（#1855）。
PLAN_REVIEW_BASE="${ISSUE_DECK_PLAN_REVIEW_BASE:-$HOME/apps/issue-deck-worktrees/.plan-reviews}"
SAFE_REPO="${REPO//[^A-Za-z0-9_-]/-}"
SESSION_NAME="$SAFE_REPO-plan-review-$ISSUE_NUMBER"
PROMPT_DIR="$PLAN_REVIEW_BASE/.prompts"
PROMPT_FILE="$PROMPT_DIR/$SAFE_REPO-$ISSUE_NUMBER.md"
LOG_FILE="$PLAN_REVIEW_BASE/$SAFE_REPO-$ISSUE_NUMBER.log"

# 引数はジョブキューのレスポンス経由で渡るため、呼び出し元で検証済みでも改めて検証する
# （多層防御。ここが最後にパス・シェル引数として使う場所）。
local_session_validate_target "$OWNER" "$REPO" "$ISSUE_NUMBER" || exit 1

for required_command in git gh python3; do
  if ! command -v "$required_command" >/dev/null 2>&1; then
    echo "Error: $required_command コマンドが見つかりません。" >&2
    exit 1
  fi
done
if [[ "$PREPARE_ONLY" -eq 0 ]] && ! command -v "$(agent_cli_command_name "$AGENT_CLI_KIND")" >/dev/null 2>&1; then
  echo "Error: $(agent_cli_command_name "$AGENT_CLI_KIND") コマンドが見つかりません。" >&2
  exit 1
fi

resolve_launcher_scripts_dir "$ROOT"
warn_launcher_scripts_stale "$ROOT"

# **ランチャー自身も同期コピーから走らせる**（#1583）。pollerは本体の作業ツリーの`scripts/`を
# 直接起動するため、ここを通さないとランチャーの修正は誰かが本体を`git pull`するまで効かない。
if [[ -n "$LAUNCHER_SCRIPTS_SHA" && "${ISSUE_DECK_LAUNCHER_REEXEC:-0}" != "1" &&
  -f "$LAUNCHER_SCRIPTS_DIR/start-plan-review.sh" ]]; then
  echo "情報: ランチャー自身も $LAUNCHER_SYNC_REF の同期コピー（${LAUNCHER_SCRIPTS_SHA:0:7}）から実行し直します（#1583）。"
  export ISSUE_DECK_LAUNCHER_REEXEC=1
  export ISSUE_DECK_LAUNCHER_SCRIPTS_SHA="$LAUNCHER_SCRIPTS_SHA"
  export ISSUE_DECK_LAUNCHER_ROOT="$ROOT"
  exec bash "$LAUNCHER_SCRIPTS_DIR/start-plan-review.sh" ${ORIGINAL_ARGS[@]+"${ORIGINAL_ARGS[@]}"}
fi

# 同期コピーから再実行された側では`LAUNCHER_SCRIPTS_SHA`が空になるため、引き継いだ値を見る。
LAUNCHER_SCRIPTS_SHA="${LAUNCHER_SCRIPTS_SHA:-${ISSUE_DECK_LAUNCHER_SCRIPTS_SHA:-}}"

# --- 対象リポジトリ -----------------------------------------------------------
# **計画レビューは対象リポジトリのコードを読む。** 横断質問（記録先のcloneが要らない）とは違い、
# cloneされていなければ何も突き合わせられないので、ここで理由を出して止める
# （issue-deck側も`repository_not_runnable`で断っている）。
if ! REPO_PATH="$(local_repo_resolve_path "$FULL_NAME")" || [[ ! -d "$REPO_PATH" ]]; then
  echo "Error: $FULL_NAME のチェックアウトが見つかりません（$(local_repos_config_file)）。" >&2
  exit 1
fi

# 未信頼のまま起こすと、tmuxの中でフォルダの信頼確認を出したまま止まる（#1465・#1838）。
# **信頼は本体チェックアウトのパスに記録される**ため、スナップショットのworktreeでも
# ここの判定がそのまま効く。
claude_trust_require "$REPO_PATH" "$FULL_NAME" || exit 1

# --- 参照するコード（origin/develop のスナップショット）------------------------
#
# **置き場は横断質問（`.questions/_refs`）と分ける**（#1855）。あちらのスナップショットは
# リポジトリごとに固定で、質問セッションが起動するたびに`checkout --force --detach`で別の
# コミットへ貼り替えられる。読んでいる最中に足元のコードが変わると、`plan-base`のSHAとの
# 突き合わせ（G1の中心的な作業）の根拠が壊れる。置き場を分ければ、貼り替える可能性がある
# のは同じリポジトリの別の計画レビューだけになり、その1点は下のガードで塞げる。
#
# **cwdはスナップショットそのものにする**（横断質問が`_session-<repo>`という空のディレクトリを
# cwdにしているのとは違う）。あちらは「どのリポジトリでもない視点」が要る横断の質問で、cwdを
# どれかのリポジトリにすると視点が偏るのを避けている。G1は逆で、**対象リポジトリそのものが
# 主題**であり、そのリポジトリの`CLAUDE.md`・`docs/`のルールと計画が矛盾しないかを見るのが
# 仕事なので、cwdに置いて自動で読ませる方が正しい。
export ISSUE_DECK_QUESTION_BASE="$PLAN_REVIEW_BASE"

echo "#$ISSUE_NUMBER: $FULL_NAME を最新化しています..."
question_refs_fetch_all "$REPO_PATH"

# **他の計画レビューが同じリポジトリを読んでいる間は貼り替えない。** そのセッションの足元が
# 変わる方が、こちらが数コミット古いものを読むより害が大きい（指摘の根拠が壊れる）。
# 鮮度はプロンプトに載るので、読む側は割り引いて読める。
SNAPSHOT_DIR="$(question_refs_base_dir)/$(question_refs_safe_name "$FULL_NAME")"
SNAPSHOT_READY=0 # DeepSeekはスナップショットを読むときだけ使う（本体チェックアウトには.env等がある）
if [[ -d "$SNAPSHOT_DIR" ]] && plan_review_sessions_alive_for "$SAFE_REPO"; then
  [[ ! -e "$SNAPSHOT_DIR/.git" ]] || SNAPSHOT_READY=1
  WORKDIR="$SNAPSHOT_DIR"
  CHECKOUT_LABEL="$(git -C "$SNAPSHOT_DIR" log -1 --format='%h・%cs' 2>/dev/null || printf '不明')（別の計画レビューが読んでいるため貼り替えていません）"
else
  question_ref_prepare "$FULL_NAME" "$REPO_PATH"
  WORKDIR="$QUESTION_REF_DIR"
  CHECKOUT_LABEL="$QUESTION_REF_LABEL"
  [[ "$QUESTION_REF_SNAPSHOT" -ne 1 ]] || SNAPSHOT_READY=1
  if [[ "$QUESTION_REF_SNAPSHOT" -ne 1 ]]; then
    # スナップショットを用意できなかった場合は本体チェックアウトを読む（`question_ref_prepare`の
    # フォールバック）。**それでもレビューは行う** — 参照先が1つ古いことより、計画が誰にも
    # 検算されないことのほうが困る。どれくらい古いのかはプロンプトに載るので、指摘を読む側が
    # 割り引いて読める。
    echo "警告: スナップショットを用意できませんでした。本体チェックアウトを読みます（$CHECKOUT_LABEL）。" >&2
  fi
fi
echo "#$ISSUE_NUMBER: 読むコード: $WORKDIR（$CHECKOUT_LABEL）"

# --- プロンプト ---------------------------------------------------------------
# 対象リポジトリが自分のプロンプトを持っていればそれを使い、無ければissue-deckの汎用
# テンプレートを使う（実装セッションの`generic-start-issue.sh`と同じ解決順）。
PROMPT_TEMPLATE="$WORKDIR/scripts/prompts/plan-review-agent.md"
PROMPT_TEMPLATE_SOURCE="対象リポジトリ"
if [[ ! -f "$PROMPT_TEMPLATE" ]]; then
  PROMPT_TEMPLATE="$LAUNCHER_SCRIPTS_DIR/prompts/generic-plan-review-agent.md"
  PROMPT_TEMPLATE_SOURCE="issue-deckの汎用テンプレート"
fi
if [[ ! -f "$PROMPT_TEMPLATE" ]]; then
  echo "Error: プロンプトのテンプレートがありません（$PROMPT_TEMPLATE）。" >&2
  exit 1
fi

mkdir -p "$PROMPT_DIR"

# 並行状況スナップショット（#1215）。**突き合わせるのは本体チェックアウト**（スナップショットは
# detachedで、未マージPRやブランチの分岐を見るための情報を持たない）。
FLEET_STATUS_FILE="$(mktemp)"
trap 'rm -f "${FLEET_STATUS_FILE:-}"' EXIT

# --- DeepSeekでの実行（#6290。docs/deepseek.md）--------------------------------
# 公開リポジトリのレビューをDeepSeekで実行する設定のとき、pollerが`ISSUE_DECK_DEEPSEEK_MODEL`を渡す
# （`ISSUE_DECK_CLAUDE_MODEL`は戻し先として残っている）。公開を確かめ直して鍵を受け取れたときだけ
# DeepSeekで動かし、確かめられなければClaudeの従来モデルで実行する。鍵の取得の失敗はエラーにする。
# **プロンプトを組み立てる前に決める**（DeepSeekへ送るプロンプトには他リポジトリの情報を入れないため）。
DEEPSEEK_MODEL=""
DEEPSEEK_KEY_DIR=""
# 鍵はセッションのランナーが使い終わったら消す。セッションを立てずに終わったときはここで消す
DEEPSEEK_SESSION_STARTED=0
trap 'rm -f "${FLEET_STATUS_FILE:-}"; [[ "$DEEPSEEK_SESSION_STARTED" -eq 1 || -z "$DEEPSEEK_KEY_DIR" ]] || rm -rf "$DEEPSEEK_KEY_DIR"' EXIT
if [[ "$PREPARE_ONLY" -eq 0 && "$AGENT_CLI_KIND" == "claude" && -n "${ISSUE_DECK_DEEPSEEK_MODEL:-}" ]]; then
  if [[ "$SNAPSHOT_READY" -ne 1 ]]; then
    echo "情報: DeepSeekでは実行せず、Claudeの従来モデルで実行します（スナップショットを用意できませんでした）。"
  else
    # shellcheck source=scripts/lib/deepseek-review.sh
    source "$SCRIPT_DIR/lib/deepseek-review.sh"
    deepseek_rc=0
    deepseek_review_prepare "$ISSUE_DECK_DEEPSEEK_MODEL" "$FULL_NAME" || deepseek_rc=$?
    case "$deepseek_rc" in
      0)
        DEEPSEEK_MODEL="$ISSUE_DECK_DEEPSEEK_MODEL"
        DEEPSEEK_KEY_DIR="$DEEPSEEK_REVIEW_KEY_DIR"
        ;;
      2) echo "情報: DeepSeekでは実行せず、Claudeの従来モデルで実行します（$DEEPSEEK_REVIEW_REASON）。" ;;
      *)
        echo "Error: DeepSeekで実行できませんでした: $DEEPSEEK_REVIEW_REASON" >&2
        exit 1
        ;;
    esac
  fi
fi

if [[ -n "$DEEPSEEK_MODEL" ]]; then
  # 一覧には他リポジトリ（非公開を含みうる）のセッション名が載るので、まるごと省く
  printf '%s' "（DeepSeekで実行するため、並行状況の一覧は載せていません）" >"$FLEET_STATUS_FILE"
else
  plan_review_fleet_status "$LAUNCHER_SCRIPTS_DIR/fleet-status.sh" "$REPO_PATH" "$FULL_NAME" \
    >"$FLEET_STATUS_FILE"
fi

echo "#$ISSUE_NUMBER: 起動用プロンプトを生成しています（$PROMPT_TEMPLATE_SOURCE）..."
plan_review_render_prompt "$PROMPT_TEMPLATE" "$ISSUE_NUMBER" "$FULL_NAME" "$WORKDIR" \
  "$CHECKOUT_LABEL" "$FLEET_STATUS_FILE" "$LAUNCHER_SCRIPTS_DIR" >"$PROMPT_FILE"

if [[ "$AGENT_CLI_KIND" == "codex" ]]; then
  CODEX_SUPPLEMENT="$LAUNCHER_SCRIPTS_DIR/prompts/codex-plan-review-supplement.md"
  if [[ ! -f "$CODEX_SUPPLEMENT" ]]; then
    echo "Error: Codex用の計画レビュープロンプトがありません（$CODEX_SUPPLEMENT）。" >&2
    exit 1
  fi
  cat "$CODEX_SUPPLEMENT" >>"$PROMPT_FILE"
fi

if [[ "$PREPARE_ONLY" -eq 1 ]]; then
  echo "#$ISSUE_NUMBER: 準備が完了しました。"
  echo "  作業ディレクトリ: $WORKDIR（$CHECKOUT_LABEL）"
  echo "  プロンプト: $PROMPT_FILE"
  exit 0
fi

if [[ -n "$DEEPSEEK_MODEL" ]]; then
  # モデルに`gh`を持たせないので、Issueの本文とコメントはここで取得してプロンプトへ入れる
  DEEPSEEK_SUPPLEMENT="$LAUNCHER_SCRIPTS_DIR/prompts/deepseek-review-supplement.md"
  [[ -f "$DEEPSEEK_SUPPLEMENT" ]] || DEEPSEEK_SUPPLEMENT="$SCRIPT_DIR/prompts/deepseek-review-supplement.md"
  if ! ISSUE_TEXT="$(deepseek_review_issue_text "$FULL_NAME" "$ISSUE_NUMBER")" ||
    [[ ! -f "$DEEPSEEK_SUPPLEMENT" ]]; then
    rm -rf "$DEEPSEEK_KEY_DIR"
    echo "Error: DeepSeek用のプロンプト（補足・Issueの本文）を用意できませんでした。" >&2
    exit 1
  fi
  {
    cat "$DEEPSEEK_SUPPLEMENT"
    printf '\n## Issueの本文とコメント（%s#%s）\n\n```text\n%s\n```\n' "$FULL_NAME" "$ISSUE_NUMBER" "$ISSUE_TEXT"
  } >>"$PROMPT_FILE"
fi

# --- セッションの起動 ---------------------------------------------------------
# Claude Codeでは、許可するツールをActionsの計画レビュー（reusable-issue-dispatch.ymlの
# 「Claude Code（計画レビュー）」）と揃える。`gh pr merge`・`gh pr edit`（G2との兼務＝自己承認）と
# `gh issue edit`（承認まで倒す）は入れない。Codex CLIには同じ許可リストが無いため、下で
# ネットワークを明示的に開いたworkspace-writeサンドボックスを使い、レビュー用プロンプトの
# 禁止事項と合わせて変更を防ぐ。Codexでは許可リストを機械的に適用できないため、承認・PR操作を
# 行わない制約はプロンプトで明示する。
PLAN_REVIEW_ALLOWED_TOOLS='Bash(gh issue view:*),Bash(gh issue comment:*),Bash(gh pr list:*),Bash(gh pr view:*),Bash(gh pr diff:*),Bash(gh api:*),Bash(git log:*),Bash(git show:*),Bash(git diff:*),Bash(git ls-remote:*),Bash(grep:*),Bash(find:*),Bash(ls:*),Bash(cat:*),Bash(head:*),Bash(tail:*),Bash(wc:*),Read,Grep,Glob'
# 添付画像の取得（#3456）。`-p`にはクラシファイアが無く、規則に無いBashは黙って拒否されるため、
# 取得スクリプトだけを足す（相対パスは作業ディレクトリ＝対象リポジトリのもの、絶対パスは汎用テンプレート用）。
PLAN_REVIEW_ALLOWED_TOOLS+=",Bash(scripts/fetch-issue-images.sh:*),Bash($LAUNCHER_SCRIPTS_DIR/fetch-issue-images.sh:*)"
# サブエージェントは使わせない（Actions側と同じ）。指摘の根拠は自分で確かめたものに限る。
PLAN_REVIEW_DISALLOWED_TOOLS='Task,Agent'

CLAUDE_ARGS=(-p --allowedTools "$PLAN_REVIEW_ALLOWED_TOOLS" --disallowedTools "$PLAN_REVIEW_DISALLOWED_TOOLS")

# 自動計画レビューのジョブで指定されたモデルだけをCLIへ渡す。手動起動など、環境変数が無い
# 従来の入口はCLIの既定のままにする。
if [[ "$AGENT_CLI_KIND" == "claude" && -n "${ISSUE_DECK_CLAUDE_MODEL:-}" ]]; then
  case "$ISSUE_DECK_CLAUDE_MODEL" in
    fable | opus | sonnet) CLAUDE_ARGS+=(--model "$ISSUE_DECK_CLAUDE_MODEL") ;;
    *)
      echo "Error: 計画レビュー用のClaudeモデルが不正です: $ISSUE_DECK_CLAUDE_MODEL" >&2
      exit 1
      ;;
  esac
fi

# 共有知識リポジトリ（guchi-apps/docs）をcloneしてある場合だけ参照させる。
SHARED_CONTEXT_DIR="${ISSUE_DECK_SHARED_CONTEXT_DIR:-$HOME/apps/_docs}"
if [[ -d "$SHARED_CONTEXT_DIR" ]]; then
  CLAUDE_ARGS+=(--add-dir "$SHARED_CONTEXT_DIR")
fi

# tmuxのセッションはtmuxサーバー側の環境を引き継ぐため、値は%qでクォートして埋める。
#
# **プロンプトは引数ではなく標準入力から渡す。** `--add-dir`は複数のディレクトリを取れる
# 可変長の引数で、後ろに置いた位置引数（プロンプト）まで飲み込む。実際にそれで
# `Input must be provided either through stdin or as a prompt argument when using --print`
# で落ちた。標準入力なら、フラグの並びが変わっても影響を受けない。
#
# **出力はログへも落とす。** `claude -p`は終わるとペインごと消えるので、残しておかないと
# 「指摘が投稿されなかったのはなぜか」を後から辿れない。
# `set -o pipefail` を先に置く。**`| tee` を挟むと終了コードが`tee`のものになり**、
# `remain-on-exit failed`（失敗したときだけペインを残す）が永久に効かなくなる。
#
# **実行時間の上限を必ず被せる**（#1855）。このセッションはフックを付けず、名前も`-issue-`の
# 規約から外れているため、**固まっても誰も気づけない**（`session-notify.sh`の通知も、
# pollerのセッション報告も、`reap-sessions.sh`の回収も届かない）。上限で必ず終わる形にして、
# 「畳むのはセッション自身」という前提を成立させる。`timeout`が無い環境では被せずに進む。
PLAN_REVIEW_TIMEOUT="${ISSUE_DECK_PLAN_REVIEW_TIMEOUT_SECONDS:-1800}"
RUNNER=""
if [[ "$PLAN_REVIEW_TIMEOUT" =~ ^[0-9]+$ && "$PLAN_REVIEW_TIMEOUT" -gt 0 ]] &&
  command -v timeout >/dev/null 2>&1; then
  RUNNER="timeout $PLAN_REVIEW_TIMEOUT "
fi

# リトライ上限（#1971）はClaude Codeのコマンドへ埋め込む。tmuxのセッションはtmuxサーバー側の
# 環境を引き継ぐため、このスクリプトでexportしても向こうへは届かない。
case "$AGENT_CLI_KIND" in
claude)
  claude_export_max_retries
  if [[ -n "$DEEPSEEK_MODEL" ]]; then
    # DeepSeekは`claude-credit-run.sh`を通さない（クレジット用キーをDeepSeekへ渡さないため）。
    # 投稿・鍵の後始末はランナーが行う（`timeout`もランナーが被せる）
    SESSION_CMD="$(printf 'set -o pipefail; cd %q && CLAUDE_CODE_MAX_RETRIES=%q bash %q --repo %q --issue %q --prompt %q --timeout %q --model %q --key-dir %q' \
      "$WORKDIR" "$CLAUDE_CODE_MAX_RETRIES" "$SCRIPT_DIR/run-deepseek-plan-review.sh" "$FULL_NAME" "$ISSUE_NUMBER" \
      "$PROMPT_FILE" "$PLAN_REVIEW_TIMEOUT" "$DEEPSEEK_MODEL" "$DEEPSEEK_KEY_DIR")"
  else
    # 月次APIクレジットを先に使う（#5932）。途中で残高が尽きても、指摘が投稿済みなら再実行・再開しない（#6277）
    CREDIT_JQ="$(printf '.[] | select((.body | contains("<!-- supervisor:plan-review -->")) and .created_at >= "%s") | .id' \
      "$(date -u +%Y-%m-%dT%H:%M:%SZ)")"
    CREDIT_RETRY_CHECK="$(printf 'found="$(gh api --paginate %q --jq %q)" && [ -z "$found" ]' \
      "repos/$OWNER/$REPO/issues/$ISSUE_NUMBER/comments?per_page=100" "$CREDIT_JQ")"
    SESSION_CMD="$(printf 'set -o pipefail; cd %q && cat %q | CLAUDE_CODE_MAX_RETRIES=%q CLAUDE_CREDIT_BEFORE_RETRY=%q CLAUDE_CREDIT_BEFORE_RESUME=%q %s%q' \
      "$WORKDIR" "$PROMPT_FILE" "$CLAUDE_CODE_MAX_RETRIES" "$CREDIT_RETRY_CHECK" "$CREDIT_RETRY_CHECK" "$RUNNER" "$SCRIPT_DIR/claude-credit-run.sh")"
    for arg in "${CLAUDE_ARGS[@]}"; do
      SESSION_CMD+=" $(printf '%q' "$arg")"
    done
  fi
  ;;
codex)
  # `codex exec`は標準入力の`-`でプロンプトを受け取る。G1の成果物である`gh issue comment`には
  # ネットワークが必要なので、agent-cliと同じworkspace-writeのネットワーク許可を明示する。
  CODEX_MODEL_ARG=""
  if [[ -n "${ISSUE_DECK_CODEX_MODEL:-}" ]]; then
    case "$ISSUE_DECK_CODEX_MODEL" in
      gpt-6.2-astra | gpt-6.2-sol | gpt-6.1-terra | gpt-6-luna | gpt-6-astra | gpt-6-sol | gpt-5.6-terra) CODEX_MODEL_ARG=" -m $(printf '%q' "$ISSUE_DECK_CODEX_MODEL")" ;;
      *)
        echo "Error: 計画レビュー用のCodexモデルが不正です: $ISSUE_DECK_CODEX_MODEL" >&2
        exit 1
        ;;
    esac
  fi
  # `codex exec`は対話コマンドの`--ask-for-approval`を受け付けない。
  # 同じ承認方針を設定値で渡す（#3928）。
  SESSION_CMD="$(printf 'set -o pipefail; cd %q && cat %q | %scodex exec --sandbox workspace-write -c approval_policy=never -c sandbox_workspace_write.network_access=true%s -' \
    "$WORKDIR" "$PROMPT_FILE" "$RUNNER" "$CODEX_MODEL_ARG")"
  ;;
*)
  agent_cli_unknown_kind "$AGENT_CLI_KIND"
  exit 1
  ;;
esac
SESSION_CMD+=" 2>&1 | tee $(printf '%q' "$LOG_FILE")"

# **ジョブはセッションが立った時点で成功になる**ので、直後に落ちても画面は「作成中」のままになる。
# 異常終了はセッション自身が失敗として報告する（#6293）。終了コードは変えない（ペインを残すため）。
PLAN_REVIEW_JOB_ID="${ISSUE_DECK_PLAN_REVIEW_JOB_ID:-}"
if [[ "$PLAN_REVIEW_JOB_ID" =~ ^[A-Za-z0-9_-]{1,64}$ ]]; then
  SESSION_CMD+="$(printf '; rc=$?; [ "$rc" -eq 0 ] || bash %q %q %q %q %q "$rc" %q; exit "$rc"' \
    "$SCRIPT_DIR/report-plan-review-failure.sh" "$PLAN_REVIEW_JOB_ID" "$FULL_NAME" "$ISSUE_NUMBER" \
    "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$LOG_FILE")"
fi

if ! command -v tmux >/dev/null 2>&1; then
  echo "警告: tmux が見つからないため、このターミナルで実行します。" >&2
  exec bash -lc "$SESSION_CMD"
fi

# 同名のセッションが動いていれば作らない（実装セッションと同じ扱い）。`remain-on-exit`で
# 残った「死んだペインだけのセッション」は前回の失敗の痕跡なので、最後の出力を見せてから畳む。
if tmux has-session -t "=$SESSION_NAME" 2>/dev/null; then
  ALIVE_PANES="$(tmux list-panes -s -t "=$SESSION_NAME" -F '#{pane_dead}' 2>/dev/null | grep -cv '^1$' || true)"
  if [[ "${ALIVE_PANES:-0}" -eq 0 ]]; then
    echo "#$ISSUE_NUMBER: 前回のtmuxセッション「$SESSION_NAME」は終了したまま残っていました。最後の出力:"
    tmux capture-pane -p -t "$SESSION_NAME:" 2>/dev/null | grep -v '^$' | tail -n 15 | sed 's/^/    /' || true
    tmux kill-session -t "=$SESSION_NAME" >/dev/null 2>&1 || true
  else
    echo "#$ISSUE_NUMBER: tmuxセッション「$SESSION_NAME」は既に動いています。新しくは起動しません。"
    exit 0
  fi
fi

echo "#$ISSUE_NUMBER: tmuxセッション「$SESSION_NAME」で計画レビュー（G1）を起動します..."
if ! tmux new-session -d -s "$SESSION_NAME" -c "$WORKDIR" "bash -lc $(printf '%q' "$SESSION_CMD")"; then
  echo "Error: tmuxセッション「$SESSION_NAME」の起動に失敗しました。" >&2
  exit 1
fi
DEEPSEEK_SESSION_STARTED=1

# 異常終了時だけペインを残す。**正常に終わったらセッションごと消える**のが期待する動きで、
# 残るのは失敗したときの手掛かりとして読むため。
tmux set-option -t "$SESSION_NAME:" -w remain-on-exit failed >/dev/null 2>&1 ||
  tmux set-option -t "$SESSION_NAME:" -w remain-on-exit on >/dev/null 2>&1 || true

echo
echo "  様子を見る: tmux attach -t $SESSION_NAME"
echo "  ログ: $LOG_FILE"
