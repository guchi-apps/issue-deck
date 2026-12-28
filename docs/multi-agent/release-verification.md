# リリース前の統合検証と全体AIレビュー（#4212）

**いつ読むか**: 公開フローの点検（[release.md](release.md)「公開フロー」）が使う、統合検証・全体AIレビューの
実行器・記録・判定を触るとき。

個別PRのレビュー（develop向けPRの自動レビュー）に加えて、**固定した公開内容そのもの**を検証する。

> リリース候補・公開準備・修正系列・候補の作り直しは#6536で廃止し、画面と処理は#6550で削除した。
> 本文に残る「候補」は、検証の対象（base/headの組）を指す。経緯はGit履歴にある。

## 3つの区分と責務

| 区分 | 何を見るか | 担当 | 状態 |
| --- | --- | --- | --- |
| 個別PRレビュー | develop向けPR単位の差分 | 既存の自動レビュー（#4092の「記録なし」判定を含む）。**置き換えない** | 既存 |
| 統合検証 | mainへ統合した状態のビルド・自動テスト | `kind=integration`（PR2） | 実行経路あり |
| リリース全体レビュー | 差分全体の矛盾・退行・設定不足 | `kind=ai_review`（PR3） | 実行経路あり |

AIレビューはテスト実行の代わりにしない。個別レビューの判定を転記して「全体レビュー済み」にもしない。

## 記録（`ReleaseVerification`）

対象キーは**リポジトリ・PR番号・baseSha・headSha・種別**。main更新・head更新・作り直しでSHAが変われば別の行になり、
古い行は現在の対象に流用されない（判定側が「対象変更による無効」にする）。同じ対象への依頼は一意制約で重複しない。

状態は`not_run / waiting / running / passed / failed / needs_check / not_applicable`。
`passed`でも`unverifiedScope`（確認できなかった範囲）が空でなければ`needs_check`として扱い、通常の準備完了にしない。

## マージ判定（`src/lib/release-merge-gate.ts`）

画面とマージAPIが同じ純関数を使う。結果は`ready`／`needs_confirmation`／`blocked`／`not_enforced`。

- **`POST /api/issues/pull-request-merge`のゲートは、base=main・head=`release-main/v*`のPRにだけ掛ける。** develop向けPR・知見昇格PR等は従来どおり。
  マージ直前にGitHubからbase/headを取り直して記録のSHAと突き合わせ、`mergePullRequest`へexpectedHeadShaを渡す
- `blocked`（失敗・未実施・実行中・古い結果）は確認済みにできない。`needs_confirmation`だけが`acknowledgeVerification: true`で通れる（サーバーログに残す）
- **判定の完了待ち（#4354）。** 統合検証・全体レビューが`waiting`／`running`のあいだは、**`enforced`に関わらず**マージAPIが409（`release_verification_pending`）で止める。
  結果（失敗・要確認・古い結果）では止めず、記録が無い（依頼されていない）ものも待たない。報告が来ず待ちのまま止まった場合は`acknowledgeVerification: true`で上書きできる（サーバーログに残す）。判断は`evaluateReleaseVerificationWait`
- **AIのLGTMだけで自動マージはしない。** 最終承認は従来どおり人
- 結果による強制は`src/lib/release-verification-config.ts`のリポジトリ別`enforced`で切り替える（上の完了待ちは対象外）。**検証の実行経路が配布されるまで`false`**（未配布を導入済みと扱わない）

### ゲートが及ばない経路

- GitHub画面での直接マージ: このAPIを通らないので止められない。**必須チェックの設定で補う**（配布の手作業Issueで追跡し、未設定のリポジトリは「未導入」と明示する）

## API（`POST /api/dispatch/release-verify`）

認証は`POST /api/progress`と同じ共有シークレット。**結果の書き込み口は無い**（#6017。全リポジトリが読めるシークレットで合格を書けてしまうため、`report`は404。結果は`/api/dispatch/report`だけが、ジョブIDと担当ホストの照合つきで記録する）。`action`は`request`（行を作り、統合検証のジョブも積む。#4237。全体レビューは統合検証の完了後に開始し、検証中は応答の`aiReview`が`deferred`になる。#4763）・`status`（現在のSHAでのゲート判定）。

## 統合検証の実行（#4237・PR2）

- `request`を受けると`requestReleaseVerifyJob`（`src/lib/dispatch/release-verify-jobs.ts`）が`DispatchJob`（`RELEASE_VERIFY`）を積む。
  `activeKey`は`release_verify:owner/repo#PR@base:head:integration`。PR番号・base/head SHAは`PR_REVIEW`と同じ専用列で、`issueNumber`はPR番号の埋め草。
  対象が変わると古い待機中ジョブは取り消し、旧SHAの結果は`viewReleaseVerifications`が「対象変更による無効」にする
- **実行内容はサーバー設定が正。** `release-verification-config.ts`の`integrationCommands`（と`macBuildCheck`）をジョブ表示の`releaseVerify`としてpollerへ渡す。
  **コマンドの無い・対象外理由のあるリポジトリはジョブを積まず`not_applicable`（理由付き）で記録**する（他リポジトリへ`pnpm`前提を流用して誤った成功を出さない）
- サブPCのpoller（`DISPATCH_POLLER_VERSION=35`以降・`releaseVerify`を申告）が`scripts/run-release-verify.sh`をtmuxで起動する。
  mainの先端へリリースheadをマージした一時worktreeで、コマンドを順に実行する。競合・失敗は`failed`、完走は`passed`
- 既存CI（`ci.yml`のhead SHA成功）は証跡URLとして再利用するが、統合状態のビルド・テストの代わりにはしない。サマリは実施／未実施／対象外を行ごとに残す
- Mac検証: `ios/`に差分があるときだけ`ios/scripts/remote-build-check.sh`を実行する。差分なしは対象外、スクリプト無し・Mac未接続は**成功にせず`unverifiedScope`付きの`passed`（＝要確認）**
- 結果は`/api/dispatch/report`の`releaseVerification`として届き、記録先はジョブの対象で決まる（ランナーは別の対象へ書けない）。完走しても結果が無ければ`failed`
- **最終結果は失わない（#5778）**: ランナーは通信エラー・2xx以外なら5・10・20・40・60秒の間隔で再送する（計6回。実行中の報告は1回だけ）。サーバーはジョブを終了扱いにする前に結果を保存し、保存できなければ500を返して再送させる。
  失敗した送信・最後まで届かなかった結果・`applied:false`で捨てられた結果は、実行ホストの`~/.local/state/issue-deck/release-verify-report.log`へジョブIDとHTTPステータスを記録し、本文を`release-verify-report/<ジョブID>.json`へ残す（後日の自動再送はしない。時間切れになったジョブへの報告は反映されないため。画面から統合検証を再実行する）
- リリースワークフロー（`reusable-release-develop-to-main.yml`）がPR作成直後に`request`を送る。ベストエフォートで、依頼できなくてもPR作成は止めない。**配布先へはタグを配るまで届かない**

## 全体AIレビューの実行（#4238・PR3）

- `request`は統合検証の後に`requestReleaseReviewAfterIntegration`（`src/lib/dispatch/release-review-start.ts`）を呼び、統合検証が終わっていれば`DispatchJob`（`RELEASE_REVIEW`）を積む（検証中は待たせる。下の「統合検証の完了後に全体レビューを開始する（#4763）」）。
  `activeKey`は`release_review:owner/repo#PR@base:head`。積めない理由（能力ホスト無し・Codex未対応）は**`ai_review`を`failed`（理由付き）で記録**する
- **担当は`resolveReleaseReviewAssignee`（`src/lib/release-review-assignee.ts`）。** 設定の「アプリ内AI：原因診断・新規アプリ相談」（`appAiModelReasoning`）に従い、
  OpenAI系ならCodex、それ以外はClaude Code。AIモデル設定画面は同じ関数で実効担当を表示する。モデルは`DispatchJob.claudeModel`／`codexModel`に載り、結果の`agent`（`claude:opus`など）として記録される
- **担当と実行ホストは設定＞AI・モデル＞「本番レビュー」カードで変えられる**（#5721。値は`AppSetting.releaseReview*`、解釈は`src/lib/release-review-execution.ts`、
  読み書きは`/api/settings/release-review-execution`で即時保存）。担当とモデルは**「全体レビューのモデル」の1欄で選ぶ**
  （#5754。選んだモデルで担当が決まる。担当を変えるまでモデル欄が出ない2欄では、選べることに気づけなかった）。
  Claude Code・Codexのモデルを選ぶとアプリ内AIの設定より優先し、既定の「アプリ内AI（推論）に従う」は上の動きのまま。**実行ホスト**は既定の「自動（DeskMini優先）」か`DispatchHost.name`で、統合検証
  （`pickReleaseVerifyHost`）が先に`requiredHosts`（リポジトリ別の許可ホスト）で絞ってから設定のホストを選ぶ。全体レビューは
  **統合検証を実行したホスト（証跡の在りか。#4763）→設定のホスト→表示順の先頭**の順（純関数`pickReleaseReviewTargetHost`）。
  自動再評価の`requiredHost`はこれより優先する。設定のホストが使えないとき、「他のホストで実行する」（既定）は先頭へ選び直し、
  「実行しない」は積まずに理由付きの`failed`を記録する（Mac miniで動かしたいiOS検証などを、黙ってDeskMiniで通さないため）
- **カードの「いまの実効」は、オンライン表示ではなく適格性で決める**（#5740。`describeReleaseReviewEffectiveHosts`）。能力の申告と担当エージェントの
  対応を見て`pickReleaseReviewTargetHost`で選び、統合検証と全体レビューを別々に出す（フォールバック先・実行しない理由も出す）。
  **適格性の条件を変えるときは、ジョブを積む側と`ineligibleReason`を揃える。** リポジトリの登録状況と`requiredHosts`はリポジトリごとに違うため表示には含めない
- サブPCのpoller（`DISPATCH_POLLER_VERSION=36`以降・`releaseReview`を申告→`DispatchHost.releaseReviewCapable`）が`scripts/run-release-review.sh`をtmuxで起動する。
  `base...head`の差分を読み取り専用のAI（Claudeは`Read`・`Grep`・`Glob`のみ許可）へ渡す。
  **差分は1バッチ既定100,000文字（`ISSUE_DECK_RELEASE_REVIEW_DIFF_BUDGET_BYTES`）かつ既定15ファイル（`ISSUE_DECK_RELEASE_REVIEW_MAX_FILES_PER_BATCH`。小さい変更が多いとAIが確認実績を省略しやすいため。#5597）でバッチに分けて順に確認し、容量を超えた分も黙って除外せず次のバッチで確認する**（#4615）。
  既定は#5702で300,000文字・50ファイルから下げた。2026-11-28〜29の完了17件のうち8件が指摘ゼロのまま未確認だけで止まり、うち7件は31〜50ファイルの回で
  差分・呼び出し元を読み切れていなかった（持ち時間30分に対して26秒〜3分で終了しており、時間切れではない）。補完の差分上限も`DIFF_BUDGET_BYTES`と共通なので一緒に下がる
