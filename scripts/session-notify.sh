#!/usr/bin/env bash
# 実装セッションの状態をissue-deckへ報告するフックスクリプト（#1219）。
#
# Claude Codeのフック（`Notification`・`Stop`・`PreToolUse`・`PostToolUse`・`SessionStart`）と
# Codex CLIのフック（`SessionStart`・`Stop`。#2509）から呼ばれ、フックのstdinに来るJSONを読んで
# 1件処理する。設定は run-issue-session.sh が生成する settings JSON（Claude）または
# `-c hooks.<イベント>`のオーバーライド（Codex）側にあり、このスクリプトを直接叩くのは検証のときだけ。
#
# **報告先はissue-deckだけ**（#2280）。かつてはここからSignalyのwebhookへも通知していたが、
# issue-deck自身がPush通知（`00.check-user`が付いたIssueを鳴らす。`src/lib/notifications/`）を
# 持ったため、外部サービスへ送る経路は丸ごと落とした。人が気づく手段はissue-deckのPush通知・
# 一覧の確認待ち表示になる。
#
# 扱うイベントは6つ。**どれを扱うかの判定はすべてここが持つ**（フック設定には「呼ぶ」ことだけを
# 書き、判断を2箇所に分けない）。
#
#   Notification(permission_prompt) 入力待ち  → issue-deckへ様子を報告
#                                               （＋`00.check-user`を付ける。#1417）
#   Stop                            応答終了  → 同上（＋`00.check-user`を解く保険。#1342）。
#                                               ただし**auto modeのクラシファイアにコマンドを
#                                               拒否されたまま終わった応答**は、様子ではなく
#                                               引き上げの受け口へ送る（#2844）
#   PreToolUse(ExitPlanMode)        計画の提示 → issue-deckへ計画を送る（#1342）
#   PreToolUse(AskUserQuestion)     質問 → issue-deckへ質問を送り、画面からの回答を待つ（#2189）
#                                               （＋この時点で「入力待ち」として記録する。#1438）
#   PostToolUse（入力待ちの直後だけ） 作業再開  → issue-deckへ様子を報告（#1357）
#                                               （＋`00.check-user`を解く。#1417）
#   PostToolUse(Artifact)           アーティファクトの公開 → HTMLの原本をissue-deckへ送る（#2154）。
#                                               上の間引きより前で扱う
#   Pre/PostToolUse（すべて）        いま何をしているか → ホスト側の`.step`へコードを書く（#2705）。
#                                               上の間引きより前で扱う。issue-deckへは
#                                               pollerが次の巡で運ぶので、ここからは送らない
#   PreToolUse(Edit / Write / NotebookEdit / Bash)
#                                   計画・デザインの提示前の実装 → 拒否する（#4944。
#                                               `ISSUE_DECK_REQUIRED_GATES`があるときだけ）
#   SessionStart                    セッション開始 → 「まだ開始していない」印を消し、Codexなら
#                                               `codex queue`の宛先（session_id）を残す（#2519）。
#                                               **issue-deckへも送らない**
#
# **Codex CLIのフックからも同じスクリプトが呼ばれる**（#2509）。入力のフィールド名
# （`hook_event_name`・`tool_name`・`tool_input`）とイベント名がClaude Codeと同じなので、
# 読み替えは要らない。ただし**Codexから来るのは`SessionStart`と`Stop`の2つだけ**で、残り4つは
# 上の表のうち次の理由で来ない。**ここに分岐は足さない**——来ないイベントは下の判定が
# そのまま`skip`にするため、Codexのために書くコードは1行も無い。
#
#   Notification            Codexに同じイベントが無い。承認プロンプトは`PermissionRequest`だが、
#                           Codexは`--ask-for-approval never`で走らせるので発火しない
#                           （`scripts/lib/agent-cli.sh`）。つまり**Codexでは`00.check-user`を
#                           このスクリプトが付けることは無い**（付けるのはエージェント自身。
#                           `scripts/prompts/codex-supplement.md`）
#   PreToolUse(ExitPlanMode / AskUserQuestion)
#                           Codexに同名のツールが無い（`update_plan`は意味論が違う）
#   PostToolUse             同名のイベントはあるが、**`00.check-user`を付ける経路が無い以上、
#                           必ず「直前が入力待ちではない」で捨てられる**。だから
#                           `run-issue-session.sh`はCodexにこのフックを繋がない
#   PostToolUse(Artifact)   `Artifact`はClaude Code固有のツール（#2154）
#
# **`Stop`には、応答終了なのに人を待っている形がある**（#2844）。`--permission-mode auto`の
# クラシファイアは、承認プロンプトを出さずにツールを拒否して`Permission for this action was
# denied by the Claude Code auto mode classifier`というtool_resultだけを返すことがある
# （実測では3回連続で拒否されて初めて承認プロンプトへ昇格する）。拒否された側が説明のテキスト
# だけを出してターンを終えると、`Stop`は正常に飛ぶため画面からは「応答が終わった」ようにしか
# 見えず、`00.check-user`もPush通知も出ないまま人を待ち続ける（guchi-apps/aide#253で実際に
# 3分間放置された）。**判定材料は`Stop`の時点で転記に揃っている**ので、pollerの停滞検知
# （#2655）のように待たず、ここで`SessionInterrupted`と同じ受け口へ倒す。
#
# **1つだけフック以外の入口がある**（#1971）。`SessionInterrupted`はClaude Codeのフックではなく、
# pollerが合成して渡してくる合図で、「APIエラー（529等）でturnが打ち切られたまま止まっている」
# ことを人へ引き上げる。このときClaude Codeは`Stop`を飛ばさないため、フックだけを待っていると
# 誰にも伝わらない。**`00.check-user`を付けるためだけにissue-deckへ報告する**（#2280。状態の
# 記録は行わない——「今このセッションが何をしているか」を表す値を持たないため）。
# 対象のセッション名は`SESSION_NOTIFY_TMUX_SESSION`で受け取る（`$TMUX`が使えないため）。
#
# **`00.check-user`を付け外しするのは、自分が付けたときだけ**（印は`lib/session-state.sh`の
# `<セッション名>.check-user`）。Issueに書かれた「Claudeがユーザーに質問したとき」
# 「開発環境のリンクを提示したとき」「スクリーンショットを提示したとき」は、ローカルセッションでは
# どれも「入力待ちで止まる」という同じ形になるため、契機を分けずに扱う（#1417）。
#
# **`PostToolUse`は「人が承認プロンプトに答えた」ことを知る唯一の手掛かり**（#1357）。答えた
# こと自体を知らせるフックは無いが、承認したツールは必ず走るので、その直後に飛ぶ。ただし
# **ツールの実行ごとに飛ぶ**ため、状態ファイル（`lib/session-state.sh`の`.event`）を見て
# 「直前が`permission_prompt`のとき」だけに間引く。
#
# 使い方（フックのcommandとして）:
#   scripts/session-notify.sh <Issue番号> <リポジトリ名> [owner/repo]   （JSONはstdinから）
#
# 第3引数の `owner/repo` はIssueのURLを組み立てるためだけに使う。省略するとリンクが載らない。
#
# **セッションを止めないことが最優先。** 通知経路の障害で実装が止まるのは本末転倒なので、
# 何が起きても最後は exit 0 で返す。フックが非0で終了してもClaude Codeは
# 「Failed with non-blocking status code」と表示して続行するが（実測）、それでも
# セッションのログに毎回エラーが出ると本来見たいものが読めなくなる。
# なお exit 2 はフックの規約でブロッキング扱いになるため絶対に返さない。
#
# 設定は `~/.config/issue-deck/notify.env`（chmod 600）から読む。書式は
# deploy/subpc/notify.env.example を参照。無くても動く（待ち時間の既定値だけで回る）。
#
# 検証用の環境変数:
#   SESSION_NOTIFY_DRY_RUN=1   送信せず、送るはずの宛先とpayloadを標準出力へ出す（#1342で
#                              計画の投稿がGitHubへのコメント書き込みになったため、検証で
#                              実際に書かせない）

set -uo pipefail

# 引数が足りなくても落とさない。フックのcommandを書き間違えたときに、
# セッションのたびにエラーが出るだけで済ませる。
ISSUE_NUMBER="${1:-}"
# 第2引数のリポジトリ名は、Signalyの通知タイトルに出すためだけに使っていた（#2280で削除）。
# **引数の位置は変えない**——呼び出し側（run-issue-session.sh・pollerと、他リポジトリへ配った
# 同じ形のランチャー）が3つ渡してくるため、詰めると第3引数の`owner/repo`がずれる。
REPO_SLUG="${3:-}"
# 第2引数のリポジトリ名（短い方）は、Codexのスレッドに付ける名前に使う（#2540）。
# **Claude Codeの`--name`と同じ`<リポジトリ名> #<Issue番号>`**にするため、`owner/repo`ではなく
# こちらを使う（`run-issue-session.sh`の`SESSION_NAME`）。渡ってこない古い呼び出し元では
# `owner/repo`から作る。
REPO_NAME="${2:-}"
[[ -n "$REPO_NAME" ]] || REPO_NAME="${REPO_SLUG#*/}"

# stdinのJSON。端末から直接叩かれたときにcatで待ち続けないよう、ttyなら何もせずに終わる。
if [[ -t 0 ]]; then
  echo "session-notify: JSONをstdinから渡してください（フックから呼ばれるスクリプトです）" >&2
  exit 0
fi
HOOK_JSON="$(cat || true)"
if [[ -z "$HOOK_JSON" ]]; then
  exit 0
fi

# ---------------------------------------------------------------------------
# フックのJSONは**環境変数で子プロセスへ渡さない**（#2985）
#
# Linuxは環境変数1つ（argvの1要素）の長さを`MAX_ARG_STRLEN`＝128KiBに制限しており、
# 超えると`execve`が`E2BIG`（`Argument list too long`）で失敗する。**`PostToolUse`のJSONは
# ツールの応答を丸ごと抱える**ので、画像の`Read`（base64で数百KB）・長いファイルの読み取り・
# 出力の多いコマンドで簡単に超える。
#
# `export HOOK_JSON`のまま超えると、**そこから先のすべての外部コマンド**（python3・curl・
# git・sed）が起動できなくなる。このスクリプトは何が起きても`exit 0`で返す約束なので、
# **失敗は一切表に出ず、フックが何も報告しないまま終わる。** 実際に、承認したのに許可待ちが
# 解けない不具合（#2985）はこれで起きた——`PostToolUse`の指紋（#2971）を作るpython3が
# 起動できず、指紋が空のまま照合に外れて`activity=working`を報告できていなかった。
#
# そこで**一時ファイルへ書き、パスだけ**を渡す。中身にはコマンド本文・ファイルの内容・
# 計画の本文が入りうるので`mktemp`の0600のままにし、終了時に必ず消す。
# 作れなかったときだけ従来どおり環境変数へ載せる（小さいJSONはそれで動く）。
# ---------------------------------------------------------------------------
NOTIFY_HOOK_JSON_FILE="$(mktemp "${TMPDIR:-/tmp}/session-notify-hook.XXXXXX" 2>/dev/null || true)"
if [[ -n "$NOTIFY_HOOK_JSON_FILE" ]]; then
  # 消す相手は**別の変数で持つ**。書き込みに失敗したときは`NOTIFY_HOOK_JSON_FILE`を空へ倒すので、
  # trapがそれを見ていると作ったファイルが消えずに残る
  NOTIFY_HOOK_JSON_TEMP="$NOTIFY_HOOK_JSON_FILE"
  trap 'rm -f -- "$NOTIFY_HOOK_JSON_TEMP"' EXIT
  printf '%s' "$HOOK_JSON" >"$NOTIFY_HOOK_JSON_FILE" 2>/dev/null || NOTIFY_HOOK_JSON_FILE=""
fi
export NOTIFY_HOOK_JSON_FILE
if [[ -z "$NOTIFY_HOOK_JSON_FILE" ]]; then
  # 一時ファイルを作れなかったときだけ従来どおり環境変数へ載せる。**128KiBを超えていれば
  # どのみち`execve`が落ちる**が、載せなければ小さいJSONまで読めなくなる
  export HOOK_JSON
fi

NOTIFY_ENV_FILE="${ISSUE_DECK_NOTIFY_ENV:-$HOME/.config/issue-deck/notify.env}"
if [[ -f "$NOTIFY_ENV_FILE" ]]; then
  set -a
  # shellcheck disable=SC1090
  source "$NOTIFY_ENV_FILE" || true
  set +a
fi

# 計画を出したあと、issue-deckの画面からの返事を何秒まで待つか（#2061）。
#
# **待っている間、端末には承認プロンプトが出ない。** 待ち切ると（あるいはissue-deckが
# 応答しなければ）何も返さずに終え、従来どおりのプロンプトが出る。`0`で待たない。
# 上限・下限と既定はissue-deck側（`src/lib/dispatch/session-plan-request.ts`）が持っており、
# ここで渡した値はそこで丸められる。
PLAN_WAIT_SECONDS="${SESSION_PLAN_WAIT_SECONDS:-43200}"
[[ "$PLAN_WAIT_SECONDS" =~ ^[0-9]+$ ]] || PLAN_WAIT_SECONDS=43200
export NOTIFY_PLAN_WAIT_SECONDS="$PLAN_WAIT_SECONDS"
# 返事を確かめる間隔（秒）。画面のポーリング（未完了があるときは5秒）より短くして、
# 押してからセッションが動き出すまでの体感を短く保つ
PLAN_POLL_INTERVAL_SECONDS="${SESSION_PLAN_POLL_INTERVAL_SECONDS:-3}"
[[ "$PLAN_POLL_INTERVAL_SECONDS" =~ ^[0-9]+$ ]] && ((PLAN_POLL_INTERVAL_SECONDS > 0)) ||
  PLAN_POLL_INTERVAL_SECONDS=3
# issue-deckへ届かない状態がここまで続いたら待つのをやめる（秒。#2108）。
#
# **1回の失敗で降りない。** 宛先は本番のissue-deck（`APP_BASE_URL`）で、30分待つあいだに
# 数百回引くため、途中で1回失敗することは普通に起きる。実際に**35回目あたりの1回の失敗で
# 待ちを降り**、画面にはカウントダウンが残ったまま誰も受け取らない状態になった
# （#2103の2回目の計画。フックは108秒で終了していた）。
PLAN_POLL_GRACE_SECONDS="${SESSION_PLAN_POLL_GRACE_SECONDS:-60}"
[[ "$PLAN_POLL_GRACE_SECONDS" =~ ^[0-9]+$ ]] || PLAN_POLL_GRACE_SECONDS=60

# `AskUserQuestion`で聞いたあと、issue-deckの画面からの回答を何秒まで待つか（#2189・#2850）。
#
# **計画の待ち時間と同じ既定値（12時間。#3823で30分から延長）**。以前は「`ExitPlanMode`は1セッションに1回の関門だが
# 質問はturnの途中で何度も起きる常用経路」「待っている間は端末で答える手段が実質的に無い
# （`Esc`は待ちを抜けるのではなくturnごと打ち切る。結果は「User declined to answer
# questions」になる）」という理由で計画より短くしていたが（計画レビューG1・指摘1）、#2822で
# Issue詳細のセッション行に「アプリで答える」トグルが追加され、画面待ちに入るかどうか自体を
# 人が選べるようになった。選んだ以上は計画と同じ長さ待ってよい。
#
# **間隔と猶予は計画と共有する**——どちらも「issue-deckへ何秒おきに引き、届かない状態が
# 何秒続いたら降りるか」という同じ性質の値で、2つに分けても片方だけ調整する理由が無い。
QUESTION_WAIT_SECONDS="${SESSION_QUESTION_WAIT_SECONDS:-43200}"
[[ "$QUESTION_WAIT_SECONDS" =~ ^[0-9]+$ ]] || QUESTION_WAIT_SECONDS=43200
export NOTIFY_QUESTION_WAIT_SECONDS="$QUESTION_WAIT_SECONDS"

# セッションの状態ファイル（#1256）。読み書きの作法は回収スクリプトと共有する。
# **無くても通知は続ける**（このスクリプトはセッションを止めないことが最優先）。
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd 2>/dev/null || true)"
if [[ -n "$SCRIPT_DIR" && -f "$SCRIPT_DIR/lib/session-state.sh" ]]; then
  # shellcheck source=scripts/lib/session-state.sh
  source "$SCRIPT_DIR/lib/session-state.sh" || true
fi
# いま何をしているかの分類（#2705）。**語彙と判定はここには持たない。**
if [[ -n "$SCRIPT_DIR" && -f "$SCRIPT_DIR/lib/session-step.sh" ]]; then
  # shellcheck source=scripts/lib/session-step.sh
  source "$SCRIPT_DIR/lib/session-step.sh" || true
fi
# Codexのスレッドに名前を付ける（#2540）。**Codexのセッションでしか使わない**が、
# sourceの費用は関数定義だけなのでここでまとめて読む。
if [[ -n "$SCRIPT_DIR" && -f "$SCRIPT_DIR/lib/codex-thread-name.sh" ]]; then
  # shellcheck source=scripts/lib/codex-thread-name.sh
  source "$SCRIPT_DIR/lib/codex-thread-name.sh" || true
fi

# tmuxのセッション名。状態ファイルのキーであり、`tmux attach -t <名前>` でそのまま繋げる。
# tmuxの外で起動した場合は空になる。
#
# **`SESSION_NOTIFY_TMUX_SESSION`で外から渡せる**（#1971）。APIエラーで中断したセッションの
# 引き上げは、そのセッションの中ではなくpollerから呼ばれるため`$TMUX`が使えない。
# 渡された名前はそのセッションを指すだけで、ここから送る操作は無い（読むのと報告だけ）。
NOTIFY_TMUX_SESSION=""
if [[ -n "${SESSION_NOTIFY_TMUX_SESSION:-}" ]]; then
  NOTIFY_TMUX_SESSION="$SESSION_NOTIFY_TMUX_SESSION"
elif [[ -n "${TMUX:-}" ]]; then
  NOTIFY_TMUX_SESSION="$(tmux display-message -p '#S' 2>/dev/null || true)"
fi
export NOTIFY_TMUX_SESSION

# 状態ファイルに残っている最後のイベント（`Stop` / `permission_prompt` / `working`）。
# **`PostToolUse`を間引くための判定材料**（#1357）。
NOTIFY_LAST_STATE_EVENT=""
if [[ -n "$NOTIFY_TMUX_SESSION" ]] && declare -F session_state_read_event >/dev/null 2>&1; then
  _last_event_line="$(session_state_read_event "$NOTIFY_TMUX_SESSION" 2>/dev/null || true)"
  if [[ "$_last_event_line" =~ ^[0-9]+[[:space:]]+([A-Za-z_]+) ]]; then
    NOTIFY_LAST_STATE_EVENT="${BASH_REMATCH[1]}"
  fi
  unset _last_event_line
