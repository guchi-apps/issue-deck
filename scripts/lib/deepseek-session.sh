#!/usr/bin/env bash
# ローカルの実装セッションをDeepSeekのモデルで起動するための部品（#6289。docs/deepseek.md）。
#
# `ISSUE_DECK_CLAUDE_MODEL`が`deepseek-*`のとき、`scripts/run-issue-session.sh`はClaude Codeの
# 接続先を`https://api.deepseek.com/anthropic`へ切り替える。**DeepSeekへ送ってよいのは公開リポジトリの
# 内容だけ**なので、リポジトリの外にある非公開の情報（個人の`~/.claude/CLAUDE.md`・メモリ・スキル・
# MCP・共有知識`~/apps/_docs`・過去の会話）を読み込まない構成で起動する。
#
# 3つの層で遮る。
#   1. 自動で読み込まれるもの: 起動引数と環境変数で止める（`deepseek_session_claude_args`ほか）
#   2. プロンプト: 共有知識・画像取得・tailnetのURLの節を外す（`start-issue.sh`・`generic-start-issue.sh`）
#   3. エージェントが自分から読みに行く経路: `--disallowedTools`の規則で抑える（`deepseek_session_disallowed_tools`）
# 3.はBashと本人の`gh`トークンを使った読み取りまでは塞げない（判断の経緯は#6289の計画レビュー）。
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

# DeepSeekのセッションで、エージェントに使わせない読み取りの規則（`--disallowedTools`へ足す）。
#
# - `.env*`: worktreeの`.env`・`.env.local`には開発用の接続情報がある
# - `~/apps/_docs/**`: 共有知識（非公開リポジトリ）
# - `~/.claude/`配下: 個人の`CLAUDE.md`・メモリと転記（`projects/`）・スキル・エージェント・コマンド・プラグイン。
#   **`plans/`は入れない**（Plan modeの計画ファイルを読み書きできなくなる）
# - `fetch-issue-images.sh`: Issueに貼られた画像は認証付きで、公開されていない
deepseek_session_disallowed_tools() {
  # **ホーム配下は`~/`で書く。** 権限規則の先頭`/`1つはファイルシステムの根ではなく起点ディレクトリからの
  # 相対なので、`$HOME`を展開した`/home/...`はどのファイルにも当たらない
  local rules=(
    "Read(**/.env*)"
    "Read(~/apps/_docs/**)"
    "Read(~/.claude/CLAUDE.md)"
    "Read(~/.claude/projects/**)"
    "Read(~/.claude/skills/**)"
    "Read(~/.claude/agents/**)"
    "Read(~/.claude/commands/**)"
    "Read(~/.claude/plugins/**)"
    "Bash(*fetch-issue-images.sh*)"
  )
  local IFS=,
  printf '%s' "${rules[*]}"
}

# DeepSeekのセッションに足す起動引数（1行に1つ）。
#
# - `--setting-sources project,local`: ユーザー設定（`~/.claude/settings.json`）と、ユーザーの
#   `CLAUDE.md`・スキル・エージェント・コマンドを読み込まない（プロジェクトの`CLAUDE.md`は公開リポジトリの中身）
# - `--strict-mcp-config`: `--mcp-config`を渡さないので、MCPサーバーを1つも読み込まない
deepseek_session_claude_args() {
  printf '%s\n' --setting-sources project,local --strict-mcp-config
}

