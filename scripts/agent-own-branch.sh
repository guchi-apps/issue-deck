#!/usr/bin/env bash
# 担当ブランチ（issue-<番号>）に対する限定操作だけを行う（#6768・#6893）。
#
#   scripts/agent-own-branch.sh push           git push -u origin issue-<番号>
#   scripts/agent-own-branch.sh unlabel        gh issue edit <番号> --remove-label 11.local
#   scripts/agent-own-branch.sh merge-develop  担当ブランチへ origin/develop を取り込む（競合時は中止）
#
# 許可規則の前方一致や直接許可で別ブランチ操作・強制push・PRマージへ広がるのを防ぐため、
# 対象を作業ツリーのブランチ名（とセッションの担当Issue番号）から決め、引数を限って範囲を閉じる。
set -euo pipefail

if [[ $# -ne 1 || ("$1" != "push" && "$1" != "unlabel" && "$1" != "merge-develop") ]]; then
  echo "Usage: scripts/agent-own-branch.sh push|unlabel|merge-develop" >&2
  exit 1
fi

branch="$(git branch --show-current)"
if [[ ! "$branch" =~ ^issue-([1-9][0-9]*)$ ]]; then
  echo "Error: 担当ブランチ（issue-<番号>）ではありません: $branch" >&2
  exit 1
fi
number="${BASH_REMATCH[1]}"

if [[ -n "${ISSUE_DECK_ISSUE_NUMBER:-}" && "$number" != "$ISSUE_DECK_ISSUE_NUMBER" ]]; then
  echo "Error: 担当Issue（#$ISSUE_DECK_ISSUE_NUMBER）のブランチではありません: $branch" >&2
  exit 1
fi

merge_develop() {
  if git rev-parse --quiet --verify MERGE_HEAD >/dev/null 2>&1; then
    echo "Error: マージが進行中のため実行できません。現在のマージを解決または中止してください。" >&2
    exit 1
  fi

  git fetch origin +refs/heads/develop:refs/remotes/origin/develop

  local merge_status=0
  # マージコミットのAuthorは実行ホストのgit設定に任せない（CLAUDE.md「共通ルール」。#6916）
  GIT_AUTHOR_NAME="Claude Code" GIT_AUTHOR_EMAIL="claude-code@example.com" \
    git merge --no-edit refs/remotes/origin/develop || merge_status=$?
  if [[ "$merge_status" -eq 0 ]]; then
    return 0
  fi

  # 競合したときは元の状態へ戻し、今までどおりの扱い（コンフリクト解消経路や人への確認）に委ねる（#6893）。
  if git rev-parse --quiet --verify MERGE_HEAD >/dev/null 2>&1; then
    local conflicted
    conflicted="$(git diff --name-only --diff-filter=U || true)"
    if [[ -n "$conflicted" ]]; then
      echo "Error: origin/develop とのマージで競合が発生したため中止します:" >&2
      printf '%s\n' "$conflicted" >&2
    else
      echo "Error: origin/develop とのマージで競合が発生したため中止します。" >&2
    fi
    git merge --abort >/dev/null 2>&1 || true
    echo "競合したときは今までどおりの扱いにしてください（作業ツリーはマージ前の状態へ戻しました）。" >&2
  fi
  exit "$merge_status"
}

case "$1" in
  push) exec git push -u origin "refs/heads/$branch:refs/heads/$branch" ;;
  unlabel) exec gh issue edit "$number" --remove-label 11.local ;;
  merge-develop) merge_develop ;;
esac
