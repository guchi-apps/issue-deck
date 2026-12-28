# Phase 6: develop→mainのリリースフロー自動化

バージョンbump PRとdevelop→mainのリリースPR作成の自動化。実際のマージは人間が行う。

索引: [Issueごとの複数Claude Codeエージェント運用 設計](../multi-agent-workflow.md)


`.github/workflows/release-develop-to-main.yml`で実装済み（issue #55）。release-to-mainスキル
（`.claude/skills/release-to-main/SKILL.md`）が定める手順のうち、「1. バージョンを上げる」
「2. developへの反映（フィーチャーブランチ+PR）」「3. develop→mainのPRを作成する」までを
自動化する。手順4（実際のマージ、マージコミット必須）はCLAUDE.mdの自動マージ不可カテゴリ
（`develop`→`main`のマージ）に該当するため、これまでどおり人間が手動で行う。

## 状態判定

他に状態を保持せず、develop/mainそれぞれの`package.json`の`version`フィールドの比較だけで
判定する。

- **main版 == develop版**（まだ何もバンプしていない）: developとmainに差分があれば、
  develop向けのバージョンbump PRが無いことを確認したうえで新規に作成する。
- **main版 != develop版**（バンプPRが既にdevelopへマージ済み）: develop→mainのPRが無いことを
  確認したうえで新規に作成する。

## リリース内容は固定ブランチで凍結する（#2117）

**develop→mainのPRのheadは`develop`ではなく`release-main/vX.Y.Z`。** PRのheadは常にそのブランチ
の先端を追うため、`develop`をheadにすると**PRを作った後にdevelopへマージされた変更まで同じ
リリースでmainへ出る**。それらは更新履歴（`RELEASE_CHANGELOG`）にも対象issue一覧にも載って
いないため、「何が本番へ出たのか」がPRの内容と食い違う。内容を止めるには固定したrefが要る。

### 凍結点はバンプPRのhead（`$GITHUB_SHA^2`）

バンプPRを作るrun（T0）と、そのマージのpushで起きるdevelop→mainのPRを作るrun（T1）は別のrun
（`need_bump`と`need_main_pr`は排他）。**更新履歴・上げ幅はT0の`git diff origin/main
origin/develop`から作られ、バンプブランチもT0のdevelopから切られる。** T1のdevelop先端で凍結
すると、T0〜T1のあいだにdevelopへ入った変更（バンプPRのCI待ちのあいだにマージされたもの）が
更新履歴に載らないまま入ってしまう。

T1のpushイベントの`$GITHUB_SHA`はバンプPRのマージコミットで、**その第2親がバンプブランチの先端
＝T0のdevelop＋版上げ**にあたる。ここで凍結すると、更新履歴・対象issue一覧・mainへ出る内容の
3つが同じ時点を指す。

第2親が無い場合（squashマージ・`workflow_dispatch`での手動起動）と、そのコミットのバージョンが
developのバージョンと一致しない場合（`package.json`を変えた別のpushで起動した場合）は
`origin/develop`へフォールバックする。

### 対象一覧はプルリクエストが主、issueは従（#2774）

**リリースの中身の単位はプルリクエストで、issueはそこから導出する。** リリースPR・バンプPRの
本文には`## 対象プルリクエスト`と`## 対象issue`の2つの節が並び、前者が主。

| | 何を表すか | どう作るか |
| --- | --- | --- |
| プルリクエスト | 本番へ出る実装のまとまり | `origin/main..<凍結点>`の`git log --first-parent --merges` |
| issue | その実装がどの依頼に応えたか | 各PRのブランチ名`issue-<番号>`から導出し、openなものだけ残す |

**この作り方はgitだけで閉じており、外部への問い合わせが1回も要らない。** 以前はissue-deckの
`GET /api/progress?status=develop,release`で`Develop`・`Release`にいるissueを引いていたが、
盤面が1,600件を超えて1回の問い合わせに約40秒かかるようになり、呼び出し側の`curl -m 20`が必ず
時間切れになって一覧が丸ごと落ちていた（PR本文に「issue-deckへ問い合わせできず…HTTP 000」だけが
残る形。#2715・#2689のパターン3でIssueがopenのまま取り残された）。問い合わせ自体は#2774で
リポジトリ単位のGraphQLに変えて1秒未満になったが、**リリースPRの一覧はそもそも問い合わせない**。

Project Statusで探すのをやめたことで、T0〜T1のあいだにdevelopへ入ったissueが混ざる問題
（#2117でバンプPR本文からの引き継ぎで回避していたもの）も消える。凍結点`$GITHUB_SHA^2`は
「リリース対象のプルリクエストとissueを特定する」ステップが求め、PR作成ステップへ`freeze_sha`
として渡す（2か所で計算すると一覧と凍結内容が食い違うため）。

**書式は#2774以前と同じ。** `## 対象issue`の`- #<番号> <タイトル>`は`main-pr-merged`・
`release-verification.ts`・issue-deckの定期巡回が読む契約で、変えていない。
`## 対象プルリクエスト`の行は`- #<PR番号> <タイトル>（Issue #<番号>）`（バンプPRは
`（バージョンバンプ）`）。

マージコミットが無いリポジトリ（squashマージ運用）は件名の`(#番号)`からPR番号だけを拾い、
それも拾えなければ従来どおりバンプPRからの引き継ぎ→issue-deckへの問い合わせへ落ちる。

### 進捗の遷移とcloseの対象

- `main-pr-in-progress`（`Develop` → `Release`）は`opened`の1回だけが実質の掃き寄せになる。
  headが動かないので`synchronize`は発火しない。**リリースPRの作成後にdevelopへ入ったissueは
  `Develop`のまま残り、次のリリースで`Release`へ進む**（それがmainへ出る内容と一致する）。
- `main-pr-merged`（`Done`＋close）の対象は**リリースPR本文の`## 対象issue`に載った番号**。
  Project Statusで探すと、リリースに含まれないissueまで`Develop`として拾ってcloseしてしまう。
  `## 対象issue`が空なら、次に`## 対象プルリクエスト`の`（Issue #<番号>）`を見る（#2774。
  どちらも凍結範囲から作られているため、Statusより先に見てよい）。両方から1件も取れなかった
  場合だけ、従来どおり`Develop`/`Release`のStatusで探す（#2117以前のPR・手で作ったPR・
  PR作成時にissue-deckへ問い合わせできなかった場合の安全網）。

### リリースPRを出した後の修正は、バンプから作り直す（#3014）

`release-main/vX.Y.Z`はマージ時に自動削除される（`delete_branch_on_merge`）。そこへ直接修正を
pushすると、修正がmainにだけ残りdevelopから消え、次のリリースで巻き戻る。そのため自動修復
（`reusable-claude-pr-repair.yml`）は、headがこのブランチのとき修正の行き先（`FIX_BASE_REF`）を
`develop`にして**develop向けのPRとして出す**。人が見つけた修正も同じで、Issue→developのPRで入れる。

修正はリリースPR自体には反映されないので、developへ取り込んだうえで**issue-deckの「修正を入れて
作り直す」**を押す（PCの「ブランチ」画面の版の見出し／スマホのリリースシート。リリースPRが
開いている間だけ出る）。押すと次の順に進む。

1. `POST /api/repositories/release/rebuild`がリリースPRへ理由のコメントを残してcloseし、
   凍結ブランチを消してからリリースworkflowを起動する。**閉じてから起動する**——先に起動すると
   状態判定が「リリースPRが開いている」と見てスキップすることがある
2. workflowの状態判定は、`main版 != develop版`でリリースPRが無い**手動起動**のうち、developの版を
   作ったバンプPRのマージ（件名`Merge pull request #N from <owner>/release/vX.Y.Z`）の後に
   developへコミットが入っているものを**作り直し**と見て`need_bump`にする（`rebuild_from`に
   そのマージコミットを渡す）。後に何も入っていなければ従来どおりリリースPRだけを作る
3. バンプのステップが**mainへ出ていないバンプのマージを新しい順に全部**`git revert -m 1`で取り消し
   （更新履歴・`.github/release-notes.md`がバンプ前へ戻る）、そのうえで通常どおりバンプする。
   **作り直しを繰り返すとバンプは1回分とは限らない**（#4335。`release/v8.50.0`→`release/v8.50.1`と
   積まれた状態で直前の1回だけを戻すと8.50.0が残り、main 8.49.0と一致せず止まっていた）。対象は
   `origin/main..origin/develop`の本流（first-parent）上の`release/v*`のマージ（`rebuild_reverts`）で、
   本番へ出た版とタグには触れず、実装の変更はそのまま残る。全部戻してもmainと一致しないのは
   バンプPR以外で版を書き換えたコミットがあるときで、そのコミットを示して止める。上げ幅・
   更新履歴・使い方・対象一覧は修正込みの差分から作り直される。**版ファイルだけは取り消す版の
   まま据え置く**——上げ幅を引数に取るbump-command（signalyの`bump_version.py "$BUMP_KIND"`）は
   ファイル上の版から上げるため、mainの版へ戻すと次の繰り上げと結果が一致しない
4. **版は必ず取り消した版より上にする**（判定がv6.4.0でもv6.4.1。そのときはbump-commandへ
   `BUMP_KIND=patch`を渡し、判断根拠には判定どおりの上げ幅を残す）。同じ番号にすると差し引きで
   `package.json`が変わらず、バンプPRのマージが`push`（`paths: package.json`）を起こさないため、
   リリースPRが作られないまま止まる。取り消した版はタグも無く本番へ出ていないので欠番にしてよい

**画面の可否は目安で、判定の正はworkflow側。** 画面はリリースPRのheadとdevelopのcompareで
「後に入った変更」を出し、0件なら押せなくする。**その範囲にはバンプPR自身のマージ
コミットが必ず1件含まれる**（凍結点はバンプPRのhead＝マージの第2親）ので、バンプPR・リリースPRの
マージは数えない（`buildRebuildCandidate`）。数えると常に「変更あり」になる。ダイアログを開いたときに1回だけ取る
（「ブランチ」画面は追加のGitHub API取得をしない前提のため）。

制約:

- **作り直せるのはheadが`release-main/v…`のリリースPRだけ。** head=`develop`の旧世代のPRで
  ブランチを消すとdevelopが消えるため、画面にも出さず受け口でも弾く
- **参照タグが古い配布先では作り直しにならない。** 旧workflowは手動起動でもリリースPRを
  作るだけなので、修正は入るが更新履歴はバンプ時のままになる（今までの「閉じて起動し直す」と同じ）
- **バンプ後に更新履歴ファイルを手で直していると、取り消しが衝突して失敗する。** 失敗は
  リリース画面の「リリース準備に失敗しました」に出る（下記）。衝突したファイルをdevelopで戻してから
  「再開」で起動し直す（リリースPRは閉じたままなので、手動起動は同じ作り直しになる）
- 手でリリースPRを閉じて「リリースする」を押した場合も、後に変更があれば作り直しになる

**PRを選んで作り直す（#4335）。** 対応したリポジトリでは、上の手順の1〜2の代わりに、元の候補へ
選んだPRのマージ差分だけを足した状態からバンプする（元の候補は後継のリリースPRを作れてから閉じる）。
仕組み・検証・失敗時の扱いは[release-verification.md](release-verification.md)「PRを選んだ作り直し」を参照。

**ファイル差分0件の修正でも、祖先関係が要るなら取り込む（#4452）。** 選んだ修正（`cherry-pick -m 1`）が空になるのは
「内容が取り込み済み」と「mainの祖先を取り込むだけの修正」の2通りで、後者は元の候補とmainの競合を解く。空になったら
`origin/main`のうち候補に無く修正が祖先に持つコミットを調べ、無ければ「内容も履歴も取り込み済み」で止める（従来どおり
選択から外す）。あれば、その先端だけを第2親に`git merge -s ours --no-ff`で足す。**修正のマージコミットは足さない**
（選んでいないdevelopの履歴まで祖先になり、mainへのマージで未選択PRの変更が落ちる）。足す前に、履歴が運ぶmain側の変更
ファイルが修正と候補で同じ内容であることを確かめ、違えば`-s ours`でmainの変更を捨てるため止める。足した後の差分は0件・
新しい祖先はmain側だけであることも確かめる。このとき**内容の変わらない後継候補を作ってよい**のは、この履歴修復の場合だけ
（コード変更・空PRは足さない）。新しい候補は通常どおり新しいbase/headで統合検証・全体レビュー・CIを通し、旧候補の合格は流用しない。

**作り直しの履歴は、リリース作成中だけ表示・保持する（#4420）。** 履歴（`ReleaseRebuildEvent`）の保存・表示は
リポジトリ名で引く全リポジトリ共通の処理で、完了の判定と削除も共通。完了＝`main`へマージ済みのリリースPR
（`release-main/v*`）。iOSアプリのあるリポジトリ（`webview-ios-repos.ts`）は、そのマージコミットへTestFlight配布
済みタグ（`ios-testflight/<ビルド番号>`）が付くまで完了にしない（更新不要でタグが付かない版は、後の版の配布で
まとめて完了になる）。判定はサブPCのpollerが`POST /api/repositories/release/rebuild-history/sweep`を巡回して行い、
完了したリリースPR番号を`ReleaseRebuildHistoryCutoff`へ記録する。**境界以下の経過は表示せず、イベントも削除する**
（既に完了済みの分も次の巡回で消える）。完了したリリースPRは、main向けのclosed PRを番号の降順に1ページ100件で遡って探す。作り直しで閉じた候補がclosed PRに積もり、直近30件だけでは古い完了リリースへ届かず履歴が残り続けたため（#4474）。遡るのは、完了したリリースPRが見つかるか、残っている履歴の最小の元候補番号（それより古いリリースはどの経過も完了にできない）に達するまでで、上限は10ページ。`ReleaseFixSeries`は別機能が使うので消さず、境界で「操作経路不明」の補完だけを
止める。後継候補が境界を超えている作成中の経過・新しいリリースの経過は対象外。失敗・停止中の履歴は完了まで残る。

### リリース準備の失敗は、Issueではなくリリース画面に出す（#4335）

`release`ジョブが失敗すると、`notify-failure`は**run番号だけ**を`POST /api/dispatch/release-preparation`
（`action=failed`）へ送る。issue-deckはGitHubからrun・ジョブ・ログを取り直し、失敗した工程と
`##[error]`の行（機密除去済み）を`ReleasePreparationFailure`に記録する。リリース画面（PCのブランチ
画面・スマホのリリースシート）には「リリース準備に失敗しました」として、工程・エラー・実行ログ・
次の操作・「再開」（同じ上げ幅で起動し直す）が出る。

- **個別Issueへ`00.check-user`を付けない。** 以前はDevelop・ReleaseにいるIssue全件へ`00.check-user`＋
  `01.check-blocked`を付け、他の理由ラベルまで外していた。共通処理1件の失敗で全件が確認待ちになり、
  本当に人の判断を待つIssueと区別できなかった。Issueは本番反映待ちのまま保つ
- **原因を推測で案内しない。** 以前の通知が毎回添えていた「GitHub Actions側の障害の場合があります」は
  根拠が無いので出さない
- 準備が進んだrun（バンプPRかリリースPRを作れた）は`notify-prepared`が`action=prepared`で報告し、
  未解決の失敗を解決にする。同時に、**旧`notify-failure`が付けたと確認できるラベルだけ**を外す
  （`releaseFailureDerivedLabels`）。外すのは「`00.check-user`の最後の付与がbotで、同じ時刻帯にbotが
  リリース失敗の通知コメントを投稿している」「理由ラベルが`01.check-blocked`だけ」のときに限る。
  別の質問・承認で付け直されたもの、由来の分からないものは外さない
- 配布先は参照タグを上げるまで旧`notify-failure`のまま（ラベルを付ける）
- **解決は`notify-prepared`だけに依存しない**（#4450）。競合修復済みの候補など別経路で本番公開された場合に
  古い失敗が残らないよう、`reconcileReleasePreparationFailures`が、**失敗の記録より後にmainへマージされた
  `release-main/v*`のリリースPR**を証跡に`open`→`resolved`へ倒す（`resolvedRunUrl`にそのPR）。再照合は
  リリース表示の`GET /api/repositories/release/preparation`と、pollerが叩く`rebuild-history/sweep`の2経路。
  バージョン番号は使わない（同一バージョンの候補が複数あっても取り違えない）。作り直し由来の失敗は元候補以降の
  番号のPRに限る。GitHubを取得できないときは解決しない。限界: 失敗後にそれと無関係な候補がマージされた場合も
  解決になる（時刻が根拠のため）。記録は削除しない（保持・削除は従来方針で、#4420の履歴削除とは別）

### 準備中・準備失敗の間は「リリースする」を灰色にする（#4421）

`canTriggerRelease`はopenなリリースPR・バンプPRの有無しか見ず、作り直し（元のリリースPRを閉じてから
バンプPRが出るまで）のPRが0件の間も押せた。ブランチ画面は`GET /api/repositories/release/preparation`
（DBのみ。失敗の帯と同じ取得を`useReleasePreparation`で共有）の`failure`・`activeFixSeriesStatuses`から
`resolveReleasePrepState`（`src/lib/release-prep-state.ts`）で`idle`/`running`/`failed`を決め、
**押せる状態のときだけ**`release-preparing`（「リリース準備中」＋自動実行の案内）・
`preparation-failed`（帯の「再開」へ誘導。待機とは案内しない）を重ねる。

- **完全には無効にしない。** 見た目は灰色だが押せ、確認ダイアログのチェック後に起動できる（判定が外れても
  人が抜けられる。本番デプロイ失敗時の「修正リリース」と同じ作り）。個別ボタン・スマホのリリースシートで共通（かつては一括リリースも同じ判定だったが、#5452でブランチ画面から外した）
- `running`は`ReleaseFixSeries`が`fix_merged`・`rebuilding`のとき。`fix-series` APIはリリースPR番号で引くため、
  元PRが閉じられた区間では使えず、リポジトリ単位で引く
- **本番マージ直後〜CI開始前の純粋な待機は記録が無く、`idle`になる。** 推測で「実行中」とは出さない（#4526）

**作り直しの前提になる「自動修復のPRをdevelopへ入れる」は自動では進まない**（#2230）。
`reusable-claude-review-develop.yml`の`identify-issue`は対応Issue番号をブランチ名
`issue-<番号>`からしか特定せず、自動修復が作る`pr-repair/<対象PR番号>-<run_id>`では番号が
空になる。その結果、最後の`auto-merge`ジョブが「対応Issue番号を特定できないため、自動マージを
スキップします。」で終わる。人がマージするのは設計どおりだが、**気づく手がかりは対象PRへ
投稿されるコメント1件しか無い。** 実際に#2230では、CIグリーン・コンフリクト無しの修復PRが
18時間openのまま放置され、そのあいだ`main`は`4.31.0`・`develop`は`4.32.0`で本番デプロイが
止まっていた。自動修復を起動したら、修復PRがdevelopへ入ったかまで見届けること。

**`deploy.yml`の実行履歴から診断しない。** `deploy.yml`は`main`へのpushでしか走らないため、
リリースPRが止まっている間は「直近すべて成功」に見え、本番も動いたままになる。見るべきは
`main`と`develop`の`package.json`のversion差と、base=mainのopenなPRのCI状態。

**気づく手がかりとしてPush通知が飛ぶ**（#2376）。`main`宛のリリースPRが「人が押す番」（CIが
終わっていて自動マージ可否の判定も走っていない）で残っていると、サブPCのpollerが叩く巡回
（`POST /api/repositories/release-merge-push-sweep`）がPush通知を出す。マージされないあいだは
既定6時間ごとに鳴り直す。**修復PR（`pr-repair/*`→develop）そのものは対象ではない**——通知が
出ているのは常に`main`宛のPRについてで、修復PRが止まっていることはその結果として現れる。
設計は[../code-map.md](../code-map.md)の「本番へのマージ待ちもPush通知で届く」。


### 本番マージ直後でも、時刻を理由に開始を止めない（#4599）

新しいリリース準備は**利用者の明示操作（`workflow_dispatch`）だけで始める**。本番(main)へのリリースPRを
マージした直後でも、未リリースの変更があり、openなPR・準備の失敗記録・進行中の修正系列が無ければ開始できる。
時刻（直近のmainマージからの経過）から「自動処理待ち」「実行中」を推定しない。かつて#4526で入れた
`awaiting-automation`・`isAwaitingReleaseAutomation`は、scheduleが次のバンプPRを出すまでの空白を埋める
推定だったため、scheduleの廃止とあわせて撤廃した。押せない理由は`release-preparing`（修正系列の記録）・
`preparation-failed`（失敗の記録）・`preparation-unknown`（記録を取得できていない）など、実状態のものだけ。

### ブランチ名を変えるときに揃える場所

`release/v`（バンプPR）と接頭辞が重ならない名前にしてある。重なると`classifyPullRequest`の判定順
でリリースPRが`version-bump`に落ちる。

| 場所 | 何をしているか |
|---|---|
| `reusable-release-develop-to-main.yml` | 凍結ブランチのpushとPR作成、既存リリースPRの検出 |
| `reusable-issue-labels.yml` | `main-pr-in-progress`・`main-pr-merged`のhead条件 |
| `reusable-claude-pr-repair.yml` | `FIX_BASE_REF`を`develop`に倒すcase |
| `src/lib/pull-request-list.ts` | `RELEASE_BRANCH_PREFIX`・`isReleaseHeadRef`・`classifyPullRequest` |
| `src/lib/release-branch.ts` | 候補ブランチの判定（旧方式`release-main/v*`・新方式`release-rc/<番号>`。#4495） |
| `src/app/api/repositories/release/rebuild/route.ts` | 作り直しで閉じてよい凍結ブランチの判定（#3014） |
| `src/lib/release-rebuild.ts` | 「後に入った変更」からバンプPR・リリースPRを除く判定 |

**head=`develop`の判定はどこにも残してある。** 共有ワークフローの参照タグが古いリポジトリでは
まだ`develop`をheadにしたリリースPRが作られるため、混在しても壊れないようにしている。

## バージョンを上げ忘れたまま main へ入るのを防ぐ（#1367）

`deploy.yml`の`tag`ジョブは`package.json`の`version`から`v<version>`タグを作る。同名のタグが
別のコミットに既に存在すると
`::error::Tag vX.Y.Z already exists on <SHA>, but HEAD is <SHA>.` で落ち、`build`・`deploy`は
`needs: tag`のためまとめて止まる。**mainへマージした後で初めて失敗が分かる**という失敗の仕方に
なり、本番デプロイが止まったまま残る（上記の自動化を使わず手動でリリースしたsolitaireで実際に
踏んでいる）。

これを`main`宛PRのCIで先に落とすのが`version-tag-check.yml`（本体は
`reusable-version-tag-check.yml`）である。判定は`deploy.yml`と同じで、`v<version>`タグが
HEAD以外のコミットに存在すれば失敗させる。バージョンが既存タグの最新より前の場合は警告のみ
（ビルドは壊れないため）。

- **main宛PRでのみ実行する。** featureブランチのバージョンは直前のリリースのままで、対応する
  タグが必ず存在するため、developへ広げるとdevelopへの全PRが赤くなる。
- **`deploy.yml`側のチェックは残す。** こちらはPRという経路にしか効かないため、最後の砦は
  あちらに置いたままにする。
- 上記の自動化（バンプPR → develop→mainのPR）を通る限りバージョンは必ず上がっているため、この
  チェックが落ちるのは手動でPRを作った場合か、バンプPRを飛ばした場合になる。

### 同じ形で落とす`deploy-config-check`（#2135）

「mainへマージした後に初めて分かる」失敗はタグの重複だけではない。`reusable-version-tag-check.yml`
には`deploy-config-check`ジョブがあり、`deploy.yml`を静的に読んで次の3つを同じタイミングで落とす。

1. **`appleboy/ssh-action`の`with.envs:`への追記漏れ。** `envs:`はSSH先へ転送する名前の
   ホワイトリストで、`env:`に定義しただけではリモートに存在しない。`${FOO:-}`のような既定値付き
   参照だと**空文字のまま`.env`へ書かれて起動してしまう**ため、気づくのが本番の実行時になる。
   `env:`・`with.envs:`・リモートスクリプトの3者を突き合わせ、集合がずれていれば落とす。
2. **`tar`の対象に実在しないパスがある。** gitは空ディレクトリを追跡しないため、`public/`を
   追跡していないリポジトリでは`tar: public: Cannot stat: No such file or directory`で`build`が
   落ちる。`.gitignore`済みのビルド生成物（`.next`など）は対象外。**除外の判定は
   `git check-ignore <path>`と`git check-ignore <path>/`の両方を試す**——`/.next/`のような
   ディレクトリ限定のパターンは、**対象がまだ存在しないとディレクトリだと分からず**
   `/`無しではマッチしない。この検査が走るのはチェックアウト直後でビルド前なので、片方だけだと
   ビルド生成物をそのまま誤検知する（**ローカルのworktreeには開発サーバーが作った`.next`が
   実在するため、手元で試すと再現しない**。#2135で実際に踏んだ）。
   **`tar -C <dir>`（`--directory`）の後ろの入力は`<dir>`からの相対パスとして探す**（#4829）。
   `cp -a dist bundle/public`のあと`tar -C bundle -czf deploy.tar.gz public`のように、起点を同じ
   `run:`の中で作る形（`guchi-apps/solitaire#202`）では直下に`public`が無くても落ちない。起点が
   チェックアウトに無いときは中身を静的に確かめられないので、検査しなかったことをログに残して通す。
3. **`packageManager`のpnpmメジャー。** pnpm 11はNode 22.13以上を要求し、VPSのNode 20では
   依存インストールが`ERR_UNKNOWN_BUILTIN_MODULE: node:sqlite`で落ちる（上限は`pnpm-major-max`で
   変えられる。既定は10）。

**判定できない形は黙って通す。** `deploy.yml`の書き方はリポジトリごとに違うため、`cd`を挟む
`run:`やGitHubの式・変数を含む`tar`の引数、チェックアウトに無い`tar -C`の起点は検査せず、理由をログに残すだけにしてある。誤検知で
main宛PRを止める方が、見逃すより高くつく。検査本体（Python）は再利用可能ワークフローのYAMLへ
直接書いてある——他リポジトリから呼ばれたときcheckoutされるのは**呼び出し元**のリポジトリで、
issue-deck側の隣のファイルは読めないため。テスト（`scripts/reusable-version-tag-check.test.mjs`）は
そのYAMLから`run:`本文を取り出して実行するので、正はYAMLの1か所にある。

## 「何がどこまで検証されたか」をリリースPRに載せる（#2448）

develop→mainのマージは人が判断するのに、**その判断材料が画面のどこにも無かった。** 自動レビュー
（`claude-review`）の結果はPRコメントの散文にしか残らず、リリースPRからは「この中身のうち何件が
レビューを通っているのか」も「そもそもレビューが走ったのか」も読めない。

記録は**2段構え**で、リリース時にレビューを回し直すことはしない（差分が全Issueの和になるうえ、
済んだレビューを二重に払うことになる）。**例外は「記録のないPR」だけ**（下の「記録なしのPRはレビューを依頼する」）。

| 段 | 誰が | どこへ |
| --- | --- | --- |
| 1. 判定を残す | `claude-review`（レビューエージェント） | PRへのレビューコメント末尾のマーカー |
| 2. 節にする | `auto-merge`ジョブ | **develop向けPRの本文**の`## 検証結果` |
| 3. 集める | `reusable-release-develop-to-main.yml`の「対象issueの検証結果を集計する」 | **リリースPRの本文**の`## コードレビューの検証結果` |
| 4. 出す | issue-deckのPR詳細 | 本文より前に置く検証サマリーのパネル |

### 記録なしのPRはレビューを依頼する（#4092）

リリースPRの表で`? 記録なし`・`? 判定を取得できず`（unavailable）のままのPRは、記録の無いまま本番へ出ていた。
集計ステップ（`request_review`）が、**リリースPRの作成時に**次のとおり扱う。`skipped`（`.github/workflows/**`の
変更など、理由が記録済み）は対象外。

- **要否の機械判定**: 10ファイル以下・500行以下で、`prisma/migrations/`・`.env*`・`.github/workflows/`・`auth`・
  `package.json`・`.shared-context/`のどれにも触れないPRだけ「`— 不要（小規模・低リスクのため）`」。それ以外は依頼する
- **依頼**: `POST /api/dispatch/pr-review`（`agent: codex`）へ積む。**`runId`は渡さない**——マージ済みPRなので
  `resumePrReviewMerge`（`auto-merge`の再実行）は要らない。表は「`? レビュー依頼済み（結果待ち）`」
