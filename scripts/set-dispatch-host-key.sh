#!/usr/bin/env bash
#
# 常駐ホストの`dispatch.env`の`DISPATCH_SECRET`を、ホストごとの鍵（`dsk_…`）へ差し替える（#6631）。
# 鍵は端末から入力を受け取り、画面・引数・シェルの履歴へ残さない。新しい鍵で申告が通ったときだけ
# 反映し、pollerとジョブ即時通知の受け手を再起動する。通らなければ何も変えない。
#
# 使い方:
#   scripts/set-dispatch-host-key.sh                 # このホスト
#   scripts/set-dispatch-host-key.sh guchimac-mini   # SSHで別のホスト
#
# 詳細: docs/multi-agent/subpc-dispatch.md「ホストごとの鍵」
set -euo pipefail

# 対象のホスト上で実行する。鍵は標準入力の1行目
apply_host_key() {
  set -euo pipefail
  local key env_file repo_dir tmp output bash_bin
  IFS= read -r key || true
  if [[ ! "$key" =~ ^dsk_[A-Za-z0-9_-]+$ ]]; then
    echo "鍵の形式が違います（dsk_で始まる値を入力してください）。何も変えていません。" >&2
    return 1
  fi
  env_file="$HOME/.config/issue-deck/dispatch.env"
  repo_dir="$HOME/apps/issue-deck"
  umask 077
  tmp="$(mktemp "$env_file.XXXXXX")"
  # shellcheck disable=SC2064
  trap "rm -f '$tmp'" EXIT
  # 鍵は環境変数でawkへ渡し、引数（psで見える）には載せない
  KEY="$key" awk '/^DISPATCH_SECRET=/ { print "DISPATCH_SECRET=" ENVIRON["KEY"]; found = 1; next }
    { print }
    END { if (!found) print "DISPATCH_SECRET=" ENVIRON["KEY"] }' "$env_file" >"$tmp"

  if [[ "$(uname -s)" == "Darwin" ]]; then
    bash_bin=/opt/homebrew/bin/bash
    output="$(ISSUE_DECK_DISPATCH_ENV="$tmp" "$bash_bin" -lc \
      'exec "$1/deploy/macmini/run-with-env.sh" "$1/scripts/subpc-dispatch-poller.sh" --announce-only' \
      _ "$repo_dir" </dev/null 2>&1)" || true
  else
    output="$(ISSUE_DECK_DISPATCH_ENV="$tmp" bash -lc \
      'exec "$1/scripts/subpc-dispatch-poller.sh" --announce-only' _ "$repo_dir" </dev/null 2>&1)" || true
  fi
  if ! grep -q '申告しました' <<<"$output"; then
    echo "新しい鍵で申告できませんでした。何も変えていません。" >&2
    echo "画面で発行したホスト名とこのホストが一致しているかを確かめてください。出力:" >&2
    tail -n 5 <<<"$output" >&2
    return 1
  fi

  mv "$tmp" "$env_file"
  if [[ "$(uname -s)" == "Darwin" ]]; then
    local name
    for name in dispatch-poller dispatch-wake; do
      launchctl kickstart -k "gui/$(id -u)/com.guchi-apps.issue-deck.$name"
    done
    sleep 5
    launchctl list | grep 'com.guchi-apps.issue-deck.dispatch'
  else
    systemctl --user restart issue-deck-dispatch-poller.service issue-deck-dispatch-wake.service
    sleep 5
    systemctl --user is-active issue-deck-dispatch-poller.service issue-deck-dispatch-wake.service
  fi
  echo "$(hostname -s): 鍵を差し替えて常駐プロセスを再起動しました。"
}

main() {
  local target="${1:-}" key
  read -rsp "${target:-$(hostname -s)} の鍵を貼り付けてEnter: " key </dev/tty
  echo
  if [[ -z "$target" ]]; then
    apply_host_key <<<"$key"
  else
    printf '%s\n' "$key" |
      ssh "$target" "bash -c $(printf '%q' "$(declare -f apply_host_key); apply_host_key")"
  fi
}

main "$@"
