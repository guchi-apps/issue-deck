#!/usr/bin/env bash
# `claude -p`の代わりに呼ぶ、DeepSeekで動かすための隔離したClaude Code CLI（#6290。docs/deepseek.md）。
# レビューのランナーが`claude-credit-run.sh`の代わりに呼ぶ。引数・標準入出力・終了コードは`claude`と同じ。
#
# 環境変数（呼び出し元が`scripts/lib/deepseek-review.sh`の`deepseek_review_prepare`で用意する）:
#   ISSUE_DECK_DEEPSEEK_MODEL     deepseek-v4-pro / deepseek-flash
#   ISSUE_DECK_DEEPSEEK_KEY_FILE  DeepSeekのAPIキーを書いたファイル（chmod 600）
#   ISSUE_DECK_DEEPSEEK_BASE_URL  接続先（既定 https://api.deepseek.com/anthropic。テストで捕捉サーバーへ向ける）
#
# **何を送らないかは、この1か所で決める。** 呼び出し元の引数は信用せず、決めた形へ組み直す。
#
# - `claude-credit-run.sh`を通さない。あちらはAnthropicのクレジット用キーを`ANTHROPIC_API_KEY`へ入れ、
#   失敗時はサブスク枠でやり直すので、接続先がDeepSeekのままだとそのキーがDeepSeekへ渡る
# - `env -i`で起動し、OAuthトークン・Anthropicのキー・GitHubのトークンなどの環境変数を引き継がない
# - `--bare`（CLAUDE.mdの自動読み込み・自動メモリ・フック・プラグインを切る）、空の`CLAUDE_CONFIG_DIR`
#   （個人設定・スキル・メモリ・認証情報を読まない）、`--strict-mcp-config`（MCPを読まない）
# - `--add-dir`（共有知識など）・`--model`・許可ツールの指定は捨てる。許可するのは作業フォルダ内の
#   読み取りと、引数を検証する`deepseek-read-git.sh`（grep・ls-files・log・show）だけ。`git`そのものは
#   持たせない（`git grep -O`はコマンドを実行し、`--output`はファイルを書ける）。`gh`（URL指定で他の
#   リポジトリへ届く）・`cat`等（どこでも読める）も持たせない
# - 対象リポジトリ（作業フォルダ）の`CLAUDE.md`は公開ファイルなので、`--append-system-prompt-file`で明示的に渡す
#   （`--bare`ではGrep・Globが無いので、`deepseek-read-git.sh`への読み替えも同じファイルで伝える）
#
# 通すのは`-p`・`--max-turns`・`--effort`・`--output-format`・`--max-budget-usd`・`--verbose`だけ。
# それ以外の引数は捨てて警告する（知らない引数で隔離を緩めない）。
set -uo pipefail

MODEL="${ISSUE_DECK_DEEPSEEK_MODEL:-}"
KEY_FILE="${ISSUE_DECK_DEEPSEEK_KEY_FILE:-}"
BASE_URL="${ISSUE_DECK_DEEPSEEK_BASE_URL:-https://api.deepseek.com/anthropic}"
CLAUDE_BIN="${ISSUE_DECK_DEEPSEEK_CLAUDE_BIN:-$(command -v claude || true)}"

if [[ ! "$MODEL" =~ ^deepseek-(v4-pro|flash)$ ]]; then
  echo "Error: DeepSeekのモデルが不正です: ${MODEL:-（未指定）}" >&2
  exit 2
fi
if [[ -z "$KEY_FILE" || ! -s "$KEY_FILE" ]]; then
  echo "Error: DeepSeekのAPIキーのファイルがありません。" >&2
  exit 2
fi
if [[ -z "$CLAUDE_BIN" ]]; then
  echo "Error: claude コマンドが見つかりません。" >&2
  exit 2
fi

