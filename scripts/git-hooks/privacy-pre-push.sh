#!/usr/bin/env bash
# 公開リポジトリへpushするコミットに、登録した伏せたい語が入っていないかを点検する（#6213）。
#
# `scripts/install-privacy-git-hook.sh`が全リポジトリ共通のpre-push（`core.hooksPath`）から呼ぶ。
# gitのpre-pushと同じく、引数に<remote名> <URL>、標準入力に
# `<local ref> <local sha> <remote ref> <remote sha>`の行を受け取る。
#
# - pushするコミットのメッセージと差分（マージは`--diff-merges=dense-combined`）を
#   issue-deckへ送り、サーバー内で照合する。**語はホストへ渡らない**
# - 該当があればpushを止める（終了コード1）。端末にはコミット・ファイル:行・伏せ字だけを出し、
#   該当行の中身は出さない（Claude Codeの転記に残るため）。サーバーは記録してPush通知を出す
# - issue-deckへ届かない・未登録・非公開リポジトリのときは止めない（警告だけ）
#
# `ISSUE_DECK_PRIVACY_HOOK=off`で点検を飛ばせる（この点検自体の不具合でpushできないときの逃げ道）。
set -uo pipefail

remote_url="${2:-}"

[[ "${ISSUE_DECK_PRIVACY_HOOK:-on}" == "off" ]] && exit 0

# github.comのURLから owner/repo を取り出す（https・ssh・git@ の各形式）
repository="$(printf '%s' "$remote_url" | sed -nE 's#^(https://([^@/]+@)?github\.com/|git@github\.com:|ssh://git@github\.com/)([^/]+/[^/]+)$#\3#p')"
repository="${repository%.git}"
repository="${repository%/}"
[[ -n "$repository" ]] || exit 0

warn() { echo "[公開情報の点検] $*" >&2; }

env_file="${ISSUE_DECK_DISPATCH_ENV:-$HOME/.config/issue-deck/dispatch.env}"
if [[ ! -f "$env_file" ]]; then
  warn "dispatch.envが無いため点検しませんでした（${env_file}）"
  exit 0
fi
# shellcheck disable=SC1090
source "$env_file"
if [[ -z "${APP_BASE_URL:-}" || -z "${DISPATCH_SECRET:-}" ]]; then
  warn "APP_BASE_URL/DISPATCH_SECRETが未設定のため点検しませんでした"
  exit 0
fi

# 「リモートに既にあるコミット」の基準。URLを直接指定したpushでは$1がremote名でないので、全remoteを使う
remote_name="${1:-}"
if [[ -n "$remote_name" ]] && git remote | grep -qxF -- "$remote_name"; then
  known="--remotes=$remote_name"
else
  known="--remotes"
fi

ranges=()
while read -r _local_ref local_sha _remote_ref remote_sha; do
  [[ -z "${local_sha:-}" || "$local_sha" =~ ^0+$ ]] && continue # 削除のpush
  if [[ -z "${remote_sha:-}" || "$remote_sha" =~ ^0+$ ]]; then
    # 新しいブランチ: リモートのどの追跡ブランチにも無いコミットだけ
    ranges+=("$local_sha --not $known")
  elif git cat-file -e "${remote_sha}^{commit}" 2>/dev/null; then
    ranges+=("$remote_sha..$local_sha")
  else
    # 強制pushで、リモートの先端が手元に無い
    ranges+=("$local_sha --not $known")
  fi
done

[[ ${#ranges[@]} -gt 0 ]] || exit 0

patch_file="$(mktemp)"
response_file="$(mktemp)"
trap 'rm -f "$patch_file" "$response_file"' EXIT

for range in "${ranges[@]}"; do
  # shellcheck disable=SC2086
  git -c core.quotePath=false log -p --unified=0 --no-color --no-ext-diff --no-textconv \
    --diff-merges=dense-combined --format='format:%x01%H%n%B%x02' $range >>"$patch_file" 2>/dev/null || true
  printf '\n' >>"$patch_file"
done

[[ -s "$patch_file" ]] || exit 0

status="$(curl -sS --max-time 60 -o "$response_file" -w '%{http_code}' \
  -H "Authorization: Bearer $DISPATCH_SECRET" \
  -H "Content-Type: text/plain; charset=utf-8" \
  --data-binary @"$patch_file" \
  "${APP_BASE_URL%/}/api/dispatch/privacy/inspect-commits?repository=${repository}&mode=push" 2>/dev/null)" || status="000"

if [[ "$status" != "200" ]]; then
  warn "issue-deckへ問い合わせられなかったため点検しませんでした（HTTP ${status}）"
  exit 0
fi

checked="$(jq -r '.checked' "$response_file" 2>/dev/null)"
[[ "$checked" == "true" ]] || exit 0

blocking="$(jq '[.hits[] | select(.dismissed | not)] | length' "$response_file")"
[[ "$blocking" -gt 0 ]] || exit 0

{
  echo ""
  echo "[公開情報の点検] ${repository} は公開リポジトリです。登録した伏せたい語を含むため、pushを止めました。"
  jq -r '.hits[] | select(.dismissed | not) |
    "  - \(.commit[0:7]) \(if .location == "message" then "コミットメッセージ \(.line)行目" else "\(.location):\(.line)" end)（\(.category) \(.maskedTerm)）"' \
    "$response_file"
  echo ""
  echo "  直し方: 該当の行から語を除き、pushしていないコミットを作り直してください（追いコミットでは前のコミットに残ります）。"
  echo "  自分で直せない・語を残すべきか判断できないときは、pushせずに本人へ確認してください。"
  echo "  詳細と「問題なし」の登録は、issue-deckの 設定＞公開情報の点検 から行えます（本人へPush通知も送りました）。"
  echo ""
} >&2
exit 1
