# 自動マージの保留理由の表示と要修正PRのマージ確認（#4377）

**いつ読むか**: PR一覧・詳細・ブランチ画面の「自動マージ保留」表示や、要修正PRの「マージする」の確認画面・サーバー側ガードを触るとき。

## 保留理由の表示

- 導出は純関数`deriveMergeHold`（`src/lib/pull-request-merge-hold.ts`）。材料はPRが既に持つ状態（`linkedIssueNumber`・`linkedIssueCheckUser/Reason`・`reviewVerdict`・`mergeJudgement`）だけで、**ワークフローが実際にスキップした記録は持たない**。表示は「いまの状態から判定すると保留になる」根拠。
- 状態は4つ。`held`（理由が確定）・`pending`（判定ジョブ実行中）・`unknown`（判定を読めない）・`none`。**`unknown`を保留理由の確定や成功に置き換えない。**
- DBスキーマ変更などの具体的理由は、読める根拠（Issueの`01.check-*`理由ラベル等）が無い限り出さない。PR本文の「確認不要」は読まない。
- 表示部品は`MergeHoldNotice`（`pull-request-merge-hold.tsx`）。一覧・詳細・ブランチ画面・確認ダイアログで共通。

## 要修正PRのマージ確認

- 全入口が共通の`PullRequestMergeButton`。判定が要修正・要確認（現在のHEAD、または判定時点が不明）のPRでは確認画面（`PullRequestMergeReviewGate`）を必ず通す。主操作は「PRを自動修正」（#3970の`/api/pull-requests/repair`）、「修正せずマージする」は確認チェック後のみ。閉じる・戻るでは実行しない。
- 確認は画面を開いたときに取り直したHEADのSHA（`/api/pull-requests/review`が返す`headSha`）に紐付けて`acknowledgeReviewSha`で送る。
- サーバー（`POST /api/issues/pull-request-merge`）は`evaluateReviewMergeGuard`で、要修正・要確認（判定が`current`または`unknown`）かつ確認が無い／HEAD不一致なら409`review_confirmation_required`。`stale`（判定後にコミットが積まれた）と判定が読めない場合は塞がない。リリース検証ゲートを先に評価し、`acknowledgeVerification`とは独立。確認時は`sha`付きでGitHubのマージAPIを呼び、追いコミットを巻き込まない。

## レビュー要確認・要修正PRの主操作（#4482）

要確認（needs-check）は`repairKindsFor`の`review`に入らない（`claude-review-fix.yml`は手動実行でも要修正のコメントしか拾わず、要確認では何もせずに終わる）。そのためCI成功・競合なしの要確認PRでは修正ボタンが消え、「マージする」だけが強調されていた。