- **依頼できないとき**（`409`＝実行できるホスト無し・通信失敗・`APP_BASE_URL`未設定）は「`? 依頼できず（…）`」にして
  集計を続ける。PRを特定できない手動PR（headが`issue-<番号>`以外）は「`? 記録なし（PRを特定できず）`」
- **結果の反映**: PR_REVIEWはマージ済みPRの本文を書き換えない。そこで`REVIEW`が空のとき、**現在のHEADと同じshaの
  判定印コメント**（`issue-deck-(codex-)?review-verdict:`）から判定を読む（複数なら厳しい方）。反映は次の集計
  （リリースPRの作り直し）で行う
- **リリースPRのマージは止めない**（表示のみ）。結果待ち・要修正を見て人が判断する

### レビュー結果は、まずPRに残っている必要がある（#2488）

**この2段構えは、#2448を入れてから#2488まで一度も機能していなかった。** `claude-review`は
成功しているのに、レビュー結果のコメントがどのPRにも1件も無い状態が続いていた（直近50件の
マージ済みdevelop向けPRで0件。PR本文の`## 検証結果`はすべて`review=unavailable`、
リリースPR #2484の表は6行すべてが「実施なし」「記録なし」）。

原因は`reusable-claude-review-develop.yml`の`--allowedTools`に**`Bash(gh pr comment:*)`が
無かった**こと。プロンプトは「PRへのコメントとして投稿する」ことを求めているのに、道具が
無いので投稿できず、権限拒否として黙って落ちていた（実行ログには`permission_denials_count`が
残るだけで、ジョブは成功で終わる）。**prompt modeのclaude-code-actionは、結果を自分では
投稿しない。**

対処は3つ。

1. `--allowedTools`へ`Bash(gh pr comment:*)`を足す（`scripts/check-review-verdict-marker.sh`が
   CIで存在を確かめる）
2. **投稿が無ければワークフローが転記する**（ステップ「レビュー結果がPRに無ければ転記する」）。
   実行ログ（`execution_file`）の最後の応答をPRコメントとして投稿し、末尾へ
   `<!-- issue-deck-review-report sha=<head SHA> -->`を付ける。**判定マーカーは足さない**
   ——応答に含まれていればそのまま残るだけで、こちらで`lgtm`と書くのは、していないレビューの
   判定を作ることになる。集計側はこの印の付いたコメントも本文として拾う
3. 失敗の見え方を変える。道具の欠落は「レビューが走っていない」ではなく「結果が残っていない」
   として現れる。**`review=unavailable`が続いていたら、まずこの経路を疑う**

判定の分岐は`scripts/reusable-review-report.test.mjs`が`gh`をスタブに差し替えて実行する。

### 判定だけでなく、レビューの本文も載せる（#2488）

**`✅ 問題なし`・`⚠️ 要確認`という判定だけでは、レビューが何を指摘したのかが読めない。** 読むには
develop向けPRのコメントを1件ずつ開くことになり、10件を超えるリリースでは実質誰も開かない。
そこで3段目（集計）が、判定の表に加えて**レビューコメントの本文そのもの**をIssueごとの
折りたたみで表の下へ足す。

```markdown
<details>
<summary>#2441 の自動レビュー（✅ 問題なし）</summary>

<!-- issue-deck-review-detail:start issue=2441 -->

（レビューコメント本文。長ければ打ち切る）

[元のレビューコメントを開く](https://github.com/.../pull/2446#issuecomment-1)
<!-- issue-deck-review-detail:end -->

</details>
```

- **レビューは回し直さない。** 既に走った結果を、mainへ出すかを決める場所へ持ってくるだけ
  （リリース時に回し直すと差分が全Issueの和になり、済んだレビューを二重に払う）
- **拾うのは総評の判定マーカーが付いたPRコメントだけ。** 同じPRには実装者・自動修復・fallbackの
  コメントも並ぶため、「`claude[bot]`の最後のコメント」では別のものを引く
- **本文の長さには上限がある**（1件あたり60行・約4,000文字、全体20,000バイト）。GitHubのPR本文は
  65,536文字までで、超えるとリリースPRの作成そのものが失敗する。打ち切ったぶんは元コメントへの
  リンクに倒し、**表の行は必ず残す**（本文が載らないことと、検証されていないことは別）
- **本文が無い行もある。** ローカルのレビュー・統合エージェントがマージしたPRにはレビュー
  コメントが無く（`scripts/prompts/review-agent.md`はPR本文の節だけを書く）、従来どおり
  判定の行だけになる
- 画面（`VerificationSummaryPanel`）では行ごとの「レビュー内容」で開く。**既定は閉じたまま**——
  全部開いて出すと、内訳を先に読むための帯が本文と同じ長さになる
- 折りたたみのマーカーは書く側（リリースのワークフロー）と読む側（`release-verification.ts`）の
  契約で、ずれると**表だけが出て本文が出ない**。`scripts/check-review-verdict-marker.sh`が
  CIで突き合わせる。集計ステップのシェル自体は`scripts/reusable-release-verification.test.mjs`が
  `gh`をスタブに差し替えて実行する

### リリース単位の統合検証・全体レビューは別の仕組み（#4212）

上の集計は**個別PRの既存レビュー結果の転記**で、リリース全体の再レビューではない。固定内容に対する統合検証と全体AIレビューは
[release-verification.md](release-verification.md)を参照（個別と全体の責務は分けてあり、#4092の判定は全体レビューで置き換えない）。

### 修正Issueで直したPRは「修正済み」にする（#3634）

「要修正」の行から修正Issueを立てて（検証結果パネルの「修正をIssueにする」・PR詳細の
「修正Issueを起案」）その修正をdevelopへ入れ、「修正を入れて作り直す」でリリースを作り直しても、
**元PRの行は「要修正」のまま残っていた。** 3段目が読むのは元PRの本文の`## 検証結果`で、
マージ済みのPRの本文は誰も書き換えないため。

そこで3段目は、対象issueの本文から修正Issueの印（`対応PR: #<番号>`・`対象PR: #<番号>`。
どちらも起票の下書きが書く）を拾い、**その修正Issueが同じリリースの対象issueに入っている場合だけ**、
元PRの行を`✅ #<修正Issue> で修正済み（元の判定: 要修正）`に差し替える。

- **開いているリリースPRの検証結果パネルには、要確認・要修正の行があるとき作り直しの案内と
  「修正を入れて作り直す」を出す**（#3760）。凍結ブランチの本文は書き換えず（developの状態で✅に
  すると、mainへ出ない修正を根拠にマージ確認を素通りさせてしまう）、作り直しへ誘導するだけ
- 修正Issueがまだdevelopへ入っていなければ対象issueに載らないので、元PRは要修正のまま残る
  （修正が本番へ一緒に出ないのに「修正済み」とは言えない）
- 修正そのものの出来は、修正Issue自身の行（自分のPRの判定）で読める。元PRの行の折りたたみには
  元の指摘がそのまま残る
- 画面は先頭の`✅`で`ok`として読むので、マージ確認で止めない。**作成済みのリリースPRの本文は
  変わらない**ので、反映されるのは作り直した時点から
- 印の文言は下書き（`release-verification.ts`・`pull-request-fix-issue.ts`）とワークフローに
  またがる契約で、`scripts/check-review-verdict-marker.sh`が突き合わせる

### 確認して「対応しない」と決めた指摘は「確認済み」にする（#3739）

自動レビューが要確認・要修正でも、人が読んで対応しないと決めることがある。記録が無いと、
リリースのたびに同じ指摘がマージ確認で止める。検証結果パネルの⚠️・❌の行の
「確認済み・対応しない」（開いているリリースPRのみ。理由を添える）で記録する。

- **記録はdevelop向けPRのコメント。** `<!-- issue-deck-review-ack sha=<レビューしたコミット> by=<人> -->`
  （取り消しは`issue-deck-review-ack-revoke`）。DBには持たない（リリースのワークフローから読めないため）。
  書式は`src/lib/github/review-acknowledgement.ts`とワークフローの契約で、
  `scripts/check-review-verdict-marker.sh`が突き合わせる
- **開いているリリースPRの本文も、記録のときに書き換える**（表の該当セルと折りたたみの見出し）。
  本文は作成時に1回しか書かれず、画面もマージ確認もそこを読むため、書き換えないと押しても変わらない。
  次に作り直すリリースは、3段目がコメントから同じ記録を読んで`✅ 確認済み（元の判定: 要確認、記録: <人>）`にする
- **採用するのはissue-deckのApp botが投稿したコメントだけ。** PUBLICリポジトリでは誰でも同じマーカーを
  書けるため。ワークフローは`gh --json`（GraphQL）ではbotのloginが`issue-deck`で`[bot]`が付かず、
  通常ユーザーと見分けられないので、この読み取りだけRESTで`user.login == "issue-deck[bot]"`かつ
  `user.type == "Bot"`で絞る。記録のコメントは必ずinstallationトークンで投稿する
- **`sha`が一致する記録だけが効く。** 追いコミットで再レビューされると別のshaになり、前の記録は
  引き継がれない（直した後の新しい指摘を素通りさせないため）
- 画面は先頭の`✅`で`ok`として読むので、マージ確認では止めない

### 書式は3か所にまたがる契約

```markdown
<!-- issue-deck-verification:start review=lgtm risk=none -->
## 検証結果

- 自動レビュー: ✅ 問題なし（LGTM）
- 機械的リスク判定: 該当なし
- ユーザーの確認: 不要（自動マージの対象）
<!-- issue-deck-verification:end -->
```

- `review=`は`lgtm` / `needs-check` / `changes-requested` / `skipped` / `unavailable`、`risk=`は
  `none` / `hit`。**段を増やさない。** リポジトリ全体のコードレビュー（[code-review.md](code-review.md)）で
  重要度を3つに固定しているのと同じ理由で、増やすと色も判断も1対1で対応しなくなる
- **節は追記ではなく置き換え。** 開始・終了マーカーの間を落としてから足すので、同じPRへ何度
  pushしても節は1つのまま。PR本文の編集は`pull_request`の`edited`を起こすが、
  `claude-review-develop.yml`のトリガーに`edited`は無いので再帰しない
- **`skipped`は危険信号ではない。** 低リスクかつ小規模なPRでレビューを省くのは#992のゲートの
  設計どおりの動きなので、画面でも灰色で出す。赤やamberにすると本当に見るべき`要確認`が埋もれる
- **`skipped`になる経路は2つあり、`unavailable`と混ぜない。** #992のゲートで
  `claude-review`ジョブごとskipされた場合と、**ジョブはsuccessでもClaudeが動かなかった場合**
  （`.github/workflows/`配下を変更するPRでは、claude-code-actionの検証機構がClaudeの実行だけを
  飛ばす）。後者を`unavailable`（判定を残せなかった）と書くと、実施していないことが
  「取りこぼし」に見える。実行の有無は`claude-review`ジョブの`executed`出力
  （`steps.claude_review.outputs.execution_file != ''`）で判別し、理由はdevelop向けPRの本文へ
  添える。**リリースPRの表は`— 実施なし`までしか出さない**（理由は元のPRを開けば読める）
- **`merge-blocked`のマーカーは動かさない。** あちらは自動レビューが**対応Issue**へ投稿する
  理由コメントに付き、`auto-merge`がそこだけを読んで`00.check-user`を付ける（#2136）。
  総評の判定マーカーは**PRへのコメント**側に足す別の契約で、既存の読み取り経路は変えていない。
  **PRコメントを投稿するのはレビューエージェント自身**で、そのために`allowedTools`へ
  `Bash(gh pr comment:*)`が要る（#2488。「claude-code-actionが自分で投稿するので要らない」と
  書いていたのは誤りで、prompt modeのactionは結果を投稿しない）
- **head refが`issue-<番号>`のPRにしか節を書かない。** バージョンバンプPRの本文にある
  `## 対象issue`はdevelop→mainのPRを作るrunが引き継ぐ唯一の入力（#2117）で、リリースの配管
  そのもの。集計側も`issue-<番号>`のPRしか引くので、そこへ足しても誰も読まない
- **記録が無くても表は作る。** 共有ワークフローの参照タグを配る前にマージされたPRや、ブランチ名が
  `issue-<番号>`でないPRには節が無い。その行は「記録なし」と出す——表ごと消すと、
  **検証されていないことも読めなくなる**
- 記録に失敗してもリリース・マージは止めない（どちらのステップも`continue-on-error: true`）。
  記録の欠落より、マージが止まって人を呼ぶ方が高くつく

### 変更したときに一緒に見る場所

判定マーカーと節のマーカーは**書く側と読む側でずれても赤くならない**（黙って「記録なし」に
倒れる）。そのため`scripts/check-review-verdict-marker.sh`がCI（`docs-sync-check`）で次の6ファイルを
突き合わせる。**文字列を変えるときは全部を揃える。**

| 場所 | 何をしているか |
|---|---|
| `.github/prompts/review-develop.md` | 総評の判定マーカーをPRコメントへ残す指示 |
| `.github/workflows/reusable-claude-review-develop.yml` | マーカーを読み、PR本文へ節を書く |
| `.github/workflows/reusable-release-develop-to-main.yml` | 節を集めてリリースPR本文の表にする |
| `scripts/prompts/review-agent.md` | ローカルのレビュー・統合エージェントが同じ節を書く |
| `src/lib/github/release-verification.ts` | 画面が表とレビュー本文を読んでパネルにする |
| `src/lib/github/pull-request-review-verdict.ts` | マージ確認ダイアログが節から判定1本ぶんを読む（#2843） |

## バージョンの上げ幅の判定

issueのラベルではなく、main/develop間の実際のコード差分の内容から判定する。専用のClaude
Codeステップ（`claude-code-action`、`--json-schema`による構造化出力）が`git diff origin/main
origin/develop`・`git log origin/main..origin/develop`を確認し、semverに基づき
major/minor/patchのいずれかと判断根拠を返す。判定ステップ自体が失敗した場合や、返り値が
major/minor/patchのいずれでもない不正な場合はpatchにフォールバックする。

判断根拠はバンプPR（`release/vX.Y.Z`）本文の`## バージョンの判断根拠`に載るが、このPRは
CI通過後すぐ自動マージされて閉じる。develop→mainのリリースPRを作るrunが、マージ済みバンプPR
本文から同じ節を`gh pr list --head release/v$DEV_VERSION --state merged`で取り出し、
リリースPR本文にも引き継ぐ（#2978。mainへマージするかを人が判断する時点でも理由を読めるように
するため）。抽出時、バンプPR向けの固定文言（「このPR上でバージョンを修正してください」）は
除く——mainへのリリースPRは凍結ブランチ`release-main/vX.Y.Z`を直接直すことを禁じているため、
そのまま載せると同じ本文の中で案内が食い違う。**バンプPRの検索キーはバンプ判定時点のバージョン
（ブランチ名）だが、人がバンプPR上でバージョンを直接修正した場合はdevelopの実際のバージョンと
食い違い、見つからない。** 節ごと消すと判断根拠がいちばん問われるこのケースで何も言わずに
消えるため、取得できなかった旨の注記を`## バージョンの判断根拠`の下に残す。

### 同じステップが利用者向けの文言も作る

このステップは上げ幅の判定だけでなく、**同じ差分から利用者向けの文言を2種類**生成する。
どちらもバンプPRの本文に載り、`"version"` npm lifecycleスクリプトへ環境変数として渡って、
更新履歴表示を持つリポジトリが自前の画面に出す（受け取り方は
[docs/cross-repo-setup-guide.md](../cross-repo-setup-guide.md)）。

| 出力 | 環境変数 | 何を書くか | 空になる条件 |
|---|---|---|---|
| `changelog` | `RELEASE_CHANGELOG` | 何が変わったか（#800） | 判定失敗時 |
| `usage` | `RELEASE_USAGE` | どう使うか。どこを開く / 何を押す / どうなれば成功か（#1729） | 判定失敗時、**画面で使える変化が無いリリース** |

`usage`を足したのは、「機能が入ったのは分かるが、どこを押せば使えるのか分からない」を
リリース単位で解消するため。**Issue単位ではなくリリース単位にしてあるのは、届け先が
各アプリの更新履歴画面（バージョンごとに並ぶ画面）だから。**

`usage`だけは「画面で使える変化が無いリリース」で空になる契約にしてある。内部改善だけの
リリースで無理に手順を書かせると、読み手が毎回それを読んで空振りすることになるため。
空のときはPR本文にセクションごと出さない。

**画面に導線が無い変更は、`changelog`の段階で落とす**（#2508）。生成プロンプトには
「端末のスクリプト・CLI・CI/CDからしか使えない変更はchangelogに書かない」「usageは画面に
導線があると差分から確認できた操作だけを書き、書けない項目はchangelogごと落とす」を明記して
ある。`usage`側の「空にしてよい」条件だけでは足りない。#2506では、端末の
`scripts/start-issue.sh --agent codex`だけの経路（#2377）が4.44.0のchangelogへ載り、
changelogに書かれた以上usageも書くしかなくなった生成側が、画面に存在しない選択肢の操作手順を
推測で組み立てていた。
手で直すときのルールは`src/lib/changelog.ts`の冒頭コメントにあるが、**自動生成はそのファイルを
読まない**ため、同じ趣旨を生成プロンプト側にも置いている。**片方だけ直しても効かない。**

**issue-deck自身もこの契約の受け取り側になった**（#1764）。`package.json`の`"version"`
lifecycleスクリプト（`scripts/version-changelog.mjs`）が`src/lib/changelog.ts`の先頭へ
エントリを足し、設定 →「更新履歴」に出る。`changelog`は`changes`、`usage`は同じエントリの
`usage`として持つ（`changes`へ混ぜない）。バンプ時に依存はインストールされないため、
スクリプトはNode標準モジュールだけで書き、`preversion`は作らない。

**受け取り側を持たないリポジトリのために、共有ワークフローが`.github/release-notes.md`へも
書き出す**（#2391）。`"version"` lifecycleスクリプトを持つのはフリート16リポジトリ中7件
しかなく、残りでは生成した文面がバンプPR本文にしか残らなかった。バンプコミットにこの
ファイルを含めることで、**更新履歴画面を持たないアプリでもリリース通知の本文に変更内容が
載る**（[auto-repair.md](auto-repair.md)「リリースだけ宛先と見た目を変える」）。最新
リリースぶんだけを持ち毎回上書きするので、履歴の置き場は従来どおり各アプリの更新履歴ファイル。

### リリースの完了はDiscordのチャンネルへ埋め込みで届く（#2725・#4791・#4994）

リリース通知の宛先はSignalyだけだった（`deploy.yml`の`notify-release`が
`.github/scripts/signaly-notify.sh`を呼ぶ）。**フリート全体のリリースを画面で扱っている
issue-deck自身には届かない**ため、サブPCのpollerが叩く巡回
（`POST /api/repositories/release-push-sweep`）が新しいリリースを見つけて通知を出す。
当初（#2725）はPush通知、#4791でSlackへの投稿に替え、**#4994からはDiscordのチャンネルへWebhookで
埋め込み（更新内容・各種リンク・公開時刻）を投稿する。**
投稿先は環境変数`DISCORD_RELEASE_WEBHOOK_URL`（Discordのチャンネル設定「連携サービス」で発行した
Webhook URL。**テキストチャンネル**で発行する（#5046。#5031のフォーラム投稿から戻した。`thread_name`は送らず、埋め込みのタイトルが`owner/repo タグ`）。**URL自体が資格情報**なので`.env.local`・1Passwordにだけ置く）。未設定ならGitHubも
叩かず何も送らない。**本番への配布経路**（#5007）は`.github/secrets-manifest.tsv`（`op://apps/issue-deck/discord-release-webhook-url`）
→`scripts/sync-github-secrets.sh`→`deploy.yml`のenv転送と.env書き出しで、デプロイのたびに.envが
作り直されるため、VPSの.envを手で書き換えても次のデプロイで消える。Slack時代の`SLACK_BOT_TOKEN`は
この経路に載っていなかった。**Webhookを1Passwordへ登録して同期するまでは通知が止まる**ので、公開前に
登録を済ませる。**URLの差し替えとコードのマージはどちらが先でもよい**（`postWebhookMessage`が400のとき`thread_name`を外して1回送り直す）。共有トークン警告も同じURLで、タイトルは「共有トークン警告 <トークン名>」。メンションは解決させない（更新内容の`@everyone`で鳴らさない）。
埋め込みには「リリース画面を開く」（issue-deckのリリース履歴画面。`/dashboard?pane=releases&mscreen=release-history`。iOSアプリではUniversal Linkでアプリが開く）と、「アプリを開く」（更新されたアプリ・サイトのトップページ）を出す。**GitHubのリリースページへの「リリースノート」リンクは出さない**（#5063。カードのタイトルのリンク先だけがリリースページ）。「アプリを開く」のURLは、WebView型のiOSアプリ（`webview-ios-repos`）なら`launchUrl`（各アプリのUniversal Linkの対象パス上のURL。#5049）、それ以外はGitHubリポジトリの`homepage`で、どちらも無ければ出さない（issue-deck自身も`launchUrl`としてトップページ`https://issuedeck.gucchii.com/`を持つ）。iOSアプリには「（iOSアプリ）」と添える。**URLスキームではなくUniversal Linksに揃えたのは、DiscordがカスタムURLスキームを押せるリンクにしないためと、アプリ未導入・AASA未配信でもブラウザで開けて壊れないため**。アプリで開くかどうかは各アプリのAASAの配信で決まり、通知側は変わらない（2026-10時点で有効なのはyoteiflowの`/calendar`だけ。kurashio#843・morrow#619・aide#701で対応中）。**Signalyへの通知はそのまま残す。**
チャンネル宛のため、ユーザーごとのリポジトリ非表示・ミュート設定は効かない。

- 見ているのは各リポジトリの`releases/latest`（draftとprereleaseを除く）で、**記録した
  タグと違うものが返ったときだけ鳴らす**。記録の無いリポジトリは鳴らさずタグだけ入れる
- 本文はSignalyと同じ`.github/release-notes.md`から取り、**見出しがタグと一致したときだけ
  載せる**（照合できなければ「表示できる更新内容がありません」）
- 「人が動かないと止まるもの」ではないため鳴らし直しはしない。止めたいときは
  `RELEASE_PUSH_SWEEP_INTERVAL_MINUTES=0`
- 設計は[../code-map.md](../code-map.md)の「リリース（本番反映）の完了もPush通知で届く」

### 画面から上げ幅を指定する（#1548）

**「生成されたPR上でバージョンを直接修正する」は実際には間に合わない。** バンプPRはCI通過後に
auto-mergeでdevelopへ入るため、PRが出てから直す時間がほとんど無い（`Allow auto-merge`を切るか
PRを閉じるところから始める必要がある）。そこで、**起動する時点で上げ幅を選べる**ようにしてある。

- 入口はissue-deckの画面2か所（PCは「ブランチ」画面の「リリースする」／スマホはリポジトリ画面の
  リリースシート）の確認ダイアログ。既定は`auto`で、選ばなければ従来どおり自動判定になる。
  **PCヘッダーのロケットボタンは#1614で通知ベルへ置き換えたため、そこからは起動できない。**
- 画面 → `POST /api/repositories/release`（`bumpKind`） → `workflow_dispatch`の`bump_kind` input
  → callerが`reusable-release-develop-to-main.yml`の`bump-kind`へ渡す、という一本道で届く。
- **指定があっても判定ステップは走らせる。** 上げ幅と一緒に利用者向けの更新履歴
  （`changelog` → `RELEASE_CHANGELOG`）と使い方（`usage` → `RELEASE_USAGE`）を作っている
  ため、飛ばすとどちらも空になる。
  指定値で判定結果を上書きし、判断根拠（PR本文の「バージョンの判断根拠」）には
  「issue-deckの画面から◯◯を指定しました（コード差分からの自動判定は△△）」を残す。
- 画面の選択肢に添える基準（major/minor/patchの説明）は`src/lib/semver-bump.ts`の
  `BUMP_KIND_CRITERIA`にあり、**判定プロンプトに書いてある基準と同じ文面**にしてある。
  片方を直すときはもう片方も揃える。
- **`bump_kind` inputを持たないcallerのリポジトリでは指定できない。** GitHubが422
  （`Unexpected inputs provided`）を返すため、画面は「上げ幅の指定に未対応です（自動判定で
  起動してください）」と出す。自動判定での起動はinputを送らないので、未配布のリポジトリでも
  今までどおり動く。

### 本番デプロイ失敗中の修正リリース（#3897・#3912）

直近の`main`の`deploy.yml`が`failure`または`timed_out`なら、通常の画面起動・API起動・
定時起動を止める。修正を`develop`へ取り込んだときは、画面の確認ダイアログで失敗中の起動を
明示的に許可するか、GitHub Actionsの`workflow_dispatch`で`allow_failed_deploy`を選ぶ。
画面の指定はAPIの`allowFailedDeploy`からcallerの`allow_failed_deploy`を経て、再利用可能
workflowの`allow-failed-deploy`へ渡る。入力を持たない古いcallerはGitHubの422になり、
画面にworkflowの更新が必要と表示される。新規アプリのcaller雛形は旧版の共有workflowタグを
参照するため、この入力を先行追加しない。共有workflowタグを更新するときにcallerも揃える。

**上書きが必要なのはリリースの開始時だけ。** バンプPRが`develop`へマージされると、
`package.json`の変更による`push`が別runを起動してリリースPRを作る。このrunには手動入力が
引き継がれないため、`need_main_pr=true`の`push`はデプロイ失敗中でも継続させる。
ここも止めると、上書きでバンプPRを作れてもリリースPRが作られず、修正を本番へ出せない。
デプロイ状況の取得に失敗した場合は、従来どおり誤ブロックを避けて続行する。

## トリガー

`workflow_dispatch`（手動実行）と**`package.json`の変更を伴う`develop`へのpush**の2つ。
**定期の`schedule`は持たない**（#4599で廃止。reusable側も`schedule`起動は何もせず終了するため、
タグ配布前の旧callerにscheduleが残っていても自動開始しない）。

```yaml
on:
  workflow_dispatch:
    inputs:
      # 上げ幅の指定（#1548）。これを持たないcallerでは画面から指定できない
      # （docs/supported-repositories.md「callerの`bump_kind`入力の配布状況」）。
      bump_kind:
        required: false
        type: choice
        default: auto
        options: [auto, patch, minor, major]
      allow_failed_deploy:
        required: false
        type: boolean
        default: false
  push:
    branches: [develop]
    paths:
      - package.json
```

通常のフィーチャーpushでは`package.json`が変わらないため、pushトリガーが発火するのは実質
**バンプPRがdevelopへマージされた瞬間だけ**である。この1回でdevelop→mainのPRを自動作成し、
「バンプPRをマージしたあと、もう一度手で起動する」という手間を省いている。

同時実行による二重作成を避けるため、`concurrency`グループで直列化している。

### 定期起動（schedule）と実行間隔の設定は廃止した（#4599）

#3404・#3416で入れた15分おきのscheduleと、設定＞実行設定の「リリース準備の自動実行間隔」
（`/api/settings/release-prep-interval`・`/api/release-prep/schedule`）は廃止した。利用者が
「20分より短い間隔で手動実行したい」「自動処理は不要」と決めたため（過去の#178の方針に戻る）。
`AppSetting.releasePrepIntervalMinutes`の列は旧値保持のため残すが、どこからも読まない。
**開始後の進行（CI・レビュー・版更新・PR作成、バンプPRマージ後のpush起動によるdevelop→main PR作成）は
イベント駆動のまま維持する。**

他リポジトリのcallerの`schedule`定義は各リポジトリ側にあるため、共有タグを上げただけでは消えない。
reusableが`schedule`起動を即終了するので自動開始はしないが、callerからの`schedule`削除は
既存のタグ配布（画面の「新しいタグを切って配る」）と別Issueで追跡する。

### pushトリガーで起動したときは、ワークフローファイルもdevelop側のものが使われる

`workflow_dispatch`は起動時に`--ref`でどのブランチのワークフローファイルを使うか選べるが、
pushトリガーは当然`develop`のものになる。**ジョブが対象コードとして`ref: develop`を明示的に
チェックアウトするのとは別の話**なので、混同しないこと。

これはリリースフロー自体を変更した直後に効いてくる。#1010（進捗ラベルの廃止）のリリースでは、
対象issueの取得をラベル検索から`GET /api/progress`へ変えたが、その変更はまだ本番へ反映されて
いなかった。develop→mainのPRを旧版（ラベル検索）で作るつもりで`--ref main`を使おうとしたところ、
バンプPRのマージがpushトリガーで**develop側の新版を先に起動**し、そちらがPRを作成した。結果、
問い合わせ先の本番APIがまだ存在せず（HTTP 405）、PR本文の対象issue一覧が空になった。

