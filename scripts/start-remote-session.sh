#!/usr/bin/env bash
# リモートセッションのランチャー（#4743）。Issueに紐づかず、リポジトリだけを指定して
# Claude Codeのセッション（`--remote-control`付き）を立てる。会話はClaude Codeアプリ側で行う。
#
# 使い方:
#   scripts/start-remote-session.sh <owner> <repo> <セッション名>          起動する
#   scripts/start-remote-session.sh --kill <owner> <repo> <セッション名>   畳んでworktreeを片付ける
#   scripts/start-remote-session.sh --sweep                                 tmuxの無いworktreeを片付ける
#   scripts/start-remote-session.sh --kill-name <セッション名>              名前だけで畳む（無操作の自動終了。#4871）
#
# 呼び出し経路:
#   issue-deckの画面「リモートセッション」→ ジョブキュー（kind=REMOTE_SESSION / REMOTE_SESSION_KILL）
#     → scripts/subpc-dispatch-poller.sh → このスクリプト
#
# ## 実装セッション（run-issue-session.sh）との違い
#
#   セッション名    `<リポジトリ名>-remote-<8文字>`（issue-deckが決めてジョブに載せる）。
#                   `-issue-<番号>`の規約から外すので、引き上げ・停滞検知・自動再開・回収の
#                   対象に混ざらない
#   作業場所        既定ブランチ（`origin/HEAD`）の最新からdetachedで作るworktree
#                   （`~/apps/<repo>-worktrees/remote-<8文字>`）。本体チェックアウトは使わない
#                   （pollerの自己更新・他セッションと作業ツリーを取り合うため）。フォルダの信頼確認は
#                   本体チェックアウトで判定され、worktreeでは出ない（scripts/lib/claude-trust.sh）
#   フック          実装セッション向けの報告は渡さない。飛ぶと、Issueに紐づかないセッションが
#                   `DispatchSession`へ混ざるため。渡すのは起票前の点検（#6225）の`PreToolUse`だけ
#   権限モード      `ISSUE_DECK_CLAUDE_PERMISSION_MODE`（既定auto。実装セッションと同じ）
#   開発サーバー    起動しない（要ればセッションの中で起こす）
#
# ## 再開（#4874）
#
# 同じセッション名で起動し直すと、同じworktreeパス（`remote-<8文字>`）を使う。そのパスの転記
# （`~/.claude/projects/<パスの英数字以外を-にした名前>/*.jsonl`）が残っていれば
# `claude --continue`で起こし、**会話の続きとして再開する**。転記はworktreeを消しても残るので、
# 片付けたあとでも同じパスへworktreeを作り直せば戻れる（作業が残っていたworktreeはそのまま使う）。
# パスはセッションごとにランダムな8文字で分かれるため、`--continue`が別のセッションの会話を
# 拾うことはない（同じセッションを何度再開しても、そのパスの最新の会話＝前回の続きになる）。
#
# ## 片付け
#
# worktreeは**作業が残っていないときだけ**消す（未コミットの変更が無く、HEADがどのリモート
# ブランチからも辿れる）。残っていれば消さずにパスを出す。会話はClaude Codeアプリ側にあるが、
# 作業ツリーはサブPCにしか無いため、勝手に消すと取り返せない。
#
# 環境変数:
#   CLAUDE_PROJECTS_DIR                 転記の置き場（既定は ~/.claude/projects）
#   ISSUE_DECK_CLAUDE_PERMISSION_MODE   claude の権限モード（既定は auto）
#   ISSUE_DECK_CLAUDE_MODEL             claude の --model（未設定ならCLIの既定）
#   ISSUE_DECK_REMOTE_INITIAL_PROMPT    起動直後にClaude Codeへ渡す最初の指示（#5405）。非空なら常に新しい会話
#   ISSUE_DECK_REMOTE_SWEEP_MIN_AGE     --sweep で片付けるまでの猶予秒（既定600。起動直後を消さない）

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SCRIPT_DIR="$ROOT/scripts"