args=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    -p | --print | --verbose) args+=("$1"); shift ;;
    --max-turns | --effort | --output-format | --max-budget-usd)
      [[ $# -ge 2 ]] && args+=("$1" "$2")
      shift 2
      ;;
    --max-turns=* | --effort=* | --output-format=* | --max-budget-usd=*) args+=("$1"); shift ;;
    # 値を1つ取るもの。捨てる
    --model | --append-system-prompt | --append-system-prompt-file | --system-prompt | --system-prompt-file | \
      --settings | --permission-mode | --mcp-config | --json-schema | --session-id | --resume)
      echo "警告: DeepSeekの実行では $1 を使いません。" >&2
      shift 2
      ;;
    # 値を複数取るもの（次の`-`始まりまで）。捨てる
    --add-dir | --allowedTools | --allowed-tools | --disallowedTools | --disallowed-tools)
      [[ "$1" == --add-dir ]] && echo "警告: DeepSeekの実行では --add-dir を使いません（共有知識などを送らない）。" >&2
      shift
      while [[ $# -gt 0 && "$1" != -* ]]; do shift; done
      ;;
    *)
      echo "警告: DeepSeekの実行では引数 $1 を使いません。" >&2
      shift
      ;;
  esac
done

READ_GIT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/deepseek-read-git.sh"
ALLOWED_TOOLS=(
  "Read(./**)" "Grep(./**)" "Glob(./**)"
  "Bash(bash $READ_GIT:*)"
)
# 許可していないものは`-p`では拒否されるが、作業フォルダの外にある機微な場所は明示的にも塞ぐ
DISALLOWED_TOOLS=(
  Task Agent WebFetch WebSearch Edit Write NotebookEdit
  "Bash(git:*)" "Bash(git diff:*)" "Bash(gh:*)"
  "Read(**/.env*)" "Read(~/.claude/**)" "Read(~/.config/**)" "Read(~/.ssh/**)" "Read(~/.codex/**)" "Read(~/.local/**)"
  "Read(~/apps/_docs/**)" "Read(//etc/**)"
)

# 鍵・設定は`~/.local/state`の下に置く（上で読めないようにしてある。作業フォルダが`/tmp`配下の全体レビューでも届かない）
STATE_DIR="${ISSUE_DECK_DEEPSEEK_STATE_DIR:-$HOME/.local/state/issue-deck/deepseek}"
mkdir -p "$STATE_DIR" && chmod 700 "$STATE_DIR" || exit 2
config_dir="$(mktemp -d "$STATE_DIR/config.XXXXXX")" || exit 2
# 使用量の集計（#6334）に使う回だけ、消す前に転記をいつもの置き場へ移す。失敗しても本体の結果は変えない
keep_transcript() {
  [[ "${ISSUE_DECK_DEEPSEEK_KEEP_TRANSCRIPT:-}" == 1 && -d "$config_dir/projects" ]] || return 0
  local dest="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects"
  mkdir -p "$dest" && cp -R "$config_dir/projects/." "$dest/" 2>/dev/null || true
}
trap 'keep_transcript; rm -rf "$config_dir"' EXIT
chmod 700 "$config_dir"

# 道具の読み替え（`--bare`ではGrep・Globが無い）と、対象リポジトリのCLAUDE.md（公開ファイル）を1つにして渡す
system_file="$config_dir/system.md"
{
  printf '%s\n' "## この実行で使える道具" \
    "- ファイルを読むのは Read（作業フォルダの中だけ）。検索は \`bash $READ_GIT grep <パターン> -- <パス>\`、ファイルの一覧は \`bash $READ_GIT ls-files\`、履歴・差分は \`bash $READ_GIT log -p\`・\`bash $READ_GIT show <rev>\` を使う。" \
    "- Grep・Glob・gh・cat・git と、作業フォルダの外のファイルは使えない。読めなかったものは推測で埋めず、確認できなかったと書く。"
  if [[ -f ./CLAUDE.md ]]; then
    printf '\n## このリポジトリのCLAUDE.md\n\n'
    cat ./CLAUDE.md
  fi
} >"$system_file"
extra=(--append-system-prompt-file "$system_file")

env -i \
  PATH="$PATH" HOME="$HOME" LANG="${LANG:-C.UTF-8}" TERM="${TERM:-dumb}" TMPDIR="${TMPDIR:-/tmp}" \
  CLAUDE_CONFIG_DIR="$config_dir" \
  ANTHROPIC_BASE_URL="$BASE_URL" \
  ANTHROPIC_API_KEY="$(<"$KEY_FILE")" \
  ANTHROPIC_MODEL="$MODEL" \
  ANTHROPIC_DEFAULT_OPUS_MODEL="$MODEL" \
  ANTHROPIC_DEFAULT_SONNET_MODEL="$MODEL" \
  ANTHROPIC_DEFAULT_HAIKU_MODEL="deepseek-flash" \
  CLAUDE_CODE_SUBAGENT_MODEL="$MODEL" \
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 \
  DISABLE_TELEMETRY=1 DISABLE_ERROR_REPORTING=1 DISABLE_AUTOUPDATER=1 \
  CLAUDE_CODE_MAX_RETRIES="${CLAUDE_CODE_MAX_RETRIES:-}" \
  "$CLAUDE_BIN" --bare --strict-mcp-config --model "$MODEL" \
  --allowedTools "${ALLOWED_TOOLS[@]}" --disallowedTools "${DISALLOWED_TOOLS[@]}" \
  ${extra[@]+"${extra[@]}"} ${args[@]+"${args[@]}"}