リリースフローや進捗の取得方法自体を変更する場合は、**バンプPRをマージした時点で新版が動く**
ことを前提に段取りを組む。

## Xcodeで実機へ反映するリポジトリ（#3468）

`guchi-apps/aide-ios`は、`main`へマージしても何も起きない。Mac miniでXcodeビルドして実機へ
入れるまで反映されないため、**「`main`にある版＝Xcodeで実機に入れた版」と運用で定義する。**

- `main`へ入れるのはMacの`scripts/xcode-release.sh`だけ。`develop`の先端をXcodeで開き、実機へ
  入れたあと実機で確認してSSHに`release`と入力すると、develop→mainのリリースPRを**ビルドしたコミットを指定して**マージする
  （`gh pr merge --merge --match-head-commit <SHA>`）。その間に`develop`が進んでいればマージは
  失敗し、ビルドしていない版が`main`へ入ることは無い
- **順序は「バンプPRを`develop`へマージ→バンプ済みの先頭をXcodeでビルド→最後に`main`へマージ」**
  （#3495）。バージョンを確定させてからビルドするので、実機に入る版が最終版になり、`main`への
  マージとビルドの時点もずれない。ビルドとマージを同時に走らせる案は、GitHub Actionsのmacosランナーが
  署名なしのシミュレータ向けまでしか作れず実機へ入れられないため採らない。`MARKETING_VERSION`と
  `version.json`の同期、`xcode-release.sh`がバンプ済みか確認して止まること、マージ後のタグ付けは
  aide-ios側の変更（issue-deckでは実施しない）。バンプの起動は、画面に「リリースする」を出さない
  ため`gh workflow run release-develop-to-main.yml --repo guchi-apps/aide-ios`（またはActions画面）で行い、
  ブランチ画面の説明文にも書いてある。バンプが要るのは`main`へ入れるたびに1回で、バンプ後に
  `develop`へ入った変更も同じ版番号でビルドされる
- ブランチ画面は、[src/lib/device-build-repos.ts](../../src/lib/device-build-repos.ts)に載った
  リポジトリだけ表示を変える。`main`の先頭（`/api/branch-flow`の同じGraphQLに相乗りで取る）を
  「実機に入っている版」として出し、「本番未反映」「本番反映」を「実機未反映」「実機反映（Xcode）」
  へ置き換え、**`main`へのマージボタンと「リリースする」を出さない**（画面からマージすると、
  ビルドしていない版が実機に入ったように記録されるため）。代わりにMacで打つコマンドと
  ビルド対象の`develop`の先頭を出す。接続確認、キーチェーン解除、最新の`develop`への更新、
  実機確認後の`release`入力までを順番に案内する。Mac側のビルド・接続・実機確認の状態は
  GitHubからは取れないため、IssueDeckで成功扱いにせず、画面で手動確認の手順として示す
- **採らなかった案。** 画面に「実機に入れた」ボタンを置いてDBへ記録する案は、GitHub上の事実と
  別の正ができるため採らなかった。移動するgitタグで表す案は、`main`とタグの2つを見比べる必要が
  残るため採らなかった

### 「リリース」画面（スマホ）にも同じ案内を出す（#3579）

ブランチ画面だけでなく、リポジトリ別一覧の左上のリポジトリアイコンから開く「リリース」画面
（`MobileReleaseSheet`・`ReleaseProgress`）にも`aide-ios`向けの案内を出す。文言・コマンドは
[`components/dashboard/device-build-instructions.tsx`](../../src/components/dashboard/device-build-instructions.tsx)
へ切り出し、ブランチ画面・リリース画面の両方がこれを参照する（1箇所を直せば両方に効く）。

- **`release_pending`段（バンプPRがdevelopへ入った後、develop→mainのPRがまだ無い状態）は、
  `aide-ios`では自動では進まない定常状態。** `release-develop-to-main.yml`は
  `workflow_dispatch`だけで`push`トリガーを持たず、develop→mainのPRは`xcode-release.sh`が
  実機確認後に作成・マージを一度に行う。そのため`ReleaseProgress`はこの段を「PR作成中」の
  スピナーではなく「Macでのビルド待ち」という注記に差し替え、`useReleaseStatus`のポーリングも
  この段を進行中とみなさない（`isDeviceBuild`を渡す）
- **シートを開くリポジトリアイコン（`mobile-repo-issues-screen.tsx`。#6446まではロケットボタン）の
  状況の印も同じ理由で直す。**
  `summarizeReleaseButtonStatus`は素の`release_pending`を`progressing`（回転アニメーション）に
  畳むため、`isDeviceBuild`を渡して`idle`へ落とす。`release-pending-merges/route.ts`
  （通知・他画面のバッジの元）は元々この段を`releasePending: false`で除外しており、影響しない
- **develop→mainのPRが実際に開いている間（`release_pr_open`）も、「タップしてmainへマージ」の
  導線は出さない。** 参照リンクと、Macのスクリプトがマージする旨の注記だけにする
- **リリースworkflowの手動起動ボタン（「リリースworkflowを起動」）も出さない。** ブランチ画面と
  同じ理由で、バンプは`gh workflow run release-develop-to-main.yml --repo guchi-apps/aide-ios`
  で行う運用のまま

### WebViewでネイティブアプリを包むリポジトリ（`guchi-apps/myroom`。#3579）

`myroom`のkurashio iOSアプリ（`ios/`、myroom #526・#528・PR #529）は`aide-ios`と違い、`main`
へのマージ（Web側の変更）は`deploy.yml`がそのまま本番へ反映する。`ios/`やアプリアイコンを
変えたときだけ、Mac miniでXcodeを開いて実機へ入れ直す必要がある。

- 対象リポジトリと手順は
  [`lib/webview-ios-repos.ts`](../../src/lib/webview-ios-repos.ts)に固定リストで持つ
  （`device-build-repos.ts`と同じ判断。単に`ios/`フォルダがあるだけの対象外リポジトリを
  誤って拾わないため）
- **iOSアプリのリポジトリを足すときに触る場所**（#5982）: このリスト（配布状況・手動配布・失敗の自動起票・
  リリース通知）、`lib/ios-extensions.ts`の`IOS_EXTENSION_REPOSITORY_NAMES`（拡張の一覧）、
  `lib/release-verification-config.ts`の`macBuildCheck`・`macScriptDistributed`（リリース検証のMacビルド）、
  `scripts/ios-precheck.conf`（事前検証）。画面のテストには「iOSの無いリポジトリ」の例を使うものがあるため、
  足したリポジトリが例になっていないかを`pnpm test`で確かめる
- **Web側の変更か`ios/`側の変更かは自動判定しない。** `ReleaseStatus`には変更ファイルの情報が
  無く、判定にはGitHub compare APIの追加呼び出しが要る（1回の取得で既に7〜8回消費している）。
  「Webだけ更新（再ビルド不要）」と「アプリ本体の入れ直し（Xcode操作が要る）」の2種類の手順を
  並べて示し、どちらに当たるかは利用者が判断する
- リリース画面には`aide-ios`と違って通常どおりの進捗（バンプPR→develop反映→mainへマージ→
  本番デプロイ）を出したうえで、上記の案内を追加で表示する。`main`へのマージ自体は画面から
  行ってよい（Web側は正しく反映されるため、`aide-ios`のような抑止はしない）

### kurashioのiOS変更判定・TestFlight配布結果の表示（#3626）

kurashioとyoteiflow（yoteiflow#961・#3737。kurashioと同じ契約）は`ios-testflight.yml`（ワークフロー名`iOS TestFlight`、kurashio#591）が、リリースごとにiOS更新の
要否を判定し、必要なら署名・ビルド・アップロード・処理待ち・内部グループ配布を実行する。リリース画面
（`MobileReleaseSheet`）の「iOS配布（TestFlight）の結果」欄がそれを**Webのデプロイとは別に**表示する。

- 取得は`GET /api/repositories/ios-testflight`（`webview-ios-repos.ts`の対象だけ）。直近3件のrun、各runの
  ジョブ・ステップ、判定ジョブの注釈（`::notice::`の文面＝更新要否・スキップ理由）、配布済みの印のタグ
  `ios-testflight/<ビルド番号>`の最大値を返す。**ワークフローが無いリポジトリでは欄ごと出さない**
- 段階（変更判定・署名・ビルド・アップロード・処理待ち・内部グループ配布）は、**ジョブ・ステップの名前に
  含まれる語（日英）で推定する**（`lib/ios-testflight-status.ts`）。ワークフローの構成は向こうが決めるため、
  当たらない段階は「—」（不明）で、成功と偽らない。ステップ名を変えるときはここの正規表現も見る
- 更新不要でビルドを作らなかったrunは「iOS更新は不要と判定」と表示し、失敗と区別する
- **未完了のrunは「判定中」と「配布中」を分ける**（#5980）。判定より後の段階がすべて不明かスキップの間は
  判定中（`isIosDistributionJudging`）。署名ジョブは判定の完了までジョブ一覧に現れず、ジョブ名
  「署名・ビルド・アップロード」は作成直後から`upload`段階の`pending`になる
- **ステップサマリー（`$GITHUB_STEP_SUMMARY`）はGitHub REST APIで取れない**ため本文は出さず、runへのリンクで
  代える。スキップ理由を画面に出したいときは、判定ジョブが`::notice::`で理由を出力する
- **失敗したまま止まったiOS配布は、issue-deckが巡回して`[iOS配布失敗]`Issueとして起票する**（#3745。起票のみで自動修正はしない）。仕様は[auto-repair.md](auto-repair.md)「iOS配布の失敗も同じ形で起票する」

### ブランチ画面のリリース束からiOS配布を起動・確認する（#3644）

ブランチ画面の、mainへマージ済みのリリース束（`webview-ios-repos.ts`のリポジトリのみ）に「iOS配布」欄を出す
（`ios-release-group-panel.tsx`）。**Webの本番デプロイとは別の行**で、iOSの成否をWebに混ぜない。

- **自動起動（kurashio・yoteiflowの`ios-testflight-trigger.yml`）は残す。** 画面の「iOSへ配布」は自動で走らなかった場合・
  失敗した場合の手動起動で、`ios-testflight.yml`を`--ref main`＋`inputs.sha`で`workflow_dispatch`する
- **配布済み・ビルド番号はタグから引く。** runの`head_sha`は起動時のmain先端で束のコミットと一致しないため、
  `ios-testflight/<N>`タグが指すコミットと束のmergeコミットを照合する（`deliveredBuildForSha`）。古い束にも効く
- **起動できるのは「mergeコミット＝いまのmain先端」の束だけ。** それ以外はrunと束を対応づけられないので操作しない
  （任意の束から起動するには、kurashio側の`run-name`にSHAを入れる必要がある）
- `POST /api/repositories/ios-testflight`は対象SHAをクライアントから受け取らず、リリースPR番号から引く。
  マージ済み・main先端・Webデプロイ成功（`deploy.yml`の`head_sha`一致のrun）・未配布・実行中なし
  （`checkIosDispatchable`）をサーバーで確かめ、満たさなければ409。dispatchはrun IDを返さないため、
  同一リポジトリへの60秒以内の再POSTも弾く
- **更新不要と判定された版は「手動で配布」で判定を飛ばして配布できる**（#3840）。`POST`に`force: true`を付けると
  `workflow_dispatch`の`inputs.force="true"`を渡す。**各アプリの`ios-testflight.yml`が`force`入力を宣言している
  必要があり**（未宣言だとGitHubが422）、その場合は`force_unsupported`（409）を返して画面が「未対応」と案内する。
  サーバーはその版のrunが完了・成功（更新不要で終わった）ときだけ受け付ける（`force_not_needed`）。
  ワークフロー側は`force`が真ならdetectで`needed=true`として扱う
  **手動配布のrunが失敗すると「再実行」はforceを付けないので、再び更新不要で終わる。** その場合は失敗の原因を直したうえで、
  更新不要に戻った欄の「手動で配布」からやり直す（runの入力は一覧APIから見えず、失敗runがforceだったかは判別できない）
- 「iOS変更の判定結果」は起動前には出せない（判定はworkflow内のdetectジョブで、`::notice::`も出していない）。
  ダイアログでは「起動後に判定」と明示し、更新不要は`judgeIosRun`の`skipped`で「iOS更新不要」と出す（失敗にしない）

### 新方式の「公開」カードにもiOS配布の状況を出す（#5960）

先頭の要約（`IosReleaseGroupPanel variant="summary"`、#4907）は旧方式の「次のリリース」カードにあり、新方式の
公開フローを使うリポジトリではそのカードごと描画されない。そのため`PublishRepositoryScreen`の`iosStatus`へ
同じ要約を渡し、公開完了・公開前は前回の結果の下、進行中は「公開するPR」の上に出す。対象の版は最新の
マージ済みの束（mainへ入る前は直前の版）。Webの公開の成否とは混ぜず、工程バーには足さない。

公開直後はiOS配布の実行がまだ無いので、この欄だけは`pollWhileWaiting`でWebの反映待ち・未配布の間も
60秒ごとに取り直す（実行が見えれば10秒間隔）。

### 自動化（Mac miniでの実行代行）は調査のみで見送り（#3579）

VPS・サブPCへはTailscale SSH経由の代行実行基盤があるが（`71.manual-step`の代行実行）、
**Mac miniには同等の基盤が無い。** 実機ビルド・インストール・実機確認はMac mini上での
対話的な操作（`xcrun devicectl`・Xcode・実機での目視確認）を含み、安全な実行経路と実行結果の
取得を新たに設計する必要があるため、本Issueでは自動化を実装せず、正確な手動手順の表示までに
留める。自動化が必要になった場合は、Mac miniの代行実行基盤の設計を扱う別Issueとする。

## 自動マージされないことの担保

バージョンbump用PR（`release/v*` → `develop`）・develop→mainのPR（`release-main/v*` → `main`）は
いずれも、ブランチ名が`issue-<番号>`の命名規約に従わないため、`claude-review-develop.yml`の
`auto-merge`ジョブが対応Issue番号を特定できず自動マージをスキップする（既存の仕組みがそのまま
効くため、本Phaseで新たなガードは追加していない）。develop→mainのPRについてはそもそも
`claude-review-develop.yml`が`develop`向けPRしか対象にしないため関与しない。

## 失敗時の通知（#727）

`claude-issue-dispatch.yml`のnotify-failure、`claude-review-develop.yml`の
claude-review-fallback/auto-merge-fallback、`claude-conflict-resolve.yml`のフォールバック通知と
同じ考え方で、`release`ジョブ専用の`notify-failure`ジョブを持つ。`release`ジョブが状態判定・
バージョン判定・バンプPR作成・develop→mainのPR作成のどのステップで失敗しても
（`if: always() && needs.release.result == 'failure'`）起動し、進捗が`Develop`・`Release`に
あるissue（`release`ジョブの「リリース対象issueの一覧を取得する」ステップとは独立に
このジョブでも問い合わせる。どのステップで落ちてもissueを特定できるようにするため）へ実行ログ
URL付きの警告コメントを投稿し、`00.check-user`を付与する。直近のコメントに同一run URLが既に
含まれる場合は重複通知しない（他ワークフローと同じdedupパターン）。対象issueが1件も無い場合
（issue-deckへ疎通できない場合を含む）は通知できず、Actionsの実行ログでしか気づけない制約が残る。
**対象の特定はissue-deckの進捗問い合わせAPI（`GET /api/progress`）に依存する**（#991 Phase 5で
ラベル検索から置き換えた）。

## mainへマージしてもデプロイが起動しないことがある（#2703）

**GitHubはmainへのマージに対してワークフローを1件も作らないことがある。**
`guchi-apps/myroom`のv4.8.0では、リリースPR #312（`release-main/v4.8.0` → `main`）を
issue-deckがマージしたのに`deploy.yml`（Deploy to Production）が**1件も起動せず**、本番が
約20分間v4.7.0のまま残った（guchi-apps/myroom#315）。

- マージコミット`db53cd2`のcheck-suiteは**0件**（正常時はマージの2〜5秒後に2件作られる）
- `push`だけでなく、`issue-labels.yml`が購読している`pull_request(closed)`も同時に起動していない
- 発生頻度は実測で**mainへのマージ55件中1件（約2%）**

つまり落ちていたのはワークフローの定義ではなく**イベントの配送**で、`on:`の書き方では直せない
（設定できるのは「届いたイベントにどう反応するか」だけ）。`deploy-retry.yml`
（`reusable-deploy-retry.yml`）も、*起動したデプロイが失敗したとき*の再実行なのでこの状態には
効かない。

### 直せるのはマージした側だけ

マージした主体（issue-deck）だけが**マージコミットのSHAを知っている**。イベントの配送に依存せず
ポーリングで「このコミットに対する`deploy.yml`の実行が作られたか」を確かめられるのはここだけで、
だから唯一「即時に」直せる。仕組みは次のとおり。

1. `POST /api/issues/pull-request-merge`が**mainへのマージ**を成功させた時点で、
   `DeployLaunchWatch`へ1行置く（リポジトリ・PR番号・マージコミットのSHA・マージ時刻）。
   **リクエストの中では待たない**——ブラウザを握り続けることになり、本番の再起動
   （PM2の`max_memory_restart`・#2331）でその待ちごと消える
2. サブPCのpollerが1巡（30秒）ごとに`POST /api/repositories/deploy-launch-sweep`を呼び、
   `deploy.yml`の直近の実行を引いて照合する。**この巡回だけは間隔で間引かない**（遅れが
   そのまま本番が古いままの時間になる）。見張っている行が無ければGitHubを1回も叩かない
3. 猶予（`DEPLOY_LAUNCH_GRACE_SECONDS`・既定90秒・0で無効）を過ぎても実行が無ければ、
   issue-deckが`deploy.yml`を起動し直し、マージ済みPRへコメントを残してPush通知を鳴らす

照合は次のどれかを満たせば「出している」と見なす。

- 実行の`head_sha`がマージコミットと一致する（mainへのpushで起動した本来の実行）
- 実行の`head_commit.tree_id`がマージコミットのtreeと一致する（**手動デプロイが別のrefから
  起動されていた場合**。SHAは一致しないが中身は同じ）。この取得は起動し直す直前にだけ行う
- mainブランチで、マージより後に作られた実行がある（後続のマージ・手動デプロイがmain先端を
  出しており、そこにこのマージも含まれている）

### 起動し直すときは必ず`--ref main`

**リリースブランチのrefから起動してはいけない。** `deploy.yml`の`tag`ジョブが`v<version>`を
**main上に無いコミットへ付けてしまい**、以後mainから起動したデプロイがタグ検証で必ず失敗する
（guchi-apps/myroom#315で実際に起きた）。issue-deck側の起動は`dispatchDeployWorkflow`
（`ref: "main"`固定）を通す。手で起動する場合も
`gh workflow run deploy.yml --repo <owner>/<repo> --ref main`にする。

### 直せない範囲

- **GitHubの画面から直接マージした場合は見張りが立たない。** 見張りを置けるのはマージコミットの
  SHAを知っている側だけで、issue-deckを経由しないマージはそれを知らない。この場合は従来どおり、
  デプロイ失敗の巡回（#2236）とブランチ画面の表示（`resolveDeployState`）で拾う
- **`deploy.yml`に`workflow_dispatch`を書いていないリポジトリでは起動し直せない**
  （`guchi-apps/portfolio`）。dispatchが422で落ちた時点で見張りを`unsupported`として畳み、
  鳴らさない（押し直しても直らないため）

実装は[`src/lib/deploy-launch.ts`](../../src/lib/deploy-launch.ts)（判定）と
[`src/lib/github/deploy-launch-sweep-run.ts`](../../src/lib/github/deploy-launch-sweep-run.ts)（IO）。

## 本番デプロイ復旧PRは「マージ差分だけ」を適用する（#4005）

画面の本番デプロイ復旧（`src/lib/github/deploy-recovery-api.ts`）は、選択したdevelop向けPRを
main起点の`deploy-recovery/*`ブランチへ取り込む。**`merges`APIは使わない**——マージコミットを渡すと
祖先の未選択変更ごと入るため。代わりにGit Data APIで次を行う。

1. 各PRのマージコミットの**第1親→マージコミットの差分**（ファイル単位のblob）だけを、ブランチへ
   コミットとして積む。ブランチ上のblobが差分の起点と食い違うファイルは、未選択のdevelop変更に
   依存しているため**競合として止め**、理由（ファイル名）を返す。`package.json`・ロックファイルが
   該当するときは、依存を安全に分離できない旨と、候補を加えるか出し直すかを案内する
2. `package.json`のversionを、**既存タグと重ならない次のパッチ版**へ上げる（タグは作らず動かさない）
3. mainとの最終差分が「選択PRが触れたファイル＋`package.json`」だけであることを検証し、外れれば
   PRを作らずブランチを消す

**マージ後の整合**: mainのversionがdevelopより上がるため、通常リリースの状態判定（main版 != develop版
＝バンプ済み）が誤作動する。復旧PRのマージ後、リリース前に**developのversionをmainと同じか上へ揃える**
こと（復旧PR本文にも書く。自動化は未対応）。

## 復旧系列に限り、main向け復旧PRを自動マージする（#4006）

「AIに修正を依頼」（#3998）の開始時に、開始者が「mainへのマージまで自動で進める」（`scope=fix_until_main`）
を選んだ系列だけが、修正PRのdevelopマージ後に`awaiting_main_merge`へ進み、次を行う。これが
「main反映は人が行う」の唯一の限定例外で、通常リリースのルールは変えない（ルールの全文は`CLAUDE.md`
「自動マージ不可カテゴリ」）。

1. 修正PRだけをmain起点の復旧PRへ取り込む（`createDeployRecoveryPullRequest`。#4005の差分限定）。
   このとき復旧PRの番号・ブランチ・HEAD・main先端（base）・変更ファイルを系列へ記録する
2. 巡回のたびに、復旧PRの**現在のHEAD**のCI・mainの**現在の先端**・PRの現在の差分を観測し直し、
   `decideRecoveryMainMerge`で判定する（権限は系列の記録だけ。ラベル・PR本文は使わない）
3. 合格したら、停止・期限切れと競合しない条件付き更新で`releasing`へ進めてから、HEADのSHAを添えてマージする

止まる条件（`needs_attention`＋修正Issueへ引き継ぎコメントと`00.check-user`）: 停止・期限切れ・範囲外・
復旧PRの不一致・HEAD変更・main前進・コンフリクト・差分が記録外・CI失敗・人の確認ラベル・別リリースによる置換済み。
マージ後は#4007の追跡（`releasing`→`verifying`→`recovered`）が稼働版の一致まで確かめる。

**マイグレーションの失敗（P3009・P3018）は区分`migration`で扱う**（#5632）。復旧PRはmain起点に修正PRの
差分だけを取り込むため、失敗の記録を解消する`deploy/pre-migrate.sh`が修正PRにもmainにも無いと、
出してもP3009で止まり続ける。系列は復旧PRを作る前にこれを確かめ（`decideMigrationResolver`）、無ければ
`migration_resolver_missing`で止まる。部分適用の恐れがあるとき（`migration_unsafe`）は修正へ進まない。
種類ごとの切り分けと次の一手は[../deploy-recovery-runbook.md](../deploy-recovery-runbook.md)。

## リリース完了系列に限り、リリース候補を本番へ自動マージする（#4480）

リリース候補（`release-main/v*`→main）の全体レビューの指摘・統合検証の失敗から、画面の「修正を自動で続ける」（#4981で旧「リリース完了まで進める」から改名）で
開始する系列（`ReleaseCompletionRun`）。開始者が「本番反映・稼働確認まで」（`scope=until_production`）を選んだ系列
だけが、上の復旧PRと並ぶ**もう1つの限定例外**として、記録した候補1本を本番mainへマージする（ルールの全文は
`CLAUDE.md`「自動マージ不可カテゴリ」）。「チェック通過まで」（`until_ready`）を選んだ系列・系列の外のリリースは
従来どおり人がマージする。

- **追う候補は系列が記録したものだけ。** 起点の候補と、修正系列（`ReleaseFixSeries`）が作り直した後継
  （`successorPrNumber`・`successorHeadSha`）だけに追従する。系列の外で候補が作り直された・閉じられた・HEADが
  動いたときは追わずに`needs_attention`で止める
- **マージ直前に観測し直す。** 候補の現在のHEAD・base・mainの先端・CI・検証記録を取り直し、`decideCompletionMerge`で
  判定する。全体レビュー・統合検証は**強制ありで**`evaluateReleaseMergeGate`を評価し、`ready`のときだけ通す
  （要確認・未実施・旧SHAの結果は通さない。画面の明示確認で通せるのは人だけ）。Mac検証は合格か対象外（設定なし）だけ
- **mainが進んだら止める。** 検証済みの前提（base）が変わっているので、無関係なリリースの先行も含めて自動では
  進めない。候補の作り直しは人が行い、作り直した候補では検証をやり直す
- **止めたときの知らせは候補のPRへ出す**（#5130・#5325）。理由は系列が追っている最新の候補PR（`candidatePrNumber`。
  後継へ移っていればその番号）へコメントし、Push通知（種類は「本番マージ待ち」）を直接鳴らす。**修正Issueへは
  `00.check-user`を付けない**——確認する操作（停止理由・やり直し・取り消し）は候補PRの詳細のパネルにあり、札を
  修正Issueへ付けると「ユーザーの確認待ち」に修正Issueが並んでいた。候補が閉じられて止まったときも、閉じたPRへ
  コメントを残す。#5325より前の停止で修正Issueに付いた札は、系列の押し直し・完了時に従来どおり外す
- マージは条件付き更新で実行権を取ってから、記録したHEADのSHAを添えて行う（GitHubがHEAD不一致を409で弾く）。
  マージ後は`recordDeployLaunchWatch`で起動漏れを見張り、#4007と同じ`decideDeployRecoveryRelease`でdeployと
  稼働SHAを確かめて完了にする

## リリース起動確認でPRごとのレビューを出す（#4245）

リリースworkflowの起動確認（PC・スマホ共通の`ReleaseChangeList`）は、「今回反映する内容」の各PR行に、PR作成時に
本文へ記録された`## 検証結果`の判定（自動レビュー・機械的リスク・判定時点の鮮度）を出す。本番マージ確認の
「コードレビュー」（`PullRequestMergeReview`）と同じ語彙・同じ`VerdictText`を使う。**表示専用で、起動の可否は変えない。**

- 本文は`GET /api/repositories/release/changes`が取る。`base=develop`のclosed PR一覧（1回・ETag）から引き、足りない
  PRだけ`fetchPullRequest`で補う（上限20件）。取れなかったPRは**「記録なし」ではなく「取得不可」**として出す
- バージョンバンプPRはレビューの対象ではないので判定を出さず、内訳の分母にも入れない（`tallyChangeReviews`を再利用）

## リリース候補の作り直しの操作履歴を残す（#4359）

「自動で作り直しました」というコメントだけでは、手動の追加承認があったのか、関連修正だけで自動に進んだのかが分からなかった（#4345）。
作り直しの操作ごとに追記専用の記録`ReleaseRebuildEvent`を残し、ブランチ画面・スマホのリリースシートの
「リリース候補の作り直しの履歴」（`ReleaseRebuildHistoryPanel`）が読む。**取得はDBだけ**でGitHub APIは叩かない。

- **種別**: `approval`（手動の追加承認）・`decision_waiting`（判断待ち）・`rebuild_started`・`rebuild_failed`・`successor_created`・`stopped`・`superseded`（元候補の取消・置換）
- **契機（`trigger`）**: `manual`・`resume`・`fix_series_related`（関連修正のみの自動）・`fix_series_after_approval`（手動承認を根拠にした自動。承認イベントのidを`payload.approvalEventId`へ持つ）・`sweep`・`workflow`
- **承認範囲は承認時点のものを保持する。** 承認できるのは判断待ちにした時点で示したPR（`decision_waiting`の`pendingPrs`）と修正PRだけで、承認の操作までに入ったPRは承認済みにならない。判断待ちの範囲を記録していない既存の待ちは、承認時点の候補全体を範囲にし、その旨を理由に残す
- **重複は`dedupeKey`のユニーク制約で1件に絞る**（二重クリック・巡回の重なり・再起動後の再実行）。承認は`status: awaiting_decision`の条件付き更新で、同時の承認・巡回に負けた側は何も書き換えない
- **記録が無い履歴は「操作経路不明」と出す。** 後継候補だけが残る既存の修正系列は、画面側で合成して補い、承認や操作者を推測しない
- 後継候補は、修正系列の巡回と、リリース準備の完了報告（`notify-prepared`）で観測して記録する
- 記録の失敗は本処理を止めない。理由は機密除去してから保存する