- **Codexの推論の深さ（#5702）**: Codex担当の実行は`-c model_reasoning_effort="high"`を渡す（`ISSUE_DECK_RELEASE_REVIEW_CODEX_REASONING_EFFORT`。`low|medium|high|xhigh`、
  `default`で指定しない、不正値は`high`）。指定しないとログが`reasoning effort: none`のまま早く打ち切っていた（原因かどうかは未検証で、反映後の未確認の割合で確かめる）。
  `run_agent`で付けるのでバッチ・相互作用の確認・補完のすべてに効く。Claude担当の実行は変えない。実行時間とChatGPTの利用枠の消費は増える
- **補完・相互作用の確認のモデル（#5957）**: 担当・モデルの設定（設定＞AI・モデル＞「本番レビュー」）は1つで、既定ではバッチ・相互作用の確認・補完が同じモデルで走る。
  補助の2つだけを、サブPCのpollerの環境変数（`~/.config/issue-deck/dispatch.env`）で本体と別にできる。空（既定）は本体と同じ
  - 補完: `ISSUE_DECK_RELEASE_REVIEW_SUPPLEMENT_CLAUDE_MODEL`（`fable|opus|sonnet|haiku`）・`ISSUE_DECK_RELEASE_REVIEW_SUPPLEMENT_CODEX_MODEL`・`ISSUE_DECK_RELEASE_REVIEW_SUPPLEMENT_EFFORT`
  - 相互作用の確認: `ISSUE_DECK_RELEASE_REVIEW_INTEGRATION_CLAUDE_MODEL`・`ISSUE_DECK_RELEASE_REVIEW_INTEGRATION_CODEX_MODEL`・`ISSUE_DECK_RELEASE_REVIEW_INTEGRATION_EFFORT`
  - 本体（バッチ）のClaudeの推論の深さ: `ISSUE_DECK_RELEASE_REVIEW_CLAUDE_EFFORT`（`claude --effort`。`low|medium|high|xhigh|max`、空は指定しない）
  - モデルは担当（claude/codex）ごとに分け、`*_EFFORT`はその回の担当のものとして解釈する（Claudeは`--effort`、Codexは`model_reasoning_effort`で`default|low|medium|high|xhigh`）。
    不正な値は警告して本体と同じにし、レビューは止めない（補助の設定ミスで本体の確認まで止めない）
  - **画面の設定にしなかったのは**、補助の呼び出しの調整は費用の実測を見ながら運用者が詰めるもので、利用者が案件ごとに選ぶものではないため（`CODEX_REASONING_EFFORT`などの既存の調整と揃えた）。
    画面の進捗（「確認実績の補完」「相互作用を確認」）には、その回で実際に使ったモデルを出す
  - 保存の扱い: 本体の設定（担当・モデル。Claudeの推論の深さを指定した回はそれも）が変わると従来どおり保存ごと捨てる（#5762）。補完・相互作用の確認の設定だけが変わった回は、
    バッチの結果は残して`rsup.json`・`rint.json`だけを作り直す（作った設定は`rsup.assignee`・`rint.assignee`。本体と同じ設定は`main`で、記録の無い保存も`main`とみなす）
  - 相互作用の確認はリリース全体の確認項目を判定し、#5954以降は前回分との統合も担うため、既定は本体と同じのままにする。軽くするのは補完から試す（実データでの比較はIssue #5957のコメント）
- **時間切れのバッチは1回だけやり直す（#5709）**: バッチが時間切れ（終了コード124・137）で終わったら、同じ持ち時間（`TIMEOUT_SECONDS`）で1回だけやり直す
  （`ISSUE_DECK_RELEASE_REVIEW_TIMEOUT_RETRY`。1＝既定・0でやり直さない）。Codexはやり直しの回だけ推論の深さを1段下げる（xhigh→high→medium→low。`default`はそのまま）。
  RC-97では50KB・13ファイルの1バッチが30分を使い切ったが、同じ候補の1つ前のheadは同じ設定で2分で終わっており、一過性の停滞と見て救う。持ち時間は延ばさない
  （固まった回は延ばしても終わらず、待ち時間だけが増える）。やり直しても時間切れなら診断に`timeoutRetried`を立て、画面は「続きから再実行」と
  「結果を承知で公開へ進む」を案内する。ターン数の上限でやり直したバッチ（#4785）は重ねてやり直さない
- **失敗したバッチのログを残す（#5709）**: 画面へ送る診断は末尾30行の抜粋だけで、作業ディレクトリのログは次の実行で消えるため、時間切れの原因を後から調べられなかった。
  失敗したバッチのAI CLIのログ（と最終応答）を保存の`b<N>.timeout.log`（やり直す前の時間切れの回）・`b<N>.failed.log`（最終的に失敗した回）へ残す。
  保存の掃除（`prune_batch_dirs`）と同じ寿命で消え、サブPCの外へは出さない
  1ファイルが上限を超えるときは断片に分け、全断片の確認が揃って初めて確認済みになる。全バッチの後に、バッチをまたぐ相互作用（`pr_interaction`ほか）を別に確認し、
  バッチごとの合格の単純集計で済ませない
- **複数バッチの項目の集計（#4768）**: 以前は「全バッチ＋相互作用の確認」の`batch_count+1`件がそろって全部が確認済み・非該当でないと未確認にしており、
  1つのバッチが`host_compat`を非該当でなく未確認と書いただけで項目全体が未確認になっていた。いまは`merge_batch_results`が次の順で決める
  - **相互作用の確認が根拠つきで報告した結果を優先する**（確認済み・非該当・未確認のどれでも。バッチの結果を見たうえでリリース全体として判断したもののため）。
    バッチ側の未確認を確認済み・非該当で上書きしたときは、根拠の末尾に「／バッチ側の未確認: バッチN: 理由」を併記する（#4769）
  - 相互作用の確認が報告していない・根拠が空の項目は、バッチごとの報告から決める。全バッチが根拠つきの確認済み・非該当なら確認済み（混在は確認済み、全部が非該当なら非該当）。
    報告の無いバッチ、未確認・根拠なしと報告したバッチが残るときだけ未確認にし、根拠に「バッチN: 理由」を並べる（Nは実際のバッチ番号。途中のバッチの結果が欠けても番号はずれない。#4769。証跡待ちの文言はそのまま残るので、自動再評価の判定は変わらない）
  - 分割しない（1バッチ）ときは従来どおりそのバッチの報告で決まる。確認項目の内容は変えていないので、確認項目の版（v2・#4765）は上げていない
- **入力へ載せた数と確認した実績は別物。** ランナーは`inputFiles`（入力へ載せた数）・`targetFiles`・`fileReviews`（ファイルごとの`reviewed`＋根拠／`unreadable`＋理由）を報告し、
  `reviewedFiles`は申告しない。**サーバー（`normalizeCoverage`）が、対象に含まれ根拠のある`reviewed`だけを確認済みと数える。** 入力に載っていても根拠の無いファイルは未確認、
  差分を取得できないものは取得不能として別に数える。ファイル別の実績を持たない旧結果は件数不明（`reviewedFiles=null`・画面は「実績不明」）
- **パスの正規化と取りこぼしの補完（#4768）**: AIが`./src/a.ts`・`/src/a.ts`・`src\a.ts`・作業ディレクトリの絶対パスで報告しても、照合の前に差分のパスへ揃える
  （ランナーの`JQ_NPATH`とサーバーの`normalizeReviewPath`。作業ディレクトリの除去はランナーだけ）。それでも報告の無い・根拠が空のファイル
  （AIが取得不能と報告したものを含む。#5690）が残ったら、全バッチの後に**そのファイルの差分だけを載せた補完の質問**を行う。**取りこぼしが解消するか`ISSUE_DECK_RELEASE_REVIEW_SUPPLEMENT_MAX_ROUNDS`（既定5回）に達するまで繰り返す**（#5597。1回に入らなかった分を次の回が聞き直す。各回の結果は`rsup.json`へ積み上げる）（分割したファイルは取りこぼした断片だけを載せる）。
  上限は1回あたりの対象`ISSUE_DECK_RELEASE_REVIEW_SUPPLEMENT_MAX_FILES`（既定15ファイル）・差分`DIFF_BUDGET_BYTES`・時間`ISSUE_DECK_RELEASE_REVIEW_SUPPLEMENT_TIMEOUT_SECONDS`（既定600秒）で、
  入らなかったファイルは聞き直さない。補完が失敗しても全体レビューは失敗にせず、**補完しても残ったファイルだけが`unverifiedScope`の未確認に入る**。
  補完の結果は`rsup.json`（聞き直した一覧は`rsup.asked`）へ保存し、同じ対象の再実行では再利用する（バッチを1つでもやり直したら補完もやり直す）。補完で確認済みになった数は`supplementedFiles`。
  補完の応答の確認項目は集計に使わず、指摘だけを合わせる
- **AIが返した取得不能は確定させず、補完で聞き直す（#5690）**: 本番PR #5686で「差分70ファイルのうち40を確認済み（取得不能30）」になった。
  バッチ（50ファイル）で実績が7件しか返らず、残りを1回の補完に40ファイル・約139KBまとめて聞いたところ、Codexが差分を`git diff`で取り直して
  ツール出力が途中で省略され、28件を「差分取得結果が途中で省略され、確認しきれていません」と取得不能で返した。当時は取得不能を「解決済み」として
  補完の対象から外していたため、残り回数があっても聞き直さず確定していた。いまは**根拠つきの`reviewed`だけを解決扱いにし**、取得不能は次の回で
  聞き直す（回数の上限で止まる）。補完で確認済みになれば、バッチの取得不能より優先する。1回の補完は15ファイルへ小さくし、回数を5回へ増やして総量を保つ。
  プロンプトでも「差分は全文載っている。読み直すなら1ファイルずつ・行範囲を区切る。表示の省略だけを理由に取得不能にしない」と指示する。
  ランナー自身の`git diff`失敗による取得不能（`runner.entries`）はバッチに載らないので聞き直さない
  あわせて、補完の回で1件も解決しなかったとき`drop_resolved_pairs`のawk（`NR == FNR`）が残りを全部消していたのを、ファイル名で分ける形へ直した
