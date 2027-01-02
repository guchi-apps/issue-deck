#!/usr/bin/env bash
# Issue専用worktreeの開発サーバー（pnpm dev）をバックグラウンドで自動起動したうえで、
# エージェントCLI（既定はClaude Code。#2377でCodex CLIも選べる）のセッションを
# フォアグラウンドで実行するラッパー。
# セッション終了時（正常終了・ターミナルclose・kill等）にtrapで開発サーバーも自動停止する。
# trapを通れない経路（SIGKILL・ホストの再起動）で残った分は、scripts/reap-dev-servers.sh が
# 別途回収する（#1223）。**このtrapが唯一の後始末ではない。**
#
# 使い方:
#   scripts/run-issue-session.sh <issue番号> <devポート> <プロンプトファイルパス>
#
# 呼び出し元（start-issue.sh・generic-start-issue.sh）が事前に対象worktreeディレクトリへ
# cdしている前提で、カレントディレクトリを基準に開発サーバーを起動する。
#
# 環境変数:
#   ISSUE_DECK_DEV_SERVER=0     開発サーバーを起動しない（既定は起動する）
#   ISSUE_DECK_DEV_COMMAND      開発サーバーの起動コマンド（既定は `pnpm dev`）
#   ISSUE_DECK_CLAUDE_RESUME=0  前回の会話を引き継がず、新しい会話で始める
#                                （Claude Code・Codex共通。#1541・#2520。既定は引き継ぐ）
#                                ※手作業セッション（ISSUE_DECK_SESSION_KIND=manual-step）は`--continue`
#                                  ではなく、`SessionStart`フックが控えたsessionIdで`--resume`する（#4231）
#   ISSUE_DECK_AGENT=codex      Claude Codeではなく Codex CLI を起こす（#2377。既定は claude）
#
# **Codexで起こした場合、Claude Code側の連携の一部は効かない**（Remote Control・Plan modeの
# 承認など）。何が揃わないかは docs/multi-agent/codex.md を参照。
# 開発サーバー・tailnetへの公開・セッションの開始／終了報告・状態ファイルはこのスクリプトが
# 持っている処理なので、どちらのエージェントでも同じように動く。
#
# **汎用ランチャー経由（#1224）では既定で起動しない。** サブPCの実効RAMは13Giで、リポジトリ数
# ぶんのdevサーバーを常駐させる前提が置けない（#1523。根拠はCPUではなくメモリなので、6C/12Tへの
# 載せ替えでも変わらない・#1791）。必要なセッションだけ中で起動する。
#
# セッションには `--name "<リポジトリ名> #<Issue番号>"` を付ける。Claude Codeはこの名前を
# ターミナルのタイトル（OSC 0）にも出すため、タブを複数開いてもどのリポジトリのどのIssueを
# 見ているかが分かる（#1105）。付けない場合は会話内容から自動命名された名前が出るため、
# タブからIssueを特定できない。
#
# セッションへ最初に渡すプロンプトは、プロンプトファイルの中身そのものではなく「そのファイルを
# 読んで着手せよ」という1行にする（#1105）。届かなかった場合に1行を貼り直すだけで復帰できる。

set -euo pipefail
set -m

if [[ $# -ne 3 ]]; then
  echo "Usage: scripts/run-issue-session.sh <issue番号> <devポート> <プロンプトファイルパス>" >&2
  exit 1
fi

ISSUE_NUMBER="$1"
DEV_PORT="$2"
PROMPT_FILE="$3"

# フック用スクリプトをこのファイルからの相対で解決する。呼び出し元がworktreeへcdしている前提の
# スクリプトなので、カレントディレクトリ基準では自分のscripts/を指せない。
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# 開発サーバーの止め方は回収スクリプト（scripts/reap-dev-servers.sh）と共有する（#1223）。
# shellcheck source=scripts/lib/dev-server.sh
source "$SCRIPT_DIR/lib/dev-server.sh"
# セッションの状態ファイル（#1256）。回収スクリプト（scripts/reap-sessions.sh）と共有する。
# shellcheck source=scripts/lib/session-state.sh
source "$SCRIPT_DIR/lib/session-state.sh"
# 開発サーバーをtailnetへ出す（#1265）。回収スクリプトと共有する。
# shellcheck source=scripts/lib/tailscale-serve.sh
source "$SCRIPT_DIR/lib/tailscale-serve.sh"
# セッションの出力言語（#1395）。レビューセッション（scripts/start-reviewer.sh）と共有する。
# shellcheck source=scripts/lib/agent-language.sh
source "$SCRIPT_DIR/lib/agent-language.sh"
# PRを人の指示で作るリポジトリの判定（#3752）。判定の正は scripts/lib/pr-policy.sh だけ。
# shellcheck source=scripts/lib/pr-policy.sh
source "$SCRIPT_DIR/lib/pr-policy.sh"
# キックオフ文面へ差し込む概要・オプション・開発環境（#1559）。
# shellcheck source=scripts/lib/kickoff-prompt.sh
source "$SCRIPT_DIR/lib/kickoff-prompt.sh"
# 本体の作業ツリーの scripts/ が古いままになっていないかの警告（#1274）。
# shellcheck source=scripts/lib/launcher-scripts-sync.sh
source "$SCRIPT_DIR/lib/launcher-scripts-sync.sh"

# shellcheck source=scripts/lib/claude-retries.sh
source "$SCRIPT_DIR/lib/claude-retries.sh"

# 起こすエージェントCLIの種別（#2377）。
# shellcheck source=scripts/lib/agent-cli.sh
source "$SCRIPT_DIR/lib/agent-cli.sh"

# auto modeへ渡す許可規則（#2762）。レビューセッション（scripts/start-reviewer.sh）と共有する。
# shellcheck source=scripts/lib/claude-trust.sh
source "$SCRIPT_DIR/lib/claude-trust.sh"

# shellcheck source=scripts/lib/agent-allowed-tools.sh
source "$SCRIPT_DIR/lib/agent-allowed-tools.sh"

# shellcheck source=scripts/lib/deepseek-session.sh
source "$SCRIPT_DIR/lib/deepseek-session.sh"
# shellcheck source=scripts/lib/deepseek-sandbox.sh
source "$SCRIPT_DIR/lib/deepseek-sandbox.sh"

# **不正な値はここで止める。** 起動直前まで進んでから落ちると、開発サーバーだけが立った状態で
# セッションが無いという分かりにくい形になる。
agent_cli_resolve_kind "${ISSUE_DECK_AGENT:-}" || exit 1
AGENT_KIND="$AGENT_CLI_KIND"
# フックと`submit-plan.sh`はこの語をそのまま読むので、解決後の形（小文字・指定なしは`claude`）で渡す
export ISSUE_DECK_AGENT="$AGENT_KIND"
# `agent-own-branch.sh`（#6893）や`issue-artifact.sh`が担当Issueを確かめられるよう全エージェントへ渡す
export ISSUE_DECK_ISSUE_NUMBER="$ISSUE_NUMBER"
AGENT_COMMAND="$(agent_cli_command_name "$AGENT_KIND")"
AGENT_DISPLAY_NAME="$(agent_cli_display_name "$AGENT_KIND")"

# DeepSeekのモデルで起動するか（#6289。docs/deepseek.md）。**空でなければ`bwrap`の隔離内で起動する**
# （#6783。`lib/deepseek-sandbox.sh`。後ろの「DeepSeekの隔離起動」で起動して終える）。
# 受け付けるのは「実装を開始」と予約から起こす実装セッションだけ（画面・APIも同じ範囲に絞っている）
DEEPSEEK_MODEL=""
if [[ "$AGENT_KIND" == "claude" ]] && deepseek_session_is_model "${ISSUE_DECK_CLAUDE_MODEL:-}"; then
  if [[ "${ISSUE_DECK_SESSION_KIND:-implementation}" != "implementation" ]]; then
    echo "Error: #$ISSUE_NUMBER: DeepSeekのモデル（$ISSUE_DECK_CLAUDE_MODEL）は実装セッションでだけ使えます。" >&2
    exit 1
  fi
  DEEPSEEK_MODEL="$ISSUE_DECK_CLAUDE_MODEL"
fi

# start-issue.sh・generic-start-issue.sh も同じ警告を出しているが、そちらは呼び出し元プロセスの
# 標準出力に出るだけで、tmux経由（`tmux new-session -d`）で起動した場合はそのまま誰にも見られずに
# 消える。新しいtmuxのpaneは呼び出し元とは別のptyで、直後にこのスクリプトの出力だけが流れ込む
# ため、呼び出し元の警告を引き継がない。サブPCのpollerが起動する経路（無人）ではなおさら、
# 呼び出し元の標準出力はjournalctlにしか残らずtmuxをattachしたユーザーからは見えない。ここでも
# 同じ警告を出し、実際にユーザーが見る画面（tmuxのpane）に確実に載せる（#1426）。
#
# **同期コピー（#1438）から起動された場合、自分の置き場所は本体の作業ツリーではない。**
# 判定する相手を見失わないよう、本体の作業ツリーの場所は呼び出し元が
# `ISSUE_DECK_LAUNCHER_ROOT`で渡してくる（渡って来なければ従来どおり自分の親を見る）。
ISSUE_DECK_ROOT="${ISSUE_DECK_LAUNCHER_ROOT:-$(dirname "$SCRIPT_DIR")}"
if [[ -n "${ISSUE_DECK_LAUNCHER_SCRIPTS_SHA:-}" ]]; then
  echo "#$ISSUE_NUMBER: 情報: このセッションのスクリプトとフックは ${LAUNCHER_SYNC_REF} の同期コピー（${ISSUE_DECK_LAUNCHER_SCRIPTS_SHA:0:7}）から実行しています（#1438）。"
fi
warn_launcher_scripts_stale "$ISSUE_DECK_ROOT"

# tmuxのセッション名。セッションの状態ファイルのキーになる（#1256）。
# **tmuxの外で起動した場合は空。** そのときは状態ファイルを書かず、自動回収の対象にもしない
# （回収は`tmux kill-session`で行うため、tmuxの外のセッションには手が届かない）。
TMUX_SESSION_NAME=""
if [[ -n "${TMUX:-}" ]]; then
  TMUX_SESSION_NAME="$(tmux display-message -p '#S' 2>/dev/null || true)"
fi
# `submit-plan.sh`のようにCodexが実行する子プロセスも、状態ファイルのキーをこの値で特定する。
# `$TMUX`を子プロセスごとに解釈し直すと、tmux外からの実行と区別できず、計画判断後の継続を
# 誤ったセッションへ送る余地が生まれるため、ランチャーが得た値だけを明示して引き継ぐ。
export ISSUE_DECK_TMUX_SESSION="$TMUX_SESSION_NAME"

WORKTREE_BASE="${ISSUE_DECK_WORKTREE_BASE:-$HOME/apps/issue-deck-worktrees}"
DEV_SERVER_DIR="$WORKTREE_BASE/.dev-servers"
DEV_LOG="$DEV_SERVER_DIR/issue-$ISSUE_NUMBER.log"
DEV_PID_FILE="$DEV_SERVER_DIR/issue-$ISSUE_NUMBER.pid"

DEV_SERVER_ENABLED="${ISSUE_DECK_DEV_SERVER:-1}"
DEV_COMMAND="${ISSUE_DECK_DEV_COMMAND:-pnpm dev}"

# **ポートは環境変数で渡す（#2464）。** それまでの受け渡しはenvファイル（worktreeの
# `.env.local` / `.env`へ`PORT=<採番したポート>`を書く）だけで、**本体チェックアウトに
# envファイルが無いリポジトリでは1文字も書かれなかった**（`supply_env_files`は本体に無ければ
# 何もしない）。その結果、案内するポートと実際の待ち受け（多くはリポジトリ側の既定＝3000）が
# 食い違い、画面のURLでは開けない状態になっていた（guchi-apps/dayspanの確認環境で発生）。
#
# envファイルへの書き込みは呼び出し元（start-issue.sh・generic-start-issue.sh）に残す。
# **envファイルを持つリポジトリではそちらが勝つ**（`scripts/dev.sh`が`set -a; source .env.local`
# で読むため）が、書かれている値は同じポートなので結果は変わらない。
#
# ここでexportしておくと、**エージェントが画面確認のために手で起こし直す`pnpm dev`にも効く**
# （このプロセスの子としてエージェントCLIが動くため）。案内している起こし直しのコマンドに
# ポートの指定が無いのは、この経路で渡ることを前提にしている。
export PORT="$DEV_PORT"

mkdir -p "$DEV_SERVER_DIR"

# 前回のセッションがタブの強制終了などでtrapを通らずに終わると、開発サーバーが残ったまま
# ポートを掴んでいることがある。再開時（#1076）にpnpm devが起動できなくなるため先に止める。
#
# **PIDファイルのPIDが再利用されている場合は触らない**（#1223）。ここはプロセスグループごと
# killする箇所なので、PIDファイルが指す相手が本当にこのworktreeの開発サーバーかを確かめる。
if [[ -f "$DEV_PID_FILE" ]]; then
  STALE_PID="$(cat "$DEV_PID_FILE" 2>/dev/null || true)"
  if dev_server_pid_matches "$STALE_PID" "$PWD"; then
    echo "#$ISSUE_NUMBER: 前回の開発サーバー（PID $STALE_PID）が残っているため停止します..."
    dev_server_log_event "$DEV_LOG" "セッションの再開に伴い、前回の開発サーバー（PID $STALE_PID）を停止します。"
    dev_server_stop_group "$STALE_PID" ||
      echo "警告: #$ISSUE_NUMBER: 前回の開発サーバー（PID $STALE_PID）を停止できませんでした。ポート $DEV_PORT が空かないかもしれません。" >&2
  elif [[ -n "$STALE_PID" ]] && kill -0 "$STALE_PID" 2>/dev/null; then
    # 生きてはいるが別人。無関係なプロセスグループを撃つほうが危ないので触らない。
    echo "#$ISSUE_NUMBER: 情報: PIDファイルのPID（$STALE_PID）はこのworktreeの開発サーバーではないため、停止しません。" >&2
  fi
  rm -f "$DEV_PID_FILE"
fi

# PIDファイルを持たない残骸も同じ理由で先に止める（#1524）。前回のセッション中に実装エージェントが
# 手で起こし直した`pnpm dev`はPIDファイルに載らないため、上の判定では見つからない。掴んだままの
# ポートを空けないと、この後の`pnpm dev`が`EADDRINUSE`で起動できない。
#
# **自分で開発サーバーを起こさない設定のときは触らない。** ポートを空ける必要が無いうえ、
# その場合に走っているのは人が意図して立てたものである可能性が高い（後始末の`cleanup`側は
# セッションの終わりなのでこの限りではなく、経路によらず止める）。
if [[ "$DEV_SERVER_ENABLED" != "0" ]]; then
  dev_server_stop_by_port "$DEV_PORT" "$PWD" "$DEV_LOG" "セッションの再開" ||
    echo "警告: #$ISSUE_NUMBER: ポート $DEV_PORT を掴んでいた開発サーバーを停止できませんでした。" >&2
fi

DEV_PGID=""
PREVIEW_URL=""
# 開発サーバーを起動したか（#1559）。キックオフ文面の「開発環境」の書き方を分ける
DEV_SERVER_STARTED=0

# issue-deckへ報告するための設定値を1つ読む。**環境変数が優先で、無ければ`dispatch.env`。**
# pollerは`set -a`付きでこのファイルをsourceしてから起動するため、poller経由のセッションでは
# 環境変数側に載っている。手元のターミナルから直接起動した場合はファイルから読む。
# 見つからなければ空を返し、呼び出し側が「報告しない」を選ぶ。
dispatch_env_value() {
  local name="$1"
  local env_file="${ISSUE_DECK_DISPATCH_ENV:-$HOME/.config/issue-deck/dispatch.env}"
  # 鍵はファイルを優先する（#6631）。tmuxサーバー経由で、差し替える前の値が環境変数に残ることがある
  if [[ -n "${!name:-}" ]] && [[ "$name" != DISPATCH_SECRET || ! -f "$env_file" ]]; then
    printf '%s' "${!name}"
    return 0
  fi
  [[ -f "$env_file" ]] || return 0
  # shellcheck disable=SC1090
  (source "$env_file" >/dev/null 2>&1; printf '%s' "${!name:-}")
}

# issue-deckへ報告するときの`owner/repo`。remoteのURLから導く。
#
# **cwdがgitリポジトリでない場合は呼び出し元が渡した`ISSUE_DECK_REPO_SLUG`を使う**（#1454）。
# 手作業セッションのcwdはどのリポジトリでもない作業ディレクトリでありうるので、remoteからは何も
# 取れない。フォールバックが無いと呼び出し側が一律に「報告しない」を選び、受付コメント
# （#1119）がIssueへ1件も出ないまま黙って終わる（横断質問セッション〈#5051で撤去〉で起きた。#1530）。
#
# どちらも取れなければ空を返し、呼び出し側が「報告しない」を選ぶ。
current_repo_slug() {
  local slug
  slug="$(git config --get remote.origin.url 2>/dev/null |
    sed -E 's#^git@[^:]+:##; s#^https?://[^/]+/##; s#\.git$##' || true)"
  printf '%s' "${slug:-${ISSUE_DECK_REPO_SLUG:-}}"
}

# 報告に載せるホスト名。**pollerの決め方（`DISPATCH_HOST_NAME`→`hostname -s`）と揃える。**
# ずれると照合が外れて黙って0件になる。
dispatch_host_name() {
  local host_name
  host_name="$(dispatch_env_value DISPATCH_HOST_NAME)"
  [[ -n "$host_name" ]] || host_name="$(hostname -s 2>/dev/null || true)"
  printf '%s' "$host_name"
}

# 受付コメントへ載せるモデルを解決する。**Codexは起動引数、Claude Codeは設定APIを優先する。**
# `auto`はCLI側の選択に委ねる値なので、コメントでは「CLIの既定」と表示する。
# 取得できなくても受付コメント自体は投稿するため、空を返して安全な表示へ倒す。
session_agent_model() {
  local model app_base_url response
  case "$AGENT_KIND" in
    gemini)
      printf '%s' "${ISSUE_DECK_GEMINI_MODEL:-}"
      return 0
      ;;
    codex)
      printf '%s' "${ISSUE_DECK_CODEX_MODEL:-}"
      return 0
      ;;
    claude) ;;
    *) return 0 ;;
  esac

  model="$(dispatch_env_value ISSUE_DECK_CLAUDE_MODEL)"
  if [[ -n "$model" ]]; then
    printf '%s' "$model"
    return 0
  fi

  app_base_url="$(dispatch_env_value APP_BASE_URL)"
  [[ -n "$app_base_url" ]] || return 0
  response="$(curl -fsS --max-time 5 "${app_base_url%/}/api/settings/claude-model" 2>/dev/null || true)"
  model="$(printf '%s' "$response" | jq -r '.claudeModel // empty' 2>/dev/null || true)"
  case "$model" in
    auto|opus|sonnet|haiku) printf '%s' "$model" ;;
  esac
}

