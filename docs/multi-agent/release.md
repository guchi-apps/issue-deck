# Phase 6: develop→mainの公開フロー

developの内容を本番（main）へ出す仕組み。公開はissue-deckの画面の「公開する」だけで行う
（[公開フロー](#公開フロー57125713)）。

索引: [Issueごとの複数Claude Codeエージェント運用 設計](../multi-agent-workflow.md)

## 旧方式は廃止した（#6536）

次の仕組みは#6536で削除した。経緯はGit履歴にある。

- `release-develop-to-main.yml`によるバンプPR・リリースPRと、画面の「リリースする」
- リリース候補（`release-rc/<番号>`）・公開準備（正式バンプ）・公開承認・作り直し・修正系列
- 本番復旧系列と、その復旧PRの自動マージ

`reusable-release-develop-to-main.yml`は、参照タグ固定の旧callerが残る配布先のために
inputsの宣言だけを残した何もしないworkflowになっている。旧記録のDBテーブルと表示用の
読み取りコードは残っている。

公開の対象外のリポジトリ（検証の除外・公開停止）には公開の操作が無い。develop→mainのPRを
人が作った場合は、画面から人がマージする。

developへのPRの本文には、自動レビューの結果が`## 検証結果`の節として残る（画面がマージ前に読む。
書き手と読み手の対応は`scripts/check-review-verdict-marker.sh`が検査する）。版の上げ幅と利用者向けの
更新履歴は`reusable-release-flow-version.yml`が差分から判定する。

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
- 公開を通る限りバージョンは必ず上がっているため、このチェックが落ちるのは手動でPRを作った場合になる。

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

## 公開フロー（#5712・#5713）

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
  - **レビュー用ワークフローが無いリポジトリでは、同期PRのレビューの判定を待たない**（#6554）。
    `claude-review-develop.yml`のcheck-runが無いと判定は`unknown`のままで、同期PRがマージされず公開が「本番反映中」で
    止まる。check-runが未出現なだけの場合と区別するため、developの先端とPRのHEADの両方にこのファイルが無いと
    確かめられたときだけレビュー済みとして扱う（取得に失敗したら待つ）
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
  それぞれの設定をOFFにすると届かない。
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

本番反映待ちのPRが溜まっても、人が「公開する」を押すまで本番へ出ないため、**全リポジトリ共通の条件**で巡回が公開を開始できるようにした。設定は歯車の設定「自動化」の「自動公開」だけにあり（`AppSetting.autoPublish*`・`/api/settings/auto-publish`）、リポジトリごとの条件は持たない。対象は公開の対象のリポジトリ（下の「自動公開しないリポジトリ」を除く）。

- **発火の式**: 「(公開を進めるPRがある または 未公開の作業PRがN件以上 または 最古の未公開からH時間) かつ 最後の作業からM分 かつ 作業中なし」。M・Sは分、Hは時間（#6265）。H・Mは0で「使わない／待たない」、「作業中なし」は設定で外せる。「公開を進めるPRがある」（#6252）は件数・最古と同列の発火理由（`reason: "feature"`）で、「最後の作業から」「作業中なし」の関門は迂回しない。設定（`autoPublishFeatureTrigger`）でOFFにできる。判定は純関数`decideAutoPublish`（`src/lib/publish-flow/auto-start.ts`）、材料の収集と開始は`runAutoPublishSweep`（`auto-start-run.ts`）で、`deploy-recovery-series/sweep`の`advance`の前に相乗りする
- **件数の定義は公開の「公開するPR」と同じ**: `compare main...develop`の件名から`publishWorkPullRequests`（`decide.ts`。`parsePublishContents`から`parseSystemPullRequests`を除いたもの）で数える。公開画面の「未公開の変更」（`publishPendingChanges`）はブランチ画面の材料から作るため、取り込みの途中などで数がずれることがある。発火はサーバー側の数で決まり、公開画面の1行にもその数を出す
- **公開を進めるPR・まとめて公開のPR（#6252）**: 未公開の作業PRごとに`decidePublishIntent`（`publish-intent.ts`）で決める。PR本文の印`<!-- issue-deck-publish:now -->`／`<!-- issue-deck-publish:batch -->`を最優先し（実装エージェントがPR作成時に書く。人が書き換えれば直せる）、無ければブランチ名`issue-<番号>`の対応Issueの種別ラベル（`50.feature`・`51.improvement`・`52.performance`・`53.accessibility`・`31.security`は`now`）、どちらも無ければ`batch`。まとめて公開のPRだけのときは従来の件数・最古の待ち時間で公開する（細かな修正で都度公開しない）。本文は判定のたびに取ると件数ぶんのAPIを使うため、プロセス内で1時間控える。判定結果は`autoLastResult.intents`に残し、公開画面の未公開一覧にPRごとのバッジとして出す
- **作業中・最後の作業**: 作業中は、develop向けのopenなPR（リリース用・システムブランチを除く）と、`DispatchSession`がALIVEのセッション。ただし`autoPublishStallMinutes`（既定60分、0で常に数える）以上動きの無いもの（PRは`updated_at`、セッションは最後の動き）は作業中に数えない（#6252。質問待ちのまま止まったセッションで公開が保留され続けないように）。最後の作業は、developの最新コミット（mainに無いもの）・`ImplementationRun.startedAt`・セッションの最後の動きのうち最も新しい時刻。セッションの最後の動きは`activityAt`・`stepSeenAt`（無ければ`firstSeenAt`）の新しい方で、`lastReportedAt`は使わない（pollerの約60秒ごとの報告で起動中は常に新しくなるため。#6267）。ただしターンの途中（様子が`WORKING`か未申告、または`RESPONDED`の後にツールが走っている）で停滞の引き上げ（`interruptedAt`）が無いものは今動いているとみなす（長いコマンドの実行中はフックが飛ばず時刻が止まるため）。判定は`sessionLastMovedAt`（`auto-start.ts`）。人の手元の作業は拾えない
- **自動公開しないリポジトリ**（#6536）: 一度も公開を完了していないリポジトリと、以前に公開フローを無効にした記録（`PublishFlowSetting.enabled=false`）があるリポジトリ。後者は画面で「公開する」を押すと記録が解け、以後は対象になる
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
