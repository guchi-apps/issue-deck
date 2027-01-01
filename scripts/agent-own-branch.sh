#!/usr/bin/env bash
# 担当ブランチのpushと、担当Issueの`11.local`の解除だけを行う（#6768）。
#
#   scripts/agent-own-branch.sh push      git push -u origin issue-<番号>
#   scripts/agent-own-branch.sh unlabel   gh issue edit <番号> --remove-label 11.local
#
# Antigravity CLIの許可規則は前方一致しか書けず、`git push`を直接許可すると後ろに`--force`や
# 別ブランチを足せる。対象を作業ツリーのブランチ名から決め、引数を限ることで範囲を閉じる。
set -euo pipefail

if [[ $# -ne 1 || ("$1" != "push" && "$1" != "unlabel") ]]; then
  echo "Usage: scripts/agent-own-branch.sh push|unlabel" >&2
  exit 1
fi

branch="$(git branch --show-current)"
if [[ ! "$branch" =~ ^issue-([1-9][0-9]*)$ ]]; then
  echo "Error: 担当ブランチ（issue-<番号>）ではありません: $branch" >&2
  exit 1
fi
number="${BASH_REMATCH[1]}"

case "$1" in
  push) exec git push -u origin "refs/heads/$branch:refs/heads/$branch" ;;
  unlabel) exec gh issue edit "$number" --remove-label 11.local ;;
esac