- **中断・再開**: バッチごとの結果はサブPCの作業ディレクトリ（`*.batches`、対象のbase・head・予算で一意）へ保存する。1起動の実行バッチ数の上限
  （`ISSUE_DECK_RELEASE_REVIEW_MAX_BATCHES_PER_RUN`、既定8）か、バッチ・相互作用の確認の失敗で止まったときは残りを保存し、同じ対象の再実行が続きから確認する。
  残りがある結果は`pendingBatches`が付き、確認項目は確認済みにならない。候補のSHAが変わると別の保存になり、旧SHAの結果は使わない（現在の結果へ書き換えない）
- **実行予算で残った分は自動で続ける（#5702）**: 成功した報告に残り（`pendingBatches>0`）があり今回1バッチ以上確認していれば、報告の処理（`applyReleaseReviewReport`）が
  同じ対象の全体レビューを**報告したホストにだけ**積み直す（保存済みのバッチはそのホストの作業ディレクトリにしか無く、別ホストでは最初から確認し直して残りが減らないため。
  使えなければ積まず、記録を失敗で上書きしない＝従来どおり人の再実行で続きから確認する）。進捗の無い反復を止めるため、直前の続きより残りが減ったときだけ・
  上限10回まで（`RELEASE_REVIEW_CONTINUATION_LIMIT`）に限り、回数と残り数は記録の`findings.continuation`に持つ。印は残りがある間だけ結果へ引き継ぎ、人の再実行で消える
  - **続きを積めたら、部分結果は確定結果として記録しない（#5707）**: 記録は`waiting`のままにし、部分結果は再実行と同じく`findings.previousRun`へ退避する。
    以前は部分結果を記録してから`waiting`へ戻しており、その隙間で公開の巡回が部分結果（未確認範囲つきの`passed`・途中までの指摘）を確定結果として読めた。
    続きのジョブが先に報告して記録が更新されていれば（`updatedAt`の一致で判定）上書きしない。積めなかったときだけ部分結果を記録する。
    未確認範囲の「残りNバッチは自動で続きから確認します」は積めた部分結果だけに出し、積まなかったときは「自動では続きません（再実行してください）」にする（#5705）
  - **前回のセッションの終了処理と衝突させない（#5707）**: 続きは前回の実行が結果を報告した直後に積まれるが、前回のtmuxセッションは報告のあとも作業ディレクトリの削除を続けている
    （セッション名も作業ディレクトリのパスもPRとheadで決まるので、名前を変えても衝突は避けられない）。pollerは同じ対象のセッションが動いていれば、終わるまで
    最大`RELEASE_REVIEW_SESSION_WAIT_SECONDS`秒（既定60）待ってから起動する。待ちきれず`skipped`を報告したときは、同じ対象の未完了ジョブが無く記録が`waiting`なら、
    サーバーが実行障害（指摘0件の`failed`・診断は`unknown`）として記録する（以前は`skipped`を捨てて`waiting`のまま残り、手動の再実行まで止まった）
  - 新しいheadの記録が登録される前に旧headの部分結果が届くと、旧headの続きが積まれうる。新しいheadの投入時に同じPRの別SHAの待機中ジョブとして取り消されるので、
    影響はホストの時間だけで、対応していない（#5707で判断）
  （判定は`src/lib/release-review-continuation.ts`の純関数）。失敗した回は自動で続けない。**積むのは対象が現在の候補のときだけ**
  （`isCurrentReleaseReviewTarget`。#5706）。旧headの部分結果は新headの待機中にも届くため、確認せずに積むと新headのジョブを取り消してしまう。
  続きの投入は別SHAの待機中ジョブも取り消さない（`cancelSuperseded: false`。確認と投入の間に新しい対象が積まれた場合の備え）
- **完走後も保存を残し、確認済みのバッチを再利用する（#4767）**: 以前は完走時に`*.batches`を消していたため、再評価（#4664）・手動の再実行（#4632）が
  全バッチと相互作用の確認を最初からやり直し、画面の「確認済みは再利用」と実装が食い違っていた。いまは完走後も`r<N>.json`・`r<N>.fp`を残し、
  掃除は起動のたびに`prune_batch_dirs`が行う（3日より古いもの＋新しい順に`ISSUE_DECK_RELEASE_REVIEW_KEEP_BATCH_DIRS`件〈既定20〉を超えた分。使用中の保存は`touch`して最新にしてから消す）。
  再実行でやり直すのは「証跡に依存し、指紋が変わった（取れない）バッチ」と「確認項目の版が今と違うバッチ」だけで、それ以外は再利用する。
  **バッチを1つでもやり直したら、相互作用の確認もやり直す**（保存済みの相互作用は古いバッチ結果に基づくため）。結果には`reusedBatches`（AIを呼ばずに再利用した数）・
  `rerunBatches`（今回確認した数）・`integrationReused`を載せ、画面の「確認した範囲」に「再利用N／再確認Mバッチ」と出す（旧ランナーの結果は記録なし＝表示しない）。
  同じ証跡・同じSHAの再実行はAIを1回も呼ばない（`scripts/run-release-review.test.mjs`の「完走後の再利用」で呼び出し回数を固定している）
- **担当・モデルが違う保存は再利用せず、最初から確認する（#5762）**: 保存フォルダの`assignee`ファイルに`担当:モデル`
  （使う側のモデルだけ。例`claude:opus`）を残し、今回の実行と違えば`reset_batches_for_assignee`がフォルダを丸ごと作り直す。
  元の担当・モデルへ戻した場合も、途中で捨てているので引き継がない。この記録の無い保存も何で確認したか分からないので捨てる。
  **残りバッチの自動継続（#5702）は現在の設定を読み直さず、報告したジョブの担当・モデルで積む**ため、レビューの途中で設定を変えても
  1つの結果にモデルは混ざらない。設定の変更が効くのは、人の再実行・自動の再評価など次に積むレビューから。
  なお、**別の対象**（前のhead）の記録を引き継ぐ再レビュー（#4559）は担当・モデルを見ない
- **前回から差分が変わっていないファイルは、headをまたいで確認を引き継ぐ（#5954）**: 全体レビューはAI使用量の最大の費目（254セッション・$240、1セッション約$0.95）で、
  費用の約55%がキャッシュ書き込み、約32%がキャッシュ読み出しだった。つまり大半は差分の読み込みにかかっており、出力（判断）は約13%にとどまる。
  同じ候補でheadが変わるたびに、約170ファイル・12バッチを丸ごと読み直していた。前後で差分が同一のファイルは85〜98%あった（issue-deck #5739の4回分）。
  **判断だけを軽いモデルへ回しても読み込み量は減らないため、読む量そのものを減らす。**
  - 記録: 完走した回（残りバッチ0）は、ファイルごとの差分の指紋・根拠・`担当:モデル`・確認項目の版・最終`checks`を記録する。
    - 差分の指紋は、`git diff base...head -- <file>`から`index`行を除いたsha256。
    - 置き場は`$WORK_ROOT/carry/<owner__repo>/<head12>.json`（`write_carry_record`）。PR番号はまたぐ。
    - 残すのは、根拠つきの`reviewed`で、**そのファイルに指摘が無い**ものだけ。
  - 引き継ぎ: 次のheadでは、指紋が一致するファイルをバッチから外す（`plan_batches`）。
    - 外したファイルは、根拠`前回の確認を引き継ぎ（差分同一・<SHA7>）：<元の根拠>`の`reviewed`として`runner.entries`へ入れる。
    - 引き継ぎ元は、`担当:モデル`と確認項目の版が同じで、別のheadを完走した最新の記録（`prepare_carry`）。
  - `inputFiles`には引き継ぎ分を数えない。件数は結果の`carriedFiles`（サーバーの`normalizeCoverage`は読まない）、実行中メッセージ、要約の`[引き継ぎ]`行に出す。
  - **確認項目はバッチの値で確認済みにしない。** 引き継ぎがある回のバッチの`checks`は、変更ファイル分だけの確認になる。
    - 相互作用の確認へ、引き継いだファイル一覧と前回の最終`checks`を渡す。
    - 相互作用の確認には、リリース全体の判定を出させる。そのため、引き継ぎがあれば残りが1バッチでも相互作用の確認を走らせる。
    - 相互作用の確認が項目を報告しなければ、その項目は`unconfirmed`にする。
  - 引き継がない場合:
    - 全ファイルが一致したとき（AIへ渡すバッチが0件になるため）。
    - `ISSUE_DECK_RELEASE_REVIEW_CARRY_FILES=0`のとき。
    - 引き継ぎなしで確認を始めた保存の続きのとき（割り振りが変わると保存済みのバッチ結果と食い違うため。一度決めた引き継ぎ元は`*.batches/carry.json`に固定する）。
  - 記録は実行ホストの`/tmp`配下にあり、3日・`ISSUE_DECK_RELEASE_REVIEW_KEEP_CARRY_RECORDS`件（既定20）で消える。別のホストで走った回は全部読み直す（安全側）。
  - **懸念**: 変わっていないファイルが、変わったファイルの影響で壊れるケースは、変わったファイルのバッチ（作業ディレクトリのコードを読める）と相互作用の確認で拾う前提になる。
    ファイル単体を読み直すよりは、見落としの余地が残る。
  - 検討して別Issueにした案: 同じbase/headの重複レビューをまとめる（#5956で対応。次項）、補完・相互作用の確認を軽いモデルで走らせる、docs・テストを軽いモデルのバッチへ振り分ける（#5958で対応。下の「軽量バッチ」）。
