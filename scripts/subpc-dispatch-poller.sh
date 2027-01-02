#!/usr/bin/env bash
# サブPC側のディスパッチpoller（#1179 / #1176 Phase 2）。
#
# issue-deckの画面から積まれたジョブを取りに行き、ローカルのClaude Codeセッションを起動する。
#
#   issue-deckの画面「サブPCで開始」
#     → ジョブをキューに積む
#          ↑ ポーリング（共有シークレット認証）
#     このスクリプト
#     → scripts/start-local-session.sh → 対象リポジトリの scripts/start-issue.sh
#     → tmuxセッションが立つ（以降の進捗は start-issue.sh が POST /api/progress へ報告する）
#
# **tmuxサーバーはpollerとは別のcgroup（`issue-deck-tmux-server.scope`）で起こす**（#1935）。
# 同じcgroupに入れると、pollerの停止処理（`systemctl --user restart`・異常終了→`Restart=always`）で
# 走っている実装セッションが全部落ちる。理由と置き直せる条件は`ensure_tmux_server_scope`のコメント。
#
# ジョブには種別（`kind`）があり、立ったあとのセッションを操作するものも同じキューで流れる（#1332）。
#
#   INTERRUPT   … `tmux send-keys -t <セッション名> C-c`（走っている処理を止める。セッションは残る）
#   KILL        … `tmux kill-session -t <セッション名>`（セッションごと畳む）
#   INSTRUCTION … 人が書いた1行をセッションへ送る（#1012）。Claude Codeへは入力欄へ
#                 **3段階プロトコル**（下記）で送り、Codexへは`codex queue`で積む（#2519）
#
# セッションに触らないジョブもある（#1828）。
#
#   MANUAL_STEP … 手作業アシスタントで承認された1手順ぶんのコマンドを、このホストで実行する。
#   MANUAL_STEP_ABORT … 走っている代行実行を止める（#1882）。
#     `systemctl --user stop issue-deck-manual-step-<対象ジョブID>`。ユニット名は受け取った
#     ジョブidから組み立て直す（任意のユニットを止める口にしない）。
#                 **GitHubの手作業Issueの本文と照合してから**、別プロセス
#                 （scripts/run-manual-step.sh）で実行し、終了コードと出力を画面へ返す
#
# ジョブとは別に、**画面から何も押されなくても1巡ごとに行うことがある**（#1971）。
#
#   APIエラー（529等）で中断して止まったセッションの検知と自動再開
#   （`resume_interrupted_sessions`。送るのは固定の1行だけで、経路は`INSTRUCTION`と同じ
#   3段階プロトコル。CLAUDE.mdの`send-keys`禁止に対する3つ目の例外にあたる）
#
# 立てるセッションにもいくつか種類がある（#1454）。
#
#   LAUNCH              … 実装セッション。scripts/start-local-session.sh 経由でworktreeを作る
#   MANUAL_STEP_SESSION … 手作業Issueを対話しながら実施するセッション（#2771）。worktreeを作らず、
#                         セッション名は実装セッションと同じ（scripts/start-manual-step-session.sh）
#   PLAN_REVIEW         … 計画の関門（G1・#1218）のセッション。計画コメントの投稿を契機に
#                         **自動で積まれる**（#1855）。対象リポジトリの origin/develop の
#                         スナップショットを読み、指摘をIssueコメントへ投稿して終わる
#                         （scripts/start-plan-review.sh）
#   CODE_REVIEW         … リポジトリ全体のコードレビューのセッション（#698）。画面から人が
#                         押したときだけ積まれる。origin/develop のスナップショットを読み、
#                         指摘をレビューIssueのコメントへ投稿して終わる
#                         （scripts/start-code-review.sh）
#
# **pull型なのは、Tailscale SSHにforced commandが無いため**（#1176）。issue-deck側から
# SSHでキックする経路は採れない。VPSはその後tailnetへ参加したが、**逆向き＝このホストから
# VPSへ**の代行実行にだけ使っている（#2901）。
#
# 使い方:
#   scripts/subpc-dispatch-poller.sh            常駐して一定間隔でポーリングする（systemdの出口）
#   scripts/subpc-dispatch-poller.sh --once     1巡だけ実行して終了する
#   scripts/subpc-dispatch-poller.sh --announce-only  申告だけ行い、ジョブは取らない（1巡）
#   scripts/subpc-dispatch-poller.sh --dry-run  claimまで行い、起動はせずに内容を表示する（1巡）
#
# **ポーリング間隔は設定値（`DISPATCH_POLL_INTERVAL_SECONDS`）で、コードにもunitにも
# 埋め込まない**（#1179のコメント）。「画面のボタンを押してから起動まで何も起きない」時間が
# 実運用で許容できるかは動かしてみないと分からず、当たりを付ける実験ができる形にしておく必要がある。
# そのため常駐ループ側に間隔を持たせている（systemd timerに持たせると、間隔の変更に
# unitの編集と`daemon-reload`が要り、pollerの他の設定と置き場所も分かれる）。
#
# 落ちたときの復帰はsystemdの`Restart=always`に任せる。1巡が長引いてポーリングごと止まらない
# よう、起動処理には`timeout`を掛ける。
#
# 設定は `~/.config/issue-deck/dispatch.env`（chmod 600）から読む。書式は
# deploy/subpc/dispatch.env.example を参照。**変更後はサービスの再起動が要る**
# （常駐プロセスが起動時に読むため）。
#
#   APP_BASE_URL                    issue-deckのURL（本番を指す。ジョブがあるのは本番のDBだけ）
#   DISPATCH_SECRET                 共有シークレット（issue-deck側の同名の環境変数と同じ値）
#   DISPATCH_HOST_NAME              このホストの名前（省略時は `hostname -s`）
#   DISPATCH_MAX_JOBS               1巡で取りに行く最大本数（省略時は1）
#   DISPATCH_MAX_SESSIONS           生かしておく実装セッションの上限（省略時は12）
#   DISPATCH_MAX_PLAN_REVIEWS       同時に走らせる計画レビューの上限（省略時は2）
#   DISPATCH_MAX_CODE_REVIEWS       同時に走らせるコードレビューの上限（省略時は2）
#   DISPATCH_SESSION_MEMORY_MB      空きメモリから本数の上限を絞る1本あたりの見積りMB（省略時は0＝絞らない）
#   DISPATCH_SESSION_MEMORY_RESERVE_MB
#                                   上の見積りで常に残しておく余白MB（省略時は2048）
#   DISPATCH_MEMORY_HOLD_PERCENT    起動を見送るメモリ使用率（省略時は85・0で無効）
#   DISPATCH_SWAP_HOLD_PERCENT      起動を見送るSWAP使用率（省略時0〈SWAPでは見送らない。#6163〉・0で無効）
#   DISPATCH_CPU_HOLD_PERCENT       起動を見送るCPU使用率（省略時は90・0で無効）
#   DISPATCH_POLL_INTERVAL_SECONDS  ポーリング間隔の秒数（省略時は30）
#   DISPATCH_FAST_POLL_INTERVAL_SECONDS
#                                   枠外ジョブだけを取りに行く軽い巡回の秒数（省略時は3・0で無効）
#   DISPATCH_WAKE_FILE              即時通知（#4200）の起床ファイル（省略時は$XDG_RUNTIME_DIR/issue-deck-dispatch-wake）
#   DISPATCH_WAKE_MIN_GAP_SECONDS   通知で巡回を前倒しする最小間隔の秒数（省略時は5）
#   DISPATCH_LAUNCH_TIMEOUT_SECONDS 1件の起動に掛ける上限秒数（省略時は900）
#   RELEASE_REVIEW_SESSION_WAIT_SECONDS
#                                   全体レビュー・統合検証の前回のセッションが終わるのを待つ上限秒数
#                                   （省略時は60・#5707・#5809）
#   DEV_SERVER_IDLE_MINUTES         開発サーバーをアイドルとみなすまでの分数（省略時は20・0で無効）
#   SESSION_RESUME_ENABLED          APIエラーで中断したセッションの自動再開（省略時は1・0で無効）
#   SESSION_RESUME_STALL_MINUTES    中断とみなすまでの停滞の分数（省略時は10）
#   SESSION_RESUME_MAX_ATTEMPTS     1セッションあたりの再開の上限回数（省略時は3）
#   SESSION_RESUME_INTERVAL_MINUTES 再開を試みる間隔の分数（省略時は5）
#   SESSION_TOOL_CALL_STALL_ENABLED ツール呼び出しの空振り検知（#2655。省略時は1・0で無効）
#   SESSION_TOOL_CALL_STALL_MINUTES 空振りとみなすまでの停滞の分数（省略時は10）
#   SESSION_IDLE_MINUTES            セッションを畳むまでの猶予の分数（省略時は60・0で無効）
#   SESSION_HANDOFF_IDLE_MINUTES    引き渡し済みセッション専用の猶予（省略時は30・0でその経路だけ無効）
#   SESSION_LOCAL_PR_IDLE_MINUTES   11.localを付けたまま最終PRを作ったセッションの猶予（省略時は15・0でその経路だけ無効。#4880）
#   DISPATCH_CHECKOUT_FETCH_INTERVAL_MINUTES
#                                   チェックアウトの遅れを数え直す間隔の分数（省略時は360・0で無効）
#   WORKTREE_CLEANUP_INTERVAL_MINUTES
#                                   worktreeを掃除する間隔の分数（省略時は60・0で無効）
#   NODE_MODULES_DEDUPE_INTERVAL_MINUTES
#                                   node_modulesの重複を回収する間隔の分数（省略時は1440・0で無効）
#   SESSION_USAGE_INTERVAL_MINUTES  トークン使用量を報告する間隔の分数（省略時は5・0で無効）
#   SESSION_USAGE_LIVE_INTERVAL_SECONDS
#                                   動いている転記だけの使用量を報告する間隔の秒数（省略時は20・0で無効）
#   SESSION_USAGE_WINDOW_DAYS       1回の報告で開く転記の範囲の日数（省略時は2）
#   SESSION_USAGE_BACKFILL_DAYS     初回だけ遡って埋める日数（省略時は30）
#   CLAUDE_PROJECTS_DIR             転記の置き場（省略時は ~/.claude/projects）
#
# コンフリクトしたPRの巡回検知（#2116）は毎巡issue-deckへ促すだけで、**間隔の設定はここには
# 無い**。どれくらいの間隔で見に行くか（＝GitHub APIをどれだけ使うか）はissue-deck側の
# `CONFLICT_SWEEP_INTERVAL_MINUTES`（既定5分）が決める。添付画像の巡回収集（#2475。
# `IMAGE_CLEANUP_SWEEP_INTERVAL_MINUTES`・既定60分）も含め、他の巡回もすべて同じ形。
#
# 実行ログはjournaldに残る。`journalctl --user -u issue-deck-dispatch-poller -n 50` で読む。
# 起動したセッションの中身は `tmux attach -t <セッション名>`（セッション名はジョブの結果として
# issue-deckの画面にも出る）。

set -euo pipefail

# このpollerのバージョン。issue-deckへ申告し、受け口が古いまま動いていないかの手掛かりにする。
# **約束を変えたら上げる**（issue-deck側は表示するだけで、値による分岐は持たない）。
#
# 2: ジョブの種別（`kind`）を読み、走っているセッションの停止・終了を実行する（#1332）。
# 3: セッションの本数と上限（#1361）を申告に載せ、画面が待機の理由を出せるようにする（#1394）。
# 4: 追加指示（`INSTRUCTION`）を3段階プロトコルで送る（#1012）。
# 5: 複数リポジトリ横断の質問セッション（`CROSS_REPO_QUESTION`）を起こす（#1454）。
# 6: Claude Codeが起動確認（フォルダの信頼確認）で止まっているセッションを報告する（#1465）。
# 7: セッションの owner/repo を状態ファイルから復元し、`local-repos.conf`に載っていない
#    リポジトリ（横断質問セッションの記録先）のセッションも報告する（#1537）。
# 8: 使用率の申告にSWAPを載せ、既定のポーリング間隔を30秒にする（#1624）。
# 9: 動かしているチェックアウトの版（コミット・ブランチ・developからの遅れ）を申告する（#1612）。
# 10: マージ済みworktreeの掃除（cleanup-worktrees.sh）を一定間隔で呼ぶ（#1716）。
# 11: 手作業の代行実行（`MANUAL_STEP`）を、GitHubの本文と照合してから実行する（#1828）。
# 12: 計画レビュー（`PLAN_REVIEW`）のセッションを起こす（#1855）。
# 13: 走っている代行実行を止める（`MANUAL_STEP_ABORT`）（#1882）。
# 14: チェックアウトの更新（`SELF_UPDATE`）を実際に実行できるようにする（#1927）。13以前は
#     `selfUpdate`を申告していても、埋め草のIssue番号`0`が検証で弾かれて全件失敗していた。
# 15: tmuxサーバーを`systemd-run --user --scope`でpollerとは別のcgroupに置き、pollerの再起動で
#     走っている実装セッションが巻き添えで落ちないようにする（#1935）。
# 16: APIエラー（529等）で中断したセッションを、1巡ごとに検知して自動再開する（#1971）。
# 17: メモリ・SWAPが逼迫している間、起動ジョブを`maxJobs=0`で見送り、その理由を申告する（#2095）。
# 18: コンフリクトしたPRの巡回検知を1巡ごとにissue-deckへ促す（#2116）。
# 19: 定期的なworktreeの掃除を`--all-repos`で全リポジトリへ広げる（#2123）。
# 20: npm・yarnのworktreeで重複した`node_modules`を1日1回ハードリンクへまとめる（#2124）。
# 21: リポジトリ全体のコードレビュー（`CODE_REVIEW`）のセッションを起こす（#698）。
# 22: 手作業の`<…>`へ人が埋めた値を、シェルの引用で包んで差し込んでから実行する（#2403）。
# 23: 確認環境（`PREVIEW`）を起こし・更新し・止め、動いているものを申告する（#2444）。
# 24: ホストごとの再起動（`REBOOT`）を実行し、再起動が要るかを申告する（#2496）。
# 25: 画面から選ばれたエージェントCLI（`agent`）を読み、Codex CLIでセッションを起こす（#2505）。
# 26: Codexのセッションへの追加指示を`codex queue`で送り、宛先が分かっているかを申告する（#2519）。
# 27: CodexのRemote Control相当（`CODEX_PAIRING`）を実行し、standalone installかを申告する（#2524）。
# 28: 起動した時点のコミット（`startedCommit`）を申告し、チェックアウトだけが進んで再起動されて
#     いない状態を画面から見えるようにする（#2815）。
# 29: 停滞からの復旧（`recovery`が立った`INSTRUCTION`）で、許可する状態イベントに`working`を
#     足す（#2886）。28以前は既定の`Stop`だけを許可するため、APIエラーで中断して`working`の
#     まま止まったセッションへは、画面のボタンを押しても毎回「作業中のため送りませんでした」で
#     見送られていた。
# 30: 計画レビューのagentを読み、Codex CLIも起動する（#3186）。
# 31: develop向けPRのAIレビュー（`PR_REVIEW`）をDispatchJobとして受け取り、Codexレビューを
#     tmuxで起動する（#3990）。かつての`--sweep`（全リポジトリのopen PRを巡回して要求印を拾う）は
#     廃止し、使用量の補完・送り直し（`--usage-flush`）と、確定したレビューの最終マージ判定の
#     再開の巡回（`POST /api/dispatch/pr-review/resume-sweep`）だけを残した。
# 32: REVIEW_FIXを独立ジョブとして購読認証のCodexで実行する（#4043）。
# 33: チャット相談のモデル呼び出し（`CHAT_TURN`）を受け取り、ログイン済みのCodex CLIで答えを
#     作って返す（#4109。`scripts/run-chat-codex.sh`）。
# 34: コードレビュー（`CODE_REVIEW`）を起動時点で`succeeded`にせず`running`のまま渡し、完了・失敗・
#     時間切れはレビューのランナー（`run-code-review.sh`）が結果コメントの到達を確かめてから報告する。
#     本数の上限は死んだペインだけが残るセッションを数えない（#4116）。
# 35: リリースPRの統合検証（`RELEASE_VERIFY`）を受け取り、`run-release-verify.sh`をtmuxで起動する（#4237）。
# 36: リリースPRの全体AIレビュー（`RELEASE_REVIEW`）を受け取り、`run-release-review.sh`をtmuxで起動する（#4238）。
# 38: 追加指示の`stashInput`を読み、入力欄の未送信入力を完全に取得・保存できたときだけ消して
#     今回の指示を送る（#4383）。37以前は未送信入力があれば従来どおり見送る。
# 39: 未送信入力の退避対応をstashInputとして明示申告する（#4408）。
# 40: Issueに紐づかないリモートセッション（`REMOTE_SESSION`・`REMOTE_SESSION_KILL`）を受け取り、
#     `start-remote-session.sh`で起動・終了する。生きているものはホスト申告の`remoteSessions`で送る（#4743）。
# 41: 終了したリモートセッションを同じ名前で起動し直すと、ランチャーが同じworktreeパスの転記を見つけて
#     `claude --continue`で会話ごと再開する（#4874）。issue-deckはこの版数以上のホストにだけ「再開」を配る。
# 42: 横断質問（`CROSS_REPO_QUESTION`）の実行と申告（`crossRepoQuestion`）を撤去する（#5051）。
#     issue-deckは#5051以降この種別を配らず、古い版の申告も読まないので、どちらの組み合わせでも
#     ジョブの取得・報告は変わらない。
# 43: リモートセッションの起動時に最初の指示（`initialPrompt`）を受け取り、ランチャーへ
#     `ISSUE_DECK_REMOTE_INITIAL_PROMPT`で渡す（#5405）。issue-deckは指示つきの起動をこの版数以上のホストにだけ配る。
# 44: 新方式の公開の自動修正（`RELEASE_FIX`）を受け取り、`run-release-fix.sh`をtmuxで起動する（#5714）。
# 45: 統合検証（`RELEASE_VERIFY`）も、同じ対象の前回のセッションが終わるのを待ってから起動する（#5809）。
# 46: iOSウィジェットの実描画（`IOS_WIDGET_SNAPSHOT`）を受け取り、`run-ios-widget-snapshot.sh`を
#     バックグラウンドで起こす。実行できるかを`iosWidgetSnapshot`で申告する（#6025）。
# 47: 依存待ちの巡回へホスト名を送り、返ってきた依存待ちのセッションを入力欄が空なら閉じる（#6690）。
#     閉じたままのセッション名はworktreeの掃除から外すためのファイルへ書く。
DISPATCH_POLLER_VERSION="47"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# ホストのOS差（Ubuntu＝サブPC／macOS＝Mac mini）の吸収（#5529）。**他のライブラリより先に読む。**
# bash 4以降でなければここで止まり、macOSではGNU coreutils・util-linuxをPATHの先頭へ置くため、
# 以降のライブラリと子プロセス（tmuxサーバー・ランチャー）がGNU版の`date`・`stat`・`timeout`・
# `setsid`・`flock`をそのまま使える。
# shellcheck source=scripts/lib/os-compat.sh
source "$SCRIPT_DIR/lib/os-compat.sh"

# 「どのリポジトリを起動できるか」の判定は受け口（start-local-session.sh）と共有する。
# **判定を二重に持つと、申告と実際の起動可否が必ずずれる**（#1179のコメント）。
# 手作業の`<…>`へ値を差し込む規則（#2403）。**issue-deck側と突き合わせる2枚目の壁**なので、
# pollerの中に書かずに切り出してテストから直接呼べるようにしてある
# shellcheck source=scripts/lib/manual-step-fill.sh
source "$SCRIPT_DIR/lib/manual-step-fill.sh"

# shellcheck source=scripts/lib/local-repo-resolve.sh
source "$SCRIPT_DIR/lib/local-repo-resolve.sh"
# 進捗報告の設定漏れを起動時に1度だけ知らせるために読む（#1236。報告そのものはランチャーが行う）。
# shellcheck source=scripts/lib/progress-report.sh
source "$SCRIPT_DIR/lib/progress-report.sh"
# セッションを畳んだときの状態ファイルの後始末に使う（#1332。reap-sessions.shと同じ扱い）。
# shellcheck source=scripts/lib/session-state.sh
source "$SCRIPT_DIR/lib/session-state.sh"
# shellcheck source=scripts/lib/dependency-suspend.sh
source "$SCRIPT_DIR/lib/dependency-suspend.sh"
# APIエラーで中断したセッションの検知（#1971）、ツール呼び出しが実行されないまま止まった
# セッションの検知（#2655）、Codexのターンが閉じないまま止まったセッションの検知（#3174）。
# **転記を読むのはこの用途だけ**で、判定の中身は`lib/session-resume.sh`・
# `lib/session-tool-call-stall.sh`・`lib/session-codex-turn-stall.sh`、転記の場所の解決は
# `lib/session-transcript.sh`が持つ。
# shellcheck source=scripts/lib/session-transcript.sh
source "$SCRIPT_DIR/lib/session-transcript.sh"

# 別のAIへ引き継ぐときの要約の書き出し（#3496）。元セッションを止める前に呼ぶ。
# shellcheck source=scripts/lib/session-handoff.sh
source "$SCRIPT_DIR/lib/session-handoff.sh"
# shellcheck source=scripts/lib/session-resume.sh
source "$SCRIPT_DIR/lib/session-resume.sh"
# 「更新して再起動」の前に作業ツリーを確かめる（#3588）
# shellcheck source=scripts/lib/self-update.sh
source "$SCRIPT_DIR/lib/self-update.sh"
# shellcheck source=scripts/lib/session-tool-call-stall.sh
source "$SCRIPT_DIR/lib/session-tool-call-stall.sh"
# shellcheck source=scripts/lib/session-codex-turn-stall.sh
source "$SCRIPT_DIR/lib/session-codex-turn-stall.sh"
# Codexのセッションの作業ステップを転記から`.step`へ書く（#3213）。Codexは`PostToolUse`フックを
# 繋いでおらず、フックが書くはずの`.step`が空のままだった。分類は`lib/session-step.sh`。
# shellcheck source=scripts/lib/session-step.sh
source "$SCRIPT_DIR/lib/session-step.sh"
# shellcheck source=scripts/lib/session-codex-step.sh
source "$SCRIPT_DIR/lib/session-codex-step.sh"
# Codexのセッションへの追加指示（#2519）。**`send-keys`を使わない**ので3段階プロトコルの
# 外側に置いてある（`codex queue`はTUIのキー入力を経由しない）。
# shellcheck source=scripts/lib/codex-queue.sh
source "$SCRIPT_DIR/lib/codex-queue.sh"
# Codexのセッション名を`<リポジトリ名> #<Issue番号>`へ揃え直す（#3220）。`SessionStart`で
# 付けた名前がモデルの自動命名で消えると、ChatGPTアプリのリモート制御からIssueを選べなくなる。
# shellcheck source=scripts/lib/codex-thread-name.sh
source "$SCRIPT_DIR/lib/codex-thread-name.sh"
# 終わったCodexセッションをChatGPTアプリのリモート一覧から外し、Remote Controlのデーモンを
# 落ちたままにしない（#3357）。
# shellcheck source=scripts/lib/codex-thread-archive.sh
source "$SCRIPT_DIR/lib/codex-thread-archive.sh"
# サブPCのClaude Codeのログイン切れの検知（#5320）。切れている間は新規起動を見送り、
# ホストごとに1回だけissue-deckへ引き上げる（scripts/login-expiry.test.mjs）。
# shellcheck source=scripts/lib/login-expiry.sh
source "$SCRIPT_DIR/lib/login-expiry.sh"
# メモリ・SWAPの逼迫で起動を見送るかの判定（#2095）。**判定だけを別に持つ**のは、
# 壊れると「起動が永久に止まる」か「逼迫しても止まらない」のどちらかになる境界で、
# 実機を用意せずに確かめられるようにしておきたいため（scripts/launch-hold.test.mjs）。
# shellcheck source=scripts/lib/launch-hold.sh
source "$SCRIPT_DIR/lib/launch-hold.sh"
# 空きメモリに応じて本数の上限を静的な上限より絞る判定（#3780）。launch-hold.shと同じ理由で
# 判定だけを別に持つ（scripts/session-cap.test.mjs）。
# shellcheck source=scripts/lib/session-cap.sh
source "$SCRIPT_DIR/lib/session-cap.sh"
# ローカルセッションのトークン使用量の集計（#2350）。issue-deckの画面へ報告するために読む
# （#2504）。**転記を開くのはこのlibだけ**で、読むのは`message.usage`と時刻・作業ディレクトリ。
# shellcheck source=scripts/lib/session-usage.sh
source "$SCRIPT_DIR/lib/session-usage.sh"
# Codexのプラン枠の最新値を転記から抽出する（#2535）。会話本文は読まない。
# shellcheck source=scripts/lib/codex-usage.sh
source "$SCRIPT_DIR/lib/codex-usage.sh"
# Gemini（Antigravity CLI）の利用枠を`agy usage --json`から抽出する（#6874）。
# shellcheck source=scripts/lib/gemini-usage.sh
source "$SCRIPT_DIR/lib/gemini-usage.sh"
# shellcheck source=scripts/lib/gemini-session-usage.sh
source "$SCRIPT_DIR/lib/gemini-session-usage.sh"
# Codexのサンドボックスを組み立てられるかの下見（#2526）。**申告（`codex_capable`）と実際の
# 起動（start-issue.sh）が同じ判定を使う**ようにここから読む。判定を二重に持つと、画面で
# 選べるのにセッションが即死する状態（#2526で実際に起きた）に戻る。
# shellcheck source=scripts/lib/agent-cli.sh
source "$SCRIPT_DIR/lib/agent-cli.sh"

LAUNCHER="$SCRIPT_DIR/start-local-session.sh"
# 手作業Issueを対話しながら実施するセッション（#2771）。**代行実行（`MANUAL_STEP`）とは別**で、
# worktreeを作らずにtmuxセッションを1本立て、本文の手順を止まるところまで流す（#2830）。
MANUAL_STEP_SESSION_LAUNCHER="$SCRIPT_DIR/start-manual-step-session.sh"
# リモートセッション（#4743）。Issueに紐づかず、リポジトリだけで`claude --remote-control`を立てる
REMOTE_SESSION_LAUNCHER="$SCRIPT_DIR/start-remote-session.sh"
# 1ホストで同時に動かせるリモートセッションの本数。issue-deckの`REMOTE_SESSION_MAX_PER_HOST`と揃える。
# Issueの実装枠（`DISPATCH_MAX_SESSIONS`）とは別に数える（セッション名が`-issue-`の規約から外れるため）
REMOTE_SESSION_MAX="${ISSUE_DECK_REMOTE_SESSION_MAX:-3}"
# 起動してからRemote ControlのURLが`~/.claude/sessions/<pid>.json`に出るまで、1回の起動で待つ秒数
REMOTE_SESSION_URL_WAIT_SECONDS="${ISSUE_DECK_REMOTE_SESSION_URL_WAIT:-30}"
# URLが出ないときに起こし直す回数（#5318）。Remote Controlの登録が起動時に失敗すると（APIの
# 529など）Claude Codeは再試行せず、そのセッションはURLを持たないまま動き続ける
REMOTE_SESSION_URL_RETRIES="${ISSUE_DECK_REMOTE_SESSION_URL_RETRIES:-2}"
# 手作業の代行実行（#1828）。**pollerとは別のcgroupで走らせる**（poller自身を再起動する手順が
# あるため。理由はスクリプト冒頭のコメントを参照）。
MANUAL_STEP_RUNNER="$SCRIPT_DIR/run-manual-step.sh"
# 計画の関門（G1・#1218）のセッション（#1855）。**実装セッションとも手作業セッションとも別のランチャー**で、
# worktreeを作らず、対象リポジトリの`origin/develop`のスナップショットを読んで指摘を投稿する。
PLAN_REVIEW_LAUNCHER="$SCRIPT_DIR/start-plan-review.sh"
CODE_REVIEW_LAUNCHER="$SCRIPT_DIR/start-code-review.sh"
# develop向けPRのCodexレビュー。APIキーではなくサブPCで`codex login`済みのChatGPTサブスクリプションを
# 使うため、Actionsから直接起動せずこのランチャーへ渡す（#3917）。**ジョブ（`PR_REVIEW`）はissue-deckが
# 積み、pollerがclaimして起動する**（#3990。かつてはPRコメントの要求印を巡回して拾っていた）。
CODEX_PR_REVIEW_LAUNCHER="$SCRIPT_DIR/start-codex-pr-review.sh"
# リリースPRの統合検証（`RELEASE_VERIFY`・#4237）のランナー
RELEASE_VERIFY_RUNNER="$SCRIPT_DIR/run-release-verify.sh"
# リリースPRの全体AIレビュー（`RELEASE_REVIEW`・#4238）のランナー
RELEASE_REVIEW_RUNNER="$SCRIPT_DIR/run-release-review.sh"
# 新方式の公開の自動修正（`RELEASE_FIX`・#5714）のランナー
RELEASE_FIX_RUNNER="$SCRIPT_DIR/run-release-fix.sh"
CHAT_CODEX_RUNNER="$SCRIPT_DIR/run-chat-codex.sh"
# iOSウィジェットの実描画（`IOS_WIDGET_SNAPSHOT`・#6025）のランナー
IOS_WIDGET_SNAPSHOT_RUNNER="$SCRIPT_DIR/run-ios-widget-snapshot.sh"
# 設定「秘密値」で入力された秘密値の登録（`SECRET_PROVISION`・#6452）のランナー
SECRET_PROVISION_RUNNER="$SCRIPT_DIR/run-secret-provision.sh"
CODEX_REVIEW_FIX_LAUNCHER="$SCRIPT_DIR/start-codex-review-fix.sh"
# 確認環境（#2444）。**セッションを立てないジョブ**（`SELF_UPDATE`・`MANUAL_STEP`と同じ枠外）で、
# developの最新をそのまま開ける開発サーバーを1本だけ起こす。
PREVIEW_LAUNCHER="$SCRIPT_DIR/start-preview-dev.sh"
# ホストごとの再起動（#2496）で打つコマンド。**sudoersに書く許可と1文字も違えられない**
# （`sudo -n -l <コマンド>`は許可された表記と突き合わせるため、`/sbin/reboot`のような別名では
# 一致しない）。許可そのものは`guchi-apps/subpc`の`/etc/sudoers.d/`が持つ。
# OSごとの正規の置き場所（Ubuntuは`/usr/sbin/reboot`、macOSは`/sbin/reboot`）を使う（#5529）。
REBOOT_COMMAND="$(os_compat_reboot_command)"
# 開発サーバーの回収（#1223）。**新しい常駐プロセスは増やさず、この1巡に相乗りさせる。**
REAPER="$SCRIPT_DIR/reap-dev-servers.sh"
# 作業が終わったセッションの回収（#1256・#1223の第2段階）。同じく1巡に相乗りさせる。
SESSION_REAPER="$SCRIPT_DIR/reap-sessions.sh"
# worktreeの掃除（#1716）。**新しい常駐プロセスもsystemd timerも増やさず、この1巡に相乗りさせる。**
# ただし上の2つと違い毎巡は呼ばず、`WORKTREE_CLEANUP_INTERVAL_MINUTES` の間隔で呼ぶ。
WORKTREE_CLEANER="$SCRIPT_DIR/cleanup-worktrees.sh"
# node_modules の重複回収（#2124）。掃除と違い、ポーリングを止めないよう別プロセスで走らせる。
NODE_MODULES_DEDUPER="$SCRIPT_DIR/dedupe-node-modules.sh"
# セッションの通知（#1219）。**通知の文面と送り先を持つのは向こう1箇所**なので、pollerからも
# 同じスクリプトを呼ぶ（#1971。自動再開をあきらめたときだけ使う）。
NOTIFY_SCRIPT="$SCRIPT_DIR/session-notify.sh"

# 起動時の引数。**チェックアウトの更新のあと`exec`で自分を入れ替えるときに渡し直す**（#1927）。
POLLER_ARGV=("$@")

ANNOUNCE_ONLY=0
DRY_RUN=0
ONCE=0
for arg in "$@"; do
  case "$arg" in
    --announce-only) ANNOUNCE_ONLY=1; ONCE=1 ;;
    --dry-run) DRY_RUN=1; ONCE=1 ;;
    --once) ONCE=1 ;;
    *)
      echo "Usage: scripts/subpc-dispatch-poller.sh [--once] [--announce-only] [--dry-run]" >&2
      exit 1
      ;;
  esac
done

DISPATCH_ENV_FILE="${ISSUE_DECK_DISPATCH_ENV:-$HOME/.config/issue-deck/dispatch.env}"
if [[ -f "$DISPATCH_ENV_FILE" ]]; then
  set -a
  # shellcheck disable=SC1090
  source "$DISPATCH_ENV_FILE"
  set +a
fi

for required_command in curl jq tmux; do
  if ! command -v "$required_command" >/dev/null 2>&1; then
    echo "Error: $required_command コマンドが見つかりません。" >&2
    exit 1
  fi
done

if [[ -z "${APP_BASE_URL:-}" || -z "${DISPATCH_SECRET:-}" ]]; then
  echo "Error: APP_BASE_URL と DISPATCH_SECRET を設定してください（$DISPATCH_ENV_FILE）。" >&2
  echo "  書式は issue-deck の deploy/subpc/dispatch.env.example を参照してください。" >&2
  exit 1
fi

# 進捗（Project Status）の報告はランチャー側の仕事だが、鍵が無いと**黙って報告されない**まま
# セッションだけが立つ（起動は成功しているので、画面からは`Ready`のまま動かないように見える。
# #1236）。ここで気づけるよう、起動時に1度だけ確かめて警告する。**報告できないこと自体は
# 起動を止める理由にしない**（画面やカンバンから手で進める使い方も成立する）。
if ! progress_endpoint_available "$SCRIPT_DIR/.."; then
  echo "警告: PROGRESS_REPORT_SECRET / APP_BASE_URL が見つからないため、このホストで起動した" >&2
  echo "  セッションはIssueの進捗（Project Status）を報告しません（$DISPATCH_ENV_FILE）。" >&2
  echo "  書式は issue-deck の deploy/subpc/dispatch.env.example を参照してください。" >&2
fi

HOST_NAME="${DISPATCH_HOST_NAME:-$(hostname -s)}"
MAX_JOBS="${DISPATCH_MAX_JOBS:-1}"
BASE_URL="${APP_BASE_URL%/}"

# 設定値は外部（chmod 600のファイル）から来るので、数値であることを確かめてから使う。
# 不正な値で無限に近い間隔になったり、`sleep`が毎回失敗して実質ビジーループになるのを防ぐ。
require_positive_int() {
  local name="$1" value="$2" fallback="$3"
  if [[ -z "$value" ]]; then
    printf '%s\n' "$fallback"
    return 0
  fi
  if [[ ! "$value" =~ ^[1-9][0-9]*$ ]]; then
    echo "Error: $name は正の整数で指定してください: $value（$DISPATCH_ENV_FILE）" >&2
    exit 1
  fi
  printf '%s\n' "$value"
}

# 0を「無効」の意味で使える設定値のための版（#1612）。回収まわりの分数（`DEV_SERVER_IDLE_MINUTES`
# など）と同じ約束で、0は壊れた値ではなく「その機能を止める」という指定。
require_non_negative_int() {
  local name="$1" value="$2" fallback="$3"
  if [[ -z "$value" ]]; then
    printf '%s\n' "$fallback"
    return 0
  fi
  if [[ ! "$value" =~ ^(0|[1-9][0-9]*)$ ]]; then
    echo "Error: $name は0以上の整数で指定してください: $value（$DISPATCH_ENV_FILE）" >&2
    exit 1
  fi
  printf '%s\n' "$value"
}

# 既定は30秒（#1624で60秒から短くした）。この間隔がそのまま「画面のボタンを押してから起動が
# 始まるまで」と「実行キューに出る使用率の古さ」の上限になる。1巡でissue-deckへ行くのは
# HTTP 2回・DBクエリ数件なので、倍にしても負荷は無視できる。
POLL_INTERVAL="$(require_positive_int DISPATCH_POLL_INTERVAL_SECONDS "${DISPATCH_POLL_INTERVAL_SECONDS:-}" 30)"

# リモートセッション（#4743）を無操作で自動終了するまでの分数（#4871）。**0で無効。**
# 最後の会話（転記ファイルの更新）からこの時間が経ったものを巡回が畳む。放置したセッションが
# 同時実行の上限（`REMOTE_SESSION_MAX`）を塞ぎ続けないようにするため
REMOTE_SESSION_IDLE_MINUTES="$(require_non_negative_int ISSUE_DECK_REMOTE_SESSION_IDLE_MINUTES "${ISSUE_DECK_REMOTE_SESSION_IDLE_MINUTES:-}" 180)"
# 自動終了したセッション名の記録。ホスト申告の`remoteSessionsIdleEnded`で終了の理由をissue-deckへ渡す
REMOTE_SESSION_IDLE_ENDED_FILE="${XDG_STATE_HOME:-$HOME/.local/state}/issue-deck/remote-session-idle-ended"

# 「更新して再起動」（`SELF_UPDATE`）が入れ替えを保留しているか（#4871。`exec_pending_self_update`）
SELF_UPDATE_EXEC_PENDING=0

# 枠外のジョブだけを取りに行く軽い巡回の間隔（#2413）。**0で無効。**
#
# 上の巡回は回収・申告・巡回検知まで含んでおり、起動ジョブが無い巡でも実処理だけで実測約14秒
# かかる（起動ジョブがある巡は`launch_and_report`を前景で待つのでさらに長い）。手作業の
# 代行実行（#1828・#1869）は1手順ごとにジョブを積み直すため、この待ちが手順の数だけ積み上がる
# ——かといって`DISPATCH_POLL_INTERVAL_SECONDS`を短くすると、重い処理まで一緒に速くなる。
# そこで待ち時間をこの間隔で刻み、その合間に`claim`だけを叩く（`claim_out_of_band`）。
#
# **重い巡回より短いときだけ働く。** 同じか長い値は「刻まない」と同じ意味なので無効に倒す。
FAST_POLL_INTERVAL="$(require_non_negative_int DISPATCH_FAST_POLL_INTERVAL_SECONDS "${DISPATCH_FAST_POLL_INTERVAL_SECONDS:-}" 3)"
if [[ "$FAST_POLL_INTERVAL" -ge "$POLL_INTERVAL" ]]; then
  FAST_POLL_INTERVAL=0
fi

LAUNCH_TIMEOUT="$(require_positive_int DISPATCH_LAUNCH_TIMEOUT_SECONDS "${DISPATCH_LAUNCH_TIMEOUT_SECONDS:-}" 900)"

# 生かしておく実装セッションの上限（#1361）。
#
# `AppSetting.dispatchConcurrency` は**ジョブの払い出しにしか効かない**（tmuxが立った時点で
# ジョブは`succeeded`）ため、生きているセッションの本数には上限が無い。回収（reap-sessions.sh）は
# 「判定できなければ畳まない」設計で、IssueがOPENだったり人の入力待ちのセッションは正当に残るので、
# 入口を絞らない限り本数は単調に増える。2026-08-14には34本まで積み上がり、サブPCが
# メモリ枯渇で停止した（SSHもコンソールも応答せず、Magic SysRqでの再起動が要った）。
#
# 上限はホストの搭載メモリで決まる。サブPC（13.9GB）では実測で1セッション約390MBに加え、
# 開発サーバーが最大3本（#1177）走るため、12本で1〜2割の余裕を残す見当。
# 別のホストへ載せるときは搭載メモリに合わせて dispatch.env で変える。
MAX_SESSIONS="$(require_positive_int DISPATCH_MAX_SESSIONS "${DISPATCH_MAX_SESSIONS:-}" 12)"

# 同時に走らせる計画レビュー（#1855）の上限。**`DISPATCH_MAX_SESSIONS`とは別に持つ。**
#
# 計画レビューのセッションは`-issue-`の規約から外してあるため上の本数に数えられず、ジョブも
# セッションが立った時点で閉じる（枠が即座に空く）。**何も見ないと同時に何本でも走る**ので、
# ここで別に止める。実装セッションより小さく取るのは、読むだけで数分で終わる代わりに、
# 走っている間はモデル呼び出しがそのぶん並ぶため（1本$0.7〜1.5）。
MAX_PLAN_REVIEWS="$(require_positive_int DISPATCH_MAX_PLAN_REVIEWS "${DISPATCH_MAX_PLAN_REVIEWS:-}" 2)"
MAX_CODE_REVIEWS="$(require_positive_int DISPATCH_MAX_CODE_REVIEWS "${DISPATCH_MAX_CODE_REVIEWS:-}" 2)"

# 0〜100の割合として受け取る設定値のための版（#2095）。**0は「無効」**（その項目では見送らない）で、
# 回収まわりの分数と同じ約束。100を超える値は、そのまま「絶対に超えない閾値」＝無効と区別が
# 付かなくなるため弾く。
require_percent() {
  local name="$1" value="$2" fallback="$3"
  if [[ -z "$value" ]]; then
    printf '%s\n' "$fallback"
    return 0
  fi
  if [[ ! "$value" =~ ^(0|[1-9][0-9]?|100)$ ]]; then
    echo "Error: $name は0〜100の整数で指定してください: $value（$DISPATCH_ENV_FILE）" >&2
    exit 1
  fi
  printf '%s\n' "$value"
}

# メモリ・SWAPが逼迫している間、新しいセッションの起動ジョブを取りに行かないための閾値（#2095）。
# **0で無効**（その項目では見送らない）。
#
# **`DISPATCH_MAX_SESSIONS`が見ているのは本数だけで、実際の空きメモリは見ていない。** 12本に
# 届いていなくても重い作業（テスト・ビルド）が重なっていれば、そこへさらにセッションを足して
# しまう。#2076で重いコマンドの同時本数は絞ったが、あちらは走り出した後の話で、こちらは
# 「入口で実際の余力を見る」という別の対処。片方だけでは残る。
#
# 見るのは1巡の入口で集めた`metrics`（`collect_host_metrics`）で、**画面に出ている数字と同じもの**。
# 見送っている間も制御ジョブ（停止・追加指示）は従来どおり取りに行く（`live_sessions >= MAX_SESSIONS`
# と同じ形）。**取れなかった巡は見送らない**（余力が分からないことを理由に止めると、
# `/proc`が読めないだけで起動が永久に止まる）。
#
# 既定の85%は画面の使用率が赤くなる境目（`src/lib/dispatch/host-metrics.ts`の
# `CRITICAL_PERCENT`）に合わせてある。**見た目の警告と実際の見送りを同じ線に置く**ためで、
# 別の値にすると「赤いのに起動する」「赤くないのに止まっている」が起きる。
MEMORY_HOLD_PERCENT="$(require_percent DISPATCH_MEMORY_HOLD_PERCENT "${DISPATCH_MEMORY_HOLD_PERCENT:-}" 85)"
# **SWAPの省略時既定はOSによらず0（SWAPでは見送らない）**（#6050でmacOS・#6163でLinux）。
# SWAPへ退避したページは、そのプロセスが触るか終わるまで戻らない。メモリが空いてもSWAP使用率は
# 下がらず、待機中のセッションは長く残るため「過去の逼迫の名残」として高止まりする。新規起動を
# 止めてもSWAPは減らず、起動だけが止まり続けていた（macOSは#5591で80へ緩めた後も同じ。#6050。
# Linuxでも、DeskMiniがメモリ33%・CPU1%なのにSWAP 53%で上限50%に掛かり止まっていた。#6163）。
# 今の逼迫はメモリ使用率（LinuxはMemTotal−MemAvailable、macOSはアクティブ＋Wired＋圧縮）に出るので、
# そちらの85%で見送る。SWAPでも止めたいホストだけ`dispatch.env`で明示する。
SWAP_HOLD_PERCENT="$(require_percent DISPATCH_SWAP_HOLD_PERCENT "${DISPATCH_SWAP_HOLD_PERCENT:-}" 0)"
# CPUの上限（#5591）。90%以上で起動を見送る。瞬間値で揺れるが、見送りは1巡だけで次の巡に自動再開し、
# 実行中のセッションは落とさない。常時高いホストは0で無効にできる。
CPU_HOLD_PERCENT="$(require_percent DISPATCH_CPU_HOLD_PERCENT "${DISPATCH_CPU_HOLD_PERCENT:-}" 90)"

# 空きメモリに応じて本数の上限を絞る（#3780）。**0（既定）で無効**＝`DISPATCH_MAX_SESSIONS`のまま。
# 実効上限は`min(DISPATCH_MAX_SESSIONS, 生きている本数 + (空き - 余白) ÷ 1本あたりの見積り)`。
# 見るのは`announce`が集めた`metrics`で、画面の使用率と同じ値（取れなかった巡は絞らない）。
SESSION_MEMORY_MB="$(require_non_negative_int DISPATCH_SESSION_MEMORY_MB "${DISPATCH_SESSION_MEMORY_MB:-}" 0)"
SESSION_MEMORY_RESERVE_MB="$(require_non_negative_int DISPATCH_SESSION_MEMORY_RESERVE_MB "${DISPATCH_SESSION_MEMORY_RESERVE_MB:-}" 2048)"

# チェックアウトの遅れ（#1612）を数え直す間隔（分）。**0で無効**（fetchを一切行わない）。
#
# 既定の6時間は「毎巡fetchしたくない」と「遅れに気付くのが1日遅れては意味が無い」の間を取った値。
# 遅れの数字は最後にoriginを見た時点のものなので、間隔を延ばすほど申告が古くなる（どの時点の
# 数字かは`fetchedAt`として一緒に申告し、画面が古ければ注記を出す）。
# チェックアウトの自動更新（#4118）。**0で無効**（従来どおり画面の「更新して再起動」だけで更新する）。
#
# 画面に「◯コミット遅れ」「再起動待ち」が出る条件と同じ状態を巡回の終わりに見つけたら、
# 画面のボタンと同じ手順（`git pull --ff-only`→`exec`で入れ替え）を自分で行う。
AUTO_SELF_UPDATE="$(require_non_negative_int DISPATCH_AUTO_SELF_UPDATE "${DISPATCH_AUTO_SELF_UPDATE:-}" 1)"
# 失敗した自動更新をやり直すまでの間隔（分）。作業ツリーが汚れたままなどで毎巡失敗し続けない歯止め
AUTO_SELF_UPDATE_RETRY_MINUTES="$(require_non_negative_int \
  DISPATCH_AUTO_SELF_UPDATE_RETRY_MINUTES "${DISPATCH_AUTO_SELF_UPDATE_RETRY_MINUTES:-}" 60)"
# 失敗の記録（1行目＝epoch秒、2行目＝理由）。`exec`で入れ替わっても残すためファイルに置く
AUTO_SELF_UPDATE_STATE_FILE="${XDG_STATE_HOME:-$HOME/.local/state}/issue-deck/auto-self-update"

# 自動更新が有効なら、遅れに気付くのが半日後では意味が無いので既定を6時間から30分へ縮める
# （明示した値は尊重する）。
CHECKOUT_FETCH_DEFAULT_MINUTES=360
((AUTO_SELF_UPDATE > 0)) && CHECKOUT_FETCH_DEFAULT_MINUTES=30
CHECKOUT_FETCH_INTERVAL_MINUTES="$(require_non_negative_int \
  DISPATCH_CHECKOUT_FETCH_INTERVAL_MINUTES "${DISPATCH_CHECKOUT_FETCH_INTERVAL_MINUTES:-}" "$CHECKOUT_FETCH_DEFAULT_MINUTES")"

# worktreeを掃除する間隔（分）。**0で無効**（#1716）。
#
# 既定の60分は「消し忘れを溜めない」と「1巡を長く塞がない」の間を取った値。掃除は
# `git fetch` と `gh pr list` を1回ずつ叩き、worktreeの本数ぶんの走査を行うため、
# 毎巡（30秒ごと）呼ぶには重い。
WORKTREE_CLEANUP_INTERVAL_MINUTES="$(require_non_negative_int \
  WORKTREE_CLEANUP_INTERVAL_MINUTES "${WORKTREE_CLEANUP_INTERVAL_MINUTES:-}" 60)"
# npm・yarnのworktreeで重複した node_modules をハードリンクへまとめる間隔（#2124）。
# 掃除（60分）より桁違いに重い（全リポジトリで15分前後）ので、既定は1日1回。0で無効。
NODE_MODULES_DEDUPE_INTERVAL_MINUTES="$(require_non_negative_int \
  NODE_MODULES_DEDUPE_INTERVAL_MINUTES "${NODE_MODULES_DEDUPE_INTERVAL_MINUTES:-}" 1440)"

# ローカルセッションのトークン使用量をissue-deckへ報告する間隔（分）。**0で無効**（#2504）。
#
# 既定の5分は「画面を開いたときに走っているセッションのぶんが載っている」と「毎巡（30秒ごと）
# 転記を舐めない」の間を取った値。集計は転記の**最終更新**で前段を絞るため、平常時に開くのは
# 数十ファイルで1秒前後で終わる。
SESSION_USAGE_INTERVAL_MINUTES="$(require_non_negative_int \
  SESSION_USAGE_INTERVAL_MINUTES "${SESSION_USAGE_INTERVAL_MINUTES:-}" 5)"
# 動いているセッションの使用量だけを報告する間隔（秒）。**0で無効**（#3135）。
#
# 「AI使用量」の実行中のセッション欄を20秒おきに新しくするためのもの。上の5分おきの報告は
# 直近2日の転記を全部開く（実測で約180本・0.8秒・本文130KB）ので、それを20秒へ縮めずに、
# **最終更新が直近の転記（と同じ作業ディレクトリの転記）だけ**を開く軽い報告を別に回す
# （実測0.05秒・数KB）。刻みは速い巡回（`DISPATCH_FAST_POLL_INTERVAL_SECONDS`）に載るため、
# それより細かくはならない。
SESSION_USAGE_LIVE_INTERVAL_SECONDS="$(require_non_negative_int \
  SESSION_USAGE_LIVE_INTERVAL_SECONDS "${SESSION_USAGE_LIVE_INTERVAL_SECONDS:-}" 20)"
# 1回の報告で開く転記の範囲（日）。**pollerが止まっていた間を埋められる長さにする。**
# 転記単位の集計は常にその転記の全期間ぶんなので、範囲を広げても数字は二重にならない
# （同じ行を上書きするだけ）。
SESSION_USAGE_WINDOW_DAYS="$(require_positive_int \
  SESSION_USAGE_WINDOW_DAYS "${SESSION_USAGE_WINDOW_DAYS:-}" 2)"
# 初回だけ遡って埋める範囲（日）。**成功するまで何度でも初回として扱う**（下の
# `SESSION_USAGE_BACKFILL_STAMP`）。転記自体の保持期間を超えて遡っても意味は無い。
SESSION_USAGE_BACKFILL_DAYS="$(require_positive_int \
  SESSION_USAGE_BACKFILL_DAYS "${SESSION_USAGE_BACKFILL_DAYS:-}" 30)"

# APIを叩く。本文を標準出力へ、HTTPステータスを最終行へ出す形は扱いにくいため、
# 一時ファイルへ本文を落としてステータスだけを返り値で見る。
# **シークレットはコマンドライン引数に置かない**（`ps` で他プロセスから見えるため）。
# `--header @-` で標準入力から渡す。
API_RESPONSE_BODY=""
API_RESPONSE_STATUS="000"
API_RESPONSE_URL=""

api_call() {
  local method="$1" path="$2" body="${3:-}"
  local response_file body_file="" status
  response_file="$(mktemp)"
  # **本文は`--data`の引数ではなく一時ファイルへ書いて`--data-binary @file`で渡す**（#2870）。
  # 1コマンドライン引数にはLinuxカーネルの`MAX_ARG_STRLEN`（32ページ＝131,072バイト）という
  # 上限があり、超えると`curl`自体が`execve`の`E2BIG`で起動できない（`journalctl`に
  # `Argument list too long`とだけ残り、curlのエラーハンドリングを一切経由しないため
  # `API_RESPONSE_STATUS`は`000`＝接続不可と区別が付かなくなる）。ローカルセッションの
  # トークン使用量報告（`report_session_usage`）は1チャンク200件で約140KBになり、実際に
  # このホストで送信のたびに毎回ここで落ちていた。`--data`のままだと改行が除去されるため
  # `--data-binary`にする。Authorizationヘッダーは`--header @-`で標準入力を使っているので、
  # 本文をそちらへ載せることはできない。
  if [[ -n "$body" ]]; then
    body_file="$(mktemp)"
    printf '%s' "$body" >"$body_file"
  fi
  # shellcheck disable=SC2064
  trap "rm -f '$response_file' '$body_file'" RETURN

  local curl_args=(
    --silent --show-error
    --max-time 30
    --request "$method"
    --header "Content-Type: application/json"
    --output "$response_file"
    --write-out '%{http_code}'
  )
  if [[ -n "$body_file" ]]; then
    curl_args+=(--data-binary "@$body_file")
  fi

  status="$(printf 'Authorization: Bearer %s\n' "$DISPATCH_SECRET" |
    curl "${curl_args[@]}" --header @- "$BASE_URL$path" || true)"

  API_RESPONSE_BODY="$(cat "$response_file")"
  API_RESPONSE_STATUS="${status:-000}"
  API_RESPONSE_URL="$BASE_URL$path"
  [[ "$API_RESPONSE_STATUS" =~ ^2 ]]
}

# レスポンスボディをログの1行に収まる形へ整える（#1210）。
#
# **ボディをそのまま出すとログが潰れる。** 本番が404や502を返すとNext.jsのエラーページの
# HTML（約10KB・改行入り）がそのまま返り、pollerは毎分動くため
# `journalctl -u issue-deck-dispatch-poller` がHTMLで埋まって本来見たい失敗理由が読めなくなる。
#
# 改行・タブを空白へ潰して1行にしたうえで、先頭 $LOG_BODY_MAX_CHARS 文字までに切り詰める。
# JSONのエラーレスポンス（`{"error":"..."}`）はこの長さに収まるため情報は落ちず、HTMLでも
# 先頭の `<!DOCTYPE html>` が見えれば「APIではなくページが返っている＝ルートが無い」と判断できる。
LOG_BODY_MAX_CHARS=200
summarize_response_body() {
  local body="$1"
  body="$(printf '%s' "$body" | tr '\n\r\t' '   ' | tr -s ' ')"
  body="${body#"${body%%[![:space:]]*}"}"
  body="${body%"${body##*[![:space:]]}"}"
  if [[ -z "$body" ]]; then
    printf '(本文なし)'
  elif (( ${#body} > LOG_BODY_MAX_CHARS )); then
    # 切り詰めたことが分かるよう末尾に印を付ける。
    printf '%s…' "${body:0:LOG_BODY_MAX_CHARS}"
  else
    printf '%s' "$body"
  fi
}

# APIが答えられない理由を、次に何を直せばよいかが分かる形で出す。
# **切り詰めるのはボディだけで、URLとステータスコードは必ず残す**（どの経路が何で落ちたかが
# 分からなくなると、切り詰めた意味が無い）。
report_api_failure() {
  local label="$1"
  local target="${API_RESPONSE_URL:-$BASE_URL}"
  case "$API_RESPONSE_STATUS" in
    503)
      echo "Error: $label: issue-deck側で DISPATCH_SECRET が未設定です（503 $target）。" >&2
      ;;
    401)
      echo "Error: $label: DISPATCH_SECRET の値が一致しません（401 $target）。$DISPATCH_ENV_FILE を確認してください。" >&2
      ;;
    000)
      # **「接続不可」とは限らない**（#2870）。`curl`自体がタイムアウトした場合だけでなく、
      # 本文が長すぎて`curl`プロセスが`execve`の`E2BIG`で起動できなかった場合も、
      # curlのエラーハンドリングを一切経由しないため同じ`000`になる（後者は
      # `journalctl`に`Argument list too long`として残るので、疑うときはそちらも見る）。
      echo "Error: $label: $target へ接続できないか、リクエストを送信できませんでした（000）。" >&2
      ;;
    *)
      echo "Error: $label: HTTP $API_RESPONSE_STATUS $target $(summarize_response_body "$API_RESPONSE_BODY")" >&2
      ;;
  esac
}

# --- 申告 ---------------------------------------------------------------------
# 「自分が実行できるリポジトリ」を申告する。issue-deck側はこの一覧を信じて割り当てるため、
# **start-local-session.sh と同じ4つの検証を通ったものだけ**を載せる（判定は共有ライブラリ）。
# 併せて生存報告も兼ねており、途絶えたホストはissue-deck側でofflineとして扱われる。

ios_automation_state_dir() {
  printf '%s' "${ISSUE_DECK_IOS_AUTOMATION_STATE:-${XDG_STATE_HOME:-$HOME/.local/state}/issue-deck/ios-automation}"
}

# 次の巡で`sweep_ios_prechecks`が間隔を待たずに走るよう、最後に巡回した時刻を消す（#4881）。
# セッションを閉じた直後に、そのセッションを待って保留していたPRを見直させるために使う。
# 走っている巡回は止めない（flockで二重起動しないので、終わった後の巡で拾われる）
request_ios_precheck_resweep() {
  rm -f "$(ios_automation_state_dir)/last-sweep" 2>/dev/null || true
}

# 専用flockを検証・修復の終了まで保持。pollerを再起動しても二重起動しない。
sweep_ios_prechecks() {
  [[ "$DRY_RUN" -eq 0 ]] || return 0
  command -v flock >/dev/null 2>&1 || return 0
  command -v node >/dev/null 2>&1 || return 0
  local dir
  dir="$(ios_automation_state_dir)"
  mkdir -p "$dir"
  chmod 700 "$dir"
  (
    flock -n 9 || exit 0
    local now last interval
    now="$(date +%s)"
    last="$(cat "$dir/last-sweep" 2>/dev/null || echo 0)"
    interval="${ISSUE_DECK_IOS_SWEEP_INTERVAL_SECONDS:-300}"
    [[ "$interval" =~ ^[0-9]+$ && "$interval" -gt 0 ]] || exit 0
    [[ "$last" =~ ^[0-9]+$ ]] || last=0
    (( now - last >= interval )) || exit 0
    printf '%s' "$now" > "$dir/last-sweep"
    node "$SCRIPT_DIR/ios-precheck-sweep.mjs"
  ) 9>"$dir/worker.lock" >>"$dir/sweep.log" 2>&1 < /dev/null &
}

# 実装セッションと、ロックを保持するiOS検証workerを起動枠へ数える。
count_issue_sessions() {
  local count lock
  count="$(tmux list-sessions -F '#{session_name}' 2>/dev/null | grep -cE '^.+-issue-[1-9][0-9]*$' || true)"
  lock="$(ios_automation_state_dir)/worker.lock"
  if [[ -f "$lock" ]] && command -v flock >/dev/null 2>&1 && ! flock -n "$lock" true; then
    count=$((count + 1))
  fi
  printf '%s\n' "$count"
}

# 生きている計画レビューのセッションの本数（#1855）。
#
# **`count_issue_sessions`とは別に数える。** 計画レビューのセッション名は`-issue-`の規約から
# 外してあり（そうしないとセッション報告・停止／終了の突き合わせに混ざる）、そのぶん
# `DISPATCH_MAX_SESSIONS`の計上からも外れる。ジョブはセッションが立った時点で成功として
# 閉じるため枠も即座に空き、**このまま何も見ないと同時に何本でも走りうる**。
#
# **生きているペインを持つセッションだけを数える**（#3772）。`start-plan-review.sh`は
# `remain-on-exit failed`で、失敗したレビューのペインを読めるよう残す。これを数えると、
# 失敗が2本残った時点から計画レビューが二度と起動しなくなる（空き本数が0のまま、
# ジョブは`QUEUED`で待ち続ける）。
count_plan_review_sessions() {
  tmux list-panes -a -F $'#{session_name}\t#{pane_dead}' 2>/dev/null |
    awk -F '\t' '$2 != "1" && $1 ~ /^.+-plan-review-[1-9][0-9]*$/ { print $1 }' |
    sort -u | wc -l | tr -d ' '
}

# 稼働中の計画レビューを実行状況へ載せる形にする（#3924）。実装セッションの`report_sessions`
# には混ぜない——あちらへ入れると`-issue-`規約を前提にした本数・終了照合と取り違える。
# 死んだペインを除く規則は`count_plan_review_sessions`と同じで、画面だけが終了済みの失敗を
# 「実行中」と表示しないようにする。
plan_review_sessions_json() {
  local session_name repo_name issue_number full_name
  local entries=()

  while IFS= read -r session_name; do
    [[ "$session_name" =~ ^(.+)-plan-review-([1-9][0-9]*)$ ]] || continue
    repo_name="${BASH_REMATCH[1]}"
    issue_number="${BASH_REMATCH[2]}"
    full_name="$(resolve_session_repository "$session_name" "$repo_name")" || continue
    entries+=("$(jq -n --arg repositoryFullName "$full_name" --argjson issueNumber "$issue_number" \
      '{repositoryFullName: $repositoryFullName, issueNumber: $issueNumber}')")
  done < <(
    tmux list-panes -a -F $'#{session_name}\t#{pane_dead}' 2>/dev/null |
      awk -F '\t' '$2 != "1" && $1 ~ /^.+-plan-review-[1-9][0-9]*$/ { print $1 }' |
      sort -u
  )

  printf '%s\n' "${entries[@]+"${entries[@]}"}" | jq -s .
}

# 計画レビューの空き本数（#3772）。claimへ`planReviewMaxJobs`として渡し、計画レビューを
# 実装セッションの本数上限（`DISPATCH_MAX_SESSIONS`）の外で受け取る。
plan_review_slots() {
  local live
  live="$(count_plan_review_sessions)"
  if [[ "${live:-0}" -ge "$MAX_PLAN_REVIEWS" ]]; then
    printf '0\n'
  else
    printf '%s\n' "$((MAX_PLAN_REVIEWS - ${live:-0}))"
  fi
}

# 生きているコードレビューのセッションの本数（#698）。**`count_plan_review_sessions`と同じ理由で
# 別に数える**（セッション名を`-issue-`の規約から外してあるぶん、`DISPATCH_MAX_SESSIONS`の
# 計上に入らない）。リポジトリ全体を読むぶん1本が重いので、上限は計画レビューと同じ2本を既定にする。
#
# **死んだペインしか残っていないセッションは数えない**（#4116）。ランチャーは異常終了時にペインを
# 残す（`remain-on-exit failed`）ため、利用上限で落ちた2本が何日も残り、以降のレビューが
# 「上限（2本）に達している」として全部見送られていた（`plan_review_sessions_json`と同じ判定）。
count_code_review_sessions() {
  tmux list-panes -a -F $'#{session_name}\t#{pane_dead}' 2>/dev/null |
    awk -F '\t' '$2 != "1" && $1 ~ /^.+-code-review-[1-9][0-9]*$/ { print $1 }' |
    sort -u | grep -c . || true
}

# 手作業セッション（#2771）を起こせるか。**ランチャーが手元にあるかで判定する。**
# 申告した種別のジョブは実行できなければならないため、`true`固定にはしない（pollerだけ
# 新しくしてランチャーが同期されていない、という状態がありうる）。申告しないと画面の「セッションを起動」が押せず、
# 押せない理由に「pollerが対応していない」と出る。
manual_step_session_capable() {
  if [[ -f "$MANUAL_STEP_SESSION_LAUNCHER" ]]; then
    printf 'true'
  else
    printf 'false'
  fi
}

# 手作業セッションに、コマンドの承認フック（#6678）を必ず掛けるか。**フックの無い版が
# 「起動できる」と申告すると、承認なしに本番へ触れるセッションが立つ**ので、別に申告する。
manual_step_approval_capable() {
  if [[ -f "$SCRIPT_DIR/manual-step-approval-hook.py" ]] && command -v python3 >/dev/null 2>&1; then
    printf 'true'
  else
    printf 'false'
  fi
}

# リモートセッション（#4743）を起こせるか。ランチャーと`claude`が揃っているときだけ申告する
# **`claude`が`--remote-control`に対応しているかまで確かめて申告する**（#4811）。`command -v`だけだと
# 非対応の古いClaude Codeでも対応hostとして申告してしまい、起動ジョブを配られてから`failed`になる
# （ランチャーも起動時に同じ確認をして理由を付けて`failed`で返すが、それは最後の砦）
#
# `claude --help`はNodeの起動を伴い最大10秒かかるため、**`claude`の実体（パスと更新時刻）が変わった
# ときだけ**実行し直し、それ以外は前回の結果を申告する（#4816）。
REMOTE_SESSION_CAPABLE="false"
REMOTE_SESSION_CLAUDE_KEY=""

# 判定を（必要なら）取り直して`REMOTE_SESSION_CAPABLE`へ入れる。
#
# **コマンド置換（`$(...)`）から呼ばない。** サブシェルで走ると記録が親へ戻らず、毎巡
# `claude --help`を実行することになる（`refresh_manual_step_vps_capable`と同じ。申告の前に素で呼ぶ）。
refresh_remote_session_capable() {
  local claude_path key help_out rc
  claude_path="$(command -v claude 2>/dev/null || true)"
  if [[ ! -f "$REMOTE_SESSION_LAUNCHER" || -z "$claude_path" ]]; then
    # 無くなったときは記録を使わず即座に落とす
    REMOTE_SESSION_CAPABLE="false"
    REMOTE_SESSION_CLAUDE_KEY=""
    return 0
  fi
  key="${claude_path}:$(stat -L -c %Y "$claude_path" 2>/dev/null || true)"
  if [[ "$key" == "$REMOTE_SESSION_CLAUDE_KEY" ]]; then
    return 0
  fi
  help_out="$(timeout 10 claude --help 2>/dev/null </dev/null)" && rc=0 || rc=$?
  if (( rc == 124 )); then
    # 打ち切られたときは判定できていないので、記録せず次の申告で取り直す
    REMOTE_SESSION_CAPABLE="false"
    REMOTE_SESSION_CLAUDE_KEY=""
    return 0
  fi
  REMOTE_SESSION_CLAUDE_KEY="$key"
  if grep -q -- "--remote-control" <<<"$help_out"; then
    REMOTE_SESSION_CAPABLE="true"
  else
    REMOTE_SESSION_CAPABLE="false"
  fi
}

remote_session_capable() {
  if [[ "$REMOTE_SESSION_CAPABLE" == "true" && -f "$REMOTE_SESSION_LAUNCHER" ]] \
    && command -v claude >/dev/null 2>&1; then
    printf 'true'
  else
    printf 'false'
  fi
}

# 生きているリモートセッションの一覧（#4743）。ホスト申告の`remoteSessions`に載せ、issue-deckが
# `RemoteSession`の生存とURLを突き合わせる。**死んだペインだけのセッションは数えない**
remote_session_list_json() {
  local name dead url entries=()
  while IFS=$'\t' read -r name dead; do
    [[ "$name" =~ ^[A-Za-z0-9_-]+-remote-[a-z0-9]{8}$ ]] || continue
    [[ "$dead" == "1" ]] && continue
    url="$(session_transcript_remote_control_url "$name" 2>/dev/null || true)"
    entries+=("$(jq -cn --arg n "$name" --arg u "$url" \
      '{tmuxSessionName: $n} + (if $u == "" then {} else {remoteControlUrl: $u} end)')")
  done < <(tmux list-panes -a -F $'#{session_name}\t#{pane_dead}' 2>/dev/null || true)
  printf '%s\n' "${entries[@]+"${entries[@]}"}" | jq -cs 'unique_by(.tmuxSessionName)'
}

count_remote_sessions() {
  remote_session_list_json | jq 'length'
}

# 無操作のリモートセッションを畳む（#4871）。最後の活動は「転記ファイルの更新」と「tmuxの起動時刻」の
# 新しい方で、`REMOTE_SESSION_IDLE_MINUTES`を過ぎたものを`--kill-name`で終了する（worktreeは
# 作業が残っていれば残す。判定はランチャー）。畳んだ名前は記録へ追記し、申告で理由を届ける
reap_idle_remote_sessions() {
  ((REMOTE_SESSION_IDLE_MINUTES > 0)) || return 0
  [[ -f "$REMOTE_SESSION_LAUNCHER" ]] || return 0
  local now name created last path mtime
  now="$(date +%s)"
  while IFS=$'\t' read -r name created; do
    [[ "$name" =~ ^[A-Za-z0-9_-]+-remote-[a-z0-9]{8}$ ]] || continue
    [[ "$created" =~ ^[0-9]+$ ]] || continue
    last="$created"
    path="$(session_transcript_path "$name" 2>/dev/null || true)"
    if [[ -n "$path" && -f "$path" ]]; then
      mtime="$(stat -c %Y "$path" 2>/dev/null || stat -f %m "$path" 2>/dev/null || echo 0)"
      ((mtime > last)) && last="$mtime"
    fi
    ((now - last >= REMOTE_SESSION_IDLE_MINUTES * 60)) || continue
    echo "リモートセッション $name は$((REMOTE_SESSION_IDLE_MINUTES))分以上操作が無いため終了します。"
    if timeout 120 bash "$REMOTE_SESSION_LAUNCHER" --kill-name "$name" </dev/null; then
      mkdir -p "$(dirname "$REMOTE_SESSION_IDLE_ENDED_FILE")" 2>/dev/null || true
      printf '%s\t%s\n' "$now" "$name" >>"$REMOTE_SESSION_IDLE_ENDED_FILE" 2>/dev/null || true
    fi
  done < <(tmux list-sessions -F $'#{session_name}\t#{session_created}' 2>/dev/null || true)
}

# 直近（30分以内）に自動終了したリモートセッション名のJSON配列。古い行は記録から落とす
remote_session_idle_ended_json() {
  local now cutoff kept
  [[ -f "$REMOTE_SESSION_IDLE_ENDED_FILE" ]] || { printf '[]'; return 0; }
  now="$(date +%s)"
  cutoff=$((now - 1800))
  kept="$(awk -F'\t' -v c="$cutoff" '$1 ~ /^[0-9]+$/ && $1 >= c' "$REMOTE_SESSION_IDLE_ENDED_FILE" 2>/dev/null || true)"
  printf '%s\n' "$kept" >"$REMOTE_SESSION_IDLE_ENDED_FILE" 2>/dev/null || true
  printf '%s\n' "$kept" | awk -F'\t' 'NF == 2 {print $2}' | jq -Rcs 'split("\n") | map(select(length > 0)) | unique'
}

# 手作業の代行実行（#1828）を実行できるか。**実行スクリプトと、実行前の照合に使う`gh`が
# 揃っているかで判定する。** どちらか欠けたまま申告すると、押した実行が必ず失敗として残る。
#
# `gh`を必須にしているのは、**実行するコマンドがGitHub上の手作業Issueの本文に書かれたものか**を
# サブPC側でも確かめるため（issue-deck側の照合だけに頼らない多層防御）。
# 手作業の代行・巡回でこのホストを選ぶ優先順（#5568）。`DISPATCH_HOST_PRIORITY`（0以上の整数。
# 小さい方が先）をそのまま申告し、未設定・不正値は`null`（最後尾。同順位はホスト名順）。
# **サーバー側の選び方を決定的にするための材料**で、ここでは判定しない。
host_priority_json() {
  if [[ "${DISPATCH_HOST_PRIORITY:-}" =~ ^[0-9]+$ ]]; then
    printf '%s' "$DISPATCH_HOST_PRIORITY"
  else
    printf 'null'
  fi
}

manual_step_capable() {
  if [[ -f "$MANUAL_STEP_RUNNER" ]] && command -v gh >/dev/null 2>&1; then
    printf 'true'
  else
    printf 'false'
  fi
}

# 走っている代行実行を止められるか（#1882）。**`systemd-run`で起こしたtransient unitを
# `systemctl --user stop`で止める**ので、systemdのユーザーセッションが使えるかで判定する。
#
# **`manual_step_capable`とは分けて申告する。** 代行実行を実行できても、`setsid`の退避経路で
# 起こしたものは止められない。止められないと分かっていれば、画面は押す前に
# 「打ち切り（5分）まで待つことになります」と案内できる。
manual_step_abort_capable() {
  if manual_step_systemd_available; then
    printf 'true'
  elif command -v setsid >/dev/null 2>&1; then
    # systemdが無いホスト（macOS＝Mac mini）では、`setsid`で切り離したプロセスグループを
    # PIDファイルから止める（#5529。`abort_manual_step_job`）
    printf 'true'
  else
    printf 'false'
  fi
}

# 代行実行をsystemdのtransient unitで扱えるか（#1882・#5529）。
manual_step_systemd_available() {
  command -v systemd-run >/dev/null 2>&1 &&
    command -v systemctl >/dev/null 2>&1 &&
    systemctl --user show-environment >/dev/null 2>&1
}

# systemdが無いホストで切り離した代行実行の、プロセスグループのPIDを置くファイル（#5529）。
# ジョブidは呼び出し側で形を確かめてから渡す。
manual_step_pid_file() {
  printf '%s/manual-step/%s.pid' "$(os_compat_state_dir)" "$1"
}

# 埋めた値を差し込んで代行実行できるか（#2403）。**この版のスクリプトが
# `placeholderValues`を読んで差し込む実装を持っているという申告**なので、環境ではなく
# 実装の有無で決まる（＝定数`true`）。
#
# **`manual_step_capable`とは分けて申告する。** 古いpollerは知らないフィールドを黙って無視し、
# `command`（＝`<…>`が入ったままのテンプレート）をそのまま実行してしまう。#2051が防いだ
# 「`KEY=<値>`がリダイレクトとして解釈される」状態そのもので、「配ってから`failed`で返る」では
# 済まない。issue-deck側はこの申告が真でないホストへ値付きのジョブを払い出さない。
manual_step_values_capable() {
  printf 'true'
}

# VPSの手順を代行実行できるか（#2901）。**接続先が設定されていて、実際にSSHが通るかで判定する**
# （`manual_step_capable`が`gh`の有無を見るのと同じ立場で、実行できないまま申告しない）。
#
# **`manual_step_capable`とは分けて申告する。** 古いpollerはジョブの`manualStepRunTarget`を
# 黙って無視し、**VPSで実行するはずのコマンドをサブPCで実行してしまう**（`manualStepValues`と
# 同じで「配ってから`failed`で返る」では済まない）。issue-deck側はこの申告が真でないホストへ
# VPSのジョブを払い出さない。
#
# 疎通はTailscale SSHで、鍵の配布はしていない（認証はtailnetのACLが行う）。
#
# **毎巡は繋がない**（既定5分間隔でキャッシュする）。申告は30秒ごとに走るので、そのたびに
# SSHすると——とりわけVPSが落ちているとき——`ConnectTimeout`のぶん**申告そのものが毎回遅れる**。
# 直後に反映されないぶんは、設定を直したあと最大5分だけ画面が押せないことになる。
MANUAL_STEP_VPS_PROBE_INTERVAL_MINUTES="${MANUAL_STEP_VPS_PROBE_INTERVAL_MINUTES:-5}"
MANUAL_STEP_VPS_CAPABLE="false"
MANUAL_STEP_VPS_PROBED_AT=0

# 疎通の判定を（必要なら）取り直して`MANUAL_STEP_VPS_CAPABLE`へ入れる。
#
# **コマンド置換（`$(...)`）から呼ばない。** サブシェルで走るとキャッシュの更新が親へ戻らず、
# 毎巡SSHすることになる（申告を組み立てる前に、この関数を素で呼ぶ）。
refresh_manual_step_vps_capable() {
  local now interval
  if [[ -z "${MANUAL_STEP_VPS_SSH_TARGET:-}" ]]; then
    # 設定が消えたときは即座に落とす（落とす方向はキャッシュしない）
    MANUAL_STEP_VPS_CAPABLE="false"
    MANUAL_STEP_VPS_PROBED_AT=0
    return 0
  fi
  now="$(date +%s)"
  interval=$(( MANUAL_STEP_VPS_PROBE_INTERVAL_MINUTES * 60 ))
  if (( MANUAL_STEP_VPS_PROBED_AT > 0 && now - MANUAL_STEP_VPS_PROBED_AT < interval )); then
    return 0
  fi
  MANUAL_STEP_VPS_PROBED_AT="$now"
  if timeout 20 ssh -o BatchMode=yes \
    -o ConnectTimeout="${MANUAL_STEP_VPS_SSH_CONNECT_TIMEOUT:-15}" \
    "$MANUAL_STEP_VPS_SSH_TARGET" true </dev/null >/dev/null 2>&1; then
    MANUAL_STEP_VPS_CAPABLE="true"
  else
    MANUAL_STEP_VPS_CAPABLE="false"
  fi
}

# 計画レビュー（G1・#1855）のセッションを起こせるか。**ランチャーが手元にあるかで判定する**
# （`manual_step_session_capable`と同じ）。
#
# ここを`true`固定にしないことの意味は、この種別ではとりわけ大きい。計画レビューのジョブは
# **計画コメントの投稿を契機に自動で積まれる**ため、ランチャーが無いまま申告すると、
# 計画を出すたびに「未知のジョブ種別です」で失敗したジョブが画面へ並ぶ。
plan_review_capable() {
  if [[ -f "$PLAN_REVIEW_LAUNCHER" ]]; then
    printf 'true'
  else
    printf 'false'
  fi
}

# develop向けPRのAIレビュー（`PR_REVIEW`・#3990）を実行できるか。**ランチャーとCodex CLIの両方が
# 手元にあるかで判定する**（`plan_review_capable`と同じ向き。申告しないpollerへは配られない）。
# このジョブはPRのたびに自動で積まれるので、実行できないまま申告すると、PRのたびに
# 「失敗」のレビューが並び自動マージが止まる。
pr_review_capable() {
  local codex_command
  codex_command="$(agent_cli_codex_command 2>/dev/null || true)"
  if [[ -f "$CODEX_PR_REVIEW_LAUNCHER" && -n "$codex_command" ]] && command -v "$codex_command" >/dev/null 2>&1; then
    printf 'true'
  else
    printf 'false'
  fi
}

# mainへ直接マージするPRのClaudeレビュー（#6704）を実行できるか。Codex版とは別に申告する
# （古いpollerは`claude`のジョブを`failed`にするため、申告の無いホストへは配らない）。
claude_pr_review_capable() {
  if [[ -f "$CODEX_PR_REVIEW_LAUNCHER" ]] && command -v claude >/dev/null 2>&1 &&
    command -v git >/dev/null 2>&1 && command -v jq >/dev/null 2>&1; then
    printf 'true'
  else
    printf 'false'
  fi
}

# 証跡のマスキング（evidence_redact_v2・#4629）が入った更新済みのチェックアウトか
release_evidence_redacts() {
  grep -q 'evidence_redact_v2' "$SCRIPT_DIR/lib/release-evidence.sh" 2>/dev/null
}

# リリースPRの統合検証（`RELEASE_VERIFY`・#4237）を実行できるか。ランナーと`git`・`gh`・`jq`が
# 手元にあるかで判定する（申告しないpollerへは配られない）。
release_verify_capable() {
  # 失敗ログの機密を伏せる処理（evidence_redact_v2・#4629）を持たない古いチェックアウトへは配らない
  if [[ -f "$RELEASE_VERIFY_RUNNER" ]] && release_evidence_redacts && command -v git >/dev/null 2>&1 &&
    command -v gh >/dev/null 2>&1 && command -v jq >/dev/null 2>&1; then
    printf 'true'
  else
    printf 'false'
  fi
}

# リリースPRの全体AIレビュー（`RELEASE_REVIEW`・#4238）を実行できるか。ランナーと`git`・`jq`・`claude`が
# 手元にあるかで判定する（担当がCodexのときはサーバー側が`codexCapable`も見て振り分ける）。
release_review_capable() {
  if [[ -f "$RELEASE_REVIEW_RUNNER" ]] && release_evidence_redacts && command -v git >/dev/null 2>&1 &&
    command -v jq >/dev/null 2>&1 && command -v claude >/dev/null 2>&1; then
    printf 'true'
  else
    printf 'false'
  fi
}

# 新方式の公開の自動修正（`RELEASE_FIX`・#5714）を実行できるか
release_fix_capable() {
  if [[ -f "$RELEASE_FIX_RUNNER" ]] && command -v git >/dev/null 2>&1 && command -v jq >/dev/null 2>&1 &&
    command -v claude >/dev/null 2>&1; then
    printf 'true'
  else
    printf 'false'
  fi
}

# 秘密値の登録（`SECRET_PROVISION`・#6452）を実行できるか。1Passwordへの書き込み用トークンの有無も見る
secret_provision_capable() {
  if [[ -f "$SECRET_PROVISION_RUNNER" && -r "${OP_WRITER_ENV:-$HOME/.config/issue-deck/op-writer.env}" ]] &&
    command -v op >/dev/null 2>&1 && command -v gh >/dev/null 2>&1 && command -v jq >/dev/null 2>&1; then
    printf 'true'
  else
    printf 'false'
  fi
}

# iOSウィジェットの実描画（`IOS_WIDGET_SNAPSHOT`・#6025）を実行できるか。ランナーと`git`・`gh`・`jq`・
# `base64`が手元にあるかで判定する。Macへの接続（SSH・Xcode）は対象リポジトリの書き出しスクリプトが持つので
# ここでは見ない（届かなければ失敗の理由として画面へ返る）
ios_widget_snapshot_capable() {
  if [[ -f "$IOS_WIDGET_SNAPSHOT_RUNNER" ]] && command -v git >/dev/null 2>&1 && command -v gh >/dev/null 2>&1 &&
    command -v jq >/dev/null 2>&1 && command -v base64 >/dev/null 2>&1; then
    printf 'true'
  else
    printf 'false'
  fi
}

# チャット相談のモデル呼び出し（`CHAT_TURN`・#4109）を実行できるか。**実行するスクリプトと
# Codex CLIの両方が手元にあるかで判定する**（`pr_review_capable`と同じ向き）。ログイン状態は
# ここでは見ない（見送りの理由をチャットへ返せるよう、実行時に確かめて`not_logged_in`で返す）。
chat_codex_capable() {
  local codex_command
  codex_command="$(agent_cli_codex_command 2>/dev/null || true)"
  if [[ -f "$CHAT_CODEX_RUNNER" && -n "$codex_command" ]] && command -v "$codex_command" >/dev/null 2>&1; then
    printf 'true'
  else
    printf 'false'
  fi
}

# リポジトリ全体のコードレビュー（#698）のセッションを起こせるか。**ランチャーが手元にあるかで
# 判定する**（`plan_review_capable`と同じ）。こちらは人が画面から押す種別なので、申告しないと
# ダイアログの選択肢に理由付きで出る（配ってから`failed`で返すより早い）。
code_review_capable() {
  if [[ -f "$CODE_REVIEW_LAUNCHER" ]]; then
    printf 'true'
  else
    printf 'false'
  fi
}

# Codex CLIでセッションを起こせるか（#2505・#2526）。**コマンドの有無に加えて、サンドボックスを
# 実際に組み立てられるかまで見る。**
#
# ジョブの`agent`を読んで`ISSUE_DECK_AGENT`として受け口へ渡す実装はこのpollerが持っているので、
# 申告が真になった時点で「渡せること」は保証されている。残るのは実機の条件だけ。
#
# **コマンドが入っていても起こせないホストがある**（#2526）。Ubuntu 24.04の既定
# （`kernel.apparmor_restrict_unprivileged_userns = 1`）では、Codexが同梱するbubblewrapが
# サンドボックスを組み立てられず、セッションはコマンドを1本も実行できないまま終わる（実例: #2511）。
# `command -v codex`だけを見ていた間は、**画面でCodexを選べるのに即死する**状態だった。
# 判定は`scripts/lib/agent-cli.sh`が持ち、`start-issue.sh`の起動前チェックと同じものを使う。
#
# 下見が`unknown`（`codex sandbox`を持たない版）なら塞がない。証拠があるときだけ`false`にする。
#
# **申告しなければ画面に選択欄が出ない**（issue-deck側は`null`＝非対応として扱う）。古いpollerは
# `agent`を読まないため、配るとCodexを選んだのにClaude Codeが黙って立つ——「配ってから`failed`で
# 返る」では済まない種類の非対応なので、判定材料が無いときは選ばせない側へ倒す。
#
# 出力は1行目が`true`/`false`、2行目が`false`のときの理由（画面には出さず、journaldへ出す用）。
#
# ## 申告は`codex`という種別名入りのまま（#5728）
#
# 受け口はこの値を`DispatchHost.codexCapable`という種別名入りの列へ入れる。**列を一般化しないまま
# 申告の形だけを配列にしても、種別を足すときに列と受け口を足すことは変わらない**うえ、古い
# issue-deck・古いpollerとの互換が1つ増える。列と申告をまとめて一般化するかは#5727で決める
# （docs/multi-agent/adding-an-agent.md）。種別を足すときは、一般化していなければここへ
# 下見の関数と申告項目を足す。
# Antigravity CLIでセッションを起こせるか（#6768）。導入とログインの両方を見る。
# 対話画面の初回設定（利用規約への同意など）はここからは分からないので、済んでいなければ
# 起動後に「まだ開始していません」が出る。
gemini_capable() {
  if timeout 5 "$(agent_cli_agy_command)" login --status >/dev/null 2>&1 </dev/null; then
    printf 'true'
  else
    printf 'false'
  fi
}

codex_capable() {
  local probe codex_command
  codex_command="$(agent_cli_codex_command)"
  if ! command -v "$codex_command" >/dev/null 2>&1; then
    printf 'false\ncodexコマンドが入っていません'
    return 0
  fi

  probe="$(agent_cli_codex_sandbox_probe)"
  if [[ "$(agent_cli_codex_sandbox_probe_state "$probe")" == "broken" ]]; then
    printf 'false\nサンドボックス（%s）を組み立てられません: %s' \
      "$(agent_cli_codex_sandbox_mode)" "$(agent_cli_codex_sandbox_probe_reason "$probe")"
    return 0
  fi

  printf 'true'
}

# Codexのペアリングコードを発行できるか（#2524）。**`codex_capable`とは別に持つ。**
#
# `codex remote-control`は共有のapp-serverデーモン越しに動くもので、**公式インストーラの
# standalone installで入れたCodexでしか起動できない**（#2521）。npmで入れたCodexでも
# サブコマンド自体は存在し`--help`も通るため、そこでは判定できない
# （`managed codex path ... starts and updates app-server from that fixed path`で落ちる）。
#
# **実体のパスで見る。** standalone installはインストール先を
# `~/.codex/packages/standalone/` 配下に置き、`~/.local/bin/codex`からそこへリンクを張る。
# 判定材料としては間接的だが、**確かめるために副作用のあるコマンドを打たずに済む**
# （`start`はデーモンを起こしてしまうため、申告のたびに打つわけにいかない）。
#
# **取りこぼす側へ倒してある。** 将来インストール先が変わればfalseになるが、そのときは画面に
# ボタンが出ないだけ。逆に誤ってtrueにすると、押した人には「押しても失敗する」しか残らない。
codex_remote_control_capable() {
  agent_cli_standalone_codex_command >/dev/null 2>&1 && printf 'true' || printf 'false'
}

# チェックアウトの更新と自己再起動ができるか（#1875）。**gitリポジトリであることだけを見る。**
#
# 再起動はsystemdの`Restart=always`に任せる（自分で`systemctl restart`を打つと、結果を報告する
# 前に死ぬ）。unitの設定まで確かめないのは、確かめる手段（`systemctl show`）が使えない環境でも
# pollerは動くうえ、`Restart=always`が外れていた場合は「終了したまま上がってこない」という
# 分かりやすい壊れ方をするため。
self_update_capable() {
  if git -C "$CHECKOUT_DIR" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    printf 'true'
  else
    printf 'false'
  fi
}

# ホストごと再起動できるか（#2496）。**`sudo -n -l`の一覧から`NOPASSWD`の行だけを取り出して
# 突き合わせる**（`-l`は許可を引くだけで、対象のコマンドは実行しない）。
#
# **`sudo -n -l <コマンド>`では判定できない**（実機で確認済み）。あれは「そのコマンドが
# 許可されているか」しか見ず、`(ALL : ALL) ALL`のような**パスワードを要する許可でも成功する**。
# 実際このホストでは`sudo -n -l /usr/sbin/reboot`が0で返る一方、`sudo -n true`は
# `sudo: a password is required`で落ちる。そちらで申告すると、対応していると言いながら
# 実行時に必ず失敗する——この関数が防ごうとしているものそのものになる。
#
# **取りこぼす側へ倒してある。** `NOPASSWD: ALL`のような書き方ではコマンドの文字列が一覧に
# 現れないため`false`になるが、そのときは画面にボタンが出ないだけで害が無い（逆に
# 誤って`true`にすると、押した人には「押したのに落ちなかった」しか残らない）。
# 出力はパイプへ流すのでsudoは行を折り返さない（実機で確認済み）。
#
# **`self_update_capable`とは分けて持つ。** あちらが畳むのはこのプロセスだけで、`exec`で
# 入れ替わるため走っているセッションは残る。こちらはOSごと落ちる。加えて、更新できる
# pollerでもサブPCのsudoの許可（`/etc/sudoers.d/`。`guchi-apps/subpc`の管理下）が入っている
# とは限らない。
reboot_capable() {
  if sudo -n -l 2>/dev/null | grep -F 'NOPASSWD:' | grep -qF "$REBOOT_COMMAND"; then
    printf 'true'
  else
    printf 'false'
  fi
}

# 再起動が要るか・いつから起動しているか（#2496）。**画面へ出すためだけの申告**で、
# issue-deck側は押せるかどうかの判定に使わない（効くのはセッション本数だけ）。
#
# `/var/run/reboot-required`はaptがカーネル等の更新で置くファイル。**中身は読まない**
# （`reboot-required.pkgs`の一覧は画面で使わず、載せるほど申告の壊れ方が増える）。
collect_reboot_state() {
  local required=false required_since="" booted_at=""

  if [[ -f /var/run/reboot-required ]]; then
    required=true
    required_since="$(date -u -r /var/run/reboot-required +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || true)"
  fi

  # 起動時刻。**`uptime -s`はローカルタイムで秒までしか出さない**ため、UTCで揃う
  # epoch秒（Linuxは`/proc/stat`の`btime`、macOSは`kern.boottime`。#5529）から作る。
  # 読めなければ空のまま送る
  local btime
  btime="$(os_compat_boot_epoch || true)"
  if [[ "$btime" =~ ^[0-9]+$ ]]; then
    booted_at="$(os_compat_epoch_to_utc_iso "$btime" || true)"
  fi

  jq -n \
    --argjson required "$required" \
    --arg requiredSince "$required_since" \
    --arg bootedAt "$booted_at" \
    '{required: $required}
      + (if $requiredSince == "" then {} else {requiredSince: $requiredSince} end)
      + (if $bootedAt == "" then {} else {bootedAt: $bootedAt} end)'
}

# 確認環境（#2444）を起こせるか。**スクリプトがあることだけを見る。**
#
# どのリポジトリを起こせるかはスクリプト側が`local-repos.conf`・`local-repo-ports.conf`から
# 決めるので、ここで先読みしない（**判定を二重に持たない**）。起こせないリポジトリを指定された
# 場合はスクリプトが理由を出して落ち、それがそのままジョブの失敗理由として画面に出る。
preview_capable() {
  if [[ -f "$PREVIEW_LAUNCHER" ]]; then
    printf 'true'
  else
    printf 'false'
  fi
}

# 確認環境を起こせるリポジトリ（#2444）。**判定はスクリプト側に置く。**
#
# 申告の`repositories`（セッションを起こせるリポジトリ）とは別物で、こちらは「開発サーバーが
# あるか」まで見た部分集合。pollerの中に同じ条件を書くと、申告と実際の起動可否が必ずずれる。
# 読めなければ`null`を返し、受け口は「絞り込めない」として`repositories`をそのまま使う。
preview_repositories() {
  local out
  [[ -f "$PREVIEW_LAUNCHER" ]] || { printf 'null'; return 0; }
  if ! out="$(timeout 60 bash "$PREVIEW_LAUNCHER" --repos-json 2>/dev/null)"; then
    printf 'null'
    return 0
  fi
  if ! printf '%s' "$out" | jq -e 'type == "array"' >/dev/null 2>&1; then
    printf 'null'
    return 0
  fi
  printf '%s' "$out"
}

# いま動いている確認環境（#2444）。**`--status --json`の出力をそのまま申告に載せる。**
#
# 状態を組み立て直すとスクリプト側の判定とずれるため、pollerは運ぶだけにする（`checkout`と
# 同じ立場の「画面へ出すためだけの写し」）。読めなければ`null`を返し、受け口は
# 「申告が無い」として扱う。
preview_state() {
  local out
  [[ -f "$PREVIEW_LAUNCHER" ]] || { printf 'null'; return 0; }
  if ! out="$(timeout 20 bash "$PREVIEW_LAUNCHER" --status --json 2>/dev/null)"; then
    printf 'null'
    return 0
  fi
  if ! printf '%s' "$out" | jq -e . >/dev/null 2>&1; then
    printf 'null'
    return 0
  fi
  printf '%s' "$out"
}

# ホストのリソース使用率（#1567）。画面（実行キュー・スマホのホーム）へ出すためだけの申告で、
# **issue-deck側はこの値で何も判定しない**（起動を止めているのは DISPATCH_MAX_SESSIONS と
# 同時実行数だけ）。
#
# **取り方はops-dashboardの`scripts/host-stats/agent.sh`に合わせている。** 同じホストの同じ数字が
# 2つのアプリで食い違うと、どちらを信じてよいか分からなくなる。ホスト全体の監視（サービス・
# プロセス・温度・ネットワーク・履歴）は引き続きあちらの担当で、こちらはCPU・メモリ・SWAP・
# `/`のディスクだけ（SWAPは#1624）。
#
# **どれか1つでも取れなければ何も出力しない**（呼び出し側が`metrics`ごと落とす）。部分的に0が
# 入ると、取れなかった項目が「空いている」と読めてしまう。
collect_host_metrics() {
  local cpu_percent mem_total_mb mem_used_mb disk_total_gb disk_used_gb
  local swap_total_mb swap_used_mb

  # 取り方のOS差は scripts/lib/os-compat.sh に寄せている（#5529）。Linuxは従来どおり`/proc`、
  # macOSは`top`・`sysctl`・`vm_stat`（status-hubの`agent-macos.sh`と同じ取り方）。
  #
  # CPUは瞬間値が取れないため、約1秒あけた2回の観測の差分から出す。1巡30秒に対する1秒なので、
  # claimの開始が1秒遅れるだけ
  cpu_percent="$(os_compat_cpu_percent)" || return 1
  [[ -n "$cpu_percent" ]] || return 1

  # メモリの使用量は、Linuxは MemTotal − MemAvailable（キャッシュぶんを空きとして数える。
  # free と MemFree の差で使用量を出すと、キャッシュを使い切ったホストが常に満杯に見える）
  local mem_pair swap_pair
  mem_pair="$(os_compat_memory_mb)" || return 1
  read -r mem_total_mb mem_used_mb <<<"$mem_pair"
  [[ "$mem_total_mb" =~ ^[0-9]+$ && "$mem_used_mb" =~ ^[0-9]+$ ]] || return 1

  # SWAP（#1624）。メモリが100%に達したホストは、そこから先の余力がSWAPの増え方にしか出ない。
  # **SWAPの総量が0（SWAPを持たない・`swapoff`）でも申告を落とさない**（issue-deck側が0を
  # 「SWAPなし」として行ごと出さない）。メモリと違い、0は壊れた値ではなく正常な構成
  swap_pair="$(os_compat_swap_mb)" || return 1
  read -r swap_total_mb swap_used_mb <<<"$swap_pair"
  [[ "$swap_total_mb" =~ ^[0-9]+$ && "$swap_used_mb" =~ ^[0-9]+$ ]] || return 1

  # worktreeと開発サーバーで埋まるのは `/` なので、そこ1本だけを見る（#1223・#1525）。
  # macOSの`/`は読み取り専用のシステムボリュームで、ホームやworktreeはデータボリュームにある（#5529）
  local disk_path
  disk_path="$(os_compat_data_fs_path)"
  disk_total_gb="$(df -Pk "$disk_path" 2>/dev/null | awk 'NR == 2 { printf "%.1f", $2 / 1048576 }')" || return 1
  disk_used_gb="$(df -Pk "$disk_path" 2>/dev/null | awk 'NR == 2 { printf "%.1f", $3 / 1048576 }')" || return 1
  [[ -n "$disk_total_gb" && -n "$disk_used_gb" ]] || return 1

  jq -n \
    --argjson cpuPercent "$cpu_percent" \
    --argjson memoryUsedMb "$mem_used_mb" \
    --argjson memoryTotalMb "$mem_total_mb" \
    --argjson swapUsedMb "$swap_used_mb" \
    --argjson swapTotalMb "$swap_total_mb" \
    --argjson diskUsedGb "$disk_used_gb" \
    --argjson diskTotalGb "$disk_total_gb" \
    '{cpuPercent: $cpuPercent, memoryUsedMb: $memoryUsedMb, memoryTotalMb: $memoryTotalMb, swapUsedMb: $swapUsedMb, swapTotalMb: $swapTotalMb, diskUsedGb: $diskUsedGb, diskTotalGb: $diskTotalGb}'
}

# 動かしているチェックアウトの版（#1612）。**画面へ出すためだけの申告**で、issue-deck側は
# この値で何も判定しない。
#
# pollerが動かすのは自分と同じチェックアウト（`SCRIPT_DIR`基準）の`reap-sessions.sh`・
# `reap-dev-servers.sh`・ランチャーで、**これを自動で更新する仕組みは無い**。つまり`develop`へ
# マージしただけでは挙動が変わらないのに、変わっていないことに気付く手掛かりがどこにも無かった。
# 2026-08-15には97コミット遅れており、#1454と#1541がどちらもマージ済みなのに一度も
# 効いていなかった（worktreeで`--dry-run`すると直って見えるため、実機との差にも気付けない）。
#
# **ここでやるのは申告だけで、`git pull`はしない**（docs/multi-agent/gates.md）。レビューを
# 経ていないコードが無人で走り出す形にはせず、取り込むかどうかは人が決める。
CHECKOUT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
# fetchが固まっても1巡を止めないための上限（秒）。起動の`timeout`と同じ考え方。
CHECKOUT_FETCH_TIMEOUT_SECONDS=60

# **起動した時点でチェックアウトが指していたコミット**（#2815）。いま走っているのはこの版の
# コードで、後から`git pull`されてもプロセスの中身は入れ替わらない——bashは実行中のスクリプトの
# ファイルを開いたまま持ち、gitは新しいファイルを作ってrenameするため。sourceした
# `scripts/lib/*.sh`も同じで、読み込み済みの関数定義がそのまま残る。
#
# **`collect_checkout_state`の`commit`（毎巡取り直すHEAD）とは別物。** チェックアウトだけが
# 進んで再起動されていない間、この2つは食い違う。2026-09-02から2026-09-04のサブPCがその状態で、
# #2779の集計側の変更が一度も動かないまま「AI使用量」のフェーズ内訳が空で並んでいた。
# HEADとorigin/developしか比べていない「遅れ」の表示は、チェックアウトが追い付いた瞬間に
# 「最新」へ戻るため、この食い違いを申告しない限り画面から気付く手掛かりが無くなる。
#
# **毎巡取り直さない。** 取り直すと必ずHEADと一致し、「走っているのは古い版」という事実が消える。
# `SELF_UPDATE`は`exec`で新しいスクリプトへ入れ替わる（#1927）ので、そこを通れば取り直される。
POLLER_STARTED_COMMIT="$(git -C "$CHECKOUT_DIR" rev-parse --short HEAD 2>/dev/null || true)"
# 子プロセス（全体レビューのランナー）が「いま走っているpollerの版」をプロンプトへ渡せるように公開する（#4665）
export POLLER_STARTED_COMMIT

# 最後にoriginを見た時刻（epoch秒）。**`.git/FETCH_HEAD`のmtimeで見る。**
# gitがfetch・pullのたびに書き直すファイルなので、pollerが打ったfetchも人が手で打ったpullも
# 同じように反映される（poller専用の印を別に持つと、人がpullした直後に「古い」と出る）。
checkout_fetch_epoch() {
  local git_dir fetch_head
  git_dir="$(git -C "$CHECKOUT_DIR" rev-parse --absolute-git-dir 2>/dev/null)" || return 1
  fetch_head="$git_dir/FETCH_HEAD"
  [[ -f "$fetch_head" ]] || return 1
  date -r "$fetch_head" +%s 2>/dev/null || return 1
}

# 間隔を過ぎていればoriginを見に行く。**失敗しても何も止めない**（遅れが数えられないだけで、
# その場合は`behindCount`が空のまま申告され、画面には「遅れ不明」と出る）。
maybe_fetch_checkout() {
  ((CHECKOUT_FETCH_INTERVAL_MINUTES > 0)) || return 0
  local last now
  last="$(checkout_fetch_epoch)" || last=0
  now="$(date +%s)"
  ((now - last >= CHECKOUT_FETCH_INTERVAL_MINUTES * 60)) || return 0

  # **標準出力も捨てる。** この関数は申告のJSONを組み立てる途中で呼ばれるため、
  # gitが何か書くとJSONに混ざる。
  if ! timeout "$CHECKOUT_FETCH_TIMEOUT_SECONDS" git -C "$CHECKOUT_DIR" fetch --quiet origin >/dev/null 2>&1; then
    echo "警告: チェックアウトの遅れを数えるためのfetchに失敗しました（$CHECKOUT_DIR）。" >&2
  fi
  return 0
}

# 申告する版を組み立てる。**gitが無い・リポジトリでない・HEADが読めない場合は何も出力しない**
# （呼び出し側が`checkout`ごと落とす）。逆に、ブランチ・遅れ・fetch時刻は取れなくても
# 全体を落とさない。いちばん確実な事実（どのコミットが動いているか）まで消してしまわないため。
collect_checkout_state() {
  command -v git >/dev/null 2>&1 || return 1
  git -C "$CHECKOUT_DIR" rev-parse --is-inside-work-tree >/dev/null 2>&1 || return 1

  maybe_fetch_checkout

  local commit branch committed_at upstream behind fetched_epoch fetched_at
  commit="$(git -C "$CHECKOUT_DIR" rev-parse --short HEAD 2>/dev/null)" || return 1
  [[ -n "$commit" ]] || return 1

  # detached HEADでは空になる。**それ自体が異常な状態なので、空のまま申告して画面に出させる**
  branch="$(git -C "$CHECKOUT_DIR" symbolic-ref --quiet --short HEAD 2>/dev/null || true)"
  committed_at="$(git -C "$CHECKOUT_DIR" log -1 --format=%cI HEAD 2>/dev/null || true)"

  # 比べる先は追跡ブランチ（通常は`origin/develop`）。**`origin/develop`と決め打ちしない**のは、
  # 別のホスト・別のブランチで動かしたときに「常に大量に遅れている」と出るのを避けるため。
  # 追跡ブランチの設定が無いときだけ`origin/<ブランチ名>`へ落とす。
  upstream="$(git -C "$CHECKOUT_DIR" rev-parse --abbrev-ref --symbolic-full-name '@{upstream}' 2>/dev/null || true)"
  if [[ -z "$upstream" && -n "$branch" ]] &&
    git -C "$CHECKOUT_DIR" rev-parse --verify --quiet "refs/remotes/origin/$branch" >/dev/null 2>&1; then
    upstream="origin/$branch"
  fi
  behind=""
  if [[ -n "$upstream" ]]; then
    behind="$(git -C "$CHECKOUT_DIR" rev-list --count "HEAD..$upstream" 2>/dev/null || true)"
    [[ "$behind" =~ ^[0-9]+$ ]] || behind=""
  fi

  # 遅れの数字が「いつ時点のものか」。毎巡fetchしないため、これが無いと0の意味が定まらない
  fetched_at=""
  if fetched_epoch="$(checkout_fetch_epoch)"; then
    fetched_at="$(date -u -d "@$fetched_epoch" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || true)"
  fi

  # 自動更新が最後に失敗した理由。再試行の間隔を過ぎれば（次に試すので）出さない
  local auto_error=""
  if ((AUTO_SELF_UPDATE > 0)) && self_update_in_backoff "$AUTO_SELF_UPDATE_STATE_FILE" "$AUTO_SELF_UPDATE_RETRY_MINUTES"; then
    auto_error="$(sed -n 2p "$AUTO_SELF_UPDATE_STATE_FILE" 2>/dev/null | cut -c1-300)"
  fi

  jq -n \
    --arg commit "$commit" \
    --arg branch "$branch" \
    --arg committedAt "$committed_at" \
    --arg fetchedAt "$fetched_at" \
    --arg startedCommit "$POLLER_STARTED_COMMIT" \
    --argjson autoEnabled "$(((AUTO_SELF_UPDATE > 0)) && echo true || echo false)" \
    --arg autoError "$auto_error" \
    --argjson behindCount "${behind:-null}" \
    '{commit: $commit, behindCount: $behindCount,
        autoUpdate: ({enabled: $autoEnabled} + (if $autoError == "" then {} else {error: $autoError} end))}
      + (if $branch == "" then {} else {branch: $branch} end)
      + (if $committedAt == "" then {} else {committedAt: $committedAt} end)
      + (if $fetchedAt == "" then {} else {fetchedAt: $fetchedAt} end)
      + (if $startedCommit == "" then {} else {startedCommit: $startedCommit} end)'
}

# journaldの1行に載せる版の要約。**画面を開かなくても分かるようにする**（サブPCを直接見る
# ときは、まずここを読むため）。
#
# **起動時のコミットとHEADが食い違っていれば「再起動待ち」を添える**（#2815）。ここが
# 「最新」としか出ないと、`journalctl`を追ってもチェックアウトだけが進んだ状態を見分けられない。
# 短縮SHAの桁数は`git rev-parse --short`が状況に応じて決めるため、**片方がもう片方の前置なら
# 同じコミット**として扱う（issue-deck側の`isDispatchHostPollerRestartPending`と同じ判定）。
describe_checkout_state() {
  local checkout="$1"
  [[ -n "$checkout" ]] || return 0
  printf '%s' "$checkout" | jq -r '
    . as $c
    | ($c.startedCommit // "") as $started
    | (($started != "")
        and (($c.commit | startswith($started)) | not)
        and (($started | startswith($c.commit)) | not)) as $restart
    | (if $c.behindCount == null then "遅れ不明"
       elif $c.behindCount == 0 then (if $restart then "" else "最新" end)
       else "\($c.behindCount)コミット遅れ" end) as $behind
    | (if $restart then "再起動待ち（起動時 \($started) で動作中）" else "" end) as $restartText
    | "・スクリプト " + ($c.branch // "detached") + " " + $c.commit + "（"
    + ([$behind, $restartText] | map(select(. != "")) | join("・"))
    + "）"' 2>/dev/null || true
}

# 最後にjournaldへ出したCodexの可否（#2526）。**変わった巡だけログへ出す**ための覚え。
# 毎巡出すと30秒ごとに同じ行が積み上がり、他の報告が埋もれる。
CODEX_CAPABLE_LOGGED=""

announce() {
  local repositories payload live_sessions metrics checkout plan_review_sessions
  local codex_probe codex_flag codex_reason
  repositories="$(local_repo_list_runnable | jq -R . | jq -s .)"
  # **申告するのは1巡の入口で数えた本数**（#1394）。この後の回収（reap_sessions）で減ったぶんは
  # 次の巡の申告に乗る。画面に出すのは「最後に申告した時点」の数字で、判定そのものは
  # 引き続き claim の直前で数え直す（下の run_once）。回収を待ってから申告する形にすると、
  # 回収が長引いたぶんだけ生存報告が遅れ、応答していないホストとして扱われうる。
  live_sessions="$(count_issue_sessions)"

  # 取れなければ空にし、下で`null`として送る（#1567）。issue-deck側はそれを「申告なし」として
  # 5列をnullへ戻すため、**取れなくなった巡で古い数字が残り続けることはない**
  metrics="$(collect_host_metrics 2>/dev/null)" || metrics=""

  # 集めた使用率から「この巡は起動ジョブを見送るか」を決める（#2095）。**申告と判定を同じ
  # 場所で行う**ので、画面に出る理由と実際の動きが必ず一致する。取れなかった巡は見送らない
  resolve_launch_hold "$metrics" "$MEMORY_HOLD_PERCENT" "$SWAP_HOLD_PERCENT" "$CPU_HOLD_PERCENT"
  # ログイン切れで起動を見送っている間も理由を申告する（#6181）。メトリクスの見送りが先
  if [[ -z "$LAUNCH_HOLD_JSON" && -n "$LOGIN_EXPIRY_MESSAGE" ]]; then
    LAUNCH_HOLD_JSON="$(printf '%s\n' "${LOGIN_EXPIRED_SESSIONS[@]}" | jq -Rn -c \
      '{reason: "LOGIN", percent: 0, thresholdPercent: 0, sessions: [inputs | select(length > 0)]}' 2>/dev/null)" || LAUNCH_HOLD_JSON=""
  fi

  # 空きメモリから本数の上限を絞る（#3780）。**申告する`maxSessions`も実効上限にする**ので、
  # 絞って見送った巡は画面の既存の「上限に達している」表示で理由が出る（issue-deck側は変えない）
  resolve_session_cap "$live_sessions" "$MAX_SESSIONS" "$metrics" "$SESSION_MEMORY_MB" "$SESSION_MEMORY_RESERVE_MB"

  # 動かしているチェックアウトの版（#1612）。取れなければ空にし、下で`null`として送る
  # （issue-deck側はそれを「申告なし」として5列をnullへ戻すため、古い版が残り続けない）
  checkout="$(collect_checkout_state)" || checkout=""
  # 計画レビューのセッションは実装用の本数には含めないが、実行状況から見える必要がある。
  # 検出に失敗しても古い一覧を残さず空配列を報告する。
  plan_review_sessions="$(plan_review_sessions_json 2>/dev/null)" || plan_review_sessions='[]'

  # Codexの可否（#2526）。**理由はここで拾う。** `--argjson codex "$(codex_capable)"`のように
  # jqの引数として直に呼ぶと、`false`になった理由が`$( )`のサブシェルに閉じて外へ出せない。
  # 理由は画面へは送らず（申告の形を増やすと古いpollerとの互換を1つ増やすことになる）、
  # サブPCを直接見るときに読めるようjournaldへ出す。
  codex_probe="$(codex_capable)"
  codex_flag="${codex_probe%%$'\n'*}"
  codex_reason=""
  if [[ "$codex_probe" == *$'\n'* ]]; then
    codex_reason="${codex_probe#*$'\n'}"
  fi
  if [[ "$codex_flag" != "$CODEX_CAPABLE_LOGGED" ]]; then
    if [[ "$codex_flag" == "true" ]]; then
      echo "Codex CLIで起こせます（画面の「実装を開始」にエージェント欄が出ます）"
    else
      echo "Codex CLIでは起こせないため申告しません: $codex_reason"
    fi
    CODEX_CAPABLE_LOGGED="$codex_flag"
  fi

  # `sessionControl`は「セッションの停止・終了（#1332）を実行できる」という申告。
  # **issue-deck側はこれが真のホストにしか制御ジョブを配らない。** 古いpollerは`kind`を
  # 読まないため、受け取ると起動ジョブとして解釈してセッションを立ててしまう。
  #
  # `instruction`は「追加指示（#1012）を3段階プロトコルで送れる」という申告。**`sessionControl`とは
  # 別に持つ。** あちらが送るのは固定の`C-c`だけなのに対し、こちらは内容のある文字列を送るため、
  # 実装が入っていないpollerへ配ると（未知の種別として`failed`になり）指示が必ず失われる。
  #
  # `maxSessions`・`liveSessions`は**画面へ出すためだけの申告**（#1394）。上限に達している間は
  # 起動ジョブを取りに行かない（#1361）ため、これが無いと画面は「順番待ちのまま進まない」理由を
  # 出せず、pollerが落ちている状態と区別が付かない。**issue-deck側はこの値で割り当てを判定しない**
  # （サブPCのtmuxを見られるのはこちらだけで、向こうに判定を置くと必ずずれる）。
  #
  # `metrics`も**画面へ出すためだけの申告**（#1567）。「もう1本起こしてよいか」を判断するのに
  # ops-dashboardを開かなくて済むようにするためのもので、こちらも判定には使わない。
  # 取れなければ`null`（＝申告なし）。
  #
  # `launchHold`は**その使用率を見てpollerが決めた見送り**（#2095）。ここだけは画面へ出すための
  # 写しであると同時に、この巡の実際の動き（`maxJobs: 0`）そのもの。**判定はpoller側のまま**で、
  # issue-deckはこれを受け取って「順番待ちのまま進まない」理由を出す（#1394と同じ形）。
  # 見送っていない巡は`null`。
  #
  # `manualStep`は「手作業アシスタントからの代行実行（#1828）を実行できる」という申告。
  # **`instruction`とも別に持つ。** あちらは走っているセッションの入力欄へ1行送るだけなのに対し、
  # こちらは**シェルでコマンドを実行する**ため、届いた先で起きることの性質が違う。
  #
  # `planReview`は「計画レビュー（G1・#1855）のセッションを起こせる」という申告。
  # **この種別のジョブは人が押さなくても積まれる**（計画コメントの投稿が契機）ため、
  # 対応していないまま申告すると、計画を出すたびに失敗したジョブが画面へ並ぶ。
  #
  # `checkout`も同じく**画面へ出すためだけの申告**（#1612）。**`agentVersion`とは別物**で、
  # あちらは約束を変えたときに手で上げるプロトコル版数、こちらは実際に動いているスクリプトが
  # どのコミットのものかという事実（版数が同じまま97コミット遅れていた、が起きている）。
  # **`startedCommit`（起動時のコミット）も一緒に載せる**（#2815）。チェックアウトだけが進んで
  # 再起動されていない状態は、HEADとorigin/developの比較だけでは見えない。
  # **申告を組み立てる前に取り直す**（コマンド置換の中で呼ぶとキャッシュが効かない）
  refresh_manual_step_vps_capable
  refresh_remote_session_capable

  payload="$(jq -n \
    --arg host "$HOST_NAME" \
    --argjson repositories "$repositories" \
    --argjson contractVersion "$LOCAL_SESSION_SUPPORTED_CONTRACT_VERSION" \
    --arg agentVersion "$DISPATCH_POLLER_VERSION" \
    --argjson maxSessions "$SESSION_CAP_REPORTED" \
    --argjson liveSessions "$live_sessions" \
    --argjson manualStep "$(manual_step_capable)" \
    --argjson manualStepAbort "$(manual_step_abort_capable)" \
    --argjson manualStepValues "$(manual_step_values_capable)" \
    --argjson manualStepVps "$MANUAL_STEP_VPS_CAPABLE" \
    --argjson manualStepSession "$(manual_step_session_capable)" \
    --argjson manualStepApproval "$(manual_step_approval_capable)" \
    --argjson priority "$(host_priority_json)" \
    --argjson remoteSession "$(remote_session_capable)" \
    --argjson remoteSessions "$(remote_session_list_json)" \
    --argjson remoteSessionsIdleEnded "$(remote_session_idle_ended_json)" \
    --argjson planReview "$(plan_review_capable)" \
    --argjson planReviewAgent true \
    --argjson codeReview "$(code_review_capable)" \
    --argjson reviewFix "$(if [[ -f "$CODEX_REVIEW_FIX_LAUNCHER" ]] && [[ "$(pr_review_capable)" == true ]]; then echo true; else echo false; fi)" \
    --argjson prReview "$(pr_review_capable)" \
    --argjson claudePrReview "$(claude_pr_review_capable)" \
    --argjson releaseVerify "$(release_verify_capable)" \
    --argjson releaseReview "$(release_review_capable)" \
    --argjson releaseFix "$(release_fix_capable)" \
    --argjson chatCodex "$(chat_codex_capable)" \
    --argjson iosWidgetSnapshot "$(ios_widget_snapshot_capable)" \
    --argjson secretProvision "$(secret_provision_capable)" \
    --argjson gemini "$(gemini_capable)" \
    --argjson codex "$codex_flag" \
    --argjson codexRemoteControl "$(codex_remote_control_capable)" \
    --argjson selfUpdate "$(self_update_capable)" \
    --argjson reboot "$(reboot_capable)" \
    --argjson rebootState "$(collect_reboot_state)" \
    --argjson preview "$(preview_capable)" \
    --argjson previewState "$(preview_state)" \
    --argjson previewRepositories "$(preview_repositories)" \
    --argjson metrics "${metrics:-null}" \
    --argjson launchHold "${LAUNCH_HOLD_JSON:-null}" \
    --argjson checkout "${checkout:-null}" \
    --argjson planReviewSessions "$plan_review_sessions" \
    '{host: $host, repositories: $repositories, contractVersion: $contractVersion, agentVersion: $agentVersion, sessionControl: true, instruction: true, stashInput: true, manualStep: $manualStep, manualStepAbort: $manualStepAbort, manualStepValues: $manualStepValues, manualStepVps: $manualStepVps, manualStepSession: $manualStepSession, manualStepApproval: $manualStepApproval, priority: $priority, planReview: $planReview, planReviewAgent: $planReviewAgent, codeReview: $codeReview, prReview: $prReview, claudePrReview: $claudePrReview, releaseVerifyRedact: $releaseVerify, releaseReviewRedact: $releaseReview, releaseFix: $releaseFix, chatCodex: $chatCodex, iosWidgetSnapshot: $iosWidgetSnapshot, secretProvision: $secretProvision, reviewFix: $reviewFix, gemini: $gemini, codex: $codex, codexRemoteControl: $codexRemoteControl, selfUpdate: $selfUpdate, reboot: $reboot, rebootState: $rebootState, preview: $preview, previewState: $previewState, previewRepositories: $previewRepositories, maxSessions: $maxSessions, liveSessions: $liveSessions, metrics: $metrics, launchHold: $launchHold, checkout: $checkout, planReviewSessions: $planReviewSessions, remoteSession: $remoteSession, remoteSessions: $remoteSessions, remoteSessionsIdleEnded: $remoteSessionsIdleEnded}')"

  if ! api_call POST /api/dispatch/hosts "$payload"; then
    report_api_failure "ホストの申告に失敗しました"
    return 1
  fi
  echo "申告しました: $HOST_NAME（セッション $live_sessions/$SESSION_CAP_REPORTED$(describe_checkout_state "$checkout")） → $(printf '%s' "$repositories" | jq -r 'join(", ")')"
  return 0
}

# --- 開発サーバーの回収（#1223）-------------------------------------------------
# セッションを畳んでも残った開発サーバー（孤児）と、作業が終わってアイドルな開発サーバーを止める。
# **判断は挟まない計器**（docs/multi-agent/gates.md）で、止める条件はすべて回収スクリプト側にある。
# ここは「呼ぶ」だけを持ち、判定を2か所に分けない。
#
# アイドル判定の分数は `DEV_SERVER_IDLE_MINUTES`（dispatch.env）で変えられる。dispatch.envは
# `set -a` 付きで読んでいるため、そのまま環境変数として回収スクリプトへ届く。
reap_dev_servers() {
  if [[ ! -f "$REAPER" ]]; then
    return 0
  fi
  # **回収の失敗でポーリングを止めない。** 次の巡で拾い直せるうえ、ここで止めるとジョブの
  # 取得そのものが行われなくなる（申告・報告と同じ扱い）。
  bash "$REAPER" || echo "Error: 開発サーバーの回収に失敗しました。" >&2
  return 0
}

# --- セッションの回収（#1256）---------------------------------------------------
# 作業が終わった実装セッション（tmuxセッションと`claude`プロセス）そのものを畳む。
# 開発サーバーの回収と同じく、**判断は挟まない計器**（docs/multi-agent/gates.md）で、畳む条件は
# すべて回収スクリプト側にある。ここは「呼ぶ」だけを持つ。
#
# 猶予の分数は `SESSION_IDLE_MINUTES`（dispatch.env）で変えられる。dispatch.envは `set -a` 付きで
# 読んでいるため、そのまま環境変数として回収スクリプトへ届く。
reap_sessions() {
  if [[ ! -f "$SESSION_REAPER" ]]; then
    return 0
  fi
  # **回収の失敗でポーリングを止めない**（開発サーバーの回収・申告・報告と同じ扱い）。
  bash "$SESSION_REAPER" || echo "Error: セッションの回収に失敗しました。" >&2
  return 0
}

# --- worktreeの掃除（#1716）------------------------------------------------------
# マージ済み・作業実績の無いworktreeとローカルブランチを消す。開発サーバー・セッションの回収と
# 同じく**判断は挟まない計器**（docs/multi-agent/gates.md）で、消してよいかの判定はすべて
# `cleanup-worktrees.sh` 側にある。ここは「一定間隔で呼ぶ」だけを持つ。
#
# **これまで実行の起点がどこにも無かった**（#1716）。スクリプトは#1100からあったのに、
# ユーザーcrontabもsystemd timerも無く、`start-issue.sh`は案内を出すだけだったため、サブPCの
# 稼働開始（2026-08-13）から3日で181本・38GBまで溜まり、ルートFSが77%に達した。
# 掃除さえ回れば181本中177本が削除対象になりうる状態だったので、足りなかったのは判定ではなく起点。
#
# **`--all-repos`で全リポジトリを回す**（#2123）。issue-deckだけを掃除していた頃は、汎用
# ランチャーで起こした他リポジトリのworktreeに起点が無く、166本中153本が他リポジトリのまま
# 溜まってルートFSが91%に達した。#1716で足りなかったのが起点なら、ここで足りなかったのは範囲。
#
# **非対話では`--yes`が必須**（付けないと表示だけで終わる）。
WORKTREE_CLEANUP_STAMP="${XDG_STATE_HOME:-$HOME/.local/state}/issue-deck/worktree-cleanup.stamp"
# 掃除が固まっても1巡を止めないための上限（秒）。**この間ポーリングは止まる**（ジョブの取得が
# その分だけ遅れる）が、別プロセスへ逃がすと失敗がjournaldに出ないままになるため、上限付きの
# 同期実行にしている。
#
# 全リポジトリ（19リポジトリ・166本）の`--dry-run`が実測42秒なので、削除を含めても5分あれば
# 足りる。**リポジトリを増やしたらここを見直す**（#2123。1リポジトリあたりfetch1回とgh1回が
# 増える）。
WORKTREE_CLEANUP_TIMEOUT_SECONDS=300

reap_worktrees() {
  ((WORKTREE_CLEANUP_INTERVAL_MINUTES > 0)) || return 0
  [[ -f "$WORKTREE_CLEANER" ]] || return 0

  local last now
  last=0
  if [[ -f "$WORKTREE_CLEANUP_STAMP" ]]; then
    last="$(date -r "$WORKTREE_CLEANUP_STAMP" +%s 2>/dev/null || echo 0)"
  fi
  now="$(date +%s)"
  ((now - last >= WORKTREE_CLEANUP_INTERVAL_MINUTES * 60)) || return 0

  # **走らせる前に印を置く。** 掃除が落ちても次の巡で即座に走り直さないようにする
  # （`gh`の未認証のように毎回失敗する理由だと、30秒ごとに数十秒の走査を繰り返すことになる）。
  mkdir -p "$(dirname "$WORKTREE_CLEANUP_STAMP")" 2>/dev/null || true
  touch "$WORKTREE_CLEANUP_STAMP" 2>/dev/null || true

  echo "worktreeを掃除します（全リポジトリ・間隔 ${WORKTREE_CLEANUP_INTERVAL_MINUTES}分）..."
  # **回収の失敗でポーリングを止めない**（開発サーバー・セッションの回収と同じ扱い）。
  timeout "$WORKTREE_CLEANUP_TIMEOUT_SECONDS" bash "$WORKTREE_CLEANER" --all-repos --yes ||
    echo "Error: worktreeの掃除に失敗しました。" >&2
  return 0
}

# --- node_modules の重複回収（#2124）----------------------------------------------
# npm・yarnのリポジトリはworktreeごとに`node_modules`の実体をコピーするため、worktree1本あたり
# 数百MB〜1GBがそのまま増える（pnpmは自前のストアから張るので増えない）。`generic-start-issue.sh`は
# **これから作る**worktreeを本体からハードリンクで敷くようになったが、既にあるコピーは減らない。
# 実測でサブPCの`~/apps`配下は`node_modules`だけで51.3GB、回収見込みは24.8GiBだった。
#
# 掃除（`reap_worktrees`）と同じく**判断は挟まない計器**で、何をまとめてよいかは
# `hardlink`(util-linux) と `scripts/lib/node-modules-share.sh` が決める。
#
# **掃除と違い同期実行にしない。** 走査は全リポジトリで15分前後かかり、同期で回すとその間
# ジョブの取得が止まる（掃除の上限は5分で、そこに収まらない）。子プロセスの標準出力・標準エラーは
# 引き継ぐので、失敗はこれまでどおりjournaldに残る。多重起動は`dedupe-node-modules.sh`側の
# flockが防ぐ。
NODE_MODULES_DEDUPE_STAMP="${XDG_STATE_HOME:-$HOME/.local/state}/issue-deck/node-modules-dedupe.stamp"

reap_node_modules_duplicates() {
  ((NODE_MODULES_DEDUPE_INTERVAL_MINUTES > 0)) || return 0
  [[ -f "$NODE_MODULES_DEDUPER" ]] || return 0

  local last now
  last=0
  if [[ -f "$NODE_MODULES_DEDUPE_STAMP" ]]; then
    last="$(date -r "$NODE_MODULES_DEDUPE_STAMP" +%s 2>/dev/null || echo 0)"
  fi
  now="$(date +%s)"
  ((now - last >= NODE_MODULES_DEDUPE_INTERVAL_MINUTES * 60)) || return 0

  # **起動する前に印を置く**（掃除と同じ理由）。失敗し続ける状態で30秒ごとに走査を
  # 蒸し返さないようにする。
  mkdir -p "$(dirname "$NODE_MODULES_DEDUPE_STAMP")" 2>/dev/null || true
  touch "$NODE_MODULES_DEDUPE_STAMP" 2>/dev/null || true

  echo "node_modules の重複を回収します（間隔 ${NODE_MODULES_DEDUPE_INTERVAL_MINUTES}分・別プロセス）..."
  setsid bash "$NODE_MODULES_DEDUPER" --yes --quiet &
  return 0
}

# --- コンフリクトの巡回検知 -----------------------------------------------------
# developとコンフリクトしたPRを、issue-deckに巡回して見つけさせる（#2116）。
#
# **GitHub Actions側の自動検知だけでは取りこぼす。** `pull_request(opened)`のイベントが
# 配送されないことがあり（guchi-apps/myroom#191）、安全網の`schedule`も15分間隔の指定に
# 対して実測24〜36分でしか走らない。「作った時点で既にコンフリクトしているPR」がそこへ
# 落ちると、人が画面のボタンを押すまで誰も直しにいかない。
#
# **pollerがやるのは「呼ぶ」ことだけ。** 実際に巡回するかどうかも、どのPRへ何を起動するかも
# issue-deck側が決める（`POST /api/pull-requests/conflict-sweep`）。間隔に達していなければ
# `swept: false`が返って終わる。ここに間隔を持たせないのは、呼ぶ側が増えたときに
# GitHub APIの消費が二重になるのを避けるため。
#
# **失敗しても1巡を止めない**（開発サーバー・セッションの回収と同じ扱い）。
sweep_pull_request_conflicts() {
  if ! api_call POST /api/pull-requests/conflict-sweep '{}'; then
    case "$API_RESPONSE_STATUS" in
      # **404と接続不可は黙って見送る。** 404はサブPCのチェックアウトだけ先に更新されて
      # 本番のissue-deckがまだこの受け口を持っていない期間（更新の順序は運用で決まらない）、
      # 接続不可は直後のジョブ取得が同じ理由で必ず報告する。どちらも30秒ごとに同じ行が
      # 積まれるだけで、新しく分かることが無い。
      404|000) return 0 ;;
      *) report_api_failure "コンフリクトの巡回検知に失敗しました" ;;
    esac
    return 0
  fi

  local swept dispatched
  swept="$(printf '%s' "$API_RESPONSE_BODY" | jq -r '.swept // false' 2>/dev/null || echo false)"
  [[ "$swept" == "true" ]] || return 0

  dispatched="$(printf '%s' "$API_RESPONSE_BODY" | jq -r '.dispatched | length' 2>/dev/null || echo 0)"
  [[ "${dispatched:-0}" -gt 0 ]] || return 0

  # 起動したときだけ出す。**毎巡ログを出さない**（30秒ごとに「異常なし」が積まれると、
  # journalctlで本当に見たい失敗が埋もれる）。
  printf '%s' "$API_RESPONSE_BODY" |
    jq -r '.dispatched[] | "コンフリクト解消を起動しました: \(.repositoryFullName)#\(.pullRequestNumber)\(if .issueNumber then "（Issue #" + .issueNumber + "）" else "（リリースバンプ）" end)"' 2>/dev/null ||
    true
  return 0
}

# 画面から開始したPR自動修復系列を進める。修復workflowがpushした新HEADのCI・再レビューを
# issue-deck側で判定するため、ここでは一定間隔を持たず毎巡呼ぶだけにする。
sweep_pull_request_auto_repairs() {
  if ! api_call POST /api/pull-requests/auto-repair-sweep '{}'; then
    case "$API_RESPONSE_STATUS" in
      # デプロイ順のずれによる404と接続不可は、既存のconflict巡回と同じく黙って見送る。
      404|000) return 0 ;;
      *) report_api_failure "PR自動修復系列の巡回に失敗しました" ;;
    esac
    return 0
  fi
}

# 公開フロー（#5713）の前進・条件付きの自動公開・公開後の対応の起動を進める。判定はissue-deck側が持ち、
# ここは呼ぶだけにする（入口の名前は本番復旧系列〈#3998・#6536で削除〉の名残）。
# 公開後の対応はこのホストで起動するため、ホスト名を渡す。
sweep_publications() {
  local payload
  payload="$(jq -n --arg host "$HOST_NAME" '{host: $host}')"
  if ! api_call POST /api/repositories/deploy-recovery-series/sweep "$payload"; then
    case "$API_RESPONSE_STATUS" in
      # デプロイ順のずれによる404と接続不可は、他の巡回と同じく黙って見送る。
      404|000) return 0 ;;
      *) report_api_failure "公開フローの巡回に失敗しました" ;;
    esac
  fi
  return 0
}

# 実装セッションの依存待ち（#4321）を定期照合する。依存先の条件成立の判断・再開の指示・
# 「送信しただけで実行中にしない」確認はissue-deck側が持ち、ここは呼ぶだけにする。
# イベントの欠落・サービス再起動で取りこぼした成立を回収する役目を兼ねる。
sweep_dependency_waits() {
  if ! api_call POST /api/dispatch/dependency-wait/sweep "$(jq -nc --arg host "$HOST_NAME" '{host: $host}')"; then
    case "$API_RESPONSE_STATUS" in
      404|000) return 0 ;;
      *) report_api_failure "依存待ちの巡回に失敗しました" ;;
    esac
    return 0
  fi
  local body="$API_RESPONSE_BODY" id repo_full issue session
  printf '%s' "$body" |
    jq -r '.actions[]? | "依存待ちを進めました: \(.id) \(.status)"' 2>/dev/null ||
    true
  # 閉じたままのセッションの一覧は、issue-deckが正（#6690）。返ってきたときだけ置き換える
  if printf '%s' "$body" | jq -e '.keep | type == "array"' >/dev/null 2>&1; then
    printf '%s' "$body" | jq -r '.keep[]' | worktree_suspended_write
  fi
  while IFS=$'\t' read -r id repo_full issue session; do
    [[ -n "$id" ]] || continue
    suspend_dependency_session "$id" "$repo_full" "$issue" "$session"
  done < <(printf '%s' "$body" |
    jq -r '.suspend[]? | [.id, .repository, (.issue | tostring), .session] | @tsv' 2>/dev/null || true)
  return 0
}

report_dependency_wait_suspend() {
  local id="$1" session="$2" phase="$3"
  api_call POST /api/dispatch/dependency-wait/suspend \
    "$(jq -nc --arg id "$id" --arg host "$HOST_NAME" --arg session "$session" --arg phase "$phase" \
      '{id: $id, host: $host, session: $session, phase: $phase}')"
}

# 依存待ちのセッションを閉じて枠とメモリを空ける（#6690）。worktreeと会話の履歴は残り、条件が
# 成立したらissue-deckが起動ジョブで起こし直す。
#
# **入力欄に未送信の文字が無いと確かめられたときだけ閉じる**（`instruction_ready`。作業中・承認
# プロンプト・状態不明も閉じない）。確かめ方がClaude Codeの画面前提なので、Codexは閉じない。
# 端末で開いている（attach中の）セッションも閉じない。
suspend_dependency_session() {
  local id="$1" repo_full="$2" issue="$3" session="$4" reason attached

  [[ "$session" == "$(expected_session_name "${repo_full#*/}" "$issue")" ]] || return 0
  tmux has-session -t "=$session" 2>/dev/null || return 0
  [[ "$(session_state_agent_kind "$session")" == "claude" ]] || return 0
  attached="$(tmux display-message -p -t "=$session:" '#{session_attached}' 2>/dev/null || true)"
  [[ "$attached" == "0" ]] || return 0
  if ! reason="$(instruction_ready "$session")"; then
    return 0
  fi

  report_dependency_wait_suspend "$id" "$session" claim || return 0
  printf '%s' "$API_RESPONSE_BODY" | jq -e '.ok == true' >/dev/null 2>&1 || return 0
  worktree_suspended_add "$session"

  # 席取りの通信中に状況が変わることがあるので、閉じる直前にもう一度確かめる
  if ! reason="$(instruction_ready "$session")" || ! tmux kill-session -t "=$session" 2>/dev/null; then
    worktree_suspended_remove "$session"
    report_dependency_wait_suspend "$id" "$session" release || report_api_failure "依存待ちの後始末に失敗しました"
    return 0
  fi
  session_state_remove "$session"
  request_ios_precheck_resweep
  report_dependency_wait_suspend "$id" "$session" done || true
  echo "依存待ちのためセッションを閉じました: $session"
  return 0
}

# 親Issueの自動実行（#4536）を定期評価する。着手条件の再評価・次の子の起動・取りこぼしの回収は
# issue-deck側が持ち、ここは呼ぶだけにする。
sweep_parent_runs() {
  if ! api_call POST /api/dispatch/parent-run/sweep '{}'; then
    case "$API_RESPONSE_STATUS" in
      404|000) return 0 ;;
      *) report_api_failure "親Issueの自動実行の巡回に失敗しました" ;;
    esac
    return 0
  fi
  printf '%s' "$API_RESPONSE_BODY" |
    jq -r '.actions[]? | "親Issueの子を起動しました: \(.launched | join(", "))"' 2>/dev/null ||
    true
  return 0
}

# --- Codexによるdevelop向けPRレビュー ------------------------------------------------
#
# レビューそのものは`PR_REVIEW`ジョブとして届く（`run_pr_review_job`。#3990）。ここに残るのは、
# ジョブの外側で要る2つの巡回だけ。**GitHubを走査してレビューを拾う処理は廃止した**
# （PRコメントの要求印をジョブキューにせず、状態の正本をDispatchJobへ移した）。
#
# 1. 使用量の補完と送り直し（#3995）。GitHubには触れず、手元のログと送信待ちの置き場だけを見る
# 2. 確定したレビューの最終マージ判定の再開。完了の報告でも再開を試みるが、Actionsのrunが実行中だと
#    再実行できないため、その取りこぼしと、サブPC停止で`TIMEOUT`になったものをここで拾う。
#    **判断はissue-deck側**で、ここは呼ぶだけ
sweep_codex_pull_request_reviews() {
  if [[ -f "$CODEX_PR_REVIEW_LAUNCHER" ]]; then
    local full_name owner repo
    while IFS= read -r full_name; do
      [[ -n "$full_name" && "$full_name" == */* ]] || continue
      owner="${full_name%%/*}"
      repo="${full_name#*/}"
      setsid bash "$CODEX_PR_REVIEW_LAUNCHER" --usage-flush "$owner" "$repo" >/dev/null 2>&1 &
    done < <(local_repo_list_runnable)
  fi

  if ! api_call POST /api/dispatch/pr-review/resume-sweep '{}'; then
    case "$API_RESPONSE_STATUS" in
      # デプロイ順のずれによる404と接続不可は、他の巡回と同じく黙って見送る
      404|000) return 0 ;;
      *) report_api_failure "PRレビュー後の最終マージ判定の再開に失敗しました" ;;
    esac
    return 0
  fi
  local resumed
  resumed="$(printf '%s' "$API_RESPONSE_BODY" | jq -r '.resumed // 0' 2>/dev/null || echo 0)"
  [[ "${resumed:-0}" -gt 0 ]] && echo "PRレビューの完了を受けて、最終マージ判定を${resumed}件再開しました。"
  return 0
}

# --- iOS配布失敗の巡回検知 ---------------------------------------------------------
# iOS配布（`ios-testflight.yml`）が失敗したまま止まっているリポジトリを、issue-deckに巡回して
# 見つけさせ、追跡用のIssueを起票させる（#3745）。上のデプロイ失敗の巡回検知と同じ形で、
# **pollerがやるのは「呼ぶ」ことだけ**。巡回間隔・起票の判断はissue-deck側が持つ。
sweep_ios_distribution_failures() {
  if ! api_call POST /api/repositories/ios-distribution-failure-sweep '{}'; then
    case "$API_RESPONSE_STATUS" in
      404|000) return 0 ;;
      *) report_api_failure "iOS配布失敗の巡回検知に失敗しました" ;;
    esac
    return 0
  fi

  local swept actions
  swept="$(printf '%s' "$API_RESPONSE_BODY" | jq -r '.swept // false' 2>/dev/null || echo false)"
  [[ "$swept" == "true" ]] || return 0

  actions="$(printf '%s' "$API_RESPONSE_BODY" | jq -r '.actions | length' 2>/dev/null || echo 0)"
  [[ "${actions:-0}" -gt 0 ]] || return 0

  printf '%s' "$API_RESPONSE_BODY" |
    jq -r '.actions[] | "iOS配布失敗Issueを\(if .kind == "created" then "起票" elif .kind == "updated" then "更新" else "クローズ" end)しました: \(.repositoryFullName)#\(.issueNumber)"' 2>/dev/null ||
    true
  return 0
}

# --- 必須チェックのずれの巡回検知 ------------------------------------------------
# ルールセットとclassic保護の必須チェックのずれ・発行元のない項目を、issue-deckに巡回して
# 見つけさせ、Issueで通知させる（#5313）。**pollerがやるのは「呼ぶ」ことだけ**。間隔・判断はサーバー側。
sweep_required_checks_drift() {
  if ! api_call POST /api/repositories/required-checks-drift-sweep '{}'; then
    case "$API_RESPONSE_STATUS" in
      404|000) return 0 ;;
      *) report_api_failure "必須チェックのずれの巡回検知に失敗しました" ;;
    esac
    return 0
  fi
  local action issue
  action="$(printf '%s' "$API_RESPONSE_BODY" | jq -r '.action // "none"' 2>/dev/null || echo none)"
  [[ "$action" == "none" ]] && return 0
  issue="$(printf '%s' "$API_RESPONSE_BODY" | jq -r '.issueNumber // ""' 2>/dev/null || true)"
  echo "必須チェックのずれのIssueを${action}しました: #${issue}"
  return 0
}

# --- デプロイ起動漏れの巡回検知と起動し直し ------------------------------------
# mainへマージしたのに本番デプロイ（`deploy.yml`）が起動していないものをissue-deckに巡回して
# 見つけさせ、`main`から起動し直させる（#2703）。
#
# **GitHubはマージのイベントを配送し損ねることがある。** `guchi-apps/myroom`のv4.8.0では
# マージコミットのcheck-suiteが0件のまま`deploy.yml`が1件も起動せず、本番が20分間古い版の
# ままだった（実測でmainへのマージ55件中1件）。ワークフローの`on:`では直せない——設定
# できるのは「届いたイベントにどう反応するか」だけで、今回はイベント自体が届いていない。
#
# **上の巡回と違って間隔で間引かれない。** 遅れがそのまま本番が古いままの時間になるため、
# issue-deck側も毎回そのまま走らせる（見張っているマージが無ければGitHubを1回も叩かない）。
# ここでも**pollerがやるのは「呼ぶ」ことだけ**で、起動し直すかどうかはissue-deck側が決める。
sweep_deploy_launches() {
  if ! api_call POST /api/repositories/deploy-launch-sweep '{}'; then
    case "$API_RESPONSE_STATUS" in
      # 404と接続不可を黙って見送る理由はコンフリクトの巡回検知と同じ。
      404|000) return 0 ;;
      *) report_api_failure "デプロイ起動漏れの巡回検知に失敗しました" ;;
    esac
    return 0
  fi

  local swept actions
  swept="$(printf '%s' "$API_RESPONSE_BODY" | jq -r '.swept // false' 2>/dev/null || echo false)"
  [[ "$swept" == "true" ]] || return 0

  actions="$(printf '%s' "$API_RESPONSE_BODY" | jq -r '.actions | length' 2>/dev/null || echo 0)"
  [[ "${actions:-0}" -gt 0 ]] || return 0

  # 起動し直した・諦めたときだけ出す（毎巡「異常なし」を積まない）。**正常に起動していた
  # ことを確認して畳んだ（covered）ぶんも出さない**——それが平常時だから。
  printf '%s' "$API_RESPONSE_BODY" |
    jq -r '.actions[] | select(.kind != "covered") | "本番デプロイを\(if .kind == "dispatched" then "起動し直しました" elif .kind == "unsupported" then "起動できません（手動起動に未対応）" else "起動できませんでした" end): \(.repositoryFullName)#\(.pullRequestNumber)"' 2>/dev/null ||
    true
  return 0
}

# --- 共通知識の反映PRの自動マージ（#3645）--------------------------------------
# 格上げ判定（`guchi-apps/docs`）が作る反映PRを、マージ可能と確かめられたものだけ自動でマージ
# する。以前は画面のボタンで人がマージしていた。**pollerがやるのは「呼ぶ」ことだけ**で、
# 間隔の判定もマージ可否の判断もissue-deck側が持つ。失敗しても1巡を止めない。
sweep_knowledge_promotions() {
  if ! api_call POST /api/knowledge/promotion-merge-sweep '{}'; then
    case "$API_RESPONSE_STATUS" in
      404|000) return 0 ;;
      *) report_api_failure "共通知識の反映PRの自動マージに失敗しました" ;;
    esac
    return 0
  fi

  # マージしたときだけ出す（毎巡「異常なし」を積まない）
  printf '%s' "$API_RESPONSE_BODY" |
    jq -r '.merged // [] | .[] | "共通知識の反映PRを自動マージしました: guchi-apps/docs#\(.)"' 2>/dev/null ||
    true
  return 0
}

# --- トークン使用量の報告（#2504）-----------------------------------------------
# サブPCのローカルセッションが使ったトークンを集計し、issue-deckへ送る。
#
# **本番のissue-deck（VPS）は転記を読めない。** 転記（`~/.claude/projects`）はセッションが
# 走るこのホストにしか無く、集計する`lib/session-usage.sh`もここにしか置けない。#2350で
# 端末から見られるようにはなったが、Tailscale SSHで入って叩かないと見られなかった。
#
# **送るのは数値と分類だけ**（応答数・トークン・API換算・種別・リポジトリ・Issue番号）。
# やり取りの本文は集計の時点で読んでいない（`lib/session-usage.sh`冒頭の「作法」）。
#
# **転記単位の集計は期間で切らない。** ここで絞るのは「どの転記を開くか」（最終更新）だけで、
# 開いた転記は常に全期間ぶんを数える。期間で切ると、走っている最中のセッションを上書きした
# 時点でそれ以前の消費が消える（issue-deck側は`endedAt`で期間を切り出す）。
#
# 失敗しても1巡を止めない（他の巡回と同じ扱い）。
SESSION_USAGE_STAMP="${XDG_STATE_HOME:-$HOME/.local/state}/issue-deck/session-usage.stamp"
# **埋め戻しが済んだ印は、成功したときだけ置く。** 上の`SESSION_USAGE_STAMP`は間隔を測る
# ためのもので走らせる前に置くため、それだけを見ると初回が1度失敗しただけで過去ぶんが
# 永久に埋まらなくなる。
SESSION_USAGE_BACKFILL_STAMP="${XDG_STATE_HOME:-$HOME/.local/state}/issue-deck/session-usage-backfill.stamp"
# Codex収集を追加する前からClaude側の印は存在するため、Codexの過去ぶんは別の印で一度だけ埋める。
SESSION_USAGE_CODEX_BACKFILL_STAMP="${XDG_STATE_HOME:-$HOME/.local/state}/issue-deck/session-usage-codex-backfill.stamp"
# **集計に項目が増えたときも、過去ぶんを一度だけ埋め直す**（#2779でフェーズ別の内訳を足した）。
# 平常時に開くのは最終更新が2日以内の転記だけなので、印を足さないと**入れ替えた時点で
# 3日以上前に終わったセッションには二度と内訳が入らない**（画面は最大30日を出すため、
# ひと月ぶんが「フェーズ未集計」のまま残る）。項目を増やすたびにこの名前を変える。
SESSION_USAGE_PHASE_BACKFILL_STAMP="${XDG_STATE_HOME:-$HOME/.local/state}/issue-deck/session-usage-phase-backfill.stamp"
# **分類の直しも同じ扱い**（#2832でコードレビューの作業場を`classify()`へ足した）。既に
# 報告済みの行は`guchi-apps-<repo>`という別リポジトリとして残っているため、印を足して
# 30日ぶんを一度だけ開き直し、正しいリポジトリ名・種別で上書きする。
SESSION_USAGE_CODE_REVIEW_BACKFILL_STAMP="${XDG_STATE_HOME:-$HOME/.local/state}/issue-deck/session-usage-code-review-backfill.stamp"
# **#3064で実装・仕上げから「検証」（`verifyCostUsd`）を切り出した。** 上と同じ理由で、
# 30日ぶんを一度だけ開き直して過去の行にも検証の内訳を入れる。
SESSION_USAGE_VERIFY_BACKFILL_STAMP="${XDG_STATE_HOME:-$HOME/.local/state}/issue-deck/session-usage-verify-backfill.stamp"
# **#3169でCodexの行にもフェーズの内訳が入るようになった。** Claude側の印はどれも既に
# 置かれているため、Codexの過去ぶんを埋め直すには別の印が要る（置かないと、入れ替えた時点で
# 3日以上前に終わったCodexのセッションは30日ぶん「実装（フェーズ未集計）」のまま残る）。
SESSION_USAGE_CODEX_PHASE_BACKFILL_STAMP="${XDG_STATE_HOME:-$HOME/.local/state}/issue-deck/session-usage-codex-phase-backfill.stamp"
# **#5941で「その他」からリモートセッション・リリース全体レビュー・リリース修正・手作業セッションを
# 切り出した。** #2832と同じく、報告済みの行は「その他」と別名のリポジトリ（`remote-<8文字>`など）の
# まま残るため、30日ぶんを一度だけ開き直して種別・リポジトリ・番号を上書きする。Claude・Codexの
# 両方の分類を直したので、Codexの集計が落ちた巡では置かない。
SESSION_USAGE_OTHER_SPLIT_BACKFILL_STAMP="${XDG_STATE_HOME:-$HOME/.local/state}/issue-deck/session-usage-other-split-backfill.stamp"

report_session_usage() {
  ((SESSION_USAGE_INTERVAL_MINUTES > 0)) || return 0
  command -v python3 >/dev/null 2>&1 || return 0

  local projects_dir="${CLAUDE_PROJECTS_DIR:-$HOME/.claude/projects}"
  local codex_sessions_dir="${CODEX_SESSIONS_DIR:-$HOME/.codex/sessions}"
  [[ -d "$projects_dir" || -d "$codex_sessions_dir" ]] || return 0

  local last now
  last=0
  if [[ -f "$SESSION_USAGE_STAMP" ]]; then
    last="$(date -r "$SESSION_USAGE_STAMP" +%s 2>/dev/null || echo 0)"
  fi
  now="$(date +%s)"
  ((now - last >= SESSION_USAGE_INTERVAL_MINUTES * 60)) || return 0

  # **走らせる前に印を置く**（worktreeの掃除と同じ理由）。毎回失敗する状況で、5分ごとの
  # 集計そのものを繰り返さないようにする。
  mkdir -p "$(dirname "$SESSION_USAGE_STAMP")" 2>/dev/null || true
  touch "$SESSION_USAGE_STAMP" 2>/dev/null || true

  local days backfill=0
  if [[ -f "$SESSION_USAGE_BACKFILL_STAMP" && -f "$SESSION_USAGE_CODEX_BACKFILL_STAMP" &&
    -f "$SESSION_USAGE_PHASE_BACKFILL_STAMP" && -f "$SESSION_USAGE_CODE_REVIEW_BACKFILL_STAMP" &&
    -f "$SESSION_USAGE_VERIFY_BACKFILL_STAMP" && -f "$SESSION_USAGE_CODEX_PHASE_BACKFILL_STAMP" &&
    -f "$SESSION_USAGE_OTHER_SPLIT_BACKFILL_STAMP" ]]; then
    days="$SESSION_USAGE_WINDOW_DAYS"
  else
    days="$SESSION_USAGE_BACKFILL_DAYS"
    backfill=1
  fi

  local cutoff
  cutoff="$(os_compat_days_ago_midnight "$((days > 0 ? days - 1 : 0))" || echo 0)"

  local payload claude_payload codex_payload codex_backfill_ok=1
  # **集計の失敗で1巡を止めない。** 転記の形はClaude Codeの内部仕様で、読めない日が
  # 来ても画面が1つ古くなるだけで済ませる。
  if ! claude_payload="$(session_usage_transcripts "$projects_dir" "$cutoff" |
    session_usage_aggregate 0 |
    session_usage_report_payload "$HOST_NAME" 200 claude 2>/dev/null)"; then
    echo "Error: トークン使用量の集計に失敗しました。" >&2
    return 0
  fi
  if ! codex_payload="$(codex_session_usage_transcripts "$codex_sessions_dir" "$cutoff" |
    codex_session_usage_aggregate |
    session_usage_report_payload "$HOST_NAME" 200 codex 2>/dev/null)"; then
    echo "Error: Codexトークン使用量の集計に失敗しました。" >&2
    codex_payload=""
    codex_backfill_ok=0
  fi
  payload="${claude_payload}${claude_payload:+$'\n'}${codex_payload}"
  [[ -n "$payload" ]] || return 0

  local line stored=0 sent=0
  while IFS= read -r line; do
    [[ -n "$line" ]] || continue
    if ! api_call POST /api/dispatch/session-usage "$line"; then
      case "$API_RESPONSE_STATUS" in
        # 404を黙って見送る理由はコンフリクトの巡回検知と同じ（本番がまだこの受け口を
        # 持たない旧デプロイへの後方互換）。
        404) ;;
        # **000（接続不可・送信不可）だけは黙らない**（#2870）。以前はここも404と一緒に
        # 黙って見送っていたが、埋め戻し（直近30日ぶん・チャンクあたり200件）の本文は
        # `api_call`が`curl`へ渡す1コマンドライン引数としては長すぎ、`execve`が
        # `E2BIG`で落ちて`curl`自体が起動できていなかった（`api_call`側は
        # `--data-binary @file`へ直したので今後は起きない想定だが、他の原因で000に
        # なる可能性は残るため、ログにだけは残す）。
        *) report_api_failure "トークン使用量の報告に失敗しました" ;;
      esac
      return 0
    fi
    sent=$((sent + 1))
    stored=$((stored + $(printf '%s' "$API_RESPONSE_BODY" | jq -r '.stored // 0' 2>/dev/null || echo 0)))
  done <<<"$payload"

  ((sent > 0)) || return 0
  # 埋め戻しは全て送り切ってから印を置く（途中で落ちたら次の巡でもう一度やり直す）。
  if ((backfill)); then
    touch "$SESSION_USAGE_BACKFILL_STAMP" 2>/dev/null || true
    ((codex_backfill_ok)) && touch "$SESSION_USAGE_CODEX_BACKFILL_STAMP" 2>/dev/null || true
    touch "$SESSION_USAGE_PHASE_BACKFILL_STAMP" 2>/dev/null || true
    touch "$SESSION_USAGE_CODE_REVIEW_BACKFILL_STAMP" 2>/dev/null || true
    touch "$SESSION_USAGE_VERIFY_BACKFILL_STAMP" 2>/dev/null || true
    # Codexの集計が落ちた巡では置かない（Claudeの印と違い、埋め直す相手がCodexの行だけのため）。
    ((codex_backfill_ok)) && touch "$SESSION_USAGE_CODEX_PHASE_BACKFILL_STAMP" 2>/dev/null || true
    ((codex_backfill_ok)) && touch "$SESSION_USAGE_OTHER_SPLIT_BACKFILL_STAMP" 2>/dev/null || true
    echo "トークン使用量の過去ぶん（直近${days}日・${stored}セッション）を報告しました。"
  fi
  return 0
}

# 動いているセッションの使用量だけを報告する（#3135）。
#
# 通常の報告（`report_session_usage`）と同じ受け口へ、**最終更新が直近の転記だけ**を集計して
# 送る。受け口は`(host, agent, sessionId)`で上書きするので、5分おきの報告と重なっても
# 二重には積まれない。「直近」は前回この報告を試みた時刻（初回は間隔の3倍前）で、報告が
# 失敗し続けた間に動いた転記も、次に成功したときにまとめて拾える（落としても5分おきの報告が埋める）。
#
# **間隔は印のファイルではなく変数で測る**（再起動をまたいで持ち越す必要が無い）。
# 失敗しても1巡を止めない。**埋め戻しが済むまでは走らせない**（埋め戻しは通常の報告の仕事）。
SESSION_USAGE_LIVE_LAST=0
report_live_session_usage() {
  ((SESSION_USAGE_LIVE_INTERVAL_SECONDS > 0 && SESSION_USAGE_INTERVAL_MINUTES > 0)) || return 0
  [[ -f "$SESSION_USAGE_BACKFILL_STAMP" ]] || return 0
  command -v python3 >/dev/null 2>&1 || return 0

  local now since
  now="$(date +%s)"
  ((now - SESSION_USAGE_LIVE_LAST >= SESSION_USAGE_LIVE_INTERVAL_SECONDS)) || return 0
  if ((SESSION_USAGE_LIVE_LAST > 0)); then
    since=$((SESSION_USAGE_LIVE_LAST - 5))
  else
    since=$((now - SESSION_USAGE_LIVE_INTERVAL_SECONDS * 3))
  fi
  SESSION_USAGE_LIVE_LAST="$now"

  local projects_dir="${CLAUDE_PROJECTS_DIR:-$HOME/.claude/projects}"
  local codex_sessions_dir="${CODEX_SESSIONS_DIR:-$HOME/.codex/sessions}"
  local cutoff
  cutoff="$(os_compat_days_ago_midnight "$((SESSION_USAGE_WINDOW_DAYS > 0 ? SESSION_USAGE_WINDOW_DAYS - 1 : 0))" || echo 0)"

  local gemini_dir="${GEMINI_CLI_DIR:-$HOME/.gemini/antigravity-cli}"
  local claude_files codex_files gemini_files claude_payload="" codex_payload="" gemini_payload=""
  claude_files="$(session_usage_live_transcripts "$projects_dir" "$since" "$cutoff")"
  codex_files="$(codex_session_usage_transcripts "$codex_sessions_dir" "$since")"
  if [[ -n "$claude_files" ]]; then
    claude_payload="$(printf '%s\n' "$claude_files" |
      session_usage_aggregate 0 |
      session_usage_report_payload "$HOST_NAME" 200 claude 2>/dev/null)" || claude_payload=""
  fi
  if [[ -n "$codex_files" ]]; then
    codex_payload="$(printf '%s\n' "$codex_files" |
      codex_session_usage_aggregate |
      session_usage_report_payload "$HOST_NAME" 200 codex 2>/dev/null)" || codex_payload=""
  fi
  gemini_files="$(gemini_session_usage_transcripts "$gemini_dir" "$since")"
  if [[ -n "$gemini_files" ]]; then
    gemini_payload="$(printf '%s\n' "$gemini_files" |
      gemini_session_usage_aggregate "$gemini_dir" |
      session_usage_report_payload "$HOST_NAME" 200 gemini 2>/dev/null)" || gemini_payload=""
  fi

  local line
  while IFS= read -r line; do
    [[ -n "$line" ]] || continue
    # 送るものが無いチャンク（`sessions: []`）は送らない（20秒ごとの空振りを増やさない）
    [[ "$(printf '%s' "$line" | jq '.sessions | length' 2>/dev/null)" != "0" ]] || continue
    if ! api_call POST /api/dispatch/session-usage "$line"; then
      # 404（受け口の無い旧デプロイ）・000は通常の報告が扱う。ここは20秒ごとに走るので黙って見送る
      return 0
    fi
  done <<<"${claude_payload}${claude_payload:+$'\n'}${codex_payload}${codex_payload:+$'\n'}${gemini_payload}"
  return 0
}

# --- Gemini（Antigravity CLI）のセッション使用量の報告（#6918）-------------------
# 受け口はClaude・Codexと同じ。**印と期間を分けている**のは、本番がGeminiの行を受け付ける
# （公開される）まで埋め戻しをやり直す必要があり、共通の印に混ぜるとClaude・Codexまで
# 毎回30日ぶんを開き直すため。未対応の本番は200で`skipped`を返すだけなので、それを見る。
GEMINI_SESSION_USAGE_STAMP="${XDG_STATE_HOME:-$HOME/.local/state}/issue-deck/gemini-session-usage.stamp"
GEMINI_SESSION_USAGE_BACKFILL_STAMP="${XDG_STATE_HOME:-$HOME/.local/state}/issue-deck/gemini-session-usage-backfill.stamp"

report_gemini_session_usage() {
  ((SESSION_USAGE_INTERVAL_MINUTES > 0)) || return 0
  command -v python3 >/dev/null 2>&1 || return 0
  local gemini_dir="${GEMINI_CLI_DIR:-$HOME/.gemini/antigravity-cli}"
  [[ -d "$gemini_dir/brain" ]] || return 0

  local last=0 now
  if [[ -f "$GEMINI_SESSION_USAGE_STAMP" ]]; then
    last="$(date -r "$GEMINI_SESSION_USAGE_STAMP" +%s 2>/dev/null || echo 0)"
  fi
  now="$(date +%s)"
  ((now - last >= SESSION_USAGE_INTERVAL_MINUTES * 60)) || return 0
  mkdir -p "$(dirname "$GEMINI_SESSION_USAGE_STAMP")" 2>/dev/null || true
  touch "$GEMINI_SESSION_USAGE_STAMP" 2>/dev/null || true

  local days="$SESSION_USAGE_WINDOW_DAYS" backfill=0
  if [[ ! -f "$GEMINI_SESSION_USAGE_BACKFILL_STAMP" ]]; then
    days="$SESSION_USAGE_BACKFILL_DAYS"
    backfill=1
  fi
  local cutoff payload
  cutoff="$(os_compat_days_ago_midnight "$((days > 0 ? days - 1 : 0))" || echo 0)"
  if ! payload="$(gemini_session_usage_transcripts "$gemini_dir" "$cutoff" |
    gemini_session_usage_aggregate "$gemini_dir" |
    session_usage_report_payload "$HOST_NAME" 200 gemini 2>/dev/null)"; then
    echo "Error: Geminiトークン使用量の集計に失敗しました。" >&2
    return 0
  fi

  local line stored=0 skipped=0
  while IFS= read -r line; do
    [[ -n "$line" ]] || continue
    if ! api_call POST /api/dispatch/session-usage "$line"; then
      case "$API_RESPONSE_STATUS" in
        404) ;;
        *) report_api_failure "Geminiトークン使用量の報告に失敗しました" ;;
      esac
      return 0
    fi
    stored=$((stored + $(printf '%s' "$API_RESPONSE_BODY" | jq -r '.stored // 0' 2>/dev/null || echo 0)))
    skipped=$((skipped + $(printf '%s' "$API_RESPONSE_BODY" | jq -r '.skipped // 0' 2>/dev/null || echo 0)))
  done <<<"$payload"

  if ((backfill && stored > 0 && skipped == 0)); then
    touch "$GEMINI_SESSION_USAGE_BACKFILL_STAMP" 2>/dev/null || true
    echo "Geminiトークン使用量の過去ぶん（直近${days}日・${stored}セッション）を報告しました。"
  fi
  return 0
}

# --- Codexプラン使用量の報告（#2535）-------------------------------------------
# Codex自身が各ターンの`token_count.rate_limits`へ書いた値を使うため、使用量を見るための
# 追加リクエストは発生しない。最新の1件だけを送り、受け口もホストごとの1行を上書きする。
CODEX_USAGE_STAMP="${XDG_STATE_HOME:-$HOME/.local/state}/issue-deck/codex-usage.stamp"

report_codex_usage() {
  ((SESSION_USAGE_INTERVAL_MINUTES > 0)) || return 0
  command -v python3 >/dev/null 2>&1 || return 0

  local sessions_dir="${CODEX_SESSIONS_DIR:-$HOME/.codex/sessions}"
  [[ -d "$sessions_dir" ]] || return 0

  local last=0 now
  if [[ -f "$CODEX_USAGE_STAMP" ]]; then
    last="$(date -r "$CODEX_USAGE_STAMP" +%s 2>/dev/null || echo 0)"
  fi
  now="$(date +%s)"
  ((now - last >= SESSION_USAGE_INTERVAL_MINUTES * 60)) || return 0
  mkdir -p "$(dirname "$CODEX_USAGE_STAMP")" 2>/dev/null || true
  touch "$CODEX_USAGE_STAMP" 2>/dev/null || true

  local usage payload
  if ! usage="$(codex_usage_latest "$sessions_dir" 2>/dev/null)"; then
    echo "Error: Codex使用量の集計に失敗しました。" >&2
    return 0
  fi
  [[ -n "$usage" ]] || return 0
  payload="$(printf '%s' "$usage" | jq -c --arg host "$HOST_NAME" '. + {host: $host}' 2>/dev/null)"
  [[ -n "$payload" ]] || return 0

  if ! api_call POST /api/dispatch/codex-usage "$payload"; then
    case "$API_RESPONSE_STATUS" in
      404 | 000) return 0 ;;
      *) report_api_failure "Codex使用量の報告に失敗しました" ;;
    esac
  fi
  return 0
}

# --- Gemini（Antigravity CLI）利用枠の報告（#6874）-----------------------------
# `agy usage --json`の出力からGemini Modelsの5時間枠・週間枠だけを抽出して送る。
GEMINI_USAGE_STAMP="${XDG_STATE_HOME:-$HOME/.local/state}/issue-deck/gemini-usage.stamp"

report_gemini_usage() {
  ((SESSION_USAGE_INTERVAL_MINUTES > 0)) || return 0
  command -v python3 >/dev/null 2>&1 || return 0
  local agy_bin
  agy_bin="$(agent_cli_agy_command)"
  command -v "$agy_bin" >/dev/null 2>&1 || return 0

  local last=0 now
  if [[ -f "$GEMINI_USAGE_STAMP" ]]; then
    last="$(date -r "$GEMINI_USAGE_STAMP" +%s 2>/dev/null || echo 0)"
  fi
  now="$(date +%s)"
  ((now - last >= SESSION_USAGE_INTERVAL_MINUTES * 60)) || return 0
  mkdir -p "$(dirname "$GEMINI_USAGE_STAMP")" 2>/dev/null || true
  touch "$GEMINI_USAGE_STAMP" 2>/dev/null || true

  local usage payload
  if ! usage="$(gemini_usage_latest "$agy_bin" 2>/dev/null)"; then
    echo "Error: Gemini使用量の集計に失敗しました。" >&2
    return 0
  fi
  [[ -n "$usage" ]] || return 0
  payload="$(printf '%s' "$usage" | jq -c --arg host "$HOST_NAME" '. + {host: $host}' 2>/dev/null)"
  [[ -n "$payload" ]] || return 0

  if ! api_call POST /api/dispatch/gemini-usage "$payload"; then
    case "$API_RESPONSE_STATUS" in
      404 | 000) return 0 ;;
      *) report_api_failure "Gemini使用量の報告に失敗しました" ;;
    esac
  fi
  return 0
}

# --- 進捗の取り残しの巡回回収 ---------------------------------------------------
# developへのマージ後に`Develop PR`・`Implementation`へ取り残された進捗を、issue-deckに
# 巡回して回収させる（#2294）。あわせて、ラベルの無い手作業Issueへ`71.manual-step`を付け直す。
#
# **これはGitHub Actionsから移した安全網。** `reusable-issue-labels.yml`の
# `develop-merge-sweep`・`manual-step-label`が各リポジトリのcronで15分ごとに動いており、
# 1ジョブ20秒でもActionsの課金は1分未満切り上げなので、privateリポジトリの従量課金の
# ほとんどがこの2ジョブになっていた（docs/github-billing.md）。
#
# 上の2つと同じ形で、**pollerがやるのは「呼ぶ」ことだけ**。実際に巡回するかどうかも、
# どのIssueをどう扱うかもissue-deck側が決める。失敗しても1巡を止めない。
sweep_progress() {
  if ! api_call POST /api/issues/progress-sweep '{}'; then
    case "$API_RESPONSE_STATUS" in
      # 404と接続不可を黙って見送る理由はコンフリクトの巡回検知と同じ。
      404|000) return 0 ;;
      *) report_api_failure "進捗の巡回回収に失敗しました" ;;
    esac
    return 0
  fi

  local swept actions
  swept="$(printf '%s' "$API_RESPONSE_BODY" | jq -r '.swept // false' 2>/dev/null || echo false)"
  [[ "$swept" == "true" ]] || return 0

  actions="$(printf '%s' "$API_RESPONSE_BODY" | jq -r '.actions | length' 2>/dev/null || echo 0)"
  [[ "${actions:-0}" -gt 0 ]] || return 0

  # 進めた・通知した・ラベルを付けたときだけ出す（毎巡「異常なし」を積まない）。
  printf '%s' "$API_RESPONSE_BODY" |
    jq -r '.actions[] | "進捗を\(if .kind == "advanced" then "Developへ進めました" elif .kind == "stranded" then "取り残しとして通知しました" else "手作業Issueへラベルを付けました" end): \(.repositoryFullName)#\(.issueNumber)"' 2>/dev/null ||
    true
  return 0
}

# --- 本番マージ待ちの巡回通知 ---------------------------------------------------
# 本番へのマージ待ち（develop→mainのリリースPR）を、issue-deckに巡回して見つけさせ、
# Push通知させる（#2376）。
#
# **マージ待ちは画面のバッジにしか出ず、ブラウザを開くまで見えなかった。**
# #2230では止まったリリースが18時間放置され、そのあいだ本番デプロイが止まっていた。
#
# 上の3つと同じ形で、**pollerがやるのは「呼ぶ」ことだけ**。実際に巡回するかどうかも、
# 鳴らすかどうか（同じPRを鳴らし直す間隔）もissue-deck側が決める。失敗しても1巡を止めない。
sweep_release_merges() {
  if ! api_call POST /api/repositories/release-merge-push-sweep '{}'; then
    case "$API_RESPONSE_STATUS" in
      # 404と接続不可を黙って見送る理由はコンフリクトの巡回検知と同じ。
      404|000) return 0 ;;
      *) report_api_failure "本番マージ待ちの巡回通知に失敗しました" ;;
    esac
    return 0
  fi

  local swept notified
  swept="$(printf '%s' "$API_RESPONSE_BODY" | jq -r '.swept // false' 2>/dev/null || echo false)"
  [[ "$swept" == "true" ]] || return 0

  notified="$(printf '%s' "$API_RESPONSE_BODY" | jq -r '.notified | length' 2>/dev/null || echo 0)"
  [[ "${notified:-0}" -gt 0 ]] || return 0

  # 鳴らしたときだけ出す（毎巡「異常なし」を積まない）。
  printf '%s' "$API_RESPONSE_BODY" |
    jq -r '.notified[] | "本番マージ待ちを通知しました: \(.repositoryFullName)#\(.pullRequestNumber)"' 2>/dev/null ||
    true
  return 0
}

# --- 添付画像の参照の巡回収集と後始末 -------------------------------------------
# Issueやコメントに添付した画像がどこに貼られているかをissue-deckに集めさせ、どこからも
# 参照されていない画像をゴミ箱へ移させる（#2475）。
#
# **画像はVPSの`uploads/images/`に増え続け、消す手段が1枚ずつの手動しか無かった。**
# 「未使用」を判定するにはIssueコメントの本文が要り、それはDBに無いのでGitHubから読む。
#
# 上の4つと同じ形で、**pollerがやるのは「呼ぶ」ことだけ**。実際に巡回するかどうかも、
# どの画像をどうするかもissue-deck側が決める（間隔は`IMAGE_CLEANUP_SWEEP_INTERVAL_MINUTES`・
# 既定60分）。失敗しても1巡を止めない。
sweep_uploaded_images() {
  if ! api_call POST /api/issues/images/cleanup-sweep '{}'; then
    case "$API_RESPONSE_STATUS" in
      # 404と接続不可を黙って見送る理由はコンフリクトの巡回検知と同じ。
      404|000) return 0 ;;
      *) report_api_failure "添付画像の巡回収集に失敗しました" ;;
    esac
    return 0
  fi

  local swept moved
  swept="$(printf '%s' "$API_RESPONSE_BODY" | jq -r '.swept // false' 2>/dev/null || echo false)"
  [[ "$swept" == "true" ]] || return 0

  # ファイルを動かしたときだけ出す（毎巡「異常なし」を積まない）。
  moved="$(printf '%s' "$API_RESPONSE_BODY" |
    jq -r '((.trashed.count // 0) + (.restored.count // 0) + (.purged.count // 0))' 2>/dev/null || echo 0)"
  [[ "${moved:-0}" -gt 0 ]] || return 0

  printf '%s' "$API_RESPONSE_BODY" |
    jq -r '"添付画像を整理しました: ゴミ箱へ\(.trashed.count // 0)枚 ・ 復帰\(.restored.count // 0)枚 ・ 完全削除\(.purged.count // 0)枚"' 2>/dev/null ||
    true
  return 0
}

# --- ジョブの実行 -------------------------------------------------------------
# ジョブ状態の報告を再送する回数と間隔（#1620）。
#
# **1回の失敗で諦めると、届かなかった報告はタイムアウトの「失敗」になる。** 実際に
# `curl: (28) Connection timed out` が1回起きただけで、tmuxセッションは立っているのに
# ジョブが10分後に「応答が途絶えました」として残った。issue-deck側にも救済を入れている
# （`findSessionsForStaleLaunchJobs`）が、そちらは10分待って初めて効くうえ、セッションを
# 立てない報告（`skipped`・`failed`）は救えない。まずここで届けきる。
#
# 間隔はポーリング間隔（既定30秒）を食い潰さない範囲に収める。再起動・デプロイでの短い断は
# これで越えられ、長く落ちている場合はどのみち次のタイムアウト救済に任せる。
REPORT_RETRY_ATTEMPTS=3
REPORT_RETRY_INTERVAL=5

# issue-deckへ報告した内容を、そのままサブPC側のログにも1行出す（#1228）。
#
# Actions UIに相当するものが無いため、pollerの調査は`journalctl`が入口になる
# （docs/multi-agent/subpc-dispatch.md「ログをどこで見るか」）。それなのに**起動前に
# 早期returnする経路は`report_job`で画面へ報告するだけ**で、手元には`ジョブ <id>: <repo>
# #<番号>`の1行しか出ていなかった。ログだけでは起動したのか見送ったのか判断できず、
# `tmux ls`と突き合わせる必要があった（#1224で実際に起きた）。
#
# **分岐ごとにechoを足すのではなく、報告の入口で出す。** 同じ理由を2か所に書くと片方だけ
# 直したときにずれるうえ、報告のみの分岐は起票時の3か所から20か所以上に増えている
# （`PLAN_REVIEW`の本数上限・`MANUAL_STEP`の照合など）。ここに置けば足し忘れが起きない。
#
# **どちらのストリームへ出すかは、画面へ報告する`status`だけで決める。** 見送り（`skipped`）・
# 成功・実行中は「異常ではないが起きたこと」なので標準出力、`failed`は既存の起動失敗の出力に
# 揃えて標準エラーへ出す。#1228は「不正値・起動不能も標準出力へ」としていたが、それらは画面へ
# `failed`として報告するもので、報告の色とログのストリームが食い違うと突き合わせが要る側に
# 戻ってしまう（journalは標準出力・標準エラーのどちらも同じように残すため、追う分には差が無い）。
#
# **代行実行（`MANUAL_STEP`）の結果はここを通らないし、通してはいけない**（#1228のG1レビュー）。
# pollerが報告するのは`running`までで、成否は`systemd-run`で切り離した別ユニットの
# `scripts/run-manual-step.sh`が自分の`report()`から返す。あちらはコマンドの出力に
# シークレットが混ざりうるためjournalへ書かない取り決めで（同スクリプトの`report()`の
# コメント・docs/multi-agent/subpc-dispatch.md）、ここに揃えに行くとその決まりを破る。
#
# 出すのは1行が基本だが、起動失敗の`message`はランチャー出力の末尾（複数行）をそのまま
# 含む。**そこは要約せず全部出す**（何を直せばよいかが書かれている唯一の出力で、以前も
# 標準エラーへ全文出していた）。
log_job_report() {
  local status="$1" message="${2:-}"

  [[ -n "$message" ]] || return 0
  if [[ "$status" == "failed" ]]; then
    echo "  $message" >&2
  else
    echo "  $message"
  fi
}

report_job() {
  log_job_report "$2" "${3:-}"
  send_job_report "$@"
}

# 報告の送出そのもの。**`report_job`と分けてあるのは、下の`skipped`→`failed`の読み替えで
# 自分を呼び直すため**（ログはもう出しているので、そこから呼ぶとログだけ二重になる）。
send_job_report() {
  local job_id="$1" status="$2" message="${3:-}" session="${4:-}" extra="${5:-}"
  local payload
  payload="$(jq -n \
    --arg jobId "$job_id" \
    --arg host "$HOST_NAME" \
    --arg status "$status" \
    --arg message "$message" \
    --arg tmuxSessionName "$session" \
    '{jobId: $jobId, host: $host, status: $status}
      + (if $message == "" then {} else {message: $message} end)
      + (if $tmuxSessionName == "" then {} else {tmuxSessionName: $tmuxSessionName} end)')"

  # 種別ごとの追加フィールド（#2524のペアリングコードなど）。**`message`とは別に渡す。**
  # `report_job`はmessageをjournaldへ書くため、資格情報をそこへ載せられない
  if [[ -n "$extra" ]]; then
    payload="$(jq -c --argjson extra "$extra" '. + $extra' <<<"$payload" 2>/dev/null || printf '%s' "$payload")"
  fi

  local attempt
  for (( attempt = 1; attempt <= REPORT_RETRY_ATTEMPTS; attempt++ )); do
    if api_call POST /api/dispatch/report "$payload"; then
      return 0
    fi
    # **再送するのは繋がらなかった場合と5xxだけ。** 401（鍵の不一致）・400（受け口が
    # 知らない値）は何度送っても同じ結果で、下の`skipped`→`failed`の読み替えを遅らせるだけ。
    case "$API_RESPONSE_STATUS" in
      000 | 5??) ;;
      *) break ;;
    esac
    if (( attempt < REPORT_RETRY_ATTEMPTS )); then
      echo "  報告に失敗しました（$status・$attempt/$REPORT_RETRY_ATTEMPTS）。${REPORT_RETRY_INTERVAL}秒後に再送します。" >&2
      sleep "$REPORT_RETRY_INTERVAL"
    fi
  done

  # 受け口が`skipped`（#1229）を知らない版数だと400で弾かれる。**pollerとissue-deckは
  # 別々に更新される**（pollerは本体の作業ツリー＝developを追い、issue-deckの画面はmainから
  # 動く）ため、こちらが先に新しくなる期間が必ずある。そのまま諦めると、起動を見送ったジョブが
  # `RUNNING`のまま残り、10分後にタイムアウトで「応答なし」になる。
  # **見送りは失敗より軽い事実なので、失敗としてなら報告できる間はそちらで報告する。**
  if [[ "$status" == "skipped" && "$API_RESPONSE_STATUS" == "400" ]]; then
    echo "  受け口が skipped を受け付けないため failed で報告します（issue-deckの版数が古い）" >&2
    send_job_report "$job_id" failed "$message" "$session" "$extra"
    return 0
  fi

  # **報告の失敗で処理を止めない。** issue-deckが単一障害点にならないようにする取り決め
  # （/api/progress と同じ）。ここまで来た報告はissue-deck側のタイムアウトが拾う。起動が
  # 成功していた場合は、そのときセッションが動いているかを見て成功として畳まれる（#1620）。
  # 再送を打ち切った場合（401など）と全部使い切った場合を区別できるよう、実際の試行回数を出す
  report_api_failure "ジョブ状態の報告に失敗しました（$job_id → $status。$(( attempt > REPORT_RETRY_ATTEMPTS ? REPORT_RETRY_ATTEMPTS : attempt ))回試行）"
}

tmux_session_names() {
  tmux list-sessions -F '#{session_name}' 2>/dev/null | sort || true
}

# --- tmuxサーバーのcgroup（#1935）------------------------------------------------
# **tmuxサーバーはpollerとは別のcgroupで起こす。**
#
# unitに`KillMode`の指定は無く、systemdの既定は`KillMode=control-group`なので、停止処理では
# cgroupの残り全員にSIGTERMが飛ぶ。何もしなければtmuxサーバーを最初に起こすのはpollerが呼んだ
# ランチャーの`tmux new-session`で、サーバーはpollerと同じcgroupに入る。その結果
# `systemctl --user restart`（と異常終了→`Restart=always`での復帰）のたびに、走っている実装
# セッションが全部落ちていた（2026-08-18の再起動では6本→0本。#1935）。
#
# **サーバーさえ別のcgroupへ出せば、配下のセッションはまとめて巻き添えから外れる。** paneの
# プロセスはtmuxサーバーの子として生まれるためで、起動を仲介するランチャー（pollerの子）は
# そのままでよい——`tmux new-session`は既に動いているサーバーに作らせるだけだから。
#
# 起こし方は手作業の代行実行（#1828）と同じ`systemd-run --user`だが、あちらの`--collect --unit=`
# （service）ではなく**scope**を使う。serviceはsystemdがコマンドを起こすもので、tmuxのように
# 自分でdaemon化するプロセスは主プロセスの追跡に約束事が要る。scopeは「このプロセスを別のunitに
# 入れて動かす」だけなので、daemon化した後もサーバーがそのcgroupに残り、残っている間だけ
# scopeも生き続ける。
#
# `set-option -s exit-empty off`が要る。既定ではセッションが1本も無いサーバーは即座に終了する
# ため、`start-server`だけでは起こした端からscopeごと消える。
#
# **既に動いているサーバーのcgroupは後から変えられない。** 置き直せるのはサーバーが動いて
# いない隙だけなので、ここでは「無ければ起こす」だけを行い、pollerと同じcgroupにいるサーバーを
# 見つけた場合は警告に留める（走っているセッションが全部終わってサーバーが落ちれば、次の起動で
# 自然に移る）。
TMUX_SERVER_SCOPE_UNIT="issue-deck-tmux-server"
TMUX_SERVER_CGROUP_WARNED=0

# cgroup v2のパス（`/proc/<pid>/cgroup`の`0::`行の3列目）。読めなければ空を返す。
process_cgroup_path() {
  awk -F: '$1 == "0" { print $3; exit }' "/proc/$1/cgroup" 2>/dev/null || true
}

# 走っているtmuxサーバーがpollerと同じcgroupにいたら警告する。**プロセスごとに1度だけ**
# （毎巡出すとjournalが埋まり、本来見たい失敗理由が読めなくなる）。
warn_if_tmux_server_shares_cgroup() {
  [[ "$TMUX_SERVER_CGROUP_WARNED" -eq 0 ]] || return 0
  local server_pid ours theirs
  server_pid="$(tmux display-message -p '#{pid}' 2>/dev/null || true)"
  [[ "$server_pid" =~ ^[1-9][0-9]*$ ]] || return 0
  ours="$(process_cgroup_path "$$")"
  theirs="$(process_cgroup_path "$server_pid")"
  [[ -n "$ours" && "$ours" == "$theirs" ]] || return 0
  TMUX_SERVER_CGROUP_WARNED=1
  echo "警告: 動いているtmuxサーバー（PID $server_pid）がpollerと同じcgroupにいます（#1935）。" >&2
  echo "  この状態のまま systemctl --user restart で再起動すると、走っている実装セッションが" >&2
  echo "  巻き添えで落ちます。セッションが1本も無くなってサーバーが落ちれば、次の起動から" >&2
  echo "  別のcgroup（$TMUX_SERVER_SCOPE_UNIT.scope）へ移ります。" >&2
}

ensure_tmux_server_scope() {
  # サーバーが動いていれば何もしない。**セッションが0本でも成功する**ので、
  # 「サーバーが動いているか」の判定にそのまま使える（動いていなければ非0で終わる）。
  if tmux list-sessions >/dev/null 2>&1; then
    warn_if_tmux_server_shares_cgroup
    return 0
  fi

  if ! command -v systemd-run >/dev/null 2>&1; then
    if os_compat_is_darwin; then
      # macOS（Mac mini）にはcgroupが無い（#5529）。tmuxサーバーは起動時にデーモン化して
      # 自分のセッションを作るため、launchdがpoller（のプロセスグループ）を止めても巻き添えに
      # ならない。ここでは先にサーバーだけを起こし、セッションが0本でも残るようにしておく
      tmux start-server ';' set-option -s exit-empty off >/dev/null 2>&1 || true
      return 0
    fi
    echo "警告: systemd-run が無いため、tmuxサーバーはpollerと同じcgroupで起こされます（#1935）。" >&2
    return 0
  fi

  if timeout 30 systemd-run --user --quiet --scope --collect --unit="$TMUX_SERVER_SCOPE_UNIT" \
    tmux start-server ';' set-option -s exit-empty off >/dev/null 2>&1; then
    echo "tmuxサーバーをpollerとは別のcgroupで起こしました（$TMUX_SERVER_SCOPE_UNIT.scope）。"
    return 0
  fi

  # 起こせなくてもセッションの起動自体は続けられる（ランチャーの`tmux new-session`が従来どおり
  # pollerのcgroupでサーバーを起こす）。**そのぶん巻き添えの条件は元に戻る**ので理由を残す。
  echo "警告: tmuxサーバーを別のcgroup（$TMUX_SERVER_SCOPE_UNIT.scope）で起こせませんでした（#1935）。" >&2
  return 0
}

# --- セッションの状態報告（#1217）------------------------------------------------
# `DispatchJob`の寿命は「tmuxセッションが立った」ところで終わっており、**立った後の
# セッションは誰も見ていない**。そこを埋めるための報告。
#
# **画面（capture-pane）の内容は読まない。** 実装中のコード・環境変数が映りうるうえ、画面の
# 文字列から状態を推定する方式は既に実地で誤判定している（プランモードではフッターが
# `esc to interrupt` にならず、作業中を停止と誤って通知した。#1219・#1223）。入力待ち・完了・
# 停滞はClaude Codeのフックが担当し（#1219）、こちらはフックが飛ばない「プロセスの死・消失」だけを見る。
#
# 読むのはtmuxのメタデータだけなので、pollerに新しい依存（node等）は要らない。

# セッションの owner/repo を復元する。第1引数はtmuxのセッション名、第2引数はそこから
# 切り出したリポジトリ名（`<リポジトリ名>-issue-<番号>`の前半）。
#
# **まず状態ファイル（`lib/session-state.sh`の記述子）の`repository=`を見る。** 起動した
# ランチャー自身が書いた値なので、名前から推測するより確実で、`local-repos.conf`に載っていない
# リポジトリでも取れる。横断質問セッション（#1454・#5051で撤去）の記録先`guchi-apps/question`は
# **cloneも`local-repos.conf`への記載も要らない設計**（docs/multi-agent/subpc-dispatch.md
# 「記録先リポジトリはcloneされていなくてよい」）のため、対応表だけを見ていると質問セッションが
# まるごと報告から落ち、#1465の「まだ開始していません」も一度も働かなかった（#1537）。
#
# 記述子が無い・壊れている場合だけ、従来どおり`local-repos.conf`の一覧の basename と
# 突き合わせる（人が手で立てたセッション・古いランチャーで起きたセッション）。
# **候補が2件以上あるときは何も出力しない。** 別ownerに同名のリポジトリがあると、どちらのIssueか
# 名前だけでは決められず、当てずっぽうに選ぶと**無関係なIssueへ引き上げのコメントを投稿する**。
resolve_session_repository() {
  local session="$1" repo_name="$2" full_name matched="" count=0 descriptor recorded

  descriptor="$(session_state_descriptor_file "$session" 2>/dev/null || true)"
  if [[ -n "$descriptor" && -f "$descriptor" ]]; then
    recorded="$(session_state_field "$descriptor" repository 2>/dev/null || true)"
    # 状態ファイルはいつでも書き換えられうるので、owner/repo の形だけは必ず確かめる
    # （壊れた値をそのままIssueの宛先にしない。`source`しないのと同じ用心）。
    if [[ "$recorded" =~ ^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$ ]]; then
      printf '%s\n' "$recorded"
      return 0
    fi
  fi

  while IFS= read -r full_name; do
    [[ -n "$full_name" ]] || continue
    if [[ "${full_name#*/}" == "$repo_name" ]]; then
      matched="$full_name"
      count=$((count + 1))
    fi
  done < <(local_repo_list_names)
  [[ "$count" -eq 1 ]] || return 1
  printf '%s\n' "$matched"
}

# Claude Codeが起動確認で止まっているとみなすまでの猶予（秒。#1465）。
#
# 起動には数秒かかり、初回はプラグインの同期や自動更新でもう少し延びる。**短くすると
# 正常な起動を「止まっている」と報告する**（Issueコメント＋`00.check-user`が付く）ため、
# 起動にかかる時間より十分長く取る。逆に長くしても、気づくのが遅れるだけで害は無い。
CLAUDE_START_GRACE_SECONDS="${ISSUE_DECK_CLAUDE_START_GRACE_SECONDS:-180}"

# そのセッションが「Claude Codeをまだ開始していない」状態か（#1465）。
#
# 判定材料はランチャーが置く印（`lib/session-state.sh`の`.starting`）だけで、**画面
# （`capture-pane`）は読まない**（docs/multi-agent/gates.md「計器」。画面の文字列からの推定は
# 実地で誤判定した実績がある）。印を消すのは`SessionStart`フックなので、残っている＝
# Claude Codeがまだ開始していない、と確実に言える。
#
# 印が無ければ`false`（正常に開始した、または印を置かない古いランチャーで起きたセッション）。
claude_start_pending() {
  local session="$1" since now
  since="$(session_state_starting_since "$session" 2>/dev/null || true)"
  [[ "$since" =~ ^[0-9]+$ ]] || { printf 'false'; return 0; }
  now="$(date +%s)"
  if ((now - since >= CLAUDE_START_GRACE_SECONDS)); then
    printf 'true'
  else
    printf 'false'
  fi
}

# 畳む予定（#1817）。回収スクリプト（`reap-sessions.sh`）が「畳む条件は揃っていて、あとは猶予が
# 経つのを待っているだけ」と判定したセッションにだけ置く状態ファイル（`.reap`）を、そのまま
# 報告に載せる。
#
# **ここでは判定をしない。** 判定材料（worktreeがcleanか・push済みか・Issueとの関係）は
# 回収スクリプトが持っており、pollerは運ぶだけ（`docs/multi-agent/gates.md`「計器」）。
# 読めない・無い場合は両方nullで、画面には何も出ない。
#
# **報告は毎巡`reap_sessions`の後に行う**ので、載るのは常にその巡の結論になる。
session_reap_json() {
  local session="$1" line at reason iso
  line="$(session_state_read_reap "$session" 2>/dev/null || true)"
  if [[ ! "$line" =~ ^([0-9]+)[[:space:]]+([A-Z_]+)$ ]]; then
    printf '{"reapAt":null,"reapReason":null}'
    return 0
  fi
  at="${BASH_REMATCH[1]}"
  reason="${BASH_REMATCH[2]}"
  iso="$(date -u -d "@$at" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || true)"
  if [[ -z "$iso" ]]; then
    printf '{"reapAt":null,"reapReason":null}'
    return 0
  fi
  jq -nc --arg at "$iso" --arg reason "$reason" '{reapAt: $at, reapReason: $reason}'
}

# worktreeの未コミットの変更の件数（#4881）。画面の「セッション終了」の確認ダイアログが、
# 閉じる前に「未コミットの変更がN件あります」と知らせるためのもの。
#
# **数え方は自動回収（`reap-sessions.sh`）と揃える。** `git status --porcelain`の行数で、
# `package-lock.json`の書き換えだけ（#3149）なら0件とみなす。判定はしない（閉じるかどうかは
# 押した人が決める）。worktreeが分からない・読めないときは`null`で、画面は注意を出さない。
session_worktree_changes_json() {
  local session="$1" descriptor worktree dirty
  descriptor="$(session_state_descriptor_file "$session" 2>/dev/null || true)"
  if [[ -z "$descriptor" || ! -f "$descriptor" ]]; then
    printf 'null'
    return 0
  fi
  worktree="$(session_state_field "$descriptor" worktree 2>/dev/null || true)"
  if [[ -z "$worktree" || ! -d "$worktree" ]]; then
    printf 'null'
    return 0
  fi
  if ! dirty="$(git -C "$worktree" status --porcelain 2>/dev/null)"; then
    printf 'null'
    return 0
  fi
  if [[ -z "$dirty" || "$dirty" == " M package-lock.json" ]]; then
    printf '0'
    return 0
  fi
  printf '%s\n' "$dirty" | grep -c .
}

# セッションがいま何をしているか（#2705）。**フックが書いた`.step`を運ぶだけ。**
#
# `session_reap_json`と同じで、**ここでは判定をしない**（何のツールを呼んだかはフックにしか
# 分からず、pollerが見ているtmuxのメタデータには出ない。`docs/multi-agent/gates.md`「計器」）。
# 読めない・無い場合は両方nullで、画面には何も出ない。
session_step_json() {
  local session="$1" line at step seen iso seen_iso
  local empty='{"step":null,"stepAt":null,"stepSeenAt":null}'
  line="$(session_state_read_step "$session" 2>/dev/null || true)"
  if [[ ! "$line" =~ ^([0-9]+)[[:space:]]+([A-Z_]+)[[:space:]]+([0-9]+)$ ]]; then
    printf '%s' "$empty"
    return 0
  fi
  at="${BASH_REMATCH[1]}"
  step="${BASH_REMATCH[2]}"
  seen="${BASH_REMATCH[3]}"
  iso="$(date -u -d "@$at" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || true)"
  seen_iso="$(date -u -d "@$seen" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || true)"
  if [[ -z "$iso" || -z "$seen_iso" ]]; then
    printf '%s' "$empty"
    return 0
  fi
  jq -nc --arg at "$iso" --arg seen "$seen_iso" --arg step "$step" \
    '{step: $step, stepAt: $at, stepSeenAt: $seen}'
}

# Codexのセッションで、`codex queue`の宛先（スレッドUUID）が分かっているか（#2519）。
#
# **3値で返す。** `null`＝Codexのセッションではない（Claude Code）。`false`＝Codexだが宛先が
# まだ無い（ディレクトリの信頼確認に答えていない）。`true`＝送れる。
#
# 画面はこの値だけで「追加指示を送れるか」を出し分ける。**項目そのものを送らない古いpollerでは
# `undefined`になり、issue-deck側は既存の値を触らない**（`claudeStarting`・`reapAt`と同じ向き）。
session_codex_thread_json() {
  local session="$1"
  if [[ "$(session_state_agent_kind "$session")" != "codex" ]]; then
    printf 'null'
    return 0
  fi
  if session_state_read_codex_thread "$session" >/dev/null 2>&1; then
    printf 'true'
  else
    printf 'false'
  fi
}

# CodexのスレッドUUID。`codexThreadKnown`は追加指示を送れるかの3値を保つためのものだが、
# Issue詳細から該当スレッドを開くにはUUIDそのものも必要になる。URLはここで作らない。
session_codex_thread_id_json() {
  local session="$1" thread
  if [[ "$(session_state_agent_kind "$session")" != "codex" ]]; then
    printf 'null'
    return 0
  fi
  thread="$(session_state_read_codex_thread "$session" 2>/dev/null || true)"
  if [[ "$thread" =~ ^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$ ]]; then
    jq -Rn --arg thread "$thread" '$thread'
  else
    printf 'null'
  fi
}

# Codexのセッション名を`<リポジトリ名> #<Issue番号>`へ揃え直す（#3220）。
#
# 名前は`SessionStart`のフックが1回付けるが、**その2〜6秒後にモデルの自動命名で上書きされる**
# （`lib/codex-thread-name.sh`の「付けた名前は、モデルの自動命名で上書きされる」）。繋いだ
# ChatGPTアプリに出るのはホストのCodexセッション全部の一覧（#2524・#2537）で、見分ける手段は
# 名前しかないため、ここで揃え直す。
#
# **判定だけなら索引を読むだけで済む**（`codex`を起こさない）ので、巡回のたびに呼んでよい。
# 実際に付け直すのはずれているときだけで、付け直した結果も索引に入るため次の巡では何も起きない。
#
# **切り離して走らせる。** 名前が付くのを待つ価値は無く（付かなくてもセッションは動く）、
# 1巡が`codex app-server`の応答待ちで止まるほうが困る。`session-notify.sh`の
# `name_codex_thread`と同じ形。
sync_codex_thread_name() {
  local session="$1" repo="$2" issue="$3" thread
  [[ "${CODEX_THREAD_NAME_SYNC_ENABLED:-1}" == "1" ]] || return 0
  [[ -n "$session" && -n "$repo" && -n "$issue" ]] || return 0
  [[ "$(session_state_agent_kind "$session" 2>/dev/null || true)" == "codex" ]] || return 0
  thread="$(session_state_read_codex_thread "$session" 2>/dev/null || true)"
  [[ -n "$thread" ]] || return 0

  local runner=(setsid)
  command -v setsid >/dev/null 2>&1 || runner=()
  "${runner[@]}" bash -c '
    source "$1/lib/codex-thread-name.sh" || exit 0
    codex_thread_name_sync "$2" "$3" >/dev/null 2>&1 || true
  ' _ "$SCRIPT_DIR" "$thread" "$repo #$issue" >/dev/null 2>&1 &
  disown 2>/dev/null || true
  return 0
}

# 終わったCodexセッションのスレッドをアーカイブし、Remote Controlのデーモンを見張る（#3357）。
#
# **「終わった」はペインが生きていないこと。** tmuxのセッション名で`.codex-thread`と突き合わせる
# （`lib/codex-thread-archive.sh`）。セッションが残っていてもペインが死んでいればCodexは
# 抜けているので、一覧から外してよい。
#
# **切り離して走らせる。** 初回は溜まっていた過去分（数十件）をまとめて片付けるため、1巡を
# 待たせない。前の巡のものが走っている間は重ねない（flock）。
CODEX_THREAD_ARCHIVE_LOCK="${XDG_STATE_HOME:-$HOME/.local/state}/issue-deck/codex-thread-archive.lock"
tidy_codex_remote_control() {
  local codex_command
  codex_command="$(agent_cli_standalone_codex_command 2>/dev/null || true)"
  # standalone installでないホストにはRemote Controlが無い（#2521）。隠す相手も起こす相手もいない
  [[ -n "$codex_command" ]] || return 0

  codex_remote_control_keepalive "$codex_command" || true

  [[ "$CODEX_THREAD_ARCHIVE_ENABLED" == "1" ]] || return 0
  command -v flock >/dev/null 2>&1 || return 0
  local live=()
  mapfile -t live < <(tmux list-panes -a -F $'#{session_name}\t#{pane_dead}' 2>/dev/null |
    awk -F '\t' '$2 != "1" { print $1 }' | sort -u)

  mkdir -p "$(dirname "$CODEX_THREAD_ARCHIVE_LOCK")" 2>/dev/null || true
  local runner=(setsid)
  command -v setsid >/dev/null 2>&1 || runner=()
  "${runner[@]}" bash -c '
    exec 9>"$2" || exit 0
    flock -n 9 || exit 0
    source "$1/lib/session-state.sh" || exit 0
    source "$1/lib/codex-thread-archive.sh" || exit 0
    shift 2
    codex_thread_archive_ended "$@"
  ' _ "$SCRIPT_DIR" "$CODEX_THREAD_ARCHIVE_LOCK" "${live[@]+"${live[@]}"}" 2>&1 &
  disown 2>/dev/null || true
  return 0
}

# そのホストで今見えている、Issueに紐づくtmuxセッションを報告する。
#
# **0本でも空配列を送る。** issue-deck側は「報告に含まれない＝消えた」と判定するため、
# 送らないと消失を検知できない。tmuxサーバーが動いていない場合も同じ扱いにする。
report_sessions() {
  local payload sessions_json line session_name pane_dead pane_status issue_number repo_name full_name
  local entries=()

  # セッションごとにコマンドを起動せず、1回のlist-panesで全ペインを取る。
  # `pane_dead_status`は死んだペインの終了コード（tmux 3.0aのmanに記載あり）。
  #
  # **区切りのタブはANSI-Cクォート（`$'...'`）で実タブとして渡す。** tmuxはフォーマット
  # 文字列の`\t`を展開せず、リテラルの`\`と`t`をそのまま出す（3.0a・3.4で確認）。通常の
  # シングルクォートで書くと1行が丸ごと`session_name`へ入り、次の正規表現に一致せず
  # **全ペインが捨てられて常に0件**になる（#1241。0件でも空配列を送る設計のためエラーにも
  # ならず、静かに送り続ける）。
  while IFS=$'\t' read -r session_name pane_dead pane_status; do
    [[ -n "$session_name" ]] || continue
    [[ "$session_name" =~ ^(.+)-issue-([1-9][0-9]*)$ ]] || continue
    repo_name="${BASH_REMATCH[1]}"
    issue_number="${BASH_REMATCH[2]}"

    # owner/repo を戻せないセッションは送らない（他リポジトリ・曖昧な同名）。
    full_name="$(resolve_session_repository "$session_name" "$repo_name")" || continue

    # Codexは作業ステップを転記から起こす（#3213）。**書けなくても報告は止めない**
    session_codex_step_sync "$session_name" 2>/dev/null || true
    # Codexのセッション名は自動命名で消える（#3220）。**揃え直せなくても報告は止めない**
    sync_codex_thread_name "$session_name" "$repo_name" "$issue_number" 2>/dev/null || true

    local dead_json status_json
    if [[ "$pane_dead" == "1" ]]; then dead_json=true; else dead_json=false; fi
    if [[ "$pane_status" =~ ^-?[0-9]+$ ]]; then status_json="$pane_status"; else status_json=null; fi

    entries+=("$(jq -n \
      --arg tmuxSessionName "$session_name" \
      --arg repositoryFullName "$full_name" \
      --argjson issueNumber "$issue_number" \
      --argjson paneDead "$dead_json" \
      --argjson paneDeadStatus "$status_json" \
      --argjson claudeStarting "$(claude_start_pending "$session_name")" \
      --arg agent "$(session_state_agent_kind "$session_name")" \
      --argjson codexThreadKnown "$(session_codex_thread_json "$session_name")" \
      --argjson codexThreadId "$(session_codex_thread_id_json "$session_name")" \
      --argjson reap "$(session_reap_json "$session_name")" \
      --argjson step "$(session_step_json "$session_name")" \
      --argjson worktreeChangeCount "$(session_worktree_changes_json "$session_name")" \
      --arg remoteControlUrl "$(session_transcript_remote_control_url "$session_name" 2>/dev/null || true)" \
      '{tmuxSessionName: $tmuxSessionName, repositoryFullName: $repositoryFullName,
        issueNumber: $issueNumber, paneDead: $paneDead, paneDeadStatus: $paneDeadStatus,
        agent: $agent, claudeStarting: $claudeStarting, codexThreadKnown: $codexThreadKnown,
        codexThreadId: $codexThreadId, worktreeChangeCount: $worktreeChangeCount}
         + $reap + $step
         + (if $remoteControlUrl == "" then {} else {remoteControlUrl: $remoteControlUrl} end)')")
  done < <(tmux list-panes -a -F $'#{session_name}\t#{pane_dead}\t#{pane_dead_status}' 2>/dev/null || true)

  # 同じセッションに複数ペインがあると同名の項目が並ぶ。**死んでいる方を優先して1件に畳む**
  # （実装セッションは1ペインだが、人が分割した場合に取りこぼさないため）。
  sessions_json="$(printf '%s\n' "${entries[@]+"${entries[@]}"}" | jq -s '
    group_by(.tmuxSessionName)
    | map(sort_by(.paneDead) | last)')"

  payload="$(jq -n --arg host "$HOST_NAME" --argjson sessions "$sessions_json" \
    '{host: $host, sessions: $sessions}')"

  if ! api_call POST /api/dispatch/sessions "$payload"; then
    # **報告の失敗で処理を止めない。** 既存のジョブ状態の報告と同じ扱い。
    report_api_failure "セッション状態の報告に失敗しました"
    return 0
  fi

  echo "セッションを報告しました: $(printf '%s' "$sessions_json" | jq 'length') 件"
  return 0
}

# セッション名を組み立てる（#1224の重複起動ガードと#1332の制御ジョブで共有）。
# 規約は`<リポジトリ名>-issue-<番号>`（docs/multi-agent/local-quick-start.md「セッション名」）。
expected_session_name() {
  local repo="$1" issue_number="$2"
  printf '%s' "${repo//[^A-Za-z0-9_-]/-}-issue-$issue_number"
}

# 計画レビュー（G1・#1855）のセッション名。**`-issue-`の規約からは外してある。**
#
# 実装セッションと同じ形にすると、`report_sessions`（セッションの報告）・`count_issue_sessions`
# （本数の計上）・停止／終了の突き合わせがすべて拾ってしまい、**計画レビューを実装セッションと
# 取り違えて畳む**ことになる。計画レビューは計画を出したセッションと同じIssueに対して、
# そのセッションが生きている最中に走る。組み立て方は`scripts/start-plan-review.sh`と揃える。
plan_review_session_name() {
  local repo="$1" issue_number="$2"
  printf '%s' "${repo//[^A-Za-z0-9_-]/-}-plan-review-$issue_number"
}

# コードレビュー（#698）のセッション名。**`-issue-`の規約からは外してある**（計画レビューと
# 同じ理由）。組み立て方は`scripts/start-code-review.sh`と揃える。
code_review_session_name() {
  local repo="$1" issue_number="$2"
  printf '%s' "${repo//[^A-Za-z0-9_-]/-}-code-review-$issue_number"
}

# --- 追加指示の送出（#1012・3段階プロトコル）------------------------------------
# `docs/multi-agent/gates.md`は`send-keys`での文字列・確定キーの送出を禁じている。事故は
# 「選択フォームの表示中に本文＋Enterを送り、1問目が既定の選択肢で勝手に回答済みになった」。
# ここではその禁止を、**同じgates.mdが定めた3段階プロトコルの形でだけ**開ける。
#
#   1. 状態確認   … 状態ファイル・画面の両方で「いま送ってよい」ことを確かめる
#   2. 本文のみ送出 … `send-keys -l`（リテラル）。**Enterは送らない**
#   3. 反映の再確認 … 送った本文が入力欄に現れたことを確かめる
#   4. 確定キーを別送 … ここで初めて`Enter`
#
# **どの段で止まってもEnterは送らない。** 確かめられないときは必ず「送らない」側へ倒す
# （Claude Codeの画面が変わって想定の形が見つからない場合も同じ）。

# 入力欄のプロンプト記号。**これ単体を根拠にしない。** 選択フォームのカーソルも同じ記号で、
# 見分けが付かない（それがこのプロトコルの前提）。決め手は状態ファイル（段1a）と、
# 送った本文が実際に入力欄へ現れたという肯定的な確認（段3）の2つ。
INSTRUCTION_PROMPT_MARK=$'❯'
# 処理中に画面の下端へ出るヒント。**これがある間は作業中**なので送らない。
INSTRUCTION_BUSY_HINT="esc to interrupt"
# ヒントを探す範囲（画面の下端から数えた行数）。**画面全体を見ない。** 会話の本文に同じ文字列が
# 映っているだけで送れなくなる。入力欄の枠とヒントは実測でいちばん下の4行に収まる。
INSTRUCTION_STATUS_LINES=4
# 段3で突き合わせる本文の先頭文字数。**全文では突き合わせない**（入力欄は折り返すため、
# 長い本文は`❯`の行に収まらない）。狙いは「入力欄に入ったか」の確認で、全文一致は要らない。
INSTRUCTION_VERIFY_PREFIX_CHARS=16
# 反映を待つ回数と間隔（合計およそ2秒）。TUIの再描画は送出の直後には終わっていない。
INSTRUCTION_VERIFY_ATTEMPTS=10
INSTRUCTION_VERIFY_INTERVAL="0.2"

# 画面（`capture-pane -e`）から、人が打っていない薄字を落とした素の文字列を返す（標準入力→標準出力）。
#
# **Claude Codeは空の入力欄に、次の入力の候補を薄字（SGR 2）で出す。** 色を捨てて読むと打ちかけの
# 本文と見分けが付かず、依存待ちの再開指示が「未送信の文字が残っている」で見送られ続けた。
# 候補の先頭1文字がカーソル（反転・SGR 7）で描かれる形もあるため、直後が薄字の反転1文字も落とす。
# 属性は行をまたいで引き継がれるので、行ではなく画面全体を渡す。
instruction_strip_ghost_text() {
  python3 -I -c '
import re, sys
text = sys.stdin.buffer.read().decode("utf-8", "replace")
dim = reverse = False
cells = []
for token in re.finditer(r"\x1b\[([0-9;:]*)m|\x1b\[[0-9;?]*[A-Za-z]|(.)", text, re.S):
    params, char = token.group(1), token.group(2)
    if char is not None:
        cells.append((char, dim, reverse))
        continue
    if params is None:
        continue
    codes = [int(c) if c.isdigit() else 0 for c in params.split(";")]
    i = 0
    while i < len(codes):
        code = codes[i]
        if code in (38, 48, 58):
            # 色指定の引数（5;n / 2;r;g;b）を属性として読まない
            mode = codes[i + 1] if i + 1 < len(codes) else 0
            i += 3 if mode == 5 else 5 if mode == 2 else 1
            continue
        if code == 0:
            dim = reverse = False
        elif code == 2:
            dim = True
        elif code == 22:
            dim = False
        elif code == 7:
            reverse = True
        elif code == 27:
            reverse = False
        i += 1
out = []
for i, (char, is_dim, is_reverse) in enumerate(cells):
    if char != "\n" and is_dim:
        continue
    if is_reverse and i + 1 < len(cells) and cells[i + 1][1] and not (i and cells[i - 1][2]):
        continue
    out.append(char)
sys.stdout.buffer.write("".join(out).encode("utf-8"))
'
}

# 入力欄の行（最後の`❯`の行）を返す。無ければ空。**薄字の入力候補は含めない。**
instruction_input_line() {
  local session="$1"
  tmux capture-pane -p -e -t "=$session:" 2>/dev/null |
    instruction_strip_ghost_text |
    grep -F "$INSTRUCTION_PROMPT_MARK" | tail -1
}

# modが書いた入力欄の状態（#6846）で確かめる。返り値と出力は`instruction_ready`と同じ。
#
# **連番が進むのを見届けてから、その新しい行で判定する。** 更新が止まったファイル（modが落ちた・
# セッションが固まった）は連番が変わらないので送らない。時計の比較をしないのは、ミリ秒の取り方が
# OSで違うため。書き込みの途中を読んだ行は形が合わないので、読み直す。
INSTRUCTION_MOD_WAIT_ATTEMPTS=15
INSTRUCTION_MOD_WAIT_INTERVAL="0.2"
instruction_ready_by_mod() {
  local file="$1" attempt line first="" status="" box=""
  for ((attempt = 0; attempt < INSTRUCTION_MOD_WAIT_ATTEMPTS; attempt++)); do
    line="$(head -1 "$file" 2>/dev/null || true)"
    if [[ "$line" =~ ^([0-9]+)\ [0-9]+\ (busy|waiting|idle|unknown)\ (empty|draft)$ ]]; then
      if [[ -z "$first" ]]; then
        first="${BASH_REMATCH[1]}"
      elif [[ "${BASH_REMATCH[1]}" != "$first" ]]; then
        status="${BASH_REMATCH[2]}"
        box="${BASH_REMATCH[3]}"
        break
      fi
    fi
    sleep "$INSTRUCTION_MOD_WAIT_INTERVAL"
  done

  case "$status" in
    idle) ;;
    waiting)
      echo "承認プロンプトまたは選択フォームの表示中のため送りませんでした（答えるのはRemote Controlから行ってください）"
      return 1
      ;;
    busy)
      echo "セッションが処理中のため送りませんでした"
      return 1
      ;;
    unknown)
      echo "セッションの状態を確かめられないため送りませんでした"
      return 1
      ;;
    *)
      echo "入力欄の状態の更新が止まっているため送りませんでした"
      return 1
      ;;
  esac
  if [[ "$box" != "empty" ]]; then
    echo "入力欄に未送信の文字が残っているため送りませんでした"
    return 3
  fi
  return 0
}

# 段1: いま送ってよい状態か。送ってよければ0、そうでなければ理由を標準出力に出して1を返す。
#
# 状態と入力欄が空かは、Claude Codeのmodが書くファイルがあればそれで確かめる（#6846）。
#
# **`capture-pane`の内容を読むのはこの機能だけ。** #1217のセッション報告は「画面の内容は
# 読まない」で通しており、その線は維持する（読んだ内容で決めてよいのは「送ってよい／送らない」の
# 一方向だけで、内容から次に送るものを決めることはしない）。
#
# 第2引数は許可する状態イベント（`|`区切り。省略時は`Stop`だけ）。**広げてよいのは
# `working`まで**で、APIエラーで中断したセッションの自動再開（#1971）だけがそれを渡す。
# あちらは`Stop`フックが飛ばないまま止まるため`working`のまま残り、しかし転記の末尾が
# APIエラーであることを別途確かめてから来る。`permission_prompt`は**どの経路でも許可しない**
# （事故が起きたのはまさにこの状態）。
instruction_ready() {
  local session="$1" allowed="${2:-Stop}" event last_event pane input_line rest input_state_file

  # 1a. 状態ファイル（#1219・#1357）。**最後のイベントが`$allowed`に含まれるときだけ送る**
  # （既定は`Stop`だけ）。`permission_prompt`は承認プロンプト・`AskUserQuestion`の表示中で、
  # 事故が起きたのはまさにこの状態。`working`は作業中。
  # **記録が無いときも送らない**（判定材料が無い＝確かめられない）。
  if ! event="$(session_state_read_event "$session")" || [[ -z "$event" ]]; then
    echo "セッションの状態が記録されていないため送りませんでした（フックが動いていない可能性があります）"
    return 1
  fi
  last_event="${event##* }"
  if [[ "$last_event" == "permission_prompt" ]]; then
    echo "承認プロンプトまたは選択フォームの表示中のため送りませんでした（答えるのはRemote Controlから行ってください）"
    return 1
  fi
  if [[ ! "$last_event" =~ ^($allowed)$ ]]; then
    echo "セッションが作業中のため送りませんでした（最後のイベント: $last_event）"
    return 1
  fi

  # 1a'. modが状態を書いているセッションは、画面を読まずにそれで確かめる（#6846）。
  # 下の1b・1cは、ファイルが一度も作られていないセッション（導入前に起動した・modを読めない）用。
  if input_state_file="$(session_state_input_file "$session" 2>/dev/null)" && [[ -e "$input_state_file" ]]; then
    instruction_ready_by_mod "$input_state_file"
    return $?
  fi

  pane="$(tmux capture-pane -p -t "=$session:" 2>/dev/null || true)"
  if [[ -z "$pane" ]]; then
    echo "セッションの画面を読み取れなかったため送りませんでした"
    return 1
  fi

  # 1b. 処理中のヒントが出ていないこと。状態ファイルは最後のフックの時点までしか表さないため、
  # フックの間に走り出した処理はここで捕まえる。
  if printf '%s' "$pane" | tail -n "$INSTRUCTION_STATUS_LINES" | grep -qF "$INSTRUCTION_BUSY_HINT"; then
    echo "セッションが処理中のため送りませんでした"
    return 1
  fi

  # 1c. 入力欄が空であること。打ちかけの本文があると連結され、**前回の失敗で残った文字列も
  # ここで捕まる**（段3で止めたとき、こちらは追加のキーを送らずに残す）。
  input_line="$(instruction_input_line "$session")"
  if [[ -z "$input_line" ]]; then
    echo "入力欄が見つからなかったため送りませんでした（想定と違う画面が出ています）"
    return 1
  fi
  rest="${input_line#*"$INSTRUCTION_PROMPT_MARK"}"
  # **Claude Codeは空の入力欄をU+00A0（NO-BREAK SPACE）で埋める。** `[[:space:]]`はこれに
  # 当たらないため、先に落とさないと空の入力欄が「打ちかけあり」に見える（実測で確認）。
  rest="${rest//$'\u00a0'/}"
  if [[ -n "${rest//[[:space:]]/}" ]]; then
    echo "入力欄に未送信の文字が残っているため送りませんでした"
    # **3は「入力欄の未送信入力だけが理由」**（#4383）。ここまでの状態確認（作業中・承認
    # プロンプト・状態不明）はすべて通っているので、確認付きの退避に進んでよい唯一の返り値
    return 3
  fi

  return 0
}

# 入力欄の未送信入力を、**完全に取得できると確かめられた場合だけ**標準出力へ返す（#4383）。
# 返せなければ理由を標準出力に出して1を返す（このとき入力欄には一切触れない）。
#
# 画面（`capture-pane`）から読み戻す以上、内容の正しさを保証できる形は限られる。次の全部を
# 満たすときだけ「完全」とみなし、満たさなければ消さない側へ倒す。
#   - 入力欄が1行で、直下が枠線である（折り返し・複数行は、改行と折り返しを見分けられない）
#   - カーソル位置が、読み取った文字列の表示幅（全角は2桁）の末尾と一致する
#     （末尾の空白・読み取れない文字・カーソルが途中にある状態を弾く）
instruction_capture_input() {
  local session="$1" pane line_no input_line rest next_line cursor_x width_expected
  pane="$(tmux capture-pane -p -J -t "=$session:" 2>/dev/null || true)"
  [[ -n "$pane" ]] || { echo "画面を読み取れませんでした"; return 1; }

  line_no="$(printf '%s\n' "$pane" | grep -nF "$INSTRUCTION_PROMPT_MARK" | tail -1 | cut -d: -f1)"
  [[ -n "$line_no" ]] || { echo "入力欄が見つかりませんでした"; return 1; }
  input_line="$(printf '%s\n' "$pane" | sed -n "${line_no}p")"
  next_line="$(printf '%s\n' "$pane" | sed -n "$((line_no + 1))p")"
  # 直下が枠線（`─`か`╰`で始まる）でなければ、複数行または折り返しとして扱う
  if [[ "$next_line" != "─"* && "$next_line" != "╰"* && "$next_line" != "└"* ]]; then
    echo "入力が複数行または折り返しを含み、完全に取得できないため退避できません"
    return 1
  fi

  rest="${input_line#*"$INSTRUCTION_PROMPT_MARK"}"
  rest="${rest//$'\u00a0'/ }"
  rest="${rest# }"
  # 行末に枠の縦線が付く画面もあるため、末尾の`│`と空白は枠として落とす
  rest="${rest%%[[:space:]]│}"
  [[ -n "${rest//[[:space:]]/}" ]] || { echo "入力欄が空です"; return 1; }

  cursor_x="$(tmux display-message -p -t "=$session:" '#{cursor_x}' 2>/dev/null || true)"
  [[ "$cursor_x" =~ ^[0-9]+$ ]] || { echo "カーソル位置を取得できず、完全に取得できないため退避できません"; return 1; }
  width_expected="$(INPUT_TEXT="$rest" INPUT_PREFIX="${input_line%%"$INSTRUCTION_PROMPT_MARK"*}$INSTRUCTION_PROMPT_MARK " python3 -I -c '
import os, unicodedata
def w(t):
    return sum(2 if unicodedata.east_asian_width(c) in "WF" else (0 if unicodedata.combining(c) else 1) for c in t)
print(w(os.environ["INPUT_PREFIX"]) + w(os.environ["INPUT_TEXT"]))
' 2>/dev/null || true)"
  if [[ ! "$width_expected" =~ ^[0-9]+$ || "$width_expected" != "$cursor_x" ]]; then
    echo "カーソル位置と入力の長さが一致せず、完全に取得できないため退避できません（末尾の空白や特殊な文字を含む可能性があります）"
    return 1
  fi

  printf '%s' "$rest"
  return 0
}

# 未送信入力を退避し、入力欄を空にする（#4383）。**呼ぶのは`instruction_ready`が3を返した
# （＝状態確認を通り、未送信入力だけが理由）ときだけ。** 成功なら0。失敗時は理由を標準出力へ
# 出して1を返し、**退避の保存に成功するまでは入力欄に1キーも送らない。**
#
# 手順: 取得（1回目）→ 状態の再確認と取得（2回目・内容が一致）→ 保存（issue-deckの応答を確認）
# → 消去（`C-e`で行末へ→`C-u`で行頭まで削除）→ 空になったことの確認。
# 本文はどのログにも出さない（件数だけ）。
stash_and_clear_input() {
  local job_id="$1" session="$2" first second reason payload status=0
  if ! first="$(instruction_capture_input "$session")"; then
    echo "$first"
    return 1
  fi
  # 確認画面を開いた後の編集・別端末の操作・状態の変化を拾うため、実行直前にもう一度確かめる
  instruction_ready "$session" >/dev/null || status=$?
  if [[ "$status" -ne 3 ]]; then
    echo "退避の直前にセッションの状態が変わったため、何も変更せず中止しました。再確認してください"
    return 1
  fi
  if ! second="$(instruction_capture_input "$session")" || [[ "$second" != "$first" ]]; then
    echo "退避の直前に入力欄の内容が変わったため、何も変更せず中止しました。再確認してください"
    return 1
  fi

  payload="$(jq -nc --arg jobId "$job_id" --arg host "$HOST_NAME" --arg session "$session" --arg content "$first" \
    '{jobId: $jobId, host: $host, tmuxSessionName: $session, content: $content}')"
  if ! api_call POST /api/dispatch/input-stash "$payload"; then
    echo "退避を保存できません（応答 ${API_RESPONSE_STATUS:-000}）。入力欄は消していません"
    return 1
  fi

  if ! tmux send-keys -t "=$session:" C-e C-u 2>/dev/null; then
    echo "退避は保存しましたが、入力欄の消去キーを送れませんでした。IssueDeckで退避内容を確認し、入力欄を確認してください"
    return 1
  fi
  sleep 0.3
  status=0
  instruction_ready "$session" >/dev/null || status=$?
  if [[ "$status" -ne 0 ]]; then
    echo "退避は保存しましたが、入力欄を空にできたことを確認できませんでした。指示は送っていません。IssueDeckで退避内容を確認してください"
    return 1
  fi
  echo "退避しました（${#first}文字）"
  return 0
}

# 段3: 送った本文が入力欄に現れたか。現れれば0。
instruction_reflected() {
  local session="$1" body="$2" prefix attempt input_line
  prefix="${body:0:$INSTRUCTION_VERIFY_PREFIX_CHARS}"
  for ((attempt = 0; attempt < INSTRUCTION_VERIFY_ATTEMPTS; attempt++)); do
    input_line="$(instruction_input_line "$session")"
    if [[ -n "$input_line" && "$input_line" == *"$prefix"* ]]; then
      return 0
    fi
    sleep "$INSTRUCTION_VERIFY_INTERVAL"
  done
  return 1
}

# Codexのセッションへ`codex queue`で送る（#2519）。**3段階プロトコルは通さない。**
#
# あのプロトコルは「`send-keys`でTUIの入力欄へ打ち込む」ことの危うさ（選択フォームの表示中に
# 送ると勝手に回答済みになる）を抑えるためのもので、`codex queue`はキー入力を経由しない。
# したがって画面（`capture-pane`）も状態ファイルも読まない——処理中でも積めるし、届くのは
# 次のターンの頭になる（#2510の実機検証）。
#
# 返り値は`deliver_session_instruction`と同じ規約（0=送った / 1=見送り / 2=送れなかった）。
deliver_codex_instruction() {
  local session="$1" body="$2" thread
  thread="$(session_state_read_codex_thread "$session" 2>/dev/null || true)"
  codex_queue_send "$thread" "$body"
}

# 追加指示を1件送る。**このプロトコルの全体がここに閉じている。**
#
# **ジョブに依らない**（#1971でAPIエラーからの自動再開も同じ経路を
# 通すため切り出した）。第3引数は`instruction_ready`へ渡す「許可する状態イベント」。
#
# 返り値: 0=送った / 1=見送り（安全機構が正常に止めた）/ 2=送れなかった（異常）
# 1・2のときは理由を標準出力へ1行で返す。**呼び出し元が報告の形（ジョブ／ログ）を決める。**
deliver_session_instruction() {
  local session="$1" body="$2" allowed="${3:-Stop}" stash="${4:-false}" reason ready_status=0

  if [[ -z "$body" ]]; then
    echo "追加指示の本文が空です"
    return 2
  fi
  # 受け口（`parseSessionInstruction`）と同じ検証を重ねる。**ここが最後に端末へ渡す場所**なので、
  # issue-deck側で検証済みでも改めて確かめる（多層防御。セッション名の突き合わせと同じ立場）。
  if [[ "$body" == *$'\n'* || "$body" =~ [[:cntrl:]] ]]; then
    echo "追加指示の本文に改行または制御文字が含まれています"
    return 2
  fi
  if ((${#body} > 500)); then
    echo "追加指示の本文が長すぎます（${#body}文字）"
    return 2
  fi

  # **エージェントで送り方が分かれる**（#2519）。本文の検証まではどちらも同じで、
  # ここから先だけが違う。判定材料はランチャーが記述子へ書いた`agent`だけ。
  # **知らない種別には送らない**（#5728）。下の3段階プロトコルはClaude Codeの画面を読む前提
  local agent_kind
  agent_kind="$(session_state_agent_kind "$session")"
  case "$agent_kind" in
    codex)
      deliver_codex_instruction "$session" "$body"
      return $?
      ;;
    claude) ;;
    *)
      echo "このセッションのエージェントには追加指示の送り方がありません: $agent_kind"
      return 2
      ;;
  esac

  # 段1: 状態確認
  reason="$(instruction_ready "$session" "$allowed")" || ready_status=$?
  if [[ "$ready_status" -eq 3 && "$stash" == "true" ]]; then
    # 確認ダイアログを通した「退避して送信」（#4383）。状態確認は通っていて、未送信入力だけが
    # 理由のときに限る。退避・消去に失敗したら、入力は残したまま指示も送らない
    if ! reason="$(stash_and_clear_input "$STASH_JOB_ID" "$session")"; then
      echo "$reason"
      return 1
    fi
    STASH_NOTE="$reason"
    ready_status=0
  fi
  if [[ "$ready_status" -ne 0 ]]; then
    # **失敗ではなく見送り。** 安全機構が正常に働いた結果で、何も壊れていない（#1229と同じ扱い）。
    echo "$reason"
    return 1
  fi

  # 段2: 本文のみ送出（Enterは送らない）。`-l`はリテラル送出で、`--`以降を値として扱わせる
  # （`-l`が無いと`Enter`のようなキー名として解釈されうる）。
  if ! tmux send-keys -t "=$session:" -l -- "$body" 2>/dev/null; then
    echo "追加指示の本文を送れませんでした: $session"
    return 2
  fi

  # 段3: 反映の再確認。**ここで止まったら追加のキーは一切送らない。** 本文がどこへ入ったのか
  # 分からない状態で消しにいく（`C-u`など）のは、事故の元をもう1つ増やすことになる。
  if ! instruction_reflected "$session" "$body"; then
    echo "本文が入力欄に反映されたことを確認できなかったため、Enterを送っていません。入力欄に文字が残っている可能性があります（tmux attach -t $session で確認してください）"
    return 2
  fi

  # 段4: 確定キーを別送
  if ! tmux send-keys -t "=$session:" Enter 2>/dev/null; then
    echo "本文は入力欄に入りましたが、確定キーを送れませんでした（tmux attach -t $session で確認してください）"
    return 2
  fi

  return 0
}

# 画面から積まれた追加指示（`INSTRUCTION`）を1件送り、結果をジョブとして報告する。
#
# 第4引数は「停滞からの復旧か」（#2886）。`true`のときだけ許可する状態イベントに`working`を
# 足す。**APIエラーで中断したセッションは`Stop`が飛ばないまま`working`で止まる**ため、
# 既定のままでは、いちばん困る原因に対してだけ画面のボタンが毎回見送られる。広げる根拠は
# 自動再開（#1971）と同じで、そちらが転記の末尾で中断を確かめてから来るのに対し、こちらは
# **issue-deckが停滞と判定した状態で人がボタンを押した**ことを確かめてから来る
# （受け口`POST /api/dispatch/session-recovery`が本文と停滞をサーバー側で検証する）。
# **`permission_prompt`はここでも許可しない**（事故が起きたのはまさにこの状態）。
send_session_instruction() {
  local job_id="$1" session="$2" body="$3" recovery="${4:-false}" stash="${5:-false}" message status=0 allowed="Stop"

  [[ "$recovery" == "true" ]] && allowed='Stop|working'

  # 退避の対象ジョブ・結果の注記は、サブシェル越しに渡せないためここで一時ファイルを介さず
  # 同じシェルの変数で受ける（`$(...)`ではなく出力ファイルへ受ける）
  STASH_JOB_ID="$job_id"
  STASH_NOTE=""
  local out_file
  out_file="$(mktemp)"
  deliver_session_instruction "$session" "$body" "$allowed" "$stash" >"$out_file" || status=$?
  message="$(cat "$out_file")"
  rm -f "$out_file"
  case "$status" in
    0)
      if [[ -n "$STASH_NOTE" ]]; then
        report_job "$job_id" succeeded "未送信の入力を退避し（$STASH_NOTE）、追加指示を送りました: $session" "$session"
      else
        report_job "$job_id" succeeded "追加指示を送りました: $session" "$session"
      fi
      ;;
    1)
      # 理由はジョブの`message`として画面に出るので、送り直すかどうかは人が判断できる。
      # **前置き（「追加指示を見送りました」）は付けない**（#1228のG1レビュー）。画面は
      # 状態ラベルとして既に「送信を見送りました」を出すため（`dispatch-job.ts`の
      # `SKIPPED`）、`message`側にも付けると同じことを2回言う表示になる。ログでは直前の
      # 「ジョブ <id>: <repo> #<番号>（INSTRUCTION）」の行が文脈を持っている。
      report_job "$job_id" skipped "$message" "$session"
      ;;
    *)
      report_job "$job_id" failed "$message" "$session"
      ;;
  esac
  return 0
}

# --- APIエラーで中断したセッションの自動再開（#1971）-----------------------------
# Claude Codeがサーバー側の一時エラー（529 Overloaded など）を再試行しきると、そのturnは
# `API Error: 529 Overloaded. ...` の表示で打ち切られ、**`Stop`フックが飛ばないまま**入力欄へ
# 戻る。誰にも通知されず、状態ファイルは`working`のまま止まり、回収も追加指示も効かない。
# 2026-08-18には6セッションが5時間半それで止まっていた（`lib/session-resume.sh`の冒頭を参照）。
#
# **ここはCLAUDE.md「監視・計画レビューを行う実行体の禁止事項」の3つ目の例外**にあたる。
# 事故（選択フォームの表示中に本文＋Enterを送り、勝手に回答済みになった）を再発させないため、
# 次の3つを同時に満たす形でだけ開けている。
#
#   1. 送る本文は固定（`SESSION_RESUME_BODY`）。**状況を読んで返事を組み立てない**
#   2. 送る経路は人が押したときと同じ3段階プロトコル（`deliver_session_instruction`）。
#      承認プロンプト・選択フォームの表示中、処理中、入力欄に打ちかけがある場合は送らない
#   3. 送ってよいのは、**転記の末尾がAPIエラーである**ことを確かめられたセッションだけ
#
# 上限（既定3回）を使い切ったら送るのをやめ、issue-deckへ1度だけ引き上げて人へ渡す。

# 中断したセッションをissue-deckへ引き上げる（#1971・#2655）。**報告先と組み立てを持つのは
# `session-notify.sh`1箇所**なので、pollerは合成したフックJSONを渡すだけにする。
# `session_id`を載せるのは、向こうがRemote ControlのURLを引くのに使うため。
#
# 引き上げの中身はIssueコメント＋`00.check-user`＋`01.check-blocked`（#2280。以前はSignalyへの
# 通知だった）。異常終了（`escalateFailedSession`）と同じ形で、issue-deckのPush通知が人へ届ける。
#
# `reason`は引き上げの原因（省略時`api_error`。#2655で`tool_call_stall`を追加）。
# issue-deck側（`session-escalation.ts`）がこれでIssueコメントの文言を出し分ける。
notify_session_interrupted() {
  local session="$1" repo_name="$2" issue_number="$3" full_name="$4" detail="$5" reason="${6:-api_error}"
  local session_id hook_json
  [[ -x "$NOTIFY_SCRIPT" ]] || return 0
  # 知らない種別はsessionIdの引き方が分からないので、空のまま引き上げだけ行う
  case "$(session_state_agent_kind "$session")" in
    codex) session_id="$(session_state_read_codex_thread "$session" 2>/dev/null || true)" ;;
    claude) session_id="$(session_transcript_record_field "$session" sessionId 2>/dev/null || true)" ;;
    *) session_id="" ;;
  esac
  hook_json="$(jq -nc --arg id "$session_id" --arg detail "$detail" --arg reason "$reason" \
    '{hook_event_name: "SessionInterrupted", session_id: $id, interrupt_detail: $detail, interrupt_reason: $reason}')" || return 0
  printf '%s' "$hook_json" |
    SESSION_NOTIFY_TMUX_SESSION="$session" "$NOTIFY_SCRIPT" "$issue_number" "$repo_name" "$full_name" ||
    true
  return 0
}

resume_interrupted_sessions() {
  local session_name repo_name issue_number full_name message status attempts

  [[ "${SESSION_RESUME_ENABLED:-1}" != "0" ]] || return 0

  while IFS= read -r session_name; do
    [[ -n "$session_name" ]] || continue
    # 実装セッションだけを対象にする。計画レビュー・コードレビューはフックの状態ファイルを持たず
    # （名前が`-issue-`の規約から外れている）、段1で必ず弾かれる。
    [[ "$session_name" =~ ^(.+)-issue-([1-9][0-9]*)$ ]] || continue
    repo_name="${BASH_REMATCH[1]}"
    issue_number="${BASH_REMATCH[2]}"

    if ! session_resume_interrupted "$session_name"; then
      # **回復を確かめられたときだけ消す**（#6676）。次に別の理由で止まったときに前回の回数を
      # 引きずらないためだが、送った直後も「中断していない」になるので、それでは消さない。
      if session_resume_recovered "$session_name"; then
        session_state_clear_resume "$session_name"
      fi
      continue
    fi

    # 利用枠の上限は、枠が戻るまで送らず・数えず・知らせない（#6676）。
    session_resume_waiting_for_limit "$session_name" && continue

    if session_resume_exhausted "$session_name"; then
      session_resume_notified "$session_name" && continue
      full_name="$(resolve_session_repository "$session_name" "$repo_name" || true)"
      echo "APIエラーからの自動再開をあきらめました（上限 ${SESSION_RESUME_MAX_ATTEMPTS} 回）: $session_name"
      notify_session_interrupted "$session_name" "$repo_name" "$issue_number" "${full_name:-}" \
        "自動再開を${SESSION_RESUME_MAX_ATTEMPTS}回試しましたが再開できませんでした。"
      session_resume_record_notified "$session_name"
      continue
    fi

    session_resume_due "$session_name" || continue

    if [[ "$DRY_RUN" -eq 1 ]]; then
      echo "--dry-run のため再開しません（APIエラーで中断: $session_name）"
      continue
    fi

    # **許可する状態イベントに`working`を足すのはここだけ。** 中断したセッションは`Stop`が
    # 飛ばないまま`working`で止まっているため、既定のままでは自分の中断を直せない。
    status=0
    message="$(deliver_session_instruction "$session_name" "$SESSION_RESUME_BODY" 'Stop|working')" || status=$?
    session_resume_record_attempt "$session_name"
    attempts="$(session_resume_read_state "$session_name" | awk '{print $2}')"
    case "$status" in
      0) echo "APIエラーで中断していたため再開しました（${attempts}/${SESSION_RESUME_MAX_ATTEMPTS}回目）: $session_name" ;;
      1) echo "APIエラーで中断していますが再開を見送りました: $session_name: $message" ;;
      *) echo "APIエラーで中断していますが再開できませんでした: $session_name: $message" ;;
    esac
  done < <(tmux list-sessions -F '#{session_name}' 2>/dev/null || true)
  return 0
}

# --- Claude Codeのログイン切れ（#5320）------------------------------------------------
# 判定は`lib/login-expiry.sh`。**新しいセッションの起動を見送り（`LOGIN_EXPIRY_MESSAGE`）、
# ホストごとに1回だけ**、最初に止まったセッションのIssueへ引き上げる（Issueコメント＋
# `00.check-user`＋`01.check-blocked`。issue-deckのPush通知が人へ届く）。止まっている
# セッションの一覧は`detail`へ添える。固定文面の自動再開は送らない（`session-resume.sh`が除外）。
#
# **ログインが直ったら（`/login`で資格情報が書き直されたら）**、止まったままのセッションは
# 数えなくなりホールドが解ける。見送っていた起動ジョブはQUEUEDのまま残っており、そのまま流れる。
# 復旧後に止まっていたセッションへ自動で送ることはしない（`/login`は人の操作で、続けるかどうかも
# 人が決める。画面の停滞パネルのボタンから固定の1行を送れる）。
LOGIN_EXPIRY_MESSAGE=""
check_login_expiry() {
  local first repo_name issue_number full_name detail count
  LOGIN_EXPIRY_MESSAGE=""
  login_expiry_scan < <(tmux list-sessions -F '#{session_name}' 2>/dev/null || true)
  count="${#LOGIN_EXPIRED_SESSIONS[@]}"
  if [[ "$count" -eq 0 ]]; then
    # 直った（または止まっているものが無くなった）。次に切れたときにまた1回通知できるよう印を消す
    if login_expiry_notified; then
      echo "Claude Codeのログイン切れの検知が解けました。新しいセッションの起動を再開します。"
      [[ "$DRY_RUN" -eq 1 ]] || login_expiry_clear
    fi
    return 0
  fi

  LOGIN_EXPIRY_MESSAGE="DeskMiniのClaude Codeのログインが切れているため、起動ジョブは取りに行きません（止まっているセッション ${count} 本。DeskMiniで /login してください）。"
  login_expiry_notified && return 0
  [[ "$DRY_RUN" -eq 0 ]] || return 0

  first="${LOGIN_EXPIRED_SESSIONS[0]}"
  [[ "$first" =~ ^(.+)-issue-([1-9][0-9]*)$ ]] || return 0
  repo_name="${BASH_REMATCH[1]}"
  issue_number="${BASH_REMATCH[2]}"
  full_name="$(resolve_session_repository "$first" "$repo_name" || true)"
  detail="DeskMiniで\`/login\`してください。ログインが切れている間は新しいセッションの起動を見送ります。止まっているセッション（${count}本）: $(printf '%s, ' "${LOGIN_EXPIRED_SESSIONS[@]:0:10}" | sed 's/, $//')"
  echo "$LOGIN_EXPIRY_MESSAGE"
  notify_session_interrupted "$first" "$repo_name" "$issue_number" "${full_name:-}" "$detail" login_expired
  login_expiry_record_notified
  return 0
}

# --- ツール呼び出しが実行されないまま止まったセッションの自動復旧（#2655・#2896）--------
# 判定は`lib/session-tool-call-stall.sh`。**固定文面を上限（既定2回）まで自動で送り、それでも
# 直らなければissue-deckへ1度だけ引き上げる**——APIエラー再開（#1971）とまったく同じ形で、
# 違うのは送る本文と検知の条件だけ。
#
# #2655では自動再送信を行わない設計にしていた。根拠は「進めて」という**曖昧な**再送信で復旧
# しなかった実例（research-desk#41）だが、#2896でその後の実測を取り直したところ、いま使って
# いる固定文面（呼ばれていないことを事実として明言するもの）は29セッション中27セッションで
# 復旧させていた。一方、人が画面のボタンを押すまでの放置時間は中央値12分・最長5時間だった。
#
# **CLAUDE.md「監視・計画レビューを行う実行体の禁止事項」の例外として開けてよい形**は
# `resume_interrupted_sessions`と同じ3条件で、ここでも同時に満たしている。
#
#   1. 送る本文は固定（`SESSION_TOOL_CALL_STALL_BODY`）。**状況を読んで返事を組み立てない**
#   2. 送る経路は人が押したときと同じ3段階プロトコル（`deliver_session_instruction`）。
#      承認プロンプト・選択フォームの表示中、処理中、入力欄に打ちかけがある場合は送らない
#   3. 送ってよいのは、**転記の末尾がツール呼び出し風のテキストである**ことを確かめられた
#      セッションだけ

recover_tool_call_stalled_sessions() {
  local session_name repo_name issue_number full_name message status attempts

  [[ "${SESSION_TOOL_CALL_STALL_ENABLED:-1}" != "0" ]] || return 0

  while IFS= read -r session_name; do
    [[ -n "$session_name" ]] || continue
    # 実装セッションだけを対象にする（`resume_interrupted_sessions`と同じ絞り込み）。
    [[ "$session_name" =~ ^(.+)-issue-([1-9][0-9]*)$ ]] || continue
    repo_name="${BASH_REMATCH[1]}"
    issue_number="${BASH_REMATCH[2]}"

    if ! session_tool_call_stall_detected "$session_name"; then
      # 次に同じ現象で止まったときに前回の回数・「もう通知済み」を引きずらないよう消す。
      # **ただし消してよいのは、送ったあと実際にツールが呼ばれたときだけ**（#2896）。
      # 送出そのものが転記のmtimeを更新するため、「検知しなくなったら消す」にすると回数が
      # 毎回0へ戻り、上限が一度も効かない（`session_tool_call_stall_recovered`の説明）。
      session_tool_call_stall_recovered "$session_name" &&
        session_state_clear_tool_call_stall "$session_name"
      continue
    fi

    if session_tool_call_stall_exhausted "$session_name"; then
      session_tool_call_stall_notified "$session_name" && continue
      full_name="$(resolve_session_repository "$session_name" "$repo_name" || true)"
      echo "ツール呼び出しの再送信をあきらめました（上限 ${SESSION_TOOL_CALL_STALL_MAX_ATTEMPTS} 回）: $session_name"
      notify_session_interrupted "$session_name" "$repo_name" "$issue_number" "${full_name:-}" \
        "直前の応答でツールを呼び出そうとした形跡がありますが、実際には呼び出されていません。自動で${SESSION_TOOL_CALL_STALL_MAX_ATTEMPTS}回送り直しましたが復帰しませんでした。" \
        "tool_call_stall"
      session_tool_call_stall_record_notified "$session_name"
      continue
    fi

    session_tool_call_stall_due "$session_name" || continue

    if [[ "$DRY_RUN" -eq 1 ]]; then
      echo "--dry-run のため送り直しません（ツール呼び出しが実行されないまま停滞: $session_name）"
      continue
    fi

    # **許可する状態イベントは画面の停滞パネルと同じ`Stop|working`**（`send_session_instruction`が
    # `recovery=true`で渡すもの）。この現象では`Stop`が正常に発火しているので既定のままでも
    # たいてい通るが、**自動の送出を人が押したときより厳しくすると「ボタンなら送れるのに自動
    # では毎回見送られる」状態になる**。停滞していること自体は転記の末尾で確かめている。
    status=0
    message="$(deliver_session_instruction "$session_name" "$SESSION_TOOL_CALL_STALL_BODY" 'Stop|working')" || status=$?
    session_tool_call_stall_record_attempt "$session_name"
    attempts="$(session_tool_call_stall_read_state "$session_name" | awk '{print $2}')"
    case "$status" in
      0) echo "ツール呼び出しが実行されていなかったため送り直しました（${attempts}/${SESSION_TOOL_CALL_STALL_MAX_ATTEMPTS}回目）: $session_name" ;;
      1) echo "ツール呼び出しが実行されていませんが送り直しを見送りました: $session_name: $message" ;;
      *) echo "ツール呼び出しが実行されていませんが送り直せませんでした: $session_name: $message" ;;
    esac
  done < <(tmux list-sessions -F '#{session_name}' 2>/dev/null || true)
  return 0
}

# --- Codexのターンが閉じないまま止まったセッションの自動復旧（#3174）-----------------
# 判定は`lib/session-codex-turn-stall.sh`。**固定文面を上限（既定3回）まで自動で送り、それでも
# 直らなければissue-deckへ1度だけ引き上げる**——APIエラー再開（#1971）とまったく同じ形で、
# 違うのは送る本文と検知の条件だけ。
#
# Codexの転記はターンの開始（`task_started`）と終了（`task_complete`・`turn_aborted`）を必ず
# 書くが、**開始だけ書かれて閉じないまま更新が止まる**ことがある。APIエラー（#3178で拾える
# ようにした`task_complete.error`）とは条件が排他で、あちらはターンが閉じている前提。
#
# **`send-keys`を使わないので、gates.mdの例外を新しく開けていない。**
# `deliver_session_instruction`がエージェント種別を見て`codex queue`へ振る（#2519）。
# それでも、APIエラー再開と同じ3条件は満たしている。
#
#   1. 送る本文は固定（`SESSION_CODEX_TURN_STALL_BODY`）。**状況を読んで返事を組み立てない**
#   2. 送る経路は人が「追加指示」を押したときと同じもの
#   3. 送ってよいのは、**転記のターンが閉じていない**ことを確かめられたセッションだけ

recover_codex_turn_stalled_sessions() {
  local session_name repo_name issue_number full_name message status attempts

  [[ "${SESSION_CODEX_TURN_STALL_ENABLED:-1}" != "0" ]] || return 0

  while IFS= read -r session_name; do
    [[ -n "$session_name" ]] || continue
    # 実装セッションだけを対象にする（`resume_interrupted_sessions`と同じ絞り込み）。
    [[ "$session_name" =~ ^(.+)-issue-([1-9][0-9]*)$ ]] || continue
    repo_name="${BASH_REMATCH[1]}"
    issue_number="${BASH_REMATCH[2]}"

    if ! session_codex_turn_stall_detected "$session_name"; then
      # 次に同じ形で止まったときに前回の回数・「もう通知済み」を引きずらないよう消す。
      # **消す条件は「ターンが閉じたこと」だけ**（`session_codex_turn_stall_settled`）。
      # 検知には停滞時間が入っているため、「検知しなくなったら消す」にすると送った直後に
      # 回数が0へ戻り、上限が一度も効かない（#2896で解いたのと同じ穴）。
      session_codex_turn_stall_settled "$session_name" &&
        session_state_clear_codex_turn_stall "$session_name"
      continue
    fi

    if session_codex_turn_stall_exhausted "$session_name"; then
      session_codex_turn_stall_notified "$session_name" && continue
      full_name="$(resolve_session_repository "$session_name" "$repo_name" || true)"
      echo "Codexのターン停滞からの自動再開をあきらめました（上限 ${SESSION_CODEX_TURN_STALL_MAX_ATTEMPTS} 回）: $session_name"
      notify_session_interrupted "$session_name" "$repo_name" "$issue_number" "${full_name:-}" \
        "直前のターンが完了しないまま止まっています。自動で${SESSION_CODEX_TURN_STALL_MAX_ATTEMPTS}回送り直しましたが復帰しませんでした。" \
        "turn_stall"
      session_codex_turn_stall_record_notified "$session_name"
      continue
    fi

    session_codex_turn_stall_due "$session_name" || continue

    if [[ "$DRY_RUN" -eq 1 ]]; then
      echo "--dry-run のため送り直しません（Codexのターンが閉じないまま停滞: $session_name）"
      continue
    fi

    # 第3引数（許可する状態イベント）は`codex queue`の経路では読まれないが、**既定のままに
    # しない**。エージェント種別の判定が外れてClaude Code側の3段階プロトコルへ落ちたときに、
    # 「止まっているのに`working`だから見送る」にならないようにしておく（APIエラー再開と同じ）。
    status=0
    message="$(deliver_session_instruction "$session_name" "$SESSION_CODEX_TURN_STALL_BODY" 'Stop|working')" || status=$?
    session_codex_turn_stall_record_attempt "$session_name"
    attempts="$(session_codex_turn_stall_read_state "$session_name" | awk '{print $2}')"
    case "$status" in
      0) echo "Codexのターンが閉じないまま停滞していたため送り直しました（${attempts}/${SESSION_CODEX_TURN_STALL_MAX_ATTEMPTS}回目）: $session_name" ;;
      1) echo "Codexのターンが閉じないまま停滞していますが送り直しを見送りました: $session_name: $message" ;;
      *) echo "Codexのターンが閉じないまま停滞していますが送り直せませんでした: $session_name: $message" ;;
    esac
  done < <(tmux list-sessions -F '#{session_name}' 2>/dev/null || true)
  return 0
}

# --- セッションの操作（#1332・#1012）--------------------------------------------
# 画面から積まれた「停止」「閉じる」「追加指示」を実行する。
#
# **サーバーから届いたセッション名をtmuxへ渡さない。** 名前はジョブの owner/repo/Issue番号から
# こちら側で組み立て直し（起動時の重複ガードと同じ式）、届いた名前とは**照合にだけ**使う。
# ここを緩めると、共有シークレットを持つ相手が任意のtmuxターゲットを指定できる経路になる。
#
# 停止・終了で実行するのは決め打ちの2つだけで、送るキーも固定の`C-c`のみ。
# **文字列を送るのは`INSTRUCTION`だけ**で、そちらは上の3段階プロトコルを通す
# （docs/multi-agent/gates.md。選択フォームへ本文＋Enterを送って勝手に回答させた事故がある）。
run_control_job() {
  local job_id="$1" kind="$2" repo="$3" issue_number="$4" requested_session="$5"
  local instruction="${6:-}"
  # 停滞からの復旧か（#2886）。`INSTRUCTION`のときだけ意味がある
  local recovery="${7:-false}"
  # 未送信入力を確認付きで退避してから送るか（#4383）
  local stash_input="${8:-false}"
  local session action reason

  session="$(expected_session_name "$repo" "$issue_number")"

  # 組み立てた名前そのものも確かめる（リポジトリ名が空などで壊れた形になっていないか）。
  if [[ ! "$session" =~ ^[A-Za-z0-9_-]+-issue-[1-9][0-9]*$ ]]; then
    report_job "$job_id" failed "セッション名を組み立てられませんでした: $session"
    return 0
  fi
  # 画面が指したセッションと、こちらが導出したセッションが一致しない場合は実行しない。
  if [[ -n "$requested_session" && "$requested_session" != "$session" ]]; then
    report_job "$job_id" failed \
      "指定されたセッション名が一致しません（指定: $requested_session / 対象: $session）"
    return 0
  fi

  if ! tmux has-session -t "=$session" 2>/dev/null; then
    # **失敗ではなく見送り。** 止めたかったものが既に無いだけで、何も壊れていない（#1229と同じ扱い）
    report_job "$job_id" skipped "対象のtmuxセッションがありません: $session" "$session"
    return 0
  fi

  if [[ "$DRY_RUN" -eq 1 ]]; then
    echo "  --dry-run のため実行しません（$kind → $session）"
    # 追加指示は「いま送ってよい状態か」の判定こそが要なので、そこだけは確認して見せる
    # （送出はしない）。手元で判定を確かめるときの唯一の手段になる。
    #
    # **Codexのセッションには3段階プロトコルが無い**（#2519）ので、代わりに宛先が分かって
    # いるかを見せる。ここで`instruction_ready`を呼ぶと、送り方と関係の無い理由が出る。
    if [[ "$kind" == "INSTRUCTION" ]]; then
      local agent_kind
      agent_kind="$(session_state_agent_kind "$session")"
      case "$agent_kind" in
        codex)
          if reason="$(session_state_read_codex_thread "$session" 2>/dev/null)"; then
            echo "  Codexのセッションです（codex queue の宛先: $reason）"
          else
            echo "  Codexのセッションですが、宛先（スレッドUUID）がまだ分かりません"
          fi
          ;;
        claude)
          if reason="$(instruction_ready "$session")"; then
            echo "  段1（状態確認）: 送ってよい状態です"
          else
            echo "  段1（状態確認）: $reason"
          fi
          ;;
        *) echo "  追加指示の送り方が無いエージェントです: $agent_kind" ;;
      esac
    fi
    return 0
  fi

  case "$kind" in
    INSTRUCTION)
      send_session_instruction "$job_id" "$session" "$instruction" "$recovery" "$stash_input"
      return 0
      ;;
    INTERRUPT)
      action="停止（C-c）"
      # **`send-keys`の`-t`はペインを指すため、末尾の`:`が要る**（`=$session`だけだと
      # `can't find pane` で失敗する。tmux 3.4で確認）。`=`は完全一致、`:`は「そのセッションの
      # 現在のウィンドウのアクティブなペイン」で、attachして押した場合と同じ宛先になる。
      if ! tmux send-keys -t "=$session:" C-c 2>/dev/null; then
        report_job "$job_id" failed "$action を送れませんでした: $session" "$session"
        return 0
      fi
      ;;
    KILL)
      action="セッションの終了"
      if ! tmux kill-session -t "=$session" 2>/dev/null; then
        report_job "$job_id" failed "$action に失敗しました: $session" "$session"
        return 0
      fi
      # 状態ファイルを残すと、次に同じ名前で立ったセッションが前回の`Stop`を引き継いだように
      # 見える（reap-sessions.shと同じ後始末）。
      session_state_remove "$session"
      # iOS事前検証が「同じPRのセッションが稼働中」で保留しているPRを、巡回の間隔（既定5分）を
      # 待たずに次の巡で見直させる（#4881）。保留の判定はtmuxを直接見ているので、閉じた事実は
      # 次の巡回でそのまま反映される
      request_ios_precheck_resweep
      ;;
    *)
      report_job "$job_id" failed "未知のジョブ種別です: $kind"
      return 0
      ;;
  esac

  report_job "$job_id" succeeded "$action を実行しました: $session" "$session"
  return 0
}

# 手作業の代行実行（#1828）。承認された1手順ぶんのコマンドを、このホストで実行する。
#
# **届いたコマンドをそのまま実行しない。** GitHubから手作業Issueの本文を読み直し、
#
#   1. `71.manual-step` ラベルが付いていること
#   2. 受け取ったコマンドが**その本文にそのまま含まれる**こと
#
# の2つを確かめてから実行する。issue-deck側（`enqueueManualStepJob`）も本文から抽出し直した
# ものだけをジョブに載せているので、**同じ照合を独立に2回行う**形になる。DBだけ、あるいは
# issue-deckだけを握られても、本文に無いコマンドはここで止まる。
#
# **実行そのものは別プロセスへ逃がす**（`run-manual-step.sh`）。サブPCの手作業で最も多いのが
# 「`git pull`してpollerを再起動する」で、pollerのcgroupの中で実行すると自分ごと殺されて
# 結果を返せない。`systemd-run --user --collect --unit=...`で別のcgroupへ出す。
# 画面のボタンを押す代わりに、pollerが自分でチェックアウトを更新して入れ替わる（#4118）。
#
# **`run_once`が完全に終わった後にだけ呼ぶ。** `exec`はプロセスごと入れ替わるため、claim・報告・
# セッション起動の途中で行うと、掴んだジョブの報告が届かないまま消える。
# 失敗は`AUTO_SELF_UPDATE_STATE_FILE`に残して`AUTO_SELF_UPDATE_RETRY_MINUTES`の間は繰り返さず、
# 理由は申告（`checkout.autoUpdate.error`）で画面へ出す。成功すれば記録を消して`exec`する
# （`run_self_update_job`と同じく、走っている実装セッションは落ちない。#1927）。
maybe_auto_self_update() {
  ((AUTO_SELF_UPDATE > 0)) || return 0
  [[ "$SHUTDOWN" -eq 0 ]] || return 0
  git -C "$CHECKOUT_DIR" rev-parse --is-inside-work-tree >/dev/null 2>&1 || return 0
  self_update_needed "$CHECKOUT_DIR" "$POLLER_STARTED_COMMIT" || return 0
  if self_update_in_backoff "$AUTO_SELF_UPDATE_STATE_FILE" "$AUTO_SELF_UPDATE_RETRY_MINUTES"; then
    return 0
  fi

  echo "チェックアウトの遅れ・再起動待ちを検知したため、自動で更新します（$CHECKOUT_DIR）..."
  local result before after
  if ! result="$(self_update_pull "$CHECKOUT_DIR")"; then
    echo "警告: 自動更新に失敗しました: $result" >&2
    mkdir -p "$(dirname "$AUTO_SELF_UPDATE_STATE_FILE")" 2>/dev/null || true
    printf '%s\n%s\n' "$(date +%s)" "$result" >"$AUTO_SELF_UPDATE_STATE_FILE" 2>/dev/null || true
    return 0
  fi
  read -r before after <<<"$result"
  rm -f "$AUTO_SELF_UPDATE_STATE_FILE" 2>/dev/null || true
  echo "$before → $after へ更新しました。新しいスクリプトへ入れ替えます（同じプロセスのまま）。"
  exec /usr/bin/env bash "${BASH_SOURCE[0]}" ${POLLER_ARGV[@]+"${POLLER_ARGV[@]}"}
}

# チェックアウトを最新へ追随させ、pollerを畳む（#1875）。
#
# **`ssh`して`git pull && systemctl restart`していた手作業**（#1858・#1867）の置き換え。
# 画面で押されたときの経路。**自動更新（#4118。`maybe_auto_self_update`）も同じ手順を踏む**
# （かつては「pollerが自分から`git pull`しない」設計で、人が押したときだけ動いた）。
#
# **報告してから終了する。** 自分で`systemctl --user restart`を打つと、報告が届く前にプロセスが
# 死んで、画面には「実行中」のまま残る。終了だけしてsystemdの`Restart=always`に拾わせれば、
# 結果を返したうえで新しい版で上がり直せる。
run_self_update_job() {
  local job_id="$1"

  echo "チェックアウトを更新します（$CHECKOUT_DIR）..."

  # **作業ツリーが汚れていたら触らない。** 手で試した変更を巻き込んで消しうるため、
  # 強制せずに人へ返す。止めるときは変更のあるファイル名を返し、取り込み先と同じ内容の
  # 変更だけなら捨てて続ける（#3588。判定は lib/self-update.sh）
  local result before after
  if ! result="$(self_update_pull "$CHECKOUT_DIR")"; then
    report_job "$job_id" failed "$result"
    return 0
  fi
  read -r before after <<<"$result"

  if [[ "$before" == "$after" ]]; then
    report_job "$job_id" succeeded "既に最新でした（$after）。再起動します。"
  else
    report_job "$job_id" succeeded "$before → $after へ更新しました。再起動します。"
  fi

  # **終了せず、`exec`で新しいスクリプトへ入れ替える**（#1927）。
  #
  # unitは既定の`KillMode=control-group`で、mainプロセスが終わるとsystemdは停止処理として
  # **cgroupの残り全員にSIGTERMを送る**。このcgroupにはpollerが起こしたtmuxサーバーと
  # 実装セッションが入っているため、`exit`で畳むと更新のたびに走っている実装セッションが
  # 全部落ちる（2026-08-18の`systemctl --user restart`では6本→0本になっている）。
  # 同じPIDのまま`exec`すればsystemdから見て何も起きておらず、停止処理も走らない。
  #
  # **入れ替えは、同じclaimで受け取った残りのジョブを処理し終えてから行う**（#4871）。ここで
  # `exec`すると、後ろに並んでいたジョブ（リモートセッションの終了など）が実行も報告もされないまま
  # 消え、`CLAIMED`のまま10分残る（画面は「終了中」のまま、その間に次の更新が来るとまた消える）。
  SELF_UPDATE_EXEC_PENDING=1
}

# `run_self_update_job`が保留した入れ替えを行う。**claimしたジョブを全部回した後にだけ呼ぶ**
exec_pending_self_update() {
  [[ "$SELF_UPDATE_EXEC_PENDING" -eq 1 ]] || return 0
  # `--once`は1巡で終わる実行なので入れ替えない（次に起動したときに新しい版で動く）
  if [[ "$ONCE" -eq 1 ]]; then
    SELF_UPDATE_EXEC_PENDING=0
    echo "1巡だけの実行のため、新しいスクリプトへの入れ替えは次の起動に任せます。"
    return 0
  fi
  echo "更新を反映するため、新しいスクリプトへ入れ替えます（同じプロセスのまま）。"
  exec /usr/bin/env bash "${BASH_SOURCE[0]}" ${POLLER_ARGV[@]+"${POLLER_ARGV[@]}"}
}

# ホストごと再起動する（#2496）。
#
# **`run_self_update_job`とは別物。** あちらが畳むのはこのプロセスだけで、`exec`で入れ替わる
# ため走っているセッションは残る（#1927）。こちらはOSごと落ちるので、tmuxのセッションは全部
# 消えて会話も戻らない。
#
# **セッションが0本であることをここで数え直す。** issue-deckが見ているのは最大30秒古い申告で、
# 押してから届くまでの間に新しいセッションが立ちうる。`MANUAL_STEP`が本文の照合をissue-deckと
# 独立に2回行うのと同じ作法で、**取り返しのつかない操作の最終的な判定は実機側に置く**。
#
# **報告してから落とす。** `sudo reboot`はシャットダウンを予約して即座に戻るが、その後は
# ネットワークもプロセスも順次落ちていくため、後から報告しても届く保証が無い。
# 打つ前に`sudo -n -l`で許可を確かめておき、そこを通れば`reboot`はまず失敗しない。
run_reboot_job() {
  local job_id="$1" live

  # 許可の確認（申告と同じ判定）。**申告が真でもここで確かめ直す**——申告は最大30秒古く、
  # sudoersが配り直された直後はずれうる
  if [[ "$(reboot_capable)" != "true" ]]; then
    report_job "$job_id" failed \
      "パスワード無しで再起動できません（$REBOOT_COMMAND のsudoの許可が要ります）。"
    return 0
  fi

  live="$(count_issue_sessions)"
  if ((live > 0)); then
    report_job "$job_id" failed \
      "セッションが${live}本走っています。終わるのを待つか、実行キューから閉じてください。"
    return 0
  fi

  # **計画レビュー・コードレビューのセッションも数える。** こちらは`-issue-`の規約から外して
  # あるぶん`count_issue_sessions`に入らないが、落とせば同じように消える
  local reviews
  reviews=$(($(count_plan_review_sessions) + $(count_code_review_sessions)))
  if ((reviews > 0)); then
    report_job "$job_id" failed \
      "レビューのセッションが${reviews}本走っています。終わるのを待ってください。"
    return 0
  fi

  report_job "$job_id" succeeded "再起動を開始しました（セッション0本）。戻るまで数分かかります。"

  echo "再起動します（$REBOOT_COMMAND）。"
  if ! sudo -n "$REBOOT_COMMAND" >/dev/null 2>&1; then
    # ここまで来て失敗するのは許可の確認を通った後なので稀。**ジョブは既に閉じている**ため
    # 画面へは返せない。journaldへ残して、次の申告で「稼働時間が変わっていない」ことから辿る
    echo "エラー: 再起動を開始できませんでした（$REBOOT_COMMAND）。" >&2
    return 0
  fi

  # **シャットダウンが進む間、次のジョブを取りに行かない。** ここで抜けると1巡が続き、
  # 落ちきる前に起動ジョブを取ってしまう（issue-deck側の見送りも、報告済みのジョブでは
  # 解けている）。プロセスごとsystemdに畳まれるまで待つだけなので、上限は長めでよい
  sleep 600
  return 0
}


# CodexのRemote Control相当（#2524）。ペアリングコードを1枚発行して画面へ返す。
#
# **Claude Code側（#1219）と経路が違う。** あちらは`--remote-control`が出すURLを
# `scripts/session-notify.sh`がセッションの報告に載せるが、Codexが出すのはURLではなく
# `XXXX-XXXX`形式の**10分で切れるペアリングコード**なので、配り続けることができない。
# 押されたときにここで発行して、報告に載せて返す。
#
# **コードはjournaldへ出さない。** `report_job`の`message`はログに出るため、コードは
# `send_job_report`の追加フィールド（`pairingCode`）でだけ送る。失敗したときの理由も、
# `pair`の出力そのものではなく固定の文言＋終了コードにする——jqが読めなかっただけで
# 成功していた場合に、出力ごとログへ流れてしまうため。
#
# **デーモンは止めない。** `stop`を打つと、そのとき繋いでいる端末との接続も切れる。
# `start`は既に上がっていれば`connected`を返すだけ（冪等）なので、押すたびに呼んでよい。
# チャット相談のモデル呼び出し（`CHAT_TURN`・#4109）。**待たずにバックグラウンドで起こす。**
# `codex exec`は1回で十数秒〜2分かかり、ここで待つと軽い巡回（3秒刻み）が止まって他の枠外ジョブ
# まで遅れる。開始（`running`）と結果はスクリプト自身が`/api/dispatch/chat-turn`へ報告する。
# スクリプトが無い場合だけここで`failed`を返す（チャット側は`codex_error`として理由を出す）。
# 起こした後に落ちて報告が届かない場合は、チャット側の待ち時間の上限で`timeout`として扱われる。
run_chat_turn_job() {
  local job_id="$1" log_dir="${XDG_STATE_HOME:-$HOME/.local/state}/issue-deck/chat-codex"
  if [[ ! -f "$CHAT_CODEX_RUNNER" ]]; then
    report_job "$job_id" failed "チャットのCodex実行スクリプトがありません（$CHAT_CODEX_RUNNER）。"
    return 0
  fi
  if [[ "$DRY_RUN" -eq 1 ]]; then
    echo "  --dry-run のため起動しません（チャットの回答 $job_id）"
    return 0
  fi
  mkdir -p "$log_dir"
  # 古いログは7日で消す（1発言で数件できる）
  find "$log_dir" -type f -name '*.log' -mtime +7 -delete 2>/dev/null || true
  setsid nohup bash "$CHAT_CODEX_RUNNER" "$job_id" >"$log_dir/$job_id.log" 2>&1 </dev/null &
  echo "  チャットの回答をCodexで作成しています（ジョブ $job_id）"
}

# 設定「秘密値」で入力された秘密値の登録（#6452）。1PasswordとGitHubの応答を待つので、バックグラウンドで起こす。
# **値はジョブに載っていない**（ランナーが受け口から1回だけ受け取る）。ランナーの出力に値は出ないが、
# ログファイルにも残さない
run_secret_provision_job() {
  local job_id="$1"
  if [[ ! -f "$SECRET_PROVISION_RUNNER" ]]; then
    report_job "$job_id" failed "秘密値の登録スクリプトがありません（$SECRET_PROVISION_RUNNER）。"
    return 0
  fi
  if [[ "$DRY_RUN" -eq 1 ]]; then
    echo "  --dry-run のため起動しません（秘密値の登録 $job_id）"
    return 0
  fi
  setsid nohup bash "$SECRET_PROVISION_RUNNER" "$job_id" "$HOST_NAME" >/dev/null 2>&1 </dev/null &
  echo "  秘密値を登録しています（ジョブ $job_id）"
}

# iOSウィジェットの実描画（#6025）。描画は数分かかるので、チャットの回答と同じくバックグラウンドで
# 起こして待たない。生存報告・結果の報告はランナーが行う
run_ios_widget_snapshot_job() {
  local job_id="$1" full_name="$2" commit_sha="$3" log_dir="${XDG_STATE_HOME:-$HOME/.local/state}/issue-deck/widget-snapshot"
  if [[ ! -f "$IOS_WIDGET_SNAPSHOT_RUNNER" ]]; then
    report_job "$job_id" failed "実描画のランナーがありません（$IOS_WIDGET_SNAPSHOT_RUNNER）。"
    return 0
  fi
  if [[ ! "$full_name" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ || ! "$commit_sha" =~ ^[0-9a-f]{40}$ ]]; then
    report_job "$job_id" failed "リポジトリまたはコミットが不正です: $full_name@$commit_sha"
    return 0
  fi
  if [[ "$DRY_RUN" -eq 1 ]]; then
    echo "  --dry-run のため起動しません（iOSウィジェットの描画 $full_name）"
    return 0
  fi
  mkdir -p "$log_dir"
  find "$log_dir" -type f -name '*.log' -mtime +7 -delete 2>/dev/null || true
  setsid nohup bash "$IOS_WIDGET_SNAPSHOT_RUNNER" "$job_id" "$full_name" "$commit_sha" "$HOST_NAME" \
    >"$log_dir/$job_id.log" 2>&1 </dev/null &
  echo "  iOSウィジェットを描画しています（$full_name・ジョブ $job_id）"
}

run_codex_pairing_job() {
  local job_id="$1" codex_command
  local start_rc=0 pair_rc=0 pair_out code expires attempt

  if [[ "$(codex_remote_control_capable)" != "true" ]]; then
    report_job "$job_id" failed \
      "Codexのremote-controlを使えません（公式インストーラのstandalone installが要ります）。"
    return 0
  fi
  codex_command="$(agent_cli_standalone_codex_command)"

  # デーモンを起こす。**出力は読まない**（`serverName`はホスト名で既に分かっており、
  # 起きたかどうかは続く`pair`が通るかで分かる）
  echo "Codexのapp-serverデーモンを起こします..."
  timeout 120 "$codex_command" remote-control start --json >/dev/null 2>&1 || start_rc=$?
  if [[ "$start_rc" -ne 0 ]]; then
    report_job "$job_id" failed \
      "Codexのデーモンを起動できませんでした（終了コード $start_rc）。"
    return 0
  fi

  # **`start`の直後は`pair`が`timed out waiting for remoteControl/pairing/start response`で
  # 落ちることがある**（#2521の実機確認）。デーモンが上がりきるのを待って数回試す
  for (( attempt = 1; attempt <= 3; attempt++ )); do
    pair_rc=0
    pair_out="$(timeout 60 "$codex_command" remote-control pair --json 2>/dev/null)" || pair_rc=$?
    code="$(printf '%s' "$pair_out" | jq -r '.manualPairingCode // ""' 2>/dev/null || printf '')"
    [[ -n "$code" ]] && break
    (( attempt < 3 )) && sleep 3
  done

  if [[ -z "$code" ]]; then
    report_job "$job_id" failed \
      "ペアリングコードを発行できませんでした（終了コード $pair_rc）。"
    return 0
  fi

  # 期限（epoch秒）。**読めなくてもコードは返す**——issue-deck側が既定の10分を当てる
  expires="$(printf '%s' "$pair_out" | jq -r '.expiresAt // ""' 2>/dev/null || printf '')"

  # **`message`にコードを入れない**（journaldに出る）。画面へはこの追加フィールドで渡り、
  # ログイン必須の画面にだけ出る
  report_job "$job_id" succeeded "ペアリングコードを発行しました（10分で切れます）。" "" \
    "$(jq -n --arg code "$code" --arg expires "$expires" \
      '{pairingCode: $code} + (if $expires == "" then {} else {pairingExpiresAt: ($expires | tonumber? // $expires)} end)')"
  return 0
}

# 確認環境（#2444）を起こす・入れ替える・止める。
#
# **セッションは立てない。** `SELF_UPDATE`・`MANUAL_STEP`と同じ枠外のジョブで、tmuxの
# セッション一覧の差分で成否を見る経路（`launch_and_report`）には載せない。成否は
# スクリプトの終了コードで判定し、出力の末尾を理由として画面へ返す。
#
# **pollerが組み立てるのは操作の3語とリポジトリ名だけ。** ポートも起動コマンドもworktreeの場所も
# `scripts/start-preview-dev.sh`が`local-repos.conf`・`local-repo-ports.conf`から決める
# （`INTERRUPT`・`KILL`がセッション名を組み立て直すのと同じ作法で、この経路を「画面から任意の
# コマンドを流せる口」にしない）。
#
# **起動は時間がかかる**（`pnpm install`とマイグレーションを通す）。1巡を止めないよう
# `timeout`で上限を切り、超えたらその旨を返す（実体は動き続けるので、次の巡の申告に出る）。
run_preview_job() {
  local job_id="$1" full_name="$2" action="$3"
  local out rc=0 tail_out

  if [[ ! -f "$PREVIEW_LAUNCHER" ]]; then
    report_job "$job_id" failed "確認環境のスクリプトがありません（$PREVIEW_LAUNCHER）。"
    return 0
  fi

  case "$action" in
    start | refresh)
      echo "確認環境を $full_name で起動します（$action）..."
      out="$(timeout 900 bash "$PREVIEW_LAUNCHER" "$full_name" 2>&1)" || rc=$?
      ;;
    stop)
      echo "確認環境（$full_name）を停止します..."
      out="$(timeout 120 bash "$PREVIEW_LAUNCHER" --stop "$full_name" 2>&1)" || rc=$?
      ;;
    *)
      report_job "$job_id" failed "確認環境への操作が不正です: $action"
      return 0
      ;;
  esac

  # 画面へ返すのは末尾3行だけ。**成功時も返す**（起動したコミットとURLが出るため、押した人が
  # 何が起きたのかをその場で確かめられる）。
  tail_out="$(printf '%s' "$out" | grep -v '^$' | tail -3 | tr '\n' ' ')"
  if [[ "$rc" -eq 0 ]]; then
    report_job "$job_id" succeeded "${tail_out:-完了しました。}"
  elif [[ "$rc" -eq 124 ]]; then
    report_job "$job_id" failed "時間内に終わりませんでした（実体は動き続けている可能性があります）: ${tail_out}"
  else
    report_job "$job_id" failed "${tail_out:-失敗しました（終了コード $rc）。}"
  fi
  return 0
}

run_manual_step_job() {
  local job_id="$1" owner="$2" repo="$3" issue_number="$4" command="$5"
  local values_json="${6:-{\}}"
  # issue-deck側が差し込んだ結果（#2403）。届かない場合は空で、そのときは突き合わせを省く
  local expected="${7:-}"
  # どこで実行するか（#2901。`subpc`／`vps`）。**未知の語・空はサブPC**——読み取れなかった
  # ときに向こう側へ倒すと、意図しないホストでコマンドが走る
  local run_target="${8:-subpc}"
  local body payload_file unit resolved where
  [[ "$run_target" == "vps" ]] || run_target="subpc"

  if [[ -z "$command" ]]; then
    report_job "$job_id" failed "実行するコマンドが空です。"
    return 0
  fi
  if [[ ! -f "$MANUAL_STEP_RUNNER" ]]; then
    report_job "$job_id" failed "代行実行のスクリプトがありません（$MANUAL_STEP_RUNNER）。"
    return 0
  fi
  # **申告と実物がずれていたら実行しない**（#2901）。申告した後に設定が消えた場合で、
  # 「サブPCで実行してしまう」より「実行しない」へ倒す
  if [[ "$run_target" == "vps" && -z "${MANUAL_STEP_VPS_SSH_TARGET:-}" ]]; then
    report_job "$job_id" skipped \
      "VPSへの接続先（MANUAL_STEP_VPS_SSH_TARGET）が設定されていないため実行しませんでした。"
    return 0
  fi

  # **確かめられなければ実行しない**（`gh`が無い・未認証・Issueを読めない）。
  # 判定材料が無いときは実行しない側へ倒す（この仕組み全体で一貫している向き）。
  if ! body="$(gh issue view "$issue_number" --repo "$owner/$repo" --json body,labels 2>/dev/null)"; then
    report_job "$job_id" skipped "GitHubから手作業Issueの本文を読めなかったため実行しませんでした。"
    return 0
  fi
  if [[ "$(printf '%s' "$body" | jq -r '[.labels[].name] | index("71.manual-step") // "" ')" == "" ]]; then
    report_job "$job_id" skipped "対象が手作業Issue（71.manual-step）ではないため実行しませんでした。"
    return 0
  fi
  # 本文に**そのまま含まれる**ことだけを見る（本文の解析はissue-deck側の仕事で、こちらでは
  # もう一度やらない。ここで見たいのは「本文に無いコマンドが混ざっていないか」の一点）
  if ! printf '%s' "$body" | jq -r '.body // ""' | grep -qF -- "$command"; then
    report_job "$job_id" skipped \
      "実行するコマンドが手作業Issueの本文と一致しないため実行しませんでした（本文が変わった可能性があります）。"
    return 0
  fi

  # **照合を通したあとに、人が埋めた値を差し込む**（#2403）。順序が逆だと、値を含む文字列を
  # 本文と突き合わせることになり、本文照合そのものが成立しない。
  resolved="$(fill_placeholders "$command" "$values_json")"

  # **穴が残っていたら実行しない**（#2051と同じ被害を防ぐ）。issue-deck側も積む前に弾いて
  # いるが、判定材料が届かなかった場合に備えてこちらでも見る（実行しない側へ倒す）。
  # 見るのは4種すべて（`<…>`・`***`・全角`…`・語としての`xxx`）で、issue-deck側の
  # `findPlaceholder`と同じ並び
  if printf '%s' "$resolved" | grep -vE '^[[:space:]]*#' |
    grep -qE '[<＜][^<>＜＞[:space:]][^<>＜＞]*[>＞]|[*＊]{3,}|…|\bx{3,}\b'; then
    report_job "$job_id" skipped \
      "コマンドに値の埋まっていない箇所が残っているため実行しませんでした。"
    return 0
  fi

  # **issue-deckが差し込んだ結果と突き合わせる**（#2403）。引用の規則は両側が独立に持って
  # いるので、ずれていれば「誤ったコマンドを実行する」のではなく「実行しない」で止める
  # （本文照合を2回行うのと同じ形の、2枚目の壁）。届いていなければ突き合わせは省く
  if [[ -n "$expected" && "$expected" != "$resolved" ]]; then
    report_job "$job_id" skipped \
      "issue-deck側が組み立てた実行内容と一致しないため実行しませんでした。"
    return 0
  fi

  if [[ "$DRY_RUN" -eq 1 ]]; then
    echo "  --dry-run のため実行しません（MANUAL_STEP → $owner/$repo #$issue_number）"
    echo "  照合は通りました（本文に同じコマンドがあります）"
    return 0
  fi

  # **コマンドはargvに載せずファイルで渡す**（`ps`で他のユーザーからも見えるため）。
  # 読んだ側が消す。**渡すのは値を差し込んだ後の文字列**（#2403）で、値が入りうるぶん
  # `chmod 600`の意味はこれまでより重い。
  payload_file="$(mktemp -t issue-deck-manual-step-job.XXXXXX)"
  chmod 600 "$payload_file"
  jq -n --arg jobId "$job_id" --arg command "$resolved" --arg runTarget "$run_target" \
    '{jobId: $jobId, command: $command, runTarget: $runTarget}' \
    >"$payload_file"

  # 実行を始めたことを先に伝える（届くまで最大1巡ぶん遅れるので、画面が黙る時間を短くする）
  if [[ "$run_target" == "vps" ]]; then
    where="DeskMiniからVPSへ接続して"
  else
    where="DeskMiniで"
  fi
  report_job "$job_id" running "${where}実行しています"

  unit="issue-deck-manual-step-$job_id"
  if command -v systemd-run >/dev/null 2>&1 &&
    systemd-run --user --quiet --collect --unit="$unit" \
      /bin/bash -lc "$MANUAL_STEP_RUNNER $(printf '%q' "$payload_file")" 2>/dev/null; then
    echo "  代行実行を開始しました（$unit）"
    return 0
  fi

  # systemd-runが使えない環境向けの経路（macOS＝Mac miniでは常にこちら。#5529）。
  # `setsid`で新しいセッション（＝プロセスグループ）として切り離し、そのPIDをファイルへ残す。
  # 中断（`abort_manual_step_job`）はこのPIDのプロセスグループごと止める。
  #
  # 非対話のbashの`&`で起こした子はプロセスグループのリーダーではないため、`setsid`はforkせずに
  # その場で新しいセッションを作る。**`$!`がそのままセッション＝プロセスグループのIDになる。**
  #
  # Linuxのsystemd無し環境では、pollerを再起動する手順で巻き添えになりうる（そのときは結果が
  # 返らず、ジョブはタイムアウトする）。macOSのlaunchdが止めるのはpoller自身のプロセスグループ
  # だけなので、切り離したこのプロセスは残る。
  echo "  systemd-runが使えないため、切り離したプロセスとして実行します" >&2
  local pid_file
  pid_file="$(manual_step_pid_file "$job_id")"
  mkdir -p "$(dirname "$pid_file")"
  setsid nohup bash -lc "$MANUAL_STEP_RUNNER $(printf '%q' "$payload_file")" \
    >/dev/null 2>&1 &
  printf '%s\n' "$!" >"$pid_file"
  disown
  return 0
}

# 走っている代行実行を止める（#1882）。
#
# 代行実行は`systemd-run --user --collect --unit=issue-deck-manual-step-<ジョブID>`で
# 起こしている。**ユニット名は受け取ったジョブidから組み立て直す**ので、この経路で任意の
# ユニットを止めることはできない（idの形も確かめる）。
#
# 止めると`run-manual-step.sh`ごと落ちるため、**そのジョブの結果は返らない**。issue-deck側は
# heartbeatの途絶で`TIMEOUT`にするか、画面が中断として扱う。ここでは中断ジョブ自身の成否だけを返す。
abort_manual_step_job() {
  local job_id="$1" target_job_id="$2" unit

  if [[ -z "$target_job_id" ]]; then
    report_job "$job_id" failed "止める対象のジョブが指定されていません。"
    return 0
  fi
  # cuid（英数字）以外は受け付けない。**そのままユニット名になる値**なので形を確かめる
  if [[ ! "$target_job_id" =~ ^[A-Za-z0-9_-]+$ ]]; then
    report_job "$job_id" failed "止める対象のジョブidが不正です。"
    return 0
  fi

  unit="issue-deck-manual-step-$target_job_id"
  if ! manual_step_systemd_available; then
    abort_detached_manual_step "$job_id" "$target_job_id"
    return 0
  fi

  if [[ "$DRY_RUN" -eq 1 ]]; then
    echo "  --dry-run のため停止しません（$unit）"
    return 0
  fi

  # **既に終わっていた場合も失敗にしない。** 止めたい状態にはなっている（`is-active`で確かめる）
  if ! systemctl --user is-active --quiet "$unit" 2>/dev/null; then
    report_job "$job_id" succeeded "走っているコマンドは既に終わっていました。"
    return 0
  fi

  if systemctl --user stop "$unit" >/dev/null 2>&1; then
    # **このechoは残す**（#1228のG1レビュー）。報告と同じことを言っているように見えるが、
    # 止めたユニット名が出るのはここだけで、報告の文言（画面に出る）は変えない。
    echo "  代行実行を中断しました（$unit）"
    report_job "$job_id" succeeded "走っているコマンドを止めました。"
    return 0
  fi
  report_job "$job_id" failed "走っているコマンドを止められませんでした（$unit）。"
  return 0
}

# systemdが無いホスト（macOS＝Mac mini）で、`setsid`で切り離した代行実行を止める（#5529）。
#
# PIDファイルのPIDを、**今も`run-manual-step.sh`を動かしているプロセスグループのリーダー**だと
# 確かめてから、グループごと止める（PIDの再利用で無関係なプロセスを撃たないため）。
# 結果の扱いは systemd の経路と同じで、止めたジョブ自身の結果は返らない。
abort_detached_manual_step() {
  local job_id="$1" target_job_id="$2" pid_file pid args i

  pid_file="$(manual_step_pid_file "$target_job_id")"
  pid="$(cat "$pid_file" 2>/dev/null || true)"
  if [[ ! "$pid" =~ ^[1-9][0-9]*$ ]] || ! kill -0 "$pid" 2>/dev/null; then
    rm -f "$pid_file"
    report_job "$job_id" succeeded "走っているコマンドは既に終わっていました。"
    return 0
  fi

  args="$(ps -ww -o args= -p "$pid" 2>/dev/null || true)"
  if [[ "$args" != *"$(basename "$MANUAL_STEP_RUNNER")"* ]]; then
    rm -f "$pid_file"
    report_job "$job_id" succeeded "走っているコマンドは既に終わっていました。"
    return 0
  fi

  if [[ "$DRY_RUN" -eq 1 ]]; then
    echo "  --dry-run のため停止しません（プロセスグループ $pid）"
    return 0
  fi

  kill -TERM -- "-$pid" 2>/dev/null || true
  for ((i = 0; i < 10; i++)); do
    kill -0 -- "-$pid" 2>/dev/null || break
    sleep 1
  done
  if kill -0 -- "-$pid" 2>/dev/null; then
    kill -KILL -- "-$pid" 2>/dev/null || true
    sleep 1
  fi

  if kill -0 -- "-$pid" 2>/dev/null; then
    report_job "$job_id" failed "走っているコマンドを止められませんでした（プロセスグループ $pid）。"
    return 0
  fi
  rm -f "$pid_file"
  echo "  代行実行を中断しました（プロセスグループ $pid）"
  report_job "$job_id" succeeded "走っているコマンドを止めました。"
  return 0
}

# PRのAIレビュー（#3990・#6704）のジョブを起動する。**起動前の失敗はここで即座に`failed`で
# 報告する**（Actionsが30分待つ前に、原因が分かる）。起動後はレビューのスクリプトが報告を引き継ぐ。
run_pr_review_job() {
  local job_id="$1" owner="$2" repo="$3" agent="$4" pr_number="$5" base_sha="$6" head_sha="$7"
  local session
  if [[ ! -f "$CODEX_PR_REVIEW_LAUNCHER" ]]; then
    report_job "$job_id" failed "PRレビューのランチャーがありません（$CODEX_PR_REVIEW_LAUNCHER）。"
    return 0
  fi
  if [[ "$agent" != "codex" && "$agent" != "claude" ]]; then
    report_job "$job_id" failed "PRレビューに未対応のエージェントです: $agent"
    return 0
  fi
  if [[ ! "$pr_number" =~ ^[1-9][0-9]*$ || ! "$base_sha" =~ ^[0-9a-f]{40,64}$ || ! "$head_sha" =~ ^[0-9a-f]{40,64}$ ]]; then
    report_job "$job_id" failed "PR番号またはSHAが不正です: #$pr_number base=$base_sha head=$head_sha"
    return 0
  fi
  session="${repo//[^A-Za-z0-9_-]/-}-${agent}-pr-review-${pr_number}-${head_sha:0:12}"
  # 前回の失敗で`remain-on-exit`の死んだペインだけが残っているセッションは畳む（再依頼を妨げない）
  if tmux has-session -t "=$session" 2>/dev/null &&
    [[ "$(tmux list-panes -t "=$session" -F '#{pane_dead}' 2>/dev/null | head -1)" == "1" ]]; then
    tmux kill-session -t "=$session" 2>/dev/null || true
  fi
  if tmux has-session -t "=$session" 2>/dev/null; then
    # 失敗ではなく見送り（同じHEADのレビューが前のジョブから動き続けている）。結果は前の実行が
    # GitHubへ判定印として残すが、このジョブの状態は確定しないので、最終マージ判定は人へ渡る
    report_job "$job_id" skipped "同じHEADのレビューのtmuxセッションが既に動いています: $session" "$session"
    return 0
  fi
  if [[ "$DRY_RUN" -eq 1 ]]; then
    echo "  --dry-run のため起動しません（PRレビュー $owner/$repo#$pr_number）"
    return 0
  fi
  ensure_tmux_server_scope
  if ! tmux new-session -d -s "$session" -c "$HOME" \
    "APP_BASE_URL=$(printf '%q' "${APP_BASE_URL:-}") bash $(printf '%q' "$CODEX_PR_REVIEW_LAUNCHER") --run $(printf '%q' "$owner") $(printf '%q' "$repo") $(printf '%q' "$pr_number") $(printf '%q' "$base_sha") $(printf '%q' "$head_sha") $(printf '%q' "$job_id") $(printf '%q' "$agent")"; then
    report_job "$job_id" failed "PRレビューのtmuxセッションを起動できませんでした: $session"
    return 0
  fi
  tmux set-option -t "$session:" -w remain-on-exit failed >/dev/null 2>&1 || true
  local agent_label=Codex
  [[ "$agent" == "claude" ]] && agent_label=Claude
  report_job "$job_id" running "${agent_label}レビューを起動しました（$owner/$repo#$pr_number）" "$session"
}

# リリースPRの統合検証（#4237）のジョブを起動する。**`PR_REVIEW`と同じく、起動前の失敗はここで
# 即座に`failed`で報告し、起動後はランナーが生存報告と結果の報告を引き継ぐ。**
#
#   $1 ジョブID / $2 owner / $3 repo / $4 PR番号 / $5 base SHA / $6 head SHA / $7 コマンドのJSON / $8 Mac検証
run_release_verify_job() {
  local job_id="$1" owner="$2" repo="$3" pr_number="$4" base_sha="$5" head_sha="$6" commands="$7" mac_check="$8"
  local session
  if [[ ! -f "$RELEASE_VERIFY_RUNNER" ]]; then
    report_job "$job_id" failed "統合検証のランナーがありません（$RELEASE_VERIFY_RUNNER）。"
    return 0
  fi
  if [[ ! "$pr_number" =~ ^[1-9][0-9]*$ || ! "$base_sha" =~ ^[0-9a-f]{40,64}$ || ! "$head_sha" =~ ^[0-9a-f]{40,64}$ ]]; then
    report_job "$job_id" failed "PR番号またはSHAが不正です: #$pr_number base=$base_sha head=$head_sha"
    return 0
  fi
  [[ "$mac_check" == "true" ]] || mac_check=false
  session="${repo//[^A-Za-z0-9_-]/-}-release-verify-${pr_number}-${head_sha:0:12}"
  # 自動のやり直し（#5784）は前回の実行が結果を報告している最中に積まれる。前回のセッションは終了処理を
  # 続けているので、すぐ見送らず終わるまで少し待つ（#5809）
  release_review_wait_session_end "$session"
  if tmux has-session -t "=$session" 2>/dev/null &&
    [[ "$(tmux list-panes -t "=$session" -F '#{pane_dead}' 2>/dev/null | head -1)" == "1" ]]; then
    tmux kill-session -t "=$session" 2>/dev/null || true
  fi
  if tmux has-session -t "=$session" 2>/dev/null; then
    report_job "$job_id" skipped "同じ対象の統合検証が既に動いています: $session" "$session"
    return 0
  fi
  if [[ "$DRY_RUN" -eq 1 ]]; then
    echo "  --dry-run のため起動しません（統合検証 $owner/$repo#$pr_number）"
    return 0
  fi
  ensure_tmux_server_scope
  if ! tmux new-session -d -s "$session" -c "$HOME" \
    "TMUX_SESSION_NAME=$(printf '%q' "$session") POLLER_STARTED_COMMIT=$(printf '%q' "${POLLER_STARTED_COMMIT:-}") bash $(printf '%q' "$RELEASE_VERIFY_RUNNER") --run $(printf '%q' "$owner") $(printf '%q' "$repo") $(printf '%q' "$pr_number") $(printf '%q' "$base_sha") $(printf '%q' "$head_sha") $(printf '%q' "$job_id") $(printf '%q' "$commands") $(printf '%q' "$mac_check")"; then
    report_job "$job_id" failed "統合検証のtmuxセッションを起動できませんでした: $session"
    return 0
  fi
  tmux set-option -t "$session:" -w remain-on-exit failed >/dev/null 2>&1 || true
  report_job "$job_id" running "統合検証を起動しました（$owner/$repo#$pr_number）" "$session"
}

# release_review_wait_session_end <セッション名>: 同じ対象の全体レビュー・統合検証（#5809）のセッションが動いて
# いれば、終わるかペインが死ぬまで最大`RELEASE_REVIEW_SESSION_WAIT_SECONDS`秒（既定60）待つ（#5707）。終了処理中の前回の実行と
# 衝突して見送るのを避けるため。待ちきれなければ呼び出し側が従来どおり見送る
release_review_wait_session_end() {
  local session="$1" waited=0 limit="${RELEASE_REVIEW_SESSION_WAIT_SECONDS:-60}" step="${RELEASE_REVIEW_SESSION_WAIT_STEP:-2}"
  [[ "$limit" =~ ^[0-9]+$ ]] || limit=60
  [[ "$step" =~ ^[1-9][0-9]*$ ]] || step=2
  while ((waited < limit)) && tmux has-session -t "=$session" 2>/dev/null &&
    [[ "$(tmux list-panes -t "=$session" -F '#{pane_dead}' 2>/dev/null | head -1)" != "1" ]]; do
    sleep "$step"
    waited=$((waited + step))
  done
  return 0
}

# リリースPRの全体AIレビュー（#4238）のジョブを起動する。起動前の失敗はここで即座に`failed`で報告し、
# 起動後はランナーが生存報告と結果の報告を引き継ぐ（`run_release_verify_job`と同じ形）。
#
#   $1 ジョブID / $2 owner / $3 repo / $4 PR番号 / $5 base SHA / $6 head SHA / $7 agent / $8 Claudeモデル / $9 Codexモデル
#   ${10} DeepSeekのモデル（#6290。空はDeepSeekを使わない）
run_release_review_job() {
  local job_id="$1" owner="$2" repo="$3" pr_number="$4" base_sha="$5" head_sha="$6" agent="$7" claude_model="$8" codex_model="$9" deepseek_model="${10:-}" codex_fallback="${11:-}"
  local session
  if [[ ! -f "$RELEASE_REVIEW_RUNNER" ]]; then
    report_job "$job_id" failed "全体レビューのランナーがありません（$RELEASE_REVIEW_RUNNER）。"
    return 0
  fi
  if [[ ! "$pr_number" =~ ^[1-9][0-9]*$ || ! "$base_sha" =~ ^[0-9a-f]{40,64}$ || ! "$head_sha" =~ ^[0-9a-f]{40,64}$ ]]; then
    report_job "$job_id" failed "PR番号またはSHAが不正です: #$pr_number base=$base_sha head=$head_sha"
    return 0
  fi
  session="${repo//[^A-Za-z0-9_-]/-}-release-review-${pr_number}-${head_sha:0:12}"
  # 残りバッチの続き（#5702）は、前回の実行が結果を報告した直後に積まれる。前回のセッションは報告のあとも
  # 終了処理（作業ディレクトリの削除。パスもheadで決まる）を続けているので、すぐ見送らず終わるまで少し待つ（#5707）
  release_review_wait_session_end "$session"
  if tmux has-session -t "=$session" 2>/dev/null &&
    [[ "$(tmux list-panes -t "=$session" -F '#{pane_dead}' 2>/dev/null | head -1)" == "1" ]]; then
    tmux kill-session -t "=$session" 2>/dev/null || true
  fi
  if tmux has-session -t "=$session" 2>/dev/null; then
    report_job "$job_id" skipped "同じ対象の全体レビューが既に動いています: $session" "$session"
    return 0
  fi
  if [[ "$DRY_RUN" -eq 1 ]]; then
    echo "  --dry-run のため起動しません（全体レビュー $owner/$repo#$pr_number）"
    return 0
  fi
  ensure_tmux_server_scope
  if ! tmux new-session -d -s "$session" -c "$HOME" \
    "TMUX_SESSION_NAME=$(printf '%q' "$session") bash $(printf '%q' "$RELEASE_REVIEW_RUNNER") --run $(printf '%q' "$owner") $(printf '%q' "$repo") $(printf '%q' "$pr_number") $(printf '%q' "$base_sha") $(printf '%q' "$head_sha") $(printf '%q' "$job_id") $(printf '%q' "$agent") $(printf '%q' "$claude_model") $(printf '%q' "$codex_model") $(printf '%q' "$deepseek_model") $(printf '%q' "$codex_fallback")"; then
    report_job "$job_id" failed "全体レビューのtmuxセッションを起動できませんでした: $session"
    return 0
  fi
  tmux set-option -t "$session:" -w remain-on-exit failed >/dev/null 2>&1 || true
  report_job "$job_id" running "全体レビューを起動しました（$owner/$repo#$pr_number・$agent）" "$session"
}

# 新方式の公開の自動修正（#5714）のジョブを起動する。起動後はランナーが生存報告と結果の報告を引き継ぐ。
#
#   $1 ジョブID / $2 owner / $3 repo / $4 PR番号 / $5 Claudeモデル
run_release_fix_job() {
  local job_id="$1" owner="$2" repo="$3" pr_number="$4" claude_model="$5" session
  if [[ ! -f "$RELEASE_FIX_RUNNER" ]]; then
    report_job "$job_id" failed "自動修正のランナーがありません（$RELEASE_FIX_RUNNER）。"
    return 0
  fi
  if [[ ! "$pr_number" =~ ^[1-9][0-9]*$ || ! "$job_id" =~ ^[A-Za-z0-9_-]+$ ]]; then
    report_job "$job_id" failed "PR番号またはジョブIDが不正です"
    return 0
  fi
  session="${repo//[^A-Za-z0-9_-]/-}-release-fix-${pr_number}-${job_id: -8}"
  if [[ "$DRY_RUN" -eq 1 ]]; then
    echo "  --dry-run のため起動しません（自動修正 $owner/$repo#$pr_number）"
    return 0
  fi
  ensure_tmux_server_scope
  if ! tmux new-session -d -s "$session" -c "$HOME" \
    "TMUX_SESSION_NAME=$(printf '%q' "$session") bash $(printf '%q' "$RELEASE_FIX_RUNNER") --run $(printf '%q' "$owner") $(printf '%q' "$repo") $(printf '%q' "$job_id") $(printf '%q' "$claude_model")"; then
    report_job "$job_id" failed "自動修正のtmuxセッションを起動できませんでした: $session"
    return 0
  fi
  tmux set-option -t "$session:" -w remain-on-exit failed >/dev/null 2>&1 || true
  report_job "$job_id" running "自動修正を起動しました（$owner/$repo#$pr_number）" "$session"
}

# リポジトリ全体のコードレビュー（#698・#4116）を起動する。
#
# **`launch_and_report`は使わない。** あちらは「tmuxが立った」時点で`succeeded`を報告するが、
# それはレビューの完了ではない（結果が投稿されないまま「レビュー中」が何日も残った。#4116）。
# ここでは起動できたら`running`を報告して手を離し、完了・失敗・時間切れ・結果未投稿は
# tmuxの中のランナー（`run-code-review.sh`）が生存報告を続けたうえで報告する。ランナーごと
# 消えた・ホストが落ちた場合は、生存報告の途絶でissue-deck側が`TIMEOUT`にする。
#
#   $1 ジョブID / $2 owner / $3 repo / $4 Issue番号
run_code_review_job() {
  local job_id="$1" owner="$2" repo="$3" issue_number="$4" deepseek_model="${5:-}"
  local session output_file launch_status message
  session="$(code_review_session_name "$repo" "$issue_number")"

  # 前回の失敗で死んだペインだけが残っているセッションは畳む（再実行を妨げない）。ログは
  # `.code-reviews/<repo>-<番号>.log`に残っている
  if tmux has-session -t "=$session" 2>/dev/null &&
    ! tmux list-panes -s -t "=$session" -F '#{pane_dead}' 2>/dev/null | grep -qv '^1$'; then
    tmux kill-session -t "=$session" 2>/dev/null || true
  fi
  if tmux has-session -t "=$session" 2>/dev/null; then
    # 失敗ではなく見送り（#1229と同じ）。走っている前の実行の結果はそのジョブが報告する
    report_job "$job_id" skipped "同じIssueのコードレビューが既に動いています: $session" "$session"
    return 0
  fi
  if [[ "$DRY_RUN" -eq 1 ]]; then
    echo "  --dry-run のため起動しません（コードレビュー $owner/$repo#$issue_number）"
    return 0
  fi

  ensure_tmux_server_scope
  report_job "$job_id" running "コードレビューを起動しています"

  output_file="$(mktemp)"
  set +e
  ISSUE_DECK_CODE_REVIEW_JOB_ID="$job_id" ISSUE_DECK_DEEPSEEK_MODEL="$deepseek_model" \
    timeout "$LAUNCH_TIMEOUT" bash "$CODE_REVIEW_LAUNCHER" "$owner" "$repo" "$issue_number" \
    </dev/null >"$output_file" 2>&1
  launch_status=$?
  set -e

  if [[ "$launch_status" -eq 0 ]] && tmux has-session -t "=$session" 2>/dev/null; then
    # **`succeeded`にしない。** ここから先の状態はランナーが報告する
    report_job "$job_id" running "コードレビューを実行中です（tmuxセッション $session）" "$session"
  else
    message="$(tail -c 1500 "$output_file")"
    report_job "$job_id" failed "コードレビューを起動できませんでした（終了コード $launch_status）: $message"
  fi
  rm -f "$output_file"
}

# 公開リポジトリのレビューをDeepSeekで実行するときのモデル（#6290）。既知の語だけを通し、それ以外は空
# （ランチャーはClaudeの従来モデルで実行する）。担当がClaude以外のジョブには付けない
#   $1 ジョブのJSON / $2 エージェント
deepseek_review_model_of() {
  local model
  [[ "$2" == claude ]] || return 0
  model="$(printf '%s' "$1" | jq -r '.deepSeekModel // ""' 2>/dev/null)"
  [[ "$model" =~ ^deepseek-(v4-pro|flash)$ ]] && printf '%s' "$model"
  return 0
}

# ジョブのモデル指定を、ランチャーへ渡す環境変数1つ（`名前=値`）にする。`auto`はCLIの既定に
# 委ねるので何も出さない。**知らないエージェントは非0**（#5728。モデル指定の渡し方が分からないまま
# 起動しない）。
#   $1 エージェント / $2 Claudeのモデル / $3 Codexのモデル / $4 Geminiのモデル
agent_model_env_assignment() {
  case "$1" in
    claude) [[ "$2" == "auto" ]] || printf 'ISSUE_DECK_CLAUDE_MODEL=%s' "$2" ;;
    gemini) [[ "${4:-auto}" == "auto" ]] || printf 'ISSUE_DECK_GEMINI_MODEL=%s' "$4" ;;
    codex) [[ "$3" == "auto" ]] || printf 'ISSUE_DECK_CODEX_MODEL=%s' "$3" ;;
    *) return 1 ;;
  esac
}

# 修正は専用セッションで実行し、完了はスクリプト自身が報告する。
run_review_fix_job() {
  local job_id="$1" owner="$2" repo="$3" issue="$4" agent="$5" pr="$6" sha="$7"
  local session="${repo}-review-fix-${issue}"
  if [[ "$agent" != codex || ! -f "$CODEX_REVIEW_FIX_LAUNCHER" || ! "$pr" =~ ^[1-9][0-9]*$ || ! "$sha" =~ ^[a-f0-9]{40,64}$ ]]; then
    report_job "$job_id" failed "レビュー修正のランチャー・agent・対象が不正です"
    return 0
  fi
  if tmux has-session -t "=$session" 2>/dev/null; then
    if [[ "$(tmux list-panes -t "=$session" -F '#{pane_dead}' | head -1)" == 1 ]]; then
      tmux kill-session -t "=$session"
    else
      report_job "$job_id" failed "同じIssueのレビュー修正が実行中です"
      return 0
    fi
  fi
  [[ "$DRY_RUN" != 1 ]] || return 0
  ensure_tmux_server_scope
  if ! tmux new-session -d -s "$session" -c "$HOME" \
    "APP_BASE_URL=$(printf '%q' "${APP_BASE_URL:-}") bash $(printf '%q' "$CODEX_REVIEW_FIX_LAUNCHER") $(printf '%q' "$owner") $(printf '%q' "$repo") $(printf '%q' "$issue") $(printf '%q' "$pr") $(printf '%q' "$sha") $(printf '%q' "$job_id")"; then
    report_job "$job_id" failed "レビュー修正のセッションを起動できませんでした"
    return 0
  fi
  tmux set-option -t "$session:" -w remain-on-exit failed >/dev/null 2>&1 || true
  report_job "$job_id" running "Codexのレビュー修正を起動しました" "$session"
}

# ジョブを1件実行する。
#
# 起動できたかどうかは、**起動の前後でtmuxのセッション一覧を比べて増分を見る**。
# セッション名の付け方は各リポジトリの start-issue.sh 側の裁量で、こちらで先読みして
# 組み立てると規約がずれた瞬間に「起動したのに失敗と報告する」誤判定になる。
run_job() {
  local job_json="$1"
  local job_id owner repo full_name issue_number kind requested_session instruction command recovery stash_input
  local placeholder_values resolved_command manual_step_run_target agent claude_local_model
  local codex_model gemini_model effort handoff_from handoff_transcript
  job_id="$(printf '%s' "$job_json" | jq -r '.id')"
  full_name="$(printf '%s' "$job_json" | jq -r '.repositoryFullName')"
  issue_number="$(printf '%s' "$job_json" | jq -r '.issueNumber')"
  # 古いissue-deckは`kind`を返さない。**その場合は従来どおりの起動ジョブとして扱う**
  kind="$(printf '%s' "$job_json" | jq -r '.kind // "LAUNCH"')"
  requested_session="$(printf '%s' "$job_json" | jq -r '.tmuxSessionName // ""')"
  # 追加指示の本文（#1012）。`INSTRUCTION`以外では空
  instruction="$(printf '%s' "$job_json" | jq -r '.instruction // ""')"
  # その追加指示が「停滞からの復旧」か（#2886）。**古いissue-deckは返さない**ので既定はfalse。
  # 立っているときだけ、送ってよい状態イベントに`working`を足す（下の`send_session_instruction`）
  recovery="$(printf '%s' "$job_json" | jq -r 'if .recovery == true then "true" else "false" end')"
  # 未送信入力を確認付きで退避してから送るか（#4383）。**古いissue-deckは返さない**ので既定はfalse
  stash_input="$(printf '%s' "$job_json" | jq -r 'if .stashInput == true then "true" else "false" end')"
  # 代行実行するコマンド（#1828）。`MANUAL_STEP`以外では空。
  # **`<…>`が入ったままのテンプレート**（#2403）で、本文との照合はこれで行う
  command="$(printf '%s' "$job_json" | jq -r '.command // ""')"
  # 人が埋めたプレースホルダの値（#2403。`{"<控えたkey>": "…"}`）。無ければ空のオブジェクト
  placeholder_values="$(printf '%s' "$job_json" | jq -c '.placeholderValues // {}')"
  # issue-deck側が値を差し込んだ結果（#2403）。実行するのはこちらではなく、pollerが自分で
  # 差し込み直したもの。これは突き合わせにだけ使う（`command`が照合専用なのと同じ立場）
  resolved_command="$(printf '%s' "$job_json" | jq -r '.resolvedCommand // ""')"
  # どこで実行するか（#2901。`subpc`／`vps`）。**古いissue-deckは返さない**ので既定はサブPC
  manual_step_run_target="$(printf '%s' "$job_json" | jq -r '.manualStepRunTarget // "subpc"')"
  # 起こすエージェントCLI（#2505。`LAUNCH`と`PLAN_REVIEW`で使う）。
  # **古いissue-deckは`agent`を返さない**ので、その場合は従来どおり`claude`として扱う
  agent="$(printf '%s' "$job_json" | jq -r '.agent // "claude"')"
  # 設定画面で選んだサブPCのClaudeモデル。古いissue-deckは返さないため、その場合はauto。
  claude_local_model="$(printf '%s' "$job_json" | jq -r '.claudeLocalModel // "auto"')"
  # 設定画面で選んだCodexモデル（#2550）。古いissue-deckは返さないため、その場合はauto。
  # `auto`はランチャーへ環境変数を渡さず、Codex CLI側の既定モデルに委ねる。
  codex_model="$(printf '%s' "$job_json" | jq -r '.codexModel // "auto"')"
  # 「実装を開始」で選んだGeminiのモデル（#6826）。指定なし・古いissue-deckはauto（CLIの既定）。
  gemini_model="$(printf '%s' "$job_json" | jq -r '.geminiModel // "auto"')"
  # 「実装を開始」で指定した推論の強さ（#6863）。指定なし・古いissue-deckは空（CLIの既定）
  effort="$(printf '%s' "$job_json" | jq -r '.effort // ""')"
  [[ "$effort" =~ ^(low|medium|high|xhigh)$ ]] || effort=""
  # 別のAIへ引き継いで起動するときの、引き継ぎ元のエージェント（#3496。`LAUNCH`だけで使う）。
  # **古いissue-deckは返さない**ので、その場合は空（＝通常の起動）。
  handoff_from="$(printf '%s' "$job_json" | jq -r '.handoffFrom // ""')"
  handoff_transcript="$(printf '%s' "$job_json" | jq -r 'if .handoffTranscript == true then "1" else "0" end')"
  owner="${full_name%%/*}"
  repo="${full_name#*/}"

  echo "ジョブ $job_id: $full_name #$issue_number（$kind）"

  # チェックアウトの更新（#1875）。**Issueに紐づかない**ため、owner/repo/issue_numberは
  # 埋め草が入っている（issue-deck#0）。参照しない。
  #
  # **下の`local_session_validate_target`より前に置く**（#1927）。あちらはIssue番号に
  # `^[1-9][0-9]*$`を求めるため、埋め草の`0`が必ず弾かれ、この種別は届いた全件が
  # 「Issue番号が不正です」で失敗していた。画面の「更新して再起動」は押しても何も起きず、
  # 失敗はキューのどこにも出ない（`SELF_UPDATE`は起動ジョブでも制御ジョブでもないため）ので、
  # 効いていないことに気付く手掛かりが無かった。
  if [[ "$kind" == "SELF_UPDATE" ]]; then
    run_self_update_job "$job_id"
    return 0
  fi

  # ホストの再起動（#2496）。**`SELF_UPDATE`と同じくIssueに紐づかない**ため、
  # `local_session_validate_target`（Issue番号に`^[1-9][0-9]*$`を求める）より手前に置く。
  if [[ "$kind" == "REBOOT" ]]; then
    run_reboot_job "$job_id"
    return 0
  fi

  # チャット相談のモデル呼び出し（#4109）。**Issueに紐づかない**（埋め草の`guchi-apps/issue-deck#0`）
  # ため、`local_session_validate_target`より手前に置く。
  if [[ "$kind" == "CHAT_TURN" ]]; then
    run_chat_turn_job "$job_id"
    return 0
  fi

  # 秘密値の登録（#6452）。対象のリポジトリがこのホストに無くても実行できるため、
  # `local_session_validate_target`より手前に置く
  if [[ "$kind" == "SECRET_PROVISION" ]]; then
    run_secret_provision_job "$job_id"
    return 0
  fi

  # リモートセッション（#4743）。**Issueに紐づかない**（issueNumberは埋め草の0）ため、
  # `local_session_validate_target`より手前に置く。tmux名はissue-deckが決めて`tmuxSessionName`で渡す
  if [[ "$kind" == "REMOTE_SESSION" || "$kind" == "REMOTE_SESSION_KILL" ]]; then
    run_remote_session_job "$job_id" "$kind" "$owner" "$repo" \
      "$(printf '%s' "$job_json" | jq -r '.tmuxSessionName // ""')" "$claude_local_model" \
      "$(printf '%s' "$job_json" | jq -r '.initialPrompt // ""')"
    return 0
  fi

  # Codexのペアリングコード（#2524）。**`REBOOT`と同じくIssueに紐づかない**ため、
  # `local_session_validate_target`（Issue番号に`^[1-9][0-9]*$`を求める）より手前に置く。
  if [[ "$kind" == "CODEX_PAIRING" ]]; then
    run_codex_pairing_job "$job_id"
    return 0
  fi

  # iOSウィジェットの実描画（#6025）。**Issueに紐づかない**（issueNumberは埋め草の0）ため、
  # `local_session_validate_target`より手前に置く。描くコミットは`headSha`で受け取る
  if [[ "$kind" == "IOS_WIDGET_SNAPSHOT" ]]; then
    run_ios_widget_snapshot_job "$job_id" "$full_name" "$(printf '%s' "$job_json" | jq -r '.headSha // ""')"
    return 0
  fi

  # 確認環境（#2444）。**`SELF_UPDATE`と同じくIssueに紐づかない**ため、issueNumberには
  # 埋め草の`0`が入っている。`local_session_validate_target`はIssue番号に`^[1-9][0-9]*$`を
  # 求めるので、**その手前に置く**（#1927で`SELF_UPDATE`が全件失敗していたのと同じ罠）。
  if [[ "$kind" == "PREVIEW" ]]; then
    run_preview_job "$job_id" "$full_name" \
      "$(printf '%s' "$job_json" | jq -r '.previewAction // ""')"
    return 0
  fi

  # 受け取った値をサブPC側でも検証する（多層防御）。issue-deck側で検証済みでも、
  # ここが最後にパス・シェル引数として使う場所なので改めて確かめる。
  if ! local_session_validate_target "$owner" "$repo" "$issue_number" 2>/dev/null; then
    report_job "$job_id" failed "受け取った owner/repo/Issue番号が不正です: $full_name #$issue_number"
    return 0
  fi

  # develop向けPRのAIレビュー（`PR_REVIEW`・#3990）。**`local_repo_check`は通さない**（版数の契約は
  # 実装セッション用で、こちらはPRのコードを読むだけ。cloneが無ければランチャーが理由を出して落ちる）。
  # **`launch_and_report`は使わない。** あちらは「tmuxが立った」時点で`succeeded`を報告するが、
  # このジョブはレビューが終わるまで`running`のままで、完了・失敗はレビューのスクリプト自身が報告する。
  if [[ "$kind" == "REVIEW_FIX" ]]; then
    run_review_fix_job "$job_id" "$owner" "$repo" "$issue_number" "$agent" \
      "$(printf '%s' "$job_json" | jq -r '.prNumber // ""')" \
      "$(printf '%s' "$job_json" | jq -r '.headSha // ""')"
    return 0
  fi
  if [[ "$kind" == "RELEASE_VERIFY" ]]; then
    run_release_verify_job "$job_id" "$owner" "$repo" \
      "$(printf '%s' "$job_json" | jq -r '.prNumber // ""')" \
      "$(printf '%s' "$job_json" | jq -r '.baseSha // ""')" \
      "$(printf '%s' "$job_json" | jq -r '.headSha // ""')" \
      "$(printf '%s' "$job_json" | jq -c '.releaseVerify.commands // []')" \
      "$(printf '%s' "$job_json" | jq -r '.releaseVerify.macBuildCheck // false')"
    return 0
  fi
  if [[ "$kind" == "RELEASE_REVIEW" ]]; then
    run_release_review_job "$job_id" "$owner" "$repo" \
      "$(printf '%s' "$job_json" | jq -r '.prNumber // ""')" \
      "$(printf '%s' "$job_json" | jq -r '.baseSha // ""')" \
      "$(printf '%s' "$job_json" | jq -r '.headSha // ""')" \
      "$agent" \
      "$(printf '%s' "$job_json" | jq -r '.claudeModel // ""')" \
      "$(printf '%s' "$job_json" | jq -r '.codexModel // ""')" \
      "$(deepseek_review_model_of "$job_json" "$agent")" \
      "$(printf '%s' "$job_json" | jq -r '.releaseReviewFallbackCodexModel // ""')"
    return 0
  fi
  if [[ "$kind" == "RELEASE_FIX" ]]; then
    run_release_fix_job "$job_id" "$owner" "$repo" \
      "$(printf '%s' "$job_json" | jq -r '.prNumber // ""')" \
      "$(printf '%s' "$job_json" | jq -r '.claudeModel // ""')"
    return 0
  fi
  if [[ "$kind" == "PR_REVIEW" ]]; then
    run_pr_review_job "$job_id" "$owner" "$repo" "$agent" \
      "$(printf '%s' "$job_json" | jq -r '.prNumber // ""')" \
      "$(printf '%s' "$job_json" | jq -r '.baseSha // ""')" \
      "$(printf '%s' "$job_json" | jq -r '.headSha // ""')"
    return 0
  fi

  # 手作業セッション（#2771）。**`local_repo_check`は通さない。** worktreeを作らず、cwdは本体
  # チェックアウト（無ければ固定ディレクトリ）で、cloneが無くてもランチャーが動く。セッション名は
  # 実装セッションと同じ規約（`<repo>-issue-<番号>`）なので、重複起動の判定もそのまま効く。
  if [[ "$kind" == "MANUAL_STEP_SESSION" ]]; then
    if [[ ! -f "$MANUAL_STEP_SESSION_LAUNCHER" ]]; then
      report_job "$job_id" failed "手作業セッションのランチャーがありません（$MANUAL_STEP_SESSION_LAUNCHER）。"
      return 0
    fi
    # 通常の実装セッションと同じく、`auto`は環境変数として渡さない。Codexへ`-m auto`、
    # Claude Codeへ`--model auto`を渡すとCLIの既定に委ねるのではなく不正なモデル指定になる。
    local -a manual_session_env=(env "ISSUE_DECK_AGENT=$agent")
    local model_env
    model_env="$(agent_model_env_assignment "$agent" "$claude_local_model" "$codex_model" "$gemini_model")" || {
      report_job "$job_id" failed "受け取ったエージェントが不正です: $agent"
      return 0
    }
    if [[ -n "$model_env" ]]; then
      manual_session_env+=("$model_env")
    fi
    launch_and_report "$job_id" "$(expected_session_name "$repo" "$issue_number")" \
      "手作業セッションを起動しています" \
      "${manual_session_env[@]}" \
        bash "$MANUAL_STEP_SESSION_LAUNCHER" "$owner" "$repo" "$issue_number"
    return 0
  fi

  # 計画レビュー（G1・#1855）。**`local_repo_check`は通さない**（版数の契約は実装セッション用で、
  # こちらは読むだけ）。cloneが無い場合はランチャー側が理由を出して落ちる。
  #
  # **重複起動の判定に使うセッション名が実装セッションとは違う**（`<repo>-plan-review-<番号>`）。
  # 実装セッションの名前で見ると、計画を出したセッションが動いている間はレビューが必ず
  # 「起動済みのため見送り」になる——それはこの機能が働くべき瞬間そのもの。
  if [[ "$kind" == "PLAN_REVIEW" ]]; then
    if [[ ! -f "$PLAN_REVIEW_LAUNCHER" ]]; then
      report_job "$job_id" failed "計画レビューのランチャーがありません（$PLAN_REVIEW_LAUNCHER）。"
      return 0
    fi
    # **本数の上限はここでしか見られない**（#1855）。計画レビューのセッションは
    # `count_issue_sessions`に数えられず、ジョブも起動した時点で閉じるため、
    # `DISPATCH_MAX_SESSIONS`とは独立に積み上がる。**失敗ではなく見送り**として報告する
    # （ガードが正常に働いた結果で、何も壊れていない。#1229と同じ扱い）。見送った計画は
    # 画面の「計画をレビュー」から起こし直せる。
    #
    # 空き本数はclaimの時点で`planReviewMaxJobs`として送ってあり（#3772）、通常はここに来ない。
    # 残してあるのは、取ってから起動するまでの間に手動のレビューが割り込んだときの保険
    local live_reviews
    live_reviews="$(count_plan_review_sessions)"
    if [[ "$MAX_PLAN_REVIEWS" -gt 0 && "${live_reviews:-0}" -ge "$MAX_PLAN_REVIEWS" ]]; then
      report_job "$job_id" skipped \
        "計画レビューのセッションが上限（$MAX_PLAN_REVIEWS本）に達しているため起動しませんでした（現在 $live_reviews 本）。"
      return 0
    fi
    # `launch_and_report`は起動時間を制限するため、受け取ったコマンドを`timeout`へ渡す。
    # 変数代入をそのまま渡すと`timeout`は実行ファイル名として解釈し、
    # `timeout: failed to run command ‘ISSUE_DECK_CLAUDE_MODEL=sonnet’`で失敗する。
    # `env`を先頭に置けば、timeout配下でもモデル指定を環境変数として渡せる。
    # `auto`はCLIの既定に委ねる値なので、通常の実装・手作業セッションと同じく渡さない。
    # ジョブIDは、起動後にレビューが異常終了したことをセッション自身が報告する宛先（#6293）
    local -a plan_review_env=(env "ISSUE_DECK_PLAN_REVIEW_JOB_ID=$job_id")
    local model_env
    model_env="$(agent_model_env_assignment "$agent" "$claude_local_model" "$codex_model" "$gemini_model")" || {
      report_job "$job_id" failed "受け取ったエージェントが不正です: $agent"
      return 0
    }
    if [[ -n "$model_env" ]]; then
      plan_review_env+=("$model_env")
    fi
    # 公開リポジトリのレビューをDeepSeekで実行する（#6290）。`ISSUE_DECK_CLAUDE_MODEL`は戻し先として残す
    local deepseek_model
    deepseek_model="$(deepseek_review_model_of "$job_json" "$agent")"
    [[ -z "$deepseek_model" ]] || plan_review_env+=("ISSUE_DECK_DEEPSEEK_MODEL=$deepseek_model")
    launch_and_report "$job_id" "$(plan_review_session_name "$repo" "$issue_number")" \
      "計画レビュー（G1）を起動しています" \
      "${plan_review_env[@]}" \
        bash "$PLAN_REVIEW_LAUNCHER" --agent "$agent" "$owner" "$repo" "$issue_number"
    return 0
  fi

  # リポジトリ全体のコードレビュー（#698）。**`local_repo_check`は通さない**（版数の契約は
  # 実装セッション用で、こちらは読むだけ）。cloneが無い場合はランチャー側が理由を出して落ちる。
  #
  # **重複起動の判定に使うセッション名は`<repo>-code-review-<番号>`**（計画レビューと同じ理由で
  # `-issue-`の規約から外してある）。
  if [[ "$kind" == "CODE_REVIEW" ]]; then
    if [[ ! -f "$CODE_REVIEW_LAUNCHER" ]]; then
      report_job "$job_id" failed "コードレビューのランチャーがありません（$CODE_REVIEW_LAUNCHER）。"
      return 0
    fi
    # **本数の上限はここでしか見られない**（計画レビューと同じ。セッションは`count_issue_sessions`に
    # 数えられず、ジョブも起動した時点で閉じる）。**失敗ではなく見送り**として報告する——
    # ガードが正常に働いた結果で、何も壊れていない。見送ったレビューは画面から起こし直せる
    local live_code_reviews
    live_code_reviews="$(count_code_review_sessions)"
    if [[ "$MAX_CODE_REVIEWS" -gt 0 && "${live_code_reviews:-0}" -ge "$MAX_CODE_REVIEWS" ]]; then
      report_job "$job_id" skipped \
        "コードレビューのセッションが上限（$MAX_CODE_REVIEWS本）に達しているため起動しませんでした（現在 $live_code_reviews 本）。"
      return 0
    fi
    # コードレビューは常にClaude Codeで動く（DeepSeekはその接続先を替えたもの。#6290）
    run_code_review_job "$job_id" "$owner" "$repo" "$issue_number" "$(deepseek_review_model_of "$job_json" claude)"
    return 0
  fi

  # 手作業の代行実行（#1828）。**セッションを立てず、tmuxにも触らない。** cloneの有無も
  # 問わない（実行するのはホスト上のコマンドで、worktreeを作るわけではない）。
  if [[ "$kind" == "MANUAL_STEP" ]]; then
    run_manual_step_job "$job_id" "$owner" "$repo" "$issue_number" "$command" \
      "$placeholder_values" "$resolved_command" "$manual_step_run_target"
    return 0
  fi

  # 走っている代行実行の中断（#1882）。**受け取るのは止める対象のジョブidだけ**で、
  # 実行するコマンドは受け取らない（ユニット名はこちらで組み立て直す。`INTERRUPT`・`KILL`が
  # セッション名を組み立て直すのと同じ作法で、任意の`systemctl stop`を流す口にしない）。
  if [[ "$kind" == "MANUAL_STEP_ABORT" ]]; then
    abort_manual_step_job "$job_id" "$(printf '%s' "$job_json" | jq -r '.targetJobId // ""')"
    return 0
  fi

  # 起動しないジョブ（#1332）はここで終わる。**cloneの有無や版数は問わない**
  # （既に立っているセッションを操作するだけで、リポジトリには触らない）。
  if [[ "$kind" != "LAUNCH" ]]; then
    run_control_job "$job_id" "$kind" "$repo" "$issue_number" "$requested_session" "$instruction" "$recovery" "$stash_input"
    return 0
  fi

  # 申告と実態がずれることはある（申告後にcloneを消した、git pullで版数が変わった等）。
  # **失敗の理由をジョブの結果として返す。** ここを省くと無人実行では何も起きないまま終わる。
  if ! local_repo_check "$full_name"; then
    report_job "$job_id" failed "$(local_repo_status_summary "$full_name")"
    return 0
  fi

  # 受け取ったエージェントをサブPC側でも既知の語に絞る（#2505）。issue-deck側でも絞っているが、
  # **ここが環境変数として渡す最後の場所**なので改めて確かめる（`local_session_validate_target`と
  # 同じ多層防御）。**黙って`claude`へ落とさない**——Codexを選んだのにClaude Codeが立つ方が、
  # ジョブの失敗として返るより分かりにくい。
  # 知っている語の一覧は`lib/agent-cli.sh`の`AGENT_CLI_KINDS`。ここで別に持たない（#5728）
  if ! agent_cli_is_known "$agent"; then
    report_job "$job_id" failed "受け取ったエージェントが不正です: $agent"
    return 0
  fi
  case "$codex_model" in
    auto | gpt-6.2-astra | gpt-6.2-sol | gpt-6.1-terra | gpt-6-luna | gpt-6-astra | gpt-6-sol | gpt-5.6-terra | gpt-5.5 | gpt-5.4) ;;
    *)
      report_job "$job_id" failed "受け取ったCodexモデルが不正です: $codex_model"
      return 0
      ;;
  esac

  # エフォートは選ばせないので、IDは標準（-medium）だけを通す
  case "$gemini_model" in
    auto | gemini-helium-medium | gemini-4-hydrogen-medium) ;;
    *)
      report_job "$job_id" failed "受け取ったGeminiモデルが不正です: $gemini_model"
      return 0
      ;;
  esac

  # `set -e`下では`[[ … ]] && …`が偽のときにそこで止まるので、ifで書く
  local agent_label=""
  if [[ "$agent" != "claude" ]]; then
    agent_label="・$(agent_cli_display_name "$agent")"
  fi

  # `ISSUE_DECK_AGENT`は受け口（start-local-session.sh）と、その先の start-issue.sh が読む
  # （#2377）。**引数ではなく環境変数で渡す**のは、この指定を解釈しないリポジトリのランチャーへ
  # 届いても無害にするため（未知のフラグはissue番号として扱われて失敗する。#1076と同じ理由）。
  local -a launch_env=(env "ISSUE_DECK_AGENT=$agent")
  local model_env
  model_env="$(agent_model_env_assignment "$agent" "$claude_local_model" "$codex_model" "$gemini_model")" || {
    report_job "$job_id" failed "受け取ったエージェントが不正です: $agent"
    return 0
  }
  if [[ -n "$model_env" ]]; then
    launch_env+=("$model_env")
  fi
  if [[ -n "$effort" ]]; then
    launch_env+=("ISSUE_DECK_EFFORT=$effort")
  fi
  # 別のAIへの引き継ぎ（#3496）。**要約の書き出しと元セッションの停止は、ここ（起動の直前）で行う。**
  # 受け取った語は`agent`と同じく既知のものに絞る。黙って通常の起動へ落とさない——引き継いだつもりが
  # 何も引き継がれないまま新しいセッションが立つ方が、失敗として返るより分かりにくい。
  local running_message="起動しています（$LOCAL_REPO_PATH$agent_label）"
  if [[ -n "$handoff_from" ]]; then
    if ! agent_cli_is_known "$handoff_from"; then
      report_job "$job_id" failed "受け取った引き継ぎ元のエージェントが不正です: $handoff_from"
      return 0
    fi
    prepare_handoff_launch "$job_id" "$repo" "$issue_number" "$handoff_from" "$handoff_transcript" || return 0
    # 引き継ぎ先は新しい会話で始める。前回の会話の再開（`--resume`）を許すと、引き継ぎ要約と食い違う
    # 古い前提のまま動く（元がClaudeで先もClaudeの、モデルだけを替える引き継ぎでも同じ）。
    launch_env+=("ISSUE_DECK_HANDOFF_FILE=$HANDOFF_FILE_PATH" "ISSUE_DECK_CLAUDE_RESUME=0")
    running_message="引き継いで起動しています（$handoff_from → $agent）"
  fi
  launch_and_report "$job_id" "$(expected_session_name "$repo" "$issue_number")" \
    "$running_message" \
    "${launch_env[@]}" bash "$LAUNCHER" "$owner" "$repo" "$issue_number"
}

# 別のAIへ引き継ぐ前の準備（#3496）。**要約を書いてから元セッションを止める**（順序が逆だと、
# Codexが元のときに転記を引く手掛かり（状態ファイルのスレッドUUID）が消えて要約が作れない）。
# 書けたら`HANDOFF_FILE_PATH`へパスを入れて0を返す。書けない・止められないときは
# ジョブを`failed`で報告して非0を返し、**元セッションには手を付けない**。
#
#   $1 ジョブID / $2 リポジトリ名 / $3 Issue番号 / $4 引き継ぎ元のエージェント / $5 生の転記を添えるか
prepare_handoff_launch() {
  local job_id="$1" repo="$2" issue_number="$3" from_agent="$4" include_transcript="$5"
  local session worktree out
  session="$(expected_session_name "$repo" "$issue_number")"
  out="$(session_handoff_file_path "$repo" "$issue_number")"
  HANDOFF_FILE_PATH="$out"

  # dry-runでは書き出しも停止もしない（`launch_and_report`が同じ理由で起動しない）
  if [[ "$DRY_RUN" -eq 1 ]]; then
    echo "  --dry-run のため引き継ぎ要約は書き出しません（$out）"
    return 0
  fi

  # 対象リポジトリの契約適合ランチャーが引き継ぎ要約を読まないなら、**元のセッションを止める前に**断る
  # （読まないランチャーへ渡すと、要約が付かないまま元だけが止まる）。`start-local-session.sh`の
  # `ISSUE_DECK_AGENT`の検査と同じく、宣言された版数ではなく**実際に走るファイル**を見る。
  # 汎用ランチャー（`LOCAL_REPO_MODE=generic`）はissue-deck自身のスクリプトなので確かめない
  if [[ "${LOCAL_REPO_MODE:-}" == "contract" ]] &&
    ! grep -q 'ISSUE_DECK_HANDOFF_FILE' "$LOCAL_REPO_PATH/scripts/start-issue.sh" 2>/dev/null; then
    report_job "$job_id" failed \
      "対象リポジトリの scripts/start-issue.sh が引き継ぎ要約（ISSUE_DECK_HANDOFF_FILE）を読まないため、引き継ぎは行っていません。元のセッションはそのままです。"
    return 1
  fi

  session_handoff_prune
  worktree="$(session_transcript_cwd "$session" 2>/dev/null || true)"
  if ! session_handoff_build "$from_agent" "$session" "$worktree" "$out" "$include_transcript"; then
    report_job "$job_id" failed "引き継ぎ要約を書き出せませんでした（$out）。元のセッションはそのままです。"
    return 1
  fi

  if tmux_session_names | grep -qxF "$session"; then
    if ! tmux kill-session -t "=$session" 2>/dev/null; then
      report_job "$job_id" failed "元のセッションを停止できませんでした: $session。引き継ぎは行っていません。" "$session"
      return 1
    fi
    # 状態ファイルを残すと、同じ名前で立て直すセッションが前回の`Stop`を引き継いだように見える
    # （`KILL`・reap-sessions.shと同じ後始末）
    session_state_remove "$session"
    # 元のプロセスの後始末（開発サーバーの停止など）が済む前に新しいセッションが同じ作業ディレクトリ・
    # ポートを取り合わないよう、少しだけ待つ
    sleep 3
    LAUNCH_FAILURE_NOTE="元のセッション（$session）は停止済みです。"
  fi
  return 0
}

# 重複起動を確かめてからランチャーを走らせ、tmuxセッションの増分で成否を報告する。
#
# **セッションを立てる種別（`LAUNCH`・`PLAN_REVIEW`・`MANUAL_STEP_SESSION`）で
# 共有する。**
# 違うのは走らせるコマンドと期待するセッション名だけで、重複防止・`running`の報告・差分による
# 成否判定・失敗時の出力の返し方はまったく同じ。分けて持つと、片方だけ直したときに挙動がずれる。
#
# **期待するセッション名を引数で受ける**（#1855）。以前はリポジトリ名とIssue番号から
# `<repo>-issue-<番号>`を組み立てていたが、計画レビューは**実装セッションが動いている最中に
# 起こすもの**で、その名前で重複を見ると必ず「起動済みのため見送り」になる。
#
#   $1 ジョブID / $2 期待するtmuxセッション名 / $3 `running`として画面へ出す文言
#   $4以降 実行するコマンド
# リモートセッション（#4743）の起動・終了。**起動はURLが取れるまで待ってから成功を返す**
# （画面はURLが届いた時点でClaude Codeアプリへ移動する）。取れなければ起こし直し（#5318）、
# それでも取れなくても起動自体は成功として返し、URLは次巡以降のホスト申告（`remoteSessions`）で届ける。
run_remote_session_job() {
  local job_id="$1" kind="$2" owner="$3" repo="$4" session="$5" model="$6" initial_prompt="${7:-}"

  if [[ ! -f "$REMOTE_SESSION_LAUNCHER" ]]; then
    report_job "$job_id" failed "リモートセッションのランチャーがありません（$REMOTE_SESSION_LAUNCHER）。"
    return 0
  fi
  if [[ ! "$session" =~ ^[A-Za-z0-9_-]+-remote-[a-z0-9]{8}$ ]] || ! local_session_validate_target "$owner" "$repo" 1 2>/dev/null; then
    report_job "$job_id" failed "受け取ったリポジトリ・セッション名が不正です: $owner/$repo $session"
    return 0
  fi
  if [[ "$DRY_RUN" -eq 1 ]]; then
    echo "  --dry-run のため実行しません（$kind $session）"
    return 0
  fi

  local output status
  if [[ "$kind" == "REMOTE_SESSION_KILL" ]]; then
    report_job "$job_id" running "リモートセッションを終了しています"
    set +e
    output="$(timeout 120 bash "$REMOTE_SESSION_LAUNCHER" --kill "$owner" "$repo" "$session" </dev/null 2>&1)"
    status=$?
    set -e
    if [[ "$status" -eq 0 ]]; then
      report_job "$job_id" succeeded "$(printf '%s' "$output" | tail -c 1500)" "$session"
    else
      report_job "$job_id" failed "終了できませんでした（終了コード $status）: $(printf '%s' "$output" | tail -c 1500)" "$session"
    fi
    return 0
  fi

  if (( $(count_remote_sessions) >= REMOTE_SESSION_MAX )); then
    report_job "$job_id" failed "同時に動かせるリモートセッションは${REMOTE_SESSION_MAX}本までです。使っていないセッションを終了してください。"
    return 0
  fi

  # 再開（#4874）では、無操作で自動終了した記録に同じ名前が残っていることがある。残すと申告の
  # `remoteSessionsIdleEnded`で起動し直したセッションまで「自動で終了しました」に戻されるため外す
  if [[ -f "$REMOTE_SESSION_IDLE_ENDED_FILE" ]]; then
    awk -F'\t' -v n="$session" '$2 != n' "$REMOTE_SESSION_IDLE_ENDED_FILE" >"$REMOTE_SESSION_IDLE_ENDED_FILE.tmp" 2>/dev/null \
      && mv "$REMOTE_SESSION_IDLE_ENDED_FILE.tmp" "$REMOTE_SESSION_IDLE_ENDED_FILE" 2>/dev/null || true
  fi

  ensure_tmux_server_scope
  report_job "$job_id" running "リモートセッションを起動しています"
  local -a launch_env=(env)
  if [[ -n "$model" && "$model" != "auto" ]]; then
    launch_env+=("ISSUE_DECK_CLAUDE_MODEL=$model")
  fi
  # 最初の指示（#5405）。ランチャーは非空のとき常に新しい会話として起こし、末尾の引数で渡す。
  # URLが取れず起こし直す場合（下の再試行）も同じ値を渡すので、`launch_env`へ入れておく
  if [[ -n "$initial_prompt" ]]; then
    launch_env+=("ISSUE_DECK_REMOTE_INITIAL_PROMPT=$initial_prompt")
  fi
  set +e
  output="$("${launch_env[@]}" timeout "$LAUNCH_TIMEOUT" bash "$REMOTE_SESSION_LAUNCHER" "$owner" "$repo" "$session" </dev/null 2>&1)"
  status=$?
  set -e
  if [[ "$status" -ne 0 ]] || ! tmux has-session -t "=$session" 2>/dev/null; then
    report_job "$job_id" failed "起動できませんでした（終了コード $status）: $(printf '%s' "$output" | tail -c 1500)"
    return 0
  fi

  # URLが出なければ同じ名前で起こし直す（#5318）。Remote Controlの登録は起動時に1回だけで、
  # 失敗したセッションは待っても`bridgeSessionId`が出ない（転記に`bridge-session`行も残らない）。
  # 起こし直しは`tmux kill-session`だけにしてworktreeは残す。ランチャーは会話のある転記だけを
  # `--continue`で続けるので、URLが無く誰も話しかけていないセッションはまっさらに起き直る
  local url="" waited attempt=0
  while :; do
    waited=0
    while (( waited < REMOTE_SESSION_URL_WAIT_SECONDS )); do
      url="$(session_transcript_remote_control_url "$session" 2>/dev/null || true)"
      [[ -n "$url" ]] && break
      # 起動直後にClaude Codeが落ちた（未ログイン・設定の誤りなど）。最後の出力を理由として返す
      if ! tmux has-session -t "=$session" 2>/dev/null; then
        report_job "$job_id" failed "Claude Codeが起動直後に終了しました。DeskMiniで claude を一度起動して状態を確認してください。"
        return 0
      fi
      sleep 3
      waited=$((waited + 3))
    done
    [[ -n "$url" ]] && break
    (( attempt < REMOTE_SESSION_URL_RETRIES )) || break
    attempt=$((attempt + 1))
    echo "  リモートセッション $session のURLが${REMOTE_SESSION_URL_WAIT_SECONDS}秒で出ないため起こし直します（${attempt}/${REMOTE_SESSION_URL_RETRIES}回目）"
    report_job "$job_id" running "Claude CodeアプリのURLが取れないため、起こし直しています（${attempt}/${REMOTE_SESSION_URL_RETRIES}回目）"
    tmux kill-session -t "=$session" 2>/dev/null || true
    set +e
    output="$("${launch_env[@]}" timeout "$LAUNCH_TIMEOUT" bash "$REMOTE_SESSION_LAUNCHER" "$owner" "$repo" "$session" </dev/null 2>&1)"
    status=$?
    set -e
    if [[ "$status" -ne 0 ]] || ! tmux has-session -t "=$session" 2>/dev/null; then
      report_job "$job_id" failed "起こし直せませんでした（終了コード $status）: $(printf '%s' "$output" | tail -c 1500)"
      return 0
    fi
  done

  local extra=""
  if [[ -n "$url" ]]; then
    extra="$(jq -cn --arg u "$url" '{remoteControlUrl: $u}')"
    report_job "$job_id" succeeded "リモートセッション $session を起動しました" "$session" "$extra"
  else
    report_job "$job_id" succeeded "リモートセッション $session を起動しました（URLはまだ取れていません）" "$session"
  fi
}

# 生きているペインが1つも無いセッションを、最後の出力をログへ残して畳む。無い・動いているなら何もしない。
discard_dead_tmux_session() {
  local session="$1" alive
  tmux has-session -t "=$session" 2>/dev/null || return 0
  alive="$(tmux list-panes -s -t "=$session" -F '#{pane_dead}' 2>/dev/null | grep -cv '^1$' || true)"
  [[ "${alive:-0}" -eq 0 ]] || return 0
  echo "  前回のtmuxセッション「$session」は終了したまま残っていたので畳みます。最後の出力:"
  tmux capture-pane -p -t "$session:" 2>/dev/null | grep -v '^$' | tail -n 15 | sed 's/^/    /' || true
  tmux kill-session -t "=$session" >/dev/null 2>&1 || true
}

# この巡でセッションを1つ以上起動できたか（#5656）。`run_once`がジョブの処理後に見て、
# 立ったばかりのセッションをその場で報告し直す。報告は巡の冒頭（取得より前）にしか無いため、
# 立てただけだと次の巡まで（実測で約1分）画面にセッションが出ず、「起動しました」なのに
# 何も動いていないように見えていた
SESSION_LAUNCHED_IN_SWEEP=0

launch_and_report() {
  local job_id="$1" expected_session="$2" running_message="$3"
  shift 3

  # `prepare_handoff_launch`が直前にセットしたグローバル変数を、成否に関わらずここで
  # 消費してすぐ消す。成功時に消し忘れると次の無関係なジョブの失敗メッセージへ紛れ込むため、
  # 失敗時にだけ使う`local`変数へ移し替える。
  local failure_note="${LAUNCH_FAILURE_NOTE:-}"
  LAUNCH_FAILURE_NOTE=""

  # 重複起動の防止（#1179）。同じIssueのtmuxセッションが既にあるなら起動しない。
  # issue-deck側のactiveKeyとは別の層で、**手元のターミナルから直接起動した分**まで拾える
  # （そちらはissue-deckにジョブとして残らないため、DB側の制約では防げない）。
  #
  # **リポジトリ名まで含めて突き合わせる**（#1224）。Issue番号はリポジトリごとに振られるため、
  # 番号だけ（`*-issue-<番号>`）で見ると、別リポジトリの同じ番号のセッションが動いているだけで
  # 起動を断ってしまう。起動できるリポジトリが1つだった間は表に出なかったが、増やした時点で
  # 番号の衝突はほぼ確実に起きる。セッション名の規約は`<リポジトリ名>-issue-<番号>`
  # （docs/multi-agent/local-quick-start.md「セッション名」）。
  local before after new_sessions
  # 前回の失敗で`remain-on-exit`の死んだペインだけが残ったセッションは先に畳む（#6293）。残すと
  # 「既に動いています」で見送られ、二度と起動しない。起動の成否は一覧の増分で見るので、
  # `before`を取る前に畳む（ランチャーが同じ名前で作り直すと増分に出ない）
  [[ "$DRY_RUN" -eq 1 ]] || discard_dead_tmux_session "$expected_session"
  before="$(tmux_session_names)"
  if printf '%s\n' "$before" | grep -qxF "$expected_session"; then
    # **失敗ではなく見送り（#1229）。** ガードが正常に働いた結果で、何も壊れていない。
    # `failed`で報告すると画面が赤い「失敗」になり、ログと突き合わせるまで起動できなかったのか
    # どうか判断できない（#1224で実際に起きた）
    report_job "$job_id" skipped "同じIssueのtmuxセッションが既に動いています: $expected_session" "$expected_session"
    return 0
  fi

  if [[ "$DRY_RUN" -eq 1 ]]; then
    echo "  --dry-run のため起動しません（$*）"
    return 0
  fi

  # **ランチャーを走らせる前に、tmuxサーバーを別のcgroupへ出しておく**（#1935）。ここを通らないと
  # サーバーを起こすのはランチャーの`tmux new-session`になり、pollerと同じcgroupに入る。
  # 直前の`reap_sessions`で最後のセッションが畳まれてサーバーが落ちていることもあるため、
  # 起動時に1度だけでは足りず、起動のたびに確かめる（動いていれば何もしない）。
  ensure_tmux_server_scope

  report_job "$job_id" running "$running_message"

  # 起動の出力は失敗時にジョブの結果として返すため取っておく。
  # stdinを閉じるのは、systemd配下には端末が無く、受け口の異常終了時の `read` 待ちへ
  # 落ちないようにするため。
  # 起動が固まってもポーリングごと止まらないよう上限を掛ける。冷えた状態からの依存インストールを
  # 含めても数分で終わる（#1177の実測）ため、既定の15分は十分な余裕がある。
  #
  # `ISSUE_DECK_SESSION_REAPABLE=1` は「このセッションはジョブとして起動した」という印で、
  # 自動回収（#1256）の対象になるのはこれが付いたセッションだけ。**この経路でしか渡さない。**
  # 手元のターミナルから直接`start-issue.sh`を叩いたセッションはissue-deck側にジョブとして
  # 残らないため、勝手に畳むと「なぜ消えたのか」を画面から辿れない。
  local output_file launch_status
  output_file="$(mktemp)"
  set +e
  ISSUE_DECK_SESSION_REAPABLE=1 \
    timeout "$LAUNCH_TIMEOUT" "$@" \
    </dev/null >"$output_file" 2>&1
  launch_status=$?
  set -e

  after="$(tmux_session_names)"
  new_sessions="$(comm -13 <(printf '%s\n' "$before") <(printf '%s\n' "$after") | grep -v '^$' || true)"

  if [[ -n "$new_sessions" ]]; then
    local session
    session="$(printf '%s\n' "$new_sessions" | head -1)"
    report_job "$job_id" succeeded "tmuxセッション $session を起動しました" "$session"
    # 起動したセッションを、次の巡回を待たずにこの巡の終わりで報告する（#5656）
    SESSION_LAUNCHED_IN_SWEEP=1
  else
    # 起動の出力をそのまま返す。受け口は「何を直せばよいか」まで書いて止まるため、
    # 画面にそのまま出せば原因が分かる。
    local message
    message="$(tail -c 1500 "$output_file")"
    # 出力は`report_job`が報告と同じ文字列で標準エラーへ出す（#1228）。
    report_job "$job_id" failed "起動できませんでした（終了コード $launch_status）: $message ${failure_note}"
  fi
  rm -f "$output_file"
}

# --- 1巡 ----------------------------------------------------------------------
# 申告 → claim → 起動。**1巡の失敗でプロセスを終わらせない**（常駐時は次の巡で復帰できる）。
run_once() {
  announce || return 1

  # 終わった実装セッションの開発サーバーを回収する（#1223）。
  # **claimより先に行う。** サブPCは並行3本が上限（#1177・載せ替え後の実測は#1812）で、
  # 掴んだままの開発サーバーがあると新しいジョブを取っても起こせない。取りに行く前に空けておく。
  reap_dev_servers
  claim_out_of_band_between_sweeps

  # 作業が終わったセッションそのものを畳む（#1256）。**開発サーバーの回収の後に行う。**
  # 畳めば`run-issue-session.sh`のtrapが開発サーバーも止めるが、trapを通れなかったぶんは
  # 次の巡で孤児として回収される。
  reap_sessions
  claim_out_of_band_between_sweeps

  # マージ済みworktreeを掃除する（#1716）。**セッションの回収の後に行う。** 直前に畳んだ
  # セッションのworktreeを、同じ巡でそのまま消せる（セッションが動いている間は消えない）。
  # 毎巡ではなく WORKTREE_CLEANUP_INTERVAL_MINUTES の間隔でだけ実際に走る。
  reap_worktrees
  claim_out_of_band_between_sweeps

  # リモートセッション（#4743）のうち、tmuxが無くなったもののworktreeを片付ける。作業が残って
  # いるものは消さない（判定はランチャー）。数本しか無いので毎巡でよい
  if [[ -f "$REMOTE_SESSION_LAUNCHER" && "$DRY_RUN" -ne 1 ]]; then
    # 無操作のものを先に畳む（#4871）。畳んだworktreeは次の`--sweep`ではなく`--kill-name`が片付ける
    reap_idle_remote_sessions || true
    timeout 120 bash "$REMOTE_SESSION_LAUNCHER" --sweep </dev/null || true
  fi
  claim_out_of_band_between_sweeps

  # 掃除で消えなかったworktreeの`node_modules`をハードリンクへまとめる（#2124）。
  # **掃除の後に行う。** 消えるworktreeを走査しても無駄になる。既定は1日1回で、
  # 走査自体は別プロセスへ出すのでこの巡は待たない。
  reap_node_modules_duplicates
  claim_out_of_band_between_sweeps

  # 起動済みセッションの状態を報告する（#1217）。**claimより先に行う**。
  # ここで失敗しても続けるが、先に出しておくと「取りに行く前の状態」が残り、
  # 起動が失敗したときの前後関係が読める。
  report_sessions
  claim_out_of_band_between_sweeps

  if [[ "$ANNOUNCE_ONLY" -eq 1 ]]; then
    return 0
  fi

  # コンフリクトしたPRの巡回検知をissue-deckへ促す（#2116）。**dry-runでは呼ばない**
  # （ワークフローの起動という外向きの副作用があるため）。
  if [[ "$DRY_RUN" -eq 0 ]]; then
    # 終わったCodexセッションをリモート一覧から外し、デーモンを見張る（#3357）。**dry-runでは
    # 呼ばない**（スレッドのアーカイブとデーモンの起動という副作用があるため）
    tidy_codex_remote_control
    claim_out_of_band_between_sweeps
    sweep_pull_request_conflicts
    claim_out_of_band_between_sweeps
    sweep_pull_request_auto_repairs
    claim_out_of_band_between_sweeps
    # 公開フローの前進（#5713）。**dry-runでは呼ばない**（本番への公開という副作用があるため）。
    sweep_publications
    claim_out_of_band_between_sweeps
    # 実装セッションの依存待ち（#4321）。**dry-runでは呼ばない**（セッションへの再開指示と
    # Issueコメントという外向きの副作用があるため）。
    sweep_dependency_waits
    claim_out_of_band_between_sweeps
    # 親Issueの自動実行（#4536）。**dry-runでは呼ばない**（子の実装セッションを起動する副作用があるため）。
    sweep_parent_runs
    claim_out_of_band_between_sweeps
    sweep_codex_pull_request_reviews
    claim_out_of_band_between_sweeps
    # iOS配布失敗の巡回検知（#3745）。**dry-runでは呼ばない**（Issueの起票という外向きの副作用があるため）。
    sweep_ios_distribution_failures
    sweep_required_checks_drift
    claim_out_of_band_between_sweeps
    # デプロイ起動漏れの巡回検知と起動し直し（#2703）。**dry-runでは呼ばない**
    # （本番デプロイの起動という外向きの副作用があるため）。
    sweep_deploy_launches
    claim_out_of_band_between_sweeps
    # 共通知識の反映PRの自動マージ（#3645）。**dry-runでは呼ばない**（共有知識リポジトリへの
    # マージという外向きの副作用があるため）。
    sweep_knowledge_promotions
    claim_out_of_band_between_sweeps
    # 進捗の取り残しの巡回回収（#2294）。**dry-runでは呼ばない**（進捗の書き換えと
    # コメント投稿という外向きの副作用があるため）。
    sweep_progress
    claim_out_of_band_between_sweeps
    # 本番マージ待ちの巡回通知（#2376）。**dry-runでは呼ばない**（Push通知という
    # 外向きの副作用があるため）。
    sweep_release_merges
    claim_out_of_band_between_sweeps
    # 添付画像の参照の巡回収集と後始末（#2475）。**dry-runでは呼ばない**（ファイルの
    # 移動・削除という取り消しの効かない副作用があるため）。
    sweep_uploaded_images
    claim_out_of_band_between_sweeps
    # ローカルセッションのトークン使用量を報告する（#2504）。**dry-runでは呼ばない**
    # （画面に出る記録が増えるため）。毎巡ではなく SESSION_USAGE_INTERVAL_MINUTES の
    # 間隔でだけ実際に走る。
    report_session_usage
    report_gemini_session_usage
    claim_out_of_band_between_sweeps
    # 動いているセッションだけの報告（#3135）。速い巡回が無効（`DISPATCH_FAST_POLL_INTERVAL_SECONDS=0`）
    # でもここで回る（その場合の刻みは重い巡回の間隔になる）。
    report_live_session_usage
    claim_out_of_band_between_sweeps
    # Codexのプラン枠も同じ間隔で報告する（#2535）。Claudeの転記が無いホストでも独立して動く。
    report_codex_usage
    claim_out_of_band_between_sweeps
    # Gemini（Antigravity CLI）の利用枠も同じ間隔で報告する（#6874）。
    report_gemini_usage
    claim_out_of_band_between_sweeps
  fi

  # APIエラー（529等）で中断したセッションを再開する（#1971）。**回収と報告の後に行う。**
  # 畳まれたセッションへ送りに行かず、報告には再開前の状態が残る（前後関係が読める）。
  resume_interrupted_sessions
  claim_out_of_band_between_sweeps

  # ツールを呼び出したつもりでテキストに書いただけで、実際には呼ばれていないまま止まった
  # セッションを送り直し、駄目なら引き上げる（#2655・#2896）。同じ理由で回収・報告の後に行う。
  recover_tool_call_stalled_sessions
  claim_out_of_band_between_sweeps

  # Claude Codeのログイン切れを検知し、切れている間は新規起動を見送る（#5320）。
  check_login_expiry

  # Codexのターンが開始したまま閉じず、更新が止まったセッションを送り直し、駄目なら
  # 引き上げる（#3174）。同じ理由で回収・報告の後に行う。
  recover_codex_turn_stalled_sessions
  claim_out_of_band_between_sweeps

  # セッションが上限に達している間は起動ジョブを取りに行かない（#1361）。
  # **回収より前ではなく、回収の後に見る。** 直前の reap_sessions で空いたぶんを反映させたい。
  #
  # 取りに行かなくても起動ジョブは消えない。`expireStaleDispatchJobs()` が掃くのは CLAIMED と
  # RUNNING、それに古びた制御ジョブ（#1332）だけで、QUEUEDの起動ジョブは対象外のため、
  # 空きができた次の巡でそのまま取りに行ける。
  #
  # **上限に達していても取りに行くのをやめない**（#1332）。`maxJobs: 0`で「起動ジョブは要らない」
  # と伝え、停止・終了の制御ジョブだけを受け取る。上限に達しているのは**セッションを畳みたい
  # ときそのもの**で、ここで何も取りに行かないと、画面から押した停止が届かないまま5分で失効する。
  #
  # **本数に空きがあっても、メモリ・SWAPが逼迫していれば同じく見送る**（#2095）。上限が見ている
  # のは本数だけで、実際の空きメモリではない。重い作業が重なっているところへ足すと、12本に
  # 届く前にホストごと止まる（2026-08-14に実際に起きている）。判定に使うのは`announce`が
  # この巡の入口で集めた使用率で、**画面に出ている数字と同じもの**。
  #
  # **計画レビューだけは本数上限とは別の枠で受け取る**（#3772）。計画レビューは
  # `DISPATCH_MAX_SESSIONS`に数えず`DISPATCH_MAX_PLAN_REVIEWS`で別に絞っているのに、払い出しだけ
  # 起動枠に混ぜていたため、12/12の間は計画の承認を待つセッションが枠を埋めたまま、そのレビューが
  # 何時間も`QUEUED`で待たされた。空き本数を`planReviewMaxJobs`で送り、それを超えたぶんは
  # 見送り（`skipped`）にせず`QUEUED`のまま次の巡を待たせる。**メモリ逼迫の見送りは計画レビューにも効かせる**
  local live_sessions claim_max_jobs claim_plan_reviews ios_sweep_ok=1
  live_sessions="$(count_issue_sessions)"
  claim_max_jobs="$MAX_JOBS"
  claim_plan_reviews="$(plan_review_slots)"
  if [[ -n "$LAUNCH_HOLD_MESSAGE" ]]; then
    echo "$LAUNCH_HOLD_MESSAGE"
    claim_max_jobs=0
    claim_plan_reviews=0
  elif [[ -n "$LOGIN_EXPIRY_MESSAGE" ]]; then
    # 起動してもすぐ同じエラーで止まる（計画レビューも同じ）。見送った起動はQUEUEDのまま残る
    echo "$LOGIN_EXPIRY_MESSAGE"
    claim_max_jobs=0
    claim_plan_reviews=0
  elif [[ "$live_sessions" -ge "$MAX_SESSIONS" ]]; then
    echo "セッションが上限に達しているため、起動ジョブは取りに行きません（$live_sessions/$MAX_SESSIONS 本。計画レビューは別枠で空き $claim_plan_reviews 本）。"
    claim_max_jobs=0
  elif [[ -n "$SESSION_CAP_EFFECTIVE" && "$SESSION_CAP_EFFECTIVE" -lt "$MAX_SESSIONS" && "$live_sessions" -ge "$SESSION_CAP_EFFECTIVE" ]]; then
    # 空きメモリで絞った上限（#3780）。**メモリを理由に止める以上、計画レビューも#2095の見送りと同じく
    # 止める**。静的な上限の分岐は計画レビューを別枠で残す（#3772）ので、ここは独立させている
    echo "空きメモリが少ないため、起動ジョブは取りに行きません（$live_sessions/$SESSION_CAP_EFFECTIVE 本。上限は最大 $MAX_SESSIONS 本）。"
    claim_max_jobs=0
    claim_plan_reviews=0
    ios_sweep_ok=0
  fi

  # iOS事前検証の巡回は、AI起動枠・保留・払い出しの有無と切り離す（#4202）。Mac側の検証は
  # サブPCのAIセッションを増やさないため、止めるのは実際のメモリ不足だけ。二重起動はflockが防ぐ
  if [[ "$ios_sweep_ok" -eq 1 ]]; then sweep_ios_prechecks; fi

  local claim_payload jobs_json job_count job
  # `gpt61CodexModels`は、下の`run_job`の許可リストと各ランチャーが新世代のCodexモデルIDを受け付ける
  # という申告（#5674）。送らないpollerへは、issue-deckが旧世代の同格IDで払い出す
  claim_payload="$(jq -n --arg host "$HOST_NAME" --argjson maxJobs "$claim_max_jobs" \
    --argjson planReviewMaxJobs "$claim_plan_reviews" \
    '{host: $host, maxJobs: $maxJobs, planReviewMaxJobs: $planReviewMaxJobs, gpt61CodexModels: true}')"
  if ! api_call POST /api/dispatch/claim "$claim_payload"; then
    report_api_failure "ジョブの取得に失敗しました"
    return 1
  fi

  jobs_json="$API_RESPONSE_BODY"
  job_count="$(printf '%s' "$jobs_json" | jq '.jobs | length')"
  if [[ "$job_count" -eq 0 ]]; then
    echo "取得できるジョブはありません。"
    return 0
  fi

  echo "$job_count 件のジョブを取得しました。"
  run_claimed_jobs "$jobs_json"
  exec_pending_self_update
  return 0
}

# 重い巡回で取得したジョブを順に実行する。**セッションを1つでも起動できたら、その場で
# セッションを報告し直す**（#5656）。報告は巡の冒頭（取得より前）にしか無く、立てただけだと
# 次の巡まで（実測で約1分）画面にセッションが出ない。その間ジョブは「起動しました」で終わって
# いるため、Issue詳細が開始ボタンを出し直し、起動していないように見えていた。
# 報告に失敗しても巡回は止めない（次の巡で報告される）
run_claimed_jobs() {
  local jobs_json="$1" job
  SESSION_LAUNCHED_IN_SWEEP=0
  while IFS= read -r job; do
    [[ -n "$job" ]] || continue
    run_job "$job"
  done < <(printf '%s' "$jobs_json" | jq -c '.jobs[]')
  if [[ "$SESSION_LAUNCHED_IN_SWEEP" -eq 1 ]]; then
    SESSION_LAUNCHED_IN_SWEEP=0
    report_sessions || true
  fi
}

# --- 軽い巡回（#2413）----------------------------------------------------------
# 上の`run_once`から**ジョブの取得だけ**を抜き出したもの。重い巡回の待ち時間の合間に呼ぶ。
#
# **取りに行くのは枠外のジョブだけ**（`maxJobs: 0`）。手作業の代行実行・停止・追加指示・
# チェックアウトの更新はtmuxを叩くか別のcgroupへ逃がすだけで、枠も本数も消費しない。
# 一方、セッションを立てる起動ジョブは、払い出してよいかの判定が`announce`がこの巡の入口で
# 集めた使用率（#2095）と生きている本数（#1361）に依存する——それらは重い巡回でしか
# 更新されないので、ここで取りに行くと古い材料で判定することになる。立ち上がりに分単位
# かかる以上、数十秒早く取りに行く利得も小さい。
#
# **`fast: true`を添える。** issue-deck側は30秒に1回来る前提の処理（確認待ちPush通知の巡回）を
# `claim`に相乗りさせているため、これを名乗って省いてもらう。古いissue-deckは未知のキーとして
# 無視するだけなので、受け口が新しくなるのを待たずに入れてよい。
#
# **ジョブを取れなかったときは何も出さない。** 3秒ごとに「取得できるジョブはありません」を
# 出すとjournalが10倍に膨らみ、重い巡回の記録が読めなくなる。失敗も黙って諦める（同じ宛先の
# 失敗は、同じ間隔で回っている重い巡回が`report_api_failure`で出す）。
#
# **`curl`自身の`--show-error`もここでは捨てる。** issue-deckはデプロイのたびに落ちるので、
# 繋がらない数十秒のあいだ`Failed to connect`が10倍の勢いで積まれる。
#
# **引数`--no-exec`は重い巡回の途中から呼ぶとき用**（#5268）。自己更新ジョブを受け取っても
# ここでは入れ替えず、`SELF_UPDATE_EXEC_PENDING`を立てたまま`run_once`の完了後に任せる
# （途中で`exec`すると、その巡の報告・起動が届かないまま消える。`maybe_auto_self_update`と同じ理由）。
LAST_OUT_OF_BAND_CLAIM_AT=0
claim_out_of_band() {
  local payload jobs_json job_count job
  LAST_OUT_OF_BAND_CLAIM_AT="$(date +%s)"
  payload="$(jq -n --arg host "$HOST_NAME" '{host: $host, maxJobs: 0, fast: true}')"
  api_call POST /api/dispatch/claim "$payload" 2>/dev/null || return 0

  jobs_json="$API_RESPONSE_BODY"
  job_count="$(printf '%s' "$jobs_json" | jq '.jobs | length' 2>/dev/null || printf '0')"
  [[ "$job_count" =~ ^[1-9][0-9]*$ ]] || return 0

  echo "$job_count 件のジョブを取得しました（軽い巡回）。"
  while IFS= read -r job; do
    [[ -n "$job" ]] || continue
    run_job "$job"
  done < <(printf '%s' "$jobs_json" | jq -c '.jobs[]')
  [[ "${1:-}" == "--no-exec" ]] || exec_pending_self_update
  return 0
}

# 重い巡回（`run_once`）の巡回処理の合間に挟む軽い巡回（#5268）。
#
# 重い巡回は約20個の巡回処理を直列に回し、1周に平均40秒前後・長いと数分かかる。その間は
# `wait_between_polls`の軽い巡回が止まるため、アプリ内AIのCodex実行（`CHAT_TURN`）が
# 受け取り待ちの上限（issue-deck側で30〜60秒）を過ぎて「サブPCがジョブを受け取りませんでした」
# になっていた（本番のAI推奨の失敗はすべてこれだった）。
#
# **前回の軽い巡回から`FAST_POLL_INTERVAL`秒以上空いたときだけ取りに行く**ので、待ち時間中と
# 同じ頻度に収まる。取りに行くのは枠外ジョブだけ（`claim_out_of_band`と同じ）で、自己更新の
# 入れ替えは`run_once`の完了後に任せる（`--no-exec`）。`--once`・申告だけ・軽い巡回の無効化では
# 何もしない（どれも待ち時間の軽い巡回を持たない経路で、振る舞いを変えない）。
claim_out_of_band_between_sweeps() {
  [[ "$FAST_POLL_INTERVAL" -gt 0 && "$ANNOUNCE_ONLY" -eq 0 && "$ONCE" -eq 0 ]] || return 0
  (( $(date +%s) - LAST_OUT_OF_BAND_CLAIM_AT >= FAST_POLL_INTERVAL )) || return 0
  claim_out_of_band --no-exec
}

# --- 即時通知（#4200） --------------------------------------------------------------
# 受信サービス（`scripts/dispatch-wake-receiver.mjs`・別のsystemd unit）が起床ファイルを更新したら、
# 待ち時間を打ち切って次の巡回を前倒しする。**通知はキューを見に行く合図だけ**で、取得・認証・
# ホスト能力・実行枠・二重実行の防止は従来の`claim`経路がそのまま行う。通知が来なくても
# 定期巡回は止まらない（heartbeat・停止セッション回復などの定期保守はこの巡回に載っている）。
# 受信サービスはpoller本体と別プロセスなので、再起動しても実行中のセッションに触れない。
WAKE_FILE="${DISPATCH_WAKE_FILE:-${XDG_RUNTIME_DIR:-/tmp}/issue-deck-dispatch-wake}"
# 通知が集中しても巡回を連打しない最小間隔（秒）。間に入った通知は次の巡回に畳む
WAKE_MIN_GAP_SECONDS="$(require_non_negative_int DISPATCH_WAKE_MIN_GAP_SECONDS "${DISPATCH_WAKE_MIN_GAP_SECONDS:-}" 5)"
LAST_RUN_ONCE_END=0

# 起床ファイルがあり、前回の巡回から最小間隔が空いていれば、ファイルを消して0を返す
consume_wake() {
  [[ "$ANNOUNCE_ONLY" -eq 0 && "$DRY_RUN" -eq 0 ]] || return 1
  [[ -f "$WAKE_FILE" ]] || return 1
  (( $(date +%s) - LAST_RUN_ONCE_END >= WAKE_MIN_GAP_SECONDS )) || return 1
  local sent now_ms
  sent="$(head -c 20 "$WAKE_FILE" 2>/dev/null || true)"
  sent="${sent//[!0-9]/}"
  rm -f "$WAKE_FILE" 2>/dev/null || true
  now_ms="$(date +%s%3N)"
  if [[ -n "$sent" ]]; then
    echo "即時通知を受けて巡回を前倒しします（保存から $((now_ms - sent))ms）"
  else
    echo "即時通知を受けて巡回を前倒しします"
  fi
  return 0
}

# `step`秒待つ。通知を受けたら0.5秒以内に0を返し、満了またはシャットダウンなら1を返す
sleep_or_wake() {
  local ticks=$(( $1 * 2 )) i
  for (( i = 0; i < ticks; i++ )); do
    sleep 0.5 &
    wait $! 2>/dev/null || true
    [[ "$SHUTDOWN" -eq 0 ]] || return 1
    consume_wake && return 0
  done
  return 1
}

# 重い巡回の合間の待ち。**まとめて`sleep`せず、軽い巡回を挟みながら刻む**（#2413）。
# `sleep`を子プロセスとして待つのは、systemdからの停止（SIGTERM）で待ち時間の途中でも
# 素直に終われるようにするため（刻んでも、刻みの途中で受けたシグナルで抜ける）。
#
# **申告だけ（`--announce-only`）では取りに行かない。** 何も起動しないと言っている経路で
# ジョブを掴むと、掴んだまま失効するだけになる。
wait_between_polls() {
  local remaining="$POLL_INTERVAL" step
  while [[ "$remaining" -gt 0 && "$SHUTDOWN" -eq 0 ]]; do
    step="$remaining"
    if [[ "$FAST_POLL_INTERVAL" -gt 0 && "$FAST_POLL_INTERVAL" -lt "$remaining" ]]; then
      step="$FAST_POLL_INTERVAL"
    fi
    if sleep_or_wake "$step"; then
      # 即時通知（#4200）を受けた。待ちを打ち切って、呼び出し元の重い巡回（`run_once`）を前倒しで回す。
      # **その前に枠外ジョブを1回だけ取りに行く**（#5268）。`run_once`の取得は巡回処理を全部
      # 回した最後なので、通知の主（アプリ内AIの`CHAT_TURN`など）が数十秒待たされ、受け取り待ちの
      # 上限を過ぎていた。取得に失敗しても重い巡回はそのまま回す（`claim_out_of_band`は失敗で0を返す）
      if [[ "$FAST_POLL_INTERVAL" -gt 0 && "$ANNOUNCE_ONLY" -eq 0 ]]; then
        claim_out_of_band
      fi
      return 0
    fi
    remaining=$((remaining - step))
    [[ "$SHUTDOWN" -eq 0 ]] || break
    if [[ "$FAST_POLL_INTERVAL" -gt 0 && "$ANNOUNCE_ONLY" -eq 0 ]]; then
      claim_out_of_band
      # 動いているセッションの使用量（#3135）。20秒の刻みを出すため、30秒の重い巡回ではなく
      # 速い巡回に載せる。**dry-runでは呼ばない**（`report_session_usage`と同じ理由）
      [[ "$DRY_RUN" -eq 1 ]] || report_live_session_usage
    fi
  done
}

# tmuxサーバーを別のcgroupで起こしておく（#1935）。起動のたびにも確かめる（launch_and_report）が、
# ここで先に置いておくと、手元のターミナルから直接`start-issue.sh`を叩いたセッションも同じ
# サーバーにぶら下がり、pollerの再起動と無関係でいられる。
# **申告だけ・dry-runでは起こさない**（何も起動しないと言っている経路で状態を作らない）。
if [[ "$ANNOUNCE_ONLY" -eq 0 && "$DRY_RUN" -eq 0 ]]; then
  ensure_tmux_server_scope
fi

if [[ "$ONCE" -eq 1 ]]; then
  run_once
  exit $?
fi

# --- 常駐 ----------------------------------------------------------------------
# systemdからの停止（SIGTERM）で待ち時間の途中でも素直に終わるようにする。
# `sleep`を子プロセスとして待ち、シグナルで割り込めるようにしておく（`wait_between_polls`）。
SHUTDOWN=0
trap 'SHUTDOWN=1' TERM INT
# 起動時に残っていた起床ファイルは捨てる（起動直後の`run_once`がキューを確認する）
rm -f "$WAKE_FILE" 2>/dev/null || true

if [[ "$FAST_POLL_INTERVAL" -gt 0 ]]; then
  echo "ポーリングを開始します（間隔 ${POLL_INTERVAL} 秒・枠外ジョブは ${FAST_POLL_INTERVAL} 秒・ホスト $HOST_NAME・宛先 $BASE_URL）"
else
  echo "ポーリングを開始します（間隔 ${POLL_INTERVAL} 秒・ホスト $HOST_NAME・宛先 $BASE_URL）"
fi
while [[ "$SHUTDOWN" -eq 0 ]]; do
  # 1巡が失敗しても止めない。issue-deckが再起動中・ネットワークが一時的に切れた、といった
  # 理由で落ちるたびにプロセスごと終わると、復帰までポーリングが空く
  run_once || true
  LAST_RUN_ONCE_END="$(date +%s)"
  [[ "$SHUTDOWN" -eq 0 ]] || break
  # 巡回処理の合間の軽い巡回（#5268）が自己更新ジョブを受け取ると、入れ替えは保留されたまま
  # `run_once`を抜ける（最後の取得が「ジョブなし」で戻ると、そこでも入れ替えない）。巡が完全に
  # 終わったここで行う
  exec_pending_self_update
  # **`run_once`の直後に置く**（#4118）。`wait_between_polls`の中でもclaimが走るため、そこに
  # 入れるとジョブを掴んだまま入れ替わる
  maybe_auto_self_update
  wait_between_polls
done

echo "ポーリングを終了しました。"