# shellcheck source=scripts/lib/local-repo-resolve.sh
source "$SCRIPT_DIR/lib/local-repo-resolve.sh"
# shellcheck source=scripts/lib/claude-trust.sh
source "$SCRIPT_DIR/lib/claude-trust.sh"

# issue-deckの`REMOTE_SESSION_NAME_PATTERN`と同じ形
NAME_PATTERN='^[A-Za-z0-9_-]+-remote-[a-z0-9]{8}$'

usage() {
  echo "Usage: scripts/start-remote-session.sh [--kill] <owner> <repo> <セッション名>" >&2
  echo "       scripts/start-remote-session.sh --sweep" >&2
  echo "       scripts/start-remote-session.sh --kill-name <セッション名>" >&2
}

worktree_base_for() {
  printf '%s/apps/%s-worktrees' "$HOME" "$1"
}

# セッション名の末尾8文字（`remote-<8文字>`のディレクトリ名に使う）
session_suffix() {
  printf '%s' "${1##*-remote-}"
}

# worktreeに作業が残っていないか。残っていなければ0
worktree_is_disposable() {
  local dir="$1"
  [[ -z "$(git -C "$dir" status --porcelain 2>/dev/null)" ]] || return 1
  # HEADがどのリモートブランチからも辿れない＝pushしていないコミットがある
  [[ -z "$(git -C "$dir" rev-list -n 1 HEAD --not --remotes 2>/dev/null)" ]] || return 1
  # ブランチを切ってコミットした場合も、pushしていなければ上で拾える。ブランチだけ作って
  # 切り替えたままのworktreeは、ブランチが残るので作業ツリーは消してよい
  return 0
}

# そのworktreeパスに続けられる会話（転記）が残っているか。残っていれば0
#
# **転記があるだけでは会話とみなさない**（#5318）。Claude Codeは話しかけられないまま終了しても
# タイトル・権限モードなどだけの転記を書く。URLが取れずに起こし直したセッションや、使われずに
# 無操作で畳まれたセッションがそれに当たり、`--continue`で続ける会話が無い。ユーザーの発話
# （`"type":"user"`の行）を持つ転記があるときだけ続ける
has_conversation_for() {
  local projects_dir="${CLAUDE_PROJECTS_DIR:-$HOME/.claude/projects}"
  # Claude Codeは作業ディレクトリの英数字以外を`-`に置き換えた名前で転記を置く
  local slug="${1//[^A-Za-z0-9]/-}"
  local file
  for file in "$projects_dir/$slug"/*.jsonl; do
    [[ -f "$file" ]] || continue
    grep -q '"type":"user"' "$file" 2>/dev/null && return 0
  done
  return 1
}

remove_worktree() {
  local dir="$1"
  [[ -d "$dir" ]] || return 0
  if ! worktree_is_disposable "$dir"; then
    echo "作業内容が残っているため、worktreeは残しました: $dir"
    return 0
  fi
  local common_dir
  common_dir="$(git -C "$dir" rev-parse --path-format=absolute --git-common-dir 2>/dev/null || true)"
  if [[ -n "$common_dir" ]]; then
    git -C "$(dirname "$common_dir")" worktree remove --force "$dir" >/dev/null 2>&1 || true
    git -C "$(dirname "$common_dir")" worktree prune >/dev/null 2>&1 || true
  fi
  [[ -d "$dir" ]] && echo "worktreeを削除できませんでした: $dir" >&2
  [[ ! -d "$dir" ]] && echo "worktreeを削除しました: $dir"
  return 0
}

MODE=launch
POSITIONAL=()
for arg in "$@"; do
  case "$arg" in
    --kill) MODE=kill ;;
    --sweep) MODE=sweep ;;
    --kill-name) MODE=kill_name ;;
    -h | --help)
      usage
      exit 0
      ;;
    *) POSITIONAL+=("$arg") ;;
  esac
done
set -- ${POSITIONAL[@]+"${POSITIONAL[@]}"}

# --- 掃除: tmuxセッションが無くなったworktreeを片付ける -------------------------
if [[ "$MODE" == "sweep" ]]; then
  min_age="${ISSUE_DECK_REMOTE_SWEEP_MIN_AGE:-600}"
  now="$(date +%s)"
  live="$(tmux list-sessions -F '#{session_name}' 2>/dev/null || true)"
  shopt -s nullglob
  for dir in "$HOME"/apps/*-worktrees/remote-*; do
    [[ -d "$dir" ]] || continue
    base="$(basename "$(dirname "$dir")")"
    repo="${base%-worktrees}"
    safe_repo="${repo//[^A-Za-z0-9_-]/-}"
    name="$safe_repo-remote-${dir##*/remote-}"
    printf '%s\n' "$live" | grep -qxF "$name" && continue
    mtime="$(stat -c %Y "$dir" 2>/dev/null || stat -f %m "$dir" 2>/dev/null || echo "$now")"
    ((now - mtime >= min_age)) || continue
    remove_worktree "$dir"
  done
  exit 0
