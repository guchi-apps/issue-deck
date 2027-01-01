#!/usr/bin/env bash
# 実装セッション（tmux）の状態ファイル（#1256）。
#
# 誰が書いて誰が読むか:
#   scripts/run-issue-session.sh  起動時に記述子（<セッション名>.session）と、Claude Codeがまだ
#                                 開始していない印（<セッション名>.starting、#1465）を書き、終了時に消す
#   scripts/session-notify.sh     Claude Codeのフックから、最後のイベント（<セッション名>.event）と
#                                 `00.check-user`を付けた印（<セッション名>.check-user、#1342・#1417）を書く。
#                                 **この印だけはセッションが終わっても消さない**（#1905。同じIssueで
#                                 起こし直したセッションが引き継いで外せるようにするため）。
#                                 いま何をしているか（<セッション名>.step、#2705）も書く。
#                                 `SessionStart`では`.starting`を消し、Codexのセッションなら
#                                 `codex queue`と`codex resume`の宛先
#                                 （<セッション名>.codex-thread、#2519・#2520）を書く
#   scripts/claude-mods/input-state  Claude Codeのmodが、`session.state`と入力欄が空かを
#                                 （<セッション名>.input、#6846）書き続ける。pollerが読む
#   scripts/reap-sessions.sh      両方を読み、作業が終わったセッションを畳む。畳む条件が揃って
#                                 猶予待ちになったセッションには、その予定（<セッション名>.reap、#1817）を書く
#   scripts/subpc-dispatch-poller.sh  `.starting`を読み、起動確認で止まっているセッションを報告する（#1465）。
#                                 `.reap`も読み、畳む予定を報告する（#1817）。`.step`も読み、
#                                 いま何をしているかを報告する（#2705）
#
# **キーはtmuxのセッション名。** 回収側がtmuxから得られる唯一の識別子で、worktreeの置き場は
# リポジトリごとに違い（`~/apps/<リポジトリ名>-worktrees`）、Issue番号はリポジトリごとに振られるため
# 番号だけでは別リポジトリのセッションと衝突する（#1224）。
#
# **`Stop`フックの時刻はこれまでどこにも残っていなかった。** #1219 の報告は外へ投げるだけで、
# 報告先を設定していないホストでは何も残らない。「最後のStopからの経過時間」を回収の判定材料に
# するには、報告とは別にホスト側へ記録する必要がある。
#
# 形式をJSONにしないのは、読むのがシェルスクリプトだけで、回収スクリプトに`jq`・`python3`への
# 依存を持ち込みたくないため。値は改行を含まない1行の `key=value` にする。
# **読むときに`source`しない**（状態ファイルが書き換えられた場合にコードとして動くのを避ける）。
#
# このファイル自体は実行せず、source して使う。

# 置き場。`~/.config/issue-deck/`（設定）とworktree置き場（成果物）のどちらでもない、
# 「消えても作り直せる状態」なのでXDGのstateディレクトリに置く。
session_state_dir() {
  printf '%s' "${ISSUE_DECK_SESSION_STATE_DIR:-$HOME/.local/state/issue-deck/sessions}"
}

# tmuxのセッション名をファイル名として扱ってよいか。
# 名前はtmuxから読んだ値がそのまま来る（人が手で立てたセッションも混ざる）ため、パス区切りや
# 先頭のドットを含むものは弾く。ランチャーが付ける`<リポジトリ名>-issue-<番号>`は必ず通る。
session_state_name_ok() {
  local name="${1:-}"
  [[ -n "$name" ]] || return 1
  [[ "$name" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]*$ ]]
}

session_state_descriptor_file() {
  session_state_name_ok "${1:-}" || return 1
  printf '%s/%s.session' "$(session_state_dir)" "$1"
}

session_state_event_file() {
  session_state_name_ok "${1:-}" || return 1
  printf '%s/%s.event' "$(session_state_dir)" "$1"
}

# 入力欄の状態（#6846）。**Claude Codeのmod（`scripts/claude-mods/input-state`）が書き、pollerが読む。**
# 中身は1行の`<連番> <epochミリ秒> <busy|waiting|idle|unknown> <empty|draft>`で、入力欄の本文は
# 入らない。ファイルがあるかどうかで「modで確かめる／画面を読む」が切り替わるため、
# ランチャーは起動前に消す（前のセッションの残りがあると、更新が止まったとみなして送れなくなる）。
session_state_input_file() {
  session_state_name_ok "${1:-}" || return 1
  printf '%s/%s.input' "$(session_state_dir)" "$1"
}

session_state_clear_input() {
  local file
  file="$(session_state_input_file "${1:-}" 2>/dev/null)" || return 0
  rm -f "$file" 2>/dev/null || true
  return 0
}

session_state_reason_file() {
  session_state_name_ok "${1:-}" || return 1
  printf '%s/%s.reason' "$(session_state_dir)" "$1"
}