# 公開したURLをissue-deckの画面へ渡す（#1265）。**スマホから画面を見る唯一の出口**なので、
# ターミナルのログだけに出しても届かない。宛先と鍵はpollerと同じ`dispatch.env`から読む。
# 受け口は`session-notify.sh`と共有（`POST /api/dispatch/sessions/activity`）。
# **未設定でも失敗してもセッションは止めない。**
report_preview_url_to_issue_deck() {
  local preview_url="$1"

  local app_base_url dispatch_secret repo_slug body
  app_base_url="$(dispatch_env_value APP_BASE_URL)"
  dispatch_secret="$(dispatch_env_value DISPATCH_SECRET)"
  repo_slug="$(current_repo_slug)"
  [[ -n "$app_base_url" && -n "$dispatch_secret" && -n "$repo_slug" ]] || return 0

  body="$(PREVIEW_URL="$preview_url" REPO_SLUG="$repo_slug" ISSUE_NUMBER="$ISSUE_NUMBER" python3 -c '
import json, os
print(json.dumps({
    "repository": os.environ["REPO_SLUG"],
    "issue": int(os.environ["ISSUE_NUMBER"]),
    "previewUrl": os.environ["PREVIEW_URL"],
}))' 2>/dev/null || true)"
  [[ -n "$body" ]] || return 0

  curl -fsS --max-time 10 \
    -H "Content-Type: application/json" \
    -H "Authorization: Bearer $dispatch_secret" \
    -d "$body" \
    "${app_base_url%/}/api/dispatch/sessions/activity" >/dev/null 2>&1 ||
    echo "#$ISSUE_NUMBER: 情報: プレビューURLをissue-deckへ報告できませんでした（実装は続行します）。" >&2
}

# セッションが起動したことをIssueのコメントとして残す（#1119）。
#
# **GitHub Actionsの無人実行にはこれがある**（#75の受付コメント）。ローカルセッションには無く、
# 起動してからエージェントが最初の投稿をするまでIssueの画面には何も出ない。Actions UIに相当する
# 実行ログもサブPCには無いので、外からは「押したのに何も起きていない」と区別が付かない。
#
# **エージェントに任せず、起動スクリプトから投稿する**のもActions側と同じ理由。調査に時間が
# かかった場合や途中で行き詰まった場合に、「依頼を受け取ったこと」自体が伝わらなくなる。
#
# 投稿するのはissue-deck（GitHub App名義）で、ここは報告するだけ。**サブPCにGitHubの認証を
# 持たせない**ための一本化に倣う。tmuxの外で起動した場合はセッション名が無く、本文に載せる
# `tmux attach`の相手も無いので何もしない。
# **未設定でも失敗してもセッションは止めない。**
report_session_started_to_issue_deck() {
  [[ -n "$TMUX_SESSION_NAME" ]] || return 0

  local app_base_url dispatch_secret repo_slug host_name body
  app_base_url="$(dispatch_env_value APP_BASE_URL)"
  dispatch_secret="$(dispatch_env_value DISPATCH_SECRET)"
  repo_slug="$(current_repo_slug)"
  host_name="$(dispatch_host_name)"
  [[ -n "$app_base_url" && -n "$dispatch_secret" && -n "$repo_slug" && -n "$host_name" ]] || return 0

  body="$(REPO_SLUG="$repo_slug" ISSUE_NUMBER="$ISSUE_NUMBER" HOST_NAME="$host_name" \
    SESSION_NAME="$TMUX_SESSION_NAME" AGENT_KIND="$AGENT_KIND" AGENT_MODEL="$(session_agent_model)" python3 -c '
import json, os
print(json.dumps({
    "repository": os.environ["REPO_SLUG"],
    "issue": int(os.environ["ISSUE_NUMBER"]),
    "host": os.environ["HOST_NAME"],
    "tmuxSessionName": os.environ["SESSION_NAME"],
    "agent": os.environ["AGENT_KIND"],
    "model": os.environ["AGENT_MODEL"] or None,
}))' 2>/dev/null || true)"
  [[ -n "$body" ]] || return 0

  curl -fsS --max-time 10 \
    -H "Content-Type: application/json" \
    -H "Authorization: Bearer $dispatch_secret" \
    -d "$body" \
    "${app_base_url%/}/api/dispatch/sessions/started" >/dev/null 2>&1 ||
    echo "#$ISSUE_NUMBER: 情報: セッションの受付コメントをissue-deckへ報告できませんでした（実装は続行します）。" >&2
}

# セッションが畳まれたことをその場でissue-deckへ知らせる（#1321）。
#
# pollerも1巡ごとに全セッションを報告しているが、**そちらは実測で最大75秒遅れる**
# （`sleep`の60秒＋1巡の実処理の約14秒）。#1311で生きているセッションのあるIssueは起動を
# 押せなくしたため、その遅れがそのまま「畳んだのにまだ押せない」時間になっていた。
#
# **送るのは「このセッションは終わった」だけで、終了コードは送らない。** `tmux kill-session`では
# HUPでtrapに入るため、ここで拾える終了コードは異常終了かどうかを表さない。異常終了の判定
# （`FAILED`＝Issueコメント＋`00.check-user`の引き上げ）はpollerの担当のまま。
#
# tmuxの外で起動した場合はセッション名が無く、issue-deck側に照合する行も無いので何もしない。
# **報告できなくてもセッションの後始末は続ける**（次の巡回でpollerが拾う）。
report_session_ended_to_issue_deck() {
  [[ -n "$TMUX_SESSION_NAME" ]] || return 0

  local app_base_url dispatch_secret host_name body
  app_base_url="$(dispatch_env_value APP_BASE_URL)"
  dispatch_secret="$(dispatch_env_value DISPATCH_SECRET)"
  [[ -n "$app_base_url" && -n "$dispatch_secret" ]] || return 0

  host_name="$(dispatch_host_name)"
  [[ -n "$host_name" ]] || return 0

  body="$(HOST_NAME="$host_name" SESSION_NAME="$TMUX_SESSION_NAME" python3 -c '
import json, os
print(json.dumps({
    "host": os.environ["HOST_NAME"],
    "tmuxSessionName": os.environ["SESSION_NAME"],
}))' 2>/dev/null || true)"
  [[ -n "$body" ]] || return 0

  # **失敗しても何も出さない。** ここが動くのはペインが壊された後で、stdout/stderrは既に無い
  # ptyを指している（#1223）。書いても誰にも届かないうえ、EIOで返る。
  # 待ち時間も短くする。届かないホストで毎回10秒待つと、そのぶんセッションの終了が伸びる。
  curl -fsS --max-time 5 \
    -H "Content-Type: application/json" \
    -H "Authorization: Bearer $dispatch_secret" \
    -d "$body" \
    "${app_base_url%/}/api/dispatch/sessions/ended" >/dev/null 2>&1 || true
}

cleanup() {
  # **errexitを切ってから始める（#1223）。** cleanupはtmuxのペインが破棄された後にも呼ばれ、
  # そのときのstdoutは既に無いptyを指す。書き込みはEIOで失敗し、`set -e`のままだと最初の
  # echoでcleanupごと打ち切られる。**実際にこれで`kill`にも`rm`にも到達せず、開発サーバーが
  # 孤児として残っていた**（tmuxのkill-sessionでtrapは正しく発火しており、発火しないのではなく
  # 打ち切られていた。実測の詳細はdocs/multi-agent/local-quick-start.md）。
  set +e
  # DeepSeekの隔離起動（#6783）の中継を止める。転記の最後の写しもここで終わる
  if [[ -n "${DEEPSEEK_BROKER_PID:-}" ]]; then
    kill -TERM "$DEEPSEEK_BROKER_PID" 2>/dev/null
    wait "$DEEPSEEK_BROKER_PID" 2>/dev/null
    rm -rf "${DEEPSEEK_SOCKET_DIR:-/nonexistent}"
  fi
  # Antigravityの許可待ちの見張り（#6872）
  if [[ -n "${GEMINI_WATCH_PID:-}" ]]; then
    kill "$GEMINI_WATCH_PID" 2>/dev/null
    wait "$GEMINI_WATCH_PID" 2>/dev/null
  fi
  # HUPで入った後、シェルの終了時にEXITでもう一度入る。停止とログを二重に行わないよう自分を外す。
  trap - EXIT HUP TERM

  if [[ -n "$DEV_PGID" ]] && dev_server_pid_matches "$DEV_PGID" "$PWD"; then
    # **記録はptyではなくログファイルへ残す。** 無人実行では「なぜ開発サーバーが落ちているのか」が
    # ここにしか残らない。stdoutへも出すが、届かなくても止めない。
    dev_server_log_event "$DEV_LOG" "セッションの終了に伴い開発サーバー（プロセスグループ $DEV_PGID）を停止します。再び画面確認が必要になったら \`cd $PWD && $DEV_COMMAND\` で起こしてください。"
    echo "#$ISSUE_NUMBER: 開発サーバー（プロセスグループ $DEV_PGID）を停止しています..."
    dev_server_stop_group "$DEV_PGID"
  fi

  # **PIDファイルを消してよいのは、そのプロセスが本当に居なくなったときだけ**（#1524）。
  # 止めきれなかった相手のPIDファイルまで消すと、`reap-dev-servers.sh`はPIDファイルを
  # 走査するため、以降その孤児は誰の目にも留まらなくなる。
  if [[ -z "$DEV_PGID" ]] || ! kill -0 "$DEV_PGID" 2>/dev/null; then
    rm -f "$DEV_PID_FILE"
  fi

  # PIDファイルを持たない開発サーバーをポートから引いて止める（#1524）。
  #
  # **このセッションが起こした1本だけを止めても足りない。** 実装エージェントは画面確認のために
  # `cd <worktree> && pnpm dev` で起こし直してよいことになっており（プロンプトにそう書いてある）、
  # そうして起きた開発サーバーはPIDファイルを持たない。セッションを畳んでも誰も止めず、
  # PIDファイルを走査する`reap-dev-servers.sh`からも見えない。#1523でOOM Killerを起こした
  # 孤児9本はこの経路で溜まったものが含まれる。
  #
  # ポートは「ベース値 + Issue番号」で一意なので、そこから引ける。安全側の判定（cwdが対象の
  # worktreeか・開発サーバーに見えるか）は scripts/lib/dev-server.sh が持つ。
  dev_server_stop_by_port "$DEV_PORT" "$PWD" "$DEV_LOG" "セッションの終了"

  # tailnetへの公開（#1265）も撤去する。**セッションが落ちても設定だけ残る**ため、
  # ここで外し忘れると次に同じポートを使うセッションが古い相手へ繋がる。
  # trapを通れない経路で残った分は reap-dev-servers.sh が回収する。
  tailscale_serve_unpublish "$DEV_PORT"

  # セッションの状態ファイル（#1256）も片付ける。残すと、次に同じ名前で立ったセッションが
  # 前回の`Stop`を引き継いだように見え、起動直後に回収の条件を満たしてしまう。
  if [[ -n "$TMUX_SESSION_NAME" ]]; then
    session_state_remove "$TMUX_SESSION_NAME"
  fi

  # **画面への報告は後始末の最後に置く（#1321）。** ネットワークが死んでいるホストでは最大5秒
  # 待つため、先に置くとその間に強制終了された場合に開発サーバーが孤児として残る（#1223で
  # 実際に起きたのと同じ結果になる）。遅れるのは数秒で、消したいのは75秒のほう。
  report_session_ended_to_issue_deck
}
trap cleanup EXIT HUP TERM