fi
export NOTIFY_LAST_STATE_EVENT

# 人に許可を求めているツールの記録（#2971。`lib/session-state.sh`の`.permission`）。
# 4行で、時刻・指紋・ツール名・表示用の対象。**`PostToolUse`を「人が答えた」と読んでよいかの
# 照合**と、入力待ちの報告に「何の許可か」を添えるのに使う。
NOTIFY_PERMISSION_AT=""
NOTIFY_PERMISSION_FINGERPRINT=""
NOTIFY_PERMISSION_TOOL=""
NOTIFY_PERMISSION_TARGET=""
if [[ -n "$NOTIFY_TMUX_SESSION" ]] && declare -F session_state_read_permission >/dev/null 2>&1; then
  {
    IFS= read -r NOTIFY_PERMISSION_AT
    IFS= read -r NOTIFY_PERMISSION_FINGERPRINT
    IFS= read -r NOTIFY_PERMISSION_TOOL
    IFS= read -r NOTIFY_PERMISSION_TARGET
  } < <(session_state_read_permission "$NOTIFY_TMUX_SESSION" 2>/dev/null || true)
  [[ "$NOTIFY_PERMISSION_AT" =~ ^[0-9]+$ ]] || NOTIFY_PERMISSION_AT=""
fi
export NOTIFY_PERMISSION_FINGERPRINT

# クラシファイアの拒否での引き上げを、すでに1回送ったか（#2844）。**判定材料は下の判定へ渡す。**
# 送ったかどうかの記録はホスト側（`lib/session-state.sh`の`.classifier-block`）が持ち、
# 印があるあいだは同じ停止で二重に引き上げない。
NOTIFY_CLASSIFIER_BLOCK_NOTIFIED=0
if [[ -n "$NOTIFY_TMUX_SESSION" ]] &&
  declare -F session_state_classifier_block_notified >/dev/null 2>&1 &&
  session_state_classifier_block_notified "$NOTIFY_TMUX_SESSION"; then
  NOTIFY_CLASSIFIER_BLOCK_NOTIFIED=1
fi
export NOTIFY_CLASSIFIER_BLOCK_NOTIFIED

# 「問いかけで終わった」引き上げをすでに1回送ったか（#3447）。`.classifier-block`と同じ考え方。
NOTIFY_QUESTION_ASKED_NOTIFIED=0
if [[ -n "$NOTIFY_TMUX_SESSION" ]] &&
  declare -F session_state_question_asked_notified >/dev/null 2>&1 &&
  session_state_question_asked_notified "$NOTIFY_TMUX_SESSION"; then
  NOTIFY_QUESTION_ASKED_NOTIFIED=1
fi
export NOTIFY_QUESTION_ASKED_NOTIFIED

# 「まだ開始していない」印（`lib/session-state.sh`の`.starting`）を消す（#1465）。
#
# ランチャーが`claude`の起動直前に置いた印が消えないまま猶予（既定180秒）を過ぎると、pollerが
# それをissue-deckへ報告し、画面に「まだ開始していません」と出て`00.check-user`が付く。
# 消す本来の契機は`SessionStart`だが、**どのイベントでも消す。** フックが1つでも飛んだ時点で
# Claude Codeは開始しており、`SessionStart`だけに任せると、そのフックが何らかの理由で飛ばない
# 環境（古いClaude Code等）で正常なセッションのたびに誤って引き上げることになる。
if [[ -n "$NOTIFY_TMUX_SESSION" ]] && declare -F session_state_clear_starting >/dev/null 2>&1; then
  session_state_clear_starting "$NOTIFY_TMUX_SESSION" || true
fi