# 畳む予定（#1817）。**「畳む条件はすべて満たしていて、あとは猶予が経つのを待っている」
# セッションにだけ置く。**
#
# 残り時間を出せるのは`reap-sessions.sh`だけで、判定材料のうちworktreeがcleanか・コミットが
# push済みかはサブPCのファイルシステムにしか無く、issue-deck側からは見えない。判定を画面側へ
# 写すと必ずずれ、**終わらないセッションに終了予告が出る**。そこで判定は回収スクリプトに1つだけ
# 置いたまま、その結論（いつ・なぜ畳むか）をpollerが読んで報告する。
#
# 中身は`.event`に倣った`<期限のepoch> <理由コード>`の1行。理由は文言ではなくコード
# （`PR_MERGED`など）で運び、**画面に出す文言はissue-deck側に置く**（同じ状態が画面と
# ログで2通りの言い方になるのを避ける）。
session_state_reap_file() {
  session_state_name_ok "${1:-}" || return 1
  printf '%s/%s.reap' "$(session_state_dir)" "$1"
}

# 畳む予定を書く。第2引数は期限（epoch秒）、第3引数は理由コード。
session_state_write_reap() {
  local session="$1" at="$2" reason="$3" file content
  file="$(session_state_reap_file "$session")" || return 1
  printf -v content '%s %s\n' "$at" "$reason"
  session_state_write_file "$file" "$content"
}

# 畳む予定を`<期限のepoch> <理由コード>`の形で返す。無ければ非0で返る。
session_state_read_reap() {
  local session="$1" file
  file="$(session_state_reap_file "$session")" || return 1
  [[ -f "$file" ]] || return 1
  head -1 "$file" 2>/dev/null
}

# 畳む予定を消す（条件を満たさなくなった・畳んだ）。無ければ何もしない。
session_state_clear_reap() {
  local session="$1" file
  file="$(session_state_reap_file "$session" 2>/dev/null || true)" || return 0
  [[ -n "$file" ]] || return 0
  rm -f "$file" 2>/dev/null || true
  return 0
}

# いま何をしているか（#2705）。**フックが書き、pollerが読んで画面へ運ぶ。**
#
# 中身は`.event`・`.reap`に倣った`<入った時刻のepoch> <ステップコード> <最後に見た時刻のepoch>`の
# 1行。コードの語彙と判定は`lib/session-step.sh`が持ち、**画面に出す文言はissue-deck側**
# （`.reap`の理由コードと同じ分け方）。
#
# **時刻を2つ持つ。** 入った時刻は同じコードが続く間は動かさない（画面の「実装中・2分」がここから
# 出る）。最後に見た時刻はツールの実行ごとに動かす。**後者が「いま走っているか」の唯一の
# 手掛かり**で、これが無いと、同じ作業が続くturnをまたいだときに時刻が動かず、動いているのに
# 止まって見える（issue-deck側の`isSessionStepFresh`）。
#
# **`.event`とは別に持つ。** あちらは`PostToolUse`を間引くための「直前が入力待ちだったか」で、
# 記録される値は3種類しかなく、間引きの都合で1回書いたら以降のツール実行では更新されない。
# 同じファイルへ相乗りさせると、その間引きが壊れる。
session_state_step_file() {
  session_state_name_ok "${1:-}" || return 1
  printf '%s/%s.step' "$(session_state_dir)" "$1"
}

# ステップを書く。**コードが同じなら「入った時刻」は据え置き、「最後に見た時刻」だけ進める。**
#
# 第3引数は「見た時刻」のepoch（省略時は現在）。**フックが書くClaude Codeは常に現在でよい**が、
# 転記から拾うCodexは、ツールを呼んだ時刻（転記のレコードの時刻）を渡す。pollerが巡回した
# 時刻で書くと、直前の`Stop`より後に見たことになり、終わったターンの作業が「いま走っている」
# ように出る（`isSessionStepFresh`は`stepSeenAt`と`activityAt`の前後だけで見ている）。
session_state_write_step() {
  local session="$1" step="$2" seen_at="${3:-}" file content previous now entered
  [[ -n "$step" ]] || return 1
  file="$(session_state_step_file "$session")" || return 1
  if [[ "$seen_at" =~ ^[0-9]+$ ]]; then
    now="$seen_at"
  else
    now="$(date +%s)"
  fi
  entered="$now"
  previous="$(session_state_read_step "$session" 2>/dev/null || true)"
  if [[ "$previous" =~ ^([0-9]+)[[:space:]]+([A-Z_]+)([[:space:]]|$) ]] &&
    [[ "${BASH_REMATCH[2]}" == "$step" ]]; then
    entered="${BASH_REMATCH[1]}"
  fi
  printf -v content '%s %s %s\n' "$entered" "$step" "$now"
  session_state_write_file "$file" "$content"
}

# ステップを`<入った時刻> <ステップコード> <最後に見た時刻>`の形で返す。無ければ非0で返る。
session_state_read_step() {
  local session="$1" file
  file="$(session_state_step_file "$session")" || return 1
  [[ -f "$file" ]] || return 1
  head -1 "$file" 2>/dev/null
}