- **中身の軽いファイルは「軽量バッチ」へ分け、軽いモデルで確認する（#5958）**: 引き継ぎ（#5954）で残った初回の全体レビューの読み込み量のうち、docs・テストなどを本体と別のモデルで読む。
  - **振り分けはパスと差分の形だけで機械的に決める**（`light_file_kind`）。「重いかどうか」をAIに判定させる段は、それ自体に費用がかかるため置かない。種類は結果の`light.tsv`（`*.batches`内）に残る
    - `docs`: `docs/`配下と、Markdown（`.md`・`.mdx`・`.markdown`）。`requirements.txt`のような依存の一覧と紛れるため`.txt`は含めない
    - `changelog`: 更新履歴（`release-version-files.ts`の`CHANGELOG_PATTERN`と同じ名前）。**コードの拡張子（`.ts`など）は除く**。
      issue-deckの`src/lib/changelog.ts`は更新履歴だがコードとして読み込まれ、過去の候補で軽いファイルへの指摘13件中12件がここだった（文面が実装と食い違う指摘）
    - `version`: JSON・TOML・iOSの設定（`.json`・`.toml`・`.pbxproj`）で、変更行がすべて版の行（`"version"`・`MARKETING_VERSION`・`CURRENT_PROJECT_VERSION`・`version = "…"`）のもの。依存やスクリプトの変更が1行でも混ざれば本体
    - `test`: テストのファイル（`*.test.*`・`*.spec.*`・`__tests__/`・最上位の`tests/`・`test/`・`e2e/`・`test_*.py`・`*_test.(py|go)`）のうち、
      **対になる本体がこのリリースで変わっていないと確かめられるもの**（`is_unchanged_pair_test`。#5981）。次の3つをすべて満たす場合で、確かめられないテストは本体:
      1. 同じ名前のテストでない変更ファイルが無い（名前はファイル名の最初の`.`より前で比べ、ディレクトリは見ない）
      2. 同じ名前の本体（テストでないコードファイル）がheadに実在する。名前の対が決まらないテスト（`release-review-session-wait.test.mjs`が`run-release-review.sh`を試すような構成）は本体
      3. テストの中身（削除されたテストは変更前）が、変更された本体を参照していない。引用符で閉じるimport・パス、拡張子付きのファイル名、Pythonのimport行を見る（`index`・`mod`・`__init__`は親ディレクトリ名でも引く）
      参照の判定は文字列の一致で、バレル越しの再エクスポートやURL経由のe2eのような間接の依存は追わない。スナップショット（`__snapshots__/`）は描画の変化を表すので本体
    - 除外（常に本体）: エージェントへの指示（`prompts/`・`.claude/`・`CLAUDE.md`・`AGENTS.md`・`SKILL.md`）、`.github/`（更新履歴を除く）、DBのスキーマ・マイグレーション（`prisma/`・`migrations/`）。Markdownでも挙動を決めるため
  - **テストの懸念（期待値の書き換えで本体の不具合を通す）への対処**: 本体と一緒に変わったテストは本体のバッチに残す。期待値の書き換えが挙動の変化を隠せるのはこの組み合わせで、
    本体のバッチは両方の差分を並べて読める。軽量バッチへ回るのは本体が変わっていないと確かめられたテストだけで、プロンプトで削除・`skip`/`only`の追加・アサーションの弱体化を確かめさせる
  - テストと本体を対にする名前（`path_stem`）は空にしない（#5996）。`.gitignore`のような先頭が`.`のファイルでは「最初の`.`より前」が空になり、
    bashの連想配列の添字に空文字を使うと`bad array subscript`で`set -e`がレビュー全体を落とす（`fp.tsv`・`b1.files`が空のまま「やり直しても失敗」になり、
    新方式の公開は点検に合格できず版上げまで進まない。PR上で赤い`version-tag-check`は版上げ前の想定どおりの状態）。空になるときはファイル名全体を使う
  - 割り振り: 本体のファイルを先にバッチへ詰め、軽量のファイルはその後ろの別バッチへ詰める（同じ予算・ファイル数の上限。1バッチに2つのモデルは混ぜない）。印は`b<N>.light`
  - モデル: `ISSUE_DECK_RELEASE_REVIEW_LIGHT_CLAUDE_MODEL`（既定`sonnet`。空で本体と同じ）・`ISSUE_DECK_RELEASE_REVIEW_LIGHT_CODEX_MODEL`（既定は本体と同じ）・`ISSUE_DECK_RELEASE_REVIEW_LIGHT_EFFORT`。
    解釈は補完・相互作用の確認（#5957）と同じ`resolve_role_agent`。`ISSUE_DECK_RELEASE_REVIEW_LIGHT_FILES=0`で従来どおり全ファイルを本体のモデルで確認する。
    相互作用の確認・補完は従来どおりそれぞれの設定のモデルで走る（軽量バッチの結果も相互作用の確認へ「軽量バッチ」と印を付けて渡す）
  - 集約: 軽量バッチの`fileReviews`・`findings`・`checks`は、他のバッチと同じ規則で1つの結果へまとめる（取りこぼしは補完で聞き直す）。
    要約の行は`[バッチN（軽量）]`。結果の`lightFiles`・`lightBatches`はランナーの記録用で、サーバーは読まない
  - 保存の扱い: 軽量バッチへ分けるかどうかで割り振りが変わるため、その設定（`:light=<設定>`）を`担当:モデル`の記録に含める。設定が変わると保存（`*.batches`）を捨て、
    引き継ぎ（#5954）の記録もこの記録が同じものだけを使う。**この変更の反映直後は既存の保存・引き継ぎの記録と一致しないので、各候補の次の1回は全ファイルを読み直す**
  - **過去の候補の差分での比較（2026-12-05、サブPCに残っていた20回分の保存）**: 上の規則を当てると、軽量へ回るのはファイル数で0〜40%、差分の量で issue-deck #5739 は約6%（約36KB／約620KB）、
    他の候補で0〜46%（以下の比較はテストを名前の一致だけで振り分けていた#5981より前の規則。大半は5〜13%。46%は5ファイルの小さい候補）。種類は docs 176・test 62・version 8・changelog 5（延べ）。issue-deckのテストは大半が本体と一緒に変わるため本体に残る。
    元のレビューの指摘（延べ110件）のうち、軽量へ回るファイルに付いていたのは3件（aide #951の`README.md`、issue-deck #5739の`.github/release-notes.md`2件。いずれも止めない指摘）。
    この2候補の軽量バッチだけを、同じプロンプトでsonnetとopusに確認させた（連携先の証跡は再取得したもの）:
    - aide #951（`README.md`1件）: 両モデルとも元の指摘と同じ論点（旧AIDEからの開始が新しいYoteiFlowに400で拒否される・公開順）を挙げた。重さは両方とも`low`
      （証跡を取り直した時点でYoteiFlowが公開済みだったため。元は`medium`）
    - issue-deck #5739（17ファイル）: 元の`medium`「更新履歴が個別の変更を選べると案内している」は、**sonnetは同じ内容で再現し、opusは挙げなかった**。
      元の`low`「ロールバックを常に選べるように案内している」は両モデルとも挙げなかった。全17ファイルの`fileReviews`は両モデルとも根拠つきで揃った
    - この範囲では、軽量バッチをsonnetにしても、同じ入力でopusに読ませた場合より取りこぼしは増えなかった。件数が少ないため、反映後も軽量バッチの指摘を見て判断を続ける
  - 費用の効果は読み込み量に比例し、issue-deckの大きい候補では数%にとどまる。小さい候補（docs・テストの比率が高い）ほど効く
- **同じbase・headで別PRが完了済みの全体レビューは、AIを呼ばずに引き継ぐ（#5956）**: 新方式の公開（`release/<番号>`）を閉じてRCへ切り替える（またはその逆）と、
  どちらも同じdevelopの先端から作られるため、同じbase・headのPRが2本できる（PR #5771と#5772が`eef04dc`で約10セッション重複した）。
  RCの改訂は同じPRのまま進むので、PR番号はまたがない（同じPRの同じ対象は従来どおり`activeKey`で重複しない）。
  - 入口: 自動で全体レビューを積む`requestReleaseReviewAfterIntegration`だけ。**統合検証の待機判定の後、開始してよいときに見る**（#5973。待機中の記録へ別PRの結果を書かない）。判定は純関数`decideReleaseReviewReuse`（`src/lib/release-review-reuse.ts`）、
    記録の読み書きは`src/lib/dispatch/release-review-reuse.ts`。画面の再実行・自動の再評価・実行障害の自動再実行は、その対象で確かめ直すのが目的なので引き継がない。
  - 引き継ぐ条件: 同じリポジトリ・base・headの別PRの記録が`passed`か`needs_check`で、`担当:モデル`が今の設定と同じ、確認項目の版が現在と同じ、
    対象全体の確認（`review.mode=initial`）で残りバッチが0、統合検証の証跡・pollerの稼働に依存する未確認項目が無いこと。
    さらに、**AIへ渡す文脈が同じになる**よう、引き継ぎ先に再レビューの文脈が無いこと。
    引き継ぎ先の統合検証が`failed`・`needs_check`のときも引き継がず、その結果をAIに評価させる（#5973）。
  - 引き継ぎ先の記録（`waiting`のものだけ）へ状態・要約・指摘・未確認範囲を写し、`findings.reusedFrom`に元のPRを残す。`message`の先頭に「AIを呼んでいません」と書く。
    元のPRでの実行の印（`previousRun`・`autoRerun`・`continuation`など）は写さない。
  - 引き継がなかったときは、同じbase・headの別PRの記録があった場合に限り、理由を`findings.reuseSkipped`へ残して結果の記録まで持ち越す。
  - 実行中の別PRのレビューを待ってまとめることはしない（理由は「まだ終わっていません」として残る）。
- **全体の未確認範囲（`unverifiedScope`）は、相互作用の確認があればその値にする（#4799）**: 以前は各バッチの未確認範囲をつないで全体の値にしていたため、
  バッチの時点で書いた「他のバッチ・相互作用は未確認」が全バッチ・相互作用の確認の完走後も残り、確認項目が全部確認済みでも要確認から抜けられなかった（RC-10）。
  相互作用の確認へ各バッチの未確認範囲を渡し、解消したものを落として残るものだけを書かせる。相互作用の確認が無い（1バッチ）ときは従来どおりバッチの値を使う