# Codexのセッションの宛先（スレッドUUID）を残す（#2519）。
#
# `codex queue --thread <UUID> --message '<本文>'`は**TUIのキー入力を経由せずに**次のターンの
# 頭へ本文を差し込める（#2510で実機確認）。宛先に使えるのはUUIDか完全一致のセッション名だけで、
# **名前を決めるのはCodex側**（モデルが自動で付け直す）ため、残せるのはUUIDだけになる。
# それが手に入る唯一の場所が、この`SessionStart`フックのJSONの`session_id`。
#
# **Claude Codeのセッションでは何もしない。** 判定材料はランチャーが記述子へ書いた`agent`だけで、
# 転記のパスやJSONの形からエージェントを推定はしない（`session_state_agent_kind`）。
#
# **`jq`も`python3`も起こさない。** ここは全セッションの開始時に必ず通る場所で、下の分岐が
# 「印を消して終わり」に留めているのと同じ理由（プロセスを1つ増やすだけの価値が無い）。
record_codex_thread() {
  [[ -n "$NOTIFY_TMUX_SESSION" ]] || return 0
  declare -F session_state_agent_kind >/dev/null 2>&1 || return 0
  [[ "$(session_state_agent_kind "$NOTIFY_TMUX_SESSION")" == "codex" ]] || return 0
  [[ "$HOOK_JSON" =~ \"session_id\"[[:space:]]*:[[:space:]]*\"([0-9a-fA-F-]{36})\" ]] || return 0
  # **UUIDは先に控える。** `BASH_REMATCH`は次に正規表現を通した時点で書き換わるため、
  # 2回目の参照を関数呼び出しの後ろに置くと空になりうる
  local thread="${BASH_REMATCH[1]}"
  session_state_write_codex_thread "$NOTIFY_TMUX_SESSION" "$thread" || true
  name_codex_thread "$thread"
  project_codex_thread "$thread"
  return 0
}

# プロジェクト分類は作業ディレクトリを変えず、Codexのメタデータへ設定する。
# 起動を妨げないよう切り離す。再開時も同じリポジトリへ割り当て直す。
project_codex_thread() {
  [[ -n "$1" && -n "$REPO_SLUG" ]] || return 0
  local runner=(setsid)
  command -v setsid >/dev/null 2>&1 || runner=()
  "${runner[@]}" timeout 30 python3 "$SCRIPT_DIR/lib/codex-thread-project.py" "$1" "$REPO_SLUG" >/dev/null 2>&1 &
  disown 2>/dev/null || true
}

# 手作業セッション（Claude Code）のsessionIdを残す（#4231。横断質問セッション〈#3033・#5051で撤去〉から引き継いだ）。
# 畳んだ後の復旧が`claude --resume <id>`で**同じIssueの会話**へ戻るための宛先。**cwdが共有される手作業セッション
# 以外では何もしない**（実装セッションは
# worktreeごとに`--continue`で戻せるため、ファイルを増やす理由が無い）。`record_codex_thread`と同じく
# `jq`も`python3`も起こさない。
record_claude_question_session() {
  [[ -n "$NOTIFY_TMUX_SESSION" ]] || return 0
  declare -F session_state_agent_kind >/dev/null 2>&1 || return 0
  declare -F session_state_session_kind >/dev/null 2>&1 || return 0
  [[ "$(session_state_agent_kind "$NOTIFY_TMUX_SESSION")" == "claude" ]] || return 0
  local kind
  kind="$(session_state_session_kind "$NOTIFY_TMUX_SESSION")"
  [[ "$kind" == "manual-step" ]] || return 0
  [[ "$HOOK_JSON" =~ \"session_id\"[[:space:]]*:[[:space:]]*\"([0-9a-fA-F-]{36})\" ]] || return 0
  session_state_write_claude_session "$NOTIFY_TMUX_SESSION" "${BASH_REMATCH[1]}" || true
  return 0
}

# Codexのスレッドに`<リポジトリ名> #<Issue番号>`の名前を付ける（#2540）。
#
# **ChatGPTアプリから「そのIssueのセッション」を選べるようにするためのもの。** ペアリング
# （#2524・#2537）で繋いだ先に出るのはホストのCodexセッション**全部**の一覧で、名前を決めるのは
# Codex側（モデルが自動で付ける）ため、どれがどのIssueか分からない。Claude Codeが`--name`で
# 付けているのと同じ文字列を、`thread/name/set`で後から付ける（`lib/codex-thread-name.sh`）。
#
# **切り離して走らせる。** `codex app-server`を1回起こすため実機で0.5秒ほど、転記がまだ無ければ
# やり直しでさらに数秒かかる。ここはセッション開始のたびに必ず通る場所で、**名前が付くのを待つ
# 価値は無い**（付かなくてもセッションは動き、`codex queue`の宛先はUUIDのまま）。そのため
# `setsid`で切り離し、失敗しても黙って終わる。
name_codex_thread() {
  local thread="$1"
  [[ -n "$thread" && -n "$ISSUE_NUMBER" && -n "$REPO_NAME" ]] || return 0
  declare -F codex_thread_name_set >/dev/null 2>&1 || return 0

  local runner=(setsid)
  command -v setsid >/dev/null 2>&1 || runner=()
  "${runner[@]}" bash -c '
    source "$1/lib/codex-thread-name.sh" || exit 0
    codex_thread_name_set "$2" "$3" >/dev/null 2>&1 || true
  ' _ "$SCRIPT_DIR" "$thread" "$REPO_NAME #$ISSUE_NUMBER" >/dev/null 2>&1 &
  disown 2>/dev/null || true
  return 0
}

# セッションが始まった（#1465）。**印を消す以外にやることは無いので、ここで打ち切る。**
# 開始したこと自体は人にとって新しい情報ではない（画面には既に起動の受付コメントが出ている）
# ため、issue-deckへも送らない（python3もHTTPも起こさない）。
if [[ "$HOOK_JSON" =~ \"hook_event_name\"[[:space:]]*:[[:space:]]*\"SessionStart\" ]]; then
  record_codex_thread
  record_claude_question_session
  exit 0
fi

# ---------------------------------------------------------------------------
# 人に許可を求めたツールを記録する（#2971）
#
# **`PermissionRequest`は承認ダイアログを出す直前に飛ぶ**（`Notification / permission_prompt`は
# ダイアログが出たことしか言わず、何の許可かを持たない）。ここで控えた指紋を、人が答えた後の
# `PostToolUse`と照合する。**照合しないと誤って外す**——間引き（#1357）は「直前が入力待ちか」
# しか見ないため、裏で動くサブエージェントのツールや、並行して呼んだ別のツールが終わっただけで
# 「答えた」ことになり、asset-manager #451では付与の3秒後に`00.check-user`が外れて、付与から
# 3分待つPush通知が鳴らないまま19分放置された。
#
# **指紋はツール名と「何に対する操作か」を表す1項目だけから作る**（全入力ではない）。
# `PostToolUse`の`tool_input`は既定値が補われて許可を求めたときと一致しないことがあり、
# 食い違うと`Stop`まで外れなくなる。サブエージェントの呼び出しは`agent_id`も混ぜる。
#
# **表示用の対象にコマンドの本文は入れない**（`Bash`は空にする。シークレットを含みうる行を
# 画面とDBへ出さない。#2705の`step`と同じ線）。URLはホスト名だけにする。
#
# `ExitPlanMode`・`AskUserQuestion`は記録しない。あの2つは`PreToolUse`で入力待ちを記録済みで、
# 回答の`answers`が入力へ足されるため指紋が一致しない。
#
# **何も出力しない。** 出力するとClaude Codeが許可判定として読むため、ダイアログは従来どおり出す。
# ---------------------------------------------------------------------------
describe_permission_tool() {
  python3 - <<'PY' 2>/dev/null || true
import hashlib
import json
import os
import re
import sys
from urllib.parse import urlparse

# フックのJSONは一時ファイルから読む（#2985。環境変数だと128KiBで`execve`が落ちる）
try:
    with open(os.environ["NOTIFY_HOOK_JSON_FILE"], encoding="utf-8") as handle:
        hook_json = handle.read()
except Exception:
    hook_json = os.environ.get("HOOK_JSON", "")
try:
    hook = json.loads(hook_json)
except Exception:
    sys.exit(0)
if not isinstance(hook, dict):
    sys.exit(0)
tool = hook.get("tool_name")
if not isinstance(tool, str) or not tool or tool in ("ExitPlanMode", "AskUserQuestion"):
    sys.exit(0)
tool_input = hook.get("tool_input")
if not isinstance(tool_input, dict):
    tool_input = {}


def first_text(*keys):
    for key in keys:
        value = tool_input.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    return ""


# 照合に使う項目（コマンドはここにだけ使い、表示にも記録にもそのままは出さない）
key = first_text("file_path", "notebook_path", "command", "url", "path", "pattern", "query")
agent = hook.get("agent_id") if isinstance(hook.get("agent_id"), str) else ""
fingerprint = hashlib.sha256(
    json.dumps([agent, tool, key], ensure_ascii=False).encode("utf-8")
).hexdigest()[:32]

target = ""
if tool in ("Read", "Write", "Edit", "MultiEdit", "NotebookEdit"):
    target = first_text("file_path", "notebook_path")
elif tool in ("Glob", "Grep"):
    target = first_text("path")
elif tool == "WebFetch":
    try:
        target = urlparse(first_text("url")).hostname or ""
    except ValueError:
        target = ""
# 改行・制御文字は1行1項目の記録を壊すので落とし、長さも抑える（issue-deck側の上限と同じ）
target = re.sub(r"[\x00-\x1f\x7f]", "", target)[:300]
tool = re.sub(r"[\x00-\x1f\x7f]", "", tool)[:100]
print(fingerprint)
print(tool)
print(target)
PY
}

if [[ "$HOOK_JSON" =~ \"hook_event_name\"[[:space:]]*:[[:space:]]*\"PermissionRequest\" ]]; then
  if [[ -n "$NOTIFY_TMUX_SESSION" ]] && declare -F session_state_write_permission >/dev/null 2>&1; then
    {
      IFS= read -r _permission_fingerprint
      IFS= read -r _permission_tool
      IFS= read -r _permission_target
    } < <(describe_permission_tool)
    if [[ -n "${_permission_fingerprint:-}" && -n "${_permission_tool:-}" ]]; then
      session_state_write_permission "$NOTIFY_TMUX_SESSION" "$_permission_fingerprint" \
        "$_permission_tool" "${_permission_target:-}" ||
        echo "session-notify: 許可を求めたツールを記録できませんでした（実装は続行します）" >&2
    fi
  fi
  exit 0
fi

# ---------------------------------------------------------------------------
# 公開したアーティファクトをissue-deckへ取り込む（#2154）
#
# **claude.aiのアーティファクトページはiframeに入らない**（`content-security-policy:
# frame-ancestors 'self'`。実測）。URLだけを送っても「ブラウザに遷移せずにアプリ上で見る」
# ことにならないので、**HTMLの原本ごと**送る。issue-deckは自分のオリジンから出し直す。
#
# **下の`PostToolUse`の間引きより前に置く。** 間引きは「直前が入力待ちのとき」しか通さないが、
# アーティファクトの公開の直前に承認プロンプトが出るとは限らず、任せるとほとんどが捨てられる。
#
# `dispatch_env_value`をここで定義しているのは、この処理が間引きより前に来るため
# （bashの関数は呼ぶ前に定義されている必要がある）。宛先と鍵の出どころはpollerと同じ
# `dispatch.env`で、他の報告（`post_to_issue_deck`）と共有している。
# ---------------------------------------------------------------------------
dispatch_env_value() {
  local env_file="${ISSUE_DECK_DISPATCH_ENV:-$HOME/.config/issue-deck/dispatch.env}" key="$1"
  [[ -f "$env_file" ]] || return 0
  # shellcheck disable=SC1090
  (
    source "$env_file" >/dev/null 2>&1
    printf '%s' "${!key:-}"
  )
}

# 報告に載せるホスト名。**鍵（`DISPATCH_SECRET`）と同じく`dispatch.env`を読む**——tmuxサーバーが
# pollerの環境を引き継いでいないと`hostname -s`へ落ち、ホストの鍵では403になる（#6643）
notify_host_name() {
  local host_name
  host_name="$(dispatch_env_value DISPATCH_HOST_NAME)"
  [[ -n "$host_name" ]] || host_name="${DISPATCH_HOST_NAME:-$(hostname -s 2>/dev/null || echo unknown)}"
  printf '%s' "$host_name"
}

# **HTMLの解釈はshellでやらない。** ファイルの読み出しもJSONの組み立てもpython側に寄せ、
# ここは「送るかどうか」と送信だけを持つ。判定に外れた場合はpythonが何も出さず、静かに終わる。
report_artifact_to_issue_deck() {
  local app_base_url dispatch_secret payload
  [[ -n "$ISSUE_NUMBER" && -n "$REPO_SLUG" ]] || return 0
  app_base_url="$(dispatch_env_value APP_BASE_URL)"
  dispatch_secret="$(dispatch_env_value DISPATCH_SECRET)"
  [[ -n "$app_base_url" && -n "$dispatch_secret" ]] || return 0

  payload="$(
    ARTIFACT_REPO_SLUG="$REPO_SLUG" \
      ARTIFACT_ISSUE_NUMBER="$ISSUE_NUMBER" \
      ARTIFACT_HOST_NAME="$(notify_host_name)" \
      python3 - <<'PY' 2>/dev/null || true
import json
import os
import re
import sys

# issue-deck側（`src/lib/dispatch/session-artifact.ts`）と同じ上限。**超える分はここで諦める**
# （送っても400で返ってくるだけで、その往復に意味が無い）。
LIMIT = 2 * 1024 * 1024

# フックのJSONは一時ファイルから読む（#2985。環境変数だと128KiBで`execve`が落ちる）
try:
    with open(os.environ["NOTIFY_HOOK_JSON_FILE"], encoding="utf-8") as handle:
        hook_json = handle.read()
except Exception:
    hook_json = os.environ.get("HOOK_JSON", "")
try:
    hook = json.loads(hook_json)
except Exception:
    sys.exit(0)
if not isinstance(hook, dict) or hook.get("hook_event_name") != "PostToolUse":
    sys.exit(0)
tool_name = hook.get("tool_name")
tool_input = hook.get("tool_input")
if not isinstance(tool_input, dict):
    sys.exit(0)

# **公開の経路は3つある**（#5144）。Claude Code本体がセッションの途中で組み込みの`Artifact`を
# MCPサーバー`claude-artifacts`のツールへ差し替えることがあり（issue-deckの設定ではない）、
# 差し替え後は`publish_files`（ファイルから）か`publish_version`（本文を直接）で公開される。
# `Artifact`しか見ていなかったあいだ、差し替わったセッションではカードが黙って出なかった。
html = None
if tool_name == "Artifact":
    # `Artifact`は公開以外（list / read / comments / upload_asset …）にも使う。**公開だけを拾う。**
    # 既定（省略時）が公開なので、Noneと空文字も通す
    if tool_input.get("action") not in (None, "", "publish"):
        sys.exit(0)
    # **Artifactタイプ（Design＝キャンバス等）からの作成は取り込まない**（#2984）。`type_url`を渡す
    # 公開は「型から新しいアーティファクトの器を作る」呼び出しで、見た目の原本はここに無い。
    if tool_input.get("type_url"):
        sys.exit(0)
    source_path = tool_input.get("file_path")
elif tool_name == "mcp__claude-artifacts__publish_files":
    # 配信パス`index.html`のエントリだけが見た目の原本。CSS・画像などの付属ファイルは見ない。
    # `slug`付きの更新で`index.html`を含まない（付属ファイルだけ差し替えた）ときは取り込まない
    source_path = None
    files = tool_input.get("files")
    for entry in files if isinstance(files, list) else []:
        if isinstance(entry, dict) and str(entry.get("as") or "").strip().lstrip("/") == "index.html":
            source_path = entry.get("path")
            break
elif tool_name == "mcp__claude-artifacts__publish_version":
    # 原本のファイルが無く、本文が引数で届く。`sourcePath`は受け側で見出しの最後の代替にしか
    # 使わないので合成値を入れる（見出しは`<title>`→`title`引数の順で先に決まる）
    content = tool_input.get("content")
    if not isinstance(content, str) or not content.strip():
        sys.exit(0)
    if len(content.encode("utf-8")) > LIMIT:
        sys.exit(0)
    html = content
    source_path = "mcp:publish_version"  # 公開先のIDは応答を読んだあとで足す
else:
    sys.exit(0)

if not isinstance(source_path, str) or not source_path.strip():
    sys.exit(0)
source_path = source_path.strip()
# **HTMLだけを受け取る**（#2984）。Designタイプの公開は`file_path`に目次の
# `project/canvas.json`を渡すため、中身を見ずに送ると`{"v": 3, "boards": {...}}`という
# JSONがそのままカードへ出る（guchi-apps/asset-manager#454）。画面ごとの中身は
# `project/*.dc.html`に分かれており、1枚のHTMLとしては取り出せない。
# **キャンバスを解釈しにいかない**——目次の形式はclaude.ai側の都合で変わるうえ、
# 見た目案は1枚の自己完結HTMLで出す約束にしてある（起動プロンプトに明記）。
if html is None:
    if not source_path.lower().endswith((".html", ".htm")):
        sys.exit(0)
    try:
        with open(source_path, "rb") as handle:
            raw = handle.read(LIMIT + 1)
    except OSError:
        sys.exit(0)
    if not raw or len(raw) > LIMIT:
        sys.exit(0)
    try:
        html = raw.decode("utf-8")
    except UnicodeDecodeError:
        sys.exit(0)

# 公開したURLはツールの応答から拾う。**取れなくても送る**——見た目を出すのに要るのはHTMLの
# 原本だけで、URLはclaude.aiで開き直すための逃げ道にすぎない
response = hook.get("tool_response")
if not isinstance(response, str):
    response = json.dumps(response, ensure_ascii=False)
# **IDはUUIDとは限らない**（#2984）。いま返ってくるのは
# `https://claude.ai/artifact/XxWDfT8h7LawipKxDoz8nd`のような22文字の英数字で、UUIDだけを
# 拾っていたあいだは`claudeUrl`が常に空になっていた。**判定の正は
# `src/lib/artifact-document.ts`の`ARTIFACT_URL_PATTERN`**で、あちらが受けない形を送っても
# 捨てられる。変えるときは両方そろえる。
found = re.search(
    r"https://claude\.ai/(?:code/artifact|public/artifacts|artifact)/"
    r"(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[A-Za-z0-9]{16,32})",
    response,
)


def text(value):
    return value.strip() if isinstance(value, str) and value.strip() else None


# `sourcePath`は受け側で再公開の同一判定（上書き先）に使う。固定値だと同じIssueで別々に
# 公開したアーティファクトが1枚に潰れるので、公開先のID（応答のURL→`slug`の順）を足す
if source_path == "mcp:publish_version":
    key = found.group(0).rsplit("/", 1)[-1] if found else text(tool_input.get("slug"))
    if key:
        source_path = "mcp:publish_version:" + key


sys.stdout.write(
    json.dumps(
        {
            "repository": os.environ["ARTIFACT_REPO_SLUG"],
            "issue": int(os.environ["ARTIFACT_ISSUE_NUMBER"]),
            "hostName": text(os.environ.get("ARTIFACT_HOST_NAME")),
            "title": text(tool_input.get("title")),
            "description": text(tool_input.get("description")),
            "favicon": text(tool_input.get("favicon")),
            "claudeUrl": found.group(0) if found else None,
            "sourcePath": source_path,
            "html": html,
        },
        ensure_ascii=False,
    )
)
PY
  )"
  [[ -n "$payload" ]] || return 0

  if [[ "${SESSION_NOTIFY_DRY_RUN:-}" == "1" ]]; then
    # **本文（HTML）は出さない。** 検証で見たいのは宛先と拾えた項目で、数百KBのHTMLが
    # 端末へ流れると他が読めなくなる
    printf '/api/dispatch/sessions/artifact %s\n' "${payload:0:300}"
    return 0
  fi

  # **本文が大きいので引数ではなく標準入力から渡す。** `-d "$payload"` だと数百KBのHTMLが
  # `ps` の出力にも argv の上限にも掛かる。失敗しても黙って終える（このスクリプトの約束）
  printf '%s' "$payload" | curl -fsS --max-time 20 \
    -H "Content-Type: application/json" \
    -H "Authorization: Bearer $dispatch_secret" \
    --data-binary @- \
    "${app_base_url%/}/api/dispatch/sessions/artifact" >/dev/null 2>&1 || true
}

# python3を起こす価値があるかの前捌き（`NOTIFY_PLAN_BASE_SHA`と同じ扱い）。
# 外れてもpython側が同じ判定で落とすので、結果は変わらない。
if [[ "$HOOK_JSON" == *'"tool_name"'*'"Artifact"'* ||
  "$HOOK_JSON" == *'"tool_name"'*'"mcp__claude-artifacts__publish_'* ]]; then
  report_artifact_to_issue_deck
fi

# ---------------------------------------------------------------------------
# いま何をしているかを記録する（#2705）
#
# **下の`PostToolUse`の間引きより前に置く。** 間引きは「直前が入力待ちのとき」しか通さないので、
# 任せるとほとんどのツール実行が捨てられ、ステップが更新されない。
#
# **`PreToolUse`と`PostToolUse`の両方で書く。** `PostToolUse`だけだと`pnpm build`のような長い
# コマンドの**終わったあと**に「ビルド中」と出ることになり、一番出したい時間帯に出ない。
# ランチャーが`PreToolUse`へ`Bash`のmatcherを足しているのはこのため（`Read`・`Edit`は速いので
# `PostToolUse`だけで足りる）。
#
# **HTTPもpython3も起こさない。** ホスト側のファイルへ1行書くだけで、画面へ運ぶのはpollerが
# 次の巡で行う（`.reap`と同じ経路）。ここでネットワークへ出ると、ツールの実行ごとに往復が増える。
record_session_step() {
  local tool command step json_head
  [[ -n "$NOTIFY_TMUX_SESSION" ]] || return 0
  declare -F session_step_classify >/dev/null 2>&1 || return 0
  declare -F session_state_write_step >/dev/null 2>&1 || return 0

  # **先頭だけを見る。** `PostToolUse`のJSONはツールの応答を丸ごと抱えて数MBになることがあり、
  # 全体へ正規表現を掛けるとツールの実行ごとに目に見えて遅くなる。`tool_name`と
  # `tool_input.command`はどちらもその手前に来る
  json_head="${HOOK_JSON:0:4000}"
  tool="$(session_step_hook_tool_name "$json_head")" || return 0
  command="$(session_step_hook_command "$json_head" 2>/dev/null || true)"
  step="$(session_step_classify "$tool" "$command")" || return 0
  session_state_write_step "$NOTIFY_TMUX_SESSION" "$step" || true
  return 0
}

if [[ "$HOOK_JSON" =~ \"hook_event_name\"[[:space:]]*:[[:space:]]*\"(Pre|Post)ToolUse\" ]]; then
  record_session_step
fi

# ---------------------------------------------------------------------------
# 計画・デザインの提示を飛ばしたまま実装へ進ませない（#4944）
#
# `21.plan-required`・`25.artifact-required`を守らせていたのは起動プロンプトの文面だけで、
# 読み飛ばされると止めるものが無かった。guchi-apps/yoteiflow#1321では両ラベルが起動前から
# 付いていたのに、Plan modeにもアーティファクトにも触れないまま2分でPRまで進んだ。
#
# 起動時のラベルはランチャーが`ISSUE_DECK_REQUIRED_GATES`（`plan`・`artifact`のカンマ区切り）で
# 渡す。提示が転記に無い間は、worktree内のファイル変更（`Edit`・`Write`・`NotebookEdit`）と
# `git commit`・`git push`・`gh pr create`を**固定の文面で拒否する**。提示そのものは
# エージェントに任せ、ここでは承認を生成しない。
#
#   - 提示済みの判定は**同じworktreeの転記すべて**を見る。再開・引き継ぎで転記が新しくなっても、
#     前の転記で承認した計画が効く（端末・Remote Controlでの承認はIssueに記録が残らないため）
#   - 拒否する直前に限りIssueのラベルを引き直し、外れていれば通す。人が外せば解ける逃げ道
#   - アーティファクトのHTMLは書けないと公開できないので、`.html`・`.htm`は場所を問わず通す
#   - Bashのheredocでのファイル書き込みは見分けられないが、コミットの時点で止まる
enforce_required_gates() {
  local decision
  decision="$(
    GATES_ISSUE_NUMBER="$ISSUE_NUMBER" GATES_REPO_SLUG="$REPO_SLUG" python3 - <<'PY' 2>/dev/null
import glob
import json
import os
import re
import subprocess
import sys

try:
    with open(os.environ["NOTIFY_HOOK_JSON_FILE"], encoding="utf-8") as handle:
        hook_json = handle.read()
except Exception:
    hook_json = os.environ.get("HOOK_JSON", "")
try:
    hook = json.loads(hook_json)
except Exception:
    sys.exit(0)
if not isinstance(hook, dict) or hook.get("hook_event_name") != "PreToolUse":
    sys.exit(0)

gates = [g for g in os.environ.get("ISSUE_DECK_REQUIRED_GATES", "").split(",") if g in ("plan", "artifact")]
if not gates:
    sys.exit(0)

tool = hook.get("tool_name")
tool_input = hook.get("tool_input") if isinstance(hook.get("tool_input"), dict) else {}
cwd = hook.get("cwd") or ""


def guarded():
    if tool in ("Edit", "Write", "NotebookEdit"):
        target = tool_input.get("file_path") or tool_input.get("notebook_path") or ""
        if not isinstance(target, str) or not target or not cwd:
            return False
        if target.lower().endswith((".html", ".htm")):
            return False
        target = os.path.realpath(os.path.join(cwd, target))
        root = os.path.realpath(cwd)
        return target == root or target.startswith(root + os.sep)
    if tool == "Bash":
        command = tool_input.get("command")
        if not isinstance(command, str):
            return False
        return bool(
            re.search(r"(^|[\s;&|(])git(\s+-C\s+\S+)?\s+(commit|push)\b", command)
            or re.search(r"(^|[\s;&|(])gh\s+pr\s+create\b", command)
        )
    return False


if not guarded():
    sys.exit(0)


# 判定の正は`src/lib/artifact-document.ts`の`ARTIFACT_URL_PATTERN`（取り込み側の正規表現と同じ）
ARTIFACT_URL = re.compile(
    r"https://claude\.ai/(?:code/artifact|public/artifacts|artifact)/"
    r"(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[A-Za-z0-9]{16,32})"
)


def mcp_html_publish(name, given):
    """Claude Code本体が`Artifact`を差し替えたあとのMCP経由の公開か（#5144）。"""
    if name == "mcp__claude-artifacts__publish_version":
        return isinstance(given.get("content"), str) and bool(given["content"].strip())
    if name == "mcp__claude-artifacts__publish_files":
        files = given.get("files")
        return any(
            isinstance(entry, dict) and str(entry.get("as") or "").strip().lstrip("/") == "index.html"
            for entry in (files if isinstance(files, list) else [])
        )
    return False


# 登録スクリプト（#5237。旧名`codex-artifact.sh`も）の実行と、成功したときに返すIssueDeckのURL。
# **claude.aiの`Artifact`を使わず見た目案を出す正規の経路**なので、公開と同じに数える
ISSUE_ARTIFACT_COMMAND = re.compile(r"(^|[\s/])(issue|codex)-artifact\.sh(\s|$)")
ISSUE_ARTIFACT_URL = re.compile(r"https?://[^\s\"']+/artifacts/[A-Za-z0-9_-]+")

# `submit-plan.sh`での計画の提示（#6317。DeepSeekのセッションはPlan modeを使わない）と、
# 承認されたときにだけ出る1行。修正依頼・区切りでの返り（終了コード4）は承認ではない
SUBMIT_PLAN_COMMAND = re.compile(r"(^|[\s/])submit-plan\.sh(\s|$)")
SUBMIT_PLAN_APPROVED = "計画がissue-deckの画面で承認されました"


def satisfied_gates():
    """同じworktreeの転記から、計画の承認とアーティファクトの公開を探す。"""
    found = set()
    transcript = hook.get("transcript_path") or ""
    if not transcript:
        return found
    files = sorted(glob.glob(os.path.join(os.path.dirname(transcript), "*.jsonl")), key=os.path.getmtime, reverse=True)
    for path in files[:30]:
        plan_ids, artifact_ids, mcp_artifact_ids, script_artifact_ids = set(), set(), set(), set()
        submit_plan_ids = set()
        try:
            handle = open(path, encoding="utf-8", errors="replace")
        except OSError:
            continue
        with handle:
            for line in handle:
                # 該当しそうな行だけを解析する（転記は数MBになる）
                if (
                    "plan_mode_exit" not in line
                    and "ExitPlanMode" not in line
                    and "Artifact" not in line
                    and "claude-artifacts" not in line
                    and "-artifact.sh" not in line
                    and "submit-plan.sh" not in line
                    and "tool_result" not in line
                ):
                    continue
                try:
                    record = json.loads(line)
                except Exception:
                    continue
                attachment = record.get("attachment")
                if isinstance(attachment, dict) and attachment.get("type") == "plan_mode_exit":
                    found.add("plan")
                content = (record.get("message") or {}).get("content")
                if not isinstance(content, list):
                    continue
                for block in content:
                    if not isinstance(block, dict):
                        continue
                    if block.get("type") == "tool_use":
                        name, given = block.get("name"), block.get("input") or {}
                        if name == "ExitPlanMode":
                            plan_ids.add(block.get("id"))
                        elif (
                            name == "Artifact"
                            and given.get("action") in (None, "", "publish")
                            and not given.get("type_url")
                            and not given.get("asset")
                            and str(given.get("file_path") or "").lower().endswith((".html", ".htm"))
                        ):
                            artifact_ids.add(block.get("id"))
                        elif mcp_html_publish(name, given):
                            mcp_artifact_ids.add(block.get("id"))
                        elif name == "Bash" and ISSUE_ARTIFACT_COMMAND.search(str(given.get("command") or "")):
                            script_artifact_ids.add(block.get("id"))
                        elif name == "Bash" and SUBMIT_PLAN_COMMAND.search(str(given.get("command") or "")):
                            submit_plan_ids.add(block.get("id"))
                    elif block.get("type") == "tool_result" and not block.get("is_error"):
                        if block.get("tool_use_id") in plan_ids:
                            found.add("plan")
                        if block.get("tool_use_id") in submit_plan_ids and SUBMIT_PLAN_APPROVED in json.dumps(
                            block.get("content"), ensure_ascii=False
                        ):
                            found.add("plan")
                        if block.get("tool_use_id") in artifact_ids:
                            found.add("artifact")
                        # MCPの失敗は`is_error`を立てずに本文だけで返ることがあるので、
                        # 公開先のURLが応答に出ているときだけ公開できたとみなす
                        if block.get("tool_use_id") in mcp_artifact_ids and ARTIFACT_URL.search(
                            json.dumps(block.get("content"), ensure_ascii=False)
                        ):
                            found.add("artifact")
                        # 登録スクリプトは失敗すると非0で終わる（`is_error`）。念のため、
                        # 登録できたときにだけ出るIssueDeckのURLまで確かめる
                        if block.get("tool_use_id") in script_artifact_ids and ISSUE_ARTIFACT_URL.search(
                            json.dumps(block.get("content"), ensure_ascii=False)
                        ):
                            found.add("artifact")
        if found >= set(gates):
            break
    return found


missing = [g for g in gates if g not in satisfied_gates()]
if not missing:
    sys.exit(0)

# 拒否する直前だけラベルを引き直す。外れていれば通す（引けなければ拒否のまま）
labels = {"plan": "21.plan-required", "artifact": "25.artifact-required"}
issue, repo = os.environ.get("GATES_ISSUE_NUMBER", ""), os.environ.get("GATES_REPO_SLUG", "")
if issue and repo:
    try:
        result = subprocess.run(
            ["gh", "issue", "view", issue, "--repo", repo, "--json", "labels", "--jq", ".labels[].name"],
            capture_output=True, text=True, timeout=20,
        )
        if result.returncode == 0:
            current = set(result.stdout.split())
            missing = [g for g in missing if labels[g] in current]
    except Exception:
        pass
if not missing:
    sys.exit(0)

reasons = []
if "artifact" in missing:
    reasons.append(
        "このIssueには`25.artifact-required`（デザインを提示）が付いていますが、見た目のアーティファクトをまだ公開していません。"
        "コードを書き始める前に、1枚の自己完結HTML（worktree外か`.html`ファイル）を書き、"
        "`scripts/lib/issue-artifact.sh <HTMLファイル>`でIssueDeckへ登録してください（claude.aiの`Artifact`ツールは使いません。#5237）。"
    )
if "plan" in missing:
    reasons.append(
        "このIssueには`21.plan-required`（計画を立案）が付いていますが、計画がまだ承認されていません。"
        "実装の前に`EnterPlanMode`でPlan modeに入り、計画を`ExitPlanMode`で提示して承認を得てください。"
    )
reasons.append(
    "提示と承認が済むまで、worktree内のファイル変更と`git commit`・`git push`・`gh pr create`はこのフックが止めます。"
    "承認済みなのにこの拒否が出る場合は、ユーザーにIssueから該当ラベルを外してもらってください。"
)
sys.stdout.write(
    json.dumps(
        {
            "hookSpecificOutput": {
                "hookEventName": "PreToolUse",
                "permissionDecision": "deny",
                "permissionDecisionReason": "\n".join(reasons),
            }
        },
        ensure_ascii=False,
    )
)
PY
  )"
  [[ -n "$decision" ]] || return 1
  printf '%s\n' "$decision"
  return 0
}

if [[ -n "${ISSUE_DECK_REQUIRED_GATES:-}" ]] &&
  [[ "$HOOK_JSON" =~ \"hook_event_name\"[[:space:]]*:[[:space:]]*\"PreToolUse\" ]] &&
  [[ "$HOOK_JSON" =~ \"tool_name\"[[:space:]]*:[[:space:]]*\"(Edit|Write|NotebookEdit|Bash)\" ]]; then
  # 拒否したらこのイベントはそれで終わり（下の早期終了と同じく、ほかに送るものは無い）
  enforce_required_gates && exit 0
fi

# `PreToolUse`のうち、計画（`ExitPlanMode`）と質問（`AskUserQuestion`）以外はここで打ち切る（#2705）。
# ランチャーが足した`Bash`のmatcherはステップの記録だけが目的で、この先に用は無い
# （python3を起こしても、下の判定が同じ理由で何も出さずに終わる）。
if [[ "$HOOK_JSON" =~ \"hook_event_name\"[[:space:]]*:[[:space:]]*\"PreToolUse\" ]] &&
  [[ "$HOOK_JSON" != *'"tool_name"'*'"ExitPlanMode"'* ]] &&
  [[ "$HOOK_JSON" != *'"tool_name"'*'"AskUserQuestion"'* ]]; then
  exit 0
fi

# **`PostToolUse`のほとんどをここで捨てる**（#1357）。ツールの実行ごとに飛ぶイベントなので、
# 毎回python3を起こしてHTTPまで進むと実装セッションを目に見えて遅くする。
#
# ここでの文字列一致は**判定の複製ではなく、python3を起こす価値があるかの前捌き**（`ExitPlanMode`の
# `NOTIFY_PLAN_BASE_SHA`と同じ扱い）。外れた場合はpython側の判定へ落ちるだけで、結果は変わらない。
# 「`PostToolUse`だと確実に読めて、かつ直前が入力待ちではない」ときにしか打ち切らない。
if [[ "$HOOK_JSON" =~ \"hook_event_name\"[[:space:]]*:[[:space:]]*\"PostToolUse\" ]] &&
  [[ "$NOTIFY_LAST_STATE_EVENT" != "permission_prompt" ]]; then
  exit 0
fi

# 入力待ちの直後の`PostToolUse`は、許可を求めたツールそのものかを照合する（#2971）。
# **指紋を作るのは記録があるときだけ**（記録が無い経路は、python側がサブエージェントの
# 呼び出しだけを捨てる）。
NOTIFY_HOOK_PERMISSION_FINGERPRINT=""
if [[ -n "$NOTIFY_PERMISSION_FINGERPRINT" ]] &&
  [[ "$HOOK_JSON" =~ \"hook_event_name\"[[:space:]]*:[[:space:]]*\"PostToolUse\" ]]; then
  NOTIFY_HOOK_PERMISSION_FINGERPRINT="$(describe_permission_tool | sed -n '1p')"
fi
export NOTIFY_HOOK_PERMISSION_FINGERPRINT

# ---------------------------------------------------------------------------
# 報告するかどうかの判定とpayloadの組み立て
#
# 判定・組み立て・シェルへ返す値の生成をすべてpython3側に寄せる。フックのJSONを
# シェルでパースする（grep -o 等）と、値に引用符や改行が入った時点で壊れるため。
# 標準出力の1行目を「何をするか」、2行目以降をpayloadとして返す。
#
#   report <状態イベント> <activity> [remote-controlのURL|-]  issue-deckへ様子を報告する
#   interrupted                                             中断を引き上げる（#1971・#2280。
#                                                           payloadは/sessions/interrupted用）
#   plan <remote-controlのURL|->                            計画を送る（payloadは/sessions/plan用。
#                                                           3行目に`ExitPlanMode`の引数を添える。#2121）
#   question <remote-controlのURL|->                        質問を送る（payloadは/sessions/question用。
#                                                           3行目に`AskUserQuestion`の引数を添える。#2189）
#   plan-retry                                              `ExitPlanMode`を別の応答で呼び直させる
#                                                           （入力に計画が無い。#3136）
#   question-retry                                          `AskUserQuestion`を次の応答で呼び直させる
#                                                           （前提の本文を転記から読むため。#3569）
#   skip                                                    何もしない
#
# イベント名を返すのはシェル側がセッションの状態として記録するため（#1256）、
# URLを返すのはissue-deckの画面へ渡すため（#1264）。
# ---------------------------------------------------------------------------
# **`HOOK_JSON`はexportしない**（#2985）。128KiBを超えると、ここから先のすべての外部コマンドが
# `E2BIG`で起動できなくなる。python3へは`NOTIFY_HOOK_JSON_FILE`のパスだけを渡す
export NOTIFY_ISSUE_NUMBER="$ISSUE_NUMBER"
export NOTIFY_REPO_SLUG="$REPO_SLUG"
NOTIFY_HOST_NAME="$(notify_host_name)"
export NOTIFY_HOST_NAME
export NOTIFY_CLAUDE_SESSIONS_DIR="$HOME/.claude/sessions"

# 計画コメントの先頭に残す前提コミット（#1342）。手でIssueへ投稿していたときと同じ形
# （`<!-- plan-base: <SHA> -->`）を保ち、`git log <SHA>..origin/develop`で前提の変化を
# 辿れるようにする（docs/multi-agent/gates.md）。フックはworktree上で動くので、そのまま引ける。
#
# **JSONの中身の判定はここでは行わない**（判定はpython側の1箇所に集める）。ここでの文字列一致は
# 「`git`を2回呼ぶ価値があるか」を決めるだけの前捌きで、外れても計画の投稿には影響しない。
NOTIFY_PLAN_BASE_SHA=""
if [[ "$HOOK_JSON" == *ExitPlanMode* ]]; then
  NOTIFY_PLAN_BASE_SHA="$(git rev-parse origin/develop 2>/dev/null ||
    git rev-parse origin/main 2>/dev/null || true)"
fi
export NOTIFY_PLAN_BASE_SHA

# `ExitPlanMode`を別の応答で呼び直させた印の置き場（#3136）。同じ計画につき1回だけ差し戻すために使う。
# セッションの状態ファイルと同じXDGのstateディレクトリに置く（消えても差し戻しが1回増えるだけ）
export NOTIFY_PLAN_RETRY_DIR="${ISSUE_DECK_SESSION_STATE_DIR:-$HOME/.local/state/issue-deck/sessions}/plan-retry"
# `AskUserQuestion`を差し戻した印の置き場（#3569）。セッションごとに1つ置き、時刻で「直前に
# 差し戻したか」を見る（消えても差し戻しが1回増えるだけ）
export NOTIFY_QUESTION_RETRY_DIR="${ISSUE_DECK_SESSION_STATE_DIR:-$HOME/.local/state/issue-deck/sessions}/question-retry"
# 計画を提示せずに終えた応答の差し戻し・引き上げの印（#4562）。セッションと計画の書き込みごとに
# 1つ置き、中身は`blocked`（差し戻し済み）か`notified`（引き上げ済み）。消えても差し戻しが1回増えるだけ
export NOTIFY_PLAN_NOT_PRESENTED_DIR="${ISSUE_DECK_SESSION_STATE_DIR:-$HOME/.local/state/issue-deck/sessions}/plan-not-presented"

result="$(python3 - <<'PY' 2>/dev/null || true
import glob
import hashlib
import json
import os
import re
import sys
import time

# 転記ファイル（transcript）から計画ファイルのパスを探すときに読む末尾の量。
# 長いセッションでは数MBになるため、全部は読まない。
TRANSCRIPT_TAIL_BYTES = 8 * 1024 * 1024

# フックのJSONは一時ファイルから読む（#2985。環境変数だと128KiBで`execve`が落ちる）
try:
    with open(os.environ["NOTIFY_HOOK_JSON_FILE"], encoding="utf-8") as handle:
        hook_json = handle.read()
except Exception:
    hook_json = os.environ.get("HOOK_JSON", "")
try:
    hook = json.loads(hook_json)
except Exception:
    sys.exit(0)
if not isinstance(hook, dict):
    sys.exit(0)

event = hook.get("hook_event_name", "")
notification_type = hook.get("notification_type", "")

issue_number = os.environ.get("NOTIFY_ISSUE_NUMBER", "")
repo_slug = os.environ.get("NOTIFY_REPO_SLUG", "").strip("/")
# **APIへ送る`hostName`は識別子のまま**にする（照合キーであり、`ssh`・`tmux`の相手でもある）。
# 画面に出す表記（`subpc` → DeskMini）への変換はissue-deck側（`src/lib/dispatch/host-label.ts`）が持つ。
host_name = os.environ.get("NOTIFY_HOST_NAME", "")
# 引き上げ（`SessionInterrupted`）の宛先。`tmux attach -t <名前>`としてIssueコメントに出る
tmux_session = os.environ.get("NOTIFY_TMUX_SESSION", "")


def resolve_remote_url():
    """remote-controlのURL（best-effort）。

    `~/.claude/sessions/<pid>.json` に sessionId と bridgeSessionId の対応がある。
    **非公開の内部ファイルなので、読めなくても・形が変わっても処理自体は落とさない。**
    `--remote-control` を付けずに起動した場合は bridgeSessionId が無く、URLも取れない。
    """
    session_id = hook.get("session_id", "")
    if not session_id:
        return ""
    try:
        for path in glob.glob(os.path.join(os.environ.get("NOTIFY_CLAUDE_SESSIONS_DIR", ""), "*.json")):
            try:
                with open(path, encoding="utf-8") as f:
                    meta = json.load(f)
            except Exception:
                continue
            if meta.get("sessionId") != session_id:
                continue
            bridge = meta.get("bridgeSessionId")
            if bridge:
                return f"https://claude.ai/code/{bridge}"
            break
    except Exception:
        return ""
    return ""


# auto modeのクラシファイアが拒否したときにtool_resultへ入る決まり文句（#2844）。
# **承認プロンプトを伴わない拒否**で、`Notification`は飛ばない。
CLASSIFIER_DENIAL_MARKER = "denied by the Claude Code auto mode classifier"
# 拒否のまま終わったかを見るために転記の末尾から読む量。判定に要るのは直近のやり取りだけ。
CLASSIFIER_BLOCK_TAIL_BYTES = 256 * 1024


# 拒否のあとに少しだけツールを呼んで諦めた形（#5011）の判定に使う。拒否後のtool_useがこの件数
# 以下で、最終応答が拒否・権限に触れているなら「迂回できていない」とみなす。
CLASSIFIER_GAVE_UP_MAX_TOOL_USES = 2
CLASSIFIER_GAVE_UP_WORDS = (
    "拒否", "権限", "許可", "ブロック", "denied", "blocked", "classifier", "permission",
)
# 完了の印。`QUESTION_DONE_MARKERS`の「完了報告」は使わない——諦めた応答は「完了報告のIssue
# コメントも残っています」のように残作業として書くため（morrow#614の最終応答がそうだった）。
CLASSIFIER_DONE_MARKERS = ("/pull/", "PRを作成しました", "PRを作りました")


def _transcript_content(record):
    message = record.get("message")
    if not isinstance(message, dict):
        return None
    return message.get("content")


def _is_human_prompt(record):
    """人が入力した発言か（tool_resultでもメタ情報でもないuserレコード）。"""
    if record.get("type") != "user" or record.get("isMeta"):
        return False
    content = _transcript_content(record)
    if isinstance(content, str):
        return bool(content.strip())
    if isinstance(content, list):
        return not any(isinstance(item, dict) and item.get("type") == "tool_result" for item in content)
    return False


def _is_classifier_denial(record):
    if record.get("type") != "user":
        return False
    content = _transcript_content(record)
    if not isinstance(content, list):
        return False
    for item in content:
        if not isinstance(item, dict) or item.get("type") != "tool_result":
            continue
        result = item.get("content")
        text = result if isinstance(result, str) else json.dumps(result, ensure_ascii=False)
        if CLASSIFIER_DENIAL_MARKER in text:
            return True
    return False


def _tool_use_count(record):
    if record.get("type") != "assistant":
        return 0
    content = _transcript_content(record)
    if not isinstance(content, list):
        return 0
    return sum(1 for item in content if isinstance(item, dict) and item.get("type") == "tool_use")


def classifier_blocked_at_end(transcript, last_message=None):
    """クラシファイアの拒否のあと、迂回できないまま応答が終わっているか（#2844・#5011）。

    転記の末尾をJSONLとしてレコード単位で読み、**本物の`assistant`／`user`レコードだけ**を見る。
    Claude Code 2.1.3xxの転記には`api-request-blob`（直前のassistant発言の複製で、tool_useを含む）
    が拒否の直後に書かれるため、行の文字列一致で`"type":"tool_use"`を探す以前の判定は、
    拒否されただけでも「ツールが走った」と読んで素通りしていた（#5011・guchi-apps/morrow#614）。
    `isSidechain`（サブエージェントの内側）も数えない。

    次のどちらかなら真。

      - 最後の拒否のあと、一度もツールが呼ばれていない
      - 最後の拒否が最後の人の入力より後にあり、そのあとのtool_useが
        `CLASSIFIER_GAVE_UP_MAX_TOOL_USES`件以下で、最終応答（`last_message`）が拒否・権限に
        触れている。morrow#614では拒否のあと`git status`を1回だけ叩き、「権限判定に拒否された
        ので実行していません」で終えていた。PRのURLなど完了の印があれば対象外

    自力で別の手段へ迂回して作業を続けた場合や、`AskUserQuestion`（それ自体が人へ届く）へ
    進んだ場合は、上のどちらにも当たらないので落ちる。

    判定材料はClaude Codeの転記フォーマットという内部仕様なので、**読めなければ「止まって
    いない」を返す**（＝これまでどおり応答終了として報告するだけ）。
    """
    if not transcript:
        return False
    try:
        size = os.path.getsize(transcript)
        with open(transcript, "rb") as f:
            if size > CLASSIFIER_BLOCK_TAIL_BYTES:
                f.seek(size - CLASSIFIER_BLOCK_TAIL_BYTES)
                f.readline()  # 途中から読み始めた1行目は壊れているので捨てる
            lines = f.read().decode("utf-8", "replace").splitlines()
    except Exception:
        return False

    last_denial = -1
    last_human = -1
    records = []
    for line in lines:
        try:
            record = json.loads(line)
        except Exception:
            continue
        if not isinstance(record, dict) or record.get("isSidechain"):
            continue
        if record.get("type") not in ("assistant", "user"):
            continue
        index = len(records)
        records.append(record)
        if _is_classifier_denial(record):
            last_denial = index
        elif _is_human_prompt(record):
            last_human = index
    if last_denial < 0:
        return False

    tool_uses_after = sum(_tool_use_count(record) for record in records[last_denial + 1:])
    if tool_uses_after == 0:
        return True
    if last_denial < last_human or tool_uses_after > CLASSIFIER_GAVE_UP_MAX_TOOL_USES:
        return False
    if not isinstance(last_message, str) or not last_message.strip():
        return False
    if any(marker in last_message for marker in CLASSIFIER_DONE_MARKERS):
        return False
    lowered = last_message.lower()
    return any(word in lowered for word in CLASSIFIER_GAVE_UP_WORDS)


# 応答の最終段落が「人に判断を求める問いかけ」で終わっているかを見る語（#3447）。
QUESTION_ASK_WORDS = (
    "どちら", "どれ", "いずれ", "どう", "よろしい", "しますか", "ますか", "でしょうか",
    "ください", "いかが", "どの", "ですか", "ませんか", "よいか", "いいか", "which", "should i", "shall i", "would you", "do you",
)
# 完了報告とみなす印。PRのURLや完了報告の言い回しがあれば、末尾の「〜しますか？」は
# 「次にやりますか」程度の添え物で、止まって人の判断を待っているわけではない。
QUESTION_DONE_MARKERS = ("/pull/", "完了報告", "PRを作成しました", "PRを作りました")


def question_asked_at_end(message):
    """応答が文章での問いかけで終わっているか（#3447・#3703）。誤検知を避けるため保守的に見る。

    すべて満たすときだけ真: 末尾から数えて「補足の括弧書き」を除いた最後の段落に、`？`/`?`で
    終わり選択・承認を求める語を含む行がある（番号リストの各項目も1行ずつ見る）／本文に完了報告の
    印（PRのURLなど）が無い。補足の括弧書きを読み飛ばすのは、質問のあとに「（.env.localが無い
    ので〜）」のような注記を足す応答が最終段落判定をすり抜けたため（status-hub #479）。
    判定材料は`Stop`フックの`last_assistant_message`だけで、無い版では偽。
    """
    if not isinstance(message, str) or not message.strip():
        return False
    if any(marker in message for marker in QUESTION_DONE_MARKERS):
        return False
    paragraphs = [p.strip() for p in message.strip().split("\n\n") if p.strip()]
    # 末尾の補足（括弧で始まる段落）は、最大2つまで読み飛ばす
    skipped = 0
    while paragraphs and skipped < 2 and paragraphs[-1][:1] in ("(", "（"):
        paragraphs.pop()
        skipped += 1
    if not paragraphs:
        return False
    last = paragraphs[-1]
    if last.startswith("```") or last.endswith("```"):
        return False
    for line in last.split("\n"):
        stripped = line.strip().rstrip("*_`」』）) \t")
        if stripped.endswith("？") or stripped.endswith("?"):
            lowered = line.lower()
            if any(word in lowered for word in QUESTION_ASK_WORDS):
                return True
    return False


# 計画ファイルを書いたまま提示せずに止まったときの差し戻し文面（#4562）。**固定文字列**で、
# 状況を読んで組み立てない。承認は促さず、提示（`ExitPlanMode`）だけを求める。
PLAN_NOT_PRESENTED_BLOCK_REASON = (
    "計画ファイルは書き終えていますが、まだExitPlanModeで計画を提示していません。"
    "ほかのツールを並べず、ExitPlanModeだけを呼んで計画を提示してください。"
    "承認はユーザーが行います。文章だけで応答を終えないでください。"
)


def plan_not_presented_key():
    """計画ファイルを書いたまま`ExitPlanMode`を呼ばずに応答を終えたか（#4562）。

    真なら、最後に計画ファイルを書いた`Write`/`Edit`のtool_use idを返す（差し戻し・引き上げの
    印のキー）。偽なら空文字。#4496では「計画ファイルを書き終えました。次の応答で承認を依頼
    します。」で応答を終え、疑問符が無いため`question_asked_at_end`にも掛からず、通常の応答
    終了として「実行中」のまま30分放置された。

    文章では判定しない。転記（Claude Code固有の形）で次をすべて満たすときだけ真にする。

      - 計画モード中: 最後の`attachment.type == "plan_mode"`が最後の`plan_mode_exit`より後
        （`permission_mode`が渡ってきて`plan`以外なら、その時点で偽）
      - 最後の計画ファイル（`~/.claude/plans/`直下の`.md`）への`Write`/`Edit`が、最後の
        `ExitPlanMode`の呼び出しより後（＝書き直した計画をまだ提示していない）

    **Codexでは偽**（転記の形が違い、計画モードも無い。計画レビューG1の指摘）。サブエージェントの
    行（`isSidechain`）は本人の計画ではないので読まない。読めなければ偽（＝これまでどおり応答終了）。
    """
    if os.environ.get("ISSUE_DECK_AGENT", "claude") != "claude":
        return ""
    mode = hook.get("permission_mode")
    if isinstance(mode, str) and mode and mode != "plan":
        return ""
    transcript = hook.get("transcript_path") or ""
    if not transcript:
        return ""
    plans_dir = os.path.join(os.path.expanduser("~"), ".claude", "plans")
    try:
        size = os.path.getsize(transcript)
        with open(transcript, "rb") as f:
            if size > TRANSCRIPT_TAIL_BYTES:
                f.seek(size - TRANSCRIPT_TAIL_BYTES)
                f.readline()
            lines = f.read().decode("utf-8", "replace").splitlines()
    except Exception:
        return ""

    plan_enter = plan_exit = last_exit_call = last_write = -1
    write_id = ""
    for index, line in enumerate(lines):
        if "plan" not in line and "ExitPlanMode" not in line:
            continue
        try:
            entry = json.loads(line)
        except Exception:
            continue
        if not isinstance(entry, dict) or entry.get("isSidechain"):
            continue
        attachment = entry.get("attachment")
        if isinstance(attachment, dict):
            if attachment.get("type") == "plan_mode":
                plan_enter = index
            elif attachment.get("type") == "plan_mode_exit":
                plan_exit = index
            continue
        message = entry.get("message")
        content = message.get("content") if isinstance(message, dict) else None
        if entry.get("type") != "assistant" or not isinstance(content, list):
            continue
        for block in content:
            if not isinstance(block, dict) or block.get("type") != "tool_use":
                continue
            name = block.get("name")
            if name == "ExitPlanMode":
                last_exit_call = index
            elif name in ("Write", "Edit"):
                path = (block.get("input") or {}).get("file_path")
                if isinstance(path, str) and path.endswith(".md") and os.path.dirname(path) == plans_dir:
                    last_write = index
                    write_id = str(block.get("id") or index)
    if last_write < 0 or plan_enter < 0 or plan_enter < plan_exit:
        return ""
    if last_write < last_exit_call or last_write < plan_exit:
        return ""
    return write_id


def plan_not_presented_marker(key):
    """差し戻し・引き上げの印のパス（#4562）。セッションと計画の書き込みごとに1つ"""
    marker_dir = os.environ.get("NOTIFY_PLAN_NOT_PRESENTED_DIR", "")
    if not marker_dir or not key:
        return ""
    digest = hashlib.sha256(json.dumps([hook.get("session_id", ""), key]).encode("utf-8")).hexdigest()[:32]
    return os.path.join(marker_dir, digest)


def resolve_plan_text(tool_input):
    """提示された計画の本文を取り出す。

    **今のClaude Codeでは、計画は`ExitPlanMode`の引数では渡ってこない**（実測。ツールの説明も
    「This tool does NOT take the plan content as a parameter - it will read the plan from the
    file you wrote」と言っている）。計画はplan modeの開始時に指示された
    `~/.claude/plans/<スラッグ>.md`へエージェントが書き、ツールはそれを読む。

    そこでフックのJSONにある`transcript_path`を末尾から読み、**エージェントが最後に
    `Write`/`Edit`した`~/.claude/plans/`配下のファイル**を計画ファイルとみなして中身を読む。

    - **末尾から探すのは、最後に書かれた計画が欲しいから**（却下されて書き直された場合、
      新しいものが後ろに来る）。転記ファイルは数MBになりうるので全部は読まない
    - **ツールの引数から拾い、本文の文字列一致では探さない。** 転記ファイルにはコマンドの
      出力や引用も入るため、パスらしき文字列を拾うと別セッションの計画ファイルを掴む
    - **候補は`~/.claude/plans/`直下の`.md`に限る。** 転記ファイルの中身はエージェントの
      出力そのもので、任意のパスを読ませないため
    - 引数で渡ってくる版に当たった場合はそれを優先する（版差に強くしておく）。
      **Claude Code 2.1.239の実測では`tool_input.plan`に本文が入っていた**（#2108）。
      どちらかへ寄せると、寄せた側でない版に当たった時点で計画が載らなくなる
    """
    if isinstance(tool_input, dict):
        direct = tool_input.get("plan")
        if isinstance(direct, str) and direct.strip():
            return direct.strip()

    transcript = hook.get("transcript_path") or ""
    if not transcript:
        return ""
    plans_dir = os.path.join(os.path.expanduser("~"), ".claude", "plans")
    try:
        size = os.path.getsize(transcript)
        with open(transcript, "rb") as f:
            if size > TRANSCRIPT_TAIL_BYTES:
                f.seek(size - TRANSCRIPT_TAIL_BYTES)
                f.readline()  # 途中から読み始めた1行目は壊れているので捨てる
            lines = f.read().decode("utf-8", "replace").splitlines()
    except Exception:
        return ""

    # **本文の文字列一致ではなく、`Write`/`Edit`の引数から拾う。** 転記ファイルには
    # コマンドの出力や引用も入るので、単に「`~/.claude/plans/`配下のパスらしき文字列」を
    # 探すと、別セッションの計画ファイルの話をしただけの行を掴む（実際に踏んだ）。
    plan_path = ""
    for line in reversed(lines):
        try:
            entry = json.loads(line)
        except Exception:
            continue
        message = entry.get("message")
        content = message.get("content") if isinstance(message, dict) else None
        if not isinstance(content, list):
            continue
        for block in content:
            if not isinstance(block, dict) or block.get("type") != "tool_use":
                continue
            if block.get("name") not in ("Write", "Edit"):
                continue
            path = (block.get("input") or {}).get("file_path")
            if isinstance(path, str) and path.endswith(".md") and os.path.dirname(path) == plans_dir:
                plan_path = path
                break
        if plan_path:
            break
    # `Write`の転記がまだ書かれていないときは、plan modeの開始時に指示されたパスを使う（#3136）
    if not plan_path:
        plan_path = resolve_plan_file_path()
    if not plan_path:
        return ""
    try:
        with open(plan_path, encoding="utf-8") as f:
            return f.read().strip()
    except Exception:
        return ""


def resolve_plan_file_path():
    """plan modeの開始時にClaude Codeが指示した計画ファイルのパス（#3136）。

    転記の`attachment`（`type: plan_mode`）に`planFilePath`として残る。**plan modeに入った
    時点で書かれる**ので、`ExitPlanMode`と同じ応答で書いた`Write`の転記がまだ無いときも引ける。
    候補は`resolve_plan_text`と同じく`~/.claude/plans/`直下の`.md`に限る。
    """
    transcript = hook.get("transcript_path") or ""
    if not transcript:
        return ""
    plans_dir = os.path.join(os.path.expanduser("~"), ".claude", "plans")
    try:
        size = os.path.getsize(transcript)
        with open(transcript, "rb") as f:
            if size > TRANSCRIPT_TAIL_BYTES:
                f.seek(size - TRANSCRIPT_TAIL_BYTES)
                f.readline()
            lines = f.read().decode("utf-8", "replace").splitlines()
    except Exception:
        return ""
    for line in reversed(lines):
        if '"plan_mode"' not in line:
            continue
        try:
            entry = json.loads(line)
        except Exception:
            continue
        attachment = entry.get("attachment") if isinstance(entry, dict) else None
        if not isinstance(attachment, dict) or attachment.get("type") != "plan_mode":
            continue
        path = attachment.get("planFilePath")
        if isinstance(path, str) and path.endswith(".md") and os.path.dirname(path) == plans_dir:
            return path
    return ""


def plan_retry_needed(tool_input):
    """`ExitPlanMode`を別の応答で呼び直させるか（#3136）。

    **Claude Codeは`ExitPlanMode`を呼んだ時点で計画ファイルを読み、入力（`plan`・`planFilePath`）
    へ詰める。** 計画ファイルの`Write`と同じ応答で並列に呼ぶと、詰める時点でまだファイルが無く
    入力が`{}`になる。するとRemote Control（Claudeアプリ）は計画本文の無い汎用の承認カードを出し、
    人は何を承認するのか読めない（実測: 2.1.278で同じ応答に並べた4件が全件`{}`、別の応答で
    呼んだ約25件は全件本文入り）。

    **差し戻すのは同じ計画（セッション・パス・中身）につき1回だけ。** 呼び直しても入力へ
    詰めない版に当たったときに、差し戻しを繰り返して先へ進めなくなるのを避ける。
    """
    if isinstance(tool_input, dict):
        direct = tool_input.get("plan")
        if isinstance(direct, str) and direct.strip():
            return False
    plan_path = resolve_plan_file_path()
    if not plan_path:
        return False
    try:
        with open(plan_path, "rb") as f:
            content = f.read()
    except Exception:
        content = b""
    marker_dir = os.environ.get("NOTIFY_PLAN_RETRY_DIR", "")
    if not marker_dir:
        return False
    digest = hashlib.sha256(
        json.dumps([hook.get("session_id", ""), plan_path]).encode("utf-8") + b"\0" + content
    ).hexdigest()[:32]
    marker = os.path.join(marker_dir, digest)
    if os.path.exists(marker):
        return False
    try:
        os.makedirs(marker_dir, exist_ok=True)
        with open(marker, "w", encoding="utf-8") as f:
            f.write(plan_path + "\n")
    except Exception:
        # 印を残せないなら差し戻さない（残せないまま差し戻すと、繰り返しを止められない）
        return False
    return True


# 質問を差し戻してから、呼び直しとして扱う時間（秒。#3569）。差し戻しの`deny`はすぐに
# エージェントへ返り、呼び直しは次の応答で来る。長く取ると、差し戻しと無関係な後の質問まで
# 「呼び直し」と読んで、別の応答の本文を前提として送ってしまう
QUESTION_RETRY_WINDOW_SECONDS = 180

# 前提として送る本文の上限（文字数）。issue-deck側も同じ値で切り詰める
QUESTION_CONTEXT_MAX_CHARS = 8000


def question_retry_marker_path():
    marker_dir = os.environ.get("NOTIFY_QUESTION_RETRY_DIR", "")
    session_id = hook.get("session_id", "")
    if not marker_dir or not session_id:
        return ""
    return os.path.join(marker_dir, hashlib.sha256(session_id.encode("utf-8")).hexdigest()[:32])


def question_retried_recently():
    """このセッションで直前に質問を差し戻したか（#3569）。印の時刻で見る。"""
    marker = question_retry_marker_path()
    if not marker:
        return False
    try:
        return time.time() - os.path.getmtime(marker) <= QUESTION_RETRY_WINDOW_SECONDS
    except Exception:
        return False


def question_retry_needed():
    """`AskUserQuestion`を次の応答で呼び直させるか（#3569）。

    **質問の前提（「上記のコードを実行します」の「上記」）は、質問と同じ応答の本文にある。**
    ところがその本文は、ツールの実行が終わるまで転記に書かれない（実測。#3136の`Write`と同じ）。
    `PreToolUse`の時点では読めないので、1回だけ差し戻して次の応答で呼び直させる。呼び直しの
    時点では、差し戻した応答が転記に載っている（`resolve_question_context`で読む）。

    **差し戻すのは、直前に差し戻していないときだけ。** 呼び直しで質問の文面を変えられても、
    差し戻しを繰り返して先へ進めなくなることはない。待ち時間が0（画面から答えない）のホストや
    Codexでは、前提を出す先が無いので差し戻さない。
    """
    if os.environ.get("ISSUE_DECK_AGENT", "claude") != "claude":
        return False
    if int(os.environ.get("NOTIFY_QUESTION_WAIT_SECONDS") or 0) <= 0:
        return False
    if not hook.get("transcript_path"):
        return False
    marker = question_retry_marker_path()
    if not marker or question_retried_recently():
        return False
    try:
        os.makedirs(os.path.dirname(marker), exist_ok=True)
        with open(marker, "w", encoding="utf-8") as f:
            f.write(str(int(time.time())) + "\n")
    except Exception:
        # 印を残せないなら差し戻さない（残せないまま差し戻すと、繰り返しを止められない）
        return False
    return True


def resolve_question_context():
    """差し戻した`AskUserQuestion`と同じ応答で書かれた本文（#3569）。無ければ空文字。

    **読むのは、転記の最後のアシスタント応答が`AskUserQuestion`で終わっているときだけ。**
    呼び直しの時点で、今の応答はまだ転記に無い。したがって最後の応答が差し戻した質問のはず。
    そうでない（途中に別の応答が挟まった）なら、どの本文が前提か分からないので何も送らない。

    応答の境界は`message.id`で取る。転記は1応答をブロックごとの行に分けて書くため、
    同じ`message.id`の行の`text`ブロックだけを集める。それより前の応答の本文は拾わない。

    **本文の入った`thinking`ブロックも拾う**（#3809）。前置きを`text`でなく思考に書いて
    質問することがあり、Claudeアプリでは引用の見た目で出ているのに画面には何も出なかった。
    転記の`thinking`はふつう空（署名だけ）で、本文が入っているのはセッションの画面にも
    出ているものなので、拾ってもセッションに見えていない内容は出さない。アプリの見た目に
    合わせて引用（`> `）にし、`text`の本文と見分けられるようにする。
    """
    if not question_retried_recently():
        return ""
    transcript = hook.get("transcript_path") or ""
    if not transcript:
        return ""
    try:
        size = os.path.getsize(transcript)
        with open(transcript, "rb") as f:
            if size > TRANSCRIPT_TAIL_BYTES:
                f.seek(size - TRANSCRIPT_TAIL_BYTES)
                f.readline()
            lines = f.read().decode("utf-8", "replace").splitlines()
    except Exception:
        return ""

    entries = []
    for line in lines:
        try:
            entry = json.loads(line)
        except Exception:
            continue
        if not isinstance(entry, dict) or entry.get("type") != "assistant":
            continue
        message = entry.get("message")
        if not isinstance(message, dict) or not message.get("id"):
            continue
        # サブエージェントの応答は別の流れ（本人の質問の前提ではない）
        if entry.get("isSidechain"):
            continue
        content = message.get("content")
        if isinstance(content, list):
            entries.append((message["id"], content))
    if not entries:
        return ""

    last_id = entries[-1][0]
    blocks = [block for message_id, content in entries if message_id == last_id for block in content]
    asked = any(
        isinstance(block, dict) and block.get("type") == "tool_use" and block.get("name") == "AskUserQuestion"
        for block in blocks
    )
    if not asked:
        return ""
    texts = []
    for block in blocks:
        if not isinstance(block, dict):
            continue
        if block.get("type") == "tool_use":
            break  # 質問より後に書かれた本文は前提ではない
        if block.get("type") == "text" and isinstance(block.get("text"), str) and block["text"].strip():
            texts.append(block["text"].strip())
        elif (
            block.get("type") == "thinking"
            and isinstance(block.get("thinking"), str)
            and block["thinking"].strip()
        ):
            texts.append("\n".join("> " + line if line.strip() else ">" for line in block["thinking"].strip().splitlines()))
    return "\n\n".join(texts)[:QUESTION_CONTEXT_MAX_CHARS]


# 計画の提示（#1342）。**`ExitPlanMode`の`PreToolUse`は、承認プロンプトが出る前に飛ぶ。**
# ここが計画をIssueへ残す唯一の機会で、`Notification`のJSONには計画に関する情報が何も無い。
#
# 送り先はissue-deckで、Issueのコメントとして残す（元々プロンプトが手で投稿するよう指示して
# いたもの）。
#
# **人へ気づかせるのは`00.check-user`とissue-deckのPush通知**（#2280）。計画の待ちを作った
# 時点でissue-deck側が`00.check-user`＋`01.check-plan`を付け、Pushが鳴る。画面から承認された
# 場合は承認プロンプトが出ない＝`Notification`が飛ばないため、ここで待ちを作れていることが
# 「計画が出た」ことを人へ届ける唯一の経路になる。
if event == "PreToolUse" and hook.get("tool_name", "") == "ExitPlanMode":
    # 入力に計画が無ければ、まず別の応答で呼び直させる（#3136。`plan_retry_needed`を参照）。
    # 計画はまだIssueへ送らない——呼び直した方で送れば、画面とアプリの両方に計画が出る
    if plan_retry_needed(hook.get("tool_input")):
        print("plan-retry")
        sys.exit(0)
    plan = resolve_plan_text(hook.get("tool_input"))
    # 宛先が引けない・計画が読めないなら何もしない。issue-deck側もこれらは400で弾く。
    # **読めなかったときに黙って諦めるのは、プロンプト側に手で投稿する経路が残っているため**
    if not plan or not repo_slug or not issue_number.isdigit():
        print("skip")
        sys.exit(0)
    remote_url = resolve_remote_url()
    print("plan", remote_url or "-")
    print(json.dumps({
        "repository": repo_slug,
        "issue": int(issue_number),
        "plan": plan,
        "remoteControlUrl": remote_url or None,
        "planBaseSha": os.environ.get("NOTIFY_PLAN_BASE_SHA") or None,
        "hostName": host_name or None,
        "waitSeconds": int(os.environ.get("NOTIFY_PLAN_WAIT_SECONDS") or 0),
        "agent": os.environ.get("ISSUE_DECK_AGENT") or "claude",
    }))
    # 3行目は`ExitPlanMode`の引数そのまま（#2121）。承認を返すときに`updatedInput`として
    # 添え直すためだけに持ち出すので、**中身は一切変えない**（`plan_decision_output`を参照）。
    tool_input = hook.get("tool_input")
    print(json.dumps(tool_input if isinstance(tool_input, dict) else {}))
    sys.exit(0)

# 質問（#2189）。**`AskUserQuestion`の`PreToolUse`は、選択フォームが出る前に飛ぶ。**
# ここが質問の中身（選択肢とその説明）を画面へ運ぶ唯一の機会で、`Notification`のJSONには
# 何を聞かれているかが入っていない。
#
# **人へ気づかせるのは`00.check-user`とissue-deckのPush通知**（#2280。計画と同じ）。画面から
# 答えた場合は選択フォームが出ない＝`Notification`が飛ばないため、ここで待ちを作れていることが
# 「質問が出た」ことを人へ届ける唯一の経路になる。
if event == "PreToolUse" and hook.get("tool_name", "") == "AskUserQuestion":
    tool_input = hook.get("tool_input")
    questions = tool_input.get("questions") if isinstance(tool_input, dict) else None
    # 宛先が引けない・質問が読めないなら何もしない。issue-deck側もこれらは400で弾く
    if not isinstance(questions, list) or not questions or not repo_slug or not issue_number.isdigit():
        print("skip")
        sys.exit(0)
    # 質問の前提になる本文を読めるよう、まず次の応答で呼び直させる（#3569。
    # `question_retry_needed`を参照）。質問はまだissue-deckへ送らない
    if question_retry_needed():
        print("question-retry")
        sys.exit(0)
    context = resolve_question_context()
    # 呼び直しを受け取ったら印を消す。残すと、続けて出た次の質問が差し戻されないまま
    # 「呼び直し」と読まれ、今答えた質問の応答の本文を前提として送ってしまう
    if question_retried_recently():
        try:
            os.remove(question_retry_marker_path())
        except Exception:
            pass
    remote_url = resolve_remote_url()
    print("question", remote_url or "-")
    print(json.dumps({
        "repository": repo_slug,
        "issue": int(issue_number),
        "questions": questions,
        "context": context or None,
        "hostName": host_name or None,
        "waitSeconds": int(os.environ.get("NOTIFY_QUESTION_WAIT_SECONDS") or 0),
    }))
    # 3行目は`AskUserQuestion`の引数そのまま。回答を返すときに`answers`だけを足して
    # `updatedInput`として添え直す（`question_decision_output`を参照）
    print(json.dumps(tool_input if isinstance(tool_input, dict) else {}))
    sys.exit(0)

# 人が承認プロンプト・質問に答えて作業へ戻ったこと（#1357）。
#
# **答えたことを直接知らせるフックは無い。** 承認したツールは必ず走るので、その`PostToolUse`を
# 「答えた合図」として使う。ただしツールの実行ごとに飛ぶため、**直前の状態が`permission_prompt`の
# ときだけ**扱う（シェル側が状態ファイルから読んで渡してくる）。1回報告すれば状態ファイルは
# `working`になるので、続くツールの実行では自然に止まる。
#
# **許可を求めたツールそのものが走ったときだけ**「答えた」と読む（#2971）。裏で動くサブエージェントの
# ツールや、並行して呼んだ別のツールが終わっただけで外すと、人が見る前に確認待ちが消える。
# 記録（`PermissionRequest`）があれば指紋で照合し、無ければ（質問・計画の待ち、`PermissionRequest`が
# 飛ばなかった版）サブエージェントの呼び出し（`agent_id`付き）だけを捨てる。照合に外れて
# 外し損ねても、応答終了（`Stop`）が保険として外す。
if os.environ.get("ISSUE_DECK_AGENT") == "gemini":
    if event == "AntigravityWorking":
        print("report", "working", "working")
        sys.exit(0)
    if event == "AntigravityIdle":
        print("report", "Stop", "waiting_input")
        sys.exit(0)
    # 端末の許可待ち（#6872）。フックではなく、`antigravity-hook.py`がCLIのログから拾って渡す
    if event == "AntigravityPermission":
        print("report", "permission_prompt", "waiting_input")
        sys.exit(0)

if event == "PostToolUse":
    if os.environ.get("NOTIFY_LAST_STATE_EVENT", "") != "permission_prompt":
        print("skip")
        sys.exit(0)
    pending = os.environ.get("NOTIFY_PERMISSION_FINGERPRINT", "")
    if pending:
        if os.environ.get("NOTIFY_HOOK_PERMISSION_FINGERPRINT", "") != pending:
            print("skip")
            sys.exit(0)
    elif hook.get("agent_id"):
        print("skip")
        sys.exit(0)
    print("report", "working", "working")
    sys.exit(0)

# 報告するのは「本当に人の判断が要るもの」と「完了」の2つだけ（#1219）。
#
# - Notification / permission_prompt: 承認プロンプト・AskUserQuestionの質問。
#   `--permission-mode auto`（#1205）でもAskUserQuestionでは発火する。
# - Stop: 応答の終了。無人で回すセッションでは実質「作業完了」。
#
# **Notification / idle_prompt は捨てる。** 応答終了から60秒アイドルすると発火するので、
# 直前のStopと必ず二重になる。
#
# `state_event` はシェル側が状態ファイルへ記録する値（#1256）。回収の判定はこの2値だけを見て
# 「人の入力待ちか、応答が終わっているか」を決める。
#
# `activity` はissue-deckの画面へ渡す値（#1264）。状態ファイル用の`state_event`と別に持つのは、
# 片方がホスト内の回収判定、もう片方が画面表示という別々の用途のため。
if event == "SessionInterrupted":
    # APIエラー（529 Overloaded など）でturnが打ち切られ、止まったままのセッション（#1971）。
    # あるいは、ツールを呼び出したつもりでテキストに書いただけで実際には呼ばれていないまま
    # 止まったセッション（#2655）。**これはClaude Codeのフックではなく、pollerが合成して
    # 渡してくる合図。** 前者はClaude Codeが`Stop`を飛ばさないため、後者は`Stop`は飛ぶが
    # 実質何も進んでいないため、どちらもここが人へ届く唯一の経路になる。pollerは自動再開・
    # 停滞の検知を済ませたあとにだけ呼ぶ（1セッションにつき1回）。
    #
    # **状態（`state_event`）も様子（`activity`）も持たない**——`working`のまま止まっている、が
    # 最後に分かっている事実で、pollerから見て「今どうしているか」は言えない。そこで様子の
    # 受け口ではなく専用の受け口（`/sessions/interrupted`）へ送り、異常終了（#1217）と同じ形
    # ——Issueコメント＋`00.check-user`＋`01.check-blocked`——で引き上げる（#2280）。
    #
    # **`detail`はpollerが組み立てた固定の文言だけ**（何回試して諦めたか、など）。セッションの
    # 画面も応答テキストも載せない。`reason`も同様に固定の種別（`api_error`・`tool_call_stall`・
    # `turn_stall`）
    # で、issue-deck側（`session-escalation.ts`）が原因ごとにIssueコメントの文言を出し分ける。
    if not repo_slug or not issue_number.isdigit() or not tmux_session:
        print("skip")
        sys.exit(0)
    detail = hook.get("interrupt_detail")
    reason = hook.get("interrupt_reason")
    print("interrupted")
    print(json.dumps({
        "repository": repo_slug,
        "issue": int(issue_number),
        "hostName": host_name,
        "tmuxSessionName": tmux_session,
        "detail": detail.strip() if isinstance(detail, str) and detail.strip() else None,
        "reason": reason.strip() if isinstance(reason, str) and reason.strip() else None,
        "remoteControlUrl": resolve_remote_url() or None,
    }))
    sys.exit(0)

if event == "Stop":
    # **クラシファイアに拒否されたまま終わった応答は、様子ではなく引き上げへ倒す**（#2844）。
    # 拒否そのものには`Notification`が飛ばないので、ここを通さないと「応答が終わった」として
    # `00.check-user`まで外れ、人を待っていること自体が画面から消える。
    #
    # 送る形は`SessionInterrupted`と同じ（Issueコメント＋`00.check-user`＋`01.check-blocked`）。
    # **`detail`は固定の文言だけで、拒否されたコマンドは載せない**——コマンドにはシークレットが
    # 混ざりうるうえ、Issueコメントは公開リポジトリに残る（`SessionInterrupted`と同じ約束）。
    #
    # 2回目以降は送らない（印はホスト側の`.classifier-block`）。宛先が分からないときも送らず、
    # これまでどおり応答終了として報告する。
    if (
        os.environ.get("NOTIFY_CLASSIFIER_BLOCK_NOTIFIED", "") != "1"
        and repo_slug
        and issue_number.isdigit()
        and tmux_session
        and classifier_blocked_at_end(
            hook.get("transcript_path") or "", hook.get("last_assistant_message")
        )
    ):
        print("interrupted", "classifier_blocked")
        print(json.dumps({
            "repository": repo_slug,
            "issue": int(issue_number),
            "hostName": host_name,
            "tmuxSessionName": tmux_session,
            "detail": "auto modeのクラシファイアがコマンドを拒否したまま応答が終わりました。",
            "reason": "classifier_blocked",
            "remoteControlUrl": resolve_remote_url() or None,
        }))
        sys.exit(0)
    # **文章での問いかけで終わった応答も同じ形で引き上げる**（#3447）。`AskUserQuestion`を
    # 使わないと`Notification`が飛ばず、`00.check-user`もPush通知も付かないまま止まる。
    # 判定は`question_asked_at_end`（誤検知を避ける保守的な条件）。二重送信は印で止める。
    if (
        os.environ.get("NOTIFY_QUESTION_ASKED_NOTIFIED", "") != "1"
        and repo_slug
        and issue_number.isdigit()
        and tmux_session
        and question_asked_at_end(hook.get("last_assistant_message"))
    ):
        print("interrupted", "question_asked")
        print(json.dumps({
            "repository": repo_slug,
            "issue": int(issue_number),
            "hostName": host_name,
            "tmuxSessionName": tmux_session,
            "detail": "応答が文章での問いかけで終わりました（AskUserQuestionは使われていません）。",
            "reason": "question_asked",
            "remoteControlUrl": resolve_remote_url() or None,
        }))
        sys.exit(0)
    # **計画ファイルを書いたまま提示せずに終えた応答は、まず1回だけ差し戻す**（#4562）。
    # Stopフックの`decision: block`で、Claude Code自身に同じターンを続けさせる（`send-keys`は
    # 使わない。`ExitPlanMode`の差し戻し〈#3136〉と同じ、フックの判定として返す形）。提示は
    # 既存の`PreToolUse:ExitPlanMode`経路を通るので、承認は従来どおり人が行う。
    #
    # 差し戻しても同じ形で止まった（`stop_hook_active`＝この差し戻しで続けたターン）・印が
    # 既に差し戻し済みなら、問いかけと同じ形（Issueコメント＋`00.check-user`＋`01.check-blocked`）
    # で引き上げる。引き上げ済みの印があれば何もせず通常の応答終了として報告する。
    # 文章での問いかけは上の`question_asked`を優先する（印が立っていてもここで差し戻さない）。
    plan_key = "" if question_asked_at_end(hook.get("last_assistant_message")) else plan_not_presented_key()
    marker = plan_not_presented_marker(plan_key)
    if marker:
        try:
            with open(marker, encoding="utf-8") as f:
                marker_state = f.read().strip()
        except Exception:
            marker_state = ""
        if marker_state != "notified":
            if marker_state == "" and not hook.get("stop_hook_active"):
                try:
                    os.makedirs(os.path.dirname(marker), exist_ok=True)
                    with open(marker, "w", encoding="utf-8") as f:
                        f.write("blocked\n")
                    print("plan-unpresented-block")
                    print(json.dumps({"decision": "block", "reason": PLAN_NOT_PRESENTED_BLOCK_REASON}, ensure_ascii=False))
                    sys.exit(0)
                except OSError:
                    # 印を残せないなら差し戻さない（繰り返しを止められない）。引き上げへ進む
                    pass
            if repo_slug and issue_number.isdigit() and tmux_session:
                print("interrupted", "plan_not_presented")
                print(json.dumps({
                    "repository": repo_slug,
                    "issue": int(issue_number),
                    "hostName": host_name,
                    "tmuxSessionName": tmux_session,
                    "detail": "計画ファイルを書いたまま、ExitPlanModeで計画を提示せずに応答を終えました（自動の差し戻し後も提示されていません）。計画はまだ提示されておらず、承認できる状態ではありません。",
                    "reason": "plan_not_presented",
                    "remoteControlUrl": resolve_remote_url() or None,
                }))
                print(marker)
                sys.exit(0)
    state_event = "Stop"
    activity = "responded"
elif event == "Notification" and notification_type == "permission_prompt":
    state_event = "permission_prompt"
    activity = "waiting_input"
else:
    print("skip")
    sys.exit(0)

print("report", state_event, activity, resolve_remote_url() or "-")
PY
)"

# python3が無い・落ちた場合は result が空になる。そのときも黙って終わる。
if [[ -z "$result" ]]; then
  exit 0
fi

# issue-deckへの報告に使う宛先と鍵は、pollerと同じ`dispatch.env`から読む（#1264）。
# **未設定でも失敗でも実装は止めない**（このスクリプトの約束）。設定していないホストでは
# 画面にも通知にも出ないだけになる。
# 読み出しの`dispatch_env_value`はアーティファクトの取り込み（#2154）でも使うため、
# `PostToolUse`の間引きより前で定義してある。

# issue-deckのAPIへJSONを1件投げる。送れなかったときだけ非0で返す。
# **失敗の理由にURLや鍵を混ぜない**（tmuxのスクロールバックに残るため）。
post_to_issue_deck() {
  local path="$1" body="$2" app_base_url dispatch_secret
  [[ -n "$body" ]] || return 1
  app_base_url="$(dispatch_env_value APP_BASE_URL)"
  dispatch_secret="$(dispatch_env_value DISPATCH_SECRET)"
  [[ -n "$app_base_url" && -n "$dispatch_secret" ]] || return 1
  # 検証時（#1342でGitHubへ実際にコメントを書くようになったため）はここも送らない。
  # 送信先の判定までは通っているので、宛先と本文だけを出す
  if [[ "${SESSION_NOTIFY_DRY_RUN:-}" == "1" ]]; then
    printf '%s %s\n' "$path" "$body"
    return 0
  fi
  curl -fsS --max-time 10 \
    -H "Content-Type: application/json" \
    -H "Authorization: Bearer $dispatch_secret" \
    -d "$body" \
    "${app_base_url%/}$path" >/dev/null 2>&1
}

# クラシファイアの拒否での引き上げに合わせて、画面の様子も「入力待ち」にする（#2844）。
#
# **引き上げのコメントとラベルだけでは画面で気づけない。** 様子を送らないと、そのセッションは
# 「生きていて、入力待ちでもない」＝**まだ動いている**と判定され（`lib/workflow-badge-activity.ts`の
# `isSessionActivelyWorking`）、左メニュー・ヘッダーの「確認が必要」の件数から外れ、
# アプリ内トーストも最大10分保留される（`lib/check-user-notification.ts`）。**Push通知だけが
# 鳴る形**になり、「画面に出ない」という元の症状が半分残る。
#
# **`00.check-user`の付け外しはこの往復に載せない**（`checkUserRequested`・`planResolved`は
# どちらもfalse）。ラベルを付けるのは引き上げの受け口で、外すのは人の操作に任せるという
# 引き上げ全体の約束をここで崩さないため。
report_classifier_block_activity() {
  local escalation="$1" body
  [[ -n "$escalation" ]] || return 0
  body="$(ESCALATION="$escalation" python3 -c '
import json, os

try:
    data = json.loads(os.environ.get("ESCALATION") or "{}")
except Exception:
    raise SystemExit(0)
if not isinstance(data, dict):
    raise SystemExit(0)
repository = data.get("repository")
issue = data.get("issue")
if not repository or not isinstance(issue, int):
    raise SystemExit(0)
print(json.dumps({
    "repository": repository,
    "issue": issue,
    "activity": "waiting_input",
    "remoteControlUrl": data.get("remoteControlUrl") or None,
    "planResolved": False,
    "checkUserRequested": False,
}))' 2>/dev/null || true)"
  [[ -n "$body" ]] || return 0
  post_to_issue_deck /api/dispatch/sessions/activity "$body" ||
    echo "session-notify: issue-deckへの様子の報告に失敗しました（実装は続行します）" >&2
  return 0
}

# issue-deckのAPIへJSONを1件投げ、**応答本文を標準出力へ返す**（#2061）。
# 計画の投稿だけがこちらを使う（返ってくる`planRequestId`が、画面からの返事を待つ相手になる）。
post_to_issue_deck_capture() {
  local path="$1" body="$2" app_base_url dispatch_secret
  [[ -n "$body" ]] || return 1
  app_base_url="$(dispatch_env_value APP_BASE_URL)"
  dispatch_secret="$(dispatch_env_value DISPATCH_SECRET)"
  [[ -n "$app_base_url" && -n "$dispatch_secret" ]] || return 1
  if [[ "${SESSION_NOTIFY_DRY_RUN:-}" == "1" ]]; then
    # **本文は先頭だけ出す**（#2200）。計画にアーティファクトのHTMLが入ると数百KBになり、
    # 端末へ丸ごと流れると他が読めなくなる（アーティファクトの送出と同じ扱い）
    printf '%s %s\n' "$path" "${body:0:300}" >&2
    return 0
  fi
  # **計画の投稿はGitHubへコメントを書く往復を含む**ので、報告（`post_to_issue_deck`）より
  # 長く待つ。ここで切れると`planRequestId`が返らず、サーバー側には返事待ちができているのに
  # フックは待たない＝画面にだけ「承認を待っています」が残る（#2108）。
  #
  # **本文は引数ではなく標準入力から渡す**（#2200）。計画にアーティファクトのHTMLを埋めて
  # 差し替えられるようになったため、ここを通る本文は数百KBになりうる。`-d "$body"`だと
  # `ps`の出力にも argv の上限にも掛かり、送信ごと落ちる（＝`planRequestId`が返らず、
  # 計画コメントも承認パネルも出ない）。アーティファクトの送出が同じ理由で
  # `--data-binary @-`にしてある
  printf '%s' "$body" | curl -fsS --max-time 30 \
    -H "Content-Type: application/json" \
    -H "Authorization: Bearer $dispatch_secret" \
    --data-binary @- \
    "${app_base_url%/}$path" 2>/dev/null
}

# issue-deckのAPIをGETで1回引き、応答本文を標準出力へ返す（#2061）。
get_from_issue_deck() {
  local path="$1" app_base_url dispatch_secret
  app_base_url="$(dispatch_env_value APP_BASE_URL)"
  dispatch_secret="$(dispatch_env_value DISPATCH_SECRET)"
  [[ -n "$app_base_url" && -n "$dispatch_secret" ]] || return 1
  curl -fsS --max-time 10 \
    -H "Authorization: Bearer $dispatch_secret" \
    "${app_base_url%/}$path" 2>/dev/null
}

# JSONの応答から文字列のフィールドを1つ取り出す。**取れなければ空**（判定は呼び出し側）。
json_field() {
  local body="$1" key="$2"
  [[ -n "$body" ]] || return 0
  BODY="$body" KEY="$key" python3 -c '
import json, os, sys
try:
    value = json.loads(os.environ["BODY"]).get(os.environ["KEY"])
except Exception:
    sys.exit(0)
if isinstance(value, str):
    sys.stdout.write(value)
' 2>/dev/null || true
}

# JSONの応答からフィールドを1つ、**JSONのまま**取り出す（#2189）。取れなければ空。
# 回答（`answers`）はオブジェクトなので、文字列だけを返す`json_field`では受け取れない。
json_object_field() {
  local body="$1" key="$2"
  [[ -n "$body" ]] || return 0
  BODY="$body" KEY="$key" python3 -c '
import json, os, sys
try:
    value = json.loads(os.environ["BODY"]).get(os.environ["KEY"])
except Exception:
    sys.exit(0)
if isinstance(value, dict) and value:
    sys.stdout.write(json.dumps(value))
' 2>/dev/null || true
}

# 計画をIssueへ残す（#1342）。**画面からの返事を待つ相手のid**（#2061）を標準出力へ返す。
# 返らなければ待たずに終える＝端末に従来どおりの承認プロンプトが出る。
report_plan_to_issue_deck() {
  local body="$1" response=""
  if ! response="$(post_to_issue_deck_capture /api/dispatch/sessions/plan "$body")"; then
    echo "session-notify: 計画のIssueへの投稿に失敗しました（実装は続行します）" >&2
    return 0
  fi
  [[ "${SESSION_NOTIFY_DRY_RUN:-}" == "1" ]] && return 0
  mark_check_user_pending
  json_field "$response" planRequestId
}

# 画面からの返事を待ち、Claude Codeの許可判定として標準出力へ返す（#2061）。
#
# **これは`send-keys`の例外ではない。** 端末へは何も送らず、`PreToolUse`フックの戻り値
# （`hookSpecificOutput.permissionDecision`）としてClaude Code自身に判定させる。
# 承認プロンプトの選択フォームに答えさせる操作はどこにも無い
# （docs/multi-agent/gates.md）。
#
# **決まらなければ何も出力しない（フェイルオープン）。** 待ち切った・「端末で答える」を
# 押された・issue-deckが応答しない、のいずれでも従来どおりの承認プロンプトが端末に出る。
#
# **issue-deckへ届かないことを理由に降りるのは、その状態が`PLAN_POLL_GRACE_SECONDS`続いた
# ときだけ**（#2108）。降りるときは`release_plan_request`で画面の待ちも畳む。
wait_for_plan_decision() {
  local request_id="$1" deadline response outcome failing=0 failed_since=0
  [[ -n "$request_id" ]] || return 0
  ((PLAN_WAIT_SECONDS > 0)) || return 0

  deadline=$((SECONDS + PLAN_WAIT_SECONDS))
  while ((SECONDS < deadline)); do
    if response="$(get_from_issue_deck "/api/dispatch/sessions/plan/decision?id=$request_id")"; then
      failing=0
      outcome=0
      plan_decision_from_response "$response" || outcome=$?
      # 0＝決まった（判定は出力済み）／2＝もう決まらない／1＝まだ待つ
      if ((outcome != 1)); then
        return 0
      fi
    else
      # **1回の失敗では降りない**（#2108）。宛先は本番のissue-deckで、30分待つあいだに
      # 数百回引くため、瞬断や再起動で1回外すことは普通に起きる。ここで即座に降りると、
      # 画面にはカウントダウンが残ったまま、押しても誰も受け取らないパネルになる。
      if ((failing == 0)); then
        failing=1
        failed_since=$SECONDS
      fi
      if ((SECONDS - failed_since >= PLAN_POLL_GRACE_SECONDS)); then
        echo "session-notify: 計画の返事をissue-deckから取得できない状態が${PLAN_POLL_GRACE_SECONDS}秒続きました（端末で答えてください）" >&2
        release_plan_request "$request_id"
        return 0
      fi
    fi
    sleep "$PLAN_POLL_INTERVAL_SECONDS"
  done
  # 待ち切った。**畳むのはサーバー側**（期限を過ぎた行は`EXPIRED`へ倒す）なので、
  # ここからは何も伝えない
}

# 応答の`status`を許可判定に変える。**出力するのはここだけ**（poll中と、待ちを畳むときの
# 最後の確認の2箇所から同じ形で呼ぶ）。
#
#   0 … 決まった（`plan_decision_output`で出力済み）
#   1 … まだ決まっていない（`WAITING`）
#   2 … もう決まらない（`DEFERRED`・`EXPIRED`・`GONE`、および想定外の値）
plan_decision_from_response() {
  local response="$1" status revision
  status="$(json_field "$response" status)"
  case "$status" in
    APPROVED)
      plan_decision_output allow "issue-deckの画面で承認されました"
      return 0
      ;;
    REVISION_REQUESTED)
      revision="$(json_field "$response" revisionText)"
      # **`deny`の理由がそのまま次の指示になる。** 空で返すとClaudeは何を直せばよいか
      # 分からないため、その場合も理由を明示する
      plan_decision_output deny "${revision:-issue-deckの画面で計画の修正を求められました。}"
      return 0
      ;;
    WAITING)
      return 1
      ;;
  esac
  return 2
}

# 待つのをやめたことをissue-deckへ伝える（#2108）。**伝えないと画面は待ち時間いっぱい
# 「計画の承認を待っています」を出し続け、押しても誰も受け取らないボタンが残る。**
#
# **応答は最後の確認も兼ねる。** サーバーが畳むのは`WAITING`の行だけなので、降りると決めた
# 直後に押されていればその結論が返り、そのまま許可判定として使える。
# **届かなければ何もしない**（届かないことが降りる理由なので、失敗は想定内）。
release_plan_request() {
  local request_id="$1" response
  # 自分が受け取ったidをそのままJSONへ入れる。念のため形だけ確かめる（cuid）
  [[ "$request_id" =~ ^[A-Za-z0-9_-]+$ ]] || return 0
  response="$(post_to_issue_deck_capture /api/dispatch/sessions/plan/decision \
    "{\"id\":\"$request_id\"}")" || return 0
  plan_decision_from_response "$response" || true
}

# `PreToolUse`フックの戻り値。**標準出力のJSONだけがClaude Codeに読まれる**ので、
# ここ以外はすべて標準エラーへ出す約束になっている。
#
# **承認（`allow`）には`updatedInput`を必ず添える**（#2121）。Claude Codeは`ExitPlanMode`を
# 「許可が下りていても人へ聞き直す」ツール（`requiresUserInteraction`）として扱っており、
# `allow`だけを返しても端末に承認プロンプトが出る——**画面で承認したのにRemote Controlで
# もう一度承認する二重承認**になっていた（実測: このスクリプトが`allow`を返した95秒後、
# 人が押した2回目の承認でようやくツールが走った）。フックが`updatedInput`を返したときだけ
# その聞き直しを省く作りなので、受け取った`tool_input`をそのまま添える。
#
# **中身は変えない。** ここは「入力を差し替える」機能の副作用を借りているだけで、計画本文を
# 書き換える意図は無い。`deny`はもともと聞き直されずClaudeへ渡るため添えない。
plan_decision_output() {
  local decision="$1" reason="$2"
  DECISION="$decision" REASON="$reason" TOOL_INPUT="${PLAN_TOOL_INPUT:-}" python3 -c '
import json, os

output = {
    "hookEventName": "PreToolUse",
    "permissionDecision": os.environ["DECISION"],
    "permissionDecisionReason": os.environ["REASON"],
}
if output["permissionDecision"] == "allow":
    try:
        updated = json.loads(os.environ.get("TOOL_INPUT") or "{}")
    except Exception:
        updated = {}
    # 読めなかった・形が違うときも空の辞書を添える。**添えること自体が承認プロンプトを
    # 省く条件**で、省略すると二重承認へ戻る。計画本文はツールが計画ファイルから読み直す。
    output["updatedInput"] = updated if isinstance(updated, dict) else {}
print(json.dumps({"hookSpecificOutput": output}))' 2>/dev/null || true
}

# 質問をissue-deckへ送る（#2189）。**画面からの回答を待つ相手のid**を標準出力へ返す。
# 返らなければ待たずに終える＝端末に従来どおりの選択フォームが出る。
report_question_to_issue_deck() {
  local body="$1" response=""
  if ! response="$(post_to_issue_deck_capture /api/dispatch/sessions/question "$body")"; then
    echo "session-notify: 質問のissue-deckへの送信に失敗しました（実装は続行します）" >&2
    return 0
  fi
  [[ "${SESSION_NOTIFY_DRY_RUN:-}" == "1" ]] && return 0
  mark_check_user_pending
  json_field "$response" questionRequestId
}

# 画面からの回答を待ち、Claude Codeの許可判定として標準出力へ返す（#2189）。
#
# **これは`send-keys`の例外ではない。** 端末へは何も送らず、`PreToolUse`フックの戻り値
# （`hookSpecificOutput`）としてClaude Code自身に判定させる。選択フォームに答えさせる操作は
# どこにも無い（docs/multi-agent/gates.md）。
#
# 待ち方は計画（`wait_for_plan_decision`）とまったく同じ——**issue-deckへ届かないことを理由に
# 降りるのは、その状態が`PLAN_POLL_GRACE_SECONDS`続いたときだけ**で、降りるときは
# `release_question_request`で画面の待ちも畳む。
wait_for_question_answer() {
  local request_id="$1" deadline response outcome failing=0 failed_since=0
  [[ -n "$request_id" ]] || return 0
  ((QUESTION_WAIT_SECONDS > 0)) || return 0

  deadline=$((SECONDS + QUESTION_WAIT_SECONDS))
  while ((SECONDS < deadline)); do
    if response="$(get_from_issue_deck "/api/dispatch/sessions/question/decision?id=$request_id")"; then
      failing=0
      outcome=0
      question_decision_from_response "$response" || outcome=$?
      # 0＝決まった（判定は出力済み）／2＝もう決まらない／1＝まだ待つ
      if ((outcome != 1)); then
        return 0
      fi
    else
      if ((failing == 0)); then
        failing=1
        failed_since=$SECONDS
      fi
      if ((SECONDS - failed_since >= PLAN_POLL_GRACE_SECONDS)); then
        echo "session-notify: 質問の回答をissue-deckから取得できない状態が${PLAN_POLL_GRACE_SECONDS}秒続きました（端末で答えてください）" >&2
        release_question_request "$request_id"
        return 0
      fi
    fi
    sleep "$PLAN_POLL_INTERVAL_SECONDS"
  done
  # 待ち切った。**畳むのはサーバー側**（期限を過ぎた行は`EXPIRED`へ倒す）
}

# 応答の`status`を許可判定に変える。**出力するのはここだけ**（poll中と、待ちを畳むときの
# 最後の確認の2箇所から同じ形で呼ぶ）。
#
#   0 … 決まった（`question_decision_output`で出力済み）
#   1 … まだ決まっていない（`WAITING`）
#   2 … もう決まらない（`DEFERRED`・`EXPIRED`・`GONE`、および想定外の値）
question_decision_from_response() {
  local response="$1" status answers
  status="$(json_field "$response" status)"
  case "$status" in
    ANSWERED)
      answers="$(json_object_field "$response" answers)"
      # **回答が空なら決まっていないのと同じ**。空の`answers`を返すとツールの結果が
      # 「(no option selected)」になり、端末で答え直す機会も無いまま先へ進む
      [[ -n "$answers" ]] || return 2
      question_decision_output "$answers"
      return 0
      ;;
    WAITING)
      return 1
      ;;
  esac
  return 2
}

# 待つのをやめたことをissue-deckへ伝える（#2189。計画の`release_plan_request`と同じ）。
release_question_request() {
  local request_id="$1" response
  [[ "$request_id" =~ ^[A-Za-z0-9_-]+$ ]] || return 0
  response="$(post_to_issue_deck_capture /api/dispatch/sessions/question/decision \
    "{\"id\":\"$request_id\"}")" || return 0
  question_decision_from_response "$response" || true
}

# `PreToolUse`フックの戻り値。**標準出力のJSONだけがClaude Codeに読まれる。**
#
# **`allow`＋`updatedInput`で回答そのものを渡す。** `AskUserQuestion`は入力に`answers`
# （質問文 → 回答文字列）が入っていればそれをそのまま結果にするツールで、フックが
# `updatedInput`を返したときだけ「許可が下りていても人へ聞き直す」挙動
# （`requiresUserInteraction`）が省かれる（#2121で計画について確かめたのと同じ仕組み。
# Claude Code 2.1.241のバイナリで確認）。つまり**選択フォームを出さずに回答を届けられる。**
#
# **質問（`questions`）は受け取ったままを添える。** 変えてよいのは`answers`だけで、
# `updatedInput`はツールのスキーマ検証を通るため、質問を作り変えると回答ごと弾かれる。
question_decision_output() {
  local answers="$1"
  ANSWERS="$answers" TOOL_INPUT="${QUESTION_TOOL_INPUT:-}" python3 -c '
import json, os

try:
    updated = json.loads(os.environ.get("TOOL_INPUT") or "{}")
except Exception:
    updated = {}
if not isinstance(updated, dict):
    updated = {}
try:
    answers = json.loads(os.environ.get("ANSWERS") or "{}")
except Exception:
    answers = {}
if not isinstance(answers, dict) or not answers:
    raise SystemExit(0)
updated["answers"] = answers
print(json.dumps({"hookSpecificOutput": {
    "hookEventName": "PreToolUse",
    "permissionDecision": "allow",
    "permissionDecisionReason": "issue-deckの画面で回答されました",
    "updatedInput": updated,
}}))' 2>/dev/null || true
}

# **付けられたときだけ印を残す。** ラベルを外すのは印があるときだけなので、付けられて
# いないのに印を残すと、人が別の理由で付けた`00.check-user`を落としに行くことになる。
# tmuxの外で起動したセッションは印を置く場所（キーがtmuxのセッション名）が無い
mark_check_user_pending() {
  [[ -n "$NOTIFY_TMUX_SESSION" ]] || return 0
  declare -F session_state_mark_check_user_pending >/dev/null 2>&1 || return 0
  session_state_mark_check_user_pending "$NOTIFY_TMUX_SESSION" ||
    echo "session-notify: ユーザーの確認待ちを記録できませんでした（実装は続行します）" >&2
}

decision_line="$(printf '%s' "$result" | head -1)"
# 形式: `report <状態イベント> <activity> [URL または "-"]` / `interrupted` /
#       `plan <URL または "-">` / `plan-retry` / `plan-unpresented-block` / `question <URL または "-">` /
#       `question-retry` / `skip`
decision="${decision_line%% *}"

if [[ "$decision" == "question-retry" ]]; then
  # 質問の前提（同じ応答で書いた本文）は、`PreToolUse`の時点ではまだ転記に無い（#3569）。
  # 選択フォームはまだ出していない（＝人は何も見ていない）ため、入力待ちの記録も
  # `00.check-user`も付けない。`deny`の出力形式は計画の差し戻しと同じ
  plan_decision_output deny "質問の前提（この応答で書いた本文やコード）をissue-deckの画面にも出すため、一度だけ差し戻しました。本文は書き直さず、ほかのツールを並べずに、同じ引数のAskUserQuestionだけを次の応答で呼び直してください。"
  exit 0
fi

if [[ "$decision" == "plan-retry" ]]; then
  # 計画ファイルの`Write`と同じ応答で呼ばれ、入力に計画が無い（#3136）。**`deny`の理由が
  # そのまま次の指示になる**ので、何をすればよいかを書く。承認プロンプトはまだ出していない
  # （＝人は何も見ていない）ため、入力待ちの記録も`00.check-user`も付けない
  plan_decision_output deny "計画ファイルの書き込みと同じ応答でExitPlanModeが呼ばれたため、計画本文を承認画面へ渡せませんでした。計画ファイルを書き終えてから、ほかのツールを並べず、ExitPlanModeだけを次の応答で呼び直してください。"
  exit 0
fi

if [[ "$decision" == "plan-unpresented-block" ]]; then
  # 計画ファイルを書いたまま提示せずに終えた応答を、1回だけ差し戻す（#4562）。2行目がStopフックの
  # `{"decision":"block","reason":…}`で、Claude Codeが`reason`を指示として同じターンを続ける。
  # セッションは止まっていないので、状態の記録も様子の報告もしない
  printf '%s\n' "$result" | sed -n '2p'
  exit 0
fi

if [[ "$decision" == "plan" ]]; then
  # 2行目が計画（issue-deck向け）、3行目が`ExitPlanMode`の引数。
  PLAN_REQUEST_ID="$(report_plan_to_issue_deck "$(printf '%s' "$result" | sed -n '2p')")"
  # 3行目は`ExitPlanMode`の引数そのまま。承認を返すときに`updatedInput`として添え直す（#2121）
  PLAN_TOOL_INPUT="$(printf '%s' "$result" | sed -n '3p')"
  # **計画を出した時点で、このセッションは人の答えを待っている**（#1438）。承認プロンプトの
  # `Notification`が飛ぶのを待たずにここで記録する。
  #
  # 記録しておかないと、承認の直後の`PostToolUse`が「直前が入力待ちではない」として
  # 捨てられ（#1357の間引き）、承認したのに`00.check-user`が応答終了（`Stop`）まで
  # 外れない。`Notification`はここまでの実測では必ず飛んでいるが、**外れるかどうかが
  # 別のフックの有無に依存している状態を残さない**（承認と同時に外れることが、
  # 画面から見て「承認が効いた」ことの唯一の合図）。
  #
  # `permission_prompt`は回収（`reap-sessions.sh`）から見ても「人を待っている」で、
  # `Stop`以外は畳まれないため、早く記録して困ることは無い。
  if [[ -n "$NOTIFY_TMUX_SESSION" ]] && declare -F session_state_record_event >/dev/null 2>&1; then
    session_state_record_event "$NOTIFY_TMUX_SESSION" permission_prompt ||
      echo "session-notify: セッションの状態を記録できませんでした（実装は続行します）" >&2
    # 前に拒否された許可待ちの記録が残っていると、答えた直後の`PostToolUse`が照合に外れる（#2971）
    declare -F session_state_clear_permission >/dev/null 2>&1 &&
      session_state_clear_permission "$NOTIFY_TMUX_SESSION"
  fi

  # 画面からの返事を待つ。**決まらなければ何も出力せずに終える**（端末に従来どおりの
  # 承認プロンプトが出る）
  wait_for_plan_decision "$PLAN_REQUEST_ID"
  exit 0
fi

if [[ "$decision" == "question" ]]; then
  # 2行目が質問（issue-deck向け）、3行目が`AskUserQuestion`の引数。
  QUESTION_REQUEST_ID="$(report_question_to_issue_deck "$(printf '%s' "$result" | sed -n '2p')")"
  # 3行目は`AskUserQuestion`の引数そのまま。回答を返すときに`answers`を足して
  # `updatedInput`として添え直す
  QUESTION_TOOL_INPUT="$(printf '%s' "$result" | sed -n '3p')"
  # **質問を出した時点で、このセッションは人の答えを待っている**（#1438と同じ理由）。
  # 選択フォームの`Notification`が飛ぶのを待たずにここで記録する——画面から答えた場合は
  # そもそも飛ばないので、記録しておかないと承認直後の`PostToolUse`が「直前が入力待ちでは
  # ない」として捨てられ、答えたのに`00.check-user`が応答終了まで外れない
  if [[ -n "$NOTIFY_TMUX_SESSION" ]] && declare -F session_state_record_event >/dev/null 2>&1; then
    session_state_record_event "$NOTIFY_TMUX_SESSION" permission_prompt ||
      echo "session-notify: セッションの状態を記録できませんでした（実装は続行します）" >&2
    # 前に拒否された許可待ちの記録が残っていると、答えた直後の`PostToolUse`が照合に外れる（#2971）
    declare -F session_state_clear_permission >/dev/null 2>&1 &&
      session_state_clear_permission "$NOTIFY_TMUX_SESSION"
  fi

  # 画面からの回答を待つ。**決まらなければ何も出力せずに終える**（端末に従来どおりの
  # 選択フォームが出る）
  wait_for_question_answer "$QUESTION_REQUEST_ID"
  exit 0
fi

if [[ "$decision" != "report" && "$decision" != "interrupted" ]]; then
  exit 0
fi

# 返事の終了時に、人に頼める先があるかをissue-deckへ問い合わせる（#6809）。**無ければ1回だけ
# 差し戻し**、それでも残った分はissue-deck側が猶予のあとに引き上げる。届かなければ何もしない
# （フェイルオープン）。差し戻したときだけ0を返し、判定のJSONを標準出力へ出す。
check_turn_end() {
  local parsed flags body response needs_ask can_block=0 ignore_label=0 ask
  [[ "${ISSUE_DECK_SESSION_KIND:-implementation}" == "implementation" ]] || return 1
  [[ -n "$NOTIFY_TMUX_SESSION" && -n "$REPO_SLUG" && "$ISSUE_NUMBER" =~ ^[0-9]+$ ]] || return 1
  if declare -F session_state_check_user_pending >/dev/null 2>&1 &&
    session_state_check_user_pending "$NOTIFY_TMUX_SESSION"; then
    ignore_label=1
  fi
  # 1行目が`<stop_hook_active> <busy>`、2行目が送る本文
  parsed="$(IGNORE_LABEL="$ignore_label" TMUX_NAME="$NOTIFY_TMUX_SESSION" python3 - <<'PY' 2>/dev/null || true
import json
import os

try:
    with open(os.environ["NOTIFY_HOOK_JSON_FILE"], encoding="utf-8") as f:
        hook = json.load(f)
    # 裏で動いている処理があれば、あとで続きが走る
    busy = bool(hook.get("background_tasks")) or bool(hook.get("session_crons"))
    message = hook.get("last_assistant_message")
    print(int(bool(hook.get("stop_hook_active"))), int(busy))
    print(json.dumps({
        "repository": os.environ["NOTIFY_REPO_SLUG"],
        "issue": int(os.environ["NOTIFY_ISSUE_NUMBER"]),
        "hostName": os.environ.get("NOTIFY_HOST_NAME") or "",
        "tmuxSessionName": os.environ["TMUX_NAME"],
        "busy": busy,
        "ignoreCheckUserLabel": os.environ.get("IGNORE_LABEL") == "1",
        "lastMessage": message[-8000:] if isinstance(message, str) else None,
    }))
except Exception:
    pass
PY
)"
  flags="$(printf '%s' "$parsed" | sed -n '1p')"
  body="$(printf '%s' "$parsed" | sed -n '2p')"
  [[ -n "$body" ]] || return 1
  response="$(post_to_issue_deck_capture /api/dispatch/sessions/turn-end "$body")" || return 1
  needs_ask="$(BODY="$response" python3 -c '
import json, os
try:
    value = json.loads(os.environ["BODY"]).get("needsAsk")
except Exception:
    value = None
if isinstance(value, bool):
    print("1" if value else "0")
' 2>/dev/null || true)"

  declare -F session_state_turn_end_blocked >/dev/null 2>&1 || return 1
  if [[ "$needs_ask" != "1" ]]; then
    # 頼める先があると確かめられたら、次に無くなったときはまた1回差し戻せる
    [[ "$needs_ask" == "0" && "$flags" == *" 0" ]] && session_state_clear_turn_end_block "$NOTIFY_TMUX_SESSION"
    return 1
  fi
  # Antigravity（Gemini）は差し戻せないので、issue-deck側の引き上げに任せる
  [[ "${ISSUE_DECK_AGENT:-claude}" != "gemini" && "$flags" == "0 "* ]] &&
    ! session_state_turn_end_blocked "$NOTIFY_TMUX_SESSION" && can_block=1
  ((can_block == 1)) || return 1
  # 印を残せないなら差し戻さない（繰り返しを止められない）
  session_state_mark_turn_end_blocked "$NOTIFY_TMUX_SESSION" || return 1

  ask="${ISSUE_DECK_ASK_COMMAND:-}"
  if [[ -z "$ask" ]]; then
    ask="$(cd "$(dirname "${BASH_SOURCE[0]}")" 2>/dev/null && pwd)/submit-question.sh <質問JSONファイル>"
    [[ "${ISSUE_DECK_AGENT:-claude}" == "claude" ]] && ask="AskUserQuestion"
  fi
  REASON="PRも登録済みの待ち（質問・計画・依存先など）も無いまま返事が終わろうとしています。人に何か頼む・確かめてもらうことがあるなら、文章で書かずに ${ask} を呼んでください（作業の依頼は「対応した／対応しない」の選択肢で聞きます）。頼むことが無ければ、作業を続けて完了させてください（PRは下書きにしません）。" \
    python3 -c 'import json, os; print(json.dumps({"decision": "block", "reason": os.environ["REASON"]}, ensure_ascii=False))'
}

if [[ "$decision_line" == "report Stop "* || "$decision_line" == "interrupted question_asked" ]]; then
  if check_turn_end; then
    exit 0
  fi
fi

# APIエラーで中断したセッションの引き上げ（#1971）。**状態の記録も様子の報告も行わない。**
# pollerから来る合図で「今このセッションが何をしているか」を表す値を持たないため、様子の
# 受け口ではなく専用の受け口へ送り、異常終了と同じ形（Issueコメント＋`00.check-user`＋
# `01.check-blocked`）で引き上げる（#2280。文面はissue-deck側の`session-escalation.ts`）。
#
# **ここでは`00.check-user`の印（`<セッション名>.check-user`）を置かない。** 印を置くと
# セッションが動き出した`Stop`でラベルが外れるが、人がまだ続け方を指示していないことがある。
# 異常終了・起動確認での足止めと同じく、外すのは人の操作に任せる。
if [[ "$decision" == "interrupted" ]]; then
  if ! post_to_issue_deck /api/dispatch/sessions/interrupted \
    "$(printf '%s' "$result" | sed -n '2p')"; then
    echo "session-notify: セッションの中断をissue-deckへ引き上げられませんでした" >&2
    exit 0
  fi
  # クラシファイアの拒否での引き上げ（#2844）は、pollerから来る合図と違って**このセッションの
  # 中で起きている**ので、後始末が2つ要る。
  #
  #   - 状態を`permission_prompt`にする。`Stop`として記録すると、回収（`reap-sessions.sh`）が
  #     猶予（既定5分）で畳みに来る——人を待っているセッションを畳んでしまう。人が答えた直後の
  #     `PostToolUse`を`working`として拾えるようにもなる（#1357の間引き）
  #   - 引き上げ済みの印を置く。`Stop`はターンごとに飛ぶので、置かないと拒否が続くあいだ
  #     Issueコメントが増え続ける
  #   - 画面の様子を「入力待ち」にする。送らないと「まだ動いている」と判定され、確認待ちの
  #     件数から外れる（`report_classifier_block_activity`のコメントを参照）
  #
  # **`00.check-user`の印（`.check-user`）は置かない**——外すのは人の操作に任せる、という
  # 引き上げ全体の約束に合わせる（この分岐の上のコメントを参照）。
  if [[ "$decision_line" == "interrupted classifier_blocked" ]]; then
    if [[ -n "$NOTIFY_TMUX_SESSION" ]]; then
      if declare -F session_state_record_event >/dev/null 2>&1; then
        session_state_record_event "$NOTIFY_TMUX_SESSION" permission_prompt ||
          echo "session-notify: セッションの状態を記録できませんでした（実装は続行します）" >&2
      fi
      if declare -F session_state_mark_classifier_block_notified >/dev/null 2>&1; then
        session_state_mark_classifier_block_notified "$NOTIFY_TMUX_SESSION" ||
          echo "session-notify: 引き上げ済みの印を残せませんでした（実装は続行します）" >&2
      fi
    fi
    report_classifier_block_activity "$(printf '%s' "$result" | sed -n '2p')"
  fi
  # 計画を提示せずに終えた応答の引き上げ（#4562）。後始末は上と同じ（状態・様子）で、引き上げ済みの
  # 印は3行目のパスへ書く（送れたときだけ。送れなければ次の`Stop`でもう一度引き上げを試みる）
  if [[ "$decision_line" == "interrupted plan_not_presented" ]]; then
    plan_marker="$(printf '%s' "$result" | sed -n '3p')"
    if [[ -n "$plan_marker" ]]; then
      mkdir -p "$(dirname "$plan_marker")" 2>/dev/null || true
      printf 'notified\n' >"$plan_marker" 2>/dev/null ||
        echo "session-notify: 引き上げ済みの印を残せませんでした（実装は続行します）" >&2
    fi
    if [[ -n "$NOTIFY_TMUX_SESSION" ]] && declare -F session_state_record_event >/dev/null 2>&1; then
      session_state_record_event "$NOTIFY_TMUX_SESSION" permission_prompt ||
        echo "session-notify: セッションの状態を記録できませんでした（実装は続行します）" >&2
    fi
    report_classifier_block_activity "$(printf '%s' "$result" | sed -n '2p')"
  fi
  # 問いかけで終わった応答の引き上げ（#3447）。後始末は上と同じ（状態・印・様子）
  if [[ "$decision_line" == "interrupted question_asked" ]]; then
    if [[ -n "$NOTIFY_TMUX_SESSION" ]]; then
      if declare -F session_state_record_event >/dev/null 2>&1; then
        session_state_record_event "$NOTIFY_TMUX_SESSION" permission_prompt ||
          echo "session-notify: セッションの状態を記録できませんでした（実装は続行します）" >&2
      fi
      if declare -F session_state_mark_question_asked_notified >/dev/null 2>&1; then
        session_state_mark_question_asked_notified "$NOTIFY_TMUX_SESSION" ||
          echo "session-notify: 引き上げ済みの印を残せませんでした（実装は続行します）" >&2
      fi
    fi
    report_classifier_block_activity "$(printf '%s' "$result" | sed -n '2p')"
  fi
  exit 0
fi

read -r _ STATE_EVENT ACTIVITY REMOTE_URL <<<"$decision_line"
[[ "$REMOTE_URL" == "-" ]] && REMOTE_URL=""

# このセッションが入力待ちに入ったこと（#1417）。**`00.check-user`を付けるのはここだけ。**
# `Notification / permission_prompt`はAskUserQuestionの質問と権限の承認プロンプトで飛ぶ、
# 「エージェントが人に聞いて止まっている」ことを知る唯一のフックで、
# Issue #1417の「質問したとき」「開発環境のリンクを提示したとき」「スクリーンショットを
# 提示したとき」はローカルセッションではすべてこの形になる。
CHECK_USER_REQUESTED=0
if [[ "$STATE_EVENT" == "permission_prompt" ]]; then
  CHECK_USER_REQUESTED=1
fi

# 自分で付けた`00.check-user`を解いてよいか（#1342・#1417）。**印があるときだけ。**
# `Stop`はturnごとに飛ぶので、無条件に外すと人が別の理由で付けたラベルまで落とす。
#
# 解く契機は2つ。`working`（＝人が承認プロンプト・質問に答えて作業へ戻った。#1357）が本命で、
# Issue #1417の「ユーザーが質問に返信したとき」「計画を承認・修正したとき」に対応する。
# `Stop`は保険で、計画を却下されて`PostToolUse`が飛ばなかった場合など、答えたことを
# `working`で拾えなかった経路を拾う。
CHECK_USER_RESOLVED=0
if [[ ("$STATE_EVENT" == "Stop" || "$STATE_EVENT" == "working") && -n "$NOTIFY_TMUX_SESSION" ]] &&
  declare -F session_state_check_user_pending >/dev/null 2>&1 &&
  session_state_check_user_pending "$NOTIFY_TMUX_SESSION"; then
  CHECK_USER_RESOLVED=1
fi

# クラシファイアの拒否での引き上げ済みの印を消す（#2844）。**消す契機は2つ。**
# 拒否のまま終わらなかった`Stop`（＝迂回できた・普通に応答が終わった）と、人が答えて作業へ
# 戻った`working`。ここで消しておかないと、一度引き上げたセッションが次に同じ形で止まったとき
# 誰にも伝わらないまま放置される。
if [[ ("$STATE_EVENT" == "Stop" || "$STATE_EVENT" == "working") && -n "$NOTIFY_TMUX_SESSION" ]] &&
  declare -F session_state_clear_classifier_block >/dev/null 2>&1; then
  session_state_clear_classifier_block "$NOTIFY_TMUX_SESSION" || true
fi

# 問いかけでの引き上げ済みの印も同じ契機で消す（#3447）
if [[ ("$STATE_EVENT" == "Stop" || "$STATE_EVENT" == "working") && -n "$NOTIFY_TMUX_SESSION" ]] &&
  declare -F session_state_clear_question_asked >/dev/null 2>&1; then
  session_state_clear_question_asked "$NOTIFY_TMUX_SESSION" || true
fi

# セッションの状態を記録する（#1256）。**報告より先に行う。**
# issue-deckが落ちていても、回収の判定材料はホストに残る必要がある。
# tmuxの外で起動したセッション（セッション名が空）は回収の対象外なので記録しない。
if [[ -n "$STATE_EVENT" && -n "$NOTIFY_TMUX_SESSION" ]] &&
  declare -F session_state_record_event >/dev/null 2>&1; then
  session_state_record_event "$NOTIFY_TMUX_SESSION" "$STATE_EVENT" ||
    echo "session-notify: セッションの状態を記録できませんでした（実装は続行します）" >&2
fi

# 許可待ちの記録（#2971）。**答えた（`working`）・応答が終わった（`Stop`）なら消す。**
# 入力待ちに入ったときは、直前の`PermissionRequest`が控えた「何の許可か」を報告へ添える。
# 質問の選択フォームでも同じ`Notification`が飛ぶため、**記録が新しいときだけ**使う
# （拒否されたまま残った古い記録を、次の質問の説明として出さない）。
WAITING_TOOL=""
WAITING_TARGET=""
PERMISSION_FRESH_SECONDS=120
if [[ ("$STATE_EVENT" == "Stop" || "$STATE_EVENT" == "working") && -n "$NOTIFY_TMUX_SESSION" ]] &&
  declare -F session_state_clear_permission >/dev/null 2>&1; then
  session_state_clear_permission "$NOTIFY_TMUX_SESSION"
elif [[ "$STATE_EVENT" == "permission_prompt" && -n "$NOTIFY_PERMISSION_AT" ]] &&
  (($(date +%s) - NOTIFY_PERMISSION_AT <= PERMISSION_FRESH_SECONDS)); then
  WAITING_TOOL="$NOTIFY_PERMISSION_TOOL"
  WAITING_TARGET="$NOTIFY_PERMISSION_TARGET"
fi

# issue-deckの画面へ様子を渡す（#1264）。**#2280でSignalyへの通知を消してからは、これが
# 承認待ちであることを人へ届ける唯一の経路**（画面の表示とPush通知の両方がこの報告から出る）。
#
# `00.check-user`の付け外し（#1342・#1417）も同じ往復に載せる。**受け口を分けないのは、
# 「今どうしている」と「確認待ちに入った／出た」が同じイベントで、往復を2回にする理由が
# 無いため。** JSONのキーが`planResolved`のままなのは、issue-deck本体とサブPCのデプロイ順が
# ずれても壊れないようにするため（意味は#1417で「このセッションが付けた`00.check-user`を
# 外してよい」へ広げた）。
report_activity_to_issue_deck() {
  [[ -n "$REPO_SLUG" && -n "$ISSUE_NUMBER" ]] || return 0

  local body
  body="$(ACTIVITY="$ACTIVITY" REMOTE_URL="$REMOTE_URL" REPO_SLUG="$REPO_SLUG" \
    ISSUE_NUMBER="$ISSUE_NUMBER" CHECK_USER_RESOLVED="$CHECK_USER_RESOLVED" \
    CHECK_USER_REQUESTED="$CHECK_USER_REQUESTED" WAITING_TOOL="$WAITING_TOOL" \
    WAITING_TARGET="$WAITING_TARGET" python3 -c '
import json, os
body = {
    "repository": os.environ["REPO_SLUG"],
    "issue": int(os.environ["ISSUE_NUMBER"]),
    "activity": os.environ["ACTIVITY"],
    "remoteControlUrl": os.environ.get("REMOTE_URL") or None,
    "planResolved": os.environ.get("CHECK_USER_RESOLVED") == "1",
    "checkUserRequested": os.environ.get("CHECK_USER_REQUESTED") == "1",
}
# 何の許可を待っているか（#2971）。**許可待ちのときだけ載せる**（質問の待ちでは付けない）
if os.environ.get("WAITING_TOOL"):
    body["waitingTool"] = os.environ["WAITING_TOOL"]
    body["waitingTarget"] = os.environ.get("WAITING_TARGET") or None
print(json.dumps(body))' 2>/dev/null || true)"

  if ! post_to_issue_deck /api/dispatch/sessions/activity "$body"; then
    echo "session-notify: issue-deckへの様子の報告に失敗しました（実装は続行します）" >&2
    return 0
  fi
  [[ "${SESSION_NOTIFY_DRY_RUN:-}" == "1" ]] && return 0
  if [[ "$CHECK_USER_REQUESTED" == "1" ]]; then
    mark_check_user_pending
  fi
  # **報告できたときだけ印を消す。** 消してから失敗すると、ラベルが付いたまま外す手掛かりが
  # 無くなる。残っていれば次の`Stop`でもう一度外しに行ける（既に外れていても404は無視される）
  if [[ "$CHECK_USER_RESOLVED" == "1" ]] &&
    declare -F session_state_clear_check_user_pending >/dev/null 2>&1; then
    session_state_clear_check_user_pending "$NOTIFY_TMUX_SESSION" || true
  fi
}
# `activity`を持たない報告は無い（中断の引き上げは上で`exit`している）。
if [[ -n "$ACTIVITY" ]]; then
  report_activity_to_issue_deck
fi

exit 0
