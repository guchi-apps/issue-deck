#!/usr/bin/env bash
# 公開リポジトリのレビューをDeepSeekで実行するための共通部品（#6290。docs/deepseek.md）。
#
# 計画レビュー（start-plan-review.sh）・コードレビュー（start-code-review.sh）・全体レビュー
# （run-release-review.sh）が読み込む。実際の起動は`scripts/deepseek-claude-run.sh`
# （`claude-credit-run.sh`の代わりに呼ぶ、隔離したClaude Code CLI）が行う。
#
# **DeepSeekへ回すのは、送る中身がすべて公開と確かめられたときだけ。**
#   - 対象リポジトリ（と全体レビューの連携資料の取得元）を、ここで`gh api`で確かめ直す（サーバーの判定に重ねる）
#   - 鍵はissue-deckの`GET /api/dispatch/deepseek-key`から受け取る。サーバーも同じリポジトリを確かめ、
#     公開でなければ鍵を返さない
# 確かめられなければ呼び出し元はClaudeの従来モデル（ジョブの`claudeModel`）で実行する。
# 鍵の取得・APIの呼び出しの失敗はエラーにし、Claudeへは戻さない（#6283と同じ扱い）。

DEEPSEEK_REVIEW_MODEL_RE='^deepseek-(v4-pro|flash)$'
# 直近の判定・取得の理由（ログ・報告に出す。鍵の値は入れない）
DEEPSEEK_REVIEW_REASON=""

deepseek_review_model_valid() {
  [[ "${1:-}" =~ $DEEPSEEK_REVIEW_MODEL_RE ]]
}

# deepseek_review_repos_public <owner/repo>...: すべて公開とGitHubで確かめられたら0。
# 1件も無い・1件でも非公開・確かめられない（通信失敗・権限不足）ときは非0
deepseek_review_repos_public() {
  local repo visibility
  if [[ $# -eq 0 ]]; then
    DEEPSEEK_REVIEW_REASON="確かめるリポジトリがありません"
    return 1
  fi
  for repo in "$@"; do
    if [[ ! "$repo" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]]; then
      DEEPSEEK_REVIEW_REASON="リポジトリ名が不正です: $repo"
      return 1
    fi
    # `gh api`は失敗してもエラーのJSONを標準出力へ出すので、終了コードで見る
    if ! visibility="$(gh api "repos/$repo" --jq '.private' 2>/dev/null)"; then
      DEEPSEEK_REVIEW_REASON="$repo の公開状態を確かめられませんでした"
      return 1
    fi
    if [[ "$visibility" != "false" ]]; then
      DEEPSEEK_REVIEW_REASON="$repo は公開リポジトリではありません"
      return 1
    fi
  done
  return 0
}

# deepseek_review_issue_text <owner/repo> <番号>: Issueの題名・本文・コメントを出力する。
# `gh issue view --comments`は端末でない出力だとコメントしか返さないので、`--json`で取って整形する。
# 題名が取れなければ非0
deepseek_review_issue_text() {
  local json
  json="$(gh issue view "$2" --repo "$1" --json title,body,comments 2>/dev/null)" || return 1
  jq -er 'select((.title // "") != "") |
    "題名: \(.title)\n\n本文:\n\(.body // "")" +
    ([(.comments // [])[] | "\n\n--- コメント（\(.author.login // "不明")・\(.createdAt // "")）---\n\(.body // "")"] | join(""))' \
    <<<"$json" 2>/dev/null
}

deepseek_review_dispatch_env() {
  local name="$1" file="${ISSUE_DECK_DISPATCH_ENV:-$HOME/.config/issue-deck/dispatch.env}"
  # 鍵はファイルを優先する（#6631）。差し替える前の値が環境変数に残ることがある
  if [[ -n "${!name:-}" ]] && [[ "$name" != DISPATCH_SECRET || ! -f "$file" ]]; then
    printf '%s' "${!name}"
    return 0
  fi
  [[ -f "$file" ]] || return 0
  # shellcheck disable=SC1090
  (set +eu; source "$file" >/dev/null 2>&1; printf '%s' "${!name:-}")
}

# deepseek_review_fetch_key <鍵の保存先> <owner/repo>...: 鍵をファイルへ書く（chmod 600）。
#   0 取得した / 2 使わない（設定が「使わない」・非公開。Claudeの従来モデルへ戻す） / 1 失敗（エラーにする）
deepseek_review_fetch_key() {
  local out="$1" base secret body allowed reason repos
  shift
  base="$(deepseek_review_dispatch_env APP_BASE_URL)"
  secret="$(deepseek_review_dispatch_env DISPATCH_SECRET)"
  if [[ -z "$base" || -z "$secret" ]]; then
    DEEPSEEK_REVIEW_REASON="DeepSeekの鍵の取得先（APP_BASE_URL・DISPATCH_SECRET）が見つかりません"
    return 1
  fi
  repos="$(IFS=,; printf '%s' "$*")"
  # 鍵はコマンドライン引数に載せない（`ps`から見えるため）。応答は鍵を含むのでログへ出さない
  if ! body="$(printf 'Authorization: Bearer %s\n' "$secret" |
    curl --silent --fail --max-time 20 --header @- --get --data-urlencode "repositories=$repos" \
      "${base%/}/api/dispatch/deepseek-key" 2>/dev/null)"; then
    DEEPSEEK_REVIEW_REASON="issue-deckからDeepSeekの鍵を取得できませんでした"
    return 1
  fi
  allowed="$(jq -r '.allowed // false' <<<"$body" 2>/dev/null)"
  if [[ "$allowed" == "true" ]]; then
    (umask 077 && jq -r '.key // ""' <<<"$body" >"$out") 2>/dev/null
    if [[ ! -s "$out" ]]; then
      DEEPSEEK_REVIEW_REASON="issue-deckの応答に鍵がありませんでした"
      return 1
    fi
    return 0
  fi
  reason="$(jq -r '.reason // ""' <<<"$body" 2>/dev/null)"
  case "$reason" in
    disabled)
      DEEPSEEK_REVIEW_REASON="設定が「使わない」に変わっています"
      return 2
      ;;
    not_public)
      DEEPSEEK_REVIEW_REASON="issue-deckが公開リポジトリと確かめられませんでした"
      return 2
      ;;
    no_key)
      DEEPSEEK_REVIEW_REASON="DeepSeekのAPIキー（共有トークン DEEPSEEK_API_KEY）が登録されていません"
      return 1
      ;;
    *)
      DEEPSEEK_REVIEW_REASON="issue-deckの応答を読めませんでした"
      return 1
      ;;
  esac
}