- **バッチの並列実行とターン数の上限（#4769）**: 確認するバッチは`ISSUE_DECK_RELEASE_REVIEW_PARALLEL`（既定3。1で従来どおり1本ずつ）本まで同時に起動する。
  起動は番号順で、実行予算（`MAX_BATCHES_PER_RUN`）で残るのは従来どおり後ろのバッチ。各バッチは自分の作業ディレクトリ（`.parts/b<N>/`）でプロンプト・出力・ログを持ち、
  成功したものだけが`r<N>.json`（指紋`r<N>.fp`を先に書く）へ保存される。**1本でも失敗したら新しいバッチは起動せず、実行中のものの完了を待って保存してから、番号の最も小さい失敗を報告する**
  （再実行は保存済みを再利用し、失敗・未起動のバッチから続ける）。相互作用の確認・実績の補完は従来どおり全バッチの後に1本だけ走る。
  進捗の分母は全バッチ数に揃え、完了は再利用ぶんを含めて「バッチ2・3・4/5を並列で確認中・完了2/5（再利用1）」のように出す（`batch_progress_message`・`batch_running_label`。#4785）。
  1本でも失敗したあとは新しいバッチを起動しないので、文面は「失敗したバッチがあり、実行中のN本の完了を待っています」に変わる。想定外の終了では`cleanup`が起動したバッチのプロセス木（`timeout`・AI CLI）を止める。
  終了の待ち方は、bash 5.1以上なら`wait -n -p`が返す**終了したジョブのPID**で回収する（PIDの再利用の影響を受けない。#4785）。heartbeatも同じシェルの子ジョブなので、返ったPIDが起動したバッチのものでなければ無視して待ち直し、
  成否は`$jd/rc`で判定する（`&`で起動したサブシェルは親の`EXIT`トラップを実行しない）。サブPCのbashは5.2.21で使える。5.1未満では従来の方式（起動したPIDを`kill -0`で0.5秒ごとに見て、終わったものだけ`wait <pid>`で回収）に戻る。
  テストの偽claudeは、呼ばれた順ではなくプロンプトのバッチ番号で応答を決める（並列だと呼び出し順のカウンタが競合して結果が揺れるため）。
  claudeには`--max-turns`（`ISSUE_DECK_RELEASE_REVIEW_MAX_TURNS`、既定300、0で指定しない）を渡す。上限に達するとclaudeは**標準出力（最終応答）へ**`Error: Reached max turns (N)`と書いて
  終了コード1で終わる。`diag_ai_cause`は**ログ（stderr）か最終応答の最後の非空行が行頭からこの1行の形のときだけ**`turn_limit`とする（#4785。レビュー本文に引用された文字列では判定しない）。
  `turn_limit`で失敗したバッチだけ、上限を`ISSUE_DECK_RELEASE_REVIEW_RETRY_MAX_TURNS`（既定500）・時間を`ISSUE_DECK_RELEASE_REVIEW_RETRY_TIMEOUT_SECONDS`（既定3000。ターン数だけ上げても時間の上限に先に当たるため）に上げて**1回だけ自動でやり直す**。
  やり直しても同じなら失敗として報告し、診断に`turnLimitRetried`と`maxTurns`を載せる。画面は「まず再実行」ではなく、原因（バッチが大きい・上限が小さい）と次の操作（`DIFF_BUDGET_BYTES`を下げる／上限を上げる）を案内する。
  既定を300にした根拠は、時間上限1800秒に対し1ターン約6秒前後で、150では大きいバッチ（差分30万文字・ファイル一覧300件）で届きうるため。実際に使ったターン数は、claudeの`-p`の標準出力がテキストだけで取れないので残せない（やり直したことと適用した上限だけを残す）。
  デプロイはサーバー（診断の新フィールドを受ける側）が先、その後サブPCのpollerを更新・再起動する。pollerが古いままでも従来の挙動（上限150・再実行の案内）で動く。
  Codex CLIの`exec`にはターン数を指定する引数が無いので、Codexは時間（`TIMEOUT_SECONDS`）だけで止める。
  - 相互作用の確認を省く条件は従来どおり`batch_count > 1`で足りる（複数バッチになるのは差分が1バッチの予算を超えたときだけなので、差分が小さいときは必ず1バッチ）。1ファイルが予算を超えて断片に分かれた場合は、断片同士が互いを見ていないため相互作用の確認を残す
  - 毎バッチ載せ直している全ファイル一覧（最大300件）と再レビューの修正差分（最大100KB）は**絞らない**。修正差分を各バッチの担当ファイルへ絞ると、前回の指摘（`previousFindings`）のファイルを持たないバッチが修正を見ずに`unresolved`と報告し、集計が`unresolved`を優先するため解消済みの指摘が残ってしまう。全ファイル一覧は呼び出し元を探す手がかりで、差分本文（1バッチ既定300,000文字）に比べて小さい
- 結果の正規化（`src/lib/release-review-result.ts`）: **指摘が1件でもあれば`needs_check`、確認範囲が足りなければ未確認範囲つきの`passed`（判定側が理由付きの`needs_check`へ読み替える）。**
  AIが問題なしでも指摘・未確認が無い場合だけ`passed`。`failed`はレビューを完走できなかったときだけ。結果には対象SHA・担当AI・指摘・影響PR・影響ファイルを残す
- **AIのLGTMだけで自動マージはしない。** マージは従来どおり人で、`needs_confirmation`は理由付きで既存の明示確認フローへ渡る

## 全体レビューの結果の扱い

### 全体レビューの指摘と実行失敗の区別（#4300）

`ai_review`の**指摘（コードへの問題）**と**実行失敗（レビューを最後まで行えなかった）**は別物として扱う。

- 指摘: `findings`に重要度・概要・影響・根拠・推奨対応・ファイル／行・関連PRを持ち、公開の点検が「指摘あり」として自動修正か質問へ進める
- 実行失敗: `state=failed`のとき、`findings.diagnostic`（`stage`・`cause`・`exitCode`・機密除去済み`excerpt`・対象base/head SHA）を持つ。指摘とは数えず、レビューのやり直しで進める
- 原因（`cause`）は`launch_failed`（終了コード126/127・CLI無し）／`auth_failed`（ログに認証エラー表示）／`timeout`（124/137）／`turn_limit`（AI CLIがターン数の上限に達した。#4769）／`parse_failed`／`target_missing`／`no_host`／`unknown`。**観測できた事実だけで決め、決められなければ`unknown`（原因未特定）**。126だけから権限問題などと断定しない
- 診断は対象SHA付きで保存し、現在のSHAと一致するものだけを表示する（旧実行の原因を現在の結果に見せない）。機密は実行側（`scripts/run-release-review.sh`の`diag_redact`）とサーバー（`redactDiagnosticText`）の両方で伏せ、末尾30行・2000文字までしか持たない。生ログ全文は出さない
- **poller更新・再起動の要否は稼働情報と照らして決める（#4665）**: 以前は`/poller|ポーラー|再起動/`の一致だけで「更新が必要・再実行では解決しない」と出していた。判定は`release-review-ops-evidence.ts`が持つ。
  - **要求か言及か**: 未確認の理由・未確認範囲・未確認の確認項目の根拠から、更新・再起動を**要求する文**だけを拾う（`findOpsRequest`）。互換性の確認・「更新済み」「更新不要」「サーバーのみで有効」の文、確認済みの項目・要約の言及は数えない。要求が無ければ運用状態の行自体を出さない
  - **issue-deck自身の候補**: 候補（main…head）にサブPCへ届くファイル（`scripts/`）が無ければ「サーバー側だけで有効・更新不要」。有れば、オンラインのホストの**起動時コミット**（`checkoutStartedCommit`＝いま走っているコード）が候補headを含むかをGitHubのcompareで照合し「更新済み／更新が必要」。pollerは`develop`を追うので公開前でも更新でき、公開後にしかできない配布を公開前の条件にする循環は起きない。公開前に必須とするのは、レビューが非互換（旧版では動かない）を根拠に書いたときだけ
  - **他リポジトリの候補**: pollerのコードは候補に含まれない。`checkoutBehind`はissue-deckの`develop`基準の遅れでこのリポジトリの公開と無関係なので使わず、そのリポジトリを申告するホストの`releaseVerifyCapable`・`releaseReviewCapable`だけで決める
  - **確認できない**: ホスト未申告・全ホストオフライン・changed filesが取れない（compareは300件で打ち切られるので上限到達も含む）・照合失敗は「状態を確認できない」にし、更新必須にも更新済みにもしない。**統合検証の成功では運用状態を確認済みにしない**
  - 稼働情報（DBのホスト申告・最後の`SELF_UPDATE`成功・GitHub API）は`loadReleaseOpsContext`（`release-verification-load.ts`）が読む。使うのは「pollerの更新後の自動再評価」の巡回だけ
  - ランナー（`run-release-review.sh`）はpollerが公開する`POLLER_STARTED_COMMIT`から「いま走っているpollerの版」と「候補headを含むか」を検証証跡の節へ書き、`host_compat`で互換性と実機の更新を書き分けるよう指示する（同じ更新要求を再レビューで繰り返させない）。この部分はpollerの更新後に有効
- **証跡の更新に伴う再評価（#4632）**: `run-release-review.sh`は保存した各バッチ結果と、そのときの統合検証の証跡の指紋（`evidence_fingerprint`＝結果状態・終了時刻・工程数）を`r<N>.fp`へ残す。再実行時、**証跡に依存する結果だけ**、指紋が変わった・取れなかったときに捨てて再評価し（相互作用の確認も一緒に捨てる）、それ以外は再利用する。
  **「証跡に依存する」は、根拠の文言が実行結果の証跡（統合検証・テスト・型検査・ビルド・`running`など）を指す未確認の項目・未確認範囲だけ**（#4767）。
  poller更新のような運用作業の未確認・観点の読み残しは、統合検証が終わっても変わらないので依存に数えない（根拠の文言が空の未確認だけは、何に依存するか分からないので依存側へ倒す）。
  語の一覧はランナーの`EVIDENCE_TEXT_PATTERN`とサーバーの`EVIDENCE_TEXT`（`src/lib/release-review-reevaluation.ts`の`reviewDependsOnEvidence`）で同じものを持ち、**変えるときは両方を揃える**。
  - **運用（pollerの更新・再起動）の未確認は、ホストの事実で見直す**（#4799）。未確認の根拠・範囲が`HOST_TEXT_PATTERN`（TS側`HOST_TEXT`・`reviewDependsOnHost`）に当たる保存済みの結果は、保存時のホスト指紋（pollerの起動時コミット・候補を含むか。`*.hfp`）が今と違う、または指紋が無いときに捨てて、`runner_host_prompt_text`入りのプロンプトで再実行する（相互作用の確認も同時に捨てる）。統合検証の完了では変わらないので、自動再評価の契機（`reviewDependsOnEvidence`）には数えない。
  保存時の指紋が無い旧い保存も依存結果は再評価する。この変更はpollerの更新後に有効

### 統合検証の完了後に全体レビューを開始する（#4763）

以前は統合検証と全体レビューを同時に積んでいたため、1回目のレビューは証跡の無い状態で走って確認項目を`unconfirmed`にし、統合検証の完了後に同じSHAで全体レビューがもう1回走っていた（下の#4664の自動再評価）。**自動で全体レビューを積む経路は、同じ対象（PR・base・head）の統合検証が終わってから開始する。**

