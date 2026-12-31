#!/usr/bin/env bash
# DeepSeekの実装セッションを`bwrap`の中で起動する部品（#6783。docs/deepseek.md）。
#
# **境界はここで作る。** 許可規則や指示の文面ではなく、「隔離内に存在しないものは読めない・
# 届かない」で守る。隔離内に見せるのは、担当Issue用の独立clone・使い捨てのホームと設定・
# ツールの実体（読み取り専用）と、ホスト側の中継へつなぐソケットだけ。
#
# 呼び出し側は`run-issue-session.sh`。

# 隔離内の固定の場所
DEEPSEEK_SANDBOX_HOME=/sandbox/home
DEEPSEEK_SANDBOX_CONFIG=/sandbox/claude
DEEPSEEK_SANDBOX_PROMPT=/sandbox/prompt/instructions.md
DEEPSEEK_SANDBOX_PROXY=http://127.0.0.1:3128

# このホストで隔離を作れるか。作れないホストではDeepSeekを起動しない
deepseek_sandbox_available() {
  [[ "$(uname -s)" == "Linux" ]] && command -v bwrap >/dev/null 2>&1 &&
    bwrap --unshare-all --die-with-parent --ro-bind / / true >/dev/null 2>&1
}

# 担当Issueごとの置き場（cloneと設定。worktreeの隣の管理用ディレクトリ）
deepseek_sandbox_dir() {
  local worktree_base="$1" repo_name="$2" issue_number="$3"
  printf '%s/.deepseek-sandbox/%s-issue-%s' "$worktree_base" "$repo_name" "$issue_number"
}

# Claude Codeの実体（単体の実行ファイル）。見つからなければ空
deepseek_sandbox_claude_binary() {
  local path
  path="$(command -v claude 2>/dev/null)" || return 1
  readlink -f "$path"
}

# nodeのインストール先（`bin/node`を持つディレクトリ）。miseのshimは隔離内で動かないので実体を引く
deepseek_sandbox_node_dir() {
  local node
  node="$(node -e 'process.stdout.write(process.execPath)' 2>/dev/null)" || return 1
  dirname "$(dirname "$(readlink -f "$node")")"
}

# `bwrap`の引数を1行に1つ出す。**ここに挙げたものだけが隔離内に存在する**
#
# 引数: <サンドボックスの置き場> <ホストのworktreeのパス> <ソケットのディレクトリ> <clientの実体> <claudeの実体> <nodeのディレクトリ>
deepseek_sandbox_bwrap_args() {
  local sandbox="$1" worktree="$2" socket_dir="$3" client="$4" claude="$5" node_dir="$6" path
  printf '%s\n' \
    --unshare-all --die-with-parent --clearenv \
    --ro-bind /usr /usr \
    --symlink usr/bin /bin --symlink usr/sbin /sbin --symlink usr/lib /lib --symlink usr/lib64 /lib64 \
    --proc /proc --dev /dev --tmpfs /tmp
  # `/etc`は丸ごと見せない。動的リンク・TLS・ユーザー名の解決に要るものだけ
  for path in /etc/alternatives /etc/ssl /etc/ca-certificates /etc/ld.so.cache /etc/passwd /etc/group /etc/nsswitch.conf /etc/localtime; do
    [[ -e "$path" ]] && printf '%s\n' --ro-bind "$path" "$path"
  done
  printf '%s\n' \
    --ro-bind "$node_dir" "$node_dir" \
    --ro-bind "$claude" /sandbox/bin/claude \
    --ro-bind "$client" /sandbox/bin/ids \
    --bind "$sandbox/work" "$worktree" \
    --bind "$sandbox/home" "$DEEPSEEK_SANDBOX_HOME" \
    --bind "$sandbox/claude" "$DEEPSEEK_SANDBOX_CONFIG" \
    --ro-bind "$sandbox/prompt" "$(dirname "$DEEPSEEK_SANDBOX_PROMPT")" \
    --bind "$socket_dir" /run/ids \
    --chdir "$worktree"
}