# APIエラーで中断したセッションを自動再開した記録（#1971）。
#
# 中身は`<最後に試した時刻のepoch> <試した回数> <人へ渡したことを通知したか(0|1)>`の1行。
# **回数を持つのは、過負荷が続いている間に無限に送り続けないため。** 上限（既定3回）を
# 使い切ったら送るのをやめ、issue-deckへ1度だけ引き上げて人へ渡す（#2280。`01.check-blocked`）。
#
# 判定そのもの（何が「中断」か）は`lib/session-resume.sh`が持ち、ここは置き場だけを持つ。
# **セッションが自力で動き出したら消す**（`session_state_clear_resume`）。次に別の理由で
# 中断したときに、前回の回数を引きずったまま「もう上限」と判断しないため。
session_state_resume_file() {
  session_state_name_ok "${1:-}" || return 1
  printf '%s/%s.resume' "$(session_state_dir)" "$1"
}

session_state_write_resume() {
  local session="$1" at="$2" attempts="$3" notified="$4" file content
  file="$(session_state_resume_file "$session")" || return 1
  printf -v content '%s %s %s\n' "$at" "$attempts" "$notified"
  session_state_write_file "$file" "$content"
}

session_state_read_resume() {
  local session="$1" file
  file="$(session_state_resume_file "$session")" || return 1
  [[ -f "$file" ]] || return 1
  head -1 "$file" 2>/dev/null
}

session_state_clear_resume() {
  local session="$1" file
  file="$(session_state_resume_file "$session" 2>/dev/null || true)" || return 0
  [[ -n "$file" ]] || return 0
  rm -f "$file" 2>/dev/null || true
  return 0
}

# 「ツールを呼び出したつもりでテキストに書いただけで、実際には呼ばれていない」まま止まって
# いるセッションの自動復旧の記録（#2655・#2896）。
#
# 中身は`.resume`と同じ`<最後に試した時刻のepoch> <試した回数> <人へ渡したことを通知したか(0|1)>`
# の1行。#2896で自動再送を入れるまでは「もう引き上げたか」の1ビットだけを置いていたが、
# 上限まで送ってから人へ渡す形になったため、APIエラー再開（#1971）と同じ3項目に揃えた。
# **`.resume`とファイルを分けるのは変えない**——同じキー空間を共有すると、片方の原因で
# 中断した回数がもう片方の判定に紛れ込む。
#
# **旧形式（epochだけの1行）は`0 0 0`として読まれる**（`session_tool_call_stall_read_state`の
# 正規表現に一致しないため）。pollerを入れ替えた時点で引き上げ済みだったセッションは、
# 自動再送を1回受け直すことになるが、送る本文は同じ固定文面なので害は無い。
#
# 判定そのもの（何が「呼ばれていない」か）は`lib/session-tool-call-stall.sh`が持ち、
# ここは置き場だけを持つ。**セッションが自力で動き出したら消す**
# （`session_state_clear_tool_call_stall`）。
session_state_tool_call_stall_file() {
  session_state_name_ok "${1:-}" || return 1
  printf '%s/%s.tool-call-stall' "$(session_state_dir)" "$1"
}

session_state_write_tool_call_stall() {
  local session="$1" at="$2" attempts="$3" notified="$4" file content
  file="$(session_state_tool_call_stall_file "$session")" || return 1
  printf -v content '%s %s %s\n' "$at" "$attempts" "$notified"
  session_state_write_file "$file" "$content"
}

session_state_read_tool_call_stall() {
  local session="$1" file
  file="$(session_state_tool_call_stall_file "$session")" || return 1
  [[ -f "$file" ]] || return 1
  head -1 "$file" 2>/dev/null
}

session_state_clear_tool_call_stall() {
  local session="$1" file
  file="$(session_state_tool_call_stall_file "$session" 2>/dev/null || true)" || return 0
  [[ -n "$file" ]] || return 0
  rm -f "$file" 2>/dev/null || true
  return 0
}

# Codexのセッションが「ターンを始めたまま終えていない」形で止まったときの自動送信の記録
# （#3174）。
#
# 中身は`.resume`・`.tool-call-stall`と同じ
# `<最後に試した時刻のepoch> <試した回数> <人へ渡したことを通知したか(0|1)>`の1行。
# **ファイルを分けるのは他の2つと同じ理由**——同じキー空間を共有すると、片方の原因で
# 止まった回数がもう片方の判定に紛れ込む。
#
# 判定そのもの（何が「ターンが閉じていない」か）は`lib/session-codex-turn-stall.sh`が持ち、
# ここは置き場だけを持つ。**ターンが閉じたら消す**（`session_state_clear_codex_turn_stall`）。
session_state_codex_turn_stall_file() {
  session_state_name_ok "${1:-}" || return 1
  printf '%s/%s.codex-turn-stall' "$(session_state_dir)" "$1"
}

session_state_write_codex_turn_stall() {
  local session="$1" at="$2" attempts="$3" notified="$4" file content
  file="$(session_state_codex_turn_stall_file "$session")" || return 1
  printf -v content '%s %s %s\n' "$at" "$attempts" "$notified"
  session_state_write_file "$file" "$content"
}

session_state_read_codex_turn_stall() {
  local session="$1" file
  file="$(session_state_codex_turn_stall_file "$session")" || return 1
  [[ -f "$file" ]] || return 1
  head -1 "$file" 2>/dev/null
}