- **自動で積む経路は、すべて`requestReleaseReviewAfterIntegration`（`src/lib/dispatch/release-review-start.ts`）を通る。** 統合検証を先に依頼してから呼ぶ
- **判定は純関数`decideReleaseReviewStart`（`src/lib/release-review-start.ts`）だけが持つ。** 待つのは次の2つのときだけで、それ以外は開始する（永久に待たない）。
  - 同じ対象の統合検証ジョブが動いている（`QUEUED`・`CLAIMED`・`RUNNING`）
  - 統合検証の記録は`waiting`だがジョブがまだ無く、依頼から猶予（10分）以内（依頼の直後。過ぎたら積めなかったとみなす）
  - 開始する例: 統合検証の記録が終わった（`passed`・`failed`・`needs_check`。失敗でも開始し、その結果をレビューに評価させる）／記録が無い（未依頼）／`not_applicable`／ジョブが報告なしで終わった（期限切れ・取り消し）／積めなかった（ホスト無し・設定不足は`failed`が記録される）
- **待つ間は、全体レビューの記録を`waiting`のまま`findings.awaitingIntegration`（`since`）の印を付ける。** マージの完了待ち（`evaluateReleaseVerificationWait`・#4354）は`waiting`の全体レビューを待ちとして返す
- **開始の契機は2つ。** 統合検証の完了報告（`/api/dispatch/report`の`RELEASE_VERIFY`。#4664の再評価判定より先に呼ぶ）と、pollerの`claim`ごとの巡回（`sweepDeferredReleaseReviews`。1分に1回まで・直近3日・50件まで。報告の反映失敗・再起動・猶予切れを拾う）。**50件に数えるのは印付きでcurrentな対象だけ**で、印の無い待機中の記録（候補の更新で取り残された古いSHAの記録など）と古い対象はページを読み進めて読み飛ばす（1回に読むのは2,000件まで。#4775。以前は待機中の記録を新しい順に50件取ってから絞っていたため、それらで50件が埋まると待っている対象を拾えない回があった。印はJSONの中身なのでクエリ側では絞らず、current判定もクエリでは書けないため）。印の無い記録・結果の出た記録には触れず、古い対象（`isCurrentReleaseReviewTarget`。#4664と共用）は開始しない——積むと同じPRの新しい対象の待機中ジョブを取り消してしまうため
- **ホストは統合検証を実行したホスト（そのジョブの`targetHost`）を優先する**（`requestReleaseReviewJob`の`preferredHost`）。「実行した」とみなすのはホストがジョブを取得した（`claimedAt`がある）ものだけで、ジョブの状態では判定しない——`TIMEOUT`は`QUEUED`のまま期限切れになり一度も動いていないジョブも含み、そのホストに証跡は無いため（#4775）。不適格（オフライン・未対応・Codex未対応）なら既定の選び方（DeskMini優先、次いで名前順。統合検証と同じ`sortDispatchHosts`・#5657）へフォールバックし、それも無ければ従来どおり`ai_review`へ失敗（`no_host`）を記録する。#4664の再評価が使う`requiredHost`（不適格なら積まない）とは別の指定
- **#4664の自動再評価は残す。** 通常経路ではレビューのジョブ開始が統合検証の完了より後になるので、`decideReviewReevaluation`は`used_latest_evidence`を返して発火しない。統合検証をやり直した（新しい完了が来た）・旧サーバーで並列に積まれた対象のときだけ働く

### 統合検証の完了後の自動再評価と共通の段階（#4664）

統合検証と全体レビューは、#4763までは並列で積まれていた（現在は上の節のとおり、統合検証の完了後に開始する）。レビューが統合検証の実行中の証跡（`running`）を読んで終わると、#4632までは「全体レビューを再実行（証跡を更新）」を手で押す必要があった。**再評価を「いつ積むか」はサーバーが決め、手動の再実行は回復用に残す。**

- **判定は純関数`decideReviewReevaluation`（`src/lib/release-review-reevaluation.ts`）だけが持つ。** 積むのは次の3つがすべて揃ったとき。
  - 統合検証が終わった（`passed`・`failed`・`needs_check`）。`failed`・`needs_check`はその結果をレビューに評価させるために積み、`passed`へ読み替えない。`not_applicable`・未依頼・結果待ちでは積まない。
  - その完了より前に始まったレビューが、証跡に依存する未確認を残して完走した。依存の判定は`reviewDependsOnEvidence`で、未確認の確認項目、または実行結果を指す未確認範囲があることを条件にする。重大指摘が混在していても積む。実行失敗の診断がある結果では積まない。
  - 同じ統合検証の完了では、まだ積んでいない。
- **呼ぶ場所は3つ（`src/lib/dispatch/release-review-reevaluate.ts`）。どれが先に来ても結論は同じになる。**
  - 統合検証の完了報告: レビューが先に終わっていた場合。
  - 全体レビューの完了報告: 統合検証が先に終わり、レビューは開始時の古い証跡を読んでいた場合。
  - pollerの`claim`ごとの巡回: 1分に1回まで。直近24時間・20件まで。報告の反映の失敗や再起動で抜けた判定を拾う。
- **重複・無限再評価を止める仕組みは3つ。**
  1. ジョブの`activeKey`: 手動再実行・重複報告と同じ対象を二重に積まない。
  2. 記録の印`findings.autoReevaluation`: 契機にした統合検証の完了時刻を持ち、結果にも引き継ぐ。
  3. 「レビューのジョブ開始が統合検証の完了より後なら最新の証跡を読んでいる」という比較。
  - この3つにより、同じ証跡で指摘が残るだけなら繰り返さず、「自動再評価済み・対応／判断が必要」として残件を出す。新しい統合検証が完了したときだけ、もう一度積む。
- **積み先は、統合検証を実行したホスト（その`RELEASE_VERIFY`ジョブの`targetHost`）に限る。** 証跡はそのホストのローカルファイルで、別ホストでは読めない。
  - そのホストが不適格なときは、`ai_review`へ失敗を記録せずに見送る（`requestReleaseReviewJob`の`recordNoHost: false`）。有効な`needs_check`を「失敗」で上書きしない。見送った分は巡回で再試行する。
- **現候補の判定はDBだけで行う。** 同じPRにより新しい対象の記録があるときは積まない（公開ブランチの更新・mainの前進）。
- **自動で積んだ再評価が報告なしで終わったときは、`fail_stalled`で`failed`へ戻す。** 取り消し・期限切れのケースで、「確認中」のまま残さず手動の再実行へ戻すため。書き換えは状態を条件にするので、先に届いた結果は上書きしない。
- **再評価はレビュー結果を記録し直すだけ。** 修正Issue・PR・版は作らない。次に進むかは公開フローの`advance`が判定する。

### pollerの更新後の自動再評価（#5111）

上の自動再評価は統合検証の完了を契機にするため、全体レビューが「pollerの更新・再起動の未確認」（運用待ち）で要確認になると、サブPCが更新された後も人が「全体レビューを再実行」を押す必要があった。**ホストの稼働事実（起動時コミット）が変わり、運用待ちが解消したと照合できたら、同じ対象を1回だけ自動で再評価する。** 再評価そのものは#4799のランナー（ホスト指紋が変わった運用依存の結果だけ捨てる）が行い、確認済みの結果・指摘・判断はそのまま引き継がれる。

- **判定は純関数`decideOpsReevaluation`（`src/lib/release-review-reevaluation.ts`）だけが持つ。** 積むのは次がすべて揃ったとき。
  - 記録が`needs_check`で実行失敗の診断が無く、未確認が更新・再起動を**要求**し（`findOpsRequest`）、かつランナーがホストの事実で見直す対象（`reviewDependsOnHost`）。コードの読み残し・判断待ち・証跡待ちだけの要確認は対象外。
  - 同じ対象の全体レビュージョブが待機中・実行中でない。
  - 稼働情報との照合（`assessReleaseOps`。#4665）が`updated`。`not_needed`（候補にサブPCへ届く変更が無い）・`needed`（旧版のまま）・`unknown`（オフライン・未申告・取得失敗）では積まない。
  - 更新済みで全体レビューを実行できるホストがある。統合検証の証跡にも依存する結果は、統合検証を実行したホストに限る。
  - そのホストの事実（`<ホスト名>@<起動時コミット>`。`hostFactKey`）が、レビューの実行時の事実（`findings.hostFacts`）とも、前回積んだ印（`findings.opsReevaluation`）とも違う。
- **レビューの実行時の事実は、結果の報告時にサーバーが記録する**（`applyReleaseReviewReport`が、ジョブを取得したホストの`checkoutStartedCommit`を`findings.hostFacts`へ）。チェックアウトの現在のHEADは含めない（ランナーの`runner_host_fingerprint`と同じ）。記録の無い旧結果は「事実が違う」として1回だけ照合し直す（既に更新済みでも旧結果が残る場合の再照合経路）。
- **契機はpollerの`claim`ごとの巡回だけ**（`sweepReleaseReviewReevaluation`に相乗り。1分に1回まで・直近14日・20件まで）。**DBだけで「実行時・前回の印と違うホストの事実がある」対象を先に絞り**、その対象にだけ稼働情報（issue-deck自身の候補はGitHubのcompare）を読む。同じ対象・同じ事実の照合は10分に1回まで。heartbeatの反復や「最新」表示では起動時コミットが変わらないので積まない。ホストの申告（`/api/dispatch/hosts`）では判定しない——申告の頻度でGitHub APIを呼ぶことになるため。
- **重複・無限ループを止めるのは**、ジョブの`activeKey`・印`opsReevaluation`（同じ事実で1回）・結果に記録される`hostFacts`（再評価後の結果は同じ事実なので再び積まない）。自動の再評価は他方の契機の印を残す（`rerunReleaseReviewJob`）。人の再実行は従来どおり印を持ち越さない。
- **候補の取消・公開済み・SHAの変更後は積まない**（`isCurrentReleaseReviewTarget`。#4664と共用）。積めなければ`ai_review`へ失敗を記録しない（`recordNoHost: false`）。
- **報告なしで終わったときは**、#4664と同じ`fail_stalled`で`failed`へ戻し、手動の再実行へ戻す（`decideReviewReevaluation`が両方の印を見る）。
- **更新の事実だけで合格・公開・修正Issueの作成はしない。** 結果はレビューが出し直す。

### 検証証跡のAIレビューへの受け渡しと失敗種別の区別（#4616）