# deepseek_review_prepare <モデル> <owner/repo>...: 公開を確かめて鍵を取得し、
# `DEEPSEEK_REVIEW_KEY_DIR`（鍵ファイルを置いた一時ディレクトリ。使い終わったら呼び出し元が消す）を設定する。
# 戻り値は`deepseek_review_fetch_key`と同じ（0 使う / 2 Claudeへ戻す / 1 エラー）
deepseek_review_prepare() {
  local model="$1" rc
  shift
  DEEPSEEK_REVIEW_KEY_DIR=""
  if ! deepseek_review_model_valid "$model"; then
    DEEPSEEK_REVIEW_REASON="DeepSeekのモデルが不正です: $model"
    return 2
  fi
  deepseek_review_repos_public "$@" || return 2
  # 鍵はモデルが読めない場所（`deepseek-claude-run.sh`が`~/.local/**`を塞いでいる）に置く
  local state_dir="${ISSUE_DECK_DEEPSEEK_STATE_DIR:-$HOME/.local/state/issue-deck/deepseek}"
  mkdir -p "$state_dir" && chmod 700 "$state_dir" || return 1
  DEEPSEEK_REVIEW_KEY_DIR="$(mktemp -d "$state_dir/key.XXXXXX")" || return 1
  chmod 700 "$DEEPSEEK_REVIEW_KEY_DIR"
  deepseek_review_fetch_key "$DEEPSEEK_REVIEW_KEY_DIR/key" "$@"
  rc=$?
  if [[ "$rc" -ne 0 ]]; then
    rm -rf "$DEEPSEEK_REVIEW_KEY_DIR"
    DEEPSEEK_REVIEW_KEY_DIR=""
  fi
  return "$rc"
}