session_state_clear_codex_turn_stall() {
  local session="$1" file
  file="$(session_state_codex_turn_stall_file "$session" 2>/dev/null || true)" || return 0
  [[ -n "$file" ]] || return 0
  rm -f "$file" 2>/dev/null || true
  return 0
}

# auto modeのクラシファイアにコマンドを拒否されたまま応答を終えたセッションを、引き上げ済みかの
# 印（#2844）。
#
# `.tool-call-stall`と同じく「もう引き上げたか」の1ビットで足りる（この現象でも自動での
# 再送信はしない）。**違うのは消す契機で、こちらはpollerではなくフックが消す**——拒否のまま
# 終わらなかった`Stop`と、人が答えて作業へ戻った`working`の2つ
# （`session_state_clear_classifier_block`）。
#
# 判定そのもの（何が「拒否されたまま終わった」か）は`session-notify.sh`が持ち、ここは置き場
# だけを持つ。
session_state_classifier_block_file() {
  session_state_name_ok "${1:-}" || return 1
  printf '%s/%s.classifier-block' "$(session_state_dir)" "$1"
}

session_state_classifier_block_notified() {
  local session="$1" file
  file="$(session_state_classifier_block_file "$session")" || return 1
  [[ -f "$file" ]]
}

session_state_mark_classifier_block_notified() {
  local session="$1" file content
  file="$(session_state_classifier_block_file "$session")" || return 1
  printf -v content '%s\n' "$(date +%s)"
  session_state_write_file "$file" "$content"
}

session_state_clear_classifier_block() {
  local session="$1" file
  file="$(session_state_classifier_block_file "$session" 2>/dev/null || true)" || return 0
  [[ -n "$file" ]] || return 0
  rm -f "$file" 2>/dev/null || true
  return 0
}

# 「人に頼むなら質問コマンドを呼ぶ」と差し戻した印（#6809）。頼める先が確認できた`Stop`で消す。
session_state_turn_end_block_file() {
  session_state_name_ok "${1:-}" || return 1
  printf '%s/%s.turn-end-block' "$(session_state_dir)" "$1"
}

session_state_turn_end_blocked() {
  local file
  file="$(session_state_turn_end_block_file "$1")" || return 1
  [[ -f "$file" ]]
}

session_state_mark_turn_end_blocked() {
  local file content
  file="$(session_state_turn_end_block_file "$1")" || return 1
  printf -v content '%s\n' "$(date +%s)"
  session_state_write_file "$file" "$content"
}

session_state_clear_turn_end_block() {
  local file
  file="$(session_state_turn_end_block_file "$1" 2>/dev/null || true)" || return 0
  [[ -n "$file" ]] || return 0
  rm -f "$file" 2>/dev/null || true
  return 0
}

# 「応答が問いかけで終わった」引き上げ済みの印（#3447）。
#
# `.classifier-block`と同じく「もう引き上げたか」の1ビット。消す契機も同じく2つ——問いかけで
# 終わらなかった`Stop`と、人が答えて作業へ戻った`working`（`session-notify.sh`が消す）。
session_state_question_asked_file() {
  session_state_name_ok "${1:-}" || return 1
  printf '%s/%s.question-asked' "$(session_state_dir)" "$1"
}

session_state_question_asked_notified() {
  local session="$1" file
  file="$(session_state_question_asked_file "$session")" || return 1
  [[ -f "$file" ]]
}

session_state_mark_question_asked_notified() {
  local session="$1" file content
  file="$(session_state_question_asked_file "$session")" || return 1
  printf -v content '%s\n' "$(date +%s)"
  session_state_write_file "$file" "$content"
}

session_state_clear_question_asked() {
  local session="$1" file
  file="$(session_state_question_asked_file "$session" 2>/dev/null || true)" || return 0
  [[ -n "$file" ]] || return 0
  rm -f "$file" 2>/dev/null || true
  return 0
}

# 人に許可を求めているツールの記録（#2971）。
#
# **`PostToolUse`を「人が答えた」と読んでよいかの照合に使う。** 間引き（#1357）は「直前が
# 入力待ちか」しか見ておらず、裏で動くサブエージェントのツールや、並行して呼んだ別のツールが
# 終わっただけで`00.check-user`を外していた（asset-manager #451で付与の3秒後に外れ、
# 付与から3分待つPush通知が鳴らなかった）。
#
# 中身は4行: 記録した時刻（epoch）・指紋・ツール名・表示用の対象（無ければ空行）。
# **書くのは`session-notify.sh`の`PermissionRequest`だけ**で、指紋と対象の作り方もそちらが持つ。
# 対象にコマンドの本文は入らない（`Bash`は空）。
session_state_permission_file() {
  session_state_name_ok "${1:-}" || return 1
  printf '%s/%s.permission' "$(session_state_dir)" "$1"
}

session_state_write_permission() {
  local session="$1" fingerprint="$2" tool="$3" target="${4:-}" file content
  file="$(session_state_permission_file "$session")" || return 1
  printf -v content '%s\n%s\n%s\n%s\n' "$(date +%s)" "$fingerprint" "$tool" "$target"
  session_state_write_file "$file" "$content"
}

# 記録をそのまま標準出力へ出す（無ければ何も出さない）
session_state_read_permission() {
  local session="$1" file
  file="$(session_state_permission_file "$session" 2>/dev/null)" || return 0
  [[ -f "$file" ]] || return 0
  cat "$file" 2>/dev/null || true
}