# 前のセッションが残した入力欄の状態（#6846）を消す。DeepSeekの隔離起動はこの下で終わるため、
# その手前に置く（modを渡さない起動では、ファイルが無いことで画面の読み取りになる）。
unset ISSUE_DECK_INPUT_STATE_FILE
if [[ -n "$TMUX_SESSION_NAME" ]]; then
  session_state_clear_input "$TMUX_SESSION_NAME"
fi

# DeepSeekの隔離起動（#6783。docs/deepseek.md）。**ここで起動して終える。** 以降の処理（開発サーバー・
# 共有知識・許可規則・フック・会話の再開）は、利用者の権限で動くエージェント向けのもので、隔離内には持ち込まない。
if [[ -n "$DEEPSEEK_MODEL" ]]; then
  REPO_SLUG="$(current_repo_slug)"
  deepseek_refuse() {
    echo "Error: #$ISSUE_NUMBER: $1" >&2
    exit 1
  }
  [[ "${ISSUE_DECK_AGENT:-claude}" == "claude" ]] || deepseek_refuse "DeepSeekはClaude Codeで起動します。"
  deepseek_sandbox_available ||
    deepseek_refuse "このホストでは隔離（bwrap）を作れないため、DeepSeekでは起動しません。"
  [[ "$(git branch --show-current 2>/dev/null || true)" == "issue-$ISSUE_NUMBER" ]] ||
    deepseek_refuse "作業ツリーのブランチがissue-$ISSUE_NUMBERではありません。"
  # **起動直前にGitHubへ公開かどうかを確かめ直す**（画面・起動API・払い出しでも確かめているが、ここが最後の関門）
  deepseek_session_repository_is_public "$REPO_SLUG" ||
    deepseek_refuse "DeepSeekは公開リポジトリでだけ使えます（${REPO_SLUG:-リポジトリ不明}は非公開か、公開かどうかを確かめられませんでした）。"
  DEEPSEEK_KEY="$(deepseek_session_fetch_key "$REPO_SLUG")" ||
    deepseek_refuse "DeepSeekのAPIキーをissue-deckから受け取れませんでした（共有トークン DEEPSEEK_API_KEY の登録と dispatch.env を確かめてください）。"
  DEEPSEEK_CLAUDE_BINARY="$(deepseek_sandbox_claude_binary)" || deepseek_refuse "claudeコマンドがありません。"
  DEEPSEEK_NODE_DIR="$(deepseek_sandbox_node_dir)" || deepseek_refuse "nodeがありません。"

  REPO_NAME="${REPO_SLUG#*/}"
  SANDBOX_DIR="$(deepseek_sandbox_dir "$WORKTREE_BASE" "$REPO_NAME" "$ISSUE_NUMBER")"
  DEEPSEEK_SOCKET_DIR="$(mktemp -d "${TMPDIR:-/tmp}/ids-XXXXXX")"
  DEEPSEEK_PLAN_REQUIRED=0
  [[ ",$(kickoff_prompt_field "$PROMPT_FILE" "ラベル" | tr -d ' ')," != *",21.plan-required,"* ]] || DEEPSEEK_PLAN_REQUIRED=1
  DEEPSEEK_ARTIFACT_REQUIRED=0
  [[ ",$(kickoff_prompt_field "$PROMPT_FILE" "ラベル" | tr -d ' ')," != *",25.artifact-required,"* ]] || DEEPSEEK_ARTIFACT_REQUIRED=1

  export IDS_REPOSITORY="$REPO_SLUG" IDS_ISSUE="$ISSUE_NUMBER" IDS_WORKTREE="$PWD" IDS_SCRIPTS_DIR="$SCRIPT_DIR" \
    IDS_SANDBOX_DIR="$SANDBOX_DIR" IDS_SOCKET="$DEEPSEEK_SOCKET_DIR/broker.sock" IDS_PLAN_REQUIRED="$DEEPSEEK_PLAN_REQUIRED" IDS_ARTIFACT_REQUIRED="$DEEPSEEK_ARTIFACT_REQUIRED" \
    IDS_PROJECTS_DIR="${CLAUDE_PROJECTS_DIR:-${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects}"

  echo "#$ISSUE_NUMBER: DeepSeek（$DEEPSEEK_MODEL）の隔離環境を用意しています（$SANDBOX_DIR）..."
  python3 "$SCRIPT_DIR/deepseek-sandbox-broker.py" prepare || deepseek_refuse "隔離環境を用意できませんでした。"
  deepseek_sandbox_write_settings "$SANDBOX_DIR/claude/settings.json"

  # モデルのキーと点検の宛先は、中継のプロセスにだけ渡す（隔離内の環境は`--clearenv`で作り直す）
  IDS_MODEL_KEY="$DEEPSEEK_KEY" IDS_MODEL_BASE_URL="$DEEPSEEK_SESSION_BASE_URL" \
    APP_BASE_URL="$(dispatch_env_value APP_BASE_URL)" DISPATCH_SECRET="$(dispatch_env_value DISPATCH_SECRET)" \
    python3 "$SCRIPT_DIR/deepseek-sandbox-broker.py" serve </dev/null >>"$SANDBOX_DIR/host/broker.log" 2>&1 &
  DEEPSEEK_BROKER_PID=$!
  unset DEEPSEEK_KEY
  for _ in $(seq 1 100); do
    [[ -S "$IDS_SOCKET" ]] && break
    sleep 0.1
  done
  [[ -S "$IDS_SOCKET" ]] || deepseek_refuse "中継を起動できませんでした（$SANDBOX_DIR/host/broker.log）。"

  CLAUDE_EXTRA_ARGS=()
  append_language_system_prompt "#$ISSUE_NUMBER: "
  append_privacy_system_prompt "#$ISSUE_NUMBER: "
  pr_policy_is_manual "$REPO_SLUG" || append_pr_system_prompt "#$ISSUE_NUMBER: "
  while IFS= read -r arg; do CLAUDE_EXTRA_ARGS+=("$arg"); done < <(deepseek_sandbox_claude_args)

  BWRAP_ARGS=()
  while IFS= read -r arg; do BWRAP_ARGS+=("$arg"); done < <(
    deepseek_sandbox_bwrap_args "$SANDBOX_DIR" "$PWD" "$DEEPSEEK_SOCKET_DIR" \
      "$SCRIPT_DIR/deepseek-sandbox-client.py" "$DEEPSEEK_CLAUDE_BINARY" "$DEEPSEEK_NODE_DIR"
    deepseek_sandbox_env_args "$DEEPSEEK_MODEL" "$DEEPSEEK_SESSION_SMALL_MODEL" "$DEEPSEEK_NODE_DIR"
  )
  claude_export_max_retries
  [[ -z "${CLAUDE_CODE_MAX_RETRIES:-}" ]] || BWRAP_ARGS+=(--setenv CLAUDE_CODE_MAX_RETRIES "$CLAUDE_CODE_MAX_RETRIES")

  KICKOFF_PROMPT="Issue #$ISSUE_NUMBERの実装を開始してください。あなたへの指示は $DEEPSEEK_SANDBOX_PROMPT にあります。まずこのファイルを読み、確認を待たずにそのまま指示に従って着手してください。このIssueの作業そのものを Agent ツールのサブエージェントや fork へ委任せず、このセッションで行ってください。"
  if [[ "${ISSUE_DECK_CLAUDE_RESUME:-1}" != "0" ]]; then
    KICKOFF_PROMPT+=$'\n\n'"前のセッションの作業が残っていることがあります。会話は引き継いでいないので、着手する前に git status、git log origin/develop..HEAD、ids read を確認し、済んでいる作業はやり直さず残りを続けてください。"
  fi
  # 隔離cloneが残っていれば、過去の会話を再開しない指定でもpush済みの追加分がHEADに無いことがある
  KICKOFF_PROMPT+=$'\n\n'"着手する前に git log HEAD..origin/issue-$ISSUE_NUMBER を確認し、コミットがあれば先にマージしてください（担当ブランチがまだ無ければ不要です）。"

  if [[ -n "$TMUX_SESSION_NAME" ]]; then
    session_state_write_descriptor "$TMUX_SESSION_NAME" "$PWD" "$REPO_SLUG" "$ISSUE_NUMBER" \
      "${ISSUE_DECK_SESSION_REAPABLE:-0}" "implementation" "claude" ||
      echo "#$ISSUE_NUMBER: 情報: セッションの状態ファイルを書けなかったため、このセッションは自動回収の対象になりません。" >&2
  fi
  report_session_started_to_issue_deck
  [[ -z "$TMUX_SESSION_NAME" ]] || session_state_mark_starting "$TMUX_SESSION_NAME" || true

  echo "#$ISSUE_NUMBER: DeepSeek（$DEEPSEEK_MODEL）を隔離内で起動します。GitHubの認証・個人設定・メモリ・秘密値は持ち込みません。"
  DEEPSEEK_STATUS=0
  bwrap "${BWRAP_ARGS[@]}" -- /sandbox/bin/ids run -- /sandbox/bin/claude \
    "${CLAUDE_EXTRA_ARGS[@]}" --model "$DEEPSEEK_MODEL" ${ISSUE_DECK_EFFORT:+--effort "$ISSUE_DECK_EFFORT"} -- "$KICKOFF_PROMPT" || DEEPSEEK_STATUS=$?
  exit "$DEEPSEEK_STATUS"
fi

if [[ "$DEV_SERVER_ENABLED" == "0" ]]; then
  echo "#$ISSUE_NUMBER: 開発サーバーは起動しません（画面確認が必要になったら worktree で \`$DEV_COMMAND\` を実行してください。ポート $DEV_PORT は環境変数 PORT に設定済みです）。"
else
  # 開発サーバーの待ち受けを`127.0.0.1`へ閉じる（#1329・#1526）。理由は2つある。
  #
  # 1. **意図しない公開を作らない（#1526）。** `next dev`の既定は全インターフェースで、
  #    Tailscaleに参加しているホストではtailnet上の他端末からそのまま到達できてしまう。
  # 2. `tailscale serve`は公開したポートを自ノードのtailnetアドレスで実際にlistenするため、
  #    `::`を要求する`next dev`とは同じポートで両立しない。「devサーバー→serve」の順なら初回だけは
  #    成功するが、**devサーバーだけが回収（#1223）された後は`EADDRINUSE`で起こし直せない。**
  #    先に閉じておけば順序に依存しなくなる。
  #
  # **`tailscale serve`が使えるかで分けない（#1526）。** 以前は使えるホストのときだけ閉じていたが、
  # 1.の理由は使えないホストにも等しく当てはまる。ここを無条件にしておくと、**#1329より前に
  # 作られたworktree（自前の`scripts/dev.sh`に閉じる判定を持たない）でも、この経路からの起動は
  # 閉じる**（`ISSUE_DECK_DEV_HOST`自体は#1178から解釈されるため）。
  #
  # **serveを張るのは後のまま。** 先に張ると、この変数を見ない他リポジトリの開発サーバー
  # （汎用ランチャー・#1224）が起動できなくなる。あちらは従来どおり「devサーバー→serve」の順で、
  # 待ち受けもそのリポジトリの既定のまま。
  #
  # 明示指定があればそちらを尊重する。`dev.sh`は同じ既定を単独でも持つため（手で`pnpm dev`を
  # 叩き直す経路のため）、ここが渡らなくても結果は同じになる。
  : "${ISSUE_DECK_DEV_HOST:=127.0.0.1}"
  export ISSUE_DECK_DEV_HOST

  echo "#$ISSUE_NUMBER: 開発サーバーをポート $DEV_PORT でバックグラウンド起動しています（ログ: $DEV_LOG）..."
  # stdinを/dev/nullにするのは必須（#1094）。set -m によりこのジョブはバックグラウンドの
  # プロセスグループになるため、配下のプロセスが端末（tty）から読もうとするとカーネルが
  # SIGTTINを送り、プロセスグループごと停止（ps上は T）して誰も再開しない。
  # 実際にsetup-lan-access.shが起動するpowershell.exeがこれを踏み、devサーバーが
  # 起動しないまま止まっていた。出力はログへ逃がしていたが、stdinがttyのままだった。
  #
  # **リダイレクトは`>`ではなく`>>`（O_APPEND）で開く（#1679）。** このログには開発サーバー自身の
  # 出力と、停止理由を書く`dev_server_log_event`（`>>`で開く）の行が同居する。`>`で開いたfdは
  # 自分のオフセットを持つため、回収側が末尾へ理由を追記した直後に、死にゆく開発サーバーが最後の
  # 出力（`ELIFECYCLE`など）を**自分のオフセット位置＝理由の行より手前**へ書き、理由の行を
  # 上から潰す。実際に`.dev-servers/issue-1523.log`でマルチバイト文字の途中から壊れた行が残った。
  # 両者をO_APPENDに揃えると、書き込みのたびに末尾へ位置づけられるのでこの競合が起きない。
  #
  # **起動時にログを切り詰めない。** 切り詰めると、この直前に書かれた「セッションの再開に伴い、
  # 前回の開発サーバーを停止します」（上部の再開処理・`dev_server_stop_by_port`）が消える。
  # 消えて困るのがまさにこの理由の行なので、伸びるのを受け入れて残す側に倒す。
  $DEV_COMMAND </dev/null >>"$DEV_LOG" 2>&1 &
  DEV_PID=$!
  # set -m によりバックグラウンドジョブは新しいプロセスグループを持ち、そのPGIDは先頭プロセスのPIDと一致する。
  DEV_PGID="$DEV_PID"
  DEV_SERVER_STARTED=1
  echo "$DEV_PID" >"$DEV_PID_FILE"

  # **指定したポートを本当に掴んだかを確かめてから先へ進む（#2464）。** 対象リポジトリの
  # `dev`スクリプトが`PORT`を見ない場合、開発サーバーは起動するのに待ち受けは別のポート
  # （多くは既定の3000）になる。掴めていないまま次のserveを張ると、**転送先に誰も居ない
  # 公開**が残り（#1403の孤児serveと同じ形）、案内するURLだけが生きているように見える。
  if dev_server_wait_for_port "$DEV_PORT" "$PWD" 30 "$DEV_PID"; then
    DEV_PORT_TAKEN=1
  else
    DEV_PORT_TAKEN=0
    ACTUAL_PORTS="$(dev_server_listening_ports_for_worktree "$PWD" | tr '\n' ' ')"
    ACTUAL_PORTS="${ACTUAL_PORTS% }"
    # **掴めない理由がもう1つある**（#2470）。ブラウザがブロックするポート（`6566`・`10080`など）に
    # 当たったIssueのポートは繰り上がり、繰り上げ先は同じ帯の別Issueのポートと重なる。相手が先に
    # 起動していると、`PORT`は正しく渡っているのに掴めない。原因が違えば直し方も違うので分けて出す。
    PORT_OWNERS="$(dev_server_port_owner_worktrees "$DEV_PORT" "$PWD" | tr '\n' ' ')"
    PORT_OWNERS="${PORT_OWNERS% }"
    DEV_PORT_WARNING="#$ISSUE_NUMBER: 警告: 開発サーバーがポート $DEV_PORT を掴んでいません"
    if [[ -n "$PORT_OWNERS" ]]; then
      DEV_PORT_WARNING+="（別のworktreeが掴んでいます: $PORT_OWNERS"
      [[ -n "$ACTUAL_PORTS" ]] && DEV_PORT_WARNING+=" / このセッションの実際の待ち受け: $ACTUAL_PORTS"
      DEV_PORT_WARNING+="）。ブラウザがブロックするポートを繰り上げた結果、別Issueのポートと重なっている可能性があります（#2470）。"
    elif [[ -n "$ACTUAL_PORTS" ]]; then
      DEV_PORT_WARNING+="（実際の待ち受け: $ACTUAL_PORTS）。このリポジトリの dev スクリプトが環境変数 PORT を見ていない可能性があります。"
    else
      DEV_PORT_WARNING+="（待ち受けが1つも見つかりません）。起動に失敗しているかもしれません。ログを確認してください: $DEV_LOG"
    fi
    echo "$DEV_PORT_WARNING" >&2
    dev_server_log_event "$DEV_LOG" "$DEV_PORT_WARNING"
  fi

  # tailnetへ出す（#1265）。`tailscale serve`が`localhost:<ポート>`へプロキシする。
  # **待ち受けは上で`127.0.0.1`へ閉じてある**（#1329）。使えないホスト（メインPCのWSL等）では
  # 黙って何もしない（そのとき待ち受けも既定のままなので、tailnetからは直接見える）。
  #
  # **ポートを掴めていないときは張らない（#2464）。** 開けないURLをissue-deckの画面へ
  # 報告するより、公開が無いことを伝えるほうが原因に近い。
  if [[ "$DEV_PORT_TAKEN" -eq 1 ]]; then
    PREVIEW_URL="$(tailscale_serve_publish "$DEV_PORT" || true)"
  fi
  if [[ -n "$PREVIEW_URL" ]]; then
    echo "#$ISSUE_NUMBER: 開発サーバーをtailnetへ公開しました: $PREVIEW_URL"
    report_preview_url_to_issue_deck "$PREVIEW_URL"
  elif [[ "$DEV_PORT_TAKEN" -eq 0 ]]; then
    echo "#$ISSUE_NUMBER: 情報: ポート $DEV_PORT に待ち受けが無いため、tailnetへの公開は行いません。"
  else
    echo "#$ISSUE_NUMBER: 情報: tailnetへの公開は行いません（tailscale serveが使えないホストです）。"
  fi