# DeepSeekのセッションで`--settings`のJSONへ足す項目（行頭2つの空白・末尾`,`付きの行）。
#
# - `autoMemoryEnabled: false`: 自動メモリを読み書きしない（環境変数`CLAUDE_CODE_DISABLE_AUTO_MEMORY`と二重に止める）
# - `claudeMdExcludes`: **worktreeより上のディレクトリにある`CLAUDE.md`類を読み込まない。** Claude Codeは
#   cwdから親へ遡って`CLAUDE.md`・`CLAUDE.local.md`・`.claude/CLAUDE.md`・`.claude/rules/`を読み、
#   `--setting-sources`からuserを外しても、`/home/<user>/.claude/CLAUDE.md`は「親ディレクトリ`/home/<user>`の
#   `.claude/CLAUDE.md`」として読まれる（#6289で受信サーバーへ向けて実測した）。worktree自身の`CLAUDE.md`
#   （公開リポジトリの中身）は残し、git管理外の`CLAUDE.local.md`は外す
deepseek_session_settings_fields() {
  local worktree="$1"
  DEEPSEEK_WORKTREE="$worktree" python3 - <<'PY'
import json
import os

worktree = os.path.abspath(os.environ["DEEPSEEK_WORKTREE"])
home = os.path.expanduser("~")
patterns = [os.path.join(home, ".claude", "**"), os.path.join(worktree, "CLAUDE.local.md")]
parent = os.path.dirname(worktree)
while True:
    base = parent.rstrip("/")
    patterns += [f"{base}/CLAUDE.md", f"{base}/CLAUDE.local.md", f"{base}/.claude/**"]
    if parent == os.path.dirname(parent):
        break
    parent = os.path.dirname(parent)
print('  "autoMemoryEnabled": false,')
# ユーザー設定を読まないので、auto modeの環境の説明（`autoMode.environment`）も届かず、起動直後に
# 「Teach auto mode about your environment?」の選択フォームが出て止まる。公開してよい一般的な説明だけを渡す
environment = [
    "issue-deckから起動したローカルの実装セッション（DeepSeek）。作業対象はカレントディレクトリの"
    "公開リポジトリのgit worktreeだけ",
    "リポジトリの外にある非公開の情報（共有知識・個人設定・メモリ・他の非公開リポジトリ・.envの値）は読まない",
]
print(f'  "autoMode": {json.dumps({"environment": environment}, ensure_ascii=False)},')
print(f'  "claudeMdExcludes": {json.dumps(patterns, ensure_ascii=False)},')
PY
}

# DeepSeekのセッションの環境変数を設定する。`key`は`deepseek_session_fetch_key`で受け取った値
deepseek_session_export_env() {
  local model="$1" key="$2"
  export ANTHROPIC_BASE_URL="$DEEPSEEK_SESSION_BASE_URL"
  export ANTHROPIC_AUTH_TOKEN="$key"
  # claude.aiのログイン（OAuth）やAPIキーが残っていると、そちらが優先されうるので消す
  unset ANTHROPIC_API_KEY CLAUDE_CODE_OAUTH_TOKEN
  export ANTHROPIC_MODEL="$model"
  export ANTHROPIC_DEFAULT_OPUS_MODEL="$model"
  export ANTHROPIC_DEFAULT_SONNET_MODEL="$model"
  export ANTHROPIC_DEFAULT_HAIKU_MODEL="$DEEPSEEK_SESSION_SMALL_MODEL"
  export ANTHROPIC_SMALL_FAST_MODEL="$DEEPSEEK_SESSION_SMALL_MODEL"
  export CLAUDE_CODE_SUBAGENT_MODEL="$DEEPSEEK_SESSION_SMALL_MODEL"
  export CLAUDE_CODE_SUBAGENT_MODEL_FORCE=1
  # 自動メモリ（`~/.claude/projects/<slug>/memory/`）を読み書きしない
  export CLAUDE_CODE_DISABLE_AUTO_MEMORY=1
  # 自動更新の確認・テレメトリなど、作業に要らない通信を止める
  export CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
  # 計画はPlan modeではなく`submit-plan.sh`で出す（#6317）。前面の`Bash`は既定2分で打ち切られるので
  # 10分まで延ばし、`submit-plan.sh`の1回の待ちをその手前（9分）で区切らせる。区切りで返ったら
  # `--wait <ID>`で待ち直す
  export BASH_DEFAULT_TIMEOUT_MS=600000
  export BASH_MAX_TIMEOUT_MS=600000
  export SESSION_PLAN_CALL_WAIT_SECONDS=540
  # 計画にファイルを指定させない（公開Issueへ任意のファイルを送れないようにする）
  export ISSUE_DECK_PLAN_STDIN_ONLY=1
}