全体レビューのAIは読み取り専用で、依存関係もテスト環境も持たない（`node_modules`が無くvitestを実行できず「要確認」を繰り返した）。**テストの実行をAIへ丸投げせず、統合検証ランナーが設定済みコマンド（`integrationCommands`。issue-deckは`pnpm install --frozen-lockfile`が先頭）を実行した結果を、AIの入力として渡す。**

- 証跡: `scripts/lib/release-evidence.sh`。`run-release-verify.sh`が、リポジトリ・PR・base/head・統合対象・コマンド・成否・終了コード・日時・失敗時のログ末尾を、対象（base/head）ごとのJSONへ残す（`ISSUE_DECK_RELEASE_EVIDENCE_ROOT`、既定は`$TMPDIR/issue-deck-release-evidence`）
- **head単体と統合状態を混ぜない。** 証跡は統合状態（main base＋release head）のものだと明記し、head単体は「未実施」と書く。合格で代用しない
- 全体レビュー（`run-release-review.sh`）は、**base/headが完全に一致する証跡だけ**をプロンプトの「検証証跡」へ入れる。候補の更新・mainの前進でファイル名が変わるため旧証跡は再利用されない。無い・実行中の場合は「未実施」として渡し、**コードの不具合の根拠にしない**（実行結果が要る項目は`unconfirmed`＋`unverifiedScope`）。AIの権限（Codexはread-only、ClaudeはRead/Grep/Glob）は変えない
- 失敗種別`failureKind`（統合検証の結果JSONに追加。旧サーバーは無視する）: `merge_conflict`（競合ファイルを併記・統合状態の検証は未実施）／`dependency_install_failed`（`pnpm install`・`npm ci`・`pip install`等の失敗）／`setup_missing`（終了コード126/127）／`timeout`（124/137）／`test_failed`（テスト・型検査・ビルドの不合格）／`duplicate_run`。**取得失敗・設定不足・時間切れを`test_failed`（コード不具合）に置き換えない**
- 二重実行: 同じ候補（base/head）の証跡に隣接するロック（PID）で、進行中の統合検証がある間は2本目を開始せず`needs_check`（`duplicate_run`）で返す。PIDが生きていなければロックを引き継ぐ。ロックのディレクトリは外部の`mkdir`コマンドではなくperlの`mkdir`（1回のmkdir(2)）で作る（uutils版の`mkdir`は、同時に来た2件が両方とも成功しうるため。#5800・#5796）
- **環境の不足は`test_failed`にしない（#5561）**: 失敗した工程の出力に接続不達（`P1001`・`Can't reach database server`・`ECONNREFUSED`）・`command not found`があれば、終了コードに関わらず`setup_missing`へ分類する（`evidence_classify_step`の第3引数）。サーバーは`failureKind`を受け取らない
- **実行ホストの前提（#5561）**: 台帳の`requiredHosts`（実行してよいホスト名。`pickReleaseVerifyHost`が絞り、該当が無ければ`no_host`）と`requiredTools`（`command -v`で確かめるコマンド名。ジョブのコマンド列の先頭へ確認工程を足し、無ければ終了コード127＝`setup_missing`で、本体のコマンドを流す前に止める。`buildIntegrationCommands`）。MySQLを要るasset-manager・db-consoleは`requiredTools: ["mysqld"]`だけを指定し、`requiredHosts`は外してある（#5564。`mysqld`のあるsubpc・macminiのどちらでも動く）
- **実行ホストとpollerの起動コミットを報告に含める（#5561）**: 統合検証の要約に「実行ホスト: <名前>（<OS>）／poller起動コミット: <SHA>」を載せる。Darwin（Mac自身）ではMac検証のSSH事前確認を省くため、全体レビューが「実行中pollerのコミットが不明」を未確認範囲として残さないための記録。固定参照（`workflows/vN`）のタグ更新は画面の配布（別経路）で行う
- 証跡が無い場合（統合検証を積めなかった等）は「未実施」としてレビューへ渡す

### 進捗（#4277）

実行側が報告する工程の形と検査は`lib/release-verification-progress.ts`の`parseReleaseProgress`が持つ。
**進捗は判定に使わない。**

- **工程**: 実行側（`run-release-verify.sh`・`run-release-review.sh`）が`running`報告に`progress: { step, plan, index, command?, files? }`を載せ、
  `/api/dispatch/report`がジョブの種別に合う工程名だけを通して`DispatchJob.progress`へ保存する。統合検証は準備→統合→検証コマンド
  （文字列からinstall＝依存関係取得・test＝テスト・build＝ビルド、他は「検証コマンド」）→Mac検証、全体レビューは準備→差分取得→AIレビュー→結果整理。
  生存報告は別プロセスなので、現在の工程はファイル（`scripts/lib/release-progress.sh`）経由で渡す

## 全体レビューの確認契約と再レビューへの引き継ぎ（#4559）

全体レビューが「何を確認すれば合格か」と「再レビューへ何を渡すか」を固定する。**個別PRレビュー・統合検証は再実装せず、それらの記録を読む。**

### 確認項目（`src/lib/release-review-checklist.ts`）

- 6観点（PR間の整合・認証認可とデータ境界・実行ホストと共有ワークフローの新旧互換性・設定と移行の順序・候補固定と再試行時の状態整合・画面と実処理の一致）を版（`RELEASE_REVIEW_CHECKLIST_VERSION`）つきで持つ。**項目を変えたら版を上げる**。版が変わると前回の結果は引き継げず、全体確認へ戻る。
- 項目ごとに「確認済み／非該当／未確認」と根拠を記録する（`ReleaseVerification.findings.review.checks`）。**根拠の無い確認済み・報告されなかった項目は未確認**。未確認の項目と差分の入力省略（`totalFiles`・`reviewedFiles`）は`unverifiedScope`に入り、既存の`viewReleaseVerifications`が`passed`を`needs_check`へ読み替える。**プロンプトへ載せたことは確認の証明ではない**。

### 合格条件

- 止める指摘（`findings`）が1件でもあれば`needs_check`。止めない改善提案（`suggestions`）だけでは止めない。
- **止める指摘は、今回の差分に起因し、具体的な実害と根拠がそろったものだけ**（#4765）。判定は純関数`decideFindingBlocking`（`src/lib/release-review-result.ts`）が1か所で持ち、AIの申告をサーバー側で確かめる。
  - `blocking: true`の申告が無い指摘は提案（フラグ無しも提案）。`severity: high`でも`blocking: false`の申告を受け付ける（severityの名前では決めない）
  - 申告があっても、次のどれかに当たれば提案へ**降格**する: `impact`・`evidence`・`blockingReason`のどれかが欠けている／指摘の`file`がランナーの実測した対象ファイル（`targetFiles`）に無く、`evidence`が差分内のファイルパスを挙げていない／再レビューの新規`initial_miss`で、修正差分（`fixDiffFiles`）のファイルを指しても根拠で挙げてもいない
  - **セキュリティ相当（`checkId: "auth_boundary"`＝認証・認可・データ境界・機密の露出）は、申告・根拠・差分の有無にかかわらず止める指摘に固定する**
  - 降格の理由は指摘の`demotedReason`へ記録し、全体レビュー欄の改善提案の下に「提案へ降格: …」として出す
  - **旧ランナー（`checklistVersion`を報告しない結果）だけは従来どおり**: フラグ無しは止める指摘、`severity: high`は提案にできない。差分内かの確認・降格は行わない
  - 前回の止める指摘が今回は提案として載っている（降格を含む）場合、未解消（`unresolved`）として記録するが、止める指摘として再注入はしない
- 確認項目の観点と`BLOCKING_POLICY_LINES`は「〜を確認できたら指摘する」の肯定形の条件で書く（v2）。否定形（「〜の漏れは無いか」）は確かめられない仮定の状況を誘い、「念のため」の止める指摘を増やしていた。プロンプトの出力例も`"blocking": false`を既定にしている
- 合格は「現対象の必須項目に未確認が無く、止める指摘が無く、前回の止める指摘がすべて根拠つきで解消と確認できた」ときだけ。統合検証・CI・独立レビュー・main反映の承認は従来どおり。

### 再レビューの文脈（`release-review-context.ts`・`release-review-context-load.ts`）

- 取得元（新しい台帳は作らない）: 同じPRの前回の`ai_review`記録
- **指摘IDは保存せず導出する**: `reviewFindingId`（`reviewFindingKey`のハッシュ、`R-xxxxxx`）。再発は前回のIDを引き継ぎ（`previousId`）、`occurrences`が増える。
  - **キーは「正規化した題｜ファイル」で、行番号を入れない**（#4766）。正規化（`normalizeFindingTitle`）はNFKC・小文字化・空白／句読点／記号の除去（記号をすべて消すので、`x + 1`と`x - 1`のように記号だけが違う題は同じ指摘になる。同じファイルでそこまで似た題の別の指摘は稀とみて、表記揺れの吸収を優先した）。以前は`題.trim()|ファイル|行`で、行のずれや言い換えのたびに別の指摘になり、戻せるのはAIが`previousId`を付けたときだけだった
  - **旧IDとの互換**: 保存済みの結果（`ReleaseVerification.findings[].id`）は旧ID（`legacyReviewFindingId`＝題・ファイル・行）のまま残る。照合は`buildFindingIdIndex`が持ち、**完全一致（保存済みのID・旧導出）を優先**し、現行の導出は一覧の中で1件にしか当たらないときだけ別名として使う
  - **バッチ間の重複除去**: ランナーのjq（`uniq_by_key`）は「小文字化・空白／句読点／記号を除いた題＋ファイル」でまとめ、止める指摘を優先して残す（jqはNFKCを持たない）。正は正規化（`normalizeReleaseReview`）で、最終的なIDが同じ指摘を1件にまとめる（止める指摘を優先し、提案側の重複を落とす）
- **全体確認へ戻す条件**（前回の結果を引き継がない）: 前回の記録が無い／前回が実行失敗／前回に項目別の記録が無い／確認項目の版が違う／base（main）が変わった／修正の履歴を辿れない／（ランナーが実測）前回の対象を取得できない・修正と無関係なPRが加わった。サーバーは記録時にも同じ文脈を取り直し、**ランナーの`carried_over`の申告は、前回に確認済み／非該当だった項目にだけ認める**。引き継いだ結果には旧headを残し、現SHAで実行した結果へ書き換えない。
- 新規の指摘には発見理由（修正由来／初回の見落とし／対象追加／不明）、再発した指摘が解消されない場合は原因（未修正／修正が効いていない／検証不足／実行障害／不明）と次の対応を残す。
- ランナーは`GET /api/dispatch/release-review-context?jobId=`（pollerの共有シークレット）で文脈を取り、修正差分（前回head→今回head）を載せる。