# 隔離内の環境変数を`bwrap`の引数（1行に1つ）で出す。**ホストの環境は引き継がない**（`--clearenv`）
#
# 引数: <モデル> <小モデル> <nodeのディレクトリ>
deepseek_sandbox_env_args() {
  local model="$1" small_model="$2" node_dir="$3" name value
  local vars=(
    "HOME=$DEEPSEEK_SANDBOX_HOME"
    "PATH=/sandbox/bin:$node_dir/bin:/usr/local/bin:/usr/bin:/bin"
    "LANG=${LANG:-C.UTF-8}"
    "TERM=${TERM:-xterm-256color}"
    "SHELL=/bin/bash"
    "TZ=${TZ:-Asia/Tokyo}"
    "IDS_SOCKET=/run/ids/broker.sock"
    "CLAUDE_CONFIG_DIR=$DEEPSEEK_SANDBOX_CONFIG"
    "ANTHROPIC_BASE_URL=$DEEPSEEK_SANDBOX_PROXY/anthropic"
    # 本物のキーは隔離内に置かない（ホストの中継が付ける）
    "ANTHROPIC_AUTH_TOKEN=sandbox"
    "ANTHROPIC_MODEL=$model"
    "ANTHROPIC_DEFAULT_OPUS_MODEL=$model"
    "ANTHROPIC_DEFAULT_SONNET_MODEL=$model"
    "ANTHROPIC_DEFAULT_HAIKU_MODEL=$small_model"
    "ANTHROPIC_SMALL_FAST_MODEL=$small_model"
    "CLAUDE_CODE_SUBAGENT_MODEL=$small_model"
    "CLAUDE_CODE_SUBAGENT_MODEL_FORCE=1"
    "CLAUDE_CODE_DISABLE_AUTO_MEMORY=1"
    "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1"
    "DISABLE_AUTOUPDATER=1"
    # `ids plan`の1回の待ち（9分）が、Bashの打ち切りより先に返るようにする
    "BASH_DEFAULT_TIMEOUT_MS=600000"
    "BASH_MAX_TIMEOUT_MS=600000"
    "HTTP_PROXY=$DEEPSEEK_SANDBOX_PROXY"
    "HTTPS_PROXY=$DEEPSEEK_SANDBOX_PROXY"
    "http_proxy=$DEEPSEEK_SANDBOX_PROXY"
    "https_proxy=$DEEPSEEK_SANDBOX_PROXY"
    # Nodeの`fetch`（corepackなど）は、指定しないとプロキシの環境変数を読まない
    "NODE_USE_ENV_PROXY=1"
    "NO_PROXY=127.0.0.1,localhost"
    "no_proxy=127.0.0.1,localhost"
    "COREPACK_HOME=$DEEPSEEK_SANDBOX_HOME/.corepack"
    "COREPACK_ENABLE_DOWNLOAD_PROMPT=0"
    "npm_config_store_dir=$DEEPSEEK_SANDBOX_HOME/.pnpm-store"
    "GIT_AUTHOR_NAME=Claude Code"
    "GIT_AUTHOR_EMAIL=claude-code@example.com"
    "GIT_COMMITTER_NAME=Claude Code"
    "GIT_COMMITTER_EMAIL=claude-code@example.com"
  )
  for value in "${vars[@]}"; do
    name="${value%%=*}"
    printf '%s\n' --setenv "$name" "${value#*=}"
  done
}

# 隔離内のClaude Codeの`--settings`（フックは中継へ渡すだけ）
deepseek_sandbox_write_settings() {
  local path="$1"
  # **隔離内が書けるディレクトリ。** 残っているものはシンボリックリンクかもしれないので、消してから作る
  rm -rf -- "$path"
  cat >"$path" <<'JSON'
{
  "autoMemoryEnabled": false,
  "hooks": {
    "SessionStart": [{ "hooks": [{ "type": "command", "command": "ids hook" }] }],
    "Stop": [{ "hooks": [{ "type": "command", "command": "ids hook" }] }],
    "PreToolUse": [{ "matcher": "Bash", "hooks": [{ "type": "command", "command": "ids hook" }] }],
    "PostToolUse": [{ "hooks": [{ "type": "command", "command": "ids hook" }] }]
  }
}
JSON
}

# 隔離内のClaude Codeの起動引数（1行に1つ）。**権限の確認は出さない**（境界は隔離のほう）
deepseek_sandbox_claude_args() {
  printf '%s\n' \
    --permission-mode dontAsk \
    --allowedTools "Bash,Read,Edit,Write,NotebookEdit,Grep,Glob,Task,Agent,TodoWrite" \
    --disallowedTools "WebFetch,WebSearch,AskUserQuestion,EnterPlanMode,Bash(pkill:*),Bash(killall:*)" \
    --strict-mcp-config \
    --settings "$DEEPSEEK_SANDBOX_CONFIG/settings.json"
}
