#!/usr/bin/env bash
# リモートセッションの起票前の点検（#6225）。Claude Codeの`PreToolUse`（matcher: `Bash`）から呼ぶ。
#
# `gh issue create`・`gh issue comment`・`gh issue edit`と、`gh pr`の同じ3つを実行する直前に、
# コマンド文字列（ヒアドキュメントの本文を含む）と`--body-file`の中身をissue-deckへ送り、
# 公開リポジトリへ伏せたい情報が載らないかをサーバー内で照合する（`POST /api/dispatch/privacy/precheck`）。
# **語はホストへ渡らない**（#6213と同じ）。
#
# 該当すれば`permissionDecision: "ask"`を返し、Claude Codeの承認プロンプトで**会話している本人に
# 確認を求める**（Remote Controlならアプリ側に出る）。止めきらないのは、誤検知で作業が止まらない
# ようにするため。本人が拒否すれば、エージェントは書き直して出し直す。
#
# 理由の文面に出すのは分類・件数・AIの確率だけで、該当した語や抜粋は出さない（転記に残るため）。
# issue-deckへ届かない・未登録・非公開のリポジトリ・点検の失敗では何もしない（通す）。
# 作成後はWebhookの投稿時の点検が拾う。
#
# 渡しているのは`scripts/start-remote-session.sh`（リモートセッション）だけ。実装セッションは
# 人が会話していないため、承認プロンプトで止めると作業が止まる。
#
# `ISSUE_DECK_PRIVACY_HOOK=off`で点検を飛ばせる（pre-pushの点検と共通。#6213）。
set -uo pipefail

[[ "${ISSUE_DECK_PRIVACY_HOOK:-on}" == "off" ]] && exit 0
command -v jq >/dev/null 2>&1 || exit 0

input="$(cat)"
[[ "$(printf '%s' "$input" | jq -r '.tool_name // empty' 2>/dev/null)" == "Bash" ]] || exit 0
command_text="$(printf '%s' "$input" | jq -r '.tool_input.command // empty' 2>/dev/null)"
cwd="$(printf '%s' "$input" | jq -r '.cwd // empty' 2>/dev/null)"
[[ -n "$command_text" ]] || exit 0

# 対象のコマンドか（`gh api`での投稿は拾わない。エージェントの起票・コメントは`gh issue`/`gh pr`で行う）
printf '%s' "$command_text" | grep -qE '(^|[^A-Za-z0-9_-])gh[[:space:]]+(issue|pr)[[:space:]]+(create|comment|edit)([[:space:]]|$)' || exit 0

# 引数の値から前後の引用符を外す
unquote() {
  local value="$1"
  value="${value#\"}"
  value="${value%\"}"
  value="${value#\'}"
  value="${value%\'}"
  printf '%s' "$value"
}

# 対象のリポジトリ: `--repo`/`-R`があればそれ、無ければ作業ディレクトリのoriginから
repository="$(printf '%s' "$command_text" | grep -oE '(--repo|-R)[[:space:]=]+[^[:space:];&|)]+' | head -n 1 | sed -E 's/^(--repo|-R)[[:space:]=]+//')"
repository="$(unquote "$repository")"
repository="${repository#https://github.com/}"
repository="${repository#github.com/}"
if [[ -z "$repository" ]]; then
  remote_url="$(git -C "${cwd:-.}" remote get-url origin 2>/dev/null || true)"
  repository="$(printf '%s' "$remote_url" | sed -nE 's#^(https://([^@/]+@)?github\.com/|git@github\.com:|ssh://git@github\.com/)([^/]+/[^/]+)$#\3#p')"
fi
repository="${repository%.git}"
repository="${repository%/}"
[[ "$repository" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || exit 0

env_file="${ISSUE_DECK_DISPATCH_ENV:-$HOME/.config/issue-deck/dispatch.env}"
[[ -f "$env_file" ]] || exit 0
# shellcheck disable=SC1090
source "$env_file"
[[ -n "${APP_BASE_URL:-}" && -n "${DISPATCH_SECRET:-}" ]] || exit 0

# 点検する文: コマンド文字列＋`--body-file`/`-F`で渡すファイルの中身（`-`は標準入力＝ヒアドキュメントで、
# コマンド文字列に含まれている）
text="$command_text"
while IFS= read -r body_file; do
  body_file="$(unquote "$body_file")"
  [[ -z "$body_file" || "$body_file" == "-" ]] && continue
  [[ "$body_file" == /* ]] || body_file="${cwd:-.}/$body_file"
  [[ -f "$body_file" ]] || continue
  text+=$'\n'"$(head -c 65536 "$body_file" 2>/dev/null)"
done < <(printf '%s' "$command_text" | grep -oE '(--body-file|-F)[[:space:]=]+[^[:space:];&|)]+' | sed -E 's/^(--body-file|-F)[[:space:]=]+//')

# サーバーの上限（PRIVACY_PRECHECK_MAX_TEXT_LENGTH。文字数）を超えると400になるため、先頭だけを送る
text="${text:0:65536}"

response="$(jq -n --arg repositoryFullName "$repository" --arg text "$text" '{repositoryFullName: $repositoryFullName, text: $text}' |
  curl -sS --max-time 20 -f \
    -H "Authorization: Bearer $DISPATCH_SECRET" \
    -H "Content-Type: application/json" \
    --data-binary @- \
    "${APP_BASE_URL%/}/api/dispatch/privacy/precheck" 2>/dev/null)" || exit 0

[[ "$(printf '%s' "$response" | jq -r '.hit // false' 2>/dev/null)" == "true" ]] || exit 0

reasons="$(printf '%s' "$response" | jq -r '
  [ (.termMatches // [] | .[] | "登録した語（\(.categoryLabel)）\(.count)件"),
    (if (.aiProbability // null) != null and .aiProbability >= 0.7
     then "勤務先などを推測できる記述（AIの判定 \((.aiProbability * 100) | floor)%）" else empty end)
  ] | join("・")')"

reason="[公開情報の点検] ${repository} は公開リポジトリです。この投稿に${reasons:-伏せたい情報}が含まれる可能性があります。"
reason+="公開すると編集しても履歴に残ります。内容を確認し、問題なければ許可、直すなら拒否してエージェントに書き直させてください。"

jq -n --arg reason "$reason" '{
  hookSpecificOutput: {
    hookEventName: "PreToolUse",
    permissionDecision: "ask",
    permissionDecisionReason: $reason
  }
}'
exit 0