## 正式版から独立したリリース候補（#4495）

正式版を上げる前にリリース候補を固定し、レビュー・統合検証・修正を同じ論理候補の中で繰り返す（親: #4494）。
旧方式（`release-main/vX.Y.Z`）は版を上げてから候補を作り、作り直すたびにバンプの取り消しと再生成が伴っていた。
新方式では版は公開準備（#4496）で確定し、候補の作成・修正では正式版・公開タグ・公開用の更新履歴を作らない。

### 候補とrevision

| 記録 | 何を持つか |
| --- | --- |
| `ReleaseCandidate` | リポジトリ内の候補番号（`RC-<番号>`）・段階（`phase`）・固定したdevelopのSHAと対象PR・固定範囲外から承認したPR・現在のrevision |
| `ReleaseCandidateRevision` | 作成・関連修正の取り込み・移行ごとの1行。要求キー・前提にした直前のhead・足したPR・適用後のPR番号とbase/head・失敗理由 |

- ブランチは`release-rc/<番号>`（版を入れない）。判定は`src/lib/release-branch.ts`に1か所にまとめ、`release-main/`を直書きしない。
  検証・マージゲート・修正系列・完了系列・本番PR詳細は旧方式と新方式の両方を対象にし、凍結ブランチを閉じて消す旧方式の作り直し（#3014）だけが旧方式に限る
- **revisionは同じブランチへ早送りで積む。** 物理PRは原則変わらず、headが変わるので既存の検証記録（PR番号＋base/head SHA）がそのまま「旧revisionの結果は現在の合格にしない」を満たす。PRを作り直した場合もrevisionの`prNumber`で追える
- 初回は「headが固定したdevelopのSHAそのもの」、2回目以降は「直前のheadから早送り」のときだけ適用する（`decideRcReport`）。版上げ・範囲外のコミット・履歴の書き換えはここで弾く
- 候補PRは版を上げる前なので`version-tag-check`が必ず赤になる。**マージ防止としてそのまま残し**、PRはdraftで作る（公開準備で解消する。下の「公開準備（正式バンプ。#4496）」）

### 状態

画面・APIに出す状態は12種（作成中・検証待ち・検証中・要修正・修正中・公開準備可能・公開準備中・本番承認待ち・本番反映中・稼働確認中・完了・中止）。
**記録するのは段階（`creating`・`review`・`preparing`以降）だけ**で、`review`の間の5つは現在revisionの検証結果と未完了の更新から`deriveRcStatus`が導く（記録と実データを食い違わせないため）。

- 合否は`evaluateReleaseMergeGate`（強制あり）を、候補PRの現在のbase/headで評価する。旧revisionの合格・遅れて届いた結果・`unverifiedScope`付きの合格は公開準備可能にしない
- 候補ブランチのheadが記録したrevisionのheadと違う（記録に無いpush）ときは合格にせず、理由を出す
- 段階の遷移表は`canTransitionRcPhase`。mainへのマージ以降は取り消せない

### 冪等性・再起動・取消

- 作成・取り込み・移行は画面が生成する**要求キー**で冪等にする（候補・revisionの`requestKey`のユニーク制約）。二重押し・再送は既存を返す
- 同じリポジトリの候補は`activeKey`で1本、同じ候補への更新は`pendingKey`で1本
- workflowの報告（`POST /api/dispatch/release-rc`）は要求キーと結果の種別しか信じず、候補ブランチをGitHubから取り直して照合する。**報告が届かなくても、画面の読み込み（`GET /api/repositories/release/rc`）で同じ照合をして取り込む**。2時間結果が無ければ`expired`にしてやり直せるようにする
- **候補の先端はPRのheadではなく候補ブランチのrefから読む**（#4895）。PRのheadはpushから数十秒遅れて反映されるため、報告を受けた時点でPRのheadがまだ直前のままだと「候補ブランチが更新されていません」で失敗にしてしまい、ブランチだけが進んで記録が取り残されていた（morrowのRC-2）。未更新は報告が届いた後でも失敗にせず待ち、届かなければ期限で失効させる。以前この理由で失敗扱いにした版は、workflowが適用を報告していて（`runUrl`あり）候補ブランチが直前のheadから早送りで進み、後から別の版が積まれていない場合に限り、その先端で取り込み直す（`decideRcLaggedAdoption`）
- **取消はmainへのマージ前ならいつでも画面から押せる**（`canShowRcCancel`は`canCancelRc`と同じ判定。#5323）。取り込むPRの追加は`review`段階だけ、「今回リリースする変更」の「＋ 取り込むPRを追加」（`RcImportPanel`）から行う。取り込み済みPRを外す・公開準備以降に変える場合は、取り消して新しい候補を作る（候補ブランチは早送りでしか積まない）
- **取消の入口はPR詳細のほかに2か所ある**（#5331）。ブランチ画面の「次のリリース」カードの「その他の操作」（`ReleaseJourneyCancel`。宛先は`ReleaseJourney.cancelTarget`で、`ReleaseRcFacts.candidateId`から作る。**候補PRがまだ無い作成中のときだけ出す**。PRがある間はカードを開いたPR詳細に同じ操作があるため一覧には出さない。#5522）と、リリース開始の案内（`ReleaseBlockNotice`。PC・モバイルシート共通）の進行中表示。どちらも`requestReleaseCandidateCancel`（`expectedPhase`付き）を使う。**取消後に遅れて走ったworkflowが候補ブランチ・PRを作った場合**は、その報告（`recordRcReport`）で候補が`cancelled`かつrevisionが`expired`のとき、開いたPRへ理由をコメントして閉じる（報告が届かない場合は閉じない。巡回での全件照合はしない）
- 更新に失敗しても`currentRevision`は進めない。元のrevision・選択・承認は残る。取消は段階を`cancelled`にし、候補PRは理由を書いて閉じる（ブランチと記録は残す）

### 取り込みの承認範囲

修正PRはdevelopとコンフリクトしても自動解消しない（#5865。[auto-repair.md](auto-repair.md)「リリース候補の修正PRは自動解消しない」）。

関連修正（その候補の修正系列#4317の修正PR）だけは承認なしで取り込める。それ以外は、要求で明示的に承認した番号に限り、承認者・時刻を`approvedExtraPrs`へ記録して取り込む（`decideRcImport`）。依存PRを自動で足さない。PRごとの検証は既存の`checkRebuildPullRequest`を使う。

### 旧方式との共存と移行

- 開いている`release-main/v*`の候補は**閉じず、バンプも取り消さない**。その間は新方式の候補を作らない（`legacy_open`）
- 本番PR詳細に「旧方式の候補」と出し、このまま旧方式で完了させるか「新方式へ移行」を選べる。移行は、候補の先端が`vX.Y.Zをリリースする。`の1コミットのときだけ、その親（版を上げる前の固定点）から新しい候補を作り、作れた後にだけ旧PRを閉じる。作り直し・履歴修復で積まれた候補は固定点を推測しないので移行できない
- 移行した場合、developには旧方式のバンプが残る。公開準備は版ファイルを**公開済みのmainの内容へ戻してから**書き換えるので、版は整合する。旧バンプが更新履歴ファイルへ足した内容は、その版の文面としてlifecycleが作り直す

### 公開準備へ渡す契約

`buildRcFinalizeContract`は現在revisionが公開準備可能のときだけ、候補ID・候補番号・revision・PR番号・base/head・固定したdevelopのSHA・含めるPR番号を返す。公開準備はこれを固定の入力として扱い、developの最新を取り込まない。

### workflowの候補モード（`candidate-request`）

`reusable-release-develop-to-main.yml`は`candidate-request`入力（手動起動のみ）を受け取ると、旧方式の処理（バンプ・`release-main/v*`）を一切行わず、次だけを行う。結果は最後のステップが要求キーと種別だけを`POST /api/dispatch/release-rc`へ報告する（旧方式の`notify-failure`は動かさない）。

- `mode=create`: 固定SHA（developの祖先であること）をそのまま`release-rc/<番号>`としてpushし、main向けの**draft PR**を作る。既にブランチがあれば同じ内容のときだけ受け付け、書き換えない（再実行で同じ結果）
- `mode=import`: 候補ブランチの先端が要求の前提（直前revisionのhead）と一致するときだけ、選んだPRを当てて早送りでpushする。当てる処理は旧方式の選択的作り直しと**同じ関数`apply_selection`**（#4335の`cherry-pick -m 1`・範囲外ファイルの検査・#4452の履歴修復）で、取り込み用の別ループは作らない。force pushはしないので、途中で候補が動いていればpushが拒否される
- 新方式の候補PRが開いている間は、schedule・push・手動起動の旧方式の処理（バンプPR・`release-main/v*`の作成）をしない。開いている旧方式の候補がある間は、issue-deckが新方式の候補を作らない。どちらか一方だけが進む

**状態判定の`run`ブロックはActionsを回さずに確かめられる。** 再利用ワークフローは配布先のチェックアウトで動くため`.github/scripts/`の共通スクリプトを読めず、処理はinlineのbashに置いてある（同じ処理を2経路で使うときは、同じ`run`の中でbash関数に切り出す）。YAMLから`id: state`の`run`を取り出し、`gh`をPATH上のスタブに差し替えて、bareのoriginとcloneで作ったgitサンドボックスで実行すると、分岐ごとのpush先のSHAと`GITHUB_OUTPUT`を確認できる（#4495で作成・取り込み・古い前提の拒否・旧方式の回帰をこの方法で確かめた）

### 修正系列・完了系列との接続

- 修正系列（#4317）は、候補が新方式なら作り直し（`requestSelectiveRebuild`）の代わりに`requestRcImport`で同じ候補へ修正PRを取り込む。要求キーは系列と前提headと確保の時刻から決める（`rcFixSeriesRequestKey`）ので、巡回の重なり・再起動で二重に依頼しない。取り込みが適用されたら、そのrevisionのPR・SHAを「後継」として再検証へ進め、失敗・失効なら理由付きで止める（候補と元のrevisionは残る）
  - 止める理由には、止まった段階（取り込みの依頼に失敗／revisionが`failed`／`expired`）と、依頼の失敗コード・revisionの失敗理由を入れる（`rcImportFailureReason`。#4895）。取り込みで止めた系列は巡回が見続け、その取り込みのrevisionが後から適用されたら再検証中へ戻して確認待ちを解く
  - 画面の「修正を入れて作り直す」は、新方式の候補では旧方式（`release-main/v…`）の文面を出さず「再取り込み・再確認」（`POST /api/repositories/release/rc` action=`recover`、`recoverRcFixSeries`）を出す。記録を候補ブランチと照合し直し、適用済みなら再検証へ戻し、候補ブランチが系列の起点のままなら取り込みを依頼し直せる状態へ戻す（確保の時刻が変わるので要求キーも変わり、失敗した前回の版と取り違えない）。記録に無い変更で進んでいるものは推測で取り込まず、候補の取消・作り直しを案内する
- リリース完了系列（#4480）は、同じPR番号でもheadが進んだ後継を追い、取り込み中（`rebuilding`）にheadが動いても止めずに待つ。後継へ進む更新はheadも条件にして二重に進めない
- 内部確認（#4410/#4478）・次世代の起案・本番マージ・deploy追跡は既存のまま使う。新しいレビュー・復旧のループは作っていない

### callerの対応世代と段階展開

世代を表す専用の印は無いので、`rebuild_selection`（#4335）と同じく**developのcallerに`candidate_request`のinputと`candidate-request:`の受け渡しがあるか**で判定する（`parseRcCallerSupport`）。未対応・読めないときは理由付きで「旧方式で動作中」と出し、作成・移行の要求は`caller_unsupported`で断る。

**未有効化の候補機能を、利用可能な新機能として更新案内へ載せない**（#4551）。生成済み案内が実態と食い違った場合は、develop向けの訂正PRでリリースノートと画面内更新履歴を揃え、生成済み文面の訂正理由をIssueに残す。リリース候補を作り直す際も未有効化の説明を維持する。

**callerの有効化は公開準備（#4496。reusable側・サーバー側は実装済み）をcallerへ配線してから行う。** 新方式の候補が開いている間は旧方式のリリースが止まるため、版を確定して公開する経路が無いうちに有効化すると、移行した候補を公開できなくなる。reusable側の候補モードは任意入力なので、callerを変えない限り配布先・issue-deck自身の挙動は変わらない。

段階展開の手順（#4496の後。callerには`candidate_request`に加えて`finalize_request`のinputと`finalize-request:`の受け渡しも足す）:

1. issue-deck自身のcaller（`.github/workflows/release-develop-to-main.yml`）へ`candidate_request`のinputと`candidate-request:`の受け渡しを足し、作成・取り込み・取消・旧方式の移行・公開までを確認する
   - **配線済み（#4567）**: issue-deck自身のcallerには`candidate_request`・`finalize_request`の両inputと`candidate-request:`・`finalize-request:`の受け渡しがある（push・schedule起動では空文字）。通しの確認（作成→取り込み→公開準備→最終CI→本番承認→mainマージ→deploy→稼働版→同期PR、公開前の再試行で版が増えないこと）は実リリースを伴うため、人が実施する
2. `develop`→`main`のリリースを通し、画面の「新しいタグを切って配る」でタグを切る
3. 対応させるリポジトリのcallerへ`candidate_request`のinputと受け渡しを足すPRを、リポジトリごとに出す（一括で配らない）
4. 戻すとき（復帰）は、そのリポジトリのcallerから`candidate_request`を外す。判定が未対応へ戻り、以後は旧方式で動く。作成済みの候補の記録は残り、開いている候補PRは画面から取り消してから旧方式のリリースを起動する

### 通常の開始操作の接続と、リポジトリごとの展開状況（#4604）

ブランチ画面・スマホのリリースシート・一括の開始操作は、**起動の直前にサーバーで開始方式を取り直し**（`GET /api/repositories/release/start-mode`、判定は`src/lib/release-start-mode.ts`）、次のように振り分ける（入口は`requestReleaseStart`〈`src/lib/release-request.ts`〉に1本化）。

| 開始方式 | 条件 | 個別・スマホ | 一括 |
| --- | --- | --- | --- |
| 新方式（`candidate`） | callerが`candidate_request`と`finalize_request`の**両方**に対応 | 「候補を作成して検証」＝`POST /release/rc` create（版は上げない） | 候補を作成 |
| 未対応（`legacy`） | どちらかに未対応 | **起動しない**（更新が要るcallerと参照タグを表示） | 起動しない（理由を表示） |
| 判定不能（`unknown`） | callerを読めない・取得失敗 | 押せない（理由を表示） | 起動しない |

**通常開始は新方式を既定とし、旧方式へは落とさない**（#4623）。唯一の例外は本番デプロイ失敗中の「修正リリース」（`allowFailedDeploy`）で、新方式の候補作成が失敗中デプロイを扱えないため、確認チェックを付けた明示操作に限り旧方式で起動する（`requestReleaseStart`の分岐）。**旧方式の進行中候補は保持**し、画面の「新方式へ移行」で明示移行するか旧方式のまま完了させる（自動削除・二重作成はしない）。

- 候補作成だけ対応で公開準備が未対応のrepoは新方式にしない（候補を作っても公開できなくなるため）
- 要求キー（`requestKey`）は操作ごとに作り、失敗後の再送では同じ値を送る。進行中の候補（`rc_active`）・旧方式の候補（`legacy_open`）はサーバーが拒否し、画面は既存候補の検証・修正・公開準備か「新方式へ移行」へ案内する。定期処理からは候補を作らない（#4599）
- 新規repoの雛形（`src/lib/new-app/scaffold-workflows.ts`）のcallerは、`candidate_request`・`finalize_request`の両方を持つ

**展開状況**（2026-10-17の実測。追跡は#4651。caller更新はリポジトリごとのIssue・PRで行い、一括では配らない）:

証跡は次の段階に分けて記録し、前の段階が済んでいても後の段階を済とは書かない。

- **develop反映**: developのリリースcallerに`candidate-request:`・`finalize-request:`の受け渡しがあり、修正を含む配布タグを参照している
- **公開**: 候補→検証→公開準備→最終検証→公開承認→mainマージ→公開workflowの成功→正式Release。**この欄はworkflowの成功の証拠で、稼働SHAを直接確かめた証拠ではない**
- **同期**: 同期PR（`release-sync/*`）のマージ後、`develop...main`でmainにだけある変更が0
- **同期push**: 修正を含むタグ（v53）を参照した状態で、同期PRのマージによるpushが新規バンプを始めないこと（#4650）
- **候補完了・次の候補**: 候補が`completed`になり、版予約が消費され、次の候補を開始できる

| repo | 参照タグ（develop / main） | caller | 展開Issue | 公開版 | 同期PR | 同期push（#4650） | 候補完了・次の候補 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| issue-deck | ローカル / ローカル | 配線済み（#4567） | — | v8.65.0（#4710） | #4711 | 未確認 | 未確認 |
| kurashio | v53 / v52 | 配線済み | kurashio#792（closed） | v4.43.1 | #796 | 未確認 | 未完了（前の候補が進行中） |
| yoteiflow | v53 / v52 | 配線済み | yoteiflow#1241（closed） | v4.19.0 | #1253 | 未確認 | 未完了（前の候補が進行中） |
| asset-manager | v53 / v52 | 配線済み | asset-manager#748（closed） | v7.15.6 | #752 | 未確認 | 未完了（前の候補が進行中） |
| solitaire | v53 / v53 | 配線済み | solitaire#183（closed） | v1.6.25（#191） | #192 | 済（run 39023769006。判定だけ実行してバンプせず） | 未確認（画面は未確認。下の共通原因により完了できない見込み） |
| car-care | v53 / v52 | 配線済み | car-care#251（closed） | v4.0.22 | #255 | 未確認 | 未完了（前の候補が進行中） |
| stockly | v53 / v52 | 配線済み | stockly#145（closed） | v1.2.16 | #149 | 未確認 | 未完了（前の候補が進行中） |
| work-relay | v53 / v52 | 配線済み | work-relay#296（closed） | v1.17.12 | #300 | 未確認 | 未完了（前の候補が進行中） |
| status-hub | v53 / v52 | 配線済み | status-hub#601（closed） | v0.55.3 | #605 | 未確認 | 未完了（前の候補が進行中） |
| morrow | v53 / v52 | 配線済み | morrow#561（closed） | v3.15.7 | #565 | 未確認 | 未完了（前の候補が進行中） |
| db-console | v53 / v52 | 配線済み | db-console#214（closed） | v2.1.3 | #218 | 未確認 | 未完了（前の候補が進行中） |
| meisai-lab | v53 / v52 | 配線済み（`--ignore-scripts`付きの個別bump） | meisai-lab#293（closed） | v1.8.7 | #297 | 未確認 | 未完了（前の候補が進行中） |
| clip-hive | v53 / v52 | 配線済み（`--ignore-scripts`付きの個別bump） | clip-hive#201（closed） | v1.1.2 | #205 | 未確認 | 未完了（前の候補が進行中） |
| signaly | v53 / v52 | 配線済み（`version.json`＋`bump_version.py`） | signaly#342（closed） | v3.2.3 | #346 | 未確認 | 未完了（前の候補が進行中） |
| aide | v53 / v52 | 配線済み（iOSのXcode版同期あり） | aide#650（closed） | v4.7.0（#659） | #660 | 未確認 | 未完了（前の候補が進行中） |
| pi0w | v53 / v52 | 配線済み（`version.json`＋`bump_version.py`） | pi0w#29（closed） | v0.2.0（#35。ソース配布物まで） | #37 | 未確認 | 判定不能（deploy.ymlが無く、`release-artifacts.yml`で配布する） |
| portfolio | v53 / v34 | **未配線** | portfolio#197（open） | v4.0.0（旧方式） | — | 対象外（新方式でない） | 新方式は未導入 |

「未完了（前の候補が進行中）」と「判定不能」は、#4651の2026-10-17 22:10 JSTのコメントにある画面での確認結果。「未確認」は、該当する事象（v53を参照した状態での同期push、画面での確認）をまだ観測していないことを表す。

**配布タグの対応表**（版番号ではなく中身で選ぶ。「v51以上」では最新の修正が入っているとは言えない）:

| タグ | 公開元（mainのSHA） | 公開日 | 新方式で必要な修正 |
| --- | --- | --- | --- |
| `workflows/v51` | `8c766c03`（v8.58.4） | 2026-10-13 | 候補モード・公開準備の入力（`candidate-request`・`finalize-request`） |
| `workflows/v52` | `5cf7981a`（v8.61.1・#4656） | 2026-10-15 | ＋手動開始への統一（#4599） |
| `workflows/v53` | `e78e31e3`（v8.65.0・#4710） | 2026-10-17 | ＋同期pushから新規バンプを始めない（#4650）・正式バンプで候補の設定と依存を保持（#4706） |

新方式を使うrepoの採用タグは`workflows/v53`。各repoのmainがv52のままなのは、v53への参照更新がdevelopにだけ入っていて、次の公開でmainへ入るため。developで動く処理（候補作成・公開準備・同期push）はv53で動いている（`push`も`workflow_dispatch`もdevelopのworkflowファイルを使う）。v53の配布run 39022919298がfailureになったのは、アーカイブ済みの`pi0w_260719`へのpushが403になったためで、対象repoには反映されている。

**残件と阻害要因**:

- **候補を完了できない共通原因**（#4713）: `hasVersionVerification`（`src/lib/deploy-recovery-series-run.ts`）は、mainのdeploy.ymlに`APP_COMMIT_SHA`と`/api/app-version`の両方があることを要求している。issue-deck以外の15repoは、2026-10-17時点でどれも両方を持っていない。`advanceProduction`（`release-finalize-run.ts`）はこれが通るまで`activeKey`を外さないので、公開済みでも次の候補を開始できない。#4713で、repoの種類ごとの方式（公開URLの照合・人の確認・ソース公開）を足して解消した（「稼働版の確認はrepoの種類ごとに方式を持つ」）。**#4007・#4673の稼働確認要件（HTTP 200やマージだけで完了にしない）は維持している**
- portfolio#197: callerが未配線。mainとdevelopの乖離も大きく（2026-10-17時点で、developにだけあるコミットが20、mainにだけあるコミットが43）、`repair-workflows`のPR#185も開いたまま。新方式の対象からは外さない
- pi0w#9: 公開はソース配布物まで。実機への配備は未確認
- aide#652: 任意のMCP連携トークンが未登録。本体の公開とは分けて追う
- 同期PRの競合解消・取り込みは自動化されていない。競合したら`release-sync/*`ブランチ上で人が解消する

**初回導入の移行手順**（旧callerのrepoを新方式へ移す）:

1. developのcallerへ`candidate_request`・`finalize_request`のinputと受け渡しを足し、参照タグを採用タグへ上げるPRをdevelopへ入れる。候補作成と公開準備はdevelopのworkflowで起動する（`src/lib/github/release-api.ts`の`ref: "develop"`）ので、**mainのcallerが旧世代のままでも初回の候補作成は止まらない**。mainのcallerは初回の公開で入れ替わる
2. 画面の開始方式が「候補を作成して検証」になったことを確かめる（`release-start-mode.ts`はdevelopのcallerを読む）
3. 旧方式の進行中の候補が残っていれば、「新方式へ移行」で移すか、旧方式のまま完了させる
4. 候補を作成→検証→公開準備まで進め、本番公開は公開承認（#4666）を押したときだけ行う。未承認の候補は公開しない
5. 公開後は同期PRのマージと、上の表の「同期push」「候補完了・次の候補」が済むことを確かめる

この表は反映状況の記録で、**各repoの通し確認が残っている間は、issue-deck側のPRのマージだけで全展開の完了にしない**（本番承認待ち・反映済み・未検証を区別して報告する）。

対象外（理由付き）: アーカイブ済みのrepo（pi0w_260719）と、developにリリースworkflowのcallerを持たず本番リリースも無いrepo（docs・subpc・vps・ideas・claude-config・question・gucchii-os・uptime-kuma・sensor_260531・sensor_260218・wifi-speed。2026-10-13時点）。未対応のrepoを「対応済み」とは表示しない（画面は`legacy`と理由を出す）。

## 公開準備（正式バンプ。#4496）

合格した候補（#4495）だけを、公開の直前に正式バンプする。レビュー・修正の間は版を上げない。
外部操作は`src/lib/release-finalize-run.ts`、判断は純関数の`src/lib/release-finalize.ts`、画面は`ReleaseRcFinalizePanel`が持つ。

### 流れ

1. 画面の「本番公開へ進む（公開承認）」（`POST /api/repositories/release/finalize`の`action=start`・`approvePublish: true`）。**これが唯一の公開承認**（#4666。下の「公開承認」）。押した時点の候補のhead・mainの先端・合格した契約（`buildRcFinalizeContract`）が全て一致するときだけ受け付ける（`decideFinalizeStart`）。要求の時点で段階を`review`→`preparing`へ条件付きで進める
2. 上げ幅は手動指定（patch/minor/major）か自動判定。**手動指定は要求の時点で版を予約**し、**自動判定はworkflowが差分から判定してバンプしたあと、サーバーが版から上げ幅を逆算して予約**する。予定の版は点線、確定した版は実線で出し、確定前の値を確定済みと混同しない
3. `finalize-request`（`reusable-release-develop-to-main.yml`の`finalize`ジョブ。`release`ジョブは動かない）が、候補ブランチへ版の書き換え・更新履歴だけの**1コミットを早送りで積む**。最新developの変更は取り込まず、force pushもしない。`version-file`・`version-query`・`bump-command`・`RELEASE_CHANGELOG`/`RELEASE_USAGE`は旧方式と同じ契約で、リポジトリ差異はcallerの設定を読む（`parseFinalizeCallerSupport`）`main`の版が`x.y.z`形式で読めない（版ファイルが無いなど）ときは、版を計算する前に失敗する（#6424。旧方式のbumpと`reusable-release-flow-version.yml`の版上げも同じ）。
4. 報告（`POST /api/dispatch/release-finalize`）は要求キーと結果の種別だけを信じ、早送り・版ファイルの版・変更ファイルをGitHubから取り直して照合する（`decideFinalizeReport`）。届かなくても画面の読み込みで同じ照合をする
5. 適用したら、バンプ後のheadを`finalize_bump`のrevisionとして記録し（修正工程へ戻っても候補の履歴が途切れない）、候補PRのdraftを解除する。**バンプ後のheadで最終CI・ビルド（`version-tag-check`を含む）が成功し、再実行が必要な検証が全て合格したとき**だけ段階が`awaiting_approval`へ進む（`decideFinalizeReadiness`）
6. mainマージは、承認者を開始者とした`until_production`のリリース完了系列（#4480）が既存のPR保護・`release-merge-gate`・必須チェックを通して行う（二度目の本番承認は求めない）。バンプ差分だけで合格・保護を迂回しない

### 検証対象の分離と引継ぎ

- 検証行（`ReleaseVerification`）はPR・base・head・種別が対象のキーで、**バンプ前のheadの行は書き換えない**
- 引継ぎの判定は`decideInheritedVerification`。引き継ぐのは**バンプ前が合格（未確認範囲なし）で、mainが進んでおらず、バンプの差分が版ファイル（と同じ階層のロック）・更新履歴だけ**のときに限る。iOSの設定・依存関係・その他のコード・設定が変わった場合は再検証する。iOS（Mac）検証が必要なリポジトリ（`macBuildCheck`）は、統合検証をバンプ後のheadで必ず再実行する。判定できなければ再検証する
- **iOS設定の版番号行だけの書き換えは、全体レビュー・統合検証では版と同じ扱いにする**（#4764）。`ios_version`に分類されたファイルのうち、差分が`MARKETING_VERSION`・`CURRENT_PROJECT_VERSION`の行だけで、書き換え後の`MARKETING_VERSION`が予約済みの正式版と一致するもの（`isIosVersionLinesOnlyPatch`が真＝`diffFiles`の`versionLinesOnly`。公開承認の失効〈#4753〉と同じ判定を共有する）は、`ai_review`・`integration`の引継ぎを止めない（理由「版・更新履歴とiOS設定の版番号行だけ」）。それ以外の行が変わった`ios_version`・patchが取れない巨大差分・`dependency`・`other`は従来どおり再実行する。**iOS検証の再実行（`ios_files_changed`）と、Mac検証が必要なリポジトリでの統合検証の再実行（`ios_final_required`）は変えない**。以前は`project.pbxproj`の版番号行だけでも`beyond_version`になり、iOSを含むissue-deckでは正式バンプのたびに全体レビューが最初からやり直しになっていた（RC-8 #4744）
- 判定と根拠（元のbase/head・バンプ後のbase/head・変更ファイル・理由）は`ReleaseCandidateFinalization.handoffEvidence`へ残す。検証の読み取り（`listReleaseVerificationRecords`・`listReleaseVerificationDetails`）が、証跡と元の結果が今も合格であることを確かめたうえで**バンプ後の対象に対する派生の記録**として足し、`inheritedFromHeadSha`と「バンプ後のheadで実行した結果ではありません」の注記で区別する。**旧SHAの結果を新SHAの実行結果へ書き換えない**
- 再検証が必要な種別だけを、バンプ後のheadで依頼する（引き継いだ種別の行は作らない）