- 判定は純関数`deriveReviewAction`（`src/lib/pull-request-review-action.ts`）が1か所で持ち、PR詳細の上部と指摘タブの対応パネル（`PullRequestReviewResponse`）はこの結果だけから作る。状態は`respond`（対応を選ぶ）・`repairing`（自動修正中）・`requested`（現在のHEADへ依頼済み）・`stale`（判定が前のHEAD＝再レビュー待ち）・`none`。
- 上部は代表状態の下に指摘の要点（最大3件）と「指摘に対応する」を出す。要修正で自動修正が使えれば従来どおり「PRを自動修正」が先。要修正が未解決の間は「マージする」を枠線（副操作）にする。「要確認」も「マージする」を主操作にしない。指摘は文章で書かれることもあり、要点（箇条書き）を拾えないことは指摘が無い根拠にならないため、直すものが無いとは断定せず、内容の確認と対応を案内する（依頼に「変更不要」と回答された場合を除く）。代表状態の下に「おすすめ:」の1行を出し、保留理由と「ユーザーのマージが必要です」は畳まない（#6856）。
- 対応パネルの「Issue #<番号> のセッションで直す」（#5493）は`POST /api/pull-requests/review-fix-session`を呼ぶ。指摘の要点・PR番号・HEAD・任意の方針メモを紐づくIssueへコメントし、動いているセッションへは固定の1行を送る。終了していれば同じホスト・エージェントで再開し、記録が無ければ実行できるオンラインのホストが1台のときに起動する。新しいIssue・PRは作らない。以前の「AIに修正を依頼」（#4482。`@claude`コメントでActionsに直させる）は#4680で廃止し、`POST /api/pull-requests/fix-request`と`requestPullRequestFix`は常に`local_session`の失敗を返して案内するだけ。
- 依頼済みは、依頼コメントの印`<!-- issue-deck-chat-fix-request:<key> sha=<HEAD> -->`を`GET /api/pull-requests/detail`が`reviewResponse.currentFixRequest`として返して判定する（要修正・要確認のレビュー判定が付いたopenなPRでだけIssueコメントを1回読む）。依頼を渡すジョブが届かずに終わったときは「依頼済み」にせず、再送できる形で出す。HEADが進めば前の依頼は「現在の依頼」ではなくなり、新しいHEADのCI・再レビューの結果で判断する。
- **pushせず「変更不要」と回答された依頼は「依頼済み」を外す**（#6113）。回答コメントの印`<!-- issue-deck-dispatch-result:no-change sha=<HEAD> -->`を行全体で持つコメントが、そのHEADへの最新の依頼より後にあれば成立する（依頼コメントのidではなく順序で結び付けるので、回答する側はidを知らなくてよい）。印の付け方は依頼文（`buildReviewFixRequestText`）と実装エージェントの指示文に書いてある。画面は`respond`の`noChange`として「変更不要と回答されました」・回答へのリンク・「マージ確認へ進む」を出し、指摘は解消済みにしない。印を付け忘れた回答は検知できない。依頼・中止/失敗・回答の印は、信頼できる投稿者（`isTrustedGithubAuthor`＝OWNER/MEMBER/COLLABORATORか`[bot]`）のコメントからしか読まない（#6117。PUBLICリポジトリでは誰でも印を書けるため）。`author_association`は`fetchCommentsForIssue`が書き込み権限で見直した値を使う（#6608）。「変更不要」では上部の指摘の自動修正を下げて「マージする」を主操作にする（CI失敗・コンフリクトの修復は残る）。
- **依頼できないときは理由と代わりの操作を出す**（`deriveReviewAction`）。`issue-<番号>`以外のブランチと、クローズ済みのIssueは「修正Issueを起案」、セッションの状態を読めないときは「Issueを開く」。サーバーはさらに、PRがopenでない・ドラフト、現在のHEADへの要修正・要確認が無い、依頼済み、起動先を1台に決められない場合に拒否する。`11.local`が付いていても依頼できる。
- 「修正せずにマージへ進む」は上の確認画面（`PullRequestMergeReviewGate`）を必ず通る。マージ確認・必須チェック・本人の判断は省略しない。

## 自動マージが止まった直接原因（#5080）

帯（`AutoMergeOutlookNotice`）は理由ラベルの固定文言しか出せず、`01.check-blocked`は「作業が止まっています」にしかならない。なぜ止まったかはIssueコメント（セッションの引き上げなど）にだけ残っていたため、PR詳細の帯の直下に「止まった原因」カード（`PullRequestStopCauseNotice`）を出す。

- 対象は、帯が対応Issueの`00.check-user`を理由に挙げているPR（`shouldResolveStopCause`）。理由が`01.check-merge`のときは既存の「自動マージされなかった理由」（#4088）が理由コメントを出すので除く。`GET /api/pull-requests/detail`が対象PRでだけ対応Issueのtimelineを1回読み、`stopCause`として返す。
- 原因の判定は純関数`resolveStopCause`（`src/lib/pull-request-stop-cause.ts`）。**最後の`00.check-user`付与の10分前から（前回の解除より後）にある、issue-deckが固定の形で書く記録だけ**を採る。対象は`supervisor:session-interrupted`（種別は`<!-- issue-deck:stall-reason:<reason> -->`、無い旧コメントは1行目の固定文言）・`session-failed`・`session-not-started`と、理由ラベルそのものが原因を表す`01.check-plan`／`input`／`answered`。見出しは停滞パネルと同じ`sessionStallTitle`から引く。
- 自由文のエージェントコメントは読まない。記録が無い・違う原因が複数ある・取得できないときは「直接原因を確認できません」として、付与直前のコメント・Issue・判定ログへのリンクだけを出す。
- timelineの最後の`00.check-user`操作が解除なら、DBのラベルキャッシュより新しい情報としてカードを出さない。画面側も、いまのsummaryで`shouldResolveStopCause`を満たさなくなった（ラベル解除・マージ）時点で出さない。
- 直近の判定は、`MergeJudgement.autoMergeRun`（最後に完了した`auto-merge`ジョブのURL・完了時刻。同じGraphQLから読む）。ジョブログの本文は読まない。判定・マージの条件は変えない。