fi

# --- 名前だけで畳む: pollerの無操作の自動終了（#4871）から呼ぶ -------------------------
# セッション名にはリポジトリ名を`-`へ置き換えた形しか残らないため、worktreeは末尾8文字
# （起動ごとにランダム）で`~/apps/*-worktrees/remote-<8文字>`を引く
if [[ "$MODE" == "kill_name" ]]; then
  if [[ $# -ne 1 || ! "$1" =~ $NAME_PATTERN ]]; then
    usage
    exit 2
  fi
  SESSION_NAME="$1"
  if tmux has-session -t "=$SESSION_NAME" 2>/dev/null; then
    tmux kill-session -t "=$SESSION_NAME"
    echo "tmuxセッション「$SESSION_NAME」を終了しました。"
  fi
  shopt -s nullglob
  for dir in "$HOME"/apps/*-worktrees/remote-"$(session_suffix "$SESSION_NAME")"; do
    remove_worktree "$dir"
  done
  exit 0
fi

if [[ $# -ne 3 ]]; then
  usage
  exit 2
fi

OWNER="$1"
REPO="$2"
SESSION_NAME="$3"
FULL_NAME="$OWNER/$REPO"

if [[ ! "$SESSION_NAME" =~ $NAME_PATTERN ]]; then
  echo "Error: セッション名の形が不正です: $SESSION_NAME" >&2
  exit 2
fi

WORKTREE_DIR="$(worktree_base_for "$REPO")/remote-$(session_suffix "$SESSION_NAME")"

# --- 終了 ---------------------------------------------------------------------
if [[ "$MODE" == "kill" ]]; then
  if tmux has-session -t "=$SESSION_NAME" 2>/dev/null; then
    tmux kill-session -t "=$SESSION_NAME"
    echo "tmuxセッション「$SESSION_NAME」を終了しました。"
  else
    echo "tmuxセッション「$SESSION_NAME」は既にありません。"
  fi
  remove_worktree "$WORKTREE_DIR"
  exit 0
fi

# --- 起動 ---------------------------------------------------------------------
if tmux has-session -t "=$SESSION_NAME" 2>/dev/null; then
  echo "tmuxセッション「$SESSION_NAME」は既に動いています。"
  exit 0
fi

if ! REPO_PATH="$(local_repo_resolve_path "$FULL_NAME")" || [[ ! -d "$REPO_PATH/.git" && ! -f "$REPO_PATH/.git" ]]; then
  echo "Error: $FULL_NAME のチェックアウトがこのホストにありません（~/.config/issue-deck/local-repos.conf）。" >&2
  exit 1
fi

# 未信頼のまま起こすと信頼確認で止まり、Remote Controlも繋がらない。起こす前に案内して止める
claude_trust_require "$REPO_PATH" "$FULL_NAME"

if ! command -v claude >/dev/null 2>&1; then
  echo "Error: claude コマンドが見つかりません。" >&2
  exit 1
fi
if ! claude --help 2>/dev/null | grep -q -- "--remote-control"; then
  echo "Error: このClaude Codeは --remote-control に対応していません（claude update を実行してください）。" >&2
  exit 1
fi

# 既定ブランチ（develop / main が混在するため origin/HEAD から引く）
git -C "$REPO_PATH" fetch --quiet origin
BASE_REF="$(git -C "$REPO_PATH" symbolic-ref --quiet --short refs/remotes/origin/HEAD 2>/dev/null || true)"
if [[ -z "$BASE_REF" ]]; then
  for candidate in origin/develop origin/main origin/master; do
    if git -C "$REPO_PATH" rev-parse --verify --quiet "$candidate" >/dev/null; then
      BASE_REF="$candidate"
      break
    fi
  done
fi
if [[ -z "$BASE_REF" ]]; then
  echo "Error: $FULL_NAME の既定ブランチを特定できませんでした。" >&2
  exit 1
fi

mkdir -p "$(dirname "$WORKTREE_DIR")"
if [[ ! -d "$WORKTREE_DIR" ]]; then
  # 再開（#4874）で片付け済みのパスへ作り直すとき、登録だけ残っていると`worktree add`が断るため先に掃除する
  git -C "$REPO_PATH" worktree prune >/dev/null 2>&1 || true
  git -C "$REPO_PATH" worktree add --quiet --detach "$WORKTREE_DIR" "$BASE_REF"
fi

# 最初の指示（#5405）。**非空なら転記を見ず、常に新しい会話（`--continue`なし）で起こす。**
# 指示を渡すと転記にユーザーの発話が入るため、URLが取れずに起こし直す（#5318）と2回目が
# `--continue`になり、指示が渡らなくなる。捨てるセッションの会話は利用者から見えないので、
# 起こし直しで同じ指示を渡し直しても二重にはならない。再開（`--continue`）のジョブは指示を持たない
INITIAL_PROMPT="${ISSUE_DECK_REMOTE_INITIAL_PROMPT:-}"
RESUME=0
if [[ -z "$INITIAL_PROMPT" ]] && has_conversation_for "$WORKTREE_DIR"; then
  RESUME=1
fi

PERMISSION_MODE="${ISSUE_DECK_CLAUDE_PERMISSION_MODE:-auto}"
CLAUDE_ARGS=(--remote-control "$SESSION_NAME" --name "$SESSION_NAME" --permission-mode "$PERMISSION_MODE")
if ((RESUME)); then
  CLAUDE_ARGS+=(--continue)
fi
if [[ -n "${ISSUE_DECK_CLAUDE_MODEL:-}" && "${ISSUE_DECK_CLAUDE_MODEL}" != "auto" ]]; then
  CLAUDE_ARGS+=(--model "$ISSUE_DECK_CLAUDE_MODEL")
fi

# 起票前の点検（#6225）。**このフックだけを`--settings`で渡す**（実装セッション向けの報告のフックは
# 渡さない。上の「フック」を参照）。`gh issue create`・`gh issue comment`などの本文に伏せたい情報が
# あれば、承認プロンプトで会話している本人に確認を求める。`--settings`はユーザー設定に加算される
if command -v jq >/dev/null 2>&1; then
  PRIVACY_HOOK_SETTINGS="$(jq -nc --arg command "$SCRIPT_DIR/privacy-gh-precheck-hook.sh" \
    '{hooks: {PreToolUse: [{matcher: "Bash", hooks: [{type: "command", command: $command, timeout: 30}]}]}}')"
  CLAUDE_ARGS+=(--settings "$PRIVACY_HOOK_SETTINGS")
fi

# 添付画像（#5637）。指示に`/api/issues/images/<UUID>`のURLがあれば、`fetch-issue-images.sh`（#2967）で
# セッション専用のディレクトリへ取得し、保存先のパスを指示の末尾へ足す（Claudeが`Read`で開く）。
# **そのディレクトリだけを`Read`許可に渡す。** 渡さないと起動直後の`Read`が承認待ちになり、スマホ・iPadから
# 起動した人は承認できない。実装セッションの`agent_allowed_tools`は`gh`・`git`の許可まで含み広すぎるので、
# `Read(//<dir>/**)`の1規則だけを自前で組む。取得できなくても起動は続け、その旨を指示へ足す。
# 追記後の長さは上限判定（20,000字）の外。指示は一時ファイル渡しなので長さは問題にならない
if [[ -n "$INITIAL_PROMPT" && "$INITIAL_PROMPT" == *"/api/issues/images/"* ]]; then
  IMAGE_DIR="$(mktemp -d "${TMPDIR:-/tmp}/issue-deck-remote-images.XXXXXX")"
  if IMAGE_PATHS="$(printf '%s' "$INITIAL_PROMPT" | "$SCRIPT_DIR/fetch-issue-images.sh" --out "$IMAGE_DIR" - 2>/dev/null)" && [[ -n "$IMAGE_PATHS" ]]; then
    INITIAL_PROMPT+=$'\n\n'"[添付画像] 次のファイルが添付されています。Readツールで開いて内容を確認してから取りかかってください。"$'\n'"$IMAGE_PATHS"
    CLAUDE_ARGS+=(--allowedTools "Read(/${IMAGE_DIR}/**)")
  else
    INITIAL_PROMPT+=$'\n\n'"[添付画像] 画像URLが指示に含まれていますが、サブPCから取得できませんでした。画像は読めません。"
  fi
fi

# 出力言語（#1395）と公開リポジトリへ書かない情報（#6215）。プロンプト本文を持たないセッションなので、
# ここが唯一の経路。**文面はコマンド文字列へ埋めず、tmux内のシェルがライブラリから組み立てる**
# （日本語を`%q`で2重に引用すると、tmuxのコマンド長の上限（約16KB）に近づくため）。
SESSION_CMD="cd $(printf '%q' "$WORKTREE_DIR") && source $(printf '%q' "$SCRIPT_DIR/lib/agent-language.sh")"
SESSION_CMD+=' && CLAUDE_EXTRA_ARGS=() && append_language_system_prompt && append_privacy_system_prompt && exec claude'
for arg in "${CLAUDE_ARGS[@]}"; do
  SESSION_CMD+=" $(printf '%q' "$arg")"
done
SESSION_CMD+=' ${CLAUDE_EXTRA_ARGS[@]+"${CLAUDE_EXTRA_ARGS[@]}"}'
# `--`のあとの位置引数がClaude Codeの最初のプロンプトになる（先頭が`-`の文面をオプションと取り違えない）。
# **指示そのものはコマンド文字列へ埋めず、0600の一時ファイルで渡す**。tmuxのコマンド長の上限
# （約16KB）を超えうるうえ、`ps`にも出さないため。読んだらすぐ消す
if [[ -n "$INITIAL_PROMPT" ]]; then
  PROMPT_FILE="$(mktemp "${TMPDIR:-/tmp}/issue-deck-remote-prompt.XXXXXX")"
  printf '%s' "$INITIAL_PROMPT" >"$PROMPT_FILE"
  SESSION_CMD="_p=\$(cat $(printf '%q' "$PROMPT_FILE")); rm -f $(printf '%q' "$PROMPT_FILE"); $SESSION_CMD -- \"\$_p\""
fi

if ((RESUME)); then
  echo "tmuxセッション「$SESSION_NAME」で前回の会話を再開します（$FULL_NAME）..."
else
  echo "tmuxセッション「$SESSION_NAME」でリモートセッションを起動します（$FULL_NAME・$BASE_REF）..."
fi
if ! tmux new-session -d -s "$SESSION_NAME" -c "$WORKTREE_DIR" "bash -lc $(printf '%q' "$SESSION_CMD")"; then
  echo "Error: tmuxセッション「$SESSION_NAME」の起動に失敗しました。" >&2
  [[ -n "${PROMPT_FILE:-}" ]] && rm -f "$PROMPT_FILE"
  remove_worktree "$WORKTREE_DIR"
  exit 1
fi
echo "作業ディレクトリ: $WORKTREE_DIR"
