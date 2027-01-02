# 実装セッションの状態通知とRemote Control

サブPC（`subpc`）のtmuxで動く実装セッションが、入力待ちと応答終了を自分からissue-deckへ
報告する仕組み（#1219）。あわせて`--remote-control`で、気づいた側がスマホやブラウザから
そのセッションへ答えられるようにする。

**#2280でSignalyへのwebhook通知を削除した。** 人へ届けるのはissue-deck自身のPush通知
（`00.check-user`が付いたIssueを鳴らす。`src/lib/notifications/`）で、このスクリプトが外へ
出す先はissue-deckのAPIだけになった。以下で「報告」と書いているのはすべてissue-deck宛で、
`~/.config/issue-deck/notify.env`にあった`SESSION_NOTIFY_WEBHOOK_URL`は無くなっている。

索引: [Issueごとの複数Claude Codeエージェント運用 設計](../multi-agent-workflow.md)

## なぜポーリングをやめるのか

これまでセッションの状態を知る手段は「メインPCから`ssh subpc tmux capture-pane`を定期的に
読み、画面の文字列から状態を推定する」ポーリングしか無かった。次の限界がある。

- 45〜60秒の遅延がある
- **見ている人がいる間しか機能しない。** 夜間に入力待ちで止まっても翌朝まで誰も気づかない
- **画面の文字列からの推定なので誤判定する。** 実際に「プランモードではフッターが
  `esc to interrupt` にならない」ことに気づかず、作業中を「停止」と誤って通知した
- 常時SSHを張るコストがかかる

Claude Codeのフックはイベント発生の瞬間にコマンドを実行するので、遅延も誤判定も無くなり、
見ている人がいなくても飛ぶ。

```text
tmuxの実装セッション（run-issue-session.sh が起動）
  │ 承認プロンプト・AskUserQuestion → Notification フック
  │ 人が答えて作業へ戻った           → PostToolUse フック（#1357。入力待ちの直後だけ扱う）
  │ 応答終了                        → Stop フック
  ↓
scripts/session-notify.sh（フックのstdinでJSONを受け取る）
  ├→ ~/.local/state/issue-deck/sessions/<tmuxセッション名>.event へ最後のイベントを記録（#1256）
  ↓ POST /api/dispatch/sessions/activity（~/.config/issue-deck/dispatch.env の APP_BASE_URL）
issue-deck → 画面に様子を出す＋入力待ちなら 00.check-user
  ↓ Push通知（src/lib/notifications/check-user-push.ts）
スマホ・メインPC → タップでそのIssueが開く
  ↓ 画面のパネル、または Remote Control のリンク
claude.ai/code/<セッション> （--remote-control）→ その場で答える
```

### 通知とは別に、ホストへも記録する（#1256）

セッションの自動回収は「最後の`Stop`からどれだけ経ったか」「今は人の入力待ちか」を判定材料に
するが、**通知を投げるだけではホストに何も残らない**。そこで`session-notify.sh`は、送信の前に
`<epoch> <Stop|permission_prompt|working>`の1行を状態ファイルへ書く。

`working`（#1357）は「入力待ちに人が答えて作業へ戻った」。**この記録は回収の判定材料であると
同時に、`PostToolUse`を間引く鍵でもある**（後述）。回収側から見れば`Stop`以外なので、
`permission_prompt`と同じく畳まない側に倒れる。

