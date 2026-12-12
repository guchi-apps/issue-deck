#!/usr/bin/env bash
# 公開リポジトリの既存の履歴に、登録した伏せたい語が入っていないかを一度点検する（#6213）。
#
# 使い方:
#   scripts/privacy-scan-git-history.sh <owner/repo> [<owner/repo>…]
#   scripts/privacy-scan-git-history.sh --owner guchi-apps [--owner <別のowner>…]   # 公開・非アーカイブの全リポジトリ
#
# - 一時ディレクトリへ`git clone --mirror`する。PRのコミット（`refs/pull/*`）・タグも
#   GitHub上で公開されたままなので対象に含める。手元にクローンが無いリポジトリも点検できる
# - 全コミットのメッセージと差分（マージは`--diff-merges=dense-combined`）を区切って
#   issue-deckへ送り、サーバー内で照合する。**語はホストへ渡らない**
# - 見つかったものは issue-deck の 設定＞公開情報の点検 の一覧に「履歴の点検」として出る。
#   **履歴は書き換えない**（報告だけ）。Push通知はしない
# - 端末にはコミット・ファイル:行・伏せ字だけを出し、該当行の中身は出さない
set -euo pipefail

BATCH="${PRIVACY_SCAN_BATCH:-30}"
# 1コミットで受け口の上限（16MB）を超えるとき、分けて送る1区切りの目安
PART_BYTES=$((8 * 1024 * 1024))
script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

repositories=()
owners=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --owner) owners+=("$2"); shift 2 ;;
    -h|--help) sed -n '2,15p' "$0"; exit 0 ;;
    *) repositories+=("$1"); shift ;;
  esac
done
for owner in "${owners[@]}"; do
  while IFS= read -r name; do repositories+=("$name"); done < <(
    gh repo list "$owner" --visibility public --no-archived --limit 1000 --json nameWithOwner --jq '.[].nameWithOwner'
  )
done
[[ ${#repositories[@]} -gt 0 ]] || { echo "usage: $0 <owner/repo>… | --owner <owner>" >&2; exit 2; }

env_file="${ISSUE_DECK_DISPATCH_ENV:-$HOME/.config/issue-deck/dispatch.env}"
[[ -f "$env_file" ]] || { echo "dispatch.envが見つかりません: $env_file" >&2; exit 1; }
# shellcheck disable=SC1090
source "$env_file"
[[ -n "${APP_BASE_URL:-}" && -n "${DISPATCH_SECRET:-}" ]] || { echo "APP_BASE_URL/DISPATCH_SECRETが未設定です" >&2; exit 1; }

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

failed=0
total_hits=0
for repository in "${repositories[@]}"; do
  mirror="$work/${repository//\//__}.git"
  echo "== $repository"
  if ! git clone --quiet --mirror "https://github.com/$repository.git" "$mirror" 2>"$work/clone.err"; then
    echo "  クローンできませんでした: $(tail -1 "$work/clone.err")" >&2
    failed=$((failed + 1))
    continue
  fi
  mapfile -t commits < <(git -C "$mirror" rev-list --all)
  echo "  コミット ${#commits[@]}件"
  repo_hits=0
  repo_opened=0
  skipped=""
  # send <SHA…>: 差分を作って送る。結果は$work/responseへ。終了コードはHTTPの成否
  send() {
    git -C "$mirror" -c core.quotePath=false log -p --unified=0 --no-color --no-ext-diff --no-textconv \
      --diff-merges=dense-combined --no-walk=unsorted --format='format:%x01%H%n%B%x02' "$@" \
      >"$work/patch" 2>/dev/null || true
    post "$work/patch"
  }
  # post <ファイル>: 一時的な接続失敗は再試行する
  post() {
    http_status="$(curl -sS --connect-timeout 20 --max-time 300 --retry 3 --retry-all-errors --retry-delay 10 \
      -o "$work/response" -w '%{http_code}' \
      -H "Authorization: Bearer $DISPATCH_SECRET" \
      -H "Content-Type: text/plain; charset=utf-8" \
      --data-binary @"$1" \
      "${APP_BASE_URL%/}/api/dispatch/privacy/inspect-commits?repository=${repository}&mode=history")" || http_status="000"
    [[ "$http_status" == "200" ]]
  }
  # tally: 1回ぶんの応答を数え、該当を出す。未登録・非公開なら1を返す
  tally() {
    if [[ "$(jq -r '.checked' "$work/response")" != "true" ]]; then
      skipped="$(jq -r '.reason' "$work/response")"
      return 1
    fi
    jq -r '.hits[] | select(.dismissed | not) |
      "  - \(.commit[0:7]) \(if .location == "message" then "コミットメッセージ \(.line)行目" else "\(.location):\(.line)" end)（\(.category) \(.maskedTerm)）"' \
      "$work/response"
    repo_hits=$((repo_hits + $(jq '[.hits[] | select(.dismissed | not)] | length' "$work/response")))
    repo_opened=$((repo_opened + $(jq '.opened' "$work/response")))
  }
  for ((i = 0; i < ${#commits[@]}; i += BATCH)); do
    batch=("${commits[@]:i:BATCH}")
    if send "${batch[@]}"; then
      tally || break
      continue
    fi
    if [[ "$http_status" == "413" ]]; then
      # 大きすぎる区切りは1コミットずつ送り直す
      for sha in "${batch[@]}"; do
        if send "$sha"; then
          tally || break 2
        elif [[ "$http_status" == "413" ]]; then
          # 1コミットでも大きすぎる場合は、ファイルの区切りで分けて送る
          rm -rf "$work/parts"
          mkdir "$work/parts"
          LC_ALL=C awk -v dir="$work/parts" -v max="$PART_BYTES" \
            -f "$script_dir/lib/privacy-split-patch.awk" "$work/patch"
          for part in "$work/parts"/*; do
            if post "$part"; then
              tally || break 3
            else
              echo "  ${sha:0:7} の一部を照合できませんでした（HTTP ${http_status}）" >&2
              failed=$((failed + 1))
            fi
          done
        else
          echo "  ${sha:0:7} を照合できませんでした（HTTP ${http_status}）" >&2
          failed=$((failed + 1))
        fi
      done
      continue
    fi
    echo "  ${i}件目からの区切りを照合できませんでした（HTTP ${http_status}）" >&2
    failed=$((failed + 1))
  done
  if [[ -n "$skipped" ]]; then
    echo "  点検しませんでした（${skipped}。issue-deckに未登録か非公開）"
  else
    echo "  該当 ${repo_hits}件（新しく要確認 ${repo_opened}件）"
  fi
  total_hits=$((total_hits + repo_hits))
  rm -rf "$mirror"
done

echo ""
echo "該当の合計: ${total_hits}件。issue-deckの 設定＞公開情報の点検 で確認してください。"
[[ "$failed" -eq 0 ]] || { echo "照合できなかった区切り・リポジトリ: ${failed}件" >&2; exit 1; }