session_state_clear_permission() {
  local session="$1" file
  file="$(session_state_permission_file "$session" 2>/dev/null || true)" || return 0
  [[ -n "$file" ]] || return 0
  rm -f "$file" 2>/dev/null || true
  return 0
}

# Codexのセッションへ`codex queue`で追加指示を差し込み、次回の起動を`codex resume`で
# 再開するための宛先（#2519・#2520）。
#
# 中身はセッションUUID1行。**書くのは`session-notify.sh`の`SessionStart`だけ**で、
# フックのJSONに入っている`session_id`をそのまま置く。Codexは`--thread`にUUIDか
# 完全一致のセッション名しか取らず、**名前を決めるのはCodex側**（モデルが自動で付け直す）
# なので、ランチャーが付けた`<リポジトリ名> #<番号>`に当たるものは持ち込めない（#2510）。
#
# **ディレクトリの信頼確認（`Do you trust the contents of this directory?`）に答えるまで
# フックは1つも飛ばない**ため、その間このファイルは無い＝宛先が分からない。追加指示は
# 送れず、pollerはそのことを報告し、画面はボタンを無効にして理由を出す。
session_state_codex_thread_file() {
  session_state_name_ok "${1:-}" || return 1
  printf '%s/%s.codex-thread' "$(session_state_dir)" "$1"
}

# 宛先を書く。**UUIDの形だけは確かめる。** フックのJSONから取り出した値をそのまま
# `codex queue --thread`へ渡すため、読む側ではなくここで形を固定しておく。
session_state_write_codex_thread() {
  local session="$1" thread="$2" file content
  [[ "$thread" =~ ^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$ ]] ||
    return 1
  file="$(session_state_codex_thread_file "$session")" || return 1
  printf -v content '%s\n' "$thread"
  session_state_write_file "$file" "$content"
}

# 宛先を返す。無い・壊れている場合は非0で返る（**壊れた値は返さない**——そのまま
# コマンドの引数になるため、読む側で形を確かめ直す）。
session_state_read_codex_thread() {
  local session="$1" file line
  file="$(session_state_codex_thread_file "$session")" || return 1
  [[ -f "$file" ]] || return 1
  line="$(head -1 "$file" 2>/dev/null || true)"
  [[ "$line" =~ ^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$ ]] ||
    return 1
  printf '%s' "$line"
}

# 新しい会話で起こす前に、前回の宛先を明示的に消す（#2520）。
# `session_state_remove`では消さない。セッション終了後にもUUIDが残っていないと、次回の
# `codex resume`が前回の会話を特定できないため。
session_state_clear_codex_thread() {
  local session="$1" file
  file="$(session_state_codex_thread_file "$session")" || return 1
  rm -f "$file" 2>/dev/null || true
  session_state_clear_codex_archived "$session" || true
  return 0
}

# 終わったセッションのスレッドをアーカイブ済みにした印（#3357）。中身はアーカイブしたUUID。
#
# **UUIDごと持つ。** 同じIssueで新しい会話を起こすと`.codex-thread`のUUIDが変わるため、
# 印のUUIDと一致しないものは「まだアーカイブしていない」と読む。書くのはpollerの巡回
# （`lib/codex-thread-archive.sh`）、消すのは`codex resume`の前にアーカイブを戻すランチャー。
session_state_codex_archived_file() {
  session_state_name_ok "${1:-}" || return 1
  printf '%s/%s.codex-archived' "$(session_state_dir)" "$1"
}

session_state_mark_codex_archived() {
  local session="$1" thread="$2" file content
  [[ -n "$thread" ]] || return 1
  file="$(session_state_codex_archived_file "$session")" || return 1
  printf -v content '%s\n' "$thread"
  session_state_write_file "$file" "$content"
}

# そのUUIDがアーカイブ済みか。
session_state_codex_archived_is() {
  local session="$1" thread="$2" file
  [[ -n "$thread" ]] || return 1
  file="$(session_state_codex_archived_file "$session")" || return 1
  [[ -f "$file" ]] || return 1
  [[ "$(head -1 "$file" 2>/dev/null || true)" == "$thread" ]]
}

session_state_clear_codex_archived() {
  local session="$1" file
  file="$(session_state_codex_archived_file "$session")" || return 1
  rm -f "$file" 2>/dev/null || true
  return 0
}

# そのセッションの種別（`implementation`・`manual-step`など）。記述子の`kind`。
# **古い記述子・記述子が無い場合は`implementation`**（`session_state_write_descriptor`と同じ扱い）。
session_state_session_kind() {
  local session="$1" file kind
  file="$(session_state_descriptor_file "$session" 2>/dev/null || true)" || {
    printf 'implementation'
    return 0
  }
  kind="$(session_state_field "$file" kind 2>/dev/null || true)"
  printf '%s' "${kind:-implementation}"
}