### 版の予約（`ReleaseVersionReservation`）

- 起点は常に**mainの版**。developの版は見ない（公開後のdevelopは古いので、起点にすると公開済みの版を「バンプ済み」と誤判定する）
- 計算した版がタグ・消費済み・他の候補の予約にあれば欠番にして次のpatchへ進める（上書きしない）。同じ版を2候補が取れないことは`@@unique([repositoryFullName, version])`が止める
- **公開前の失敗・再試行では予約を保ち、版を増やさない。** 候補が既に予約した版でバンプ済みなら、新しいコミットも作らずそのまま確定する。候補を取り消したときは、タグ・main上に無いことを確かめて手放し（`released`。再利用してよい）、あれば消費済みにする
- mainへマージした版は`consumed`（マージSHA・タグを記録）。以後再利用せず、本番に既に出た版のコード修正には新しい版を付ける

### 失敗・鮮度

- バンプ後の再検証が失敗したとき、公開準備の記録が失敗として残り、候補は同じ`review`へ戻る（修正工程）。予約は保つ
- **バンプ後の最終CIの失敗は修正工程へ戻さず、`preparing`のまま失敗ジョブを同じheadで1回だけ自動で再実行する**（#5797。判断は`release-final-ci.ts`、操作は`release-final-ci-run.ts`、記録は`ReleaseCandidateFinalization.finalCi`）。`awaiting_approval`で後から失敗した場合も`preparing`へ戻す
  - 全ての検査と失敗したrunが終わってから`rerun-failed-jobs`を呼ぶ。合格すれば止まらず先へ進む。同じheadで2回目の自動再実行はしない。判定は試行番号（`run_attempt`）で行い、依頼の反映前の古い失敗を2回目と数えない
  - 自動で再実行するのは、開始（全自動でない候補は公開承認）から24時間以内・head/baseが記録のまま・全自動が停止していない・公開承認が有効・`00.check-user`が無いときだけ
  - 2回目も失敗した・条件を外れた・Actions以外の検査で再実行できない場合は、失敗した検査の名前とログURLを記録し、完了系列が`final_ci_failed`で止めて通知する（公開承認は保つ）。画面は赤い工程を「最終検証」にし、検査名とログへのリンク、操作「失敗した検査を再実行して公開を続ける」1つを出す。押すと（`resume_auto`・`approve`）失敗した検査を走り直させてから系列を作り直す
  - 本番mainへの自動マージの条件（CIの成功）は変えていない
- バンプ後に候補のheadが動いた・mainが進んだときは、公開準備を`superseded`にして`review`へ戻し、検証と承認を取り直す
  - **戻す直前に候補PRを取り直す**（#4805）。完了系列のマージで「PRは未マージ・mainは前進済み」と読める窓があり、最初に読んだPRだけで判定するとマージ済みの候補を`review`へ戻し、誰も本番反映を追わなくなる（画面は「状態不整合」で新規開始もできない）。取り直してマージ済みなら、通常のマージ後の判定（`decideMergedCandidate`）へ回す
  - それでも`review`へ戻ってしまった候補は、照合が復旧する（`repairMergedAfterReturn`）。直前の公開準備が適用済みから`superseded`・`failed`になった行で、その最終headがそのままマージされているときだけ、行を`applied`へ、段階を`awaiting_approval`へ戻してからマージ後の判定に掛ける。**検証の合否は改めて判定する。** 開始方式の再確認（`reconcileActiveRcPublication`）も`review`の候補を照合へ渡すので、ブランチ画面を開くだけで直る
- 完了系列（#4480）は、**記録したバンプ前→バンプ後のheadの更新だけ**を後継として追う（`decideReleaseCompletion`の`finalization`。修正系列の`successorHeadSha`と同形）。それ以外のhead変更は従来どおり`candidate_changed`で止まる。新方式の候補は、段階が`awaiting_approval`（公開準備と最終検証が済み）でバンプ後のheadと一致するときだけマージの評価へ進む（`isFinalizationReady`）。公開準備を始める（＝公開承認）のは人の操作で、系列は代わりに押さない
- マージ後は、deployの成功**と稼働中の版の一致**（`decideDeployRecoveryRelease`）を確かめるまで`completed`にしない。失敗・不一致は段階を進めず、既存の本番復旧（#4451）が追う。Web本番とTestFlight配布は別の結果で、build番号は正式版と混ぜない

### 公開承認（#4666）

RCから本番公開へ進む確認は**公開準備の開始の1回だけ**にし、最終検証の後に同じ内容の「本番承認」をもう一度求めない。判断は純関数`src/lib/release-publish-approval.ts`、外部操作は`release-publish-approval-run.ts`、記録は`ReleasePublishApproval`。

- **承認の範囲**: 押した時点の候補（revision・PR・base/head）・版指定方針・公開内容と、想定した正式バンプ（版ファイル・更新履歴だけの変更。`allowedChanges`）まで。確認画面にこの範囲と「合格後は自動で本番公開する」ことを全部出してから押させる。古い画面からの`start`（`approvePublish`なし）は`approval_required`で拒否し、承認として扱わない
- **自動継続**: 承認と同時に、承認者を開始者とした`until_production`の完了系列を承認専用の入口（`ensurePublishApprovalRun`。初期状態`checking`・`publishApprovalId`付き）で作る。復旧用の`startReleaseCompletionRun`（問題の無い候補は`nothing_to_recover`）とは混ぜない。同じ候補の復旧系列が進行中ならそれへ紐付け、別の候補の系列が進行中なら承認を受け付けない。巡回はpoller（`runReleaseCompletionSweep`）が回すので、画面を開いておく必要はない
- **承認由来の系列は修正Issueを起動・起案しない。** 検証の失敗は`approval_checks_failed`、未判断の止める指摘は`approval_review_undecided`（#4657の判断で解除されれば止めない。公開承認を指摘の採否と混同しない）、公開準備の失敗は`finalize_failed`、指摘0件で未確認範囲だけが再評価でも残った全体レビューは`review_unverified`（#4768。統合検証の完了と再評価を待ってから。承認は失効させない）で理由を示して止める。CI・`00.check-user`・mainの保護は既存どおり止める
- **失効**: 巡回ごとに`decidePublishApprovalValidity`で照合し、バンプの差分が範囲外（差分のファイルを残す）・範囲外のhead（候補の更新・置換）・mainの前進・候補の取消・期限（24時間。系列の期限と揃える）なら承認を`invalidated`にして系列を止める。範囲内のバンプ後headでは失効させない
  - **バンプのpushから取り込みまでの間は判定を保留する**（#5424）。バンプ後headが範囲内と分かるのは公開準備の行が`applied`になり`finalHeadSha`が記録された後で、workflowがpushしてから照合・報告で取り込まれるまで（行は`requested`）は範囲外のheadに見える。以前はこの間に巡回が走ると`candidate_changed`で失効し、承認し直しになっていた（asset-manager RC-66）。承認したbase/headから始めた`requested`の公開準備がある間は`decidePublishApprovalValidity`が`null`を返し、完了系列も`CompletionFinalizationSnapshot.pending`を見て`candidate_changed`で止めずに待つ。取り込まれれば範囲内、失敗・期限切れ（`isFinalizePendingExpired`）になれば従来どおり失効する。無関係なpushが同時に入っても照合（`decideFinalizeReport`）が早送り・差分・版を検査して`failed`にするので、範囲外の変更から公開されることはない
  - **公開準備をやり直した後も、バンプ前後の繋がりを全件から辿る**（#5435）。最終検証の失敗後に公開準備をやり直すと、2件目はバンプ済みのheadから始まり、同じheadのまま`applied`になる（バンプ前＝バンプ後）。完了系列が「最新の1件」だけを見ていたため、修正系列を経た候補では後継（バンプ前のrevision）との繋がりが見えなくなっていた。その結果、「自動公開を再開」で作り直した系列がバンプ前のheadへ戻り、次の巡回で`candidate_changed`として止まって承認ごと失効していた（Morrow RC-41で4回連続）。`CompletionFinalizationSnapshot.bumps`にバンプ後headを記録した全件を載せ、`followBumpChain`で後継のheadから系列のheadへ届くかを判定する
- **再試行**: 検証の失敗・取得不能・マージの失敗など、同じ処理をやり直せば済む停止（`APPROVAL_RETRYABLE_STOP_REASONS`）では承認を保つ。公開準備のやり直し（同じpre head/base、または範囲内のバンプ後head）は同じ承認を使い回し（`isWithinApprovalTarget`）、停止した系列は「自動公開を再開」（`action=approve`）で承認し直さずに作り直す。対象が変わった停止・取消では承認ごと終える（計画レビューG1の「停止したら承認も失効」は、再試行で再承認を増やさない要件に合わせてこの区別へ改めた）
- **取消と二重実行**: マージ直前に承認を`active`→`merging`へ条件付きで確保できたときだけマージし、成功で`consumed`、失敗で`active`へ戻す。取消（`action=revoke`）は`active`→`revoked`の条件付き更新で、確保と競合したらどちらか一方だけが進む。系列を「停止」したときも承認を取り消す。承認済みの候補は手動のマージ（`decideRcPublish`の`rc_auto_publishing`）を並べない
- **既存候補の移行**: 承認の記録が無い公開準備済みの候補は「公開準備済み」から承認を推定せず、パネルで1回だけ承認を求める（`action=approve`。対象はバンプ後のheadとそのbase）
- **表示**: パネルの工程は「公開承認」（承認済み・失効・承認が必要）、承認欄は`describePublishProgress`の「最終検証中／自動公開待ち／自動公開が停止（理由）／本番反映中／稼働確認中」。承認済みの候補の段階表示は「本番承認待ち」ではなく「自動公開待ち」（`deriveRcStatus`の`publishApproved`）
- 共有workflowの配布・callerの変更は不要（`finalize_request`の受け渡しは既存のまま）
- **競合（GitHubの`mergeable`）が「確認中」でも公開承認は止めない**（#5178・#5361。#5305で一度「判定が出るまで押せない」にしたが、GitHubの遅延計算で承認が押せない時間だけが生じ、安全性は増えていなかったため戻した）。止めるのは`false`（競合ありと確定）のときだけ（`decideConflictBlock`）。判定中を止めなくてよい根拠は3つ——統合検証が`scripts/run-release-verify.sh`でmain先端（base SHA）へheadを実際に`git merge`して合格していること、承認時にmain・headが検証時と一致することを確かめていること、そして承認後の本番mainへのマージは`decideCompletionMerge`がマージ直前に取り直した候補で判定し、`null`（GitHubが計算中）なら`mergeable_unknown`で待ち、`false`なら止めること（マージAPIにもHEADのSHAを渡す）。本番PR詳細「現在候補の検証」の競合セルは、確認中のとき理由欄でこの関係を案内する。競合の確認自体は残す（base SHA一致の検査は候補作成後のmainの前進しか捕まえず、本番復旧PRのようにdevelopを経由せずmainへ入った変更との競合はGitHubの判定でしか分からないため）
- PR詳細API（`/api/pull-requests/detail`）は、openなPRの`mergeable`が未判定なら1秒おきに最大2回取り直してから返す（`settlePullRequestMergeable`）。GitHubは単体取得を契機に非同期で計算するため初回はnullになりやすく、詳細はポーリングしないので「確認中」が再読み込みまで残っていた

### 本番公開の全自動

「本番公開を開始」（旧「候補を作成して検証」）は、候補の作成から検証・指摘の扱い・公開承認・mainマージ・稼働確認までを自動で進める。**この開始の操作が公開承認を兼ねる**（確認ダイアログのタイトル「本番公開を開始しますか？」とボタン「本番公開を開始する」の操作で承認する。説明文は#5855で削除した）。候補の作成（`action=create`）は`approvePublish: true`の無い要求を409で拒否する（#5687。デプロイをまたいで開いたままの古い画面の操作を公開承認にしない）。新規に作る候補は常に対象で、旧方式からの移行で作った候補と、列を足す前の候補は対象外（`ReleaseCandidate.autoPublishUserId`がnull）。

判断は純関数`src/lib/release-autopilot.ts`の`decideAutopilot`、巡回は`release-autopilot-run.ts`（`deploy-recovery-series/sweep`へ相乗り）。**新しい実行経路は作らず**、人がボタンを押したときと同じ関数を開始者の名義で呼ぶ。

- 未判断の指摘は、AIの推奨で確定する（`applyReleaseReviewDecision`。「公開後に対応」の推奨はIssueも作る）。推奨が1件でも作れなければ確定せず止める
- 直すものがあれば完了系列（`until_ready`）を始める。修正・取り込み・再検証の反復は系列が持つ
- 合格した契約が出たら`requestRcFinalize`で公開承認する。**全体レビューの担当は問わない**（別系統の合格を条件にしていた公開承認の自動化#5629と、その設定は廃止した）。`requiresAiReviewWaiver`の契約（全体レビュー未合格）は自動では承認しない
- **指摘を判断し終えても先へ進めない候補は、待たずに止める**（#5828。`reviewDecisionBlockOf`）。止める指摘の全件がAIの推奨で「見送り」などの修正しない判断になると、判断上は解除済み（`cleared`）でも全体レビューの記録は要確認のままで、契約は`requiresAiReviewWaiver`になる。全自動は免除を出さず、直す指摘も無いので系列も始まらない。以前はこの状態が`wait`に落ち、「指摘N件を修正しています／操作は不要です」のまま期限（24時間）まで何も起きなかった（work-relay RC-26）。今は`review_waiver_required`で止めて通知し、公開準備の欄の「結果を承知で公開へ進む」へ案内する（承知扱いを決めるのは人）。全件が修正しない判断でも未確認範囲が残る場合は`review_unverified`で止める。統合検証が合格していない・全体レビューの再評価中・系列が動いている間は判定しない。ただし**この候補の完了系列が公開承認待ち（`awaiting_approval`）で残っている場合は、全件が解除済みなら進行中でも止める**（#5838）。修正→再検証の後で全件が修正しない判断になると、系列は公開準備を人に任せて期限まで進行中のままになり、全自動と待ち合うため。系列は止めないので、利用者が「結果を承知で公開へ進む」を押すとその系列に公開承認が紐付く。画面の見出しも、未判断の指摘があれば「扱いを判断しています」、今回直す指摘があるときだけ「修正しています」と出す
- **止める条件**: 系列の停止（利用者の停止を含む）、版を上げた後のCIが1回の自動再実行でも通らない（`final_ci_failed`。#5797）、公開承認の取消・失効、`00.check-user`、統合検証の実行先の問題（下の1回のやり直し後）、解消できない未確認範囲、推奨を作れない指摘、公開承認の失敗（mainの前進など）、開始から24時間。止めたら`autoPublishStoppedAt`・`autoPublishStopCode`・`autoPublishStopReason`と停止時の候補のhead・baseを残し、自動では再開しない（例外は下の「実行先の問題」だけ）。系列が知らせた停止は重ねて通知しない。公開準備・承認待ちの段階も巡回し、系列が止まったことを停止として記録する
- **実行先の問題の失敗は1回だけ自動でやり直す**（#5784）。分類は`classifyIntegrationFailure`の`execution`（時間切れ・接続不達・コマンド無しなど。文面からの推定）で、コードの失敗・判断の付かない失敗は対象外。止まっていない全自動の候補で、同じ対象（PR・base・head）の統合検証ジョブがその1件だけのときに、失敗を記録せず積み直す（通知しない）。元のジョブが`activeKey`を手放した後に積むので、受け口は「保存の段階で判定→ジョブの終了→積み直し」の順にする。積めなければ元の失敗を記録する。手動の候補・新方式の公開（publish-flow）は対象外
  - **元の実行の終了と衝突させない**（#5809）。積み直した時点で元のランナーは応答待ちで、tmuxセッションは生きている。pollerは全体レビュー（#5707）と同じく同じ対象のセッションが終わるまで最大`RELEASE_REVIEW_SESSION_WAIT_SECONDS`秒（既定60）待ち、ランナーはworktreeの削除とロックの解放を最終報告の前に済ませる。待ちきれず`skipped`になった場合（やり直し以外の見送りも同じ）は、記録が`waiting`なら失敗にする。記録を`waiting`へ戻すのはジョブを積む前（積んだ後だと、先に届いた結果を消しうる）
  - **やり直しの取り残しを巡回が拾う**（#5808）。やり直しは元の失敗を保存しないまま元のジョブを終了させるため、その後の積み直しも失敗の記録も失敗する（プロセスの停止・DBエラー）と、記録が`waiting`/`running`のまま結果を書くジョブが無くなる。報告付きで終わったジョブ（`SUCCEEDED`/`FAILED`）は終了前に記録を保存する（#5778）ので、「最後のジョブが報告付きで終わって5分以上経つのに記録が未完了で、動いているジョブも無い」はこの取り残しだけで起きる。自動公開の巡回（`runReleaseAutopilotSweep`）が候補を読む前に`recoverLostIntegrationRetries`で探し、やり直しの条件（全自動の候補・この対象のジョブが1件）を今も満たせば積み直し、満たさない・積めないときは元のジョブの報告を添えて`failed`にする。時間切れ・取り消しで終わったジョブは対象外
- **実行先の問題で止まった後に合格したら自動で再開する**（#5784。`decideAutoResume`）。2回目の失敗で止まった理由は、系列の停止理由ではなく停止時の統合検証の記録から`integration_environment`にする（全体レビューの失敗・指摘が原因なら変えない）。再開するのは次をすべて満たすときだけ: 停止理由が`integration_environment`／「本番公開を開始」（手動の再開を含む）から24時間以内（自動の再開では延びない）／現在のhead・baseが停止時に保存した値と同じで、mainも進んでいない／統合検証が合格し、全体レビューが合格・対象外・ユーザーの判断で解除済み／利用者の停止（系列の停止、停止中の「自動公開を止める」を含む）・候補の取消・公開承認の取消や失効・`00.check-user`が無い。公開準備より後は有効な公開承認が要る。再開時は`autoPublishResumedAt`を残し、それより前の系列・承認を見ず、公開承認の要求キーもこの時刻を起点にする。本番PRへ再開のコメントを残す。#5784より前の停止は、停止時のSHAが無いので再開しない
  - **再開をまたいでも取消を見落とさない**（#5809）。公開承認は、再開より前に作ったものでも有効（`active`・`merging`）なら読み、取消・失効は作成時刻ではなく終わった時刻が再開より後かで読む。系列の利用者の停止も止めた時刻で読み、人へ渡した停止（`needs_attention`。`stoppedAt`を持たない）は`updatedAt`で読む（#5812。範囲の正は`autopilotRunWindow`）。ただし検証へ戻った候補（公開準備の失敗後）の前回の有効な承認は待つ対象にせず、出し直す（同じ承認を使い回す）。公開承認の取消操作は全自動も`stopped_by_user`にする。取消が`already_publishing`・`not_found`で失敗しても停止は戻さない（押した人の意図は公開を止めること。マージを確保した後は公開承認の系列がマージまで持ち、全自動は判断しないので、停止の記録は表示にしか効かない。#5812）。利用者の停止の記録は、動いている候補と再開待ちの候補を1回の更新で書き換える（2回に分けると間に自動の再開が割り込み、全自動が動いたまま残る。#5812）
  - **自動再開を待つ停止カード**（#5809）は「合格すると自動で再開して公開する」と予告し、「自動公開を止める」を出す（期限内で停止時のSHAがあり、公開準備より後は有効な公開承認がある場合）。候補のhead・baseが停止時から変わった・系列を利用者が止めた場合は再開しないので予告しない（#5812）
- 停止して合格済みのときは、主操作を進捗カードの「自動公開を再開する」1つにし、公開準備の欄の公開承認・再開ボタンを出さない（全体レビューを承知で進む開始は残す）
- **再開**（`action=resume_auto`）はmainマージ前の候補だけ。押した人を指示者として記録し直し、`autoPublishStartedAt`を今にする。期限と、系列・公開承認の読み取りはこの時刻より後だけを見る（前回の停止で止まり直さない）。公開準備より後は、有効な公開承認が残っているときに系列を作り直す。**再開できない段階（候補の作成中・公開準備より後で承認が残っていない）では「再開」ボタンを出さず**、案内を実際の選択肢（作成の完了を待つ／改めて公開承認するか作り直す）にする（#5688。画面の条件は`resumeReleaseAutopilot`が受け付ける条件と揃える）
- **mainの前進と候補の更新は、別の停止として出す**（#5866）。以前は系列の`base_changed`と`candidate_changed`をまとめて`main_advanced`（「mainが先に進みました」）にしていたため、候補を手で取り込んでrevisionが進んだだけの停止でも「mainが先に進みました」と出て、作り直し一択を案内していた（morrow RC-82。baseは動いておらず、revision 4への取り込みの13秒後に系列が`candidate_changed`で止まっていた）。付け分けの正は`autopilotStopCodeOfRun`
  - **「mainが先に進みました」（`main_advanced`）** になる経路は3つ: 本番マージ直前の確認でmainが進んだ・コンフリクトした（系列の`base_changed`）／公開承認の後にmainが進んで承認が失効した（系列の`approval_invalidated`。承認の`invalidReason=main_advanced`で判別する）／公開準備の開始時にmainが進んでいた（`requestRcFinalize`の`main_advanced`）。本文に`旧base → 新base`を出し、再開は出さず作り直しへ案内する
  - **候補の更新（`candidate_changed`）** は系列の`candidate_changed`か、承認の`invalidReason=candidate_changed`。止めた時点では区別を確定せず（取り込みでは候補ブランチへのpushが先で、revisionの`applied`は後なので、その間に系列が止まりうる）、**表示と再開の時点で**今の候補PRを適用済みの最新revisionと照合する（`classifyCandidateUpdate`）。headとbaseが一致し、止めた時点のbase・mainの今の先端からも進んでいなければ「候補が更新されました」として取り込んだPR番号と「合格すると本番へ公開します」を出し、1押しで再開できる。取り込み中は「候補を更新しています」、headが記録に無いpush・PR番号違いなら「記録に無い変更で候補が更新されました」、mainが進んでいれば「mainが先に進みました」とし、いずれも再開を出さない。`resumeReleaseAutopilot`も同じ照合で受け付ける（画面と条件を揃える）
  - #5866より前に`main_advanced`で記録した停止は、記録の文面（「リリース候補が系列の外で作り直された」「承認した後に候補が更新・置換されました」）で候補の更新と分かるものを`candidate_changed`として扱う（`effectiveAutopilotStopCode`）
- **全件見送りの停止（`review_waiver_required`）は、再開しても止まり直す間は「再開」を出さない**（#5837。`resumeRepeatsWaiverStop`）。判断も検証も変えずに再開すると次の巡回が同じ理由で止め、コメントと通知が繰り返される。代わりに、公開準備の欄の「全体レビューの結果を承知で本番公開へ進む（公開承認）」と、指摘の扱いを「今回直す」へ変えれば再開できることを案内する。扱いを変える・全体レビューや統合検証の結果が変わるなどで巡回が別の判定になる状態では再開を出す。検証を読むまでと、全体レビュー段階より後の停止はこの条件の対象外（前者は出さず、後者は従来どおり）
- **全体レビューが原因の停止は、再開に全体レビューの再実行を伴わせる**（#5695。`reviewBlockOf`）。全自動の間は手動の「全体レビューを再実行」を出さないので、自動で先へ進めない全体レビューを「動いている」表示のまま放置しない
  - 結果を出さないまま止まった全体レビュー（#5480の`detectStuckReview`）は、系列が動いていても`review_stalled`で止めて通知する。系列も待ち続けるだけになるため。**自動での再実行はしない**（失敗の繰り返しを止める仕組みが別に要る）
  - 系列の停止（`run_stopped`）でも、現在の全体レビューが失敗・進まない・未確認範囲だけの要確認なら、停止コードをそれぞれ`review_stalled`・`review_unverified`に読み替える（理由の文言は系列の記録のまま）。再開ボタンは「再実行して自動公開を再開する」になる。読み替え前は再開しても同じ理由で止まり直していた（asset-manager RC-91）
  - **統合検証が待機・実行中の間は判定しない・再実行を伴う再開を出さない**。再実行の受け口（`review-rerun`）が`integration_pending`で拒否し、カードは再実行が受け付けられないと再開しないため。停止後に統合検証が走っている間は「統合検証の完了後に、再実行して再開できます」を出す
  - 巡回が止めるまで（1分程度）の間も「操作は不要です」と出さず、全体レビューが止まっている旨を出す（実行の失敗は系列が1回だけ自動で再実行するので除く）
  - 上の「系列が1回だけ自動で再実行する」は、修正系列が`reverifying`のままでも効く（`reverificationRerunWait`）。修正系列は再検証の実行障害を`wait_rerun`で待つので、完了系列が「系列の再検証中」として待つと互いに待ち合い、全自動が「操作は不要です」のまま進まなかった（aide RC-49）。統合検証の実行障害も同じ形なので停止する
- **画面の表示**は`describeAutoPublishView`（`src/lib/release-autopilot-view.ts`）が1か所で決める。工程は「作成・検証と修正・最終検証・mainマージ・本番反映・稼働確認」の6つで、公開承認は工程に出さない。mainマージ前に動いている間は手動の操作（修正・判断・再実行・公開承認・取り込み）を出さない（`ReleaseReadOnlyContext`）
- 画面（本番PR詳細・スマホのリリースシート）は「自動公開を止める」を出す（`POST /api/repositories/release/rc` action=`stop_auto`。全自動を外し、公開承認と系列も止める。本番マージを確保した後は取り消せない）。動いている間は「おまかせで公開承認まで進める」を出さず、工程の表示も指摘・公開承認を利用者の番にしない（`ReleaseRcFacts.autoPublishActive`）
- **カードの工程の内訳**（#5759）は`describeAutoPublishDetails`（`src/lib/release-autopilot-details.ts`）が、画面が読み済みの候補・公開準備・検証の記録だけから作る（進捗率は出さない）。版の確定（バンプ）が終わるまでは版を上げる前の検証結果を並べず、確定後は`finalization.checks.reverify`を状態の正にして、検証の工程名・経過時間は対象headが`finalHeadSha`と一致するジョブからだけ足す。全自動の実行中は、候補の状態が`needs_fix`・`ready_to_prepare`でも画面は取得を続ける（`isAutoPublishRunning`。巡回が先へ進めるため、止めると工程が固まって見える）
- **mainマージ後の内訳**（#5765）は`finalization.production`（巡回が残す`ReleaseProductionCheck`）と`candidate.production.stopReason`から作る。記録にはデプロイの成否と実行ログしか無いので、止まっていない未成功は「結果待ち」（ログあり）・「起動待ち」（ログなし）とし、失敗・取消・未起動は停止理由で出す。方式を判定できないrepoはデプロイの行を出さない。停止の印と見出しは段階（`verifying_production`から戻らない）ではなく停止理由で決める。カードは、本番PR詳細ではマージ済みの`release-rc/…`に`ReleaseProductionProgress`（カード＋公開準備の欄）として出し、スマホのシートはリリースPRが消えた後も、見ていた候補のPR番号（開き直したときは進行中の候補）を読んで出す。公開完了後や後続の版の確認待ちは`activeKey`が外れるため、開き直したスマホのシートには出ない
- マージの関門（`decideCompletionMerge`）・承認の失効条件は変えていない
- **停止と実行中の巡回は、同じ行の条件付き更新で競合させる**（#5687。`release-autopilot-guard.ts`）。巡回は候補を読んでから副作用を起こすまでに時間がある（推奨の生成は長い）ので、判断時点の読み取りでは停止を防げない。公開承認（`requestRcFinalize`の段階の確保）・完了系列の作成・指摘の判断の追記は、「全自動が停止されず、開始時刻も判断時点のまま」を確定と同じトランザクションの条件にする。公開の系列（`ensurePublishApprovalRun`）は同じ形で承認行（`status=active`）を確保してから作る。**巡回に副作用を足すときは同じ条件を通す**。停止して再開した後は、停止前の判断では実行も停止もしない。GitHubへのIssue起票（「公開後に対応」）は取り消せないため直前の確認だけで、確認と起票の間の停止は防げない
- **利用者の停止は段階ではなく「進行中か（`activeKey`）」を条件にする**（#5688。`stopReleaseCompletionRun`）。読み取りと更新の間に巡回が段階を進めても停止でき、承認の取消・引き継いだ本番復旧の停止は更新後の記録から行う。完了系列の巡回は修正Issueの起案の直前に系列を取り直す（確認と起票の間の停止は防げない）。本番復旧への引継ぎ中に止められた場合は、いま作った復旧系列も止める
- **巡回の入口は全自動を5秒だけ待つ**（#5688。`settleWithin`）。推奨のAI生成はpollerの`curl --max-time 30`を超え得るので、超えた分は応答を返した後も裏で続ける。同じ候補はプロセス内の実行中の印で重ねない。再起動で失われた分は次の巡回で取り直す