### 旧poller・旧サーバーとのデプロイ順

**サブPCのpoller更新（画面の「更新して再起動」）→サーバー**の順で出す。項目別の記録が無い旧ランナーの結果は、意図的に未確認範囲つきの`passed`（ゲートでは`needs_check`）になり、人の明示確認で通す。サーバーが先に出ると、更新前のpollerが出す結果はすべて人待ちになる。新ランナー→旧サーバーは追加項目が無視されるだけで、結果は旧形式として扱われる。

## PRの3チェック表示とMac検証の独立記録（#4366）

PR詳細・PR一覧・本番マージ確認は、**CI／コードレビュー／コンフリクト**の3項目を同じ順で出す
（`src/lib/pull-request-merge-checks.ts`・`src/components/dashboard/pull-request-merge-checks.tsx`）。
headが進んだレビュー判定は「無効」、取れなかったものは「取得不可」で、成功へ倒さない。
統合検証・全体レビュー・Mac検証は公開ごとの結果なので、PRではなく公開画面の点検に出す。

**Mac検証は統合検証とは別の記録**で、`ReleaseVerification`表へ`kind="mac"`で保存する
（`src/lib/release-mac-verification.ts`）。**マージゲートの種別（`RELEASE_VERIFICATION_KINDS`）には入れない表示専用**。

- 統合検証ジョブ（`scripts/run-release-verify.sh`）が結果JSONに`mac`（`state`・`summary`・`unverifiedScope`）を足して報告し、
  `applyReleaseVerifyReport`が統合検証とは別に記録する。統合検証側の判定（Mac未接続の要確認・Mac失敗のfailed）は変えない
- 公開画面の点検チップは、`Publication`のbase・headで`describeReleaseMac`を読む（`src/lib/publish-flow/mac.ts`。#6066）。
  設定不足・未実施・古い結果は「判断」の色にし、成功・対象外に見せない

## 全リポジトリへの展開と導入台帳（#4365）

**宣言はコード、状態は導出。** `release-verification-config.ts`が正本で、`RELEASE_VERIFICATION_REPOS`（検証コマンド・技術構成・前提不足`setupGaps`・Mac検証の有無と配布状況）と
`RELEASE_VERIFICATION_EXCLUSIONS`（アーカイブ・本番リリース経路なしの**根拠付き**対象外）を持つ。導入状態は`release-rollout.ts`が宣言と
`ReleaseVerification`・`DispatchHost`の申告から導く（新規テーブルは無い）。画面は設定＞フリート運用の「リリース検証の導入状況」（`GET /api/repositories/release/rollout`）。

状態（上ほど優先）: 対象外／未導入（管理対象なのに台帳が無い）／設定不足／配布待ち（実行できるホストの申告が無い・poller未対応）／検証待ち／検証済み（必須化待ち）／必須化済み。

- **設定不足を対象外にしない。** `not_applicable`はゲートで合格扱いになるため、根拠のある対象外（`RELEASE_VERIFICATION_EXCLUSIONS`・`integrationNotApplicableReason`）だけに使う。
  台帳に無い・コマンドが空・`setupGaps`がある場合、統合検証の依頼は**`failed`（理由付き）を記録してジョブを積まない**（`describeIntegrationSetupGap`）
- **Mac検証の前提**（`ios/scripts/remote-build-check.sh`の配布）は`describeMacSetupGap`。Linuxの統合検証は止めないが、導入状態は設定不足で、`enforced`にもできない（テストが守る）
- **`enforced`を立てる条件**: 設定不足が無く、実リリース候補で統合検証・全体レビューが合格し、ホストが申告している。1リポジトリずつ立て、全対象が揃うまで#4365は完了にしない

### 新規リポジトリを足すとき

1. 本番リリース経路（develop→main）があるか確認する。無ければ`RELEASE_VERIFICATION_EXCLUSIONS`へ**理由付きで**足す
2. 有るなら、そのリポジトリの`ci.yml`に合わせて`RELEASE_VERIFICATION_REPOS`へ宣言する（`integrationCommands`は各々単独の`bash -c`。pnpmの流用をしない。DB・環境変数が要るなら`setupGaps`へ書く。iOSがあれば`macBuildCheck`と`ios/scripts/remote-build-check.sh`の配布）
3. サブPCの`DispatchHost`にリポジトリを申告させ、poller（`releaseVerify`・`releaseReview`対応版）を更新する
4. 次のリリース候補で実走させて合格を確認し、`enforced: true`にする。台帳へ載せ忘れた管理対象は、導入状況の一覧に「未導入」として出る

### macminiで統合検証がどこまで通るか（#5561）

macmini（`DISPATCH_HOST_NAME=macmini`）にはnode・pnpm・jq・gh・GNU `timeout`（coreutils）がある。MySQL 8.0（brew）が入っている。asset-manager・db-consoleの検証スクリプトは常駐DBへ繋がず、使い捨ての`mysqld`を空きポートで起動するため、常駐の3306・既存ユーザー・DBは要らない（#5564で実機の2件とも合格を確認。RC-77の`P1001`は`mysqld`が無い／PATHに無い状態で、実機の現状とは異なる）。`mysql@8.0`はkeg-onlyで`mysqld`は`/opt/homebrew/bin`ではなく`/opt/homebrew/opt/mysql@8.0/bin`にあるため、`scripts/lib/os-compat.sh`の`os_compat_setup_path`がこのディレクトリをPATHへ足す。pollerと`run-release-verify.sh`はこれをsourceするので、launchdから起動しても`requiredTools`の`command -v mysqld`が通る（足さないと必ず`setup_missing`で止まる）。

| リポジトリ | コマンド | macmini | 扱い |
|---|---|---|---|
| asset-manager | `npm run verify:build` | 合格（#5564で実測） | `requiredTools: ["mysqld"]`のみ。ホストは固定しない |
| db-console | `bash scripts/verify-build.sh` | 合格（#5564で実測） | 同上 |
| kurashio・pi0w・signaly | `python3 -m venv`＋pip/pytest | **未確認**（macminiのPythonと依存の可否） | 未確認のまま。実走して分かったら本表を更新する |
| 上記以外のpnpm・npm系 | `build:ci`など | DB不要のため通る見込み（実走で確認） | 指定なし |

### 実プロセスを起動するテストには制限時間を指定する（#5783）

統合検証がMac miniで走ると、同じテストがCIでは通っていてもvitest既定の5秒を超えることがある（単独で1.8秒のgit操作のテストが、混雑時に5.6秒かかった）。`git`・`bash`などを起動して単独で1秒以上かかるテストは、`describe`の`{ timeout }`（`describe`の無いファイルはimport直後の`vi.setConfig`）で指定する。目安は1秒以上で10秒、1.5秒以上で30秒。`vitest.config.ts`の全体の既定値は変えない。時間は`pnpm exec vitest run --reporter=json --outputFile=<ファイル>`でテストごとに測れる。

## 既存検証の棚卸し（重複実装しない）

- `ci.yml`: `lint`・`typecheck`・`unit-tests`・`build`（まとめ役が`lint-and-build`。#5786）・`docs-sync-check`・`workflow-expression-length-check`（`scripts/ci/run-required-checks.mjs`）。リリースPRのheadに対するCIは、同じSHAなら統合検証の証跡として再利用する（PR2で実装済み）
- Mac検証: `ios/scripts/remote-build-check.sh`（#3846・PR #4214）は署名なしビルドのみ。**ビルド成功を実機確認・TestFlight配布成功と混同しない。** 同じbase/head SHAに紐づけて接続済み（PR2）

## 統合ビルドの検証用環境（#4331）

IssueDeckの `pnpm run build:ci` / `pnpm build:ci` は、更新済みサブPCの
`run-required-checks.mjs --group build` を統合worktree内で実行する。
ビルド用envは通常CIと同じ `ci/required-checks.json` の `build.env` が正本で、
ビルド子プロセスだけへ適用する。本番用の秘密鍵や `.env` はコピーしない。
テスト・報告処理・他リポジトリのコマンドは従来どおりで、この設定を適用しない。
検査IDが欠落・重複した場合は終了コード2、ビルド失敗は1となり統合検証を失敗にする。

配布はdevelopへマージ後にサブPCの「更新して再起動」で行う。サーバーの本番反映や
点検中の公開を再実行できる。実行対象は要求された
base/headの統合状態のまま、通常CIのビルド定義は更新済み実行側から読む。
この成功は本番認証の疎通確認やMac検証の成功を意味しない。

## ランナーの取りこぼしを合格にしない

**確認項目の版はランナーが保存時に補う**（#5241）。AIが結果に`checklistVersion`を返し忘れると、サーバーが「旧ランナーの結果」と誤判定して全項目を未確認にしていた（pollerは最新でも起きる）。`scripts/run-release-review.sh`の`stamp_checklist_version`が、バッチ・相互作用・補完の各保存点と結果ゼロ経路で、版が無い結果にサーバーから受け取った版と`checklistVersionStamped: true`を補う。サーバーはこの印付きを旧ランナー扱いにしないが、**止める指摘の判定は旧ランナーと同じ保守側（フラグ無しの指摘は止める）に固定**し、項目別の記録が不足していれば未確認として「ランナーが補った結果です」と添える。サーバーから版を取れなかったとき（空）は補わず、従来どおり旧ランナー扱いになる。

**差分の取得失敗を「差分なし・合格」にしない**（#5311）。ランナーは`git diff --name-only base...head`をプロセス置換で読んでいたため、`git diff`が失敗・空振りしても終了コードを拾えず、空の一覧を「mainとの差分がありません」の合格として返していた。この経路は確認項目の版を取得する前に返るので版が無く、サーバーは「旧ランナーの結果」と読んで指摘0件の未確認範囲（画面の「0/0ファイルを確認」）にし、リリース完了系列は人の判断待ちで止まった（実際の差分は14ファイルあった）。今は、`git diff`が失敗したとき、または`base..head`のマージ以外のコミットがファイルを変更しているのに差分が0件のときは、`target_missing`（工程`diff`）の失敗として報告し、stderrの抜粋を診断に残す。本当に変更が無いときだけ従来どおり差分なしになる。サーバーは版の無い差分0件の結果に、pollerの更新ではなく再実行を案内する。