# 手作業セッション（`kind=manual-step`）のClaude CodeのsessionIdを控え、畳んだ後の復旧で
# `claude --resume <id>`へ渡すための宛先（#4231。横断質問セッション〈#3033・#5051で撤去〉から引き継いだ）。
#
# 手作業セッションのcwdはIssueごとではなくリポジトリごとに固定されているため、
# `--continue`（「そのcwdで最後に動いた会話」）だと別のIssueの会話を拾う。tmuxセッション名は
# Issueごとに一定なので、これをキーにsessionIdを控えれば、cwdが共有でも同じIssueの会話へ戻せる
# （Codexの`.codex-thread`と同じ手口）。**書くのは`session-notify.sh`の`SessionStart`だけ。**
# `session_state_remove`では消さない（畳んだ後にも要るため）。新しい会話で起こすときは
# ランチャーが`session_state_clear_claude_session`で先に消す。
session_state_claude_session_file() {
  session_state_name_ok "${1:-}" || return 1
  printf '%s/%s.claude-session' "$(session_state_dir)" "$1"
}

# sessionIdを書く。フックのJSONから取り出した値をそのまま`--resume`へ渡すため、
# UUIDの形だけはここで固定しておく。
session_state_write_claude_session() {
  local session="$1" id="$2" file content
  [[ "$id" =~ ^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$ ]] ||
    return 1
  file="$(session_state_claude_session_file "$session")" || return 1
  printf -v content '%s\n' "$id"
  session_state_write_file "$file" "$content"
}

# sessionIdを返す。無い・壊れている場合は非0（壊れた値はコマンド引数になるので返さない）。
session_state_read_claude_session() {
  local session="$1" file line
  file="$(session_state_claude_session_file "$session")" || return 1
  [[ -f "$file" ]] || return 1
  line="$(head -1 "$file" 2>/dev/null || true)"
  [[ "$line" =~ ^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$ ]] ||
    return 1
  printf '%s' "$line"
}

# 新しい会話で起こす前に、前回のsessionIdを明示的に消す。
session_state_clear_claude_session() {
  local session="$1" file
  file="$(session_state_claude_session_file "$session")" || return 1
  rm -f "$file" 2>/dev/null || true
  return 0
}

# Claude Codeがまだ開始していないことの印（#1465）。
# `run-issue-session.sh`が`claude`を起動する直前に置き、`SessionStart`フックが消す。
#
# **これが残っていること自体が「起動確認で止まっている」の唯一の計器。** 初めてクローンした
# リポジトリでは起動直後にフォルダの信頼確認（`Is this a project you created or one you trust?`）が
# 出て、答えるまでセッションが始まらない。この間はフックが1つも飛ばないため、フックを待つ
# 仕組み（#1219・#1264）では画面に何も出ず、操作が止まったまま気づけない。
#
# 中身は置いた時刻（epoch秒）で、pollerが猶予（既定180秒）を過ぎたかどうかの判定に使う。
# 起動には数秒かかるので、置いた直後を止まっていると扱わない。
session_state_starting_file() {
  session_state_name_ok "${1:-}" || return 1
  printf '%s/%s.starting' "$(session_state_dir)" "$1"
}

session_state_mark_starting() {
  local session="$1" file content
  file="$(session_state_starting_file "$session")" || return 1
  printf -v content '%s\n' "$(date +%s)"
  session_state_write_file "$file" "$content"
}

# 印を消す（Claude Codeが開始した）。無ければ何もしない。
session_state_clear_starting() {
  local session="$1" file
  file="$(session_state_starting_file "$session" 2>/dev/null || true)" || return 0
  [[ -n "$file" ]] || return 0
  rm -f "$file" 2>/dev/null || true
  return 0
}

# 印を置いた時刻（epoch秒）を返す。印が無い・読めない場合は非0で返る。
session_state_starting_since() {
  local session="$1" file line
  file="$(session_state_starting_file "$session")" || return 1
  [[ -f "$file" ]] || return 1
  line="$(head -1 "$file" 2>/dev/null || true)"
  [[ "$line" =~ ^[0-9]+$ ]] || return 1
  printf '%s' "$line"
}

# このセッションが `00.check-user` を付けたことの印（#1342・#1417）。
# **ラベルを外してよいのは自分で付けたときだけ**なので、それをどこかに覚えておく必要がある。
# issue-deck側のDBではなくホストに置くのは、`/api/dispatch/sessions/activity` が
# `ALIVE` のDispatchSessionの行が無ければ何もしない仕様で、pollerが1巡する前に計画が出ると
# 記録できず、ラベルだけ付いて外れなくなるため。
#
# #1342では計画の提示（`ExitPlanMode`）だけが印を付けていたためファイル名も`.plan`だったが、
# #1417で入力待ち（`Notification`）も同じ印を使うようになったため`.check-user`へ改めた。
session_state_check_user_file() {
  session_state_name_ok "${1:-}" || return 1
  printf '%s/%s.check-user' "$(session_state_dir)" "$1"
}