### 自動公開の途中で止まる・消える状態を画面に出す（#5773）

- **修正が止まっている間は「操作は不要です」を出さない。** 全自動は動いたままでも、現在の候補の修正系列が
  判断待ち・内部確認の停止（`toReleaseCandidateFix`の`stalled`）ならカードは「停止・あなたの番」
  「修正が止まっています」にし、理由と修正Issueの番号を出して手動の操作欄を隠さない（`RcCandidateView.stalledFix`）。
  実行環境の障害（`pauseKind=environment`）は回復すれば自動で再開するので数えない。通知は増やさない
  （人の判断が要る停止は、修正Issueの`00.check-user`で既に届く）
- **候補の作成の失敗・期限切れは通知し、開始操作のそばに理由を出す。** 候補は`cancelled`になって画面の対象から
  外れるため、解放できた1回だけPush（種類は本番マージ待ち）を送り、開始方式の応答（`lastCreationFailure`）で
  直近の候補が作成失敗のときに理由を出す

### 自動公開が順調な間は、状態の表示を進捗カード1つにする（#5782）

- **公開画面の開始ボタンと黄色い枠**は、工程の担当が自動で、開始を止めているのが同じ番号の`in_progress`の候補（または起動直後・確認中）なら出さない（`RepositoryReleaseButton`の`progressCandidateLabel`）。稼働確認の停止・状態不整合・別候補の検出・起動エラー・前回の作成失敗は出す
- **本番PR詳細とスマホのシート**は、カードが`running`の間、4つの枠・「今必要な対応」・合否の行・`ReleaseProgress`を出さない。コンフリクトとiOSのビルド確認は、カードの今の工程の内訳へ移す（内訳は今の工程にしか描かれないので、工程を固定して足さない）
- **画面へ状態表示を足すときは、2種類の進捗の両方を確かめる。** カード（`describeAutoPublishView`）と工程（`resolveReleaseJourney`。公開画面・PR一覧）は入力が別で、修正の停滞は工程側へ`ReleaseRcFacts.stalledFix`で渡す。判定は`findStalledFix`（`src/lib/release-stalled-fix.ts`）を両方が使う
- 自動公開中は手動の操作が`ReleaseReadOnlyContext`で消えるので、案内の文面も「やり直せます」にしない（`describeIntegrationResume`の`autoRunning`）

### 全体レビューは公開の必須条件ではない（#4807）

**公開に必須なのはCI・統合検証（とMac検証・pre-releaseの前提・人の確認ラベル）で、全体レビュー（`ai_review`）は人が結果を承知で明示すれば外せる。** AIの全体レビューは指摘の取りこぼしを補う安全網で、指摘・実行失敗・未完了（バッチの途中・未確認範囲）が残るたびに公開を止め続けると、レビュー自体を100%完了させない限り本番へ出せなくなっていた。逆に、承知の明示なしに自動で外すと重大な指摘も素通りするため、**外すのは人の操作だけ**にする。

- **外せる条件**: 統合検証が合格（または対象外）で、止めているのが全体レビューだけ（`isOnlyAiReviewBlocking`。指摘・失敗・未実施・実行中・古い結果のいずれも）。新方式の候補はさらに、現在revisionのheadとPRのheadが一致し、修正・更新が進んでいないこと（`decideAiReviewWaivable`→`RcStatusView.aiReviewWaivable`）
- **新方式の候補**: このとき`buildRcFinalizeContract`は`requiresAiReviewWaiver: true`の契約を作り、パネルに「全体レビューの結果を承知で本番公開へ進む（公開承認）」が出る。確認画面でチェックを入れた要求（`waiveAiReview: true`）だけを`decideFinalizeStart`が受け付け（無ければ`ai_review_waiver_required`）、公開準備の行（`ReleaseCandidateFinalization.aiReviewWaived`。誰が＝`requestedByUserId`）へ記録する。合格した候補では明示があっても記録しない
- **外した後**: 最終検証（`evaluateChecks`・`decideMergedCandidate`）、自動公開の系列（`isAiReviewWaivedFor`→`waiveAiReviewCheck`で`ai_review`を`not_applicable`扱い。起案・`approval_review_undecided`で止めない）、自動マージ・手動マージのゲート（`evaluateReleaseMergeGate`の`aiReviewWaived`）で全体レビューを止める条件にしない。バンプ後の全体レビューは従来どおり実行・表示する。外すのは記録した公開準備のバンプ前後のheadだけで、失敗・期限切れで修正工程へ戻った公開準備や、修正で変わった候補には引き継がない（次の公開準備で明示し直す）
- **旧方式のリリースPR**（`release-main/v*`）: 止めているのが全体レビューだけなら、手動マージの既存の明示確認（`acknowledgeVerification`）で通せる（以前は要確認だけで、実行失敗・未実施は通せなかった）
- 指摘ごとの非修正の判断（#4657）は残す。指摘を個別に採否するときはそちら、レビュー全体を待たずに出すときはこちら
- **操作の置き場所（#5709）**: 本番PR詳細では、承知で進む開始を「その他の操作」に置く（#5290）が、全体レビューが**最後まで行えなかった（`failed`）か指摘0件のまま
  要確認（`needs_check`）**のときは、折りたたみに隠さず工程の「いま・担当・次」の直下に出す（判定は`shouldSurfaceAiReviewWaiver`）。直す対象が無く、再実行で
  解消しなければ待つ以外に道が無いと読まれていたため（時間切れで止まったRC-97）。指摘があるときは修正を優先して従来どおり。あわせて、全体レビュー欄
  （`describeAiReviewWaiverHint`）と、全体レビューで止まった全自動公開のカード（`review_stalled`・`review_unverified`）にも、統合検証が合格していれば
  承知で進めることを案内する。どれも案内だけで、進めるかどうかの判定（`decideAiReviewWaivable`）とゲートは変えない

### 未確認項目・候補全体への判断メモ（#5252）

全体レビューが未確認（例: `auth_boundary`が連携先の責務で参照資料に無い）のまま「要確認」になったとき、「未確認だが理由はこうなので承知した」を**候補系列の履歴として残す**ための追記専用のメモ。未確認の確認項目の行と候補全体に「判断メモを書く」が出る（`ReleaseReviewNote`、API `POST /api/repositories/release/review-notes`）。

- **記録と表示だけ。** AIの判定（`state`・指摘・未確認範囲）・ゲートの合否・公開承認・修正系列はメモを読まない。メモを書いても要確認は解除されず、再実行か人の確認（公開承認）で進める流れは変わらない
- 公開承認とは独立に、承認の前にも書ける。書く内容は承知した理由（必須）と後続の対応先（任意・自由記述。Issue番号など）
- 範囲は指摘ごとの判断（#4657）と同じ候補系列（`scopeKey`）。対象のheadが変わっても履歴として残し、以前の候補で書かれたメモはその旨を表示する。確認項目へのメモは今の結果で**未確認**の項目にだけ付けられる（サーバーが確認する）
- 指摘ごとの判断（#4657）は`findingId`ごとに有効性・自動修正・`cleared`を決めるため、未確認項目のメモはそちらへ混ぜない

### 公開後のdevelop整合

- 新方式のバンプ・候補上の修正・競合解消はdevelopへ入らないまま公開される。公開後に、mainの内容をdevelopへ戻す同期PRを作り、同期されるまで次の候補は作らない（#4641。判定は`src/lib/release-develop-sync.ts`、観測・作成・巡回は`release-develop-sync-run.ts`）
- **判定の正は実際のGit履歴で、DBの記録（版の予約・公開準備）は見ない。** 記録の無い手動公開・取消・外部マージ・hotfixのmain直接マージでも、mainにだけある変更が残っていれば未同期になる。同期済みとみなすのは次のどれかだけ
  1. mainの先端がdevelopの祖先（`develop...main`の`aheadBy`が0）
  2. 祖先でなくても`develop...main`の3点比較で変更ファイルが0（旧方式のマージコミットだけ）
  3. マージ済みの同期PR（本文の`<!-- issue-deck-develop-sync:main=<SHA> -->`）があり、そのSHA以降mainに変更ファイルが無い。**squash・rebaseでマージするとmerge-baseが進まず1・2では同期済みにならない**ための救済で、同期PRは本来マージコミットでマージする
- GitHubから取得できないときは**判定不能**（`develop_sync_unknown`）で、同期済みと推定して候補を作らない
- 同期PRのheadは`main`ではなく、mainの先端から切った`release-sync/main-<SHA12>`。競合したらこのブランチへdevelopを取り込んで解消する（mainへpushしない・developを上書きしない）。ブランチ名がmainのSHAで決まり、開いている同期PR（以前のhead=mainのものも含む）があれば作らないので、巡回が重なっても1本にしかならない。同期PRの作成後にmainが進んだときは、そのマージ後に残りの同期PRを作る
- 同期PRは通常のdevelop向けPRとして既存のCI・レビュー・マージ保護を通る（`issue-<番号>`ブランチではないため`claude-review-develop.yml`の自動マージの対象外）。**マージは`runDevelopSyncSweep`が自動で行う**（#4669）。条件は専用ブランチ（`release-sync/*`。旧head=mainは対象外）・PRのHEADが今のmainの先端と一致（追いコミット・競合解消なし。例外は下の「developの取り込みだけ」）・コード・版ファイルは含んでよい（HEADがmainの先端そのもので中身は公開済みのため。#4731）・競合なし・CI成功・自動レビューの判定（`passed`か`skipped`）が出揃い要修正/要確認が現HEADに無い・`00.check-user`が無い、のすべて（判定は純関数`decideDevelopSyncAutoMerge`）。HEADのSHAを指定してマージコミットでマージし、満たさないものは従来どおり人がマージする（失敗しても例外にせず次の巡回で再判定）
- **競合していない同期PRへdevelopは取り込まない**（#6434）。取り込むとHEADがmainの先端と一致しなくなる。PR詳細の「最新のdevelopを取り込む」は同期PRでは出さず、APIも拒否する（ブランチ保護が最新化を必須にして`behind`のときだけ出す）。**developの取り込みだけ**（このGitHub AppがAPIで作りGitHubが署名した競合なしのマージコミットで、取り込んだ側がdevelopの履歴にある）なら自動マージを続ける。人や別のアプリのコミットがあれば人へ回す
- **レビュー用ワークフローが無いリポジトリでは、レビューの判定を待たない**（#6554）。`claude-review-develop.yml`のcheck-runが無いと判定は`unknown`のままになり、同期PRがマージされず公開が「本番反映中」で止まる。check-runが未出現なだけの場合と区別するため、developの先端とPRのHEADの両方にこのファイルが無いと確かめられたときだけレビュー済みとして扱う（取得に失敗したら待つ）
- **中身がmainに含まれる同期PRはAIレビューをしない**（#5902）。`reusable-claude-review-develop.yml`の`risk-check`が、headが`release-sync/*`でhead SHAが`origin/main`の祖先なら`needs-review=false`にする（ワークフローやマイグレーションを含んでも同じ）。公開済みの内容を戻すだけだが、対応Issueが無いため毎回Claudeレビューが走っていた。スキップは`reviewSettled`を満たすので自動マージは止まらない。競合解消などでコミットを足すとheadがmainに含まれなくなり、従来どおりレビューする。他リポジトリへは参照タグの配布後に効く
- **同期PRと「公開後に対応すること」は1つのIssue／PRにまとめない**（#5902）。公開は同期を待って完了し、公開後の作業の実装は完了後に起動する。まとめるとAIの実装（質問で止まりうる）が終わるまで公開が完了せず、次の公開も作れない。公開後の作業が無いリリースでは単独の同期も要る
- **同期PRのGitHubオートマージは有効にしない**（#5151。#5146の取り消し）。#5146ではCIの実行中にIssueDeck（GitHub App）がオートマージを有効にしていたが、GitHubのオートマージは必須チェックしか待たず、有効化の後に付いた確認ラベル（`00.check-user`）を即時に反映する経路が無い（IssueDeckは`pull_request`イベントを購読しておらず、巡回は最大5分おき）。次の巡回までにCIが通るとラベルを無視してmainの内容がdevelopへマージされるため、CIの合格後に巡回が全条件（ラベル・レビュー・HEAD一致・公開証跡）を見て直接マージする元の方式に戻した。**#5146の版が既に有効にしたオートマージが残っていれば、巡回が`ok`でない判定のたびにIssueDeckが有効にしたものだけを解除する**（人が自分で有効にしたものは残す）。将来オートマージを再導入するなら、ラベル変更のWebhook（`pull_request`の購読）で即時に解除し、解除の完了を確かめるまで有効にしない
- **`.github/workflows/`を含む同期PRは、公開の証跡と照合できたときだけ自動マージする**（#5081）。develop向けのClaude自動レビューはワークフローを読まないため、上の条件に加えて (1) 今のmainの先端が、候補PRを本番mainへマージした記録`ReleaseProductionCheck.mergeSha`と一致する（IssueDeckのRC公開経路＝候補のCI・統合検証を通り、公開承認つきの自動マージか人のマージでmainへ入ったもの）、(2) mainにだけあるワークフローファイルがすべて、そのマージで変わったファイル（第1親…マージの比較）に含まれる、の両方を要求する。直接push・復旧PR（`deploy-recovery`）・旧方式のリリースでできたmainは記録が無く、以前の公開から未同期のまま残っていたワークフローは(2)を満たさないので、どちらも人へ回す。証跡はワークフローを含むときだけ引く
- 判定は「巡回が待つもの」（CI実行中・マージ可否の計算中・レビュー判定待ち）と「人の対応が要るもの」（HEAD不一致・mainの更新・競合・CI失敗/不明・要修正/要確認・確認ラベル・証跡なし・公開のマージの差分を取得できず照合できない）に分かれる（`DevelopSyncAutoMergeDecision.waiting`）。同期欄は前者を「同期PRの自動マージ待ちです」（操作不要）、後者を`merge_held`「同期PRは人の確認が必要です」として理由と次の操作を出す。巡回の直近の判定はプロセス内に持ち（`developSyncAutoMergeOutlook`）、PR一覧・詳細は同期PRを「自動マージ待ち」（要対応に数えない）か「手動マージ待ち」（理由付き・ユーザーのマージ待ちに数える）で出す。一覧での見せ方は次の項（#5799）。次の候補の作成を止める判定は従来どおりGit履歴だけで行い、マージを確認するまで止めたまま
- **自動で進んでいる同期PRは「マージ待ち」に出さない**（#5799。判定は`src/lib/develop-sync-display.ts`の`developSyncDisplayState`）。停止の判定・CI失敗・競合・確認ラベル・レビューの停止や失敗が無く、作成から60分以内なら、巡回の判定が無くても（再起動直後・別の同期PRの記録しか無い）「実行中」「マージ待ち」の一覧・件数・丸・通知から外し、「すべてのPR」に「自動マージ待ち」で残す。60分を超えて未マージなら、判定が`auto`でも「長時間未マージ」の要確認としてマージ待ちとユーザーの確認待ちに出す（レビューが終わらない・マージAPIが失敗し続ける・巡回の対象外といった、終わらない`auto`があるため）。作成直後のCI未取得（`CI_UNKNOWN_REASON`）は巡回の判定を変えず、表示だけ待ちにする。`ensureDevelopSync`はリポジトリごとに直列で実行する（巡回と公開処理が同時に呼び、同じheadの同期PRが1秒差で2本できた例がある。本番は1プロセス）
- 同期PRの版更新による`push`は次のリリース開始の承認ではない（#4650）。mainとdevelopが同じ版ならコード差分が残っていても新規バンプを開始せず、旧方式の版判定・patchフォールバック・バンプPR作成の3ステップも`workflow_dispatch`に限定する。既存の旧方式バンプ後（developの版がmainより新しい）のリリースPR作成は維持する。この共通workflowの修正は公開した配布タグの参照更新まで各repoへ反映されないため、callerの入力追加だけで完了としない（全展開の追跡: #4651）。
- 追跡は公開処理の段階から独立している。呼び出し元は本番反映の追跡（`advanceProduction`）・pollerの巡回（`deploy-recovery-series/sweep`へ相乗りする`runDevelopSyncSweep`。候補を使ったことのあるリポジトリを5分おき）・候補作成（`createReleaseRc`の中で判定するのでAPI以外の経路からも迂回できない）・画面の「同期PRを作成」の4つ。作成の失敗理由はプロセス内にだけ持ち、巡回が再試行する
- 画面は開始前の案内（`start-mode`の`develop_sync`。PCの個別ボタン・スマホのシート・一括）と、本番反映以降の候補の本番PR詳細に「developへの同期」欄を出す。**公開結果とは別の欄**で、同期できていないことを本番公開の失敗とは表示しない。承認・全体レビューの記録は作らない
- 共有workflowの状態判定は、**developの版がmainより古い**ときを「バンプ済み」とみなさない（古いリリースPRを作らない）

### 稼働版の確認はrepoの種類ごとに方式を持つ（#4713）

mainへ出した候補は、稼働版の証拠が揃うまで「稼働確認中」に留まり`activeKey`を外さない（次の候補を作らない）。以前はdeploy.ymlに`APP_COMMIT_SHA`と`/api/app-version`の両方があるrepo（issue-deckだけ）しか完了にできず、配布先repoは公開済みでも次の候補を始められなかった。判定は純関数`decideProductionEvidence`（`src/lib/release-production-verification.ts`）、観測と記録は`release-production-verification-run.ts`、記録は`ReleaseProductionCheck`（候補1件に1行）。

| repoの種類（対象コミット時点のファイルで判定） | 完了にできる証拠 |
| --- | --- |
| deploy.yml自身が稼働SHAを照合する（コメントを除いた実行行で`/api/app-version`を引き、`sha`を比較し、不一致ならジョブを失敗させる。issue-deck自身） | deployジョブの成功（従来どおり） |
| deploy.ymlがgateへ照合を委譲する（`APP_COMMIT_SHA`を`ssh … env`で渡し`ssh … deploy`を呼ぶ。新規アプリ雛形）。照合はVPSのgateが行い、実装した版は`guchi-apps/vps`の`a25fa44`（vps#298・#299）以降 | deployジョブの成功（gateが不一致なら`deploy`が失敗する） |
| deploy.ymlはあるが稼働SHAを照合しない（HTTP 200・目印の文字列だけ。コメントやechoに`APP_COMMIT_SHA`・`/api/app-version`と書いても照合とは見なさない。#4757） | deploy成功を前提に、**公開URLの照合**か**人の確認** |
| deploy.ymlが無く`release-artifacts.yml`でソースを配る（pi0w） | workflowの成功と、`v<版>`のReleaseが公開済みでタグが対象コミットを指すこと。**ソース公開までを完了とし、実機配備（pi0w#9）は扱わない**。画面にも「実機配備は別管理」と出す |
| どちらも無い（判定不能） | 人の確認のみ |

- **公開URLの照合**: 画面（本番PR詳細の公開準備パネル「稼働版の確認」）でrepoごとに登録したURL（`ReleaseVersionEndpoint`）を巡回のたびにissue-deckが取りに行く。応答は`{"sha":"…"}`か`{"version":"…"}`のJSONで、`sha`（`commitSha`・`commit`）があればSHAだけで判定し（7文字以上の前方一致可）、無いときだけ予約した版と比べる。`https`の公開ホスト名だけを受け付け、リダイレクトは追わない（サーバーから内部へ到達させないため）
- **人の確認**: 公開済みで止まっている候補へ後から検証を付ける正規の経路。何で確かめたかを10文字以上で書いて記録する。**記録しただけでは完了にせず**、公開URLが別の版を返している間は完了にならない（機械の観測を人の申告より優先する）。deployするrepoでは対象コミットのdeploy成功が前提
- 登録・確認はどちらも、対象repoの**admin/maintain権限**を持つ利用者だけ（`POST /api/repositories/release/production-verification`。`role_name`で見分ける）。受け付けた後に本番反映の進行を1巡回し、証拠が揃えばその場で完了→版のタグ記録→`activeKey`の解除まで進む
- **取得できない・SHAが一致しない・旧版が応答した・deployが成功していない**ときは完了にしない。deploy成功後は期限を過ぎても証拠を待つが、待っても進まない状態は「稼働確認が停止（理由）」として出す（#4712。次節）
- 完了にした方式と証拠（run URL・照合した応答・Release URL・確認内容）は`ReleaseProductionCheck.method`・`evidence`に残し、書き換えない
- 恒久的には、各repoのdeploy.ymlへ稼働SHAの照合を足せば従来の方式で自動的に完了する。その改修はrepoごとのIssueで行う（このIssueでは他repoを触らない）
- リリース完了系列（#4480）・本番復旧系列（#4007）の追跡は従来の`hasVersionVerification`のままで、上の経路で候補が完了しても系列側は`version_unverified`で人へ渡ることがある
- **稼働確認を進めるのは巡回で、系列の有無を問わない**（#5404）。pollerの`POST /api/repositories/deploy-recovery-series/sweep`に相乗りした`runRcProductionSweep`（`src/lib/release-rc-reconcile.ts`）が、枠（`activeKey`）を持つ`deploying`・`verifying_production`の候補を、候補ごとに60秒に1回（`ReleaseProductionCheck.lastObservedAt`で間引く）`advanceProduction`へ渡す。以前はリリース完了系列の巡回・画面の読み込み・開始方式の再確認しか呼ばず、系列は「候補の照合→本番追跡」を1巡に1回だけ行っていたため、同じ巡回で候補が`awaiting_approval`→`deploying`へ進んだだけのまま本番追跡がデプロイ成功を見て系列を閉じると、候補は`deploying`のまま誰にも進められなかった（Aide RC-35）。系列側の照合も段階が変わる限り最大3巡続ける（`reconcileRcUntilSettled`）
- **稼働確認の区切りは省略しない。** 候補を`completed`にして次の候補の枠を空ける唯一の段で、deploy.ymlが稼働SHAを照合するrepoではデプロイ成功の直後に自動で済む。工程表示では、デプロイが成功して段階がまだ`deploying`の間は「稼働版の確認待ち」（自動の待ち）として出し、「まだ」にしない

### 稼働確認が止まったときの表示と、次の候補による確認（#4712）

#4713の判定が完了でないとき、**待てば進む（スピナー）のか、待っても進まない（原因と操作を出す）のか**を純関数`decideProductionStop`（`src/lib/release-production-stop.ts`）が決め、止まった理由を`ReleaseCandidate.productionStopReason`（詳細は`productionStopDetail`）へ記録する。候補の状態は「稼働確認中」ではなく`production_stopped`（「稼働確認が停止（理由）」）になり、PCの公開準備パネル・スマホの「次の操作」・開始判定（`classifyRcBlock`の`production_stopped`）が同じ文面`PRODUCTION_STOP_TEXT`で原因と操作を出す。

| 理由 | 表示 | 判定の元 |
| --- | --- | --- |
| `contract_missing` | 証拠未設定 | deploy成功後に証拠が無い（照合の無いrepo）・配布workflowが無い |
| `version_mismatch` | 旧版が応答 | 公開URLが別の版を返す |
| `evidence_unreadable` | 取得不能 | 公開URLを読めない |
| `version_unverified` | 照合未完了 | 照合付きのrepoで照合ジョブの成功を確かめられない |
| `deploy_not_started` / `deploy_failed` / `deploy_cancelled` | デプロイ未起動・失敗・取消 | 対象コミットの**最新の**deploy run（1回目の失敗は15分だけ再実行を待つ） |
| `source_unpublished` | 公開未確認 | ソース公開を期限（60分）までに確認できない |

- **記録は確定ではない。** 次の巡回で証拠が揃えばそのまま完了し、再実行が始まれば記録を消して進行中へ戻す
- 「稼働確認をやり直す」（`POST /api/repositories/release/rc` `action=recheck_production`）は待ち時間の起点（`productionCheckStartedAt`）を今に取り直して1巡確かめるだけで、**証拠を代わりに書かない**
- **証拠未設定の候補は、照合付きの次の候補で確かめられる（循環の回避）。** 照合を入れるにも次の候補を公開するしかないので、停止理由が`contract_missing`で、developの`deploy.yml`が照合を持ち、後続の確認を待つ候補が他に無いときだけ（`decideSuccessorStart`）、開始判定は`blocked`ではなく`candidate`に`successorOf`を添えて返す。開始すると旧い候補は`activeKey`から`successorProofKey`（repoごとに1本・一意制約）へ移る。**完了・取消にはしない**（段階・版の予約・履歴・developへの同期の追跡はそのまま）
- 後続の確認を待つ候補は、mainの**最新の**deployが成功し、そのコミットの`deploy.yml`が照合を持ち、照合ジョブが成功し、旧い候補のマージコミットを祖先に持つと確かめた時点で（`observeSuccessorProof`）、方式`successor`（後続の版の稼働SHA照合）で完了する。照合付きの候補が完了した巡回で、待っている候補を確かめ直す
- **系列の外で本番が復旧したときも、同じ証拠で閉じる（#5633）。** 人が別PRで復旧すると、止まった候補のdeployは失敗のまま残り、「稼働確認が停止（デプロイ失敗）」と再デプロイの案内が出続ける。停止理由が`deploy_failed`・`deploy_cancelled`・`deploy_not_started`・`version_unverified`・`evidence_unreadable`の候補にも`observeSuccessorProof`を当て、成立したら方式`successor`で完了する（`canCloseBySuccessor`）。`version_mismatch`（公開URLが別の版を返している）とソース公開は代用しない。本番復旧の系列（`DeployRecoverySeries`）も、進行中のあいだ同じ観測で、失敗したコミットを含む後続の版の稼働が確かめられたら`recovered`（`stopReason: recovered_elsewhere`）で閉じ、修正Issueへコメントする（系列自身の本番反映のコミットは除く）。稼働版を照合できないrepo（`deploy_version_check`でない）は自動では閉じず、従来どおり人が確かめる
- **閉じられない間は、その理由を開始不可の理由に添える（#5638）。** デプロイ失敗などで止まった候補は次の候補を始めさせない（`successorProofKey`へは移さない）が、開始判定（`loadRcBlock`→`decideSuccessorStart`）が`observeSuccessorProof`で今の状況を観測し、「mainの最新のデプロイが実行中」「失敗している」「この候補自身のコミット」「照合が無い」「この候補を含まない」などの理由（`SuccessorProofWaiting`）と、揃えば自動で完了して開始できるようになることを出す。理由は記録せず、開始判定のたびに観測し直す。asset-managerのRC-84では、#5633が本番へ出る前は`deploy_failed`の候補を後続の版で閉じる経路自体が無く、巡回が何度照合しても停止の記録が変わらなかった（記録の更新が止まって見えたのはこのため）
- 開始判定は、developの方式が照合付きでなければ「公開後は公開URLの照合か人の確認が要る」ことを開始前に出す（`productionKindNotice`。開始自体は止めない）
- 新規アプリの雛形は`src/app/api/app-version/route.ts`と、gateへの`APP_COMMIT_SHA`の受け渡しを持つ。**照合はVPSのgate側（guchi-apps/vps#298）の対応待ち**なので、雛形の`deploy.yml`は照合を名乗らない（照合していないのに照合付きと判定されないよう`scaffold.test.ts`で固定している）。**共有workflowの参照タグを上げても、各repoの`deploy.yml`やAPIは配られない**ので、repoごとにIssueを立てて直す（car-careはguchi-apps/car-care#257）

### 公開を停止したリポジトリ（#5353）

アプリの公開をやめてVPSから撤去したリポジトリには本番が無い。それでも候補は「稼働確認が停止（証拠未設定）」で止まったまま`activeKey`を占有し、「担当: あなた」・手が要る件数・未リリース件数・まとめてリリースの対象にも残り続ける。そこで**公開停止を台帳`RELEASE_PRODUCTION_SUSPENSIONS`（`src/lib/release-verification-config.ts`。リポジトリ→根拠）で宣言する**。正はコードで、DB・画面の設定は持たない（導入台帳#4365と同じ方針）。