fi

# 全アプリ共通の共有知識リポジトリ（guchi-apps/docs）をローカルにcloneしてある場合は、
# --add-dir でworktree外のそのディレクトリも参照できるようにする（docs/shared-knowledge.md
# 「8. Claude Codeへのコンテキストの渡し方」）。cloneしていない環境でも起動できるよう、
# 存在しない場合は --add-dir を付けずにそのまま起動する。
#
# **実装対象が共有知識リポジトリ自身のときは付けない**（#1741）。あのディレクトリは
# guchi-apps/docs の本体チェックアウトそのもので、渡すと「worktreeではなく本体を直接編集する」
# 事故を招く。そこは他の全セッションが読む共有物で、汚すと横に波及する。判定は呼び出し側
# （scripts/generic-start-issue.sh）がチェックアウト先のパス一致で行い、ここへは印だけが届く。
SHARED_CONTEXT_DIR="${ISSUE_DECK_SHARED_CONTEXT_DIR:-$HOME/apps/_docs}"
CLAUDE_EXTRA_ARGS=()
# フック設定を生成できたか（#1465）。生成できたときだけ「まだ開始していない」印を置く
HOOKS_ENABLED=0
if [[ "${ISSUE_DECK_SKIP_SHARED_CONTEXT:-0}" == "1" ]]; then
  echo "#$ISSUE_NUMBER: 共有知識リポジトリ（$SHARED_CONTEXT_DIR）は、このセッションの実装対象そのもののため参照に加えません。"
  echo "     編集するのはworktree側です（本体チェックアウトは他のセッションが読む共有物なので触らないでください）。"
elif [[ -d "$SHARED_CONTEXT_DIR" ]]; then
  # **Codexには`--add-dir`を渡さない**（#2377）。あちらの`--add-dir`は「書き込み可能なディレクトリを
  # 増やす」もので、読むだけならサンドボックスの外でもできる。共有知識リポジトリは読み取り専用として
  # 扱う決まり（CLAUDE.md）なので、渡すと機械的に破れるようになるだけで得が無い。
  if [[ "$AGENT_KIND" == "claude" ]]; then
    CLAUDE_EXTRA_ARGS+=(--add-dir "$SHARED_CONTEXT_DIR")
  fi
  echo "#$ISSUE_NUMBER: 共有知識リポジトリを参照可能にします: $SHARED_CONTEXT_DIR"
else
  echo "#$ISSUE_NUMBER: 共有知識リポジトリ（$SHARED_CONTEXT_DIR）が見つからないため、参照なしで起動します。"
fi

# 使わせないツール（#1454）。起動元は`ISSUE_DECK_DISALLOWED_TOOLS`で足せる（もとは横断質問
# セッション〈#5051で撤去〉が読み取り専用にするために使っていた）。**プロンプトの指示だけに頼らず、
# 機械的にも塞ぐ。**
#
# **基本セットはどのセッションにも常に効かせる**（#2744）。`pkill`・`killall`は名前や
# コマンドラインで相手を選ぶため、撃つ相手が**このホストで走っている他Issueのセッション**に
# まで及ぶ。実際に、あるセッションの`pkill -f "pnpm dev"`が3セッション（myroom #302・#343、
# asset-manager #329）の`claude`をSIGTERMで落とし、終了コード`143`の異常終了として
# 引き上げられた。**キックオフ文面は`claude`の引数として渡る**ので、セッションのargvは
# `-f`（コマンドライン全体の照合）に一致しうる（docs/multi-agent/subpc-dispatch.md）。
# 自分の開発サーバーを止めたいだけなら、ポートから引いたPIDを指定すれば足りる。
SESSION_BASE_DISALLOWED_TOOLS="Bash(pkill:*),Bash(killall:*)"

# **Codexには相当するフラグが無いので、指定されていたら起動を断る**（#2377）。
# ここを黙って素通りさせると、「機械的にも塞ぐ」という前提が外れたまま読み取り専用のはずの
# セッションが編集できる状態で立つ。プロンプトの指示だけが残るのは、いちばん危ない落ち方。
if [[ -n "${ISSUE_DECK_DISALLOWED_TOOLS:-}" && "$AGENT_KIND" != "claude" ]]; then
  echo "Error: #$ISSUE_NUMBER: ISSUE_DECK_DISALLOWED_TOOLS は $AGENT_DISPLAY_NAME では強制できません（この経路は Claude Code で起動してください）。" >&2
  exit 1
fi

if [[ "$AGENT_KIND" == "claude" ]]; then
  SESSION_DISALLOWED_TOOLS="$SESSION_BASE_DISALLOWED_TOOLS"
  if [[ -n "${ISSUE_DECK_DISALLOWED_TOOLS:-}" ]]; then
    SESSION_DISALLOWED_TOOLS+=",${ISSUE_DECK_DISALLOWED_TOOLS}"
  fi
  CLAUDE_EXTRA_ARGS+=(--disallowedTools "$SESSION_DISALLOWED_TOOLS")
  echo "#$ISSUE_NUMBER: 次のツールを使わせずに起動します: $SESSION_DISALLOWED_TOOLS"
elif [[ "$AGENT_KIND" != "gemini" && "$AGENT_KIND" != "codex" ]]; then
  # （Geminiは起動引数の拒否規則、Codexは実行ルールで同じ2つを塞ぐ。`agent_cli_build_gemini_args`・
  # `agent_cli_install_codex_rules`）
  # 基本セットも強制できない。**黙って落とさず、効いていないことを起動ログに残す**
  echo "#$ISSUE_NUMBER: 情報: $AGENT_DISPLAY_NAME では使わせないツールを強制できません（$SESSION_BASE_DISALLOWED_TOOLS はプロンプトの指示のみで効きます）。" >&2
fi

# 定型のコマンドを明示的に許可する（#2017・#2762）。**規則の中身は
# [scripts/lib/agent-allowed-tools.sh](lib/agent-allowed-tools.sh)が持つ**（レビューセッションと共有）。
#
# 質問セッションは「調べる過程で見つけた別件を`70.needs-decision`付きで起票してよい」運用（#1528）だが、
# `--permission-mode auto`（#1205）の権限クラシファイアが判断を持っているため、**同じコマンドでも
# 実行のたびに拒否されることがある。** guchi-apps/dayspan#292 では実際に起票が拒否され、回答の
# 末尾に「起票は権限で弾かれました」とだけ残り、代わりに質問Issue自身で実装してPRが作られた。
# 許可規則はクラシファイアより先に評価されるため（拒否メッセージ自身が「add a Bash permission
# rule to their settings」と案内する）、ここで規則として渡してブレを無くす。
#
# **同じことが起票以外でも起きていた**（#2762）。権限モードは`auto`のまま（会話転記の
# `permission-mode`レコードで確認できる）なのに、`gh issue view`・`git log`のような読み取りだけの
# コマンドが**セッション開始直後から**1件ずつ承認待ちになる、という報告があった。原因は同じ
# クラシファイアの判断のブレなので、対処も同じ——定型のコマンドを規則として渡す。
#
# **許可するのは読む・検証する・Issueへ書き残すコマンドだけ。** `gh issue edit`・`gh issue close`は
# 質問セッションの禁止事項で、実装セッションでも進捗の付け替えは画面側の役目（`gh issue edit`で
# 進捗は動かせない）。`git push`・`gh pr merge`のような書き込み・本番へ出る操作も入れない
# （入れない理由の一覧は`lib/agent-allowed-tools.sh`）。暴発の歯止め（`70.needs-decision`を付ける・
# 1回に目安3件まで・起票しても実装しない）はプロンプト側にある。
#
# **質問セッションだけに絞らない。** 実装セッションも、残るユーザーの手作業を`71.manual-step`の
# Issueとして起票する運用（#1486・#2009）で同じコマンドを使う。同じ理由の許可を経路ごとに
# 書き分けると、片方が拒否されたときに原因を探し直すことになる。
#
# **効くのは静的解析できる形のコマンドだけ**（実測）。`--body "$(cat <<'EOF' ... EOF)"`のように
# コマンド置換を含むものは許可規則の対象外で、`Contains shell syntax (string) that cannot be
# statically analyzed`として拒否される。プロンプト側で「起票の`--body`は複数行のままそのまま
# 渡す（コマンド置換を使わない）」と指示しているのはこのため。
#
# `--allowedTools`は許可の**追加**であり、ここに挙げていないツールを禁止するものではない
# （禁止は上の`--disallowedTools`が持つ）。
#
# **Codexでは何もしない。** あちらは`--ask-for-approval never`で走らせるため個々の許可規則が無く、
# コマンドが権限で弾かれること自体が起きない（#2377）。
#
# **worktreeの外にあって、このセッションが読むファイルも一緒に渡す**（#2778）。
# **`Read`は作業ディレクトリの外だと1件ずつ承認を求める。** 渡すのは次の3つで、性質が違う。
#
#   - 指示ファイル（`.prompts/issue-<番号>.md`）——**起動直後に必ず読む。** キックオフ文面が
#     「あなたへの指示はこのファイルにあります」と読ませるため、承認プロンプトが必ず1件出て、
#     無人に近い起動ではそこで止まっていた。#2778で直したかったのはこれ
#   - 開発サーバーのログ（`.dev-servers/issue-<番号>.log`）——**繋がらないときだけ見る。**
#     キックオフ文面と指示ファイルには場所が載るだけで、読めという指示は無い。ついでに許可して
#     おくもので、**開発サーバーを使わない起動（ポート0の手作業セッション）では渡さない**
#
#   - 添付画像の保存先（ディレクトリ・#3039）——**Issueに画像が貼られていれば読む。**
#     `fetch-issue-images.sh`（#2967）の保存先で、画像を開くたびに承認待ちになっていた。
#     ファイル名が起動時に決まらないので、ここだけディレクトリ単位（末尾`/`）で渡す。
#     **保存先を`ISSUE_DECK_IMAGE_DIR`としてセッションへ明示する。** スクリプトの既定値は
#     `TMPDIR`で変わるため、規則とスクリプトが別の場所を指して規則が外れるのを防ぐ
#
# 許可するのは渡した絶対パスだけで、`.prompts`ディレクトリごとは開けない（他Issueの指示
# ファイルは従来どおり承認が要る）。
export ISSUE_DECK_IMAGE_DIR="${ISSUE_DECK_IMAGE_DIR:-${TMPDIR:-/tmp}/issue-deck-images}"
SESSION_EXTRA_READ_FILES=("$PROMPT_FILE" "${ISSUE_DECK_IMAGE_DIR%/}/")
if [[ -n "$DEV_PORT" && "$DEV_PORT" != "0" ]]; then
  SESSION_EXTRA_READ_FILES+=("$DEV_LOG")
fi
SESSION_ALLOWED_TOOLS="$(agent_allowed_tools "${SESSION_EXTRA_READ_FILES[@]}")"

# PR作成の明示指示（#3752）を渡すかどうか。**PRを自動で作るリポジトリの実装セッションだけ**で、
# 手作業はPRを作らず、`guchi-apps/ideas`のような人の指示で作るリポジトリではプロンプト本文と
# 矛盾する。tmuxを挟むと環境変数は届かないため、ここで自分で判定する。
SEND_PR_INSTRUCTION=0
if [[ "${ISSUE_DECK_SESSION_KIND:-implementation}" == "implementation" ]] &&
  ! pr_policy_is_manual "$(current_repo_slug)"; then
  SEND_PR_INSTRUCTION=1
  # 指示ファイルとシステムプロンプトで明示していても、クラシファイアは`gh pr create`と
  # secretの同期（#5082）、担当Issueの`11.local`の解除（#5117）を拒否した。同じ条件のセッションにだけ規則として渡す
  # （中身と範囲の絞り方は`lib/agent-allowed-tools.sh`の`agent_pr_allowed_tools`）。
  SESSION_ALLOWED_TOOLS+=",$(agent_pr_allowed_tools "$(current_repo_slug)" "$SCRIPT_DIR" "$ISSUE_NUMBER")"
  # 担当ブランチへの`git push`（#5282）と`origin/develop`の取り込み（#6893）も同じ条件のセッションにだけ渡す。
  # 作業ツリーのブランチが`issue-<番号>`でなければ関数が何も返さないので、規則がmain・developを指すことは無い。
  CURRENT_BRANCH="$(git branch --show-current 2>/dev/null || true)"
  SESSION_PUSH_ALLOWED_TOOLS="$(agent_push_allowed_tools "$ISSUE_NUMBER" "$CURRENT_BRANCH")"
  if [[ -n "$SESSION_PUSH_ALLOWED_TOOLS" ]]; then
    SESSION_ALLOWED_TOOLS+=",$SESSION_PUSH_ALLOWED_TOOLS"
  fi
  SESSION_MERGE_DEVELOP_ALLOWED_TOOLS="$(agent_merge_develop_allowed_tools "$ISSUE_NUMBER" "$CURRENT_BRANCH" "$SCRIPT_DIR")"
  if [[ -n "$SESSION_MERGE_DEVELOP_ALLOWED_TOOLS" ]]; then
    SESSION_ALLOWED_TOOLS+=",$SESSION_MERGE_DEVELOP_ALLOWED_TOOLS"
  fi
