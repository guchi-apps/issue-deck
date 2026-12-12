#!/usr/bin/env bash
# 全リポジトリのgit pushで、公開情報の点検（`scripts/git-hooks/privacy-pre-push.sh`）を
# 走らせるよう、このホストのgitを設定する（#6213）。何度実行しても同じ結果になる。
#
# 使い方（ホストごとに1回。issue-deckの本体チェックアウトから実行する。worktreeは消えるため不可）:
#   cd ~/apps/issue-deck && scripts/install-privacy-git-hook.sh
#   cd ~/apps/issue-deck && scripts/install-privacy-git-hook.sh --check   # 設定済みかを確かめる（未設定なら終了コード1）
#
# `git config --global core.hooksPath`を`~/.config/issue-deck/git-hooks`へ向け、そこへ
# **gitの全種類のフックの中継**を置く。core.hooksPathを設定すると各リポジトリの`.git/hooks/`は
# 読まれなくなるため、中継が`.git/hooks/<名前>`（git-lfsなどが入れるもの）をそのまま呼び直す。
# pre-pushだけは、先に公開情報の点検を行ってから呼び直す。
#
# 効かない経路: リポジトリ側で`core.hooksPath`を設定しているもの（huskyなど。そちらが優先される）、
# `git -c core.hooksPath=/dev/null`でpushするもの（`scripts/run-release-fix.sh`）、`--no-verify`。
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
hook_script="$repo_root/scripts/git-hooks/privacy-pre-push.sh"
hooks_dir="${ISSUE_DECK_GIT_HOOKS_DIR:-$HOME/.config/issue-deck/git-hooks}"

if [[ "${1:-}" == "--check" ]]; then
  current="$(git config --global --get core.hooksPath || true)"
  if [[ "$current" == "$hooks_dir" && -x "$hooks_dir/pre-push" ]] && grep -qF "$hook_script" "$hooks_dir/pre-push" && [[ -x "$hook_script" ]]; then
    echo "ok: core.hooksPath=${hooks_dir}（pre-push → ${hook_script}）"
    exit 0
  fi
  echo "未設定: core.hooksPath=${current:-（なし）}" >&2
  exit 1
fi

if [[ "$(git -C "$repo_root" rev-parse --git-dir)" != "$(git -C "$repo_root" rev-parse --git-common-dir)" ]]; then
  echo "worktreeからは設定できません（worktreeは作業後に消えます）。本体のチェックアウトで実行してください。" >&2
  exit 1
fi

current="$(git config --global --get core.hooksPath || true)"
if [[ -n "$current" && "$current" != "$hooks_dir" ]]; then
  echo "core.hooksPathが別の場所（${current}）に設定済みです。上書きしないので、確かめてから外してください。" >&2
  exit 1
fi

# gitが呼ぶフックの名前（githooks(5)）
hook_names=(
  applypatch-msg pre-applypatch post-applypatch pre-commit pre-merge-commit prepare-commit-msg
  commit-msg post-commit pre-rebase post-checkout post-merge pre-push pre-receive update
  proc-receive post-receive post-update reference-transaction push-to-checkout pre-auto-gc
  post-rewrite sendemail-validate fsmonitor-watchman p4-changelist p4-prepare-changelist
  p4-post-changelist p4-pre-submit post-index-change
)

mkdir -p "$hooks_dir"
for name in "${hook_names[@]}"; do
  target="$hooks_dir/$name"
  if [[ "$name" == "pre-push" ]]; then
    cat >"$target" <<EOF
#!/usr/bin/env bash
# install-privacy-git-hook.sh が生成（#6213）。公開情報の点検のあと、リポジトリ側のpre-pushを呼び直す。
input="\$(cat)"
feed() { [[ -z "\$input" ]] || printf '%s\n' "\$input"; }
if [[ -x "$hook_script" ]]; then
  feed | "$hook_script" "\$@" || exit 1
else
  echo "[公開情報の点検] $hook_script が見つからないため点検しませんでした" >&2
fi
local_hook="\$(git rev-parse --git-common-dir)/hooks/pre-push"
if [[ -x "\$local_hook" ]]; then
  feed | "\$local_hook" "\$@"
  exit \$?
fi
exit 0
EOF
  else
    cat >"$target" <<EOF
#!/usr/bin/env bash
# install-privacy-git-hook.sh が生成（#6213）。core.hooksPathで読まれなくなるリポジトリ側のフックを呼び直す。
local_hook="\$(git rev-parse --git-common-dir 2>/dev/null)/hooks/$name"
[[ -x "\$local_hook" ]] && exec "\$local_hook" "\$@"
exit 0
EOF
  fi
  chmod +x "$target"
done

git config --global core.hooksPath "$hooks_dir"
echo "設定しました: core.hooksPath=$hooks_dir"