# 旧名（#1417より前）の印。**読むときだけ見る**（新しく書くのは`.check-user`だけ）。
#
# 改名をまたいだセッションが印を1度失うのは#1417の時点では実害無しと判断していたが、
# **1つのセッションの中で新旧のスクリプトが混ざる経路ができたため、読む側だけ互換を持たせる**
# （#1456）。`.claude/settings.json`から呼ぶ`PostToolUse`はworktreeの新しいスクリプトを走らせる
# 一方、`Notification`・`ExitPlanMode`のフックは本体の作業ツリー（古いことがある）のものが
# 走る。印を`.plan`で書かれたセッションで`.check-user`しか見ないと、**承認しても
# `00.check-user`が外れない**という、まさに直したい症状がそのまま残る。
session_state_legacy_check_user_file() {
  session_state_name_ok "${1:-}" || return 1
  printf '%s/%s.plan' "$(session_state_dir)" "$1"
}

# 書きかけを読まれないよう、一時ファイルへ書いてから置き換える。
# **失敗しても呼び出し元を止めない**（記録できないだけで、セッションの起動も通知も続けられる）。
session_state_write_file() {
  local file="$1" content="$2" tmp
  mkdir -p "$(dirname "$file")" 2>/dev/null || return 1
  tmp="$file.tmp.$$"
  printf '%s' "$content" >"$tmp" 2>/dev/null || {
    rm -f "$tmp" 2>/dev/null
    return 1
  }
  mv -f "$tmp" "$file" 2>/dev/null || {
    rm -f "$tmp" 2>/dev/null
    return 1
  }
}

# 起動時の記述子を書く。`reapable`が1のセッションだけが自動回収の対象になる。
#
# `kind`（第6引数・省略時は`implementation`）は回収の判定を分けるためのもの（#1454）。
# 手作業セッション（`manual-step`）はworktreeを持たないため、実装セッション向けの
# 「worktreeがcleanでpush済み」という条件を当てるとどれにも当たらず、永久に残ってしまう。
# **古い記述子には`kind`が無い**（読む側は空を`implementation`として扱う）。
#
# `agent`（第7引数・省略時は`claude`）は、そのセッションを動かしているエージェントCLI
# （#2519）。**追加指示の送り方がここで変わる**——Claude Codeは`send-keys`の3段階プロトコル、
# Codexは`codex queue`。起動したランチャー自身が書いた値だけが根拠で、画面（`capture-pane`）
# からの推定はしない。**古い記述子には`agent`が無い**（読む側は空を`claude`として扱う）。
session_state_write_descriptor() {
  local session="$1" worktree="$2" repository="$3" issue_number="$4" reapable="$5"
  local kind="${6:-implementation}" agent="${7:-claude}"
  local file content
  file="$(session_state_descriptor_file "$session")" || return 1
  printf -v content 'session=%s\nworktree=%s\nrepository=%s\nissue=%s\nreapable=%s\nkind=%s\nagent=%s\nstartedAt=%s\n' \
    "$session" "$worktree" "$repository" "$issue_number" "$reapable" "$kind" "$agent" "$(date +%s)"
  session_state_write_file "$file" "$content"
}

# そのセッションを動かしているエージェントCLIの種別（#2519）。
#
# **記述子が無い・`agent`が無いときは`claude`**（#2519より前の記述子には`agent`が無い）。
# 書かれている語は**知らないものでもそのまま返す**（#5728）。`claude`へ読み替えると、別のCLIの
# セッションへClaude Code向けの操作（`send-keys`・転記の読み方）が当たる。呼び出し側は
# `case`で列挙し、知らない語では何もせず止める。
session_state_agent_kind() {
  local session="$1" file agent
  file="$(session_state_descriptor_file "$session" 2>/dev/null || true)" || {
    printf 'claude'
    return 0
  }
  agent="$(session_state_field "$file" agent 2>/dev/null || true)"
  printf '%s' "${agent:-claude}"
}

# 記述子から1つの値を取り出す。見つからなければ非0で返る。
session_state_field() {
  local file="$1" key="$2" line
  [[ -f "$file" ]] || return 1
  while IFS= read -r line || [[ -n "$line" ]]; do
    if [[ "$line" == "$key="* ]]; then
      printf '%s' "${line#*=}"
      return 0
    fi
  done <"$file"
  return 1
}

# フックのイベント（`Stop` / `permission_prompt` / `working`）を記録する。
# 毎回上書きし、最後の1件だけを残す。
#
# `working`は「入力待ちに人が答えて作業へ戻った」（#1357）。**記録すること自体が間引きの要**で、
# `session-notify.sh`は`permission_prompt`が残っている`PostToolUse`だけを扱うため、1回書いた
# 時点で以降のツール実行では何もしなくなる。
session_state_record_event() {
  local session="$1" event="$2" file content
  file="$(session_state_event_file "$session")" || return 1
  printf -v content '%s %s\n' "$(date +%s)" "$event"
  session_state_write_file "$file" "$content"
}

# このセッションが `00.check-user` を付けたことを記録する（#1342・#1417）。
# 付ける契機は計画の提示（`ExitPlanMode`）と入力待ち（`Notification`）の2つで、
# **どちらも印としては区別しない**（外す条件が同じで、分けても使い道が無い）。
session_state_mark_check_user_pending() {
  local session="$1" file content
  file="$(session_state_check_user_file "$session")" || return 1
  printf -v content '%s pending\n' "$(date +%s)"
  session_state_write_file "$file" "$content"
}