fi

if [[ "$AGENT_KIND" == "claude" ]]; then
  CLAUDE_EXTRA_ARGS+=(--allowedTools "$SESSION_ALLOWED_TOOLS")
  # **何を無条件に通したかを起動ログに残す**（`--disallowedTools`側と揃える）。承認プロンプトが
  # 出ない理由を後から追えるようにしておく。
  echo "#$ISSUE_NUMBER: 次の操作は承認なしで実行できます: $SESSION_ALLOWED_TOOLS"
fi

# 出力言語（#1395）。個人設定（`~/.claude/CLAUDE.md`）の同期状態や対象リポジトリのCLAUDE.mdに
# 依存せず、このスクリプトから起こしたセッションの応答を日本語に揃える。文面と未対応時の扱いは
# scripts/lib/agent-language.sh を参照。
#
# **Codexには`--append-system-prompt`が無い**ため、同じ文面をキックオフのプロンプト本文の先頭へ
# 置く（#2377。組み立ては後段）。プロンプト本文側の「## 出力言語」と二層で持つ構図は変わらない。
if [[ "$AGENT_KIND" == "claude" ]]; then
  append_language_system_prompt "#$ISSUE_NUMBER: "
  append_privacy_system_prompt "#$ISSUE_NUMBER: "
fi

# PR作成の明示指示（#3752）。個人設定の「明示的な指示があるまでPRを作らない」に負けて、PRを
# 作らないまま止まるのを防ぐ。付けるかどうか（`SEND_PR_INSTRUCTION`）は上の許可規則の箇所で判定済み。
if [[ "$SEND_PR_INSTRUCTION" == "1" && "$AGENT_KIND" == "claude" ]]; then
  append_pr_system_prompt "#$ISSUE_NUMBER: "
fi

# セッション名（プロンプトボックス・`/resume`の一覧・ターミナルのタイトルに出る）。
# どのリポジトリのどのIssueかがタブから分かるよう「<リポジトリ名> #<Issue番号>」にする（#1105）。
REPO_NAME="$(basename -s .git "$(git config --get remote.origin.url 2>/dev/null || true)")"
# **cwdがgitリポジトリでない場合は呼び出し元が渡す**（#1454）。手作業セッションのcwdは
# どのリポジトリでもない作業ディレクトリでありうるので、ここでは何も取れない。
if [[ -z "$REPO_NAME" || "$REPO_NAME" == "." ]] && [[ -n "${ISSUE_DECK_REPO_SLUG:-}" ]]; then
  REPO_NAME="${ISSUE_DECK_REPO_SLUG#*/}"
fi
if [[ -z "$REPO_NAME" || "$REPO_NAME" == "." ]]; then
  # リモート未設定でも起動は妨げない。worktreeのディレクトリ名で代用する。
  REPO_NAME="$(basename "$PWD")"
fi
SESSION_NAME="$REPO_NAME #$ISSUE_NUMBER"
# --name を解釈しない古いClaude Codeへ渡すと起動自体が失敗するため、対応時のみ付ける。
# **Codexには渡す口が無い**（起動オプションに名前が無い）。代わりに同じ文字列を、セッションが
# 立った後に`session-notify.sh`の`SessionStart`が`thread/name/set`で付ける（#2540）。
# タブのタイトルは呼び出し元（start-issue.sh）が付けたものが残る。
if [[ "$AGENT_KIND" != "claude" ]]; then
  :
elif claude --help 2>/dev/null | grep -q -- "--name"; then
  CLAUDE_EXTRA_ARGS+=(--name "$SESSION_NAME")
else
  echo "#$ISSUE_NUMBER: 情報: このClaude Codeは --name に未対応のため、タイトルにIssue番号を出しません。" >&2
fi

# 通知（#1219）用に owner/repo を取り出す。IssueのURLを組み立てるためだけに使うので、
# 取れなくても（リモート未設定・SSH形式でない等）通知からリンクが消えるだけにする。
#
# セッションの状態報告（#1217）とIssueへの報告はこの値でIssueを特定するため、空だと
# セッションが画面へ出ない。**導出は`current_repo_slug`に一本化する。** ここだけ同じ式を
# 写して持っていたため、#1454でcwdがgitリポジトリでない経路を足したときにフォールバックが
# ここにしか入らず、報告用の2つの関数が取り残された（#1530）。
REPO_SLUG="$(current_repo_slug)"

# 成果物登録用の短期の値を受け取る（#6617）。失敗したら空文字。鍵は標準出力へ出さない。
fetch_artifact_token() {
  local app_base_url dispatch_secret
  app_base_url="$(dispatch_env_value APP_BASE_URL)"
  dispatch_secret="$(dispatch_env_value DISPATCH_SECRET)"
  [[ -n "$app_base_url" && -n "$dispatch_secret" && -n "$REPO_SLUG" ]] || return 0
  curl -fsS --max-time 10 \
    -H "Content-Type: application/json" \
    -H "Authorization: Bearer $dispatch_secret" \
    -d "{\"repository\":\"$REPO_SLUG\",\"issue\":$ISSUE_NUMBER}" \
    "${app_base_url%/}/api/dispatch/sessions/artifact-token" 2>/dev/null |
    python3 -c 'import json,sys; print(json.load(sys.stdin).get("token",""), end="")' 2>/dev/null || true
}

# Codexが見た目案をIssueDeck配下へ登録するための接続情報（#2597）。**共有シークレットは
# プロンプト本文・Issueコメント・標準出力へ書かない。** 子プロセスの環境変数としてだけ渡し、
# `scripts/lib/issue-artifact.sh`（旧名`codex-artifact.sh`）が登録時にAuthorizationヘッダーへ設定する。
# Claude Codeのセッションへは渡さない（スクリプトがdispatch.envから自分で読む。#5237）。
if [[ "$AGENT_KIND" == "codex" ]]; then
  ISSUE_DECK_ARTIFACT_API_URL="$(dispatch_env_value APP_BASE_URL)"
  if [[ -n "$ISSUE_DECK_ARTIFACT_API_URL" ]]; then
    ISSUE_DECK_ARTIFACT_API_URL="${ISSUE_DECK_ARTIFACT_API_URL%/}/api/dispatch/sessions/artifact"
  fi
  export ISSUE_DECK_ARTIFACT_API_URL
  # 渡すのは、このIssueの成果物登録だけに使える短期の値（#6617）。受け取れなければ何も渡さず、
  # `issue-artifact.sh`が登録時にdispatch.envから読む（Claude Codeと同じ経路）。
  export ISSUE_DECK_ARTIFACT_SECRET="$(fetch_artifact_token)"
  export ISSUE_DECK_REPO_SLUG="$REPO_SLUG"
  export ISSUE_DECK_ISSUE_NUMBER="$ISSUE_NUMBER"
  export ISSUE_DECK_HOST_NAME="$(dispatch_host_name)"
fi

# セッションの回収（#1256）用の記述子。回収スクリプトはtmuxのセッション名しか手掛かりを
# 持たないため、worktreeの場所と対応Issueをここで残しておく。
#
# **`reapable`が1のセッションだけを自動回収の対象にする。** 1を渡すのはpollerがジョブとして
# 起動した経路だけ（scripts/subpc-dispatch-poller.sh の run_job）で、手元のターミナルから
# 直接起動したセッションには渡らない。issue-deck側にジョブとして残らないセッションを
# 巻き込まないための線引きで、判定材料ではなく**起動経路そのもの**で切る。
if [[ -n "$TMUX_SESSION_NAME" ]]; then
  # 第6引数はセッションの種別（#1454）。手作業セッションは`manual-step`で、回収の条件が変わる。
  # 第7引数はエージェントCLIの種別（#2519）。**追加指示の送り方がここで決まる**——pollerは
  # この値を見て、Codexのセッションには`send-keys`ではなく`codex queue`を使う
  if ! session_state_write_descriptor "$TMUX_SESSION_NAME" "$PWD" "$REPO_SLUG" "$ISSUE_NUMBER" \
    "${ISSUE_DECK_SESSION_REAPABLE:-0}" "${ISSUE_DECK_SESSION_KIND:-implementation}" \
    "$AGENT_KIND"; then
    echo "#$ISSUE_NUMBER: 情報: セッションの状態ファイルを書けなかったため、このセッションは自動回収の対象になりません（$(session_state_dir)）。" >&2
  fi
fi

# セッションの状態をissue-deckへ報告するフック（#1219）、提示した計画をIssueへ残すフック（#1342）、
# 承認に答えて作業へ戻ったことをissue-deckへ伝えるフック（#1357）。
#
# **`--settings` で渡すことで、このスクリプトから起動したセッションにだけ適用する。**
# `~/.claude/settings.json` に書くとメインPCの対話セッションでも報告が飛んで邪魔になる。
# `--settings` の内容はユーザー設定・プロジェクト設定に加算される（既存の設定を壊さない）。
#
# JSON文字列ではなくファイルで渡す。`ps` の出力にフックの中身が丸ごと出るのを避けるため
# （プロンプトをファイル経由で渡しているのと同じ理由）。
# 置き場所は `.dev-servers/`・`.prompts/` と同じくworktreeの外の管理用ディレクトリ。
#
# 発火するイベントの選別（Notificationのidle_promptを捨てる等）は session-notify.sh 側が持つ。
# フック設定には「呼ぶ」ことだけを書き、判断を2箇所に分けない。
#
# **Codexは同じ通知スクリプトを`-c`のオーバーライドで繋ぐ**（#2509）。渡し方（ファイルか`-c`か）と
# 繋ぐイベントの数は違うが、呼ぶ先も`HOOK_COMMAND`も共通で、下の`HOOKS_ENABLED`から先は同じ。
HOOKS_DIR="$WORKTREE_BASE/.claude-hooks"
HOOK_SETTINGS_FILE="$HOOKS_DIR/issue-$ISSUE_NUMBER.settings.json"
NOTIFY_SCRIPT="$SCRIPT_DIR/session-notify.sh"
# 手作業セッション（#6678）は、本番などに触る操作を実行直前のフックで止めて承認を取る。**このフックを
# 掛けられない構成では起動しない**——線引きがプロンプトの文面だけに戻るため。
MANUAL_STEP_APPROVAL_HOOK="$SCRIPT_DIR/manual-step-approval-hook.py"
MANUAL_STEP_TMP_DIR=""
if [[ "${ISSUE_DECK_SESSION_KIND:-implementation}" == "manual-step" ]]; then
  manual_step_refuse() {
    echo "Error: #$ISSUE_NUMBER: コマンドの承認フックを設定できないため、手作業セッションを起動しません（$1）。" >&2
    exit 1
  }
  [[ "$AGENT_KIND" == "claude" ]] || manual_step_refuse "$AGENT_DISPLAY_NAME にはフックを繋いでいません"
  [[ -f "$MANUAL_STEP_APPROVAL_HOOK" && -x "$NOTIFY_SCRIPT" ]] || manual_step_refuse "スクリプトがありません"
  command -v python3 >/dev/null 2>&1 || manual_step_refuse "python3がありません"
  [[ -n "${ISSUE_DECK_REPO_SLUG:-$REPO_SLUG}" ]] || manual_step_refuse "リポジトリが分かりません"
  # フックを丸ごと無効にする設定が、どこかの層にあると効かない
  for settings in "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/settings.json" "$PWD/.claude/settings.json" "$PWD/.claude/settings.local.json"; do
    if [[ -f "$settings" ]] && grep -Eq '"disableAllHooks"[[:space:]]*:[[:space:]]*true' "$settings"; then
      manual_step_refuse "$settings がフックを無効にしています"
    fi
  done
  # 承認なしに書いてよい唯一の場所。ほかの利用者が先に作ったものは使わない
  MANUAL_STEP_TMP_DIR="${ISSUE_DECK_MANUAL_STEP_TMP_DIR:-/tmp/issue-deck-manual-step-$(id -u)/$REPO_NAME-$ISSUE_NUMBER}"
  (umask 077 && mkdir -p "$MANUAL_STEP_TMP_DIR") || manual_step_refuse "一時ディレクトリを作れません"
  [[ -O "$MANUAL_STEP_TMP_DIR" && -O "$(dirname "$MANUAL_STEP_TMP_DIR")" && ! -L "$MANUAL_STEP_TMP_DIR" ]] ||
    manual_step_refuse "一時ディレクトリ（$MANUAL_STEP_TMP_DIR）が自分のものではありません"
  MANUAL_STEP_TMP_DIR="$(cd "$MANUAL_STEP_TMP_DIR" && pwd -P)"
  # 番号だけだと、別リポジトリの同じ番号のセッションと設定を上書きし合う
  HOOK_SETTINGS_FILE="$HOOKS_DIR/manual-step-$REPO_NAME-$ISSUE_NUMBER.settings.json"
  # プロンプトが案内する`ssh "$MANUAL_STEP_VPS_SSH_TARGET" …`を、そのまま使えるようにする
  MANUAL_STEP_VPS_SSH_TARGET="$(dispatch_env_value MANUAL_STEP_VPS_SSH_TARGET)"
  export MANUAL_STEP_VPS_SSH_TARGET
  # bare形式のリポジトリ（中の`config`で任意のコマンドを動かせる）を、gitに自動で見つけさせない
  git_config_index="${GIT_CONFIG_COUNT:-0}"
  export "GIT_CONFIG_KEY_$git_config_index=safe.bareRepository" "GIT_CONFIG_VALUE_$git_config_index=explicit"
  export GIT_CONFIG_COUNT=$((git_config_index + 1))
