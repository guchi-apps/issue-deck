#!/usr/bin/env bash
# 依存待ちのために仕組みが閉じたセッションの一覧（#6690）。pollerが書き、掃除が読む。
# 閉じている間はプロセスが無く「稼働中」の判定に掛からないため、これで掃除から外す。
worktree_suspended_file() {
  printf '%s' "${ISSUE_DECK_SUSPENDED_SESSIONS_FILE:-$HOME/.local/state/issue-deck/dependency-suspended}"
}

# 標準入力の行（tmuxセッション名）で一覧を置き換える。
worktree_suspended_write() {
  local file tmp
  file="$(worktree_suspended_file)"
  mkdir -p "$(dirname "$file")" 2>/dev/null || return 0
  tmp="$file.tmp.$$"
  cat >"$tmp" && mv "$tmp" "$file"
}

worktree_suspended_add() {
  local file
  file="$(worktree_suspended_file)"
  mkdir -p "$(dirname "$file")" 2>/dev/null || return 0
  printf '%s\n' "$1" >>"$file"
}

worktree_suspended_remove() {
  local file
  file="$(worktree_suspended_file)"
  [[ -f "$file" ]] || return 0
  { grep -vxF "$1" "$file" || true; } | worktree_suspended_write
}

# `<owner/repo>`のIssueのworktreeが、依存待ちで閉じたままか。
worktree_dependency_suspended() {
  local n="$1" repo="${2#*/}" file
  file="$(worktree_suspended_file)"
  [[ -f "$file" ]] || return 1
  grep -qxF "${repo//[^A-Za-z0-9_-]/-}-issue-$n" "$file"
}
