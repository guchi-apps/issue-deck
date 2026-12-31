#!/usr/bin/env bash
# ローカルの実装セッションをDeepSeekのモデルで起動するための部品（#6289。docs/deepseek.md）。
#
# `ISSUE_DECK_CLAUDE_MODEL`が`deepseek-*`のとき、`scripts/run-issue-session.sh`は`bwrap`の隔離内で
# Claude Codeを起動する（#6783。隔離の組み立ては`lib/deepseek-sandbox.sh`）。ここに置くのは、
# 起動してよいかの判定と、ホスト側の中継が使うキーの受け取り。
#
# 呼び出し側が先に`dispatch_env_value`（`dispatch.env`を読む関数）を定義しておくこと。

DEEPSEEK_SESSION_BASE_URL="${ISSUE_DECK_DEEPSEEK_BASE_URL:-https://api.deepseek.com/anthropic}"
# サブエージェント（Explore等）とClaude Codeの小モデル（要約・タイトル付けなど）に使う
DEEPSEEK_SESSION_SMALL_MODEL="deepseek-flash"

# DeepSeekのモデルか（`src/lib/app-settings.ts`の`DEEPSEEK_LOCAL_MODEL_VALUES`と同じ前方一致）
deepseek_session_is_model() {
  [[ "${1:-}" == deepseek-* ]]
}

# ランチャーがDeepSeekでの起動に対応しているか（#6289）。対応しているランチャーは、ファイルの中に
# `# issue-deck-deepseek: 1`の行を持つ。**この行が無いランチャーは、`ISSUE_DECK_CLAUDE_MODEL`を
# 読まずに`claude`を起動しうる**（独自に`claude`を起動するリポジトリ）。そこへDeepSeekの指定を渡すと、
# 選んだのに黙ってClaudeで立つか、非公開の読み込みを止めないまま立つので、`start-local-session.sh`が断る。
deepseek_session_launcher_supported() {
  local launcher="$1"
  [[ -f "$launcher" ]] && grep -qE '^# issue-deck-deepseek: 1$' "$launcher"
}

# GitHubに、リポジトリが公開かを聞く。**判定できなければ非公開として扱う**（送らない側へ倒す）
deepseek_session_repository_is_public() {
  local repository="$1" private
  [[ -n "$repository" ]] || return 1
  private="$(gh api "repos/$repository" --jq '.private' 2>/dev/null || true)"
  [[ "$private" == "false" ]]
}

# issue-deckからDeepSeekのAPIキーを受け取って標準出力へ出す（`GET /api/dispatch/deepseek-key`）。
# **キーはホストに置かない。** 公開リポジトリが対象のときだけサーバーが返す。失敗したら空で1を返す
deepseek_session_fetch_key() {
  local repository="$1" base_url secret response key
  base_url="${ISSUE_DECK_DEEPSEEK_KEY_BASE_URL:-$(dispatch_env_value APP_BASE_URL)}"
  secret="$(dispatch_env_value DISPATCH_SECRET)"
  [[ -n "$base_url" && -n "$secret" ]] || return 1
  response="$(curl -fsS --max-time 15 -G "${base_url%/}/api/dispatch/deepseek-key" \
    --data-urlencode "repository=$repository" \
    -H "Authorization: Bearer $secret" 2>/dev/null)" || return 1
  key="$(printf '%s' "$response" | jq -r '.key // empty' 2>/dev/null || true)"
  [[ -n "$key" ]] || return 1
  printf '%s' "$key"
}