fi
# 引数はシェルのシングルクォートで囲む。シングルクォートはJSONではただの文字なので、
# `printf %q` のようにバックスラッシュを持ち込まずにスペースを含むパスを渡せる。
# 値はいずれもこのスクリプトが組み立てた識別子（数字・リポジトリ名・パス）で、
# 外部由来のテキストはここへ流さない。
#
# **Codexも同じ文字列をそのまま使う**（#2509）。あちらは`command`をシェルの規則で分割するため、
# このクォートの付け方で引数3つとして届く（`scripts/lib/agent-cli.sh`）。
HOOK_COMMAND="'$NOTIFY_SCRIPT' '$ISSUE_NUMBER' '$REPO_NAME' '$REPO_SLUG'"
# Codexで渡すフックの起動引数（#2509）。Claudeでは空のままで、下の`--settings`が代わりを務める。
CODEX_HOOK_ARGS=()
if [[ "$AGENT_KIND" == "codex" ]]; then
  # **Codexにもフックがある**（#2509。#2377の時点では「無い」としていたが、0.151.0で
  # stableとして入っている）。設定はファイルではなく`-c`のオーバーライドで渡す——ユーザー層
  # （`~/.codex/hooks.json`）はホストの全セッションに効き、プロジェクト層（`<worktree>/.codex/`）は
  # リポジトリの中なのでコミットの事故が起きうる。組み立ての詳細は`scripts/lib/agent-cli.sh`。
  #
  # 繋ぐのは`SessionStart`と`Stop`の2つ。`PostToolUse`を繋がない理由も`agent-cli.sh`にある。
  if [[ ! -x "$NOTIFY_SCRIPT" ]]; then
    echo "#$ISSUE_NUMBER: 情報: $NOTIFY_SCRIPT が無いため、セッションの状態通知は行いません。" >&2
  elif CODEX_PROJECT_HOOK_FILE="$(agent_cli_codex_project_hook_file "$PWD")"; then
    # **リポジトリ同梱のフックがあるときは有効にしない**（`agent-cli.sh`）。
    # `--dangerously-bypass-hook-trust`はプロセス単位のフラグで、付けると同梱のフックまで
    # レビュー無しで走る。画面連携を諦めるほうが軽い。
    echo "#$ISSUE_NUMBER: 情報: worktreeにCodexのフック設定（$CODEX_PROJECT_HOOK_FILE）があるため、画面連携のフックは有効にしません（レビューしていないフックを一緒に走らせないため）。"
    echo "     停止の通知と「まだ開始していません」の検知は出ません（セッションの開始・終了とプレビューURLの報告は行います）。"
  elif agent_cli_build_codex_hook_args "$HOOK_COMMAND"; then
    CODEX_HOOK_ARGS=(${AGENT_CLI_HOOK_ARGS[@]+"${AGENT_CLI_HOOK_ARGS[@]}"})
    HOOKS_ENABLED=1
    echo "#$ISSUE_NUMBER: ${AGENT_DISPLAY_NAME}のフック（SessionStart・Stop）で、停止の通知と起動確認を画面へ出します。"
    # **ディレクトリの信頼を越えるまでフックは1つも飛ばない**（#2509）。Claude Codeと違って
    # worktreeのパスごとに記録されるため、Issueごとに1回だけ聞かれる。答えるのは人（信頼確認
    # そのものは自動化しない。docs/multi-agent/session-notify.md）。答えないまま猶予を過ぎると、
    # 下で置く「まだ開始していない」印をpollerが拾って画面に出す（#1465）。
    echo "     初回は起動直後に「Do you trust the contents of this directory?」が出ます。答えるまでフックは飛びません。"
  fi
elif [[ "$AGENT_KIND" == "gemini" ]]; then
  # フックはセッションごとのディレクトリへ置き、`--add-dir`で読ませる（#6768）。利用者の
  # `~/.gemini`は書き換えない。**読み取り専用にする**——編集が自動で通るモードなので、書ける
  # ままだとエージェントが許可規則の外で任意のコマンドを足せる。
  GEMINI_HOOK_DIR="$WORKTREE_BASE/.agy-hooks/$REPO_NAME-$ISSUE_NUMBER"
  export ISSUE_DECK_AGY_NUMBER="$ISSUE_NUMBER" ISSUE_DECK_AGY_REPO="$REPO_NAME" ISSUE_DECK_AGY_SLUG="$REPO_SLUG"
  chmod -R u+w "$GEMINI_HOOK_DIR" 2>/dev/null || true
  if [[ -x "$NOTIFY_SCRIPT" ]] &&
    mkdir -p "$GEMINI_HOOK_DIR/.agents" &&
    python3 "$SCRIPT_DIR/antigravity-hook.py" --config >"$GEMINI_HOOK_DIR/.agents/hooks.json" &&
    chmod -R a-w "$GEMINI_HOOK_DIR"; then
    HOOKS_ENABLED=1
    # 端末の許可待ちはフックが無いので、CLIのログから拾う（#6872）。前回の記録は読み直さない
    GEMINI_LOG_FILE="$GEMINI_HOOK_DIR.log"
    rm -f "$GEMINI_LOG_FILE"
    echo "#$ISSUE_NUMBER: ${AGENT_DISPLAY_NAME}の作業中・入力待ち・端末の許可待ちを画面へ出します。"
  else
    GEMINI_HOOK_DIR=""
    echo "#$ISSUE_NUMBER: 情報: フックを設定できないため、セッションの状態通知は行いません。" >&2
  fi
elif [[ "$AGENT_KIND" != "claude" ]]; then
  # 今の`AGENT_CLI_KINDS`は`claude`と`codex`だけなのでここには来ないが、**種別を増やしたときに
  # 黙ってフック無しで立つのを避けるため**に残す。フックの繋ぎ方を書き足すまではこの案内が出る。
  echo "#$ISSUE_NUMBER: 情報: $AGENT_DISPLAY_NAME にはフックの仕組みが無いため、入力待ち・計画の承認・質問の通知は画面に出ません（セッションの開始・終了とプレビューURLの報告は行います）。"
elif [[ -x "$NOTIFY_SCRIPT" ]]; then
  mkdir -p "$HOOKS_DIR"
  # `PreToolUse`だけmatcherを付ける（#1342・#2189）。**計画本文（`tool_input.plan`）と
  # 質問の中身（`tool_input.questions`）が手に入るのはこのフックだけ**で、承認プロンプト・
  # 選択フォームの`Notification`には入っていない。matcherを付けずに全ツールで呼ぶと、
  # `Read`・`Bash`のたびにスクリプトが起動する。
  #
  # **`Bash`だけは2つ目の項目として足す**（#2705。タイムアウトは既定のまま）。画面へ出す
  # 「いま何をしているか」を`PostToolUse`だけで作ると、`pnpm build`のような長いコマンドでは
  # **終わったあと**に「ビルド中」と出ることになり、一番出したい時間帯に出ない。`Read`・`Edit`は
  # 速いので`PostToolUse`だけで足り、ここへは足さない（起動回数を増やす価値が無い）。
  # `session-notify.sh`はこの経路をステップの記録だけで打ち切る。
  #
  # **`PostToolUse`はmatcherを付けず全ツールで呼ぶ**（#1357）。これは「人が承認プロンプトに
  # 答えた」ことを知る唯一の手掛かりで、承認が要るツールは`Bash`・`Write`・`WebFetch`・
  # `AskUserQuestion`・MCPのツールと広く、絞ると答えたのに入力待ちのままになる組み合わせが残る。
  # 代わりに`session-notify.sh`が状態ファイルを見て「直前が入力待ちのとき」以外を即座に捨てる
  # （HTTPどころかpython3も起こさない）。
  #
  # **issue-deck自身では`PostToolUse`がworktreeの`.claude/settings.json`にも入っている**（#1456）。
  # このスクリプト自体が本体の作業ツリーから走るため、そこが古いと`PostToolUse`のフック設定が
  # そもそも生成されず、承認しても`00.check-user`が`Stop`まで外れなかった。ここを消さないのは、
  # 汎用ランチャーで起こす他リポジトリには`.claude/settings.json`が無いため。二重に呼ばれても
  # 上記の間引きで報告は入力待ち1回につき最大1回に収まる
  # （docs/multi-agent/session-notify.md「`PostToolUse`だけはworktree側の…」）。
  # **`PermissionRequest`は承認ダイアログを出す直前に飛ぶ**（#2971）。何の許可を求めたかを
  # ホストへ控えるだけで何も出力しない（出力すると許可判定として読まれる）。控えた指紋で、
  # 上の`PostToolUse`が「許可を求めたツールそのものが走った」ときだけ入力待ちを解く。
  #
  # **`ExitPlanMode`・`AskUserQuestion`のフックだけタイムアウトを延ばす**（#2061・#2189）。
  # あの2つは計画・質問を送ったあと、issue-deckの画面からの返事を
  # `SESSION_PLAN_WAIT_SECONDS`／`SESSION_QUESTION_WAIT_SECONDS`秒（計画は既定12時間・上限24時間）
  # 待つ。Claude Codeの既定（10分）のままだと、待ち切る前にフックが打ち切られて画面から
  # 答えられる時間が縮む。
  #
  # **待ち時間そのものは`~/.config/issue-deck/notify.env`側にあり、ここからは見えない。**
  # 上限（`SESSION_PLAN_WAIT_SECONDS_MAX`＝86400秒）に余裕を足した固定値を置いて、どう設定
  # されていても足りるようにする。**ここが長いこと自体は待ち時間を延ばさない**——フックは
  # 返事が決まるか待ち時間が切れた時点で終わる。
  #
  # **打ち切られても壊れない。** フックが何も返さなければ、端末に従来どおりの承認プロンプトが
  # 出るだけ（`scripts/session-notify.sh`の`wait_for_plan_decision`）。
  #
  # **matcherは正規表現で2つのツールに掛ける。** 片方だけに付けると、付いていない方は
  # 既定の10分で打ち切られる（打ち切られても壊れないが、画面から答えられる時間が縮む）。
  WAIT_HOOK_TIMEOUT=86460
  # **`permissions.defaultMode`も一緒に置く**（#2733）。下の`--permission-mode auto`はCLI引数で、
  # Claude Code本体が持つマイグレーション（設定ファイル側が`auto`でないとauto modeの同意
  # `skipAutoPermissionPrompt`を打ち消す）の判定材料にならない。打ち消されると`grep`のような
  # 読み取り専用のコマンドまで1件ずつ承認を求められ、無人に近い起動では誰も答えられない。
  #
  # `~/.claude/settings.json`側は`start-issue.sh`が揃える（`scripts/lib/claude-auto-mode-setup.sh`）。
  # **こちらは画面のボタン以外の経路——ターミナル直叩き・pollerからの起動——でも効かせるための
  # 二重の備え。** `--settings`はユーザー設定・プロジェクト設定に加算されるだけで既存を壊さない。
  #
  # 人が`ISSUE_DECK_CLAUDE_PERMISSION_MODE`で別のモードを選んでいるときは書かない。ここだけ
  # `auto`を残すと、CLI引数と設定ファイルで食い違ったまま起動する。
  # **計画・デザインの提示を求めるラベルは、フック側の関門で守らせる**（#4944）。プロンプトの
  # 文面だけでは読み飛ばされる（guchi-apps/yoteiflow#1321）。起動時のラベル（プロンプトファイルの
  # `- ラベル:`行）から関門を決め、`Bash`と`Edit|Write|NotebookEdit`のフックへ環境変数で渡す。
  # 判定は`session-notify.sh`の`enforce_required_gates`が持つ。実装セッションだけが対象。
  REQUIRED_GATES=""
  if [[ "${ISSUE_DECK_SESSION_KIND:-implementation}" == "implementation" ]]; then
    SESSION_LABELS=",$(kickoff_prompt_field "$PROMPT_FILE" "ラベル" | tr -d ' '),"
    [[ "$SESSION_LABELS" == *",21.plan-required,"* ]] && REQUIRED_GATES+="plan,"
    [[ "$SESSION_LABELS" == *",25.artifact-required,"* ]] && REQUIRED_GATES+="artifact,"
    REQUIRED_GATES="${REQUIRED_GATES%,}"
  fi
  GATE_HOOK_COMMAND="$HOOK_COMMAND"
  GATE_HOOK_ENTRY=""
  if [[ -n "$REQUIRED_GATES" ]]; then
    GATE_HOOK_COMMAND="ISSUE_DECK_REQUIRED_GATES=$REQUIRED_GATES $HOOK_COMMAND"
    GATE_HOOK_ENTRY=",
      {
        \"matcher\": \"Edit|Write|NotebookEdit\",
        \"hooks\": [{ \"type\": \"command\", \"command\": \"$GATE_HOOK_COMMAND\" }]
      }"
    GATE_NAMES="${REQUIRED_GATES//plan/計画}"
    GATE_NAMES="${GATE_NAMES//artifact/デザイン}"
    echo "#$ISSUE_NUMBER: ${GATE_NAMES//,/・}の提示が済むまで、実装の変更とコミット・PR作成をフックで止めます。"
  fi
  HOOK_PERMISSIONS_JSON=""
  if [[ "${ISSUE_DECK_CLAUDE_PERMISSION_MODE:-auto}" == "auto" ]]; then
    HOOK_PERMISSIONS_JSON='  "permissions": { "defaultMode": "auto" },'
  fi
  # 手作業セッションの全ツールに、実行直前の承認を掛ける（#6678）。
  # - matcherを付けない: 書き込み・MCPなど、`Bash`以外の経路も同じ判定を通す
  # - `|| exit 2`: Claude Codeが実行を止めるのは終了コード2だけで、それ以外の異常終了
  #   （python3が起動できない・スクリプトが消えたなど）は**そのまま実行へ進む**
  # - タイムアウトも実行へ進むので、フック自身の待ち時間（12時間）より長くする
  MANUAL_STEP_HOOK_ENTRY=""
  if [[ "${ISSUE_DECK_SESSION_KIND:-implementation}" == "manual-step" ]]; then
    MANUAL_STEP_HOOK_ENTRY=",
      {
        \"hooks\": [{ \"type\": \"command\", \"command\": \"python3 '$MANUAL_STEP_APPROVAL_HOOK' '$ISSUE_NUMBER' '${ISSUE_DECK_REPO_SLUG:-$REPO_SLUG}' '$(pwd -P)' '$MANUAL_STEP_TMP_DIR' || exit 2\", \"timeout\": $WAIT_HOOK_TIMEOUT }]
      }"
    echo "#$ISSUE_NUMBER: 安全と確かめられない操作は、IssueDeckの画面で承認されるまで実行しません。"
  fi
  cat >"$HOOK_SETTINGS_FILE" <<JSON
{
${HOOK_PERMISSIONS_JSON:+$HOOK_PERMISSIONS_JSON
}  "hooks": {
    "Notification": [
      { "hooks": [{ "type": "command", "command": "$HOOK_COMMAND" }] }
    ],
    "Stop": [
      { "hooks": [{ "type": "command", "command": "$HOOK_COMMAND" }] }
    ],
    "PreToolUse": [
      {
        "matcher": "ExitPlanMode|AskUserQuestion",
        "hooks": [{ "type": "command", "command": "$HOOK_COMMAND", "timeout": $WAIT_HOOK_TIMEOUT }]
      },
      {
        "matcher": "Bash",
        "hooks": [{ "type": "command", "command": "$GATE_HOOK_COMMAND" }]
      }$GATE_HOOK_ENTRY$MANUAL_STEP_HOOK_ENTRY
    ],
    "PostToolUse": [
      { "hooks": [{ "type": "command", "command": "$HOOK_COMMAND" }] }
    ],
    "PermissionRequest": [
      { "hooks": [{ "type": "command", "command": "$HOOK_COMMAND" }] }
    ],
    "SessionStart": [
      { "hooks": [{ "type": "command", "command": "$HOOK_COMMAND" }] }
    ]
  }
}
JSON
  CLAUDE_EXTRA_ARGS+=(--settings "$HOOK_SETTINGS_FILE")
  # `SessionStart`が飛ぶ＝Claude Codeが開始した（#1465）。この対になる印を`claude`の起動直前に
  # 置き、フックが消す。**フック設定を生成できたときだけ置く**（置いたまま消す相手がいないと、
  # 画面に「まだ開始していません」が出続ける）。
  HOOKS_ENABLED=1
else
  echo "#$ISSUE_NUMBER: 情報: $NOTIFY_SCRIPT が無いため、セッションの状態通知は行いません。" >&2
fi