**記録は報告より前に行う。** 送信先の判定を先に置くと、報告先を設定していないホストで
記録も行われず、回収がまったく効かなくなる。記録の失敗は1行のログに留め、報告もセッションも
止めない。書式と使い道は
[作業が終わったセッションは自動で畳む](local-quick-start.md#作業が終わったセッションは自動で畳む1256)を参照。

## 計画はIssueのコメントへ残す（#1342）

**`21.plan-required`のIssueをここで起こすと、計画はセッションの中にしか残らなかった。**
画面に出るのは「入力を待っています」というバッジだけで（後述の#1264）、中身はRemote Controlを
開くまで見えない。プロンプト（`scripts/prompts/implementation-agent.md`）は計画をIssueへ投稿する
よう指示していたが、**エージェントが従うかどうかに依存していて担保が無い。**

そこで`ExitPlanMode`の`PreToolUse`フックで計画本文を掴み、issue-deckを経由してIssueへ書く。

Codexには`ExitPlanMode`が無いため、#2545では同じAPIを`scripts/submit-plan.sh`から呼ぶ。エージェントが
計画ファイルを明示して実行し、`SessionPlanRequest`の判断を自分のコマンド結果として受け取る。
画面・Issueコメント・ラベル・保存する状態はClaude Code経路と共通で、違うのは入口と結果の形だけ。

```text
Codexが計画ファイルを作る → scripts/submit-plan.sh <計画ファイル>
  → POST /api/dispatch/sessions/plan → Issueコメント・待機ラベル・承認パネル
  → GET /api/dispatch/sessions/plan/decision?id=… を引いて待つ
  → 承認: 終了コード0 ／ 修正: 終了コード0＋修正本文 ／ 期限切れ・通信継続失敗: 終了コード3
```

**期待される未決定を成功にしない。** Claude Codeはフックを抜ければ端末の承認プロンプトへ倒れるため
フェイルオープンでよいが、Codexにはそのプロンプトが無い。期限切れや通信失敗を終了コード0にすると、
エージェントが承認済みと誤認して実装へ進みうるため、Codexのコマンドは非0で止める。

**このコマンドは、フックと違って「エージェントが従うかどうか」に戻る**（#2551）。#2545では
Codex向けの手順を末尾の読み替え（`scripts/prompts/codex-supplement.md`）にだけ置いたため、本文に
残っていたClaude Code前提の手順（「フックが自動で投稿します／無ければ手で投稿します」）の方が
強く読まれ、計画が`gh issue comment`で手投稿されて承認パネルが出なかった。手順が変わるものは
本文側をエージェント別に差し替える（`{{PLAN_INSTRUCTIONS}}`・`{{PLAN_COMMENT_NOTE}}`。
[codex.md](codex.md)「手順が変わるものは、末尾の読み替えに書かず本文を差し替える」）。

**`ExitPlanMode`の直後に`gh issue view --comments`で確認すると、フックの投稿がまだ反映されて
いないことがある**（#2670）。フック自体は`PreToolUse`で同期的に動くが、issue-deck側の
`POST /api/dispatch/sessions/plan`がIssueコメントを投稿し終える前に確認すると「まだ無い」と
誤判定し、実装エージェントが手で計画を投稿して二重投稿になる（承認・修正のやり取りを画面から
行った場合、修正後の計画がフックから再投稿されるタイミングでも同様に起こり得る）。確認は
数秒待ってから行うか、二重投稿が疑わしければ`created_at`で直近のコメントを見て、自分がこれから
書こうとしている内容と同じ`plan-base`が既に載っていないかを見る。

**宛先と鍵（`APP_BASE_URL`・`DISPATCH_SECRET`）は`dispatch.env`から読む。** `notify.env`には無い
（そちらは待ち時間などの調整値だけ）。`session-notify.sh`・pollerと同じ場所で、環境変数は
tmuxサーバーの起こされ方によって届かないことがあるためファイルを正とする。

```text
ExitPlanMode（計画の提示）
  → PreToolUse フック → session-notify.sh
       → POST /api/dispatch/sessions/plan
            → Issueへ計画コメントを投稿（末尾にRemote Controlのリンク）
            → 00.check-user を付与
       → ホストに「ラベルを付けた」印を残す（<セッション名>.check-user）
            → 返事待ち（SessionPlanRequest）を作り、そのidを返す（#2061）
       → ホストに「ラベルを付けた」印を残す（<セッション名>.check-user）
            → 00.check-user ＋ 01.check-plan を付与（＝Push通知が鳴る）
       → GET /api/dispatch/sessions/plan/decision?id=… を3秒おきに引いて待つ
  → 人がissue-deckの画面で「承認」／「修正を送る」を押す
       → allow＋updatedInput ／ deny＋修正の本文 を返す（＝承認プロンプトは出ない。#2121）
  → 実装 ／ 計画の練り直し → Stop
       → POST /api/dispatch/sessions/activity に planResolved: true を添える
            → 00.check-user を除去
       → 印を消す
```

**返事が決まらなければ何も返さず、従来どおりの経路へ倒れる。**

```text
（待ち時間切れ／「端末で答える」／issue-deckが応答しない）
  → フックは何も出力せずに終える
  → 承認プロンプト（Notification）→ 従来どおりの入力待ち通知・画面表示
  → 人がRemote Controlで承認 → 実装 → Stop
```

- **計画をIssueへ残せる唯一の機会が`ExitPlanMode`の`PreToolUse`。** 承認プロンプトの
  `Notification`のJSONには計画に関する情報が何も無い。`PreToolUse`にmatcherを付けるのは
  このためで、付けずに置くと`Read`・`Bash`のたびにスクリプトが起動する
- **人へ届けるのは`00.check-user`とPush通知**（#2061・#2280）。従来はここで何も飛ばさず、
  直後に飛ぶ承認プロンプトの`Notification`に任せていた（同じ「入力待ち」が二重になるため）。
  画面から承認できるようになると、承認された場合は承認プロンプトが出ない＝`Notification`が
  飛ばないため、任せたままだと**計画が出たことが誰にも通知されない**。待ちを作るのと同じ
  往復でラベルまで付けきることが、気づける唯一の経路になる
- **リンクは計画本文の下に、別の段落として置く。** 計画が長いほど、末尾に出口が無いと
  「読んだ後どうすればよいか」が画面から消える
- コメント本文の組み立ては`src/lib/dispatch/session-plan.ts`。GitHubへ書く経路は異常終了の
  引き上げ（`session-escalation.ts`）と同じで、**サブPCにGitHubの認証を持たせない**

> **計画レビューの自動反映（#3616・#3648）。** 計画レビューが届くと、Jevが指摘を採用するか判断し、採用なら
> Claude Codeのセッションへ画面の一括ボタンと同じ修正が通知なしで送られる。不採用・判断不能・設定OFFのときは人へ通知する。それまで確認待ちのPush通知は、
> 採否が決まるまで保留される。**自動のレビューは初回の1回だけで（#6675）、小さな変更はレビューを省略する**（#3765）。詳細は[gates.md](gates.md)「計画レビューの自動反映と、通知の保留」「計画レビューの対象判定と、初回だけで終える運用」。

### 承認・修正は画面から送れる（#2061）

**`send-keys`は使わない。** 計画を投稿したフックがそのまま画面の返事を待ち、決まった内容を
**Claude Code自身の許可判定**（`hookSpecificOutput.permissionDecision`）として返す。承認なら
`allow`（承認プロンプトを出さずに実装へ進む）、修正なら`deny`＋書かれた本文
（`permissionDecisionReason`。Claudeがそれを読んで計画を練り直す）。承認プロンプトの選択
フォームに答えさせる操作はどこにも無いため、[gates.md](gates.md)の「実行体が判断して組み立てた
文字列・確定キーの送出」の禁止に触れない。

**承認（`allow`）には`hookSpecificOutput.updatedInput`を必ず添える**（#2121）。Claude Codeは
`ExitPlanMode`を**「許可が下りていても人へ聞き直す」ツール**（内部の`requiresUserInteraction`）
として扱っており、`allow`だけを返しても承認プロンプトが出る。**フックが`updatedInput`を
返したときだけ、その聞き直しを省く。** 添えるのは受け取った`tool_input`そのままで、中身は
変えない（「入力を差し替える」機能の副作用を借りているだけで、計画本文を書き換える意図は無い）。
`deny`はもともと聞き直されずClaudeへ渡るため添えない。

- **添え忘れると二重承認に戻る。** #2061の実装は`allow`だけを返していたため、画面で承認した
  あとRemote Controlでもう一度おなじ計画を承認する必要があった。転記の`hook_success`と
  `tool_result`のtimestampを比べると差がそのまま出る（実測で95秒・8分の例がある）。
  境界は`scripts/session-notify-plan.test.mjs`が固定している
- **公開仕様ではない。** 挙動はClaude Code 2.1.239のバイナリで確かめたもので、将来変わりうる。
  変わっても端末に従来どおりの承認プロンプトが出るだけで、セッションは詰まらない
- **画面から答えられるのは、待っている間だけ。** 待ち時間（既定12時間）が切れると`EXPIRED`に
  なり、端末に従来どおりの承認プロンプトが出る。画面には残り時間がカウントダウンで出る
- **待っている間、端末には承認プロンプトが出ない。** 端末に座っていて先に進めたいなら、
  画面の「端末・Remote Controlで答える」を押す。**`Esc`は逃げ道にならない**（#2189で実測）
  ——待ちを抜けてプロンプトへ戻るのではなく**turnごと打ち切られる**（`ExitPlanMode`なら
  計画の提示が無かったことになり、続きは指示し直しになる）。ここは当初「`Esc`で中断すれば
  すぐプロンプトへ戻せる」と書いていたが、実際の挙動は違う
- **端末と画面の両方で同時に答えられるようにはできない。** 端末の承認プロンプトはフックが
  返った後にしか出ず、出たあとにそれへ答えられるのは端末（とRemote Control）だけ——画面から
  そこへ届かせる手段は`send-keys`しかなく、[gates.md](gates.md)で禁じている（選択フォームへ
  組み立てた文字列を送って1問目が勝手に回答済みになった事故がある）。したがって
  **「待っている間は画面が正、降りたら端末が正」を確実に切り替える**のが取れる最善で、
  切り替わったことは画面（「端末に承認プロンプトを出しました」＋Remote Controlのリンク）に出す
- **返事待ちが畳まれたあとも、セッションが入力待ちのあいだは案内を出し続ける**（#3711）。
  結果表示の猶予（3分）で消すと、端末には承認プロンプトが残っているのにissue-deckには何も出ない。
  最新の計画が`EXPIRED`／`DEFERRED`で、セッションが入力待ちのときだけ「端末に承認プロンプトを
  出しました」を出す（`findPlanRequestForIssue`の`sessionWaitingInput`。一覧は直近24時間ぶんを返す）
- **フェイルオープン。** issue-deckが応答しない・返事待ちを作れなかった・`planRequestId`が
  返らなかった、のいずれでも待たずに終える。**この機能が壊れてもセッションは詰まらない**
- **ただし1回の失敗では降りない**（#2108）。宛先は本番のissue-deckで、30分待つあいだに
  数百回引くため、瞬断や再起動で1回外すことは普通に起きる。**降りるのは届かない状態が
  `SESSION_PLAN_POLL_GRACE_SECONDS`（既定60秒）続いたときだけ**
- **降りるときは画面の待ちも畳ませる**（#2108。`POST /api/dispatch/sessions/plan/decision`）。
  伝えないと画面は待ち時間いっぱいカウントダウンを出し続け、**押しても誰も受け取らない
  ボタン**が残る。この往復の応答は最後の確認も兼ねていて、降りる直前に押されていれば
  その結論をそのまま許可判定として使う
- **返事待ちを作るかどうかは、Issueコメントを投稿できたかとは切り離す**（#2108）。パネルが
  描いているのはDBに保存した計画本文で、コメントの取得には依存していない。コメントを
  書けなかったことを理由に待ちを作らないと、**端末には計画が出ているのに画面からは承認も
  修正もできない**という、いちばん困る組み合わせになる
- 待ち時間は`~/.config/issue-deck/notify.env`の`SESSION_PLAN_WAIT_SECONDS`（質問は
  `SESSION_QUESTION_WAIT_SECONDS`。#2189）（秒。`0`で待たない。
  計画は60〜86400の範囲へissue-deck側が丸める）。`ExitPlanMode`のフックだけ`timeout`を延ばして
  あるのはこのため（`scripts/run-issue-session.sh`。**打ち切られても壊れない**）
- 押した内容（承認・修正・端末で答える）は**Issueコメントとしても残る**。投稿はissue-deckの
  GitHub App名義になるので、末尾の投稿者マーカーで押した本人の発言として画面に出す
- **画面の導線もアプリの中で完結させる。** 計画の返事を待っている間は、Issue一覧の行に
  「計画を承認」（押すとそのIssueが開く）を出し、**Remote Controlの強調（#1964のamber）は
  下ろす**。Issue詳細の確認待ちの案内は「計画へ移動」でパネルまでスクロールし、コメント欄の
  案内も「上の『計画の承認を待っています』から送れます」に変わる。ここを直さないと、
  **アプリで承認できること自体が画面のどこからも読み取れない**
- **パネルはPC版・スマホ版の両方の詳細に置く。** Issue詳細は`issue-detail.tsx`と
  `mobile/mobile-issue-detail.tsx`で別のコンポーネントで、片方へ足しただけでは
  もう片方が従来どおりの案内のままになる（置き忘れは`plan-approval-mount.test.ts`が捕まえる）
- **押した結果は「どの計画に対して押したのか」まで持つ**（#2158）。**Issue詳細はIssueを
  切り替えてもアンマウントされない**（`issue-deck-shell.tsx`は`<IssueDetail>`に`key`を
  付けていない）ため、パネルが「承認した」とだけ覚えていると、別のIssueの計画・出し直された
  計画に差し替わってもその表示が残る。実際に、**上に「計画の承認が必要です（待機中）」、
  下に「承認を送りました」が同時に並び、押していない計画が承認済みに見える**状態が出た。
  押した結果は`request.id`と対で持って照合し、詳細側も`key={planRequest.id}`でパネルごと
  作り直す（書きかけの修正本文が別のIssueへ持ち越されるのも同時に防げる）。
  Issue固有の状態を持つ子コンポーネントを詳細へ足すときは同じことが起きうる
- **修正には画像を添付できる**（#2425）。入力欄は`MentionTextarea`なので貼り付け・
  ドラッグ&ドロップ・「画像を添付」がそのまま使え、画面の直しを頼むときに
  スクリーンショットや手描きのラフを1枚渡せる（文章で書き起こすより速くて正確）。
  **文字数の上限（2000）を数えるのは人が書いた文章だけ**で、末尾に並ぶ画像記法は
  枚数（10枚）で抑える——URLが1枚100文字前後を食うため、同じ枠で数えると
  「3枚貼っただけで書ける文章が1割減る」ことになる。**画像だけ（文章なし）でも送れる。**
  - **フックが運べるのは文字列だけで、画像そのものは渡らない。** URLをそのまま置くと
    Claudeは「URLが書いてある」ことしか読み取れないため、`revisionText`を返すときに
    取りに行き方（`curl`で落として`Read`で開く）を`buildPlanRevisionReason`が添える。
    `WebFetch`ではなく`curl`＋`Read`なのは、`WebFetch`がHTMLをMarkdown化して要約する
    ツールで画像そのものを見せられないため（#195と同じ理由。[dispatch.md](dispatch.md)）
  - **定型文を差し込む先は本文で、添付の後ろではない。** 末尾へ足すと画像記法の下に文が
    来て添付として読めなくなり、サムネイルが消えて本文にURLが出る
- サーバー側は`src/lib/dispatch/session-plan-request.ts`（値の検証・表示の判定）と
  `src/lib/dispatch/plan-requests.ts`（DB）。画面は`plan-approval-panel.tsx`、
  一覧の導線は`issue-list.tsx`＋`lib/remote-control-attention.ts`、案内の文言は
  `lib/github/check-user-guidance.ts`

### フックが何をしたかは転記の`hook_success`で追える

**フックの標準出力・標準エラー・所要時間・終了コードは、転記（`~/.claude/projects/<スラッグ>/<セッションID>.jsonl`）に
`{"type":"attachment","attachment":{"type":"hook_success",...}}`として残る**（#2108で判明）。フックは
端末に何も出さないまま終わることがあり、issue-deckにも残らないため、**ここが唯一の記録**になる。

```bash
python3 -c '
import json, sys
for line in open(sys.argv[1]):
    hook = (json.loads(line).get("attachment") or {})
    if hook.get("type") == "hook_success":
        print(hook["hookName"], hook["durationMs"], repr(hook["stderr"]))
' <転記のパス>
```

「計画の返事待ちが108秒で降りていた」も、`durationMs: 107886`と
`stderr: session-notify: 計画の返事をissue-deckから取得できませんでした`から確定させた。
**フックの挙動を疑ったら、まずここを見る。**

### 計画本文は`ExitPlanMode`の引数では渡ってこない（版による）

**Claude Code 2.1.239の実測では`tool_input.plan`に本文が入っていた**（#2108）。下に書いた
「渡ってこない」は当時の実測で、**版によって変わる**。引数にあればそれを使い、無ければ転記から
探す二段構えはそのまま残す——どちらかに寄せると、寄せた側でない版に当たった時点で計画が
載らなくなる。

**計画は`~/.claude/plans/<スラッグ>.md`にある。** plan modeに入るとClaude Codeがそのパスを
エージェントへ指示し、エージェントが`Write`／`Edit`で書く。`ExitPlanMode`は**そのファイルを
読むだけで、計画を引数に取らない**（ツールの説明にも「This tool does NOT take the plan content
as a parameter - it will read the plan from the file you wrote」とある。実測でも
`tool_input`は空）。当初は`tool_input.plan`から取るつもりで書き、動かなかった。

そこで`session-notify.sh`は、フックのJSONにある`transcript_path`を末尾から読み、
**エージェントが最後に`Write`／`Edit`した`~/.claude/plans/`直下の`.md`**を計画ファイルとみなす。

- **ツールの引数（`tool_use`ブロックの`input.file_path`）から拾い、本文の文字列一致では
  探さない。** 転記ファイルにはコマンドの出力も引用も入るので、「`~/.claude/plans/`配下の
  パスらしき文字列」を拾うと、**別セッションの計画ファイルの話をしただけの行**を掴む
  （実際に踏んだ）
- 末尾から探すのは、却下されて書き直された場合に新しいものが後ろに来るため。転記ファイルは
  数MBになりうるので末尾8MBだけを読む
- 引数で渡ってくる版に当たった場合はそちらを優先する（版差に強くしておく）
- **読めなければ黙って諦める。** プロンプト側に手で投稿する経路が残っている

### 計画ファイルの`Write`と同じ応答で呼ぶと、入力が`{}`になる（#3136）

**Claude Codeは`ExitPlanMode`を呼んだ時点で計画ファイルを読み、入力（`plan`・`planFilePath`）へ
詰める。** 上の「実測でも`tool_input`は空」と「2.1.239では入っていた」の食い違いは版差ではなく
これで説明がつく。エージェントが計画ファイルの`Write`と`ExitPlanMode`を1つの応答に並べると、
詰める時点でまだファイルが無いため入力が`{}`になる（2.1.278の実測: 並べた4件は全件`{}`、
別の応答で呼んだ約25件は全件本文入り）。

入力が`{}`のときに起きること:

- **Remote Control（Claudeアプリ）の承認カードに計画が出ない。** アプリは入力の`plan`を描くため、
  計画本文の無い汎用の「ExitPlanModeが許可をリクエストしています」になる
- **フックも計画を送れないことが多い。** 同じ応答の`Write`はフックが走る時点で転記にまだ
  書かれておらず、上の探し方で見つからない。issue-deckのパネルが出ず、エージェントが後から
  手で投稿するまでIssueにも残らない

そこで`session-notify.sh`は、入力に`plan`が無いとき**1回だけ`deny`で差し戻し**、
「`ExitPlanMode`だけを次の応答で呼び直す」よう伝える。呼び直した方は入力に計画が入るので、
アプリにも画面にも計画が出る。計画ファイルの場所は転記の`plan_mode`添付（`planFilePath`。
plan modeに入った時点で書かれる）から引く。

- **差し戻すのは同じ計画（セッション・パス・中身）につき1回だけ。** 印は
  `~/.local/state/issue-deck/sessions/plan-retry/`に置く。呼び直しても入力へ詰めない版に
  当たったときに、差し戻しを繰り返して先へ進めなくなるのを避ける（2回目は従来どおり、
  計画ファイルの中身を送って待つ）
- 差し戻しの時点では承認プロンプトを出していないので、入力待ちの記録も`00.check-user`も付けない
- あわせてプロンプト（`planCommentNote`・`start-issue.sh`・`generic-start-issue.sh`）でも
  並べないよう指示している。差し戻しは指示が守られなかったときの備え

**この形はClaude Codeの内部仕様に依存する**（Remote ControlのURLを`~/.claude/sessions/`から
引いているのと同じ性質）。壊れても計画が自動で載らなくなるだけで、セッションは止まらない。

### 「ラベルを外してよいか」の印はホスト側に置く

`00.check-user`を外すのは**自分で付けたときだけ**にする必要がある。`Stop`はturnごとに飛ぶため、
無条件に外すと人が別の理由で付けた`00.check-user`まで落とすからである。

その印をissue-deckのDB（`DispatchSession`）ではなくホスト側の状態ファイル
（`<セッション名>.check-user`。#1256の仕組み）へ置いているのは、**`/activity`が`ALIVE`の行が
無ければ何もしない**ため。pollerが1巡する前に計画が出ると記録できず、ラベルだけ付いて外れなくなる。

**印の名前は#1417で`.plan`から`.check-user`へ変えた**（計画の提示以外でも同じ印を使うように
なったため）。読む側は**旧名の`.plan`も見る**（#1456）。1つのセッションの中で新旧のスクリプトが
混ざる経路（後述の`.claude/settings.json`）ができたため、書いた側と読む側で名前が食い違うと
「承認しても外れない」がそのまま再現する。書くのは新しい名前だけで、消すときは両方消す。

計画待ちのまま畳まれたセッションでは、`cleanup`が印ごと消すのでラベルは残る。**これは正しい側の
取りこぼし**で、人がまだ計画を見ていないことを表す。起こし直せば新しい計画が投稿され、
その`Stop`で外れる。

なお人が画面の承認ボタンで先に外していることもあるが、`removeIssueLabel`が404を成功として
扱うのでそのまま通る。

## Claude CodeとCodexからの質問にも画面から答える（#2189・#2579）

**`AskUserQuestion`の選択肢は、端末とRemote Controlからしか選べなかった。** 画面に出るのは
「入力を待っています」というバッジと「Remote Controlから答えてください」という案内だけで、
スマホから選択肢を1つ選ぶためにTUIを開く必要があった。計画の承認（#2061）と同じ作りを
質問へ広げ、**待っている中身が「1本のテキスト」から「選択肢つきの質問」に変わったもの**として
扱う。

```text
AskUserQuestion（質問）
  → PreToolUse フック → session-notify.sh
       → POST /api/dispatch/sessions/question
            → 回答待ち（SessionQuestionRequest）を作り、そのidを返す
            → 00.check-user ＋ 01.check-input を付与（requestSessionCheckUser）
       → ホストに「ラベルを付けた」印を残す（<セッション名>.check-user）
            → （↑と同じ往復で 00.check-user が付く＝Push通知が鳴る）
       → GET /api/dispatch/sessions/question/decision?id=… を3秒おきに引いて待つ
  → 人がissue-deckの画面で選択肢を選んで「回答を送る」を押す
       → POST /api/dispatch/question-answer
            → 選んだラベルをDBの質問と突き合わせ、回答（質問文 → 回答文字列）を保存
            → 質問と回答を1件のIssueコメントとして残す
       → フックが allow＋updatedInput.answers を返す（＝選択フォームは出ない）
  → ツールはその answers をそのまま結果にする → 作業の続きへ
       → PostToolUse → POST /api/dispatch/sessions/activity → 00.check-user を除去
```

Codexには`AskUserQuestion`とそのフックが無いため、#2579では同じAPIを
`scripts/submit-question.sh <質問JSONファイル>`から呼ぶ。質問ファイルは上と同じ`questions`配列で、
画面・ラベル・Issueコメント・保存する状態はClaude Code経路と共通になる。回答はanswers JSONとして
標準出力へ返し、エージェントがその内容を読んで作業を続ける。期限切れ・通信失敗は非0で止め、
回答されていないのに作業を進めない。

**Claude Code経路では、回答が決まらなければ何も返さず、従来どおりの経路へ倒れる**（待ち時間切れ／
「端末で答える」／issue-deckが応答しない）。Codex経路は未回答を成功にせず、終了コード`2`または
`3`で端末からの確認へ切り替える。60秒の通信猶予・待ちを畳ませる`POST`は計画と同じ作りで、
境界は`scripts/session-notify-question.test.mjs`と`scripts/submit-question.test.mjs`が固定している。

- **回答は`allow`＋`updatedInput.answers`で渡す。** `AskUserQuestion`は入力に`answers`
  （質問文 → 回答文字列。複数選択は`, `区切り）が入っていればそれをそのまま結果にするツールで、
  フックが`updatedInput`を返したときだけ「許可が下りていても人へ聞き直す」挙動
  （`requiresUserInteraction`）が省かれる。**#2121で計画について確かめたのと同じ仕組み**で、
  Claude Code 2.1.241のバイナリで`AskUserQuestion`にも当てはまることを確認した
  （抑止の条件はツールがMCP由来でないことだけ）。**公開仕様ではない**ので、変わっても端末に
  従来どおりの選択フォームが出るだけでセッションは詰まらない
- **質問（`questions`）は受け取ったままを添える。** `updatedInput`はツールのスキーマ検証を
  通るため、質問を作り変えると回答ごと`deny`になる。画面から届いたラベルも**DBに保存した
  質問と突き合わせてから**回答に載せる（`buildSessionQuestionAnswers`）——ここが緩むと、
  質問に無い文字列がそのままツール入力へ入る
- **Issueコメントは、答えたときに1件だけ書く。** 質問が出た時点では書かない——聞かれただけで
  答えていないものがIssueに増えると、後から読む人には何が決まったのか分からない。
  代わりに`00.check-user`＋`01.check-input`で「人を待っている」ことだけを残す
- **ラベルの付与は待ちを作れたかどうかと切り離す。** 質問が出た＝人を待っているのは確かで、
  画面から答えられるかどうかとは別の事実。紐付けると、画面にも一覧にも「待っている」ことが
  出ないIssueができる（#2108で計画について学んだのと同じ）
- **待ち時間は計画と別の環境変数だが、既定は同じ12時間（上限24時間）**（`SESSION_QUESTION_WAIT_SECONDS`。
  #2850・#3823で30分から延長）。以前は`ExitPlanMode`が1セッションに1回の関門なのに対し**質問はturnの途中で
  何度も起きる常用経路**で、待っている間は端末で答える手段が実質的に無い（`Esc`はturnごと
  打ち切る。上記）ことを理由に計画より短くしていたが、#2822でIssue詳細のセッション行に
  「アプリで答える」トグルが追加され、画面待ちに入るかどうか自体を人が選べるようになった
  ため揃えた。**引く間隔と降りるまでの猶予は計画と共有する**
  （`SESSION_PLAN_POLL_INTERVAL_SECONDS`・`SESSION_PLAN_POLL_GRACE_SECONDS`）——どちらも
  「issue-deckへ何秒おきに引き、届かない状態が何秒続いたら降りるか」という同じ性質の値で、
  分けても片方だけ調整する理由が無い
- **フックのmatcherは`ExitPlanMode|AskUserQuestion`**（`scripts/run-issue-session.sh`）。
  タイムアウトも両方に掛ける——片方だけに付けると、付いていない方は既定の10分で打ち切られ、
  画面から答えられる時間が縮む
- **効くのはissue-deckのセッションだけではない。** フック設定を書く`run-issue-session.sh`は
  `generic-start-issue.sh`（他リポジトリのローカルセッション）と`start-manual-step-session.sh`
  （手作業セッション）からも呼ばれる。どちらもissue-deckが見ているIssueから起動するので
  パネルは出るが、**issue-deckに無いIssueで質問すると待ち時間ぶん誰も答えられない**
  （待ち切れば端末のフォームへ倒れる）。既定の12時間がここの上限でもある
- **質問の中身はPush通知に載せない。** 通知はIssueの識別と「確認待ち」であることだけを出し、
  中身は開いてから読ませる（計画本文を通知に載せないのと同じ理由）
- **パネルはPC版・スマホ版の両方の詳細に置く**（置き忘れは`plan-approval-mount.test.ts`が
  捕まえる）。押した結果は`request.id`と対で持ち、詳細側も`key={questionRequest.id}`で
  作り直す（#2158と同じ理由）
- **画面の案内は質問を計画より先に見る。** 計画を出したあとに質問することはあり、そのとき
  待たれているのは新しい方（質問）になる（`check-user-guidance.ts`・`local-session-notice.tsx`）
- **質問の前提（直前のコメント）をパネルの中に出す**（#2742）。エージェントは
  「上記の計画で実装を進めてよいですか？」のように、**直前に自分が投稿したコメントを指して**
  聞くことが多いが、そのコメントは画面ではコメント欄のずっと下にある。読みに行くと選択肢が
  画面外へ出るため、**スマホでは前提と選択肢を同時に見られない**。選択肢の真上に、その
  コメントを畳んで置く（「全文を表示」で開く。計画の承認パネルが計画本文を枠内に出すのと
  同じ作法）。
  - **質問とコメントを結ぶデータは無い。** 質問はリポジトリとIssue番号でしか紐付いておらず、
    どのコメントを指しているかはツール入力に現れない。選んでいるのは**取得済みコメントの
    末尾から見て、エージェントが書いた最新の1件**でしかないので、**役割（計画ボットなど）と
    投稿時刻を必ず添える**——今の質問と関係のある発言かを判断するのは読む側になる
  - **案内ボット（受付・締め）・通知ボット・回答ボットは前提にしない。** 拾うと
    「対応を開始します」や前回の回答が前提として出る。判定は`findQuestionPremise`
    （`src/lib/dispatch/question-premise.ts`）で、自動投稿かどうかは本文のマーカーだけで
    見る（`isMarkedAutomationComment`。ローカルセッションの`gh`は本人のトークンで動くため
    投稿者名では区別できない）
- **質問と同じ応答の本文が読めれば、コメントより優先して前提に出す**（#3569）。
  「上記のコードを実行します」の「上記」は端末に書いた本文で、Issueコメントには無い。
  コメントから推定すると古い計画などが出て、肝心のコードが見えなかった。コメントから
  選んだ前提には「（推定）」を添える
  - **同じ応答の本文は`PreToolUse`の時点では転記に無い**（#3569で実測。本文もtool_useも、
    ツールの実行が終わるまで書かれない。#3136の`Write`と同じ）。そこで`AskUserQuestion`を
    **1回だけ`deny`で差し戻し**、同じ引数で次の応答から呼び直させる（`question-retry`）。
    呼び直しの時点では差し戻した応答が転記に載っている。代わりに質問のたびに差し戻しが
    1回入る
  - **拾うのは、転記の最後のアシスタント応答が`AskUserQuestion`で終わっているときだけ。**
    その応答と同じ`message.id`の行の`text`ブロックのうち、質問より前のものだけを集める。
    応答の境界を決めずに末尾から拾うと、前の応答の古い本文を「質問直前の発言」として出す
  - **本文の入った`thinking`ブロックも拾い、引用（`> `）にして並べる**（#3809）。前置きを
    `text`でなく思考に書いたまま質問することがあり（実例は思考→思考→`AskUserQuestion`で
    `text`が無い応答）、Claudeアプリには左罫線の引用として見えているのに画面には前提が
    出なかった。転記の`thinking`はふつう署名だけで本文が空なので、本文があるものはセッションの
    画面にも出ているものに限られる。応答をまたいだ前置き（本文→別の応答でBash→質問）は
    遡る境界が決まらないため、引き続き拾わない
  - 差し戻しの印は`~/.local/state/issue-deck/sessions/question-retry/`にセッションごとに置く。
    差し戻しから180秒以内に来た質問を呼び直しとして扱い、受け取ったら印を消す（残すと、
    続けて出た次の質問が差し戻されずに前の応答の本文を拾う）。待ち時間0のホストとCodexは
    差し戻さない
- **待ちを作らない質問（「アプリで答える」ON・待ち時間0）でも、同じIssueの古い待ちは畳む**
  （#3569）。畳まないと、前の質問が期限まで「回答を待っています」として出続け、新しい
  質問ではなく古い質問文を見て答えることになる
- サーバー側は`src/lib/dispatch/session-question-request.ts`（値の検証・表示の判定）と
  `src/lib/dispatch/question-requests.ts`（DB）。画面は`question-answer-panel.tsx`、
  前提の選び方は`question-premise.ts`、一覧の導線は`issue-list.tsx`

## Claude Codeアプリ側で答えるセッションに切り替える（#2822）

**画面から答えられるようにしたことの裏返しで、待っているあいだはClaude Codeアプリに何も
出なくなった。** 計画（#2061）も質問（#2189）もフックが返ってからでないと端末へフォームが
出ないため、待ちを作っている数分〜30分のあいだ、Remote Controlを開いても選択肢が現れない。
手作業Issueのセッション（#2771）をアプリ側でそのまま進めたい場面では、これが
「アプリに何も出てこない」として出る。

そこで**セッション1本ごとのトグル**（Issue詳細のセッション詳細の「アプリで答える」。#6031。ONのあいだはカードにも注記が出る）を置き、
ONのあいだは受け口が待ちを作らない。

```text
セッションの起動（run-issue-session.sh）
  → POST /api/dispatch/sessions/started → answerInApp を false へ戻す（＝毎回OFFから始まる）

「アプリで答える」をON（Issue詳細のセッション詳細）
  → POST /api/dispatch/sessions/answer-mode
       → DispatchSession.answerInApp = true（Codex・終了済みのセッションは断る）
       → いま待っている計画・質問を `defer` で畳む（＝フックがその場で降りる）
… 次の AskUserQuestion / ExitPlanMode …
  → PreToolUse フック → /sessions/question ・ /sessions/plan
       → 計画コメントの投稿・00.check-user の付与は**従来どおり**
       → 待ちを作らず questionRequestId / planRequestId に null を返す
  → フックは何も出力せずに終える
  → Claude Codeが端末へ選択フォーム・承認プロンプトを出す（＝Claude Codeアプリにも見える）
```

- **変えるのは「どこで答えるか」だけ。** Issueコメント（計画本文）・`00.check-user`・
  Push通知はONでも出す。**記録と気付ける経路まで一緒に消すと**、答え先が変わっただけのはずが
  「何も起きていない」ように見える（#2108で計画について学んだのと同じ線）
- **ONにした瞬間に、待っているパネルを畳む。** 畳まないと、押した本人の目の前に
  「押しても行き先が変わらないパネル」が待ち時間いっぱい残る。畳む経路は画面の
  「端末・Remote Controlで答える」と同じ`defer`で、フックはそれを読んで待ちを降りる
- **フック（`session-notify.sh`）は変えていない。** `json_field`は文字列以外を空にするので、
  `questionRequestId: null`を受け取ると`wait_for_question_answer`が即座に返る。したがって
  **サブPCのチェックアウトが古いままでも効く**
- **全体設定（`AppSetting`）にはしない。** 別のIssueをスマホから答える経路まで一緒に切って
  しまう。効くのは切り替えたセッションだけ
- **既定へ戻すのは起動報告（`POST /api/dispatch/sessions/started`）でやる。** pollerの巡回
  （`isRevivedSession`）任せにすると2つ取りこぼす——動くのは**次の一括報告**（既定60秒ごと）で、
  しかも`ALIVE`のまま立ち上がり直した行では`ALIVE` → `ALIVE`なので**一度も動かない**。
  手作業セッションは起動から数秒で`AskUserQuestion`を出す（コマンドを実行する前に必ず全文を
  示して聞く）ため、前のセッションのONがそのまま効いて画面に回答パネルが出なくなる。
  `isRevivedSession`側の破棄も残してあるが、あれは保険
- **Codexのセッションでは切り替えられない。** `AskUserQuestion`のフックが無く（待ちを作るのは
  `scripts/submit-question.sh`）、Remote Controlも無い（出るのは10分で切れるペアリングコード
  だけ。#2524）ので、切り替えた先が存在しない。**画面で出し分けるだけにしない**——Codexの質問も
  同じ受け口へ登録し、`questionRequestId`が返らないと`submit-question.sh`は終了コード3で端末へ
  倒れるため、UIだけの出し分けが緩んだ瞬間に**画面からもアプリからも答えられない質問**ができる。
  受け口（`setSessionAnswerInApp`）も`codexThreadKnown`で断る
- **効くのは`DispatchSession`の行がある間だけ。** pollerが1巡する前に質問が出ると行がまだ
  無く、そのときは既定（画面で受け取る）に倒れる——待ちが1回できるだけで詰まらない
- サーバー側は`src/lib/dispatch/session-answer-mode.ts`（判定・切り替え・待ちの畳み）と
  `POST /api/dispatch/sessions/answer-mode`（Supabase認証）。画面は
  `issue-session-status.tsx`で、**出口（「Claude Codeアプリで開く」）と同じ行に置いて畳まない**
  ——押した直後に開くのがその隣のボタンで、離すと「アプリで答えられること自体」が画面から
  読み取れなくなる

## 受付と締めもIssueのコメントへ残す（#1119）

計画（#1342）を自動で載せるようにしても、**Issueのコメント欄だけを見て追える範囲はActionsに
届いていなかった**。無人実行のコメントと突き合わせると穴は2つある。

| Actionsのコメント | ローカルの状況 |
| --- | --- |
| 受付コメント（モード判定の直後・`guide`。#75） | **無かった。** 起動からエージェントの最初の投稿まで、画面には何も出ない |
| 計画コメント | ✅ `ExitPlanMode`のフック（#1342・`session-plan.ts`） |
| 完了報告コメント | プロンプトの「Issueに残す記録」に**項目自体が無かった**（計画・判断・中断だけ） |
| PR作成／developへのマージ | ✅ `issue-labels.yml`。GitHub側のイベントで動くので経路が同じ |
| 失敗時のフォールバック通知 | 異常終了だけ ✅（#1217・`session-escalation.ts`）。**正常に終わって何も投稿しなかった場合**は拾えない |

埋め方は3つで、どれも投稿するのはissue-deck（GitHub App名義）。**サブPCにGitHubの認証を
持たせない**ための一本化は#1342と同じ。

```text
run-issue-session.sh（claudeの起動直前）
  → POST /api/dispatch/sessions/started → 受付コメント（session-start.ts）
… セッション …
run-issue-session.sh の cleanup（trap） → POST /api/dispatch/sessions/ended
poller の巡回（trapを通らなかった場合）  → POST /api/dispatch/sessions
  → どちらも markDispatchSessionEnded / reportDispatchSessions
     → 記録が何も無ければ締めコメント（session-wrapup.ts）
```

### 受付をエージェントに任せない

**Actions側が受付を独立したシェルステップに置いているのと同じ理由**（#75）。エージェント自身に
委ねると、調査に時間がかかった場合や途中で行き詰まった場合に「依頼を受け取ったこと」自体が
伝わらない。ローカルではさらに、Actions UIに相当する実行ログが無いぶん「押したのに何も
起きていない」と区別が付かない。そのため受付コメントには`tmux attach -t <セッション名>`を必ず
載せ、様子を見に行ける先を最初の1件で渡す。

- 役割の表示は`guide`（案内ボット）で、Actionsの受付と揃える（#860）。受付はモードによらず
  案内であって、実装作業そのものの報告ではない
- **重複は抑止しない。** 1起動につき1件で、Actionsもdispatchのたびに受付を出すので挙動が揃う。
  同じIssueで起こし直したことがコメントの並びから分かる方が、追う側にとって都合がよい
- 投げるのは`claude`の**起動直前**。`claude`はフォアグラウンドで走るので、それより後ろに置くと
  セッションが終わるまで投稿されない

### 締めコメントは「記録が1件も無いとき」だけ

完了報告はプロンプトの指示、つまりエージェントが従うかどうかに依存していて担保が無い（#1342で
計画に同じ問題があったのと同じ構図）。そこでセッションが消えた時点でIssueを見に行き、
そのセッションの間に何も残っていなければ締めのコメントを書く。

- **`00.check-user`は付けない。** ローカルは人が横にいる前提で、意図的に畳んだだけで要確認バッジが
  立つのは過剰。人の判断が要る異常終了は#1217が`00.check-user`込みで拾うので穴にはならない
- **重複はDBの列ではなくマーカーで防ぐ。** 呼び出し経路が`trap`（`/sessions/ended`）とpollerの
  巡回の2つあり、どちらも同じセッションについて呼びうる。`session-wrapup.ts`は**自分の
  `<!-- issue-deck:session-wrapup -->`も「記録あり」に数える**ので、2回目は投稿しない。
  `DispatchSession`へ列を足せば済む話ではあるが、マイグレーションは`CLAUDE.md`の自動マージ
  不可カテゴリなので、足さずに済む形を選んだ
- **基準時刻は受付コメントの投稿時刻**で、`DispatchSession.firstSeenAt`はその代替に留める。
  `firstSeenAt`はpollerが最初に見た時刻で、起動から最大1巡（既定60秒）遅れる。その差の間に
  計画が出ると「記録なし」と誤判定する
- 数えるのはマーカーを持つコメントだけで、**人が書いたコメントは数えない**。ここで見たいのは
  セッションが何をしたかで、`11.local`が付いている間、人のコメントはそもそもセッションに
  届かない（#1287）

### プロンプト側にも完了報告を書く

自動化は「何も残らなかった」を検出するだけで、中身のある完了報告の代わりにはならない。
`scripts/prompts/implementation-agent.md`・`generic-implementation-agent.md`の「責務とIssueに残す記録」に
**完了報告**（PRのURL・変更の要約・テスト内容）を必須項目として足してある。粒度は無人実行の
`.github/prompts/implement.md`に揃えた。あわせて「着手した旨は投稿しない」（受付が自動で出るため）
も書いてある。

**文面を変えたら`node scripts/generate-prompt-templates.mjs`を実行する**
（`src/lib/prompts/templates.generated.ts`。ずれは`src/lib/prompts/templates.test.ts`が検出する）。

## 扱うイベント

`--permission-mode auto`（#1205）により承認プロンプトは激減しているので、報告するのは
**「本当に人の判断が要るもの」と「完了」**に絞る。判定は
[scripts/session-notify.sh](../../scripts/session-notify.sh)が持つ。

| フック | 条件 | 意味 | issue-deckへ |
| --- | --- | --- | --- |
| `Notification` | `notification_type` が `permission_prompt` | 承認プロンプト・`AskUserQuestion`の質問 | 様子（`waiting_input`）＋`00.check-user`（＝Push通知） |
| `Notification` | `notification_type` が `idle_prompt` | 応答終了から60秒アイドル | **送らない** |
| `Stop` | — | 応答の終了。無人で回すセッションでは実質「作業完了」 | 様子（`responded`）＋`00.check-user`を解く保険 |
| `Stop` | 転記の末尾が「クラシファイアの拒否のあと一度もtool_useが無い」か「少しだけ確認して拒否に触れて終えた」形 | 拒否されたまま応答を終えた（#2844・#5011） | Issueコメント＋`00.check-user`＋`01.check-blocked`＋様子（`waiting_input`）（後述） |
| `PreToolUse` | `tool_name` が `ExitPlanMode` | 計画の提示（#1342） | 計画を送り、画面の返事を待つ |
| `PreToolUse` | `tool_name` が `AskUserQuestion` | 質問（#2189） | 質問を送り、画面の回答を待つ |
| `PermissionRequest` | — | 承認ダイアログを出す直前（#2971） | **送らない**（何の許可かをホスト側の`.permission`へ控える。後述） |
| `PostToolUse` | 状態ファイルの最後のイベントが `permission_prompt`、かつ許可を求めたツールそのもの（#2971） | 人が答えて作業へ戻った（#1357） | 様子（`working`）＋`00.check-user`を解く |
| `PostToolUse` | `tool_name` が `Artifact`・`mcp__claude-artifacts__publish_files`・`publish_version`（公開のとき。#5144） | アーティファクトを公開した（#2154） | HTMLの原本を送る（後述） |
| `PreToolUse` / `PostToolUse` | すべて | いま何をしているか（#2705） | **送らない**（ホスト側の`.step`へ書き、pollerが運ぶ。後述） |
| `SessionStart` | — | Claude Codeが開始した（#1465） | **送らない**（ホスト側の印を消すだけ。後述。Codexではここで`codex queue`の宛先を残し、スレッドに`<リポジトリ名> #<Issue番号>`の名前を付ける。#2519・#2540） |
| （フックではない） | pollerが合成する `SessionInterrupted` | APIエラーで中断（#1971）／ツール呼び出しが実行されないまま停滞（#2655） | Issueコメント＋`00.check-user`＋`01.check-blocked`（#2280。後述） |

### 許可待ちは、許可を求めたツールが走るまで解かない（#2971）

**`PostToolUse`を「人が答えた」合図にしていたため、許可待ちの`00.check-user`が数秒で外れていた。**
asset-manager #451では、`Read`の許可待ちで15:33:43に`00.check-user`が付き、3秒後に外れた。
裏で動いていたExploreサブエージェントのツール実行が「直前が`permission_prompt`」の条件を
満たしたため。確認待ちのPush通知は付与から3分待って送る作り（`check-user-push.ts`）なので
一度も鳴らず、画面も「作業中」のまま、セッションは19分止まっていた。

- **サブエージェントから飛ぶフックには`agent_id`が付く**（Claude Code 2.1.274のフック入力の
  スキーマで確認。メインスレッドでは付かない）。並行して呼んだ別のツールの完了も同じ形で紛れ込む
- そこで`PermissionRequest`（承認ダイアログを出す直前に飛ぶ）で、**ツール名と「何に対する
  操作か」の1項目（`file_path`・`command`・`url`など）に`agent_id`を混ぜた指紋**をホストの
  `<セッション名>.permission`へ控え、指紋が一致した`PostToolUse`だけを「答えた」と読む。
  **全入力で指紋を取らない**——`PostToolUse`の`tool_input`には既定値が補われることがあり、
  食い違うと`Stop`まで外れなくなる
- **記録が無い入力待ち**（質問・計画は`PreToolUse`で記録する。`PermissionRequest`が飛ばない版）では、
  `agent_id`付きの`PostToolUse`だけを捨てる。`AskUserQuestion`・`ExitPlanMode`は記録しない
  （回答の`answers`が入力へ足され、指紋が一致しない）
- 記録は`working`・`Stop`で消し、質問・計画の待ちに入るときも消す（拒否されて残った記録が、
  次の待ちの照合を外さないように）。照合に外れても`Stop`が保険として`00.check-user`を外す
- **何の許可かを画面へ出す。** `Notification / permission_prompt`は「ダイアログが出た」ことしか
  言わないので、控えたツール名と表示用の対象を入力待ちの報告（`waitingTool`・`waitingTarget`）に
  添え、`DispatchSession`の同名の列へ入れる（入力待ち以外の様子を受け取ったら消す）。
  **対象はファイルのパスかURLのホスト名だけで、`Bash`のコマンド本文は運ばない**（`step`と同じ線）。
  質問の選択フォームでも同じ`Notification`が飛ぶため、記録から120秒以内のときだけ添える
- **`PermissionRequest`のフックは何も出力しない。** 出力するとClaude Codeが許可判定として読む。
  画面から「許可」「拒否」を返す作りにはしていない（待っている間はClaude Codeアプリに
  ダイアログが出なくなるため）
- 境界は`scripts/session-notify-activity.test.mjs`の「許可待ち（#2971）」が固定している

### フックのJSONは環境変数で子プロセスへ渡さない（#2985）

**Linuxは環境変数1つ（argvの1要素）の長さを`MAX_ARG_STRLEN`＝128KiBに制限しており、超えると
`execve`が`E2BIG`（`Argument list too long`）で失敗する。** `PostToolUse`のJSONはツールの応答を
丸ごと抱えるので、画像の`Read`（base64で数百KB）・長いファイルの読み取り・出力の多い
コマンドで簡単に超える。

`session-notify.sh`は`export HOOK_JSON`でpython3へ渡していたため、**超えた回はそこから先の
すべての外部コマンド（python3・curl・git）が起動できず**、何も報告しないまま`exit 0`で
終わっていた。このスクリプトは何が起きても`exit 0`で返す約束なので、**失敗はどこにも出ない。**
#2985で実際に起きたのは次の形。

1. `Read`（画像）で`PermissionRequest`が飛び、指紋とツール名をホストの`.permission`へ控える
   （ここは`tool_input`だけなので小さく、成功する）
2. 人が承認し、`Read`が走る
3. `PostToolUse`のJSONが約500KBになり、指紋を作るpython3が`E2BIG`で起動できない
4. 指紋が空のまま照合に外れて`activity=working`を報告できず、**許可待ちと`00.check-user`が
   `Stop`まで残る**（画面には「許可を待っています」が出たまま）

そこで**JSONは一時ファイル（`mktemp`の0600）へ書き、パスだけを`NOTIFY_HOOK_JSON_FILE`で
渡す**。ファイルは`trap ... EXIT`で必ず消す。`HOOK_JSON`は**シェル変数のまま**（`[[ ... ]]`の
前捌きに使うだけならexportは要らない）で、一時ファイルを作れなかったときだけ従来どおり
exportする。**同じ落とし穴は`report_artifact_to_issue_deck`にもあった**——大きなアーティファクトの
HTMLは`tool_input`に入るため、128KiBを超えると取り込み自体が黙って失敗していた。

境界は`scripts/session-notify-activity.test.mjs`の「ツールの応答が128KiBを超えても…」が
固定している。

### 計画・質問の待ちに入ったら、許可待ちの説明を消す（#2985）

ホスト側の記録（`.permission`）は`session-notify.sh`が計画・質問の待ちで消していたが、
**issue-deckのDBには消す相手がいなかった。** 計画・質問の待ちは`activity`を動かさない
（#2238）ため、直前の許可待ちで入った`activity=WAITING_INPUT`と`waitingTool`がそのまま残り、
一覧の行に「質問に答える」と「許可待ち」が並んで出る（許可を拒否した後に質問しても同じ形になる）。

`createSessionPlanRequest`・`createSessionQuestionRequest`が
`clearDispatchSessionWaitingTool`（`src/lib/dispatch/sessions.ts`）を呼んで、**説明の2列だけ**を
消す。`activity`には触らない——人を待っていること自体は続いており、待っている理由が許可から
質問・計画へ移っただけのため。

**`idle_prompt`を捨てるのは、直前の`Stop`と必ず二重になるため。** 応答が終わって60秒
放置されると発火するので、`Stop`を報告した約60秒後に同じ内容がもう1件飛ぶことになる。

`--permission-mode auto`でも`AskUserQuestion`では`permission_prompt`が発火する（実測）。
autoは「Claudeが自分で判断してよいもの」を自動承認するだけで、人に聞く意思そのものは
潰さないため、この経路は生きている。

`SessionEnd`は使っていない。tmuxのウィンドウを閉じただけのイベントに報告の価値が薄い。

**Codex CLIで起こしたセッションからも、同じスクリプトが呼ばれる**（#2509）。イベント名も
フィールド名（`hook_event_name`・`tool_name`・`tool_input`）もClaude Codeと同じなので読み替えは
無いが、**届くのは`SessionStart`と`Stop`の2つだけ**で、`session-notify.sh`にCodex用の分岐は無い
（来ないイベントは既存の判定がそのまま`skip`にする）。残りが来ない理由と、`--ask-for-approval never`の
Codexでは**このスクリプトが`00.check-user`を付けることが無い**ことは[codex.md](codex.md)を参照。

**`SessionInterrupted`だけはフックではない**（#1971）。APIエラー（529等）でturnが打ち切られると
Claude Codeは`Stop`を飛ばさないため、pollerが自動再開を上限まで試したあとに同じ形のJSONを
合成して`session-notify.sh`へ渡す。**#2280より前はSignalyへ通知するだけだった**が、通知先が
無くなったので専用の受け口（`POST /api/dispatch/sessions/interrupted`）へ送り、**異常終了
（#1217）・起動確認での足止め（#1465）と同じ形**——Issueコメント＋`00.check-user`＋
`01.check-blocked`——で引き上げる（文面は`src/lib/dispatch/session-escalation.ts`）。

- **様子の受け口（`/activity`）へは相乗りさせない。** 中断は「今このセッションが何をしているか」
  を言えない（`working`のまま止まっている、が最後に分かっている事実）。ラベルだけを立てて通す
  こともできるが、それだと**何が起きたのかがIssueに残らず、理由ラベルも`01.check-input`になる**
- **理由は`01.check-blocked`。** ユーザーがやることは「回答」ではなく**続け方の指示**
  （[labels.md](labels.md)の理由ラベルの定義）
- **`00.check-user`の印（`<セッション名>.check-user`）は置かない。** 置くとセッションが動き出した
  `Stop`でラベルが外れるが、人がまだ続け方を指示していないことがある。外すのは人の操作に任せる
- 境界は`scripts/session-notify-activity.test.mjs`と
  `src/lib/dispatch/session-escalation.test.ts`が固定している
- **原因（`interrupt_reason`）は6つ（`question_asked`は#3447、`plan_not_presented`は#4562）**——`api_error`・`tool_call_stall`・`classifier_blocked`・
  `turn_stall`（Codexのターンが閉じないまま止まった形。#3174）。`session-notify.sh`は値を
  そのまま通すだけで、受け入れる一覧を持つのは`SESSION_INTERRUPTED_REASONS`
  （`src/lib/dispatch/session-state.ts`）だけにしてある

### ツールを呼び出したつもりでテキストに書いただけで、実際には呼ばれていないまま止まることがある（#2655）

**`Stop`が正常に発火していても、実質何も進んでいないことがある。** サブPCのキックオフ直後
（Issueの実装を始めた最初のターン）で、Claude Codeが`Agent`ツール（大きな実装をforkへ委任する）を
呼び出すつもりが、実際にはtool_useとして呼び出さず`Agent({ subagent_type: "fork", ... })`という
**コード風のテキスト**を出力するだけで`stop_reason: end_turn`となりターンを終える、という誤動作を
実地の転記（`~/.claude/projects/<スラッグ>/<セッションID>.jsonl`）で確認した。直近3日で調べた
キックオフ4件全て（研究デスク#41・issue-deck#2646・#2653・aide#226）で同じ現象が起きており、
再現性が高い。

このターン終了でも`Stop`フックは正常に発火するため、上の`SessionInterrupted`（#1971）が対象にする
「`Stop`が飛ばないAPIエラー」とは別の現象で、既存の自動再開の対象外になる。issue-deck側からは
「正常に応答した」ように見えたまま、セッションが放置される。

- **判定は`scripts/lib/session-tool-call-stall.sh`が持つ。** 転記の最後のやり取りが
  `assistant`のテキストのみ（`tool_use`を含まない）で、既知のツール名＋`({`という記法を含み、
  かつ一定時間（既定3分。`SESSION_TOOL_CALL_STALL_MINUTES`）転記が更新されていない場合に
  検知する
- **固定文面を自動で最大2回送り、それでも直らないときだけ人へ引き上げる**（#2896）。
  #2655の時点では自動再送信をしない設計だった。根拠は研究デスク#41の実例で、「進めて」という
  **曖昧な**再送信のあともモデルが「自分は先にツールを呼び出した」という誤った過去発言を事実と
  誤認し、`ListAgents`で確認しても見つからないのに「まだバックグラウンドで動いている」と誤答して
  再び止まった、というもの。実測し直したところ、**次の入力が入ったセッションはほぼ全件が
  その後のターンでtool_useへ復帰していた**（固定文面19件・人が打った文面19件。後者には
  「進めて」系も含む）。一方、人が画面のボタンを押すまでの放置時間は中央値12分・最長5時間で、
  待たせている時間のほうが大きかった。開ける形はAPIエラー再開（#1971）と同じ3条件——固定文面・
  3段階プロトコル（`deliver_session_instruction`）・条件を確かめたセッションだけ——で、
  [gates.md](gates.md)の例外もそこに揃えている
- **「固定文面だから解ける」わけではない**（#2896の計画レビュー）。復旧させているのは入力が
  入ったこと自体で、固定文面でも2件は同じ形で再発している。**本文を固定にしているのは
  [gates.md](gates.md)の線（実行体に本文を組み立てさせない）を守るためで、効き目のためではない。**
  ただし「進めて」のような曖昧な文面は`ListAgents`で幻のバックグラウンド実行を探しにいく
  遠回りを実測で残すので、事実を明言する文面のままにする
- **回数の記録を消してよいのは、送ったあと実際にツールが呼ばれたときだけ**（#2896の計画レビュー
  指摘1）。「検知しなくなったら消す」にすると上限が一度も効かない——**送出そのものが転記へ
  `queue-operation`レコードを書いてmtimeを更新する**ため、次の巡回では停滞時間が閾値未満になり
  必ず「検知せず」になる。判定に使うのは`.step`（ツールの実行ごとに進む時刻）だけで、`.event`は
  使わない（`Stop`でも進むが、**この現象のターンは`Stop`が正常に発火している**）
- **「進めて」のような曖昧な継続指示は人が送る場合も避ける**（#2675）。上と同じ誤認識を
  そのまま踏む。引き上げコメント（`session-escalation.ts`）には「呼ばれていないことを事実として
  明言し、実際に呼び出し直すよう指示する」具体的な文言を添えている
- **送る本文の正は2か所にあり、同じ1行でなければならない。** pollerが自動で送るのは
  `SESSION_TOOL_CALL_STALL_BODY`（`scripts/lib/session-tool-call-stall.sh`）、画面の停滞パネル
  （#2886）が送るのは`TOOL_CALL_STALL_BODY`（`src/lib/dispatch/session-stall.ts`）。食い違うと
  「自動で送ったもの」と「人が押して送ったもの」の区別が後から付かないため、
  `scripts/session-tool-call-stall.test.mjs`が一致を固定している
- **既存の`/api/dispatch/sessions/interrupted`をそのまま使う。** pollerが送るJSONに
  `interrupt_reason: "tool_call_stall"`を足し、`session-escalation.ts`側が原因ごとに
  Issueコメントの文言（原因の説明部分だけ）を出し分ける。ホスト・tmuxセッション・出口
  （`tmux attach`・Remote Control・`00.check-user`が自動で外れない旨）の構造は共通
- 停滞時間の判定は`lib/session-resume.sh`の`session_resume_stalled_seconds`をそのまま使う
  （転記のmtimeからの経過秒数という同じ性質のため）。**実際にAgent(fork)が起動できていて
  単に時間がかかっているだけの正常なケースは、転記の最後がtool_useを含む形になるため、この
  閾値の長さに関わらず対象外になる**（`session_tool_call_stall_transcript_untriggered`が
  tool_use有無で先に弾く）。当初はAPIエラー検知（既定10分）より長い既定15分にしていたが、
  この現象に気づくまでの時間を縮めてほしいという要望（#2675）を受けて既定10分へ下げ、#2896で
  さらに3分へ下げた。**APIエラーと違い「エラーの直後に自力で書き始めたturnへ割り込む」余地が
  無い**ため（ターンは`Stop`まで終わっており、次に動くのは人か再送信だけ）、待っても判定材料は
  増えない。判定条件そのものが排他（片方は転記末尾がAPIエラー、もう片方はツール呼び出し風の
  テキスト）なので、APIエラー検知とも競合しない。運用で調整したい場合は
  `deploy/subpc/dispatch.env.example`の`SESSION_TOOL_CALL_STALL_MINUTES`を上書きする
- 境界は`scripts/session-tool-call-stall.test.mjs`（判定・回数管理・文面の一致）と
  `scripts/session-tool-call-stall-recovery.test.mjs`（pollerの「送り直す→上限で引き上げる」の
  順序）が固定している

#### 起こしているのは`sonnet-5`の「セッションまるごとforkへ丸投げ」（#2896）

直近45日ぶんの会話転記1,736件を機械的に走査したところ、この形の応答は**31件（29セッション）**
あり、内訳は次のとおりだった。

- **31件すべてが`claude-sonnet-5`**。`claude-opus-5`は1,089セッションで0件
- **31件すべてが`Agent`ツール**。`subagent_type`は26件が`fork`（残りは`claude`など）
- **27件が最初のターン**（キックオフ文面への最初の応答）
- 実際に成功した`Agent`呼び出しのうち`fork`はsonnetの23件のみで、opusは1件も使っていない。
  一方`Explore`（sonnet 61件・opus 70件）・`Plan`（25件）は両方が正常に呼び出せている

つまり原因は「sonnet-5がキックオフでセッションの作業まるごとをforkへ委任しようとし、その
呼び出しがtool_useにならずテキストで出る」ことに絞れる。sonnetで起動した152セッションの
**約19%**で起きていた。

- **予防はキックオフ文面（`scripts/run-issue-session.sh`）に置く。** 「このIssueの作業そのもの
  （指示ファイルを読む・計画する・実装する）をサブエージェントやforkへ委任しない（調査を
  `Explore`へ委ねるのは構わない）」の1文を必ず足す。**誤出力は最初のターン——プロンプト
  ファイルを読む前——に起きるため、`scripts/prompts/*.md`側に書いても間に合わない**
  （同じ趣旨は2ターン目以降のために両方の実装プロンプトへも書いてある）
- **`--disallowedTools Agent`で機械的に塞がない。** 計画レビュー・コードレビューのセッション
  （`start-plan-review.sh`・`start-code-review.sh`）はそうしているが、実装セッションでは正常に
  使えている`Explore`・`Plan`まで巻き添えになる。止めたいのは「担当する作業そのものを別の
  エージェントへ渡す形」だけ
- **モデルの選択自体は運用の判断として残す。** sonnetを実装に使わない選択もできるが、それは
  画面でIssueごとに選んでいるもので、この現象のために自動で変えることはしない

### auto modeのクラシファイアに拒否されたまま応答を終えることがある（#2844）

**`Stop`が正常に発火していても、人を待って止まっていることがある。** `--permission-mode auto`の
クラシファイアは、**承認プロンプトを出さずに**ツールを拒否し、
`Permission for this action was denied by the Claude Code auto mode classifier`という
tool_resultだけを返すことがある（実測では3回連続で拒否されて初めて承認プロンプトへ昇格する）。
拒否されたエージェントが説明のテキストだけを出してターンを終えると、`Notification`は飛ばず
`Stop`だけが飛ぶため、**画面からは「正常に応答した」ようにしか見えない。**

guchi-apps/aide#253で実際に起きた。`gh pr create`が拒否され（11:55:59）、セッションは説明を
出してターンを終え（11:56:08）、issue-deckには`activity: responded`が載って`00.check-user`まで
外れた。端末を覗いた人が「進めて」と打つ11:59まで、3分間どこにも何も出ていない。

`gh pr create`のような書き込み・外部へ出る操作をクラシファイアの判断に委ねること自体は意図した
設計で（`scripts/lib/agent-allowed-tools.sh`の「何を入れて、何を入れないか」）、**直すのは
伝え方の方**。プロンプトは「拒否されたら`AskUserQuestion`で聞く」と指示しているが、それは
エージェントが従うかどうかに依存していて担保が無い（計画の投稿をフックへ移した#1342と同じ形）。

- **判定は`Stop`の時点で行う**（pollerではない）。転記の末尾をJSONLとして**レコード単位**で読み、
  本物の`assistant`のtool_useと、`user`のtool_resultに入った拒否の決まり文句の前後を比べる。
  拒否のあとtool_useが1件も無ければ「拒否されたきり何も動いていない」とみなす。**判定材料はその
  時点で揃っている**ので、#2655の停滞検知のように時間を待つ理由が無い（待つと、その分だけ人が
  気づくのが遅れる）
- **行の文字列一致では判定しない**（#5011）。Claude Code 2.1.3xxの転記には、拒否の直後に
  `api-request-blob`（直前のassistant発言の複製で、tool_useを含む）が書かれる。以前は
  `"type":"tool_use"`を含む行を探していたため、これを「ツールが走った」と読み、
  guchi-apps/morrow#614で拒否されたセッションを素通りさせた。`isSidechain`（サブエージェントの
  内側）も数えない
- **少しだけ確認して諦めた形も拾う**（#5011）。morrow#614では、拒否のあと`git status`を1回だけ
  叩き、「権限判定に拒否されたので実行していません」で終えていた。拒否が最後の人の入力より後にあり、
  そのあとのtool_useが2件以下で、`Stop`の`last_assistant_message`が拒否・権限に触れていれば対象に
  する。PRのURLなど完了の印があれば外す（質問の判定#3447の「完了報告」は印にしない——諦めた応答は
  「完了報告のコメントも残っています」と残作業として書くため）
- **自力で迂回して作業を続けた場合・`AskUserQuestion`へ進んだ場合は対象外。** どちらも拒否の
  後ろにtool_useが続く（3件以上か、最終応答が拒否に触れない）ので落ちる
- **既存の`/api/dispatch/sessions/interrupted`をそのまま使う**（`reason: "classifier_blocked"`）。
  Issueコメントの原因説明と続け方だけを出し分け、出口の構造は共通
- **`detail`に拒否されたコマンドを載せない。** コマンドにはシークレットが混ざりうるうえ、
  Issueコメントは公開リポジトリに残る（`SessionInterrupted`と同じ約束）
- **状態は`Stop`ではなく`permission_prompt`として記録する。** `Stop`として記録すると回収
  （`reap-sessions.sh`）が猶予（既定5分）で畳みに来て、人を待っているセッションを閉じてしまう
- **引き上げと合わせて、様子（`waiting_input`）も送る。** ここだけは他の引き上げと違う——
  pollerが合成する`SessionInterrupted`は「今どうしているか」を言えないが、こちらは
  **人を待っていると言い切れる**。送らないとそのセッションは「生きていて入力待ちでもない」＝
  **まだ動いている**と判定され（`lib/workflow-badge-activity.ts`の`isSessionActivelyWorking`）、
  左メニュー・ヘッダーの「確認が必要」の件数から外れ、アプリ内トーストも最大10分保留
  される（`lib/check-user-notification.ts`の`CHECK_USER_TOAST_MAX_HOLD_MS`）。Push通知だけが
  鳴る形になり、「画面に出ない」という元の症状が半分残る。**ラベルの付け外し
  （`checkUserRequested`・`planResolved`）はこの往復に載せない**——付けるのは引き上げの受け口で、
  外すのは人の操作、という約束をここで崩さないため
- **理由ラベルは`01.check-blocked`**（`01.check-input`ではない）。ターンは既に終わっており、
  人が新しい指示を入れるまでセッションは動き出さないため、やることは「回答」ではなく
  **続け方の指示**にあたる。「拒否されたら`AskUserQuestion`で聞く」を守れたセッションの方は
  そちらが`01.check-input`を付けるので、ここが拾うのは**守れなかった場合**だけになる
- **同じ停止で二度は引き上げない**（印はホスト側の`<セッション名>.classifier-block`）。
  `Stop`はターンごとに飛ぶため、印が無いと拒否が続くあいだコメントが増え続ける。印を消すのは
  「拒否のまま終わらなかった`Stop`」と「人が答えて作業へ戻った`working`」の2つ
- 境界は`scripts/session-notify-activity.test.mjs`と
  `src/lib/dispatch/session-escalation.test.ts`が固定している

### 計画ファイルを書いたまま、提示せずに応答を終えることがある（#4562）

#4496では、計画ファイルを`Write`したあと「計画ファイルを書き終えました。次の応答で承認を依頼
します。」という文章だけで応答を終えた（Claude Code 2.1.296・sonnet-5-5）。疑問符が無いので
`question_asked`（#3447）にも掛からず、`Stop`は通常の応答終了として報告され、画面は「実行中・
操作は不要です」「計画を作成中」のまま30分放置された（人が手で再開した）。

**文章では判定しない。** `Stop`の時点で転記を読み、次がそろったときだけ「計画を提示していない」とみなす
（`plan_not_presented_key`）。

- 計画モード中——最後の`attachment.type == "plan_mode"`が最後の`plan_mode_exit`より後。
  `permission_mode`が渡ってきて`plan`以外なら対象外
- 最後の計画ファイル（`~/.claude/plans/`直下の`.md`）への`Write`/`Edit`が、最後の`ExitPlanMode`
  の呼び出しより後（＝書き直した計画をまだ提示していない）
- Codexのセッション・サブエージェントの行（`isSidechain`）は読まない。文章での問いかけで
  終えた応答は`question_asked`を優先する

**1回目は`Stop`フックの`{"decision":"block","reason":…}`で差し戻す。** Claude Codeが`reason`を
指示として同じターンを続ける。`send-keys`は使わず、`ExitPlanMode`の差し戻し（#3136）と同じく
フックの判定として返すので、[gates.md](gates.md)の例外は増えない。文面は固定で、提示
（`ExitPlanMode`）だけを求め承認は促さない。提示されれば従来の`PreToolUse:ExitPlanMode`経路で
計画がIssueと画面に載り、人が承認する。

**差し戻しで続けたターン（`stop_hook_active`）でも提示しなかったら、`plan_not_presented`で
引き上げる**（Issueコメント＋`00.check-user`＋`01.check-blocked`＋様子「入力待ち」＋停滞パネル）。
コメントとパネルには「計画はまだ提示されておらず、承認できる状態ではない」と明記する。

- 印は`~/.local/state/issue-deck/sessions/plan-not-presented/`に、セッションと「最後の計画書き込みの
  tool_use id」ごとに1つ（`blocked`→`notified`）。同じ書き込みで差し戻すのも引き上げるのも1回だけ
- 引き上げの送信に失敗したら`notified`にせず、次の`Stop`で送り直す
- 人の指示のあとに計画を書き直して同じ形で止まった場合は、新しい書き込みとしてもう一度だけ差し戻す
  （差し戻しの連鎖は`stop_hook_active`で止まる）
- 境界は`scripts/session-notify-plan-unpresented.test.mjs`が固定している

**適用範囲。** フックは呼ばれるたびに`session-notify.sh`を読み直す。本体チェックアウトから
フックを走らせているセッション（2026-10時点のサブPCはこの形。#4496・#4562の転記で確認）は、
チェックアウトの更新（画面の「更新して再起動」かサブPCの自動更新）のあと、**走っている
セッションにも次の`Stop`から効く**。同期コピー（`~/.cache/issue-deck/launcher-scripts/<SHA>/`）で
起動したセッションは起動時の版のままで、developへ入ったあとに起動したセッションから効く。
issue-deck以外のリポジトリのセッションも同じスクリプトを使うため、共有ワークフローの配布は要らない。

### 人に頼むまま返事が終わったセッション（#6809）

文章で依頼・報告して返事を終えると`Stop`しか飛ばず、`00.check-user`も通知も付かない。質問も作業の
依頼・確認も同じ質問コマンドで出す（`AskUserQuestion`／`submit-question.sh`／`ids ask`。依頼の
選択肢は「対応した／対応しない」）。それでも書いて終えた分は次の2段で拾う。

1. **差し戻し**: `Stop`のたびに`session-notify.sh`が`POST /api/dispatch/sessions/turn-end`へ
   問い合わせ、頼める先が無ければ`{"decision":"block"}`で1回だけ同じターンを続けさせる（`send-keys`は
   使わない）。「頼める先」はIssueがclose済み・`00.check-user`済み・マージ済みか下書きでないopenなPR・
   質問／計画／依存先／秘密値／コマンド承認の待ち・届ける途中のジョブ（`lib/dispatch/turn-end.ts`。
   PRはGitHubへ直接問い合わせる）
   - 繰り返さないための条件は、`stop_hook_active`と`<セッション名>.turn-end-block`の印。印は頼める先が
     確認できた`Stop`で消える
   - 裏の処理（`background_tasks`・`session_crons`）が残っている間は差し戻さない
   - issue-deckへ届かない・GitHubを確かめられないときは差し戻さない
   - Codexの`Stop`も同じ形で差し戻せる（0.180.0で確認）。Geminiは差し戻せないので2だけ
2. **引き上げ**: 返事の終了から10分動きが無ければ、`claim`に相乗りする巡回が
   `turn_end_unattended`で引き上げる（`00.check-user`＋停滞パネル。コメントに最後の返事の末尾を載せる）。
   末尾は秘密値・ホームのパスなどを伏せ、公開情報の登録語に当たれば載せない。人が終了させたセッションは
   扱わず、起こし直すこともしない。GitHubへの書き込みに失敗した回や処理が中断した回は、10分後に
   やり直す（投稿済みのコメントは重ねない）

手作業セッションは対象外。マージ済みPRがあるセッションの後の依頼は拾わない（文章の問いかけは
`question_asked`が拾う）。Codexの非同期質問ツール`request_user_input_async`は回答を待たずに進むうえ
issue-deckへ届かないため、起動引数（`tools.experimental_request_user_input.enabled=false`）で無効にする。

### 計画・デザインを出さずに実装へ進ませない（#4944）

**`21.plan-required`・`25.artifact-required`を守らせていたのは起動プロンプトの文面だけだった。**
guchi-apps/yoteiflow#1321では両ラベルが起動前から付いていたのに、セッションはPlan modeにも
アーティファクトにも触れず、2分でPRまで進んだ。yoteiflowは自前の古い
`scripts/prompts/implementation-agent.md`を持っていて汎用テンプレートより優先されるため、
アーティファクトの指示がそもそも無く、計画の指示も1行だけだった。文面を直しても、読み飛ばされれば
同じことが起きる。

そこで`run-issue-session.sh`が起動時のラベル（プロンプトファイルの`- ラベル:`行）から関門を決め、
`ISSUE_DECK_REQUIRED_GATES`（`plan`・`artifact`）としてフックへ渡す。`session-notify.sh`は
`PreToolUse`で次を**固定の文面で拒否**し、先に計画・デザインを出すよう差し戻す。承認は生成しない。

- worktree内への`Edit`・`Write`・`NotebookEdit`（`.html`・`.htm`は公開前に書く必要があるので通す）
- Bashの`git commit`・`git push`・`gh pr create`（heredocでのファイル書き込みは見分けられないが、
  コミットの時点で止まる）

提示済みの判定は**同じworktreeの転記すべて**から、`ExitPlanMode`の成功結果（または
`plan_mode_exit`）と、HTMLを公開した`Artifact`（またはMCPの`claude-artifacts`。#5144）の成功結果を探す。再開・引き継ぎで転記が新しくなっても、
端末・Remote Controlで承認した計画が効く（どちらもIssueには記録が残らない）。拒否する直前に限り
Issueのラベルを引き直し、外れていれば通す——判定が外れたときに人が解く手段はラベルを外すこと。

- 実装セッション（`ISSUE_DECK_SESSION_KIND`が`implementation`）でClaude Codeのときだけ。Codexは
  `PreToolUse`を繋いでいないので効かない
- 境界は`scripts/session-notify-required-gates.test.mjs`が固定している

### 停滞からの復旧は画面から送れる（#2886）

**引き上げ（`supervisor:session-interrupted`）はIssueコメントと`00.check-user`にしか残って
いなかった。** 送るべき復旧文面はコメント本文のコードブロックとして書かれているだけで、
それを送る導線が画面に無く、`tmux attach`かRemote Control（Claude Codeアプリ）を人が開く
必要があった（guchi-apps/research-desk#118で実際に足止めされた）。

引き上げの受け口（`POST /api/dispatch/sessions/interrupted`）が`DispatchSession`へ
`interruptedReason`・`interruptedAt`を書き、Issue詳細が「セッションが停滞しています」パネル
（`src/components/dashboard/session-stall-panel.tsx`）を出す。

- **送るのは原因ごとの固定文面で、押すのは人**（文面の正は`src/lib/dispatch/session-stall.ts`）。
  状況を読んで文面を組み立てる実行体はどこにも無い。[gates.md](gates.md)の例外2（追加指示）の
  内側で、**違うのは定型文が原因ごとに決まっていることだけ**
- **送出は既存の`INSTRUCTION`ジョブ**（#1012）。pollerの3段階プロトコルをそのまま通るので、
  承認プロンプト・選択フォームの表示中は従来どおり見送られる
- **受け口は`POST /api/dispatch/session-recovery`と分けてある。** ここだけが`00.check-user`を
  外すため、**本文が固定文面のどれかであること**と**セッションが今も停滞していること**を
  サーバー側で確かめ直す。任意の本文は従来どおり「追加指示」で送る（そちらは印を外さない）
- **ジョブに`recovery`を立てる。** 立っていると2つ変わる。
  - **pollerが許可する状態イベントに`working`を足す**（`Stop|working`。poller v29以降）。
    **APIエラーで中断したセッションは`Stop`が飛ばないまま`working`で止まる**ため、既定の`Stop`
    だけでは「セッションが作業中のため送りませんでした」で毎回見送られ、いちばん困る原因に
    対してだけボタンが効かない。`permission_prompt`はここでも許可しない
  - **`00.check-user`を外すのは`succeeded`の報告が届いてから**（`POST /api/dispatch/report`）。
    送出は非同期で見送られることがあり、積んだ時点で外すと**何も届いていないのに札だけ消え、
    Push通知も一覧の印も無いまま放置される**
- **古いpoller（v28以前）では`recovery`が読まれない。** APIエラーの復旧だけが見送られ、
  その理由がジョブの`message`として画面に出る（札は残る）。マージ後は画面の
  「更新して再起動」でサブPCのチェックアウトとpollerを更新する
- **停滞かどうかは書き戻しではなく追い越しで判定する**（`describeSessionStall`）。
  `activityAt`・`stepSeenAt`が`interruptedAt`より新しくなればパネルは消える。解除の受け口を
  作ると、それが飛ばなかったときに「復旧済みなのにパネルが出たまま」が残る。**ただし許可のツールを
  持たない「入力待ち」は追い越しに数えない**（#4562）。`Stop`起点の引き上げ（`question_asked`・
  `classifier_blocked`・`plan_not_presented`）は直後に様子を入力待ちにするため、数えるとパネルが
  一度も出ていなかった
- **`classifier_blocked`だけは「これを送れば直る」文面が無い**（拒否そのものが妥当な挙動）。
  並べるのは人が選ぶ続け方（別の手段へ振る／人が代わりに実行すると伝える）の2つ
- 境界は`src/lib/dispatch/session-stall.test.ts`と
  `src/components/dashboard/session-stall-panel.test.tsx`が固定している

## 見た目案はclaude.aiを通さずissue-deckへ登録する（#5237）

**claude.aiのアーティファクトはアカウントに上限がある。** 実装セッションが見た目案を出すたびに
`Artifact`ツールで公開していたため、ほぼ見た目案だけで200件を超えて上限に掛かった。一方で
issue-deckは下の#2154の仕組みでHTMLの原本を受け取り、自分のオリジンから表示しているので、
**表示に要るのは原本だけで、claude.aiを通す必要が無い。**

- 起動プロンプト（`build-implementation-prompt.ts`・`start-issue.sh`・`generic-start-issue.sh`）は、
  Claude Code・Codexとも`scripts/lib/issue-artifact.sh <HTMLファイル>`で登録させ、`Artifact`
  ツールを使わせない。Codexは元からこの経路（#2597）で、旧名`codex-artifact.sh`はラッパーとして残す
- **登録先はcwdのgitから決める**（ブランチ`issue-<番号>`とremote。`--repo`・`--issue`で上書き可）。
  他リポジトリのセッションはissue-deckのスクリプトを絶対パスで呼ぶため、スクリプトの置き場所では
  なく呼び出し元のcwdを見る
- **`DISPATCH_SECRET`をセッションの環境変数へ広げない。** スクリプトが実行時に
  `~/.config/issue-deck/dispatch.env`から読む（`fetch-issue-images.sh`と同じ形）。Codex向けに
  `run-issue-session.sh`が渡している`ISSUE_DECK_ARTIFACT_*`は互換のため先に読む
- **本文は標準入力で`curl`へ渡す。** 引数に載せると1引数128KiB（`MAX_ARG_STRLEN`）を超えた時点で
  起動できない（旧`codex-artifact.sh`は引数で渡していた）
- `25.artifact-required`の関門は、このコマンドの`Bash`実行が**エラーでなく、出力にIssueDeckの
  `/artifacts/<id>`のURLがある**ときだけ公開済みと数える
- 同じファイルパスで再実行すると、同じカード（同じURL）が差し替わる
- **既存のclaude.ai上のアーティファクトは消しても、issue-deckのカードは残る。** 原本は
  `uploads/artifacts/`にあり、消えるのはカードの「claude.aiで開く」リンクだけ。削除は
  claude.aiのギャラリーから手で行う（`Artifact`の削除は1件ずつ人の確認が要り、セッションからは
  一括で消せない）
- Claude Code本体は自発的な`Artifact`公開を促すので、プロンプトの禁止だけでは漏れうる。漏れても
  下の#2154のフックで従来どおりカードは出る（害はclaude.aiの枠を1件使うことだけ）

## 公開したアーティファクトはissue-deckへ取り込む（#2154）

**claude.aiのアーティファクトページはiframeに入らない。** `https://claude.ai/code/artifact/<id>`は
`content-security-policy: frame-ancestors 'self'`を返すため（実測）、URLだけを画面へ運んでも
「ブラウザに遷移せずにアプリ上で見る」ことにはならない。中身を出している
`<id>.frame.claudeusercontent.com`の方も、トークン付きのパスでしか開かない。

そこで`Artifact`ツールの`PostToolUse`で、**公開したHTMLファイルの原本ごと**
`POST /api/dispatch/sessions/artifact`へ送る。issue-deckは`uploads/artifacts/`へ保存し、
自分のオリジンから`GET /api/issues/artifacts/<id>`として配り直す。

- **`PostToolUse`の間引き（#1357）より前で処理する。** 間引きは「直前が入力待ちのとき」しか
  通さないが、アーティファクトの公開の直前に承認プロンプトが出るとは限らない
- **公開（`action`が未指定か`publish`）だけを拾う。** `list`・`read`・`comments`・`upload_asset`は
  取り込まない
- **受け取るのは`.html`/`.htm`の`file_path`だけ**（#2984）。拡張子を見ずに送っていたときは、
  Designタイプ（キャンバス）から公開したセッションの目次（`project/canvas.json`）がHTMLの
  つもりで送られ、カードに`{"v": 3, "boards": {...}}`というJSONが出た
  （guchi-apps/asset-manager#454）。**`type_url`を渡す公開も取り込まない**——型から器を作る
  呼び出しで、見た目の原本がそこに無い。**キャンバスを解釈しにはいかず**、見た目案は1枚の
  自己完結HTMLで出す約束を起動プロンプト側に置いている
  （[labels.md](labels.md)「見た目案はDesignタイプ（キャンバス）で作らない」）
- **URLはツールの応答から正規表現で拾うだけ**で、取れなくても取り込む。見た目を出すのに
  要るのはHTMLの原本で、URLはclaude.aiで開き直すための逃げ道にすぎない
  - **IDはUUIDとは限らない**（#2984）。いま返ってくるのは
    `https://claude.ai/artifact/XxWDfT8h7LawipKxDoz8nd`のような22文字の英数字で、
    `/code/artifact/<UUID>`だけを拾っていたあいだは`claudeUrl`が常に空になり、カードの
    「claude.aiで開く」も、本文中のリンクのアプリ内プレビューへの差し替えも効いていなかった。
    **判定の正は`src/lib/artifact-document.ts`の`ARTIFACT_URL_PATTERN`**で、フック側の
    正規表現はそれと同じ形を拾う。変えるときは両方そろえる
- **同じファイルパスへの再公開は上書き**（claude.aiでも同じURLになる）。履歴は持たない
- **MCPサーバー`claude-artifacts`経由の公開も同じく取り込む**（#5144。次節）
- 出るのは**近似**。claude.aiが公開時に足しているmermaidの描画とランタイム機能
  （`window.claude.*`）は再現しない。その断りは画面（プレビューの下辺）に出している
- 中身はエージェントが書いた任意のHTML・JSなので、**配信時のCSPと画面のiframeの両方で
  `sandbox`し、`allow-same-origin`は付けない**（付けるとissue-deckのCookie・localStorageへ
  手が届く）

### 公開ツールは途中でMCP（`claude-artifacts`）に差し替わることがある（#5144）

**組み込みの`Artifact`が、セッションの途中でMCPサーバー`claude-artifacts`のツールに置き換わる
ことがある。** issue-deckの設定ではなくClaude Code本体の挙動で、リポジトリ・`~/.claude/settings.json`・
`.mcp.json`のどこにも`claude-artifacts`は無い。2.1.316の転記では、起動時は`Artifact`があり、
Remote Controlの接続とclaude.aiコネクタ（Claude Docs・Notion・Slackなど）の読み込みと同時に
「Replaced in this session by the tools of the MCP server 'claude-artifacts'」という通知が出て
`Artifact`が消えた（転記で見え始めたのは2026-10-30から）。差し替えの条件は公開文書に無く、
組み込みへ戻す設定も見つかっていないので、**両方の形を受ける。**

| ツール | 原本の取り方 | `sourcePath` |
| --- | --- | --- |
| `Artifact` | `file_path`の`.html` | `file_path` |
| `mcp__claude-artifacts__publish_files` | `files`のうち`as`が`index.html`のエントリの`path`（付属ファイルは見ない。index.htmlを含まない更新は取り込まない） | その`path` |
| `mcp__claude-artifacts__publish_version` | 引数の`content`（ファイルが無い） | 合成値`mcp:publish_version:<公開先のID>`（IDは応答のURL→`slug`の順。固定値だと再公開の上書き判定で別々のアーティファクトが1枚に潰れる。見出しは`<title>`→`title`引数で先に決まる） |

- `Artifact`しか見ていなかったあいだ、差し替わったセッションでは(1)カードが出ない、
  (2)`25.artifact-required`の関門（#4944）が公開済みでも実装を止める、(3)一覧に「アーティファクト
  公開中」が出ない、の3つが黙って起きていた
- **関門の判定では、MCP経由に限り応答にclaude.aiのアーティファクトURLがあることも条件にする。**
  MCPの失敗は`is_error`を立てずに本文だけで返ることがあり、`is_error`だけでは失敗を公開済みと数える
- `mcp__claude-artifacts__*`のうち公開以外（`read_artifact`・`list_artifacts`など）は拾わない
- 境界は`scripts/session-notify-artifact.test.mjs`・`scripts/session-notify-required-gates.test.mjs`・
  `scripts/session-step.test.mjs`が固定している

### 計画の承認前は、計画ファイル経由で差し替える（#2200）

**Plan modeで書けるのは計画ファイルだけ**（Claude Code 2.1.241のplan modeリマインダに
`Read-only except plan file (…)`とあり、プロトタイプの案内も「the prototype is built after plan
mode ends, never during it」と言う）。そのため計画の承認を待っている間は、上の`Artifact`ツール
経由の経路が使えない——HTMLファイルを書けないので公開し直せない。#1745・#2110では
「Plan modeの中では差し替えず、承認後に同じパスで再公開する」手順で凌いでいたが、
**承認するまで新しい見た目を見られない**ままだった。

そこで**書ける唯一のファイルである計画ファイルの中にHTMLを置く**。`ExitPlanMode`の
`PreToolUse`フックは計画ファイルの中身をそのまま送ってくるので、
`POST /api/dispatch/sessions/plan`が受け取った本文からHTMLを切り出し、`Artifact`ツール経由と
**同じ`saveSessionArtifact`**へ渡す（`src/lib/dispatch/plan-artifact.ts`）。

```text
画面の「修正を送る」（アーティファクトの直し）
  → フックが deny＋本文を返す → Claudeが計画ファイルのHTMLを書き換える
  → ExitPlanMode → POST /api/dispatch/sessions/plan
       → 計画本文からHTMLを切り出す（残りが計画コメントになる）
       → saveSessionArtifact（同じ sourcePath なら同じカードを上書き）
  → 画面のカードが新しい見た目に差し替わる → 承認
```

- **Plan modeの制約は破っていない。** 書き込みを通すフックも、権限の拡大も足していない。
  エージェントが書き換えるのは計画ファイルだけ
- 合図は**バッククォート3つ以上＋`artifact`**のフェンス。`html`にしないのは、計画に説明用の
  HTML片が入ることがあり、巻き添えで取り込むため
- 差し替え先は直前の`<!-- artifact: <パス> -->`で決める。**`Artifact`ツールで公開したときと
  同じパス**を書いてもらうことで、カードが2枚に増えない。無い場合は
  `plan-artifact:<repo>#<番号>`という実在しないキーへ落とす
- **長さを見るより前に切り出す。** HTMLが載ったままだと計画本文の上限に掛かり、
  計画そのものがIssueへ残らなくなる。切り出しに外れた場合（フェンスが閉じていないなど）も
  諦めずに投稿できるよう、受け取りの上限は埋め込むHTMLと同じ2MBまで引き上げてある
- **計画のPOSTは標準入力から渡す**（`post_to_issue_deck_capture`）。`-d "$body"`のままだと
  数百KBの本文が`ps`の出力にもargvの上限にも掛かり、送信ごと落ちる＝`planRequestId`が返らず、
  **計画コメントも承認パネルも出ない**。アーティファクトの送出が先に同じ理由で
  `--data-binary @-`になっていた
- **閉じていないフェンス・空・上限超過は触らない**（計画本文をそのまま通す）。この機能が
  効かないことより、計画が残らないことの方が損失が大きい
- 取り込めた回だけ、計画コメントの冒頭に「アーティファクトも更新しました」の1行が入る

画面では、Issue詳細の「アーティファクト」カードと、本文・コメント中のclaude.aiリンク
（保存済みのものだけ）から開ける。**カードは畳めるセクションではなく常時表示**（#2190）で、
`25.artifact-required`のIssueではこれ自体が承認の対象——畳まれていると開くまでどの案かが
分からない。各行のサムネイルも同じ配信URLをiframeで縮小したもの（新しい方から6件まで）。

## 報告の中身

`POST /api/dispatch/sessions/activity`へ載せるのは、リポジトリ・Issue番号・様子（`activity`）・
Remote ControlのURL（取れたときだけ）・`00.check-user`を付けるか外すかだけ。開発環境のURL
（#1265。`tailscale serve`が通っているとき）は、セッションの
起動時に`run-issue-session.sh`が同じ受け口へ別途送る。

**応答テキスト（`Stop`フックの`last_assistant_message`）・計画本文・質問の選択肢は、Push通知に
載せない。** 応答本文にはIssue本文の引用・ファイルの中身・コマンドの出力が混ざりうる。
通知に出すのはIssueの識別と「確認待ちである」ことだけにして、中身は開いてから読ませる
（`buildCheckUserPushPayload`）。計画と質問の中身はissue-deckのDBには保存され、画面のパネルに出る。

## セットアップ

**#2280より前はSignalyのwebhook URLの登録が要ったが、今は不要。** 必要なのはissue-deckへの
報告先だけで、それはディスパッチpollerと同じ`~/.config/issue-deck/dispatch.env`
（`APP_BASE_URL`・`DISPATCH_SECRET`）から読む。

1. 待ち時間を既定から変えたいときだけ、`deploy/subpc/notify.env.example`を
   `~/.config/issue-deck/notify.env`へ置いて編集する（**chmod 600**）。無くても動く

   ```bash
   install -D -m 600 deploy/subpc/notify.env.example ~/.config/issue-deck/notify.env
   ```

2. Push通知を受け取る端末で、issue-deckの設定＞通知から購読を1回登録する
   （`src/components/dashboard/settings/notification-settings-section.tsx`）
3. フックの設定は`run-issue-session.sh`が起動のたびに生成する（`PostToolUse`だけは
   リポジトリの`.claude/settings.json`にも入っている。#1456）ので、他にやることは無い

**`dispatch.env`を設定していないPCでは、`session-notify.sh`は黙って何もしない。** メインPCで
同じリポジトリのセッションを起動しても画面には出ない。

**#2280より前に設定したホストには不要な残骸がある。** `~/.config/issue-deck/notify.env`の
`SESSION_NOTIFY_WEBHOOK_URL`と、1Passwordの`apps/issue-deck/session-webhook-url`。読む側が
無くなったので消してよい（放置しても害は無いため、掃除のためのIssueは立てていない）。

## 設定したら1回手で発火させる

`session-notify.sh`はフックから呼ばれる限り**何が起きても`exit 0`で返す**（後述）。
つまり**設定が壊れていても、セッション側には何の兆候も出ない。** 気づける唯一の機会が、
手で叩いたときのstderrなので、設定・変更のたびに1回実行する。

```bash
printf '{"hook_event_name":"Stop","session_id":"manual-test"}' \
  | scripts/session-notify.sh 1231 issue-deck guchi-apps/issue-deck
```

- 成功: 標準出力・標準エラーには何も出ない。issue-deckのIssue詳細に「応答を終えました」が出る
- 失敗: `session-notify: issue-deckへの様子の報告に失敗しました（実装は続行します）` が
  stderrに出る。`dispatch.env`の`APP_BASE_URL`・`DISPATCH_SECRET`が誤っているか、
  issue-deckが落ちている

`SESSION_NOTIFY_DRY_RUN=1`を付けると送信せず、宛先とpayloadだけを出力する。**これは組み立て
までしか見ておらず、宛先が正しいかは検証されない。** 届くことの確認には必ず実際に発火させる。

## フックはこのスクリプトから起動したセッションにだけ適用する

`~/.claude/settings.json`（ユーザー設定）に書くと、メインPCの対話セッションでも通知が飛んで
邪魔になる。そこで[scripts/run-issue-session.sh](../../scripts/run-issue-session.sh)が
`$ISSUE_DECK_WORKTREE_BASE/.claude-hooks/issue-<番号>.settings.json`を生成し、
`--settings`で渡す。`--settings`の内容はユーザー設定・プロジェクト設定に**加算**されるので、
既存の設定を壊さない。

JSON文字列ではなくファイルで渡すのは、`ps`の出力にフックの中身が丸ごと出るのを避けるため
（プロンプトをファイル経由で渡しているのと同じ理由。#1105）。

フック設定に書くのは「`session-notify.sh`を呼ぶ」ことだけで、どのイベントを送るかの判定は
スクリプト側に置いている。判定を2箇所に分けると、必ずどちらかが古くなる。

**Codexでは`--settings`に当たるものが無いので、`-c 'hooks.<イベント>=…'`のオーバーライドで
渡す**（#2509）。ファイル（`~/.codex/hooks.json`はホスト全体、`<worktree>/.codex/hooks.json`は
リポジトリの中）に置くとこの節の狙い——**このスクリプトから起こしたセッションにだけ効かせる**——が
崩れるため、プロセスに閉じる`-c`を選んでいる。`ps`に出るのは`session-notify.sh`のパスと
Issue番号・リポジトリ名だけ（[codex.md](codex.md)）。

## セッション側のスクリプトは`origin/develop`の同期コピーから走らせる（#1274・#1438）

**フックが呼ぶ`session-notify.sh`は、worktreeのコピーではない。** 生成されるフック設定の
`command`は絶対パスで、`run-issue-session.sh`自身の置き場所（`$SCRIPT_DIR`）を指す。
つまり「`run-issue-session.sh`をどこから呼んだか」が、そのセッションのフックの版を決める。

もともとは本体リポジトリの作業ツリー（`~/apps/issue-deck/scripts/`）から呼んでいて、そこに
**worktreeだけが新しくなる**という非対称があった。`start-issue.sh`は起動のたびに
`git fetch origin develop`してからworktreeを作るが、「本体の作業ツリーには一切触れない」ことを
約束しているのでmergeはしない。**本体の作業ツリーを新しくするのは人の`git pull`だけ。**

そのため`session-notify.sh`をdevelopへマージしても、pullするまで実際の挙動は古いままになる。
#1274はこれを踏んだもので、#1247でリンク書式を直した数時間後の通知が、依然として旧書式
（`Links`フィールドに生URL）で届いていた。#1438も同じで、承認と同時に`00.check-user`を外す
仕組み（#1357・#1417）を入れた後も、古い作業ツリーのホストでは**`PostToolUse`のフック設定
そのものが生成されず**、承認しても応答終了（`Stop`）まで外れなかった。
**スクリプト側には何の兆候も出ない**ため、直したはずの不具合を再度Issueとして起票することになる。

そこで#1438から、**セッションと一緒に動くものだけは`origin/develop`から取り出した同期コピー
（`~/.cache/issue-deck/launcher-scripts/<SHA>/scripts/`）を走らせる**
（[scripts/lib/launcher-scripts-sync.sh](../../scripts/lib/launcher-scripts-sync.sh)の
`resolve_launcher_scripts_dir`）。作業ツリーには一切触れないまま、フックの中身だけが新しくなる。

| 実行されるもの | どこから |
| --- | --- |
| `start-issue.sh`・`generic-start-issue.sh` | 本体の作業ツリー（人が叩く入口なので、ここは変えられない） |
| `run-issue-session.sh` | 同期コピー（作れなかった場合は本体の作業ツリー） |
| `session-notify.sh`・`scripts/lib/` | 同上（`run-issue-session.sh`が自分の`$SCRIPT_DIR`から読むため自動で揃う） |
| プロンプトのひな形（`scripts/prompts/`） | 同上（セッションへそのまま渡るものなので同じ扱い） |
| サブPCのpoller（`subpc-dispatch-poller.sh`） | 本体の作業ツリー（systemdが起動する常駐プロセス） |
| `PostToolUse`のフック（#1456） | **worktree**（`.claude/settings.json`。次節） |
| 実装対象のコード | worktree（`origin/develop`から作られる） |

**同期コピーを使うのは「本体の作業ツリーが単に古いだけ」と確かめられたときに限る。**
`scripts/`に未コミットの変更があるか、HEADが**どのリモート追跡ブランチにも含まれていない**
（＝手元にしか無いコミットがある）場合は、これまでどおり作業ツリーのものを走らせる。**起動
スクリプトが、人が今書いているものを黙って無かったことにしてはいけない。** gitが無い・fetchできない・
展開に失敗したといった場合もすべて作業ツリーに落ちる（起動を止める理由にはしない）。

**判定を「HEADが`origin/develop`の祖先か」にしない**（#1583）。本体チェックアウトはリリース作業
などで`main`に乗ることがあり、`main`のマージコミットは`develop`に含まれない。そのため元の条件では
**発行済みのブランチに乗っているだけで同期コピーが丸ごと無効化**され、しかも何も出ないため
気付けなかった（サブPCは`main`（v4.0.0）に乗ったまま67コミット遅れており、#1438を入れた後も
セッション側のスクリプトとプロンプトは古いままだった）。リモートへ出ているコミットなら、そこへ
戻れなくなるものは無い。

古いコピーは30日触られていないものだけを消す。**走っているセッションのフックはそのコピーを
何時間も読み続ける**ため、使用中のものを消さないことを優先する。

作業ツリーが`origin/develop`と違うこと自体は引き続き警告する（#1274・#1426。`start-issue.sh`と
`run-issue-session.sh`の両方から呼び、後者はtmuxのpaneに確実に出す）。**入口のスクリプトと
pollerは作業ツリーのままなので、警告が要らなくなったわけではない。**
`ISSUE_DECK_SKIP_SCRIPTS_SYNC_CHECK=1`を付けると、警告も同期コピーも止まる（手元のものを
そのまま走らせたいときの逃げ道）。

## `PostToolUse`だけはworktree側の`.claude/settings.json`にも置く（#1456）

前節の同期コピー（#1445）には、**それ自体が本体の作業ツリーにあるという穴が残っていた。**
同期するかどうかを決める`scripts/lib/launcher-scripts-sync.sh`は`~/apps/issue-deck/scripts/`から
読まれるので、**そこが古い間は同期の仕組みごと存在しない。** つまり「1度pullするまで効かない」
（#1446）。実際、#1445をdevelopへマージした後もサブPCでは`PostToolUse`のフック設定が生成されず、
計画を承認しても`00.check-user`が応答終了（`Stop`）まで外れないままだった（#1456）。

**`.claude/settings.json`はリポジトリに入っていて、worktreeは毎回`origin/develop`から作られる。**
ここに置いたフックだけは、本体の作業ツリーの新しさに一切依存しない。**developへマージした時点で
次のセッションから効く。**

```text
.claude/settings.json（worktree＝常に新しい）
  → PostToolUse → scripts/session-notify-hook.sh（worktreeのもの）
       → scripts/session-notify.sh（worktreeのもの）
```

- **足すのは`PostToolUse`だけ。** `Notification`・`Stop`・`PreToolUse`は古い作業ツリーでも
  生成されるので、ここに置くと**同じ入力待ちがissue-deckへ二重に飛ぶ**。`PostToolUse`は
  古いホストでは生成されない（＝二重にならない）一方、新しいホストでは二重になるが、
  `session-notify.sh`が「状態ファイルの最後のイベントが`permission_prompt`のとき」以外を即座に
  捨てるため、報告が飛ぶのは**入力待ち1回につき最大1回**。二重に走っても`/activity`が1回余計に
  飛ぶだけで、ラベルの除去は冪等（`removeIssueLabel`は404を成功として扱う）
- **プロジェクト設定はこのリポジトリの全セッションに掛かる。** 人が手元で開いた対話セッションや
  GitHub Actions上の無人実行まで報告を飛ばさないよう、`session-notify-hook.sh`は
  **tmuxのセッション名がランチャーの規約（`<リポジトリ名>-issue-<番号>`）に一致し、かつworktreeが
  `issue-<番号>`ブランチにあるとき**だけ先へ進む。tmuxの外（Actions）は最初の1行で落ちる
- 引数（Issue番号・リポジトリ名・`owner/repo`）は、生成されるフック設定と違って**書き込む側が
  いないので、そのworktreeとtmuxのセッション名から引く**
- **どのイベントを扱うかの判定は`session-notify.sh`のまま**で、`session-notify-hook.sh`が持つのは
  「誰のセッションか」だけ。判定を2箇所に分けない

`00.check-user`を付けたことの印は、古いホックが旧名（`<セッション名>.plan`）で書いていることが
あるため、読む側が新旧どちらも見る（前述）。

**他リポジトリ（`dayspan`等）にはこの`.claude/settings.json`が無い**ので、汎用ランチャーで
起こすセッションは従来どおり本体の作業ツリーの新しさに依存する。`run-issue-session.sh`が
`PostToolUse`を生成し続けるのはそのため。

## 報告の障害でセッションを止めない

報告経路の障害で実装が止まるのは本末転倒なので、`session-notify.sh`は**何が起きても
`exit 0`で返す**。宛先が未設定でも、`curl`が失敗しても、`python3`が無くても同じ。
`curl`には`--max-time`を掛けてあり、応答が返らないissue-deckでセッションを待たせない。

フックが非0で終了してもClaude Codeは`Failed with non-blocking status code`と表示して続行する
（実測）が、セッションのログに毎回エラーが出ると本来見たいものが読めなくなるため、
そもそも非0を返さない。なお**exit 2はフックの規約でブロッキング扱いになるので絶対に返さない**。

失敗をログに出すときも宛先と鍵は出さない。`DISPATCH_SECRET`はそれ自体が報告権限を持つ
シークレットで、tmuxのスクロールバックに残る。

## Remote Control

`claude --remote-control [name]`で、セッションをclaude.ai経由でスマホやブラウザから
操作できるようになる。`run-issue-session.sh`が`--name`と同じセッション名で付ける。

- 起動直後に `/remote-control is active · Continue here, on your phone, or at
  https://claude.ai/code/session_XXX` と表示される
- tmux上で問題なく動く。既存のログインを使うので追加のペアリング操作は要らない
- **`ISSUE_DECK_CLAUDE_REMOTE_CONTROL=0` で無効化できる。** 既定は有効
- `--remote-control`を解釈しない古いClaude Codeへ渡すと起動ごと失敗するため、
  `claude --help`に載っているときだけ付ける（`--name`と同じ扱い）

通知にURLを載せられるのは、`~/.claude/sessions/<pid>.json`に`sessionId`と`bridgeSessionId`
（`https://claude.ai/code/<bridgeSessionId>`のID）の対応があるため。フックには`session_id`が
渡ってくるので、そこから引ける。

**これはClaude Codeの非公開の内部ファイルなので、更新で形が変わりうる。** 読めなくても
通知自体は落とさず、URLだけが載らなくなる設計にしてある。

**フックを待たずに、pollerも同じURLを運ぶ**（#2771）。フックの報告だけだと、最初の
`Notification`か`Stop`が飛ぶまで（実装セッションでは最初のturnが終わるまで）画面に
「Claude Codeアプリで開く」が出なかった。`report_sessions`（`POST /api/dispatch/sessions`）が
`session_transcript_remote_control_url`（`scripts/lib/session-transcript.sh`。同じファイルを
`tmux`名で引く）でURLを載せ、issue-deck側は`parseRemoteControlUrl`で`https://claude.ai/`配下の
ものだけを受ける。引けなかった巡は項目を送らず、既存の値を触らない。画面のボタンの文言は
「Remote Controlで開く」から**「Claude Codeアプリで開く」**へ変えた（開く先がClaude Codeアプリ・
claude.ai/codeであることを、Remote Controlという機能名を知らなくても読めるようにするため）。

## #1179 のジョブキューとの切り分け

**この通知は`POST /api/dispatch/report`にも`POST /api/progress`にも何も足さない。**

- ディスパッチのジョブ状態（#1179）の`succeeded`は「tmuxセッションが立ち上がった」までで、
  それ以降は追わない
- 実装の進捗はProject Statusが唯一の正として持つ
  （[progress-status-architecture.md](../progress-status-architecture.md)）

## 画面にも同じ様子を渡す（#1264）

当初この節は「『入力待ち』はissue-deckのDBへ入れると、セッションが落ちたときに誰も消せない
古い状態が残る。通知として飛ばして終わらせるのが一番安い」としていた。**#1264で必要が出たので
設計し直した。**

必要になった理由は、**通知を消した時点で承認待ちであることを知る手段が無くなる**こと。
サブPCで`21.plan-required`のIssueを起こすと計画はセッション内のPlan modeで止まるが、
issue-deckの画面には何も出ず（`00.check-user`を付けるのはActions側の計画提示ステップだけ）、
唯一の合図がプッシュ通知だった。

そこで`session-notify.sh`が、状態ファイルへ記録するのと同じタイミングで
`POST /api/dispatch/sessions/activity`へも投げる（#2280でSignalyを消してからは、これが唯一の
外向きの経路）。

| 送るもの | 値 |
| --- | --- |
| `repository` / `issue` | 引数で渡っているもの |
| `activity` | `waiting_input`（`permission_prompt`）/ `working`（`PostToolUse`。#1357）/ `responded`（`Stop`） |
| `remoteControlUrl` | 取れたときだけ。受け口は**`https://claude.ai/`配下しか受け付けない** |
| `previewUrl` | セッション起動時に`run-issue-session.sh`が別途1回だけ送る（#1265）。受け口は**tailnet内（`*.ts.net`）のhttp URLしか受け付けない** |

宛先と鍵（`APP_BASE_URL`・`DISPATCH_SECRET`）はpollerと同じ`~/.config/issue-deck/dispatch.env`
から読む。**未設定でも失敗しても実装は止めない**（このスクリプトの約束）。設定していない
ホストでは通知だけが飛び、画面に出ないだけになる。

### いま何をしているかを出す（#2705）

**`activity`の4値では「実行中」までしか言えなかった。** 動いているのは分かっても、テストで
詰まっているのか、まだ調べているだけなのかは`tmux attach`しないと分からず、画面のIssue一覧に
至っては「サブPC」としか出ていなかった。そこで**フックが渡してくるツール名とコマンド**から、
13語の固定語彙（`SESSION_STEPS`）へ畳んだステップを別に持つ。

```
Pre/PostToolUse（フック）
  → scripts/lib/session-step.sh（tool_name・tool_input.command → ステップコード）
  → <セッション名>.step（scripts/lib/session-state.sh）
  → scripts/subpc-dispatch-poller.sh の session_step_json（既存の報告へ相乗り）
  → POST /api/dispatch/sessions
  → DispatchSession.step / stepAt / stepSeenAt
  → describeSessionStep（src/lib/dispatch/issue-session.ts）
  → Issue詳細のピルと、Issue一覧の行（shortIssueSessionLabel）
```

守っている決まりは5つ。

- **画面（`capture-pane`）も転記も読まない。** 判定材料はフックのJSONだけで、
  [gates.md](gates.md)「計器の担当範囲は『フックが飛ぶか』で切る」の内側に収まっている。
  `activity`と同じ経路で、新しい依存も増えない
- **コマンドの原文は運ばない。** `--token=…`のような行がDBと画面へ出るのを避けるため、分類は
  ホスト側で済ませて**コードだけ**を書く。文言はissue-deck側に1つだけ置く（`.reap`の理由コードと
  同じ分け方）。語彙は`SESSION_STEP_CODES`と`SESSION_STEPS`の2箇所にあり、
  `scripts/session-step.test.mjs`が突き合わせる
- **HTTPは1本も増えない。** フックはホスト側のファイルへ1行書くだけで、画面へ運ぶのはpollerの
  既存の報告（`reapAt`と同じ相乗り）。ツールの実行ごとに往復すると実装セッションが目に見えて遅くなる
- **`PreToolUse`に`Bash`のmatcherを足している。** `PostToolUse`だけだと`pnpm build`のような長い
  コマンドの**終わったあと**に「ビルド中」と出ることになり、一番出したい時間帯に出ない。
  `Read`・`Edit`は速いので足していない
- **時刻を2つ持つ。** `stepAt`は「そのステップに入った時刻」（画面の「実装中・2分」）、
  `stepSeenAt`は「最後にそのステップのツールが走った時刻」。後者が**`activityAt`より新しいことが
  「いま走っているか」の唯一の手掛かり**で、これが無いと次節の担保が裏目に出る——`Stop`のあと
  次のturnが始まってもフックは飛ばないため、走っている最中のセッションが「応答を終えています」と
  出続けていた（`isSessionStepFresh`がこれを直す）

**知らないコードは画面側が落とす。** サブPCのスクリプトはissue-deck本体より新しいことも古いことも
あるため、語彙が増えた側で報告ごと弾かず、その項目だけを落とす（`parseSessionStep`。`.reap`の
理由コードと同じ扱い）。ステップが出ないだけで、他の報告は通る。

**エージェント自身が書いたTODOは使えない。** 「実装中」「lintチェック」のような文章を本人に
書かせる`TodoWrite`があれば分類は要らないが、**サブPCのセッションはこれを1度も呼んでいない**
（直近の実装セッション10本の転記を`grep`して0件。ツール一覧にも無い）。使えるのは`tool_name`と
`tool_input.command`だけなので、細かさの上限は語彙の粒度になる。**語彙に無いコマンドは
「コマンド実行中」へ落ちる**のが仕様で、そこを埋めたくなったら`SESSION_STEPS`と
`SESSION_STEP_CODES`の両方へ足す。

### 古い「入力待ち」が残らない担保

当初の懸念（誰も消せない古い状態が残る）は、解ける経路を4つ持たせることで潰している。
3つ目は**#1353で足りないことが分かって足した**（次節）、4つ目は**#1357**（そのあと）。

| 経路 | 何が起きるか |
| --- | --- |
| `PostToolUse`フック（#1357） | `WORKING`へ遷移する。人が承認プロンプトに答えた直後だけ飛ぶ |
| `Stop`フック | `RESPONDED`へ遷移する。応答が終われば必ず飛ぶ |
| pollerの1巡（既定60秒） | セッションが消えれば`EXITED`/`FAILED`/`GONE`になる |
| 同じ名前で立ち上がり直したときの破棄（#1353） | `activity`・`activityAt`・`remoteControlUrl`を`null`へ戻す |

**画面側は状態（poller）を様子（フック）より優先する**（`summarizeIssueSession`）。
セッションが落ちていれば、`WAITING_INPUT`の報告が残っていても「入力待ち」とは出さない。
入力を待つ相手がもういないため。

### セッションが始まる前は、フックでは何も分からない（#1465）

**初めてクローンしたリポジトリでは、`claude`の起動直後にフォルダの信頼確認
（`Is this a project you created or one you trust?`）が出て、答えるまでセッションが始まらない。**
この間はフックが1つも飛ばない（実測: 信頼確認の表示中は`SessionStart`すら飛ばず、答えた直後に
飛ぶ）。ここまでの仕組みはすべて「フックが飛ぶこと」を前提にしているため、画面には
`subpcで実行中`とだけ出たまま何も進まず、端末を見ていない人には気付く手段が無かった。

そこで**「フックが飛ばないこと自体」を計器にする**。`gates.md`の「フックが飛ぶか」という境界の
外側なので、担当するのはpollerだが、**画面（`capture-pane`）の文字列は読まない**。

| 誰が | 何をするか |
| --- | --- |
| `run-issue-session.sh` | `claude`の起動直前に印（`<セッション名>.starting`、中身は置いた時刻）を置く。**フック設定を生成できたときだけ**（消す相手がいないと出続けるため） |
| `SessionStart`フック | 印を消す。通知もissue-deckへの報告も行わない。**`session-notify.sh`はどのイベントでも印を消す**（フックが1つでも飛べばClaude Codeは開始している。`SessionStart`だけに頼ると、それが飛ばない環境で正常なセッションのたびに誤って引き上げる） |
| poller（1巡60秒） | 印が猶予（`ISSUE_DECK_CLAUDE_START_GRACE_SECONDS`。既定180秒）を過ぎて残っていれば、セッションの報告に`claudeStarting: true`を載せる |
| issue-deck | `activity`を`NOT_STARTED`にし、Issueへ「起動確認で止まっている」と投稿して`00.check-user`を付ける（`escalateNotStartedSession`） |
| issue-deck | 人が答えて印が消えれば（`claudeStarting: false`）`activity`を戻し、付けた`00.check-user`を外す（`resolveNotStartedSession`） |

- **猶予を短くしない。** 起動には数秒〜（自動更新やプラグインの同期を挟むと）もう少しかかる。
  短くすると正常な起動をIssueコメント＋`00.check-user`で騒ぐことになる。長い側の代償は
  気付くのが遅れることだけ。
- **`claudeStarting`は項目が無いことと`false`が別物。** 印を置かない古いランチャー・送らない
  古いpollerでは項目ごと来ないので、受け口はその報告で`NOT_STARTED`を解かない
  （`resolveStartingActivityTransition`）。
- **入り直しはしない。** pollerは60秒ごとに同じ報告を送るため、`NOT_STARTED`ではない行へ
  遷移するときにだけ投稿する（`shouldEscalateSession`と同じ形）。
- **引き上げの失敗は、次のセッション報告でやり直す**（#6836）。投稿かラベル付与に失敗したら
  `DispatchSession.notStartedEscalationPending`を立て、`activity`（画面の`NOT_STARTED`）は残したまま
  通るまで繰り返す。中断の引き上げ（`/sessions/interrupted`。pollerは一度しか送らない）も
  `interruptedEscalationPending`で同じようにやり直し、その間にセッションが動き出せば取りやめる。
  やり直しでは原因のマーカーを持つコメントがあれば重ねず、コメントを読めない回は投稿しない。
- **画面ではRemote Controlのリンクを出さない。** セッションが始まっていない＝Remote Controlも
  繋がっていないので、案内するのは`tmux attach -t <セッション名>`だけにする。
- 信頼確認そのものは自動化しない（それを自動で承認する仕組みは、このリポジトリの外の
  ディレクトリにも同じ判断を効かせることになる）。**答えるのは人**という前提は変えず、
  気付けるようにするだけに留める。
- **起こす前に分かるなら、止まったセッションを立てない**（#1838）。ここまでは「立ってから
  気付く」仕組みで、気付くのは3分後、答えられるのは端末だけという状態が残っていた。
  `start-local-session.sh`・`generic-start-issue.sh`は起動前に`~/.claude.json`を**読んで**
  未信頼のリポジトリを見分け、worktreeを作る前に「本体チェックアウトで1回だけ答えてください」
  と出して止まる（[scripts/lib/claude-trust.sh](../../scripts/lib/claude-trust.sh)）。
  **読むだけで書き換えないので、上の取り決めはそのまま。** 判定できないとき（設定が無い・
  書式が変わった・`python3`が無い）は通す側へ倒す——誤って止めると起動できるリポジトリまで
  起こせなくなり、元の症状より重い。
- **聞かれる回数はcwdを固定して減らす**（#1529）。実装セッションのworktreeは信頼済みリポジトリの
  一部として扱われるため聞かれないが、横断質問セッションのcwdは質問Issueごとの新しい
  ディレクトリだったため毎回聞かれていた。cwdをリポジトリごとの固定名
  （`.questions/_session-<repo>`）にして、人が答えるのは初回の1回だけにしている
  （[subpc-dispatch.md](./subpc-dispatch.md)）。`~/.claude.json`は機械が書き換えない。
- **Codexでも同じ仕組みが効く**（#2509）。あちらの確認は
  `Do you trust the contents of this directory?`で、答えるまで`SessionStart`が飛ばないのも同じ。
  ただし**信頼はworktreeのパスごとに記録される**（`~/.codex/config.toml`の
  `[projects."<絶対パス>"]`）ため、Claude Codeのように「リポジトリにつき1回」では済まず、
  **Issueごとに1回聞かれる**。事前に読んで止める判定（`claude-trust.sh`）は、まだ存在しない
  worktreeのパスを見に行くことになるので置いていない——立ってから画面で気付く形になる。
  `~/.codex/config.toml`も機械が書き換えない。
- **Geminiもworktreeのパスごとに聞かれるが、人が本体チェックアウトを信頼した記録があれば
  そのセッションにだけ引き継ぐ**（#6876。[antigravity.md](./antigravity.md)「フォルダの信頼確認」）。
  「答えるのは人」は変えず、同じリポジトリについて聞き直さないだけにしている。

### 止まっていないのに「入力を待っています」と出ていた理由（#1353）

**セッションが消えても列の値は消えていなかった。** 上の表の2つ目は「画面が状態を優先する」
だけで、`activity`の値そのものは`WAITING_INPUT`のまま行に残る。ところが`DispatchSession`の行は
`(host, tmuxSessionName)`で引き、名前は`<リポジトリ名>-issue-<番号>`とIssueごとに固定で、
消えた行も24時間残す（`GONE_SESSION_RETENTION_MS`。「さっきまで動いていた」を画面に出すため）。
つまり**同じIssueで起動し直すと前のセッションの行がそのまま再利用される**。

そのため次の順で、止まっていないセッションにオレンジのバッジが出る。

1. 入力待ちで止まっているセッションを畳む（`WAITING_INPUT`のまま`GONE`になる。**入力待ちは
   まさに畳みたくなる場面**なので、この組み合わせは珍しくない）
2. 同じIssueでセッションを起こし直す
3. pollerの次の1巡が同じ行を`ALIVE`へ戻す。`activity`は触られないので`WAITING_INPUT`が復活する
4. 新しいセッションの最初の`Stop`が飛ぶまで（＝数十分あることもある）オレンジのまま

これは`run-issue-session.sh`の`cleanup`がホスト側の状態ファイルを消しているのと同じ問題で、
理由もそのとき書いたもの（#1256「残すと、次に同じ名前で立ったセッションが前回の`Stop`を
引き継いだように見える」）と同じ。**同じ理由がDBの行にも当てはまることを見落としていた。**

対処は`reportDispatchSessions`（`isRevivedSession`）で、`ALIVE`でなくなった行が`ALIVE`へ戻る
瞬間だけ`activity`・`activityAt`・`remoteControlUrl`を捨て、`firstSeenAt`を打ち直す。
`remoteControlUrl`を一緒に捨てるのは、あれが**セッションごとに変わる**（`bridgeSessionId`）ため。
残すと「Claude Codeアプリで開く」が死んだセッションを開く。

**`previewUrl`だけは残す。** あれはworktreeに固定のポートを指すので次のセッションでも繋がる
一方、報告は起動時の1回だけで（`run-issue-session.sh`）、その時点の行がまだ`GONE`だと
`/activity`が`ALIVE`の行しか更新しないため捨てられて二度と載らない。

**添える時刻も`activityAt`に直した。** バッジは`lastReportedAt`を出していたが、これはpollerが
1巡ごとに更新するので、**何時間前の入力待ちでも「たった今」と表示される**。復活した古い値が
古いと気づけなかったのはこれも一因。

残っている取りこぼしは1つ。「オレンジが出っぱなしになる」側に倒れる。

- **`SIGKILL`で畳んで60秒以内に起こし直した場合。** `cleanup`のtrapを通らないので
  `/sessions/ended`（#1321）が飛ばず、pollerも`ALIVE`のままを2回見るだけで、行が
  立ち上がり直したことを誰も観測できない

もう1つあった「承認プロンプトに人が答えてから、そのturnが終わる（`Stop`）まで」は、次節で
解消した。

### 答えた瞬間に入力待ちを解く（#1357）

**人が答えたことを直接知らせるフックは無い。** 飛ぶのは`Notification`（止まった時）と`Stop`
（turnが終わった時）だけなので、答えた直後に長い作業へ入ると、その間ずっと（数十分になることも
ある）オレンジの「入力を待っています」が出たままになっていた。

そこで**承認したツールが必ず走ることを手掛かりにする**。`PostToolUse`は「そのツールが動いた」
証拠で、直前が入力待ちだったなら**人がそれに答えた**ということ以外にありえない。

```text
Notification(permission_prompt) → .event = permission_prompt / 画面はオレンジ
  ↓ 人がRemote Controlかターミナルで答える（フックは飛ばない）
承認されたツールが走る → PostToolUse → .event = working / 画面は「作業中です」
  ↓ 作業
Stop → .event = Stop / 画面は「応答を終えています」
```

- **`RESPONDED`は使えない。** あれは「応答を終えています／次の指示を待っている場合があります」と
  出るので、走っている最中に送ると終わったように見える。`DispatchSessionActivity`へ`WORKING`を
  足した（＝マイグレーションを伴う。`CLAUDE.md`の自動マージ不可カテゴリ）
- **`PostToolUse`にmatcherは付けない。** 承認が要るツールは`Bash`・`Write`・`WebFetch`・
  `AskUserQuestion`・MCPのツールと広く、絞ると「答えたのに入力待ちのまま」の組み合わせが残る。
  代わりに`session-notify.sh`が**状態ファイルの最後のイベントが`permission_prompt`のとき以外を
  即座に捨てる**（python3も起こさず、HTTPも投げない）。1回報告すれば`.event`は`working`になるので、
  続くツールの実行では自然に止まる＝**入力待ち1回につき、報告は最大1回**
- **Push通知は鳴らない。** ここでやるのは`00.check-user`を外すことなので、通知が飛ぶ側には
  回らない（答えたのは人自身で、同じことを通知し返す意味も無い）
- **承認を拒否した場合は解けない。** 拒否ではツールが走らず`PostToolUse`も飛ばないため、
  従来どおり`Stop`まで待つ。拒否の直後は次の指示を待つ形で止まることが多く、実害は小さい

### 受け口はpollerの一括報告と分ける

pollerが叩く`POST /api/dispatch/sessions`は「そのホストで今見えているセッションの全て」を
前提に、含まれない行を`GONE`へ倒す。**フックの1件を同じ経路へ流すと、他のセッションが全部
消えたことになる**ため、`/activity`を別に置いている。

`/activity`は**行が無ければ何もしない**（`updated: 0`を返して200）。フックはpollerより先に
飛びうるが、行を作るとフック側が知らない`host`・`tmuxSessionName`に嘘の値が入る。1巡待てば
pollerが作るので、取りこぼしても次のフックで載る。

### 「ここへ書いても届かない」を、承認欄だけでなくコメント欄にも出す（#1287）

`11.local`が付いている間、Issueへ何を書いても無人実行は反応せず、走っているClaude Code自身にも
コメントを取りに行く仕組みは無い。#1264はこれを**承認欄**（`LocalSessionApprovalNotice`）に
出したが、**承認欄は承認待ちのときしか描かれない**。実装中に追加の指示や訂正を書く方がむしろ
多く、そちらは何の合図も無いまま埋もれる。そこでコメント入力欄にも同じ案内を置く
（`LocalSessionCommentNotice`）。

- 枠と「Claude Codeアプリで開く」の導線は`local-session-notice.tsx`の内部コンポーネントで共有し、
  **文面だけを分ける**。片方だけ直して食い違うのを防ぐ
- 出す条件は承認欄と同じ`executionTarget.expectsActionsRun === false`。Actionsで走っている
  Issueではコメントが実際に効くので出さない
- **セッションが見つからなくても案内自体は出す。** 届かないことは`11.local`が決めており、
  セッションの記録が取れているかとは独立している。取れていないときはリンクだけが消える

### 一覧のバッジを動かす条件（#1439）

一覧の各行にある進捗バッジ（`WorkflowStepBadge`）は、計画・実装・マージの3枠の横棒（#3941・#2927）で進捗（Project Status）を、
**バーの左隣の回転アイコン**で「今動いている」ことを表す（#2516。円グラフだった頃は外周の
リングの回転だった）。**動きはGitHub Actionsの実行中にしか出ておらず、サブPCで走っている
Issueは止まって見えていた**（条件が`isRunning`＝Actionsの実行状況ポーリングだけを見ていた
ため。#1262で「サブPCのIssueはActionsのポーリングから外す」と決めた際、外した側の代わりを
用意していなかった）。

**動きの意味を「今この瞬間、エージェント側が動いている」の一点に決め、判定を
`src/lib/workflow-badge-activity.ts`の`isWorkflowBadgeSpinning`へ集約した。**

| 実行先 | 状態 | 動かす | なぜ |
| --- | --- | --- | --- |
| Actions | 実行が進行中 | ○ | 従来どおり |
| Actions | ポーリング結果が未取得・実行が無い | × | 分からないうちは動かさない |
| Actions | 起動待ち（Statusは進んでいるのに実行が無い） | × | 起動していない。文言側が「起動待ち」を出す |
| サブPC | セッションが`ALIVE`で`activity`が`WAITING_INPUT`以外 | ○ | `null`・`WORKING`・`RESPONDED`はエージェントが動いている |
| サブPC | セッションが`ALIVE`で`activity`が`WAITING_INPUT` | × | 人待ちで止まっている。文言側が「入力待ち」を出す |
| サブPC | `EXITED`/`FAILED`/`GONE` | × | 終わっている |
| サブPC | `ALIVE`だが`lastReportedAt`が5分より古い | × | pollerは60秒ごとに報告する。5分の無音はサブPC側が落ちている |
| 共通 | 承認待ち（`00.check-user`）だが、まだエージェントが動いている（#2358） | ○ | 押せる操作がまだ無い＝待っているのは処理 |
| 共通 | 承認待ち（`00.check-user`） | × | バーの左隣のアラートアイコン（人が対応する番）と矛盾する |

- **人待ちで動かさない**のがこの整理の芯。動きは一覧を流し見したとき最初に目に入るので、
  「動いていないのに動いている」を許すと合図として使えなくなる
- **`RESPONDED`（応答を終えた）も動かす側に置く。** `summarizeIssueSession`が同じものをtone
  `running`として扱っているためで、判定を割ると同じ画面の別の場所で「実行中」と「実行中でない」が
  同時に出る
- **報告の古さで止める歯止めが要る。** `GONE`へ倒すのもpollerの報告なので、サブPCごと落ちると
  行は`ALIVE`のまま残り、誰も動きを止められない
- **見た目は「バーの左隣の回転アイコン」**（#6483）。バーは塗り分けだけを担い、動かさない
  （以前は現在区間の明滅・流れる光〈#4056・#4122〉だった）。動きを減らす設定ではアイコンも回さない。
  順番待ち・起動中（`QueueStepBadge`）には出さない
- **確認待ちでも、エージェントが動いている間は動かす**（#2358）。`00.check-user`は「人の対応が
  要る」ことしか表さず、付けた側はエージェントが止まるのを待たない。developへPRを作った直後
  （`01.check-merge`＋CI実行中）や、確認待ちのままサブPCのセッションが作業を続けている間が
  これにあたる。**判定は#2174の`selectCheckUserRunningIssueIds`をそのまま受け取る**——
  左メニュー・一覧のヘッダーが「実行中」として数えているIssueのバッジだけが止まっていると、
  同じ画面の2か所が同じIssueについて逆のことを言うことになる。計画の承認待ち・質問の回答待ちは
  あちらが先に「実行中ではない」と決める（#2238）ので、この経路でも回らない。色と中央の
  アラートアイコンは承認待ちのまま（amber）変えない
- サブPC側の材料は`GET /api/dispatch`（`useDispatchState`）から来る。**取得間隔をActionsの実行状況
  ポーリングと同じ20秒に揃えた**（従来は無風時60秒）。間隔が違うと、同じ「実行中」でも実行先に
  よって画面へ出るまでの速さが変わる。叩き先は自前のDBのみでGitHub APIは消費しない

### 計画・質問の待ちは`activity`に現れない（#2238）

**画面から答えられる待ちを作っている間、セッションは`activity`を1度も報告しない。**
`ExitPlanMode`・`AskUserQuestion`の`PreToolUse`分岐（`scripts/session-notify.sh`）は、
issue-deckへ待ちを作り、そのまま画面の返事をポーリングして止まる。この経路には
`POST /api/dispatch/sessions/activity`への報告が無い。**pollerは1巡ごとに`lastReportedAt`だけを
更新する**ので報告の古さでも落ちず、直前の`WORKING`／`RESPONDED`が残ったまま
`isSessionActivelyWorking`（上の表と同じ判定）が真になる。

このため#2174の「エージェントが動いている確認待ちは数えない」がそのまま当たり、
**行に「計画を承認」「質問に答える」が並んでいるのに左メニューの件数は`0`**（一覧のヘッダーは
`0件・実行中2件`）になっていた。画面内のトーストも同じ集合を読むので一緒に伏せられる。

- **判定材料に待ちそのものを足す。** `src/lib/check-user-attention.ts`が
  `planRequests`／`questionRequests`を受け取り、`WAITING`が1件でもあれば他の材料より先に
  「実行中ではない」と決める。引き当ては一覧の行がボタンを出すのと同じ
  `findPlanRequestForIssue`／`findQuestionRequestForIssue`を通す——別々に書くと、
  ボタンは出ているのに数から外れる食い違いが戻る
- **`activity`の報告をこの経路へ足す形は採らなかった。** 待ちは`GET /api/dispatch`が既に
  横断で返しており、こちらの方が「人が押せるものがある」ことの直接の根拠になる。
  フックからの追加の報告を増やすと、答えた後に元へ戻す責任も増える
- **Push通知も同じ待ちを見て、3分の待ち時間を飛ばす**（`notifications/check-user-push.ts`の
  `decideCheckUserPush`）。待ち時間の意味は「理由ラベルが揃うのを待つ」「早すぎる
  `00.check-user`が自動で消えるのを待つ」の2つで、待ちがあるならどちらも当てはまらない。
  **質問の待ち時間は既定12時間**（#2850・#3823で計画と統一）なので、3分待っても届くのに十分な
  余裕が残る
- **#2280より前はSignalyへの通知（#2061・#2189）と両方鳴っていた。** Signalyを消したので、
  今はこのPush通知だけが「画面から答えられる待ちができた」ことを外へ出す

## 既知の制約

- **人が承認プロンプトに答えたこと自体は、どのフックにも現れない。** #1357で`PostToolUse`
  （承認したツールが走ったこと）を代わりの手掛かりにしたが、**ツールを走らせない答え方は
  拾えない**。承認を拒否した場合と、`AskUserQuestion`以外の質問にテキストで答えただけで
  ツールが動かない場合は、従来どおり`Stop`まで入力待ちのままになる
- **選択肢を本文の文章で並べて応答を終えると、`Stop`しか届かず`00.check-user`は付かない**（#3444。
  guchi-apps/dayspan#737がこの形で通知なしに止まった）。当面の対策は実装エージェントのプロンプト
  （`scripts/prompts/implementation-agent.md`・`generic-implementation-agent.md`）に「人の判断を待つときは
  `AskUserQuestion`を使う。それで済まない相談はIssueコメント＋`00.check-user`＋`01.check-blocked`」と
  明記することで、従うかどうかはエージェント次第。仕組み側でも、`Stop`の`last_assistant_message`の
  最終段落が「選択・承認を求める語＋`？`」で終わっていて、PRのURLなど完了報告の印が無いときは、
  `reason: question_asked`として#2844と同じ形（Issueコメント＋`00.check-user`＋`01.check-blocked`、
  画面の様子は入力待ち）で引き上げる（#3447。印は`<セッション名>.question-asked`）。末尾の補足の括弧書き（最大2段落）は読み飛ばし、番号リストの項目も1行ずつ見る（#3703。status-hub #479で、質問のあとに注記が付いて取りこぼした）。日本語の
  ヒューリスティクスなので取りこぼしは残り、「PRが無いまま応答が終わった」は誤検知が多いため見ていない
- **`Stop`は応答の終了ごとに発火する。** 無人で回す実装セッションは
  「起動 → 数十分作業 → Stop」でほぼ1回だが、`21.plan-required`のように人が途中で答える
  Issueではturnごとに飛ぶ。多すぎたときの間引きは実運用の数字を見てから入れる
- 他リポジトリ（`dayspan`等）の`run-issue-session.sh`は別のコピーなので、この仕組みは
  issue-deckのセッションにしか掛かっていない。横展開は
  [local-quick-start.md](local-quick-start.md)のローカル起動プロトコルの版数と一緒に扱う
- **「応答終了」を知らせる手段は無くなった**（#2280）。issue-deckのPush通知は`00.check-user`が
  付いたIssueだけを鳴らすので、作業が終わったことは画面（一覧のバッジ・Issue詳細）を見に行くまで
  分からない。**Signalyを消すときに承知のうえで捨てた**もので、必要になったら`Stop`の報告
  （`activity: responded`）を材料に通知を足せる

## 通知先を消すときは、そこだけが宛先の引き上げを探す（#2280）

Signalyへのwebhook通知を消すにあたって、**送信をやめるだけでは黙って死ぬ経路が1つあった**。
APIエラーで中断したセッションの引き上げ（#1971）は、状態の記録もissue-deckへの報告も持たず
**Signalyへ通知するだけ**の設計で、通知先を消した時点で「止まったまま」を誰にも伝えられなくなる。

- **grepで探すのは送信の呼び出しではなく、送信「しか」しない分岐。** `session-notify.sh`では
  `decision`が`notify`のときだけ状態記録と報告の両方を飛ばしていた（＝webhookが唯一の出口）
- **置き換え先は「同じ性質の引き上げ」に合わせる。** 最初は既存の`checkUserRequested`
  （`/activity`）へ相乗りさせようとしたが、それだと`interrupt_detail`の行き先が無くなり、
  理由ラベルも`01.check-input`（＝回答待ち）になってしまう。実際にやることは
  **続け方の指示**なので、異常終了（`escalateFailedSession`）と同じ`01.check-blocked`に揃えた
- **消す側の`activity`にも注意。** 引き上げは「今どうしているか」を言えないので`activity`を
  持たない。様子の報告と同じ条件（`[[ -n "$ACTIVITY" ]]`）で括ると、そもそも通らない