# `00.check-user` の印があるか。**あるときだけラベルを外す**。
# 旧名（`.plan`）も見る（#1456。`session_state_legacy_check_user_file`のコメント参照）。
#
# **印は同じIssueの前のセッションが置いたものかもしれない**（#1905。`session_state_remove`が
# 消さなくなった）。入力待ちのまま終わったセッションのラベルを引き継いで外すのが狙いで、
# 「自分が付けた」より広い。他の実行体が付け替えた理由まで落とさないためのガードは
# issue-deck側（`src/lib/dispatch/check-user-labels.ts`）にある。
session_state_check_user_pending() {
  local session="$1" file legacy
  file="$(session_state_check_user_file "$session")" || return 1
  legacy="$(session_state_legacy_check_user_file "$session")" || return 1
  [[ -f "$file" || -f "$legacy" ]]
}

# 印を消す（ラベルを外し終えたとき）。無ければ何もしない。
# **新旧どちらの名前も消す。** 片方だけ残すと、次の`Stop`が毎回ラベルを外しに行く。
session_state_clear_check_user_pending() {
  local session="$1" file
  for file in \
    "$(session_state_check_user_file "$session" 2>/dev/null || true)" \
    "$(session_state_legacy_check_user_file "$session" 2>/dev/null || true)"; do
    [[ -n "$file" ]] || continue
    rm -f "$file" 2>/dev/null || true
  done
  return 0
}

# 記録した最後のイベントを `<epoch> <イベント名>` の形で返す。
session_state_read_event() {
  local session="$1" file
  file="$(session_state_event_file "$session")" || return 1
  [[ -f "$file" ]] || return 1
  head -1 "$file" 2>/dev/null
}

# 同じ理由を毎巡ログへ出さないための記録。**前回と違う理由のときだけ0を返す。**
# pollerは60秒ごとに呼ばれるため、状態だけで出し分けるとjournaldが同じ行で埋まる
# （docs/multi-agent/gates.md「同じ状態が続く間は投稿し直さない」と同じ考え方）。
session_state_reason_changed() {
  local session="$1" reason="$2" file previous
  file="$(session_state_reason_file "$session")" || return 0
  previous="$(cat "$file" 2>/dev/null || true)"
  [[ "$previous" != "$reason" ]] || return 1
  session_state_write_file "$file" "$reason" || true
  return 0
}

# そのセッションの一時的な状態ファイルを消す。**セッションを畳んだ後と、セッションが自然に
# 終わったときの両方で呼ぶ。** 残すと、次に同じ名前で立ったセッションが前回のイベントを
# 引き継いだように見える。
#
# **`00.check-user`の印（`.check-user`・旧名`.plan`）とCodexのUUID（`.codex-thread`）は
# 消さない**（#1905・#2520）。質問セッションのsessionId（`.claude-session`・#3033）も同じ。
# UUIDは次回の`codex resume`で前回の会話を特定するために必要で、
# 新しい会話を起こす場合はランチャーが`session_state_clear_codex_thread`で先に消す。ここが
# 消していたせいで、入力待ちのまま終わったセッションのIssueに`00.check-user`が付いたまま
# 取り残されていた——ラベルはGitHubに残るのに、外す権利を表す印だけがホストから消えるため、
# 同じIssueで起こし直したセッションはそれを外せない（#1893で発生。画面には「実行中なのに
# 確認待ち」とだけ出る）。
#
# **セッション名はIssueごとに一定**（`<リポジトリ名>-issue-<番号>`）なので、残した印は次に
# 同じIssueで立ったセッションが引き継ぎ、最初の`Stop`でラベルごと消える。**他の実行体が
# 付け替えた理由（`01.check-merge`など）まで落とさないためのガードは、外す側
# （`src/lib/dispatch/check-user-labels.ts`）にある。**
#
# 答えられないままIssueが終わった場合は印が残るが、消えても作り直せる状態を置く場所なので
# 実害は無い（`session_state_clear_check_user_pending`で明示的に消せる）。
session_state_remove() {
  local session="$1" file
  for file in \
    "$(session_state_descriptor_file "$session" 2>/dev/null || true)" \
    "$(session_state_event_file "$session" 2>/dev/null || true)" \
    "$(session_state_input_file "$session" 2>/dev/null || true)" \
    "$(session_state_reason_file "$session" 2>/dev/null || true)" \
    "$(session_state_reap_file "$session" 2>/dev/null || true)" \
    "$(session_state_step_file "$session" 2>/dev/null || true)" \
    "$(session_state_resume_file "$session" 2>/dev/null || true)" \
    "$(session_state_tool_call_stall_file "$session" 2>/dev/null || true)" \
    "$(session_state_codex_turn_stall_file "$session" 2>/dev/null || true)" \
    "$(session_state_classifier_block_file "$session" 2>/dev/null || true)" \
    "$(session_state_question_asked_file "$session" 2>/dev/null || true)" \
    "$(session_state_turn_end_block_file "$session" 2>/dev/null || true)" \
    "$(session_state_permission_file "$session" 2>/dev/null || true)" \
    "$(session_state_starting_file "$session" 2>/dev/null || true)"; do
    [[ -n "$file" ]] || continue
    rm -f "$file" 2>/dev/null || true
  done
  return 0
}