# 入力欄の状態を書くmod（#6846。docs/multi-agent/claude-mod-input.md）。pollerは指示を送る前の
# 確認にこれを使い、ファイルが作られないセッションでは画面を読む。**modが読み込めなくても
# セッションは通常どおり動く**ので、ここは失敗を気にしない。Codexは対象外。
INPUT_STATE_MOD_DIR="$SCRIPT_DIR/claude-mods/input-state"
if [[ "$AGENT_KIND" == "claude" && -n "$TMUX_SESSION_NAME" && -d "$INPUT_STATE_MOD_DIR" ]]; then
  if claude --help 2>/dev/null | grep -q -- "--plugin-dir" &&
    INPUT_STATE_FILE="$(session_state_input_file "$TMUX_SESSION_NAME")"; then
    export ISSUE_DECK_INPUT_STATE_FILE="$INPUT_STATE_FILE"
    CLAUDE_EXTRA_ARGS+=(--plugin-dir "$INPUT_STATE_MOD_DIR")
  fi
fi

# Remote Control（#1219）。スマホやメインPCのブラウザから、このセッションの承認プロンプトに
# 答えたり指示を足したりできるようにする。通知（上のフック）で気づいて、ここで答える。
# 起動直後にセッションのURLが表示され、通知にも載る（session-notify.sh）。
#
# --name と同じく、解釈しない古いClaude Codeへ渡すと起動ごと失敗するため対応時のみ付ける。
# 外部から操作可能になるのを避けたいときは ISSUE_DECK_CLAUDE_REMOTE_CONTROL=0 で無効化できる。
#
# **Codexでは使わない**（#2377）。同名のフラグはあるが、issue-deckが画面に出しているのは
# Claude Codeが表示するURL（`session-notify.sh`が`~/.claude/sessions/<pid>.json`から拾う）で、
# **フックを繋いだ後（#2509）もそこへは載らない**——Codexのremote-controlは別の仕組みで、
# 対応するIDの置き場が無い。
if [[ "$AGENT_KIND" == "claude" && "${ISSUE_DECK_CLAUDE_REMOTE_CONTROL:-1}" != "0" ]]; then
  if claude --help 2>/dev/null | grep -q -- "--remote-control"; then
    CLAUDE_EXTRA_ARGS+=(--remote-control "$SESSION_NAME")
  else
    echo "#$ISSUE_NUMBER: 情報: このClaude Codeは --remote-control に未対応のため、外部からの操作は使えません。" >&2
  fi
fi

# セッションへ最初に渡すプロンプト（#1105）。プロンプトファイルの中身をそのまま渡すのではなく、
# 「そのファイルを読んで着手せよ」という1行だけを渡す。理由は3つ。
#
# - 何らかの理由でこのプロンプトがセッションに届かなかったとき、この1行を貼り直すだけで復帰
#   できる。数KBのプロンプト全文を貼り直すのは現実的でない
# - 実装エージェントは起動直後にファイルを読むため、渡した後にプロンプトが再生成されても
#   （同じIssueで再起動した場合など）最新の内容で動く
# - `ps` の出力にIssue本文が丸ごと出るのを避けられる
#
# ただし番号とファイルパスだけだと、後からセッションを開いた人には「何の実装だったか」が
# 分からない（#1405）。そこでタイトルをこの1行に載せる。
#
# タイトルは呼び出し元から引数で受け取らず、**プロンプトファイルから読む**。呼び出し元
# （start-issue.sh・generic-start-issue.sh）はtmuxへ渡すコマンド文字列にプロンプトファイルの
# パスしか埋めない方針で、Issue由来のテキストをそこへ持ち込まないため。
# **読めなければタイトル無しの従来の文面へ落とす**（書式が変わってもセッションの起動は止めない）。
ISSUE_TITLE="$(kickoff_prompt_field "$PROMPT_FILE" "タイトル")"

if [[ -n "$ISSUE_TITLE" ]]; then
  ISSUE_LABEL="Issue #$ISSUE_NUMBER「$ISSUE_TITLE」"
else
  ISSUE_LABEL="Issue #$ISSUE_NUMBER"
fi

# タイトルの次に、**画面を見たときに分かるようにするための事実**を足す（#1559）。
# 概要・選択されたオプション（21〜25のラベル）・開発環境の3行で、取れたものだけが載る。
#
# **本文は全文を載せない。** `ps`にIssue本文が丸ごと出るのを避けるという#1405の理由は残るため、
# 概要は先頭150文字までの抜粋に限る（`scripts/lib/kickoff-prompt.sh`）。全文が要るときは
# プロンプトファイルを読む、という前提は変えない。
KICKOFF_CONTEXT="$(kickoff_prompt_context_block \
  "$PROMPT_FILE" "$DEV_PORT" "$PREVIEW_URL" "$DEV_SERVER_STARTED" || true)"

# 畳んだセッションを前回の続きから再開する（#1541）。
#
# `claude -c/--continue` は「そのディレクトリで最後に動いた会話」を継続する。会話履歴は
# **cwdごと**に `<設定ディレクトリ>/projects/<パスの英数字以外を - へ置いた名前>/<session-id>.jsonl`
# へ残り、セッションを畳んでも消えない。worktreeも畳んでは消えないので、**同じworktreeで起動し直す
# だけで前回の会話へ戻せる**。#1256の自動回収で畳まれたセッションを呼び戻す経路がこれになる。
#
# Claude Codeの**session idはどこにも持たない。** 「issue-deck側にホストのローカルファイルの
# 識別子を持ち込まない」という取り決め（docs/multi-agent/subpc-dispatch.md）はそのままで、
# 判断材料はランチャーが既に知っている「worktreeを再利用したか、新規に作ったか」だけで足りる。
# Codexはcwdだけでは対象を選べないため、#2519がホスト内の状態ファイルへ残すUUIDを使う。
#
# 条件は2つとも満たすこと。**どちらか欠ければ従来どおり新規会話**（安全側）。
#
# 1. `ISSUE_DECK_CLAUDE_RESUME` が `0` でない。呼び出し元（start-issue.sh・
#    generic-start-issue.sh）は**worktreeを新規に作った・作り直した経路で `0` を渡す**。
#    `--recreate` で作り直したのに前回の文脈が戻るのを防ぐのが主目的で、worktreeを消しても
#    会話履歴はcwdのパスに紐づいて残るため、ここを塞がないと古い前提のまま再開する
# 2. cwdに対応する会話履歴のディレクトリに `*.jsonl` が1つ以上ある。ディレクトリ名の導き方は
#    Claude Code側の都合なので、**変わればヒットしなくなるだけ**で、壊れずに従来の挙動へ落ちる
#
RESUME_CONVERSATION=0
CODEX_RESUME_THREAD=""
CLAUDE_RESUME_FLAG="--continue"
if [[ "$AGENT_KIND" == "claude" && "${ISSUE_DECK_SESSION_KIND:-implementation}" == "manual-step" &&
  "${ISSUE_DECK_CLAUDE_RESUME:-1}" != "0" && -n "$TMUX_SESSION_NAME" ]]; then
  # 手作業セッション（#4231。仕組みは横断質問セッション〈#3033・#5051で撤去〉から引き継いだ）。
  # **`--continue`は使わない。** cwdはIssueごとではなくリポジトリごとに固定されているため、
  # 「そのcwdで最後に動いた会話」は別のIssueのものでありうる。代わりに、`SessionStart`フックが
  # tmuxセッション名（Issueごとに一定）をキーに控えたsessionIdを`--resume`へ渡し、
  # **同じIssueの会話だけ**へ戻す。
  # 控えが無い・履歴の`<id>.jsonl`が消えている場合は新しい会話で始める（安全側）。
  QUESTION_SESSION_ID="$(session_state_read_claude_session "$TMUX_SESSION_NAME" 2>/dev/null || true)"
  CLAUDE_HISTORY_DIR="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects/$(printf '%s' "$PWD" | sed 's/[^a-zA-Z0-9]/-/g')"
  if [[ -n "$QUESTION_SESSION_ID" && -f "$CLAUDE_HISTORY_DIR/$QUESTION_SESSION_ID.jsonl" ]]; then
    RESUME_CONVERSATION=1
    CLAUDE_EXTRA_ARGS+=(--resume "$QUESTION_SESSION_ID")
    CLAUDE_RESUME_FLAG="--resume"
  fi
elif [[ "$AGENT_KIND" == "claude" && "${ISSUE_DECK_SESSION_KIND:-implementation}" != "manual-step" &&
  "${ISSUE_DECK_CLAUDE_RESUME:-1}" != "0" ]]; then
  CLAUDE_HISTORY_DIR="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects/$(printf '%s' "$PWD" | sed 's/[^a-zA-Z0-9]/-/g')"
  # **DeepSeekの隔離セッションの会話は、権限のある場所で続けない**（#6783。隔離内が作った文章を
  # そのまま引き継ぐことになる）。中継が転記を写した先には目印がある
  if [[ -f "$CLAUDE_HISTORY_DIR/.issue-deck-deepseek" ]]; then
    echo "#$ISSUE_NUMBER: DeepSeekの会話が残っているため、過去の会話は再開せず新しい会話で始めます。"
  elif compgen -G "$CLAUDE_HISTORY_DIR/*.jsonl" >/dev/null 2>&1; then
    RESUME_CONVERSATION=1
    CLAUDE_EXTRA_ARGS+=(--continue)
  fi
elif [[ "$AGENT_KIND" == "codex" && "${ISSUE_DECK_CLAUDE_RESUME:-1}" != "0" && -n "$TMUX_SESSION_NAME" ]]; then
  # `--last`はホスト全体の最後を指すため使わない。Issueごとのtmuxセッション名をキーに、
  # `SessionStart`フックが残したUUIDを明示してピッカー無しで再開する（#2520）。
  CODEX_RESUME_THREAD="$(session_state_read_codex_thread "$TMUX_SESSION_NAME" 2>/dev/null || true)"
  if [[ -n "$CODEX_RESUME_THREAD" ]]; then
    RESUME_CONVERSATION=1
    # 前回のセッションが終わった後、pollerがChatGPTアプリのリモート一覧から外すために
    # アーカイブしている（#3357）。アーカイブ済みのままでは`codex resume`が転記を見つけられない
    # ため、先に戻す。**戻せなくても起動は止めない**
    if [[ -f "$SCRIPT_DIR/lib/codex-thread-archive.sh" ]]; then
      # shellcheck source=scripts/lib/codex-thread-archive.sh
      source "$SCRIPT_DIR/lib/codex-thread-archive.sh"
      if ! unarchive_message="$(codex_thread_unarchive_for_resume "$TMUX_SESSION_NAME" "$CODEX_RESUME_THREAD")"; then
        echo "#$ISSUE_NUMBER: 警告: 前回の会話のアーカイブを戻せませんでした（$unarchive_message）。" >&2
      fi
    fi
  fi
fi

# 対応が無い初回、worktreeの新規作成・再作成、明示的にresumeを無効にした起動は新しい会話。
# 古いUUIDを残すと、信頼確認前の新セッションを追加指示可能と誤判定するため起動前に消す。
if [[ "$AGENT_KIND" == "codex" && "$RESUME_CONVERSATION" != "1" && -n "$TMUX_SESSION_NAME" ]]; then
  session_state_clear_codex_thread "$TMUX_SESSION_NAME" || true
fi
# 手作業セッション（#4231）も、新しい会話で始めるなら前回のsessionIdを残さない
if [[ "$AGENT_KIND" == "claude" && "${ISSUE_DECK_SESSION_KIND:-implementation}" == "manual-step" &&
  "$RESUME_CONVERSATION" != "1" && -n "$TMUX_SESSION_NAME" ]]; then
  session_state_clear_claude_session "$TMUX_SESSION_NAME" || true
fi

if [[ "$RESUME_CONVERSATION" == "1" && "${ISSUE_DECK_SESSION_KIND:-implementation}" == "manual-step" ]]; then
  # 手作業セッション（#4231）。実施済みの手順をやり直さないよう、本文のチェック状況を読み直させる
  KICKOFF_PROMPT="${ISSUE_LABEL}の手作業セッションを再開しました。前回の会話の続きです。最初からやり直さず、まず $PROMPT_FILE を読み直し、そこに書かれたコマンドで本文のチェック状況と前回以降のコメントを確認したうえで（コメントの絞り込みは外さない）、実施済みの手順は繰り返さず残りを続けてください。"
elif [[ "$RESUME_CONVERSATION" == "1" ]]; then
  # **「実装を開始してください」を渡してはいけない。** 前回の会話が載った状態でこの1行を渡すと、
  # 済んだ作業を最初からやり直しかねない。代わりに、前回以降に増えたもの（Issueコメント・
  # レビュー指摘）を読ませてから続きへ入らせる。
  KICKOFF_PROMPT="${ISSUE_LABEL}のセッションを再開しました。前回の会話の続きです。最初からやり直さず、まず gh issue view $ISSUE_NUMBER --comments で前回以降に追加されたコメント・レビュー指摘を確認し、$PROMPT_FILE を読み直したうえで、残っている作業を続けてください。"
else
  # 手作業セッション（#2771）は実装ではないので、最初の1行だけ言い換える（指示ファイルの読み方は同じ）
  if [[ "${ISSUE_DECK_SESSION_KIND:-implementation}" == "manual-step" ]]; then
    KICKOFF_PROMPT="${ISSUE_LABEL}の手作業の実施を開始してください。あなたへの指示は $PROMPT_FILE にあります。まずこのファイルを読み、確認を待たずにそのまま指示に従って着手してください。"
  else
    KICKOFF_PROMPT="${ISSUE_LABEL}の実装を開始してください。あなたへの指示は $PROMPT_FILE にあります。まずこのファイルを読み、確認を待たずにそのまま指示に従って着手してください。"
  fi
fi

# **丸投げを禁じる1文を必ず足す**（#2896）。ここが「ツールを呼んだつもりで呼んでいないまま
# 停滞する」現象の予防にあたる。
#
# 直近45日ぶんの転記を機械的に走査したところ、この形の停滞31件は**全件が`claude-sonnet-5`**・
# **全件が`Agent`ツール**で、27件がこのキックオフ文面への最初の応答だった。`subagent_type`は
# 26件が`fork`——つまり「セッションの作業まるごとをforkへ委任しようとして、その呼び出しが
# tool_useにならずテキストで出る」形に揃っている（`claude-opus-5`は1,089セッションで0件で、
# そもそも`fork`を使っていない）。**丸投げする動機そのものを消すのが、いちばん確実な予防。**
#
# **文面に入れる場所はここしかない。** 誤出力は最初のターン——プロンプトファイルを読む前——に
# 起きるため、`scripts/prompts/*.md`側に書いても間に合わない。
#
# **`Explore`・`Plan`は禁じない。** 調査を委ねるぶんには正常に呼び出せており（実測でsonnet 85件・
# opus 71件）、`--disallowedTools Agent`で機械的に塞ぐとそちらまで巻き添えになる。
# 止めたいのは「このセッションが担当する作業そのもの」を別のエージェントへ渡す形だけ。
#
# 再開（`--continue`）の文面にも同じ1文を足す。**再開したセッションも最初のターンは同じ形**で、
# 丸投げされて困ることも変わらない。
#
# **独立した段落として置く。** 上の1文へ続けて書くと「着手のしかた」の但し書きに埋もれる。
KICKOFF_PROMPT+=$'\n\n'"このIssueの作業そのもの（指示ファイルを読む・計画する・実装する）を Agent ツールのサブエージェントや fork へ委任せず、このセッションで行ってください（調査を Explore へ委ねるのは構いません）。"