- **稼働確認は対象外として完了する。** `decideProductionEvidence`が種類・deployの成否より先に判定し、方式`publication_suspended`（「公開停止中（稼働確認の対象外）」）を返す。`advanceProduction`はdeployの追跡（`decideDeployRecoveryRelease`）も飛ばす。実機が無いので、deploy.ymlの失敗・未起動で止めても直す先が無いため。根拠は証拠の`suspendedReason`に残る。止まっていた候補は、台帳を含む版が本番（issue-deck）へ出た後、候補の画面を開いたとき（`GET /api/repositories/release/rc`が本番反映の進行を1巡進める）に完了し、`activeKey`も空く
- **リリースを開始させない。** `canTriggerRelease`をfalseにし、押せない理由は`production-suspended`（ボタンは「公開停止中」）。まとめてリリースの対象から外れる
- **ブランチ画面の集計から外す。** 未リリース件数は0件として扱い（`repositoryUnreleasedSummary`）、畳んだ行には「公開停止中」と出す。手が要る件数（`needsAttention`）には、リリース工程とデプロイ失敗を数えない。PRの問題（`pullRequestHealth`）は従来どおり数える
- **統合検証・全体レビューの対象からは外さない。** `RELEASE_VERIFICATION_EXCLUSIONS`（アーカイブ・リリース経路が無いrepo）とは別の宣言にしている。公開を停止していてもコードとテストは残っており、対象外にすると統合検証まで`not_applicable`で通ってしまうため
- **ブランチ画面の「表示しない」（#5087）では代わりにならない。** 並べ方を変えるだけで、`flow.repositories`と止まった候補の`activeKey`は残る
- 宣言する前の候補は、既存の「人の確認」でも完了できる（deployが成功し、公開URLが未登録か読めないとき。`mismatch`のときだけ確定できない）

**再公開するとき**は、台帳から行を消すPRをdevelopへ入れ、本番（issue-deck）へ反映する。消した後に作る候補からは、従来どおり稼働確認を求める（照合付きの`deploy.yml`か、公開URL・人の確認）。台帳が効いている間に`publication_suspended`で完了した候補の記録はそのまま残す。アプリ側の`deploy.yml`をVPSへ配る形へ戻すことと、`guchi-apps/vps`での配置の作り直しは、それぞれのリポジトリで行う。

### 二重実行しない

要求キーのユニーク制約・同じ候補への未完了を1本に絞る`pendingKey`・段階と状態の条件付き更新・早送りのみのpush・版の予約のユニーク制約・同じheadでバンプ済みなら何もしない、で重ねる。workflowの途中失敗・再起動・報告の重複・画面の二重押しで、バンプ・マージ・タグ・deployは二重に実行されない。

### 範囲外（別Issue）

callerへの`finalize_request`の配線と実リポジトリでの通し確認（段階展開）、TestFlight配布結果の記録は含まない。

## リリース画面の候補中心の並び（#4560）

本番PR詳細（`release-pull-request-overview.tsx`）とスマホリリースシート（`mobile-release-sheet.tsx`）は、候補の識別（RC-n・revision・base/head）→ 状態と次の操作 → 候補共通検証 → 公開対象 → 履歴の順に並べる。

- 候補共通検証の下に「検証の根拠」（`release-rc-evidence.tsx`）を置き、バンプ前（検証対象）とバンプ後（最終ビルド対象）のbase/headを分けて出す。引継ぎは元の結果と差分根拠を出し、バンプ後のSHAで実行したとは書かない
- 候補の改訂履歴は新しい順
- ブランチ一覧の束の見出しに「現在の本番版」「次のリリース候補」「旧方式で進行中」のバッジを出す（`branch-flow-view.tsx`）
- 未対応: リリース履歴から候補への導線・旧リンク解決は別Issueで扱う

## 現在の候補と次の操作を最上部に集約する（#4635）

#4560の並びを、ブランチ画面の「次のリリース」・本番PR詳細・スマホリリースシートで揃えた。**現在のリリース候補（RC名・状態・停止理由）と主操作 → 候補の検証結果 → 今回公開する変更 → 現在の本番版・履歴**の順で、本番版（本番稼働中・再デプロイ）は補足として後方に置く。

- **「リリース候補」（旧「今回公開する変更」）に出すのはリリース候補に入ったPRだけ**（#4787）。候補を作っていない未リリースの束は全レーンを、候補作成後にdevelopへ入ったレーンも、閉じたアコーディオン「developへ反映済み」（旧「リリース待ちのPR」）へ出す。分け方は純関数`splitLanesByReleaseCandidate`（`src/lib/branch-flow.ts`）が持ち、凍結後レーンの「作り直し」ボタンもそのアコーディオンの中に置く。Xcodeで実機へ反映するリポジトリは従来どおり凍結の前後だけで分ける。**mainへマージ済みで本番デプロイが終わっていない新方式のRC**は、openなリリースPRが無くても`deployingCandidate`（束の`pullRequest`とは別フィールド）を凍結基準にして同じ分け方をする（#5227。RC内の作業は`pending`のまま未リリースの束に残るため。デプロイ成功後は候補扱いをやめる。作り直し・検証表示の判定は`pullRequest`だけを見るので影響しない）。
- **流れ図の一覧は上流から下流へ「作業中」→「developへ反映済み」→「リリース候補」→「過去のリリース」の4つのアコーディオンに揃える**（#4830）。上の「次のリリース」カードに置いていた「次のリリースで反映」「反映待ち/実装中のPR」の件数は一覧と重なるため出さない。未リリースの3つはdevelopの上の話なので左のレールはdevelopの1本だけにし、mainのひし形と矢印も描かない。「過去のリリース」の中は版ごとに畳まず直前の版だけを平らに出し、「さらに表示」で1版ずつ過去へ続ける。出していない版に残る手作業は従来どおり別枠に出す。
- **工程と操作の判定は純関数`release-rc-action.ts`が1か所で持つ。** `decideRcPublish`（公開してよいか）を画面（`release-publish-action.tsx`）とマージAPI（`POST /api/issues/pull-request-merge`）が共用し、`describeRcPrimaryAction`が工程ごとの主操作を決める。「本番公開へ進む」を出す・通すのは、段階が`awaiting_approval`・ドラフトでない・PRのheadが公開準備の最終headと一致するときだけ。
- **サーバーの拒否（409）**: `rc_record_missing`・`rc_not_prepared`（公開準備前。次は検証→公開準備）・`rc_preparing`・`rc_draft`・`rc_pull_request_unobserved`・`rc_head_mismatch`・`rc_already_published`・`rc_cancelled`。応答に`next`と日本語の`message`を含め、GitHubのmerge APIの405（ドラフト）を利用者に見せない。ドラフト解除だけでは公開準備を飛ばせない。記録が引けない・ドラフト状態が未取得のときは推測で通さず拒否する。
- **検査対象は新方式（`release-rc/<番号>`）だけ。** 旧方式（`release-main/*`）はRC記録が無いため従来のゲートのみ（`rcSequenceOf(head.ref)`がnullなら検査しない）。
- 合格後・公開準備前の見出しは「公開準備へ進めます」（`describeFixOverview`の`publishBlock`）。公開準備中は「公開準備を進めています」。全体レビューの実行失敗中は「操作は不要です。自動で進みます。」を出さず、再実行へ案内する。
- **最新SHAの結果は現在結果。** `isPreviousVerificationResult`が、系列の状態でなく**表示中の検証結果の対象head**で修正前かを判定する。RCは同じPRのheadが進むため、最新headの失敗・合格を「修正前の履歴」へ隠さない。対象が未取得の間は現在の結果として見せない。
- 新方式で候補があるとき、正式版が決まる前は「未作成」でなく「正式版は未確定」と出す。

## 本番リリースの工程は1つの定義を全画面で共有する（#5076）

**工程の表示は純関数`resolveReleaseJourney`（`src/lib/release-journey.ts`）だけが決める。**
以前は工程の段の定義が5系統に分かれていた。

- ブランチ画面の6区切りバー（#4930。`release-progress-track.ts`）
- 公開段階（#4814。`release-publish-steps.ts`）
- 修正の自動継続の6段（`RELEASE_COMPLETION_STAGES`）
- `RcStatus`
- `PublishProgressStage`

そのうえ、PR一覧はリリースPRを無条件に「人のマージ待ち」と出していた。このため、承認後も止まって見えた。
前の2つ（6区切りバーと公開段階）は削除し、次の画面がすべて同じ関数の結果を出すようにした。

- ブランチ画面の畳んだ行・束の見出し・「次のリリース」
- PR：本番リリース一覧の行と代表状態
- 本番PR詳細の先頭
- ヘッダーの件数
- 件数API（`release-pending-merges`）・通知ベル・Push通知（`release-merge-push.ts`）

### mainマージ後の版とiOS配布欄（#5788）

- **mainマージ後の版は`journey.version`を読む。** マージ後は「次のリリース」の束が消える（次の変更の束があれば別物）ため、束の版は使わない。値は候補の公開準備の版（`ReleaseRcFacts.finalization.version`）、記録が無ければマージしたリリースPRのタイトルの版
- **`repository.release.latestVersion`で代用しない。** RCはタイトルに版が無く、公開した版（`consumed`の予約）で補う。段階が`deploying`へ進むまでは**直前に公開した版**のままで、その間は候補の記録も引けない（`loadDetachedRcFacts`は`preparing`・`awaiting_approval`を読まない）
- **iOS配布の欄に出すrunは、その版（`headSha`が束のmergeコミット）のものと実行中のものだけ。** iOS配布はWebのデプロイ成功後に起動するので、デプロイ中の直近のrunは前の版のもの

### 工程の区切り

区切りは**固定の7つ**: 作成→RC検証→公開承認→最終検証→mainマージ→本番反映→稼働確認。承認の前後で区切りの数・名前を変えない。

- **RC検証**: CI・統合検証・全体レビューは並行するので1区切りにまとめ、内訳を`checks`に並べる。修正系列（修正Issue→修正PR→取込→再検証）は「修正中」で出す。「修正の自動継続」が原因を調査中・修正とレビュー中の間も、修正系列（修正Issue）ができる前から「修正中」（担当は自動）にし、要確認を人の判断の番にしない（#5614。判断待ち・停止した系列は従来どおり人の番）
- **draftの候補（正式バンプ前）のCIは対象外**: draftの候補はチェックを読まない（#4916）。CIは最終検証の区切りで見る
- **旧方式の候補（`release-main/v*`）**: 公開承認・最終検証・稼働確認を「対象外」にし、分母から外す
- **develop同期は区切りに数えない**: 公開後の同期は本番PR詳細の「developへの同期」欄（#4641）に出す

### 状態と担当

状態は9つ: 済み・実行中・自動処理待ち・あなたの番・修正中・失敗・取得不能・まだ・対象外。

担当は見出しに選ばれた区切りの状態で決まる。

- **人**: あなたの番・失敗のとき
- **自動**: 実行中・自動処理待ち・修正中のとき
- **なし**: 取得不能のとき

**件数（ヘッダー・タブ・通知）に数えるのは担当が人のときだけ**（`isReleaseJourneyNeedingUser`）。したがって、公開承認待ち・承認の失効・自動公開の停止・稼働確認の停止は数え、承認後の自動公開・検証中は数えない。旧方式の候補だけは従来どおり人がmainへマージする。

### 入力（候補の記録）と取得不能

- 新方式の候補の記録は`src/lib/release-journey-facts.ts`がDBだけから読む（GitHub APIは増やさない）。読む記録は次のとおり
  - 段階・未完了のrevision
  - 最新の公開承認と自動公開の系列の待機・停止理由
  - 正式バンプ
  - 稼働確認の停止
  - 作り直し元
- 記録の載せ先は次のとおり
  - 開いたPR: `releaseChecks.rc`（PR一覧・PR詳細API）
  - PRに載らない候補（作成直後・マージ後）: `/api/branch-flow`の`releaseRc`
  - 操作後・進行中に取り直す値: `/api/repositories/release/rc`の`journeyFacts`
- **読めなかった項目は`releaseChecks.unavailableParts`で伝える。** 対象は全体レビューの段階・修正系列・候補の記録。読めなかった項目に支えられた区切りは「取得不能」にし、済みにも人の番にも数えない
- 画面の取得に失敗している間は、動いている区切りを取得不能にし、現在地の枠を点線にする

### 主操作は1つ

主操作を複数並べると、どれを押すべきか分からなくなる（#313で、承認の失効中に3つの主操作が並んだ）。そこで本番PR詳細・「次のリリース」の主操作は1つにした。

- 公開承認のボタン（公開準備パネル）を主操作にする
- 承認を経ない手動の「本番公開へ進む」は削除せず、「その他の操作」へ下げる。文言は「承認せずに本番公開へ進む」にした
- 「修正を自動で続ける」は、いまの主な次の手が修正（RC検証が人の番）のときだけ主操作にする。それ以外は「その他の操作」へ下げる
- 新方式の候補では、修正の自動継続の6段を出さない
- 承認の失効理由は先頭の工程の「いま」に1回だけ出す。承認カードには、失効の原因になった差分だけを残す

公開してよいかのサーバー側ゲート（`decideRcPublish`・`decideCompletionMerge`・マージAPI）は表示のために緩めていない。

## バンプ後の再検証の表示は検証ごとの状態から決める（#4640）

公開準備の「バンプ後の再検証・引継ぎ」は、`describeReverifyItems`／`decideReverifyPhase`（`src/lib/release-finalize.ts`）が検証ごとの状態から決める。**「再検証中」は実行中のジョブがあるときだけ**で、待機は「実行待ち」、終了済みの要確認は「要確認で終了」、失敗・未実施・対象変更はそれぞれ別の表示にする。最終CIの欄にはCI自体の状態だけを書き、未完了の検証は再検証の工程に検証名と理由を併記する。

全体レビューの要確認が統合検証の結果待ち時点の理由を保持し、統合検証が今は終了している場合（`isStaleReviewWait`）は、「前回レビュー時点の理由」として分け、冒頭の主操作を「最新の証跡で全体レビューを再実行」（#4632の再実行導線へ誘導）にする。指摘は消さず併記する。

### マージ済み候補の再確認（#4673）

開始方式の取得は候補の更新要求だけでなく、既存の公開準備・本番追跡も照合する。
`reconcileActiveRcPublication`は同一候補の段階が変化したときだけ最大3巡進める。
マージ、承認、検証の起動は行わず、最終検証・デプロイ・稼働確認の既存条件を維持する。
完了時に解放したactiveKeyを再取得し、その後develop同期ゲートを評価する。
GitHubのマージ事実は古いpreparing/awaiting_approvalより優先して表示するが、マージだけで完了にはしない。
再確認中は古い開始方式を隠し「確認中」を表示する。取得失敗はunknownとなり、候補なしとは扱わない。

## 新方式の公開フロー（#5712・#5713）

「公開する」の1回で本番反映と稼働確認まで終える作り直し。**旧方式は残し、切り替えはリポジトリ単位**
（`PublishFlowSetting`。切り替えられるのは`src/lib/publish-flow/branch.ts`の一覧にあるリポジトリだけで、
issue-deck・morrow〈#5881〉、棚卸しで対象にした9件〈#5919〉、quiz-live〈#6109〉。広げ方は[publish-flow-rollout.md](../publish-flow-rollout.md)）。切り替え中は旧方式の開始（画面・`/release`・`/release/preparation`・`/release/rc`の`create`）、
公開PRの手動マージ、公開ブランチの自動修復を拒む。進行中の公開があるとき・main向けPRが開いているときは切り替えられない。

### 記録と進め方

- 記録は`Publication`（状態`running`／`your_turn`／`done`／`cancelled`、工程、固定SHA、版、押した人）・
  `PublicationCheck`（head・baseのSHAごとの点検結果）・`PublicationEvent`（出来事の履歴）・
  `PublicationFix`（自動修正1回ぶん）・`PublicationQuestion`（質問と回答）
- 進める入口は`advancePublication`（`src/lib/publish-flow/advance.ts`）の1つ。次の1手は`decide.ts`の純関数。
  **何度呼んでも同じ結果**になり、`lockedUntil`で重複実行を防ぐ。呼ぶのは開始・確認の直後、統合検証と
  全体レビュー・自動修正の結果受信、`deploy-recovery-series/sweep`への相乗り
- ブランチは`release/<番号>`。旧方式の判定（`release-main/`・`release-rc/`）には当てはまらない

| 工程 | すること | 先へ進む条件 |
|---|---|---|
| 開始 | developの先端を固定し、ブランチとmain向けPR（本文に`## 対象issue`）を作る | — |
| 点検 | コンフリクト・CI・統合ビルド・全体レビュー・公開前の前提 | 全部合格（要確認は不合格）。版上げ前のCIは`version-tag-check`だけ外す |
| 版上げ | `release-flow-version.yml`を起動する | 点検済みSHAとの差分が版ファイル・更新履歴・iOSの版番号行だけ。それ以外が混ざれば点検へ戻す |
| 最終確認 | コンフリクトとCI（版タグ検査を含む）・必須チェック | 合格し、mainがheadに含まれる。**headのSHAを指定してマージ** |
| 本番反映 | `deploy.yml`の成功と稼働版の照合ステップを確かめ、`ensureDevelopSync`でmainをdevelopへ戻す | 稼働版の確認と同期の両方 |

- **baseかheadが点検済みの候補から変われば点検へ戻る。** mainのSHAだけが変わってheadが同じ場合も別の候補として扱い、
  版ファイルだけの追加とみなさない。全体レビューの免除もこの時点で解除する。
- **mainが先に進んだら**、承認し直さずmainをリリースブランチへマージコミットで取り込み（forceしない）、点検へ戻る。
  版上げ済みでも、版がmainより新しくタグが未使用ならそのまま使い、追い越されていれば上げ直す
- **止まったら**理由を出して`your_turn`にし、Push通知（種類は本番マージ待ち）を鳴らす。条件は毎回観測し直すので、
  CIやデプロイの再実行が成功すれば自動で先へ進む
- **中止**はmainへのマージ前だけ。PRを閉じてブランチを消す
- **共有workflow（`reusable-issue-labels.yml`）は、新方式の公開PR（head=`release/<番号>`）では本文の`## 対象issue`だけを
  `Release`・`Done`の対象にする**（#5744）。空（修正だけの公開など）は対象なしで、Project Statusからは探さない
- 稼働確認は`deploy.yml`の版照合（`app-version`）で行う。**照合の無い`deploy.yml`は、デプロイの成功を見届けてから
  利用者に「本番で動いているか」を聞く**（#6416。質問の種類`verify_production`）。以前は「deploy.ymlに稼働版の照合が
  無いため、稼働確認ができません」とだけ出して`no_resume`で止まり、マージ済みで中止も無いため画面から先へ進めなかった。
  デプロイ成功だけで完了にはしない（#4007・#4673）。詳細は下の「本番復旧」。照合を足すのは各repoのIssueで行う
- **`deploy.yml`の外で配備するアプリは、配備先が書くcommit statusで稼働を確かめる**（#6501。`publish-flow/external-deploy.ts`）。
  clip-hiveの`deploy.yml`はタグを作るだけで、配備はサブPCが行う。配備スクリプトは稼働版のSHAの一致を確かめてから
  マージSHAへ`clip-hive/subpc-deploy`＝`success`を書くので、これを照合の代わりにし、利用者には聞かない
  - 登録してよいのは、`success`の前に稼働版のSHAを照合する配備だけ。無い場合は先に配備側へ照合を足す
  - 失敗なら`deploy_failed`を聞く。Actionsの実行は成功しているので、再実行ではなく配備先でやり直すコマンドとログの場所を出し、
    修正の指示にもActionsのログが無いことを書く。やり直しが成功すれば質問を閉じて先へ進む
  - 結果が35分届かないとき（配備先の停止など）だけ`verify_production`を聞き、後から届けば質問を閉じる。起点は最新のstatusの時刻で、
    1件も無ければデプロイの実行の時刻。commit statusを読めなかったときは「届いていない」にせず次の巡回でやり直す
- **`deploy.yml`の無いアプリは、登録した確かめ方で本番反映を確かめる**（#6426。`publish-flow/manual-release.ts`）。
  以前は「deploy.ymlが無いため、稼働確認ができません」で止まった。**登録の無いリポジトリは今も止まる**
  （ファイルの消し忘れ・消失を完了扱いにしないため）。前の版へ戻す選択肢は出さない
  - どのアプリも、マージSHAでの登録した`workflow`の成功と、版のタグ`v<版>`のReleaseがマージSHAを指して
    公開されていることを確かめて完了する。利用者には稼働を聞かず（下のkakitoriの移行中の質問を除く）、候補用の記録`ReleaseProductionCheck`は作らない。
    404以外のAPI失敗は「未公開」にせず次の巡回でやり直す。「自動で直して再公開」の指示に添えるログもこの実行から取る
  - kakitori（#6447）: `ios-testflight.yml`。mainへのpushでTestFlightへ配布し、配布できた版にだけReleaseを作る
    （guchi-apps/kakitori#98）。実機の確認はリリース履歴の画面で版ごとに記録する（guchi-apps/kakitori#92）。
    以前の`verify_production`の質問が開いたままの公開は、実行が成功してReleaseがあれば、次の巡回で質問を閉じて
    完了する。実行が成功してもReleaseが無ければ、質問を文面を変えずに残し、利用者の「確認した」で完了する
    （#6455）。実行中・失敗なら質問を閉じ、登録した確かめ方に従う
  - pi0w: `release-artifacts.yml`（実機への配備は対象外）
  - agent-toban（#6532）: `release-artifacts.yml`。Windows用インストーラーをReleaseへ公開する（利用者のPCでの更新は対象外）
- **版ファイルの場所と読み方は、developの版上げcallerの`version-file`・`version-query`に従う**（#5919。無ければ
  `package.json`・`.version`）。`main`に版ファイルが無い初回公開は`develop`の版をそのまま使い、版上げを起動しない（#6427。
  版が読めないときは待たずに止める）。版の読み取り（`advance.ts`の`readVersion`）・版上げ後の差分判定（`isVersionOnlyDiff`）・
  前の版の読み取り（`recovery.ts`）が同じ設定を使う。kurashioの`frontend/package.json`のため
- **切り替えの確認**（`setPublishFlowEnabled`）は、版上げcallerと参照先の本体（#5886）に加えて、`issue-labels.yml`の
  参照タグが`workflows/v57`以上であることを見る（#5919）。古いタグのままだと公開PR（`release/<番号>`）のマージで
  Issueが`Release`・`Done`へ進まない

### 自動修正と質問（#5714）

点検は**全項目の結果が揃ってから**次の1手を決める（`fix-decide.ts`の`decideAfterChecks`）。

| 状況 | すること |
|---|---|
| CI・統合ビルド・全体レビューの指摘で失敗 | 自動修正（聞かずに2回まで） |
| 全体レビューが実行の失敗・指摘なしの要確認 | 1回だけ自動でやり直し、だめなら聞く（もう一度実行／レビューなしで公開／中止）。レビューが最後まで走って理由文を返したとき（確認不足など。再実行では直らない）は「指摘を直して再レビュー」を足しておすすめにし、修正セッションに直させてから全体レビューをやり直す（上限2回。#6061）。指摘0件で未確認範囲だけが理由のときは「公開後に確認して公開」も足す（未確認範囲をIssueへ起票し、この候補に限り全体レビューを免除）。実機・本番の外部サービスなどレビュー環境に無いものは再実行しても直しても同じ理由で止まり続けるため、理由文が公開後の確認を書いているか直す回数を使い切ったときは、これをおすすめにする（#6090。未確認を自動で合格にはせず、人が選ぶ） |
| 2回直しても解消しない・修正の費用が合計$30に達した | 聞く（方針を指定して再挑戦／後で直して公開／この変更を外して公開／中止）。「後で直して公開」はレビュー指摘だけが残るときに限り、指摘をIssueにする |
| 修正が認証・課金・Secrets・本番設定・データ削除を伴いうるDB変更に触れる | 取り込む前に聞く（この内容で直す／別の直し方を指定／この変更を外して公開／中止） |
| 修正セッションが仕様の選び方を決められない | 聞く（セッションが出した選択肢） |
| 公開の前に人にしかできない作業がある | 手作業Issueを起票して聞く（完了した／中止）。「完了した」はIssueのcloseを確かめてから続ける |
| mainの取り込みが競合する | 競合解消のジョブ。解消できなければ理由を出して止まる |
| 点検結果のコンフリクト・公開前の前提 | 理由を出して止まる |

手作業Issueと公開後の作業の重複判定は、題と内容の両方で行う。題が同じでも手順が違えば別の作業として記録し、同じ報告の
再処理では増えない。

- **修正はDeskMiniのジョブ`RELEASE_FIX`**（`scripts/run-release-fix.sh`）。依頼した時点の先端に直して
  `release-fix/<番号>-<回>`へpushするだけで、**リリースブランチへ取り込むのはサーバー**（`fix.ts`）。
  取り込んだらheadが変わるので点検からやり直す
- **指示には失敗の中身まで入れる**（#6306。担当はコマンドを実行できない）。統合ビルドは失敗したコマンド名に加えて
  検証結果の要約を`CheckResult.detail`で添える（画面の点検結果には出さない）。要約の抜粋はvitestの`FAIL`行と
  エラーを末尾より先に置く（末尾20行だけでは失敗テスト名が残らないことがある）。添付するCIログからは、版上げ前に
  必ず失敗する`version-tag-check`ジョブの行を除く
- **期限切れで終わったジョブへ遅れて届いた報告は、修正の結果として保存しない**（#5753）。ジョブは
  `already_finished`で上書きされないため、保存するとジョブは時間切れなのに修正は取り込まれる食い違いになる。
  その修正は「結果が届かなかった」失敗として扱う。保存した直後にジョブが期限切れになった競合も、受け口が
  ジョブの終了を書き込めなかった時点で保存を戻して揃える（`applyReleaseFixReport`→`finishReleaseFixReportDelivery`）
- **確認の要る変更かは差分のパスと中身で決める**（`fix-risk.ts`）。セッションの自己申告は使わない
- ランナーが使えるツールは`Read`・`Grep`・`Glob`・`Edit`・`Write`だけ（Bash・MCPなし）。指示にはレビュー指摘など
  リポジトリ由来の文が入るため。コミットとpushはスクリプトが行う
- 費用は`claude -p --max-budget-usd`（1回$10以下）で止め、実績が取れない回は上限を使ったものとして数える
- **回答は端末へ送らない。** サーバーが次の操作（直し直し・取り込み・やり直し・中止）へ読み替え、自由記述は
  新しいジョブの指示に足す
- 「全体レビューを使わない」（`Publication.waivedReview`）と答えても、CIと統合ビルドは外れない。**免除は答えた候補
  （`waivedReviewTarget`=base:head）だけ**で、mainの取り込みや修正で変われば解除して全体レビューを待ち直す（#5744）
- **ジョブの作成と`PublicationFix`への紐付けは同じトランザクション**（pollerが紐付け前のジョブを取らないように。#5744）
- **終了報告は保存してから後処理する**（#5744）。受け口はジョブを終了扱いにする前に`PublicationFix.report`へ保存して
  `reporting`にし、保存できなければ500を返して再送させる。起票・質問・developへのPRは公開の排他の中で行い、
  終わるまで公開を先へ進めない。失敗したら次の巡回でやり直す（PRはheadブランチ、Issueは本文の目印で二重作成を防ぐ）
- **質問を回答済みにするのは操作が成功してから**（#5744）。途中で失敗すれば質問は開いたままで、同じ回答をやり直せる。
  「前の版へ戻す」は起動の前に記録を残し、やり直しでは記録より後のデプロイ実行があれば起動し直さない。
  起動の成否が分からない（5xx・通信断）ときは5分待つ（#5745）。その間の再回答は断り、実行が現れれば回答なしで
  見届けへ進み、現れなければ記録を消して通常の確認へ戻す（失敗したデプロイの再実行が成功すれば完了する）。
  **この間は「自動で直して再公開」も断り**（戻すデプロイと修正だけの公開が両方本番へ走りうるため。#5748）、
  画面も「見届けています」ではなく「起動を確認しています」と出す（`PublicationView.rollbackUnconfirmed`）
- **headが同じでbaseだけ変わって点検へ戻すときは、前の対象の点検結果から出した質問を閉じる**（#5748。質問はheadの
  SHAでしか対象を持たないため、閉じないと古い質問を出し続ける）。仕様の選び方・危険な修正の確認・手作業は残す