# DeepSeekの隔離cloneにpushしていない作業が残りうるときは知らせる（#6783）。このセッションからは
# 見えず、隔離内が書いたファイル・`.git`は権限のある場所で触らせない
DEEPSEEK_LEFTOVER="$(deepseek_sandbox_dir "$WORKTREE_BASE" "${REPO_SLUG#*/}" "$ISSUE_NUMBER")"
if [[ "${ISSUE_DECK_SESSION_KIND:-implementation}" == "implementation" && -d "$DEEPSEEK_LEFTOVER" ]] &&
  ! grep -qs '"unpushed": false' "$DEEPSEEK_LEFTOVER/host/state.json"; then
  echo "#$ISSUE_NUMBER: 警告: DeepSeekの隔離環境にpushしていない作業が残っている可能性があります（$DEEPSEEK_LEFTOVER）。" >&2
  KICKOFF_PROMPT+=$'\n\n'"DeepSeekの隔離セッションの、pushしていない作業が残っている可能性があります。この作業ツリーには含まれていません。$DEEPSEEK_LEFTOVER の中は読まず、gitも実行せず、着手する前に利用者へ扱いを確認してください。"
fi

# 3行は**どちらの文面にも同じものを足す**。再開したセッションでも、画面を見たときに分かる
# ようにしたいという目的は変わらない。
if [[ -n "$KICKOFF_CONTEXT" ]]; then
  KICKOFF_PROMPT+=$'\n\n'"$KICKOFF_CONTEXT"
fi

# 出力言語（#1395）をプロンプト本文の先頭へ置く（#2377）。**Codexには`--append-system-prompt`が
# 無い**ため、ここに置かないと指示が個人設定と対象リポジトリのCLAUDE.md任せに戻る。
# 文面は`scripts/lib/agent-language.sh`の1か所から取る（Claude側と食い違わせない）。
if [[ "$AGENT_KIND" != "claude" ]]; then
  if [[ "$SEND_PR_INSTRUCTION" == "1" ]]; then
    KICKOFF_PROMPT="$AGENT_PR_SYSTEM_PROMPT"$'\n\n'"$KICKOFF_PROMPT"
  fi
  KICKOFF_PROMPT="$AGENT_LANGUAGE_SYSTEM_PROMPT"$'\n\n'"$AGENT_PRIVACY_SYSTEM_PROMPT"$'\n\n'"$KICKOFF_PROMPT"
fi

# 貼り直し用に、渡すプロンプトを起動前に必ず表示しておく。起動直後のセッションが何も始めない
# 場合（初回起動時のフォルダ信頼確認など、こちらから制御できない要因で失われうる）に、
# ここからコピーすれば実装を始められる。
echo
if [[ "$RESUME_CONVERSATION" == "1" ]]; then
  # `RESUME_CONVERSATION`が1になるのは上で扱いを書いた種別だけ
  case "$AGENT_KIND" in
    codex) RESUME_HOW="codex resume" ;;
    claude) RESUME_HOW="$CLAUDE_RESUME_FLAG" ;;
    *)
      agent_cli_unknown_kind "$AGENT_KIND"
      exit 1
      ;;
  esac
  echo "#$ISSUE_NUMBER: 前回の会話を引き継ぎます（$RESUME_HOW）。新しい会話で始めるには ISSUE_DECK_CLAUDE_RESUME=0 を渡してください。"
fi
echo "#$ISSUE_NUMBER: セッションへ次の文面を渡します。もし起動直後に何も始まらなければ、これを貼り付けてください。"
# 概要・オプション・開発環境（#1559）を足したぶん複数行になる。**インデントを付けない。**
# そのまま選択してコピーしたものが、余計な空白なしで貼り付けられるようにする
echo "$KICKOFF_PROMPT"
echo

# 権限モード（#1205）。既定は `auto`。
# `acceptEdits` はファイル編集だけを自動承認し、Bashコマンドは都度確認するため、
# `npx tsc --noEmit`・`npx vitest run`・`gh issue comment` のたびにセッションが停止する。
# 人が横にいない実行（サブPC・外出先からの起動）ではこれが致命的なので、既定を `auto` にする。
# 代わりに失われる「個々のコマンドを人が目視する機会」は、Pull Request必須・
# `claude-review-develop.yml`のレビュー・自動マージ不可カテゴリ（`00.check-user`）・
# Issueごとのworktree分離という後段の防御で受ける。
# 慎重に進めたいときは ISSUE_DECK_CLAUDE_PERMISSION_MODE=acceptEdits で従来の挙動に戻せる。
# `bypassPermissions` は全権限チェックを飛ばし破壊的な操作も無確認で通るため、既定にはしない。
# 値の妥当性検査はclaude側に任せる（ここで列挙を持つとclaudeの更新でずれる）。不正な値は
# claudeが起動時にエラーで落ちるため、意図しないモードで動き出すことはない。
#
# **Codexにはこのフラグが無い。** 相当する設定（`--sandbox`・`--ask-for-approval`）は
# `scripts/lib/agent-cli.sh`が組み立てる。
AGENT_LAUNCH_ARGS=()
case "$AGENT_KIND" in
claude)
  PERMISSION_MODE="${ISSUE_DECK_CLAUDE_PERMISSION_MODE:-auto}"
  AGENT_LAUNCH_ARGS=(--permission-mode "$PERMISSION_MODE" ${CLAUDE_EXTRA_ARGS[@]+"${CLAUDE_EXTRA_ARGS[@]}"})
  if [[ -n "${ISSUE_DECK_CLAUDE_MODEL:-}" ]]; then
    AGENT_LAUNCH_ARGS+=(--model "$ISSUE_DECK_CLAUDE_MODEL")
  fi
  if [[ -n "${ISSUE_DECK_EFFORT:-}" ]]; then
    AGENT_LAUNCH_ARGS+=(--effort "$ISSUE_DECK_EFFORT")
  fi
  # サブエージェント（Explore・Plan・general-purpose）のモデル（#3118）。既定は`sonnet`。
  # 何もしないと親のモデルを引き継ぎ、Opusで立てたセッションは読むだけのExploreまでOpusで回る。
  # **`CLAUDE_CODE_SUBAGENT_MODEL`だけでは効かない。** 組み込みのExplore・Planは定義側で
  # `model: inherit`を明示しており、定義の指定が環境変数より優先されるため、`_FORCE`を併用して
  # 定義とAgent呼び出しの`model`指定を無視させる。forkは常に親のモデルのままで、ここの影響を受けない。
  # `haiku`も指定できる（既定にしない理由は#3121・prompts-and-models.md）。
  # `ISSUE_DECK_CLAUDE_SUBAGENT_MODEL=inherit`で従来どおり親を引き継ぐ。人が
  # `CLAUDE_CODE_SUBAGENT_MODEL`を自分で渡しているときはそちらを尊重して触らない。
  SUBAGENT_MODEL="${ISSUE_DECK_CLAUDE_SUBAGENT_MODEL:-sonnet}"
  if [[ -z "${CLAUDE_CODE_SUBAGENT_MODEL:-}" && "$SUBAGENT_MODEL" != "inherit" ]]; then
    export CLAUDE_CODE_SUBAGENT_MODEL="$SUBAGENT_MODEL" CLAUDE_CODE_SUBAGENT_MODEL_FORCE=1
    echo "#$ISSUE_NUMBER: サブエージェント（Explore等）はモデル $SUBAGENT_MODEL で動かします（forkは親のモデルのまま）。"
  fi
  echo "#$ISSUE_NUMBER: ${AGENT_DISPLAY_NAME}セッション「$SESSION_NAME」を権限モード $PERMISSION_MODE で起動します..."
  ;;
gemini)
  GEMINI_RULES="$SESSION_ALLOWED_TOOLS,$(agent_gemini_allowed_tools "$ISSUE_NUMBER" "$SCRIPT_DIR")"
  if [[ -d "$SHARED_CONTEXT_DIR" ]]; then
    GEMINI_RULES+=",Read(/$SHARED_CONTEXT_DIR/**)"
  fi
  # Antigravity CLIはフォルダの信頼をworktreeのパスごとに聞く（#6876）。人が本体チェックアウトを
  # 信頼した記録があるときだけ、このセッションに限って引き継ぐ。無ければ従来どおり端末で聞かせる。
  GEMINI_TRUSTED_DIR=""
  if claude_trust_is_confirmed "$(claude_trust_project_root "$PWD")"; then
    GEMINI_TRUSTED_DIR="$PWD"
  else
    echo "#$ISSUE_NUMBER: 情報: このリポジトリの信頼の記録が無いため、起動直後に「Do you trust the contents of this project?」が出ます。端末で答えるまで始まりません。"
  fi
  agent_cli_build_gemini_args "$GEMINI_RULES" "$GEMINI_HOOK_DIR" "$GEMINI_TRUSTED_DIR" "${GEMINI_LOG_FILE:-}"
  AGENT_LAUNCH_ARGS=("${AGENT_CLI_ARGS[@]}")
  KICKOFF_PROMPT="$KICKOFF_PROMPT"$'\n'"$(agent_cli_gemini_supplement "$SCRIPT_DIR")"
  echo "#$ISSUE_NUMBER: ${AGENT_DISPLAY_NAME}セッション「$SESSION_NAME」を起動します。許可規則に無い操作は端末で確認を求めます。"
  ;;
codex)
  # 第2引数はワークスペースの根。ここは`cd`済みでworktreeそのものだが、**明示して渡す**
  # （gitの管理領域を`--add-dir`で開ける判定に使うので、暗黙の`$PWD`に頼らない。#2529）。
  agent_cli_build_codex_args "$CODEX_RESUME_THREAD" "$PWD"
  if agent_cli_install_codex_rules "$PWD"; then
    echo "#$ISSUE_NUMBER: Codexの実行ルールで pkill・killall を拒否します（.codex/rules/issue-deck.rules）。"
  else
    echo "#$ISSUE_NUMBER: 警告: Codexの実行ルールを書き出せませんでした（pkill・killall の禁止はプロンプトの指示のみで効きます）。" >&2
  fi
  # git管理領域へ書けないままだと、実装を終えたあとコミット直前で無言のまま止まる（#3862）。
  GIT_WRITE_PROBE="$(agent_cli_codex_git_write_probe "$PWD" 2>/dev/null || true)"
  if [[ "${GIT_WRITE_PROBE%%$'\n'*}" == "broken" ]]; then
    echo "#$ISSUE_NUMBER: 警告: Codexのサンドボックスがgit管理領域に書き込めません（コミット・pushが失敗します）: ${GIT_WRITE_PROBE#*$'\n'}"
    echo "#$ISSUE_NUMBER: 回復方法: docs/multi-agent/codex.md「gitの管理領域が読み取り専用になったとき」。scriptsを更新したうえでセッションを再起動（resume）してください。"
  fi
  # フックの`-c`（#2509）はサンドボックスの設定より後ろに置く。**同じ`-c`でもキーが違うので
  # 順序は挙動に影響しない**が、起動ログに出す引数は素の分だけにして読めるようにしておく。
  AGENT_LAUNCH_ARGS=(${AGENT_CLI_ARGS[@]+"${AGENT_CLI_ARGS[@]}"} ${CODEX_HOOK_ARGS[@]+"${CODEX_HOOK_ARGS[@]}"})
  echo "#$ISSUE_NUMBER: ${AGENT_DISPLAY_NAME}セッション「$SESSION_NAME」を起動します（${AGENT_CLI_ARGS[*]}）..."
  ;;
*)
  # 起動引数の組み立て方が無い種別を、他のCLIの引数で起こさない（#5728）
  agent_cli_unknown_kind "$AGENT_KIND"
  exit 1
  ;;
esac
# 受付コメント（#1119）は`claude`を起動する直前に投げる。**ここより後ろには置けない**
# （`claude`はフォアグラウンドで走り、戻ってくるのはセッションが終わったとき）。
report_session_started_to_issue_deck

# 「Claude Codeがまだ開始していない」印（#1465）。**`claude`を起こす直前に置く。**
#
# 初めてクローンしたリポジトリでは、起動直後にフォルダの信頼確認
# （`Is this a project you created or one you trust?`）が出て、答えるまでセッションが始まらない。
# **この間はフックが1つも飛ばない**ため、フックを待つ仕組み（#1219・#1264）では画面に何も出ず、
# 端末を見ていない人には「起動したはずなのに何も起きない」としか分からない（実測: 信頼確認の
# 表示中は`SessionStart`が飛ばず、答えた直後に飛ぶ）。
#
# **Codexでも同じことが起きる**（#2509）。あちらの確認は
# `Do you trust the contents of this directory?`で、**worktreeのパスごとに聞かれる**ぶん
# 当たる頻度はClaude Codeより高い（Claudeは本体チェックアウトのパスに記録されるため
# リポジトリにつき1回。`scripts/lib/claude-trust.sh`）。答えるまで`SessionStart`が飛ばないのも同じ。
#
# 印はpollerが読み、猶予を過ぎても残っていればissue-deckへ「まだ開始していない」と報告する。
# 消すのは`SessionStart`フック（`session-notify.sh`）と、このスクリプトの`cleanup`。
if [[ "$HOOKS_ENABLED" == "1" && -n "$TMUX_SESSION_NAME" ]]; then
  session_state_mark_starting "$TMUX_SESSION_NAME" || true
fi

# set -u 下で空配列の展開がエラーにならないよう ${arr[@]+...} で囲む
# tailnetへ公開したURLをフック（#1219）からも読めるようにする（#1265）。フックはclaudeの
# 子プロセスなので、ここでexportしておけば通知にも載せられる。**セッション通知は入力待ちで
# 飛ぶ**ので、そこにプレビューのURLがあると、気づいた側がその場で画面を開ける。
export ISSUE_DECK_PREVIEW_URL="$PREVIEW_URL"

# APIの一時的な過負荷（529 Overloaded）で中断しにくくする（#1971。理由は lib/claude-retries.sh）。
# Claude Code固有の環境変数なので、Codexでは何も渡さない（#2377）。
if [[ "$AGENT_KIND" == "claude" ]]; then
  claude_export_max_retries
fi

# Antigravityの許可待ちを見張る（#6872）。画面（TUI）を崩さないよう出力は捨て、`cleanup`で止める。
if [[ -n "${GEMINI_LOG_FILE:-}" ]]; then
  python3 "$SCRIPT_DIR/antigravity-hook.py" --watch-log "$GEMINI_LOG_FILE" </dev/null >/dev/null 2>&1 &
  GEMINI_WATCH_PID=$!
fi

# 位置引数のプロンプトは**最後**に置く。Codexは `codex [OPTIONS] [PROMPT]` の形で、
# フラグより後ろに置かないと値として食われる。
"$AGENT_COMMAND" ${AGENT_LAUNCH_ARGS[@]+"${AGENT_LAUNCH_ARGS[@]}"} "$KICKOFF_PROMPT"