- **後処理がGitHubに恒久的に拒まれたとき**（404・405・409・422。#5745）: 進行中の公開は「あなたの番」にして通知は
  理由ごとに1回、後処理は次の巡回でもやり直す（起票・質問を飛ばして先へは進めない）。終わった公開の後始末は
  打ち切り、developへ戻すPRが作れなければIssueへ、それもできなければ履歴と通知に残す
- 修正の状態の確定は読んだ時点の状態を条件にした更新で行い、遅れて届いた終了報告を上書きしない（#5745）
- 修正の結果を保存するのはジョブが実行中（`CLAIMED`／`RUNNING`）のときだけ（#5752）。期限切れ（`TIMEOUT`）・取消の
  後に届いた報告は捨て、ジョブと同じく失敗として扱う（費用は上限を使ったものとして数え、pushされたブランチは取り込まない）
- 修正だけの公開で、PR作成前に手作業を返した修正は、「完了した」の回答後に作り直す（#5745）
- **公開前の手作業には、公開した後にしか確かめられない確認を入れない。** 公開はIssueのcloseを待つので、
  混ざると互いに待ち合う（guchi-apps/aide#993）。修正エージェントはその確認を`postRelease`へ分け、起票する本文にも
  断りを足す。混ざった場合は手作業セッションが別Issueへ分けてからcloseする
- **既にある手作業Issueは起票し直さない**（#6205）。修正エージェントは点検のやり直しのたびに同じ作業を言い換えて
  報告するため、本文の目印（題＋本文のハッシュ）では見分けられず、同じ手作業が何件も立っていた。修正（`fix`）の依頼には、
  この公開で起票した手作業（close済みも「完了」として）とリポジトリで開いている`71.manual-step`の一覧を
  「起票済みの手作業」として足し（`release-fix-context`）、エージェントは同じ目的の作業を`manualSteps[].issue`に
  その番号を入れて返す。サーバーは一覧に載っている番号だけを使い回し、この公開の作業として記録する。
  **題では照合しない**（#5744。題が同じでも手順が違えば別の作業）。runnerのスキーマに`issue`が無い古いpollerでは
  一覧を読んでも番号を返せないので、効くのは「更新して再起動」の後
- 全体レビューの差分再レビュー（前回の指摘の解消と修正差分に絞る）は、公開が取り込んだ修正の記録でも成立する
- **反映にはpollerの「更新して再起動」が要る**（`DISPATCH_POLLER_VERSION=44`。未対応なら「あなたの番」に理由を出す）
- **この変更を外して公開**: 指定されたPRのマージコミットをリリースブランチで打ち消し（Claudeは使わない）、
  直すIssueを起票する。**打ち消しはmain経由でdevelopへも戻るため**、公開後に打ち消しを打ち消すPRをdevelopへ作る
- **develop戻しの競合**: 同期ブランチへ解消を取り込み、CIの合格後に**解消した先端のSHAを指定して**マージする
  （`ensureDevelopSync`の自動マージは、解消コミットを積んだ同期PRを対象にしないため）
- **中止**したとき自動修正を取り込んでいれば、その修正だけをdevelopへ拾い上げるPRを作る（版上げ・mainの取り込みは含めない）
- developへ戻すPR（`release-fix/*`）が自動で作れない場合は、対象コミットを書いたIssueを起票する
- **公開後の作業**: 全体レビューの止めない指摘は完了の直前に1件のIssueへまとめる（同じ指摘がopenなIssueにあれば
  足さない）。修正セッションが気付いたものはその都度、同じ公開のIssueの本文へ追記し、公開は止めない（`tasks.ts`）
- **「公開後に対応すること」の実装は、公開の完了後に自動で起動する**（#5896・`post-release-launch.ts`）。pollerの巡回
  （`deploy-recovery-series/sweep`）が、既定のエージェント・モデルで巡回してきたホストへ起動ジョブを積み、`11.local`を付ける。
  本文に進め方が無ければ、積む前に足す。対象は次のすべてを満たすIssueだけ
  - `done`で完了から24時間以内の公開のもの。修正だけの公開は、引き継ぎ元（`originPublicationId`）の分も含める
  - 題が「公開後に対応すること」で始まる。「公開後に直す: …」「公開から外した変更を直す」「…・手で対応」と、旧方式の
    全体レビュー判断が作るIssueは起動しない
  - open・進捗が未着手・`11.local`と`00.check-user`が無い・起動ジョブが一度も無い・次枠実行の予約が無い（手元や
    画面で始めた実装を二重に起こさないため）
  - ホストの都合で積めなければ次の巡回でやり直す。起動ジョブが失敗した場合は自動でやり直さないので画面から実行する
  - 積めない理由は公開の履歴に残す（同じ理由は1回。起動中の例外はエラー文面が変わっても1回）。起動しないまま24時間を
    過ぎたら、自動起動をやめたことを対象Issueのコメントと履歴で1回だけ知らせる（完了から7日以内。巡回が一度も届かず
    失敗の記録が無い分も含み、その時点で上の対象の条件を満たすIssueに限る。#5905・#5915）
  - 起動後に`11.local`を付けられなくてもやり直さない（起動スクリプトがセッション開始時に付け直す）。履歴には残す
  - 前の版へ戻して終わった公開（`cancelled`で引き継ぎ先なし）の分は起動しない
  - 本文に足す進め方は、人を待つときの止まり方を明記している（#6100）。判断は`AskUserQuestion`で聞く。選択肢で
    聞けない相談はIssueコメント＋`00.check-user`＋`01.check-blocked`で止まる。文章で問いかけて終えない
    （#5875では「残りは画面の操作が必要」と書いて終わり、ラベルも質問も残らなかった）。進め方は目印のある本文を
    書き換えないため、**文面の変更は以後に起動するIssueにだけ効く**
- **公開画面の「起票した作業」は、各Issueのいまの状態を出す**（#6100・`task-state.ts`）。公開後の作業は公開の完了後に
  無人で起動するので、質問待ちになっても公開画面だけを見ている人には気付けなかった。判定は新設せず、一覧・詳細と
  同じ`resolveIssueAttention`へ、DBの写し（Issueのラベル・state、`SessionQuestionRequest`の`WAITING`、
  `DispatchSession`の状態・activity）を写す。closeしたIssueは「完了」。`00.check-user`が付いているのに他の判定が
  人の番を言わないとき（`01.check-blocked`など）は「確認待ち」。完了した公開の枠には、人を待つ作業があれば注記を
  出す。読めなかったときは公開の表示を止めず、状態を出さないだけにする
- **「後で直して公開」「この変更を外す」の起票**（`fileFollowUp`）は、同じ目印（同じhead・同じPR）のopenなIssueが
  あれば、内容が違うときだけ本文へ追記する（#5748。内容の目印`publication-followup-content`で二重に足さない）
- ランナーの`mode`は`fix`・`merge`・`sync`（Claudeを使う）と`drop`・`reapply`・`salvage`（gitの操作だけ）

### 公開画面（#5715）

**旧「ブランチ」画面を「公開」画面に置き換えた**（PCのサイドメニュー・スマホ下部タブとも「公開」。URLは`pane=flow`／
`mscreen=flow`のまま）。左が全アプリの一覧、右（スマホは行を開いた下）がリポジトリごとの1画面。

**一覧は名前順で、リンクから来ても並びを変えない**（#5970）。「公開画面で見る」・通知などの
リンク（`publishScreenHref`）は、一度きりの`flowrepo=<owner/repo>`で開く。画面はその行を開き
（2ペインでは右へ出す）、行が一覧に現れた時点で画面内へスクロールして数秒強調し、`flowrepo`を
URLから消す。以前は左メニューの絞り込みと同じ`repos`で来ていたため、そのリポジトリが先頭へ寄り
（#1750）、URLに残る間は並びが崩れたままだった。また、新方式の公開が動いている行には旧方式の
リリース工程・デプロイ状態のピルを重ねない（どちらも「本番反映中」になり2本並んでいた）。

- **新方式に切り替えたリポジトリ**は、リポジトリ画面の先頭に`PublishRepositoryScreen`
  （`src/components/dashboard/publish/`）を出し、公開前（未公開の変更・「公開する」）／進行中（5工程・点検・
  中止）／あなたの番（質問と選択肢・確認）／完了（公開した版と内容・起票した作業）を同じ場所で切り替える。
  下には「作業中のPR」「公開中のバージョン」「過去のバージョン」を別々の開閉カードで並べ（閉じたまま件数などを出す。#5925・#6160）、旧方式の「次のリリース」カード・準備の帯・未公開の束は出さない。
  - 公開作業中に今回の公開に入らないPR（開始後にdevelopへ入った・公開から外した。修正だけの公開中は未公開の全部）があれば、先頭に「公開待ちのPR」を出す。判定は`publishWaitingChanges`（`src/lib/publish-flow/pending.ts`）
  - 「公開中のバージョン」は本番の版と一致する束。修正だけの公開などで束が本番の版より古いときは「含まれる作業PRはありません」とし、束は過去へ回す。デプロイ失敗・切り戻し中は「最新のバージョン」にして理由を出す
  - 閉じたカードと未公開の束にある未完了の手作業は、下の「残っている手作業」に出す
  一覧の行には同じ状態のピルが出る
- **旧方式のリポジトリ**は従来どおりの節を出す（同じリポジトリで新旧を同時に動かさないため、混ぜない）
- **公開するPR**（#5904）: 進行中・あなたの番は、「その他の操作」を含む枠の下・履歴の上に、この公開の対象
  （`Publication.contents.pullRequests`。開始時に固定した分）を開いたまま並べる（6件目以降は「残りN件も表示」）。
  リリース用ブランチ（同期PRなど）は`contents.systemPullRequests`として保存して画面から除き、「変更を外す」で
  外したPRは取り消し線にして件数に数えない。この項目が無い古い記録は同期PRも並ぶ
- **出来事の履歴**（#5904）: 枠全体が押せる開閉行にし、閉じていても件数と最新の出来事を出す
- **版の上げ方は画面で選ばない**（#5867）。`release-flow-version.yml`が差分から決める（メジャーも判定対象）。
  サーバー側の受け口（`Publication.bumpKind`・workflow入力`bump_kind`）は残してある
- **見た目は旧方式の本番リリース工程と揃える**（#5867）。区切りバー・点検の札・「いま・担当・次」の枠・色と記号の約束は
  `release-step-parts.tsx`と`release-step-state.ts`にあり、新旧が共有する（旧方式を片付けるときも残す）。主操作は1つで、
  「中止」「旧方式へ戻す」は「その他の操作」へ畳む。工程の表示は`src/lib/publish-flow/journey.ts`の純関数が決める:
  - 済みは`step`の並び順だけで決めない（修正だけの公開は自動修正から始まり、マージ後の競合解消でも`step`が戻る）。
    マージ済みなら最終確認まで済みで、いまの工程は本番反映
  - 開いた質問が`deploy_failed`で`status`が進行中なら「再実行中」（#5878）。`advance`は再実行がまた失敗すると
    「あなたの番」へ戻すので、そのとき要修正（赤）になる。戻すデプロイの起動を確かめられていない間は要修正のまま。
    develop戻しの競合解消のジョブが終わったら`step`は`release`へ戻す（同期PRのCI待ちを「解消中」と出さない）
  - 巡回を繰り返しても進まない停止は`reasonKind=no_resume`にし、「次」に「自動で続きます」と出さない
    （`PublicationView.autoResume`。#5878）。停止理由を足すときはどちらかを選ぶ
  - 工程の時刻は工程の切り替えの出来事（`PublicationEvent`）と修正の終了時刻から読む。点検し直しより前の記録は使わず、
    記録が無い工程は出さない
- **まとめて公開**: ヘッダーの「まとめて公開」から、公開前で変更のある新方式のリポジトリを選び、1件ずつ「公開する」を送る。新方式に対応できても旧方式のままのリポジトリは、行を消さずに未公開の件数と「公開画面で新方式へ切り替えると選べる」案内を出す（#5856。消していた頃は、未公開の変更があるのに一覧が空で「選んだ0件」だけが出た）
  拒まれたものは理由をダイアログに出す
- **未公開の変更**はブランチ画面と同じ材料（`releaseGroups`のうちmainへ届いていない束の、developへマージ済みの作業PR）から
  拾う（`src/lib/publish-flow/pending.ts`）。追加のGitHub APIは使わない
- **状態の取得はリポジトリごとに1本**（`use-publish-flow.ts`のモジュール内の共有状態）。行・画面・ダイアログが同じ値を読む
- **通知は「あなたの番」と公開完了だけ**（`push.ts`）。開く先はそのリポジトリを開いた公開画面（`publishScreenHref`）。
  通知の種類は「あなたの番」が「本番マージ待ち」（`release-merge`）、公開完了が「リリース完了」（`release`。#6002）で、
  それぞれの設定をOFFにすると届かない。Discordチャンネルへのリリース投稿はこの設定を見ない。
  スマホのリリースシートは新方式のリポジトリでは操作を出さず、公開画面への案内だけを出す
- **PR一覧での公開PR（`release/<番号>`→main）**（#5900）。PR一覧では「本番リリース」ビューにだけ出し、代表状態は
  公開の記録（`Publication`）から決める。進行中は「公開中」、あなたの番は「公開: あなたの番」と理由の1行目、記録が無いときは
  「公開画面で確認」と出す。マージ待ち・ベルに出すのは、あなたの番のときだけ。PR一覧の集約CI（全チェックのまとめ）は見ない。
  版上げ前は`version-tag-check`が必ず落ちる（版がまだ既存タグと同じため）ので、「CI失敗」と出ると公開画面の点検
  （版上げ前はこのチェックを除く）と食い違うため。カードのCI・コード・競合のマスと、詳細の「マージする」も出さず、
  公開画面へ案内する。表示の判定は`src/lib/pull-request-publication.ts`
- **公開PRかどうかの判定は`isPublishPullRequest`（`src/lib/publish-flow/branch.ts`）の1か所**（#5922）。ブランチ名に加えて
  `supportsPublishFlow`を見るので、対象外のリポジトリの`release/<数字>`は通常のPRのまま。AIDE向け開発状況サマリも
  同じ判定で、公開PRの集約CIは失敗に数えず、あなたの番だけを人のマージ待ちに数える
- **「公開から外した」変更は、その版で公開済みにしない**（#5922）。ブランチ画面とPR詳細の本番反映表示は、適用済みの
  `drop`修正にあるPR番号をその公開の運び手から除く（`findCarryingRelease`）。戻すPR（`publishReapplyTitle`のタイトル）が
  developへマージされた後に凍結した公開が運ぶ。戻した記録が見つからないまま次の公開が出ていれば、版は言わない。
  戻すPRを自動で作れず人が手で戻した場合もここに当たる
- **版は公開の記録から引く**（#5922）。公開PRのタイトルには版が無い。本番の版（「本番 v…」）は、直近の通常公開より後に
  mainへ入った修正だけの公開（hotfix）の版まで進める

### 本番復旧（#5715）

**デプロイか稼働確認が失敗したら「あなたの番」にし、「自動で直して再公開」と「前の版へ戻す」（戻せるアプリのみ）を
並べて聞く**（質問の種類`deploy_failed`。判定は`src/lib/publish-flow/recovery-decide.ts`、GitHubを読むのは`recovery.ts`）。
聞いている間にデプロイの再実行が成功すれば、質問を閉じてそのまま先へ進む。mainへマージ済みなので「中止」は出さない。

| 回答 | すること |
|---|---|
| 自動で直して再公開 | 失敗した公開を「修正だけの公開へ引き継いだ」として閉じ（`cancelled`）、mainの先端から**修正だけの公開**（`Publication.kind=hotfix`・`originPublicationId`）を作る。失敗したジョブ名とログの末尾（秘密値は伏せる）を修正の指示に入れる |
| 前の版へ戻す | `deploy.yml`を`rollback_ref=v<前の版>`・`rollback_request=<公開のID>`で起動し（`rollbackTag`・`rollbackRequestedAt`）、実行名にこのIDを持つ実行の成功と稼働版の照合を見届ける（同じSHAの他のデプロイは数えない）。mainをdevelopへ戻してから「中止（前の版へ戻した）」で閉じる。今回の変更はmain・developに残る。**戻すデプロイが失敗するか15分経っても始まらなければ、記録を消して同じ質問を出し直す**（#5748） |
| 自由記述だけ | 直し方の指示として、自動で直して再公開する |

**照合の無い`deploy.yml`では、デプロイが成功したら「本番で新しい版が動いているか」を聞く**（#6416。`verify_production`、
`verifyProductionQuestion`）。

| 回答 | すること |
|---|---|
| 確認した | 回答（マージSHA・`answerKey=confirmed`・回答者・時刻）を根拠に、developへ戻して完了する。出来事とPush通知は「利用者の確認で」と書き、機械で照合したように書かない |
| 動いていない: 自動で直して再公開 | **症状の記入が必須。** 失敗した実行もログも無いので、「デプロイは成功したが利用者が動いていないと報告した」と症状を指示にして修正だけの公開を作る |
| 自由記述だけ | 受け付けない（「動いていました」と書いて出し直しが始まらないように） |

- 確認の質問は**最新のデプロイが成功している間だけ開いておく。** 再実行中になれば閉じて待ち、失敗すれば閉じて
  `deploy_failed`を出し、成功に戻れば`deploy_failed`を閉じて確認の質問を出し直す。完了するのは、同じマージSHAへの
  「確認した」があり、最新の実行が成功のときだけ
- **照合の無いrepoでは「前の版へ戻す」を出さない**（`decideRollback`の`versionChecked`）。戻した版も照合できず、
  戻すデプロイの見届け（`runRollback`）で再び止まるため

- **修正だけの公開**は`release/<番号>`をmainの先端から作り、先に修正ジョブを通す（差分が無いPRは作れないため）。
  修正を取り込んだらmain向けPRを作り、以降は通常の公開と同じ5工程（点検→自動修正→版上げ→最終確認→本番反映）を通る。
  修正が作れなければ「あなたの番」で止まる
- **前の版へ戻せる条件**: `deploy.yml`が入力`rollback_ref`・`rollback_request`を持ち、`run-name`に`rollback_request`を入れる（`isRollbackCapableWorkflow`）、マージ前のmainの版の
  タグ`v<版>`がある、そのタグから今回のマージまでに`prisma/migrations/`の変更が無い（`decideRollback`）。戻せないときは
  理由を質問の補足に出し、選択肢から外す
- **戻すデプロイの実行は題で引く**（#5748）。mainで起動するので実行の`head_sha`は起動時点のmainの先端になり、
  マージ後にmainが進むとマージコミットのSHAでは見つからない。手動起動の実行を新しい順に読み、`run-name`
  （`rollback <タグ> <公開のID>`）で選ぶ（`fetchRollbackRuns`）
- **SHAでデプロイの実行を引く他の判定は、戻すデプロイを数えない**（#5748。`src/lib/deploy-rollback-run.ts`）。
  戻すデプロイは今回のマージコミットのSHAで走りながら古い版を配るため、数えるとそのSHAの版が本番へ出たと取り違える。
  `fetchDeployRunsForSha`（候補の稼働版の確認・リリース完了・本番復旧系列・公開フロー）、後続の版による確認の
  `fetchLatestMainDeployRun`、未リリース版の表示の`fetchDeployRunForSha`が題で除く
- `deploy.yml`の`rollback_ref`は形式（`v<数字>.<数字>.<数字>`）をtagジョブで検査し、全ジョブのチェックアウトをその版に揃え、
  `.env`の`APP_COMMIT_SHA`もチェックアウトした版のSHAにする（稼働版の照合が戻した版で通るように）
- **公開の外で起きたデプロイ失敗**（再デプロイ・旧方式で入ったmain等）は、公開画面の「本番デプロイが失敗しています」から
  「自動で直して公開」で修正だけの公開を始める（`POST /api/repositories/publish-flow`の`hotfix`）。新方式のリポジトリでは
  旧方式の本番復旧系列（デプロイ失敗の帯の「リリース完了まで進める」・既存PRからの復旧）を出さず、
  `POST /api/repositories/deploy-recovery-series`も拒む。再デプロイのボタンは残す

### 条件付きの自動公開（#6229）

本番反映待ちのPRが溜まっても、人が「公開する」を押すまで本番へ出ないため、**全リポジトリ共通の条件**で巡回が公開を開始できるようにした。設定は歯車の設定「自動化」の「自動公開」だけにあり（`AppSetting.autoPublish*`・`/api/settings/auto-publish`）、リポジトリごとの条件は持たない。対象は新方式へ切り替えたリポジトリ全部。

- **発火の式**: 「(公開を進めるPRがある または 未公開の作業PRがN件以上 または 最古の未公開からH時間) かつ 最後の作業からM分 かつ 作業中なし」。M・Sは分、Hは時間（#6265）。H・Mは0で「使わない／待たない」、「作業中なし」は設定で外せる。「公開を進めるPRがある」（#6252）は件数・最古と同列の発火理由（`reason: "feature"`）で、「最後の作業から」「作業中なし」の関門は迂回しない。設定（`autoPublishFeatureTrigger`）でOFFにできる。判定は純関数`decideAutoPublish`（`src/lib/publish-flow/auto-start.ts`）、材料の収集と開始は`runAutoPublishSweep`（`auto-start-run.ts`）で、`deploy-recovery-series/sweep`の`advance`の前に相乗りする
- **件数の定義は公開の「公開するPR」と同じ**: `compare main...develop`の件名から`publishWorkPullRequests`（`decide.ts`。`parsePublishContents`から`parseSystemPullRequests`を除いたもの）で数える。公開画面の「未公開の変更」（`publishPendingChanges`）はブランチ画面の材料から作るため、取り込みの途中などで数がずれることがある。発火はサーバー側の数で決まり、公開画面の1行にもその数を出す
- **公開を進めるPR・まとめて公開のPR（#6252）**: 未公開の作業PRごとに`decidePublishIntent`（`publish-intent.ts`）で決める。PR本文の印`<!-- issue-deck-publish:now -->`／`<!-- issue-deck-publish:batch -->`を最優先し（実装エージェントがPR作成時に書く。人が書き換えれば直せる）、無ければブランチ名`issue-<番号>`の対応Issueの種別ラベル（`50.feature`・`51.improvement`・`52.performance`・`53.accessibility`・`31.security`は`now`）、どちらも無ければ`batch`。まとめて公開のPRだけのときは従来の件数・最古の待ち時間で公開する（細かな修正で都度公開しない）。本文は判定のたびに取ると件数ぶんのAPIを使うため、プロセス内で1時間控える。判定結果は`autoLastResult.intents`に残し、公開画面の未公開一覧にPRごとのバッジとして出す
- **作業中・最後の作業**: 作業中は、develop向けのopenなPR（リリース用・システムブランチを除く）と、`DispatchSession`がALIVEのセッション。ただし`autoPublishStallMinutes`（既定60分、0で常に数える）以上動きの無いもの（PRは`updated_at`、セッションは最後の動き）は作業中に数えない（#6252。質問待ちのまま止まったセッションで公開が保留され続けないように）。最後の作業は、developの最新コミット（mainに無いもの）・`ImplementationRun.startedAt`・セッションの最後の動きのうち最も新しい時刻。セッションの最後の動きは`activityAt`・`stepSeenAt`（無ければ`firstSeenAt`）の新しい方で、`lastReportedAt`は使わない（pollerの約60秒ごとの報告で起動中は常に新しくなるため。#6267）。ただしターンの途中（様子が`WORKING`か未申告、または`RESPONDED`の後にツールが走っている）で停滞の引き上げ（`interruptedAt`）が無いものは今動いているとみなす（長いコマンドの実行中はフックが飛ばず時刻が止まるため）。判定は`sessionLastMovedAt`（`auto-start.ts`）。人の手元の作業は拾えない
- **承認の根拠**: 自動公開をONにした人が承認者になり、開始した公開の`startedByUserId`もこの人にする。ONにした人と時刻は`autoPublishEnabledByUserId`・`autoPublishEnabledAt`に残し、条件の変更では書き換えない（OFF→ONでだけ書き換える）。開始した公開の`Publication.autoTrigger`に、根拠（ONにした人と時刻・条件・判定時の件数と経過時間・発火した条件・developの先端）を残す。開始の直前に、ONにした人がそのリポジトリへ今もアクセスできるかを確かめ、できなければ開始しない
- **失効**: 自動公開がOFFになった、またはONにした人が変わったら、自動で始めた公開はmainへのマージ前に「あなたの番」（`confirm`）で止まる（`isAutoTriggerRevoked`。`tick`の冒頭と`runFinal`のマージ直前の2か所で見る）。「確認して公開を続ける」を押すと、押した人と時刻を`autoTrigger.confirmedAt`・`confirmedByUserId`に残して以後は失効を問わない。mainへマージした後の工程は止めない
- **同じ内容では開始し直さない**: 開始したdevelopの先端を`PublishFlowSetting.autoLastTriedSha`に残す。中止・停止した公開と同じ先端では、developへ新しい変更が入るまで待つ
- **間引きと結果**: 判定はリポジトリごとに10分に1回（`autoLastSweepAt`の条件付き更新で排他）。結果は`autoLastResult`に保存して公開画面に1行で出す。`wait`は条件を満たすのを待つ状態で、人の対応は要らない。`blocked`は人の対応が要る状態（ONにした人が不明・アクセスを失った・main向けPRが開いている・GitHubから取得できない）。一時的な取得の失敗は保存せず、次の判定でやり直す
- **使用枠が足りなければ開始しない（#6278）**: 発火の式を満たして開始する直前に、AIの使用率を確かめる（`auto-start-usage.ts`）。5時間枠が`autoPublishMaxFiveHourPercent`（既定80%）以上、週間枠が`autoPublishMaxWeeklyPercent`（既定90%）以上、または上限に達して拒否されていれば`wait`にする。0はその枠を確認しない。Claudeは常に見て（自動修正`RELEASE_FIX`と版上げが、レビュー担当に関係なくClaudeを使う）、本番レビューの担当がCodexならCodexも見る。使用率を取得できないときも開始しない。リセット時刻を過ぎた枠は使わず、Codexは古い値でもリセット前なら最後の値で判定する。見送りは`autoLastTriedSha`に残さないため、枠が戻れば次の判定で開始する。APIの残高と月次クレジットは残量を取得できないので見ない。手動の「公開する」と開始済みの公開は止めない
- 時間帯の制限（深夜は公開しない等）とリポジトリ単位の除外は持たない
- **統合ビルドは1ホスト1本ずつ**（#6252）: 複数のリポジトリで公開が同時に始まると、点検の統合ビルド（`RELEASE_VERIFY`）が同じホストへ集まり、CPUを使い切る。制御系ジョブは同時実行の枠（`dispatchConcurrency`）の外なので、claimで個別に絞る（`src/lib/dispatch/release-verify-serial.ts`）。同じホストに`CLAIMED`／`RUNNING`の統合ビルドがあれば払い出さず、無くても1回のclaimで1件まで。同時claimで2件通ったら、払い出し後に確かめて後から取った方を`QUEUED`へ戻す。取りに来られない`QUEUED`は5分で`TIMEOUT`にする規則があるが、直近5分にそのホストで統合ビルドが動いていた間は切らない（順番待ちで時間切れにしない）。全体AIレビュー・自動修正はCPUが軽いので対象外。手動の公開・旧方式のリリース候補の統合検証にも効く

## 読み込み中・取得失敗の表示（#5774）

リリース関連の画面は、データが揃う前に完了後の状態を推測して出さない。取得に失敗したときは
読み込み中と分けて「取得できません」を出す。

- **`null`の意味を1つにしない。** 「未取得」「取得失敗」「対象なし」を区別できる値を持つ。
  公開方式は`usePublishFlow`の`loadState`、デプロイ状況は`BranchFlowRepository.deployUnknown`、
  公開する変更の一覧は`branch-flow-view.tsx`の`ChangesState`、リリース状況の件数は
  `releaseStatusState`
- **`ready`になるまで旧方式の操作を出さない。** `hidesLegacy`は「新方式と分かった」だけを表すので、
  `!hidesLegacy`を旧方式の判定に使うと、未取得の間に旧方式の操作一式が出る
- 一部のリポジトリだけ取得に失敗するAPI（`branch-flow/deploy`・`release-pending-merges`）は
  `failedRepositories`を返す。黙って省くと「デプロイなし」「動きなし」と区別できない
- 修正の記録を読むまでは、検証結果が修正前のものか分からないので現在の結果として出さない
  （`useReleaseFixOverview`の`seriesPending`）
