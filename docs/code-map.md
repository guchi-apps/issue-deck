> IssueのActions実装は#4680で廃止しました。旧無人実行についての記載は履歴です。現行方針は[廃止方針](actions-implementation-retirement.md)を参照してください。

# コードの地図

**いつ読むか**: このリポジトリのコードを初めて触るとき。どこに何があるかを掴みたいとき。

重複を避けるため、他が一次情報源のものはここに書かない。

- スタック・セットアップ・コマンド一覧: [../README.md](../README.md)
- 運用ルール（ブランチ・ラベル・共有知識）: [../CLAUDE.md](../CLAUDE.md)
- GitHub上の操作が誰の名義になるか: [attribution.md](attribution.md)
- Actions側のトークンと自己ループ防止: [actions-token-model.md](actions-token-model.md)
- 無人実行フローの全体像: [multi-agent-workflow.md](multi-agent-workflow.md)・[multi-agent/](multi-agent/)
- IssueDeck Chat・Slack起案（どちらも撤去済み。残るのはアプリ内AIのCodex実行が使う`src/lib/chat/codex-turn-*.ts`とDBのテーブル）: [chat.md](chat.md)（#6224）
- アプリ内AI（要約・検索・文章整理など）をGPT系選択時にサブPCのCodex CLIで動かす経路と、機能ごとのClaude停止時の可否: [app-ai-codex.md](app-ai-codex.md)
- UIの不適切なデザイン（左端の色付き帯・グラデーション・絵文字アイコン・大きな影）の静的検出（`scripts/check-ui-design.mjs`、CIの`ui-design-notice`は警告のみ）: [ui-design-lint.md](ui-design-lint.md)（#5465）
- リポジトリだけを指定してサブPCにClaude Codeのセッションを立て、Claude Codeアプリへ移動する「リモートセッション」（`src/lib/dispatch/remote-session*.ts`・`src/app/api/remote-sessions/`・`scripts/start-remote-session.sh`）: [remote-session.md](remote-session.md)（#4743）
- 親子Issueの実行計画（構造化計画の登録・検証・版管理。`src/lib/execution-plan/`・`src/app/api/execution-plans/`）: [execution-plan.md](execution-plan.md)（#4535）
- IssueDeckのiOSアプリ（方式・認証・配布）: [ios-app.md](ios-app.md)。実装は`ios/`（SwiftUI＋WKWebView）、サーバー側の引き継ぎは`src/app/auth/native/`・`src/lib/native-auth/`（#3846）

## ディレクトリ

```
src/
  app/
    api/            Route Handler。画面からのデータ取得・更新はすべてここ経由
    auth/callback   Supabase Authのコールバック。Userレコードの作成とトークン保存
    dashboard/      メイン画面
    issues/new      Issue作成画面を別ウィンドウで開くためのページ（#1728）
    issues/[owner]/[repo]/[number]
                    リポジトリと番号でIssue詳細を開く入口。未同期なら1件取り込んで`/dashboard`へ転送する。
                    パスは外部（Morrow）が組み立てるURLの契約（#5733。`lib/issue-link*.ts`）
                    ルートの`loading.tsx`があるため、ページの`redirect()`はHTTP 307ではなく200＋
                    HTML内の転送になる（ブラウザでは開ける。`curl`の状態コードでは判定しない）
    artifacts/[id]  アーティファクト1件を別ウィンドウで開くためのページ（#2210）
    github/setup    GitHub Appインストール後の受け口
  components/
    dashboard/      画面固有のコンポーネント（mobile/ にモバイル専用、settings/ に設定画面）
    ui/             shadcn/uiの生成物。ただしボタン・入力欄・選択欄は、指で操作する端末（iPad等）で
                    `md`以上でも44px基準を保つため`md:pointer-coarse:`の指定を足してある（#5617）
  hooks/            use-* のクライアントフック。データ取得・更新はここに集約する
  lib/
    github/         GitHub APIとの境界。コンポーネントから直接叩かない
                    （`issues-api.ts`を辿るモジュールは画面からimportできない。後述）
    claude/         Claude APIを使う機能（要約・提案・本文整形）
    supabase/       client / server / middleware / admin / github-oauth
    crypto/         ユーザートークンの暗号化
  proxy.ts          リクエスト前段の処理（後述）
prisma/schema.prisma
scripts/            開発・CI用スクリプト（dev.sh ほか）
deploy/             PM2の ecosystem.config.js（メモリ設定の根拠は docs/production-memory.md）
```

規約として守られていること。

- **GitHub APIの呼び出しは `lib/github/` を経由する。** コンポーネントやページから直接`fetch`しない。
- **ユーザー本人のトークンを使う呼び出しは
  [`lib/github/with-user-github-token.ts`](../src/lib/github/with-user-github-token.ts) を通す。**
  トークン未保存時の409応答と、期限切れ時のリフレッシュ・再暗号化をここで一元的に扱っている。
  個別のRoute Handlerで復号処理を書き足さない。
  - **渡した`fn`は401のときに丸ごと呼び直される。書き込みを2回以上行う`fn`は、途中の401を
    そのまま投げ直してはいけない**（#2442）。`withUserGithubToken`はリトライの単位を`fn`
    でしか持っておらず、途中から再開できない。`POST /api/issues`のように書き込みが1回なら
    安全だが、`POST /api/new-app`（リポジトリ作成 → 雛形 → Issue十数件）のような非冪等な
    呼び出し元で投げ直すと立ち上げが最初から走り、先頭の重複チェックが**自分でさっき
    作ったもの**を見つけて、原因と食い違う理由（「リポジトリ名は既に使われています」）で
    終わる。**投げ直してよいのは、まだ何も書き込んでいないときだけ。** それ以降は
    自前のエラーとして`created`と一緒に返す
    （[`lib/new-app/launch-failure.ts`](../src/lib/new-app/launch-failure.ts)の
    `decideLaunchError`がこの判断を持つ）。
  - **逆に、`fn`の中で401を`null`や`false`に畳んではいけない**（#3148）。延長は
    `GithubApiError`（status 401）が`fn`から投げられたときにしか走らないため、失敗を
    まとめて`null`で返す取得関数（`if (!res.ok) return null`）を使うと、期限切れのトークンが
    延長されないまま「取得できなかった」扱いになる。ユーザートークンは8時間で切れるので、
    **画面を触らない時間帯に動く経路（予約実行など）でだけ必ず失敗し、日中の確認では再現しない。**
    `null`を返す取得関数でも401だけは投げる（`fetchIssueState`）
- **ロジックは純粋関数として `lib/` に切り出し、隣に `*.test.ts` を置く。** コンポーネントに
  埋め込むとテストできなくなる。既存の `issue-status.ts` / `workflow-status.ts` /
  `search-query.ts` などがこの形。
  - **テストの中の`console.log`は`vitest run`の出力に出ない。** 実データを流して読みたい
    ときは`node:fs`の`appendFileSync`でファイルへ書き、後から`cat`する（`--silent=false`でも
    出ず、`--reporter=basic`はこのバージョンでは解決できない）。
- **画面が持つコメント（`IssueComment`）に絶対時刻は無い**（#2742）。`GET /api/issues/comments`が
  返すのは`createdAtLabel`（`formatRelativeDate`で整形済みの「3分前」）だけで、ISO文字列は
  `issue-mapper.ts`の時点で捨てられている。**他のデータとの前後比較はできない**ので、
  「このコメントは質問より前か」のような判定は諦めて**取得順（古い→新しい）**で代用するか、
  必要なら`issue-mapper.ts`とその型から足すこと。
- **画面の`/api/`への読み込みは、通信失敗を自動でつなぎ直す**（#6180）。
  [`instrumentation-client.ts`](../src/instrumentation-client.ts)が描画前に`window.fetch`を包むので
  （[`lib/install-fetch-retry.ts`](../src/lib/install-fetch-retry.ts)）、フック側は素の`fetch`を書く。
  `useEffect`で包むと子の部品のeffectが先に動き、開いた直後の読み込みに掛からない。
  **書き込みは送り直さない。** 何度実行しても同じ結果になるもの（冪等キーを持つIssue作成・AI判定）だけ
  `retryOnNetworkFailure`を個別に掛け、待つ再試行は打ち切り信号を渡せる画面に限る（キャンセル後に
  後続の処理まで進むのを防ぐ）。
- **画面に出す絶対時刻の整形は
  [`lib/format-date-time.ts`](../src/lib/format-date-time.ts)だけを通し、日本時間で出す**（#1977）。
  `toLocaleString("ja-JP")`や`getHours()`は**実行環境のタイムゾーン**で整形するため、UTCで動く
  本番VPS・subpc・CIでは9時間ずれた時刻になる。サーバー描画とブラウザ描画で結果が食い違うので、
  ハイドレーションの警告としても出る。`eslint.config.mjs`の`no-restricted-syntax`が
  `toLocaleDateString`・`toLocaleTimeString`・`new Date(...).toLocaleString`と
  `getHours()`などのローカルタイムの読み出しを禁止しており、例外は`format-date-time.ts`だけ。
  日付の境界（同じ日か・何曜日か）の判定も`toJstParts`・`isSameJstDay`を通す。
  - **変換できない時刻をそのまま出す場合は、どのタイムゾーンの値かを文字列に書く。**
    ホバーで出す完全な日時（`formatDateTimeFull`）は「（日本時間）」を添えている。
  - 相対表現（`formatRelativeDate`の「3時間前」）は差分の計算なのでこの規約の対象外。
    DB・API応答・スクリプトが受け渡すISO文字列はUTCのままでよい（表示ではないため）。
- **アプリシェルの高さを`position`に依存させない**（#2263）。`body`は`fixed inset-0`で
  ビューポートへ固定してある（#607。iOS Safariのラバーバンド対策）が、**高さは`h-full`
  （`height: 100%`）でも別に決めておく**。Radixのダイアログ・セレクト・ドロップダウンを開いて
  いる間、`react-remove-scroll`が`body[data-scroll-locked] { position: relative !important }`を
  bodyへ当てるため、`fixed`が外れた時点で`inset-0`が効かなくなり、bodyの高さがauto（中身の高さ）に
  なる。すると`h-full`→`flex-1`＋`min-h-0`で組んだ画面の高さの連鎖が全部ほどけ、Issue一覧・
  Issue詳細・コメント欄などのスクロール領域が中身の高さまで伸びてスクロール不能になる。
  **その瞬間にブラウザがscrollTopを0へ落とし、モーダルを閉じても戻らない**（「実装を開始」を
  押すと一覧が先頭に戻る、として報告された）。`height: 100%`はhtml（`h-full`）の100%＝
  ビューポート高に解決され、`fixed`のときの高さと同じ値になるので、見た目は変わらない。
  - **`react-remove-scroll`側の`!important`を打ち消す方向で直さない。** ライブラリの内部属性
    （`data-scroll-locked`）と`!important`を取り合う形になり、更新で静かに壊れる。
  - `h-full`は`fixed inset-0`と重複して見えるため消されやすく、症状はモーダルを開閉したときに
    しか出ない。jsdomはレイアウトを持たず描画のテストでも捕まらないため、
    [`src/app/layout.test.ts`](../src/app/layout.test.ts)がクラスの並びだけを見張っている。
- **ダイアログの段組みを、子の数を数える`grid-rows-*`で組まない**（#2402）。ヘッダー・本文・
  フッターの3段を`grid-rows-[auto_minmax(0,1fr)_auto]`で宣言していると、**条件付きで出る段
  （自動実行の帯など）が1つ増えた瞬間に割り当てが1つずつずれる。** 本文が`auto`の段へ落ちて
  中身の高さぶんを占め、`1fr`の段に入った帯は高さ0まで潰れる（潰れた帯の文字は自分の
  `border-b`に横切られ、次の段の中身に上書きされる）。**縦に余裕があるPCでは気づけず、
  スマホでだけ読めなくなる**——手作業アシスタント（[`manual-step-guide-dialog.tsx`](../src/components/dashboard/manual-step-guide-dialog.tsx)）の
  「失敗したため止まっています」がこれで見えなかった。`flex flex-col`で組み、スクロールする
  本文だけに`flex-1 min-h-0`、他の段に`shrink-0`を付ければ段が増減しても崩れない
  （`DialogContent`の既定の`grid`はtailwind-mergeが落とすので`flex`が効く）。
  高さの話はjsdomでは捕まらないため、テストはクラスの並びを見張る形にする。
- **入力中のフォームを初期化し直さない**（#2354）。ダイアログ・別ウィンドウのフォームは
  「開いた瞬間」に初期値（開いていた画面のリポジトリ、引用元のプリフィルなど）を入れるが、
  **その初期化は閉じた状態から開いた遷移でだけ走らせる**。初期値をuseEffectの依存に置いたまま
  にすると、開いている最中に画面側の値が変わっただけで人の入力が初期状態へ戻り、
  「選んだリポジトリがひとりでに変わった」「書いた本文が消えた」として現れる。押した本人には
  何が起きたのか見えず、再現手順も残らない。
  [`create-issue-dialog.tsx`](../src/components/dashboard/create-issue-dialog.tsx)は
  `initializedForOpenRef`で1回に限っている。
  - **人が選んだ値を、文脈から決めた値で上書きしない。** 下書きの復元も同じで、戻すのは
    書いていたときに選んでいたリポジトリ。開いていた画面のリポジトリを優先すると、中身だけが
    別のリポジトリへ入った状態になる。
- **画面の現在地を表すURLクエリの更新は
  [`hooks/use-history-navigation.ts`](../src/hooks/use-history-navigation.ts)の`navigateParams`
  だけを通し、`router.push`/`router.replace`を使わない**（#1597）。App Routerの
  `router.push`はRSCのリクエストを伴い、`/dashboard`は認証Cookieを読む動的ページで
  クライアントのRouter Cacheに残らないため、クエリを1つ変えるたびに`DashboardPage`
  （Issue全件のDB取得を含む）がサーバーで再実行される。`useSearchParams()`はその応答が
  返るまで更新されないので、Issueを選んでからハイライトが動くまでその往復を待つことになる。
  `navigateParams`はネイティブのHistory API（Next.jsがパッチ済みの
  `window.history.pushState`/`replaceState`）でクエリだけをクライアント側で更新する。
  **前提は「そのクエリをサーバー側で読んでいないこと」**で、`/dashboard`のページは
  `searchParams`を受け取っていない。サーバーでクエリを読むようになったら、この前提が壊れる
  （URLを変えても表示が更新されない）ため、`navigateParams`を`router.push`へ戻すか
  必要なところに`router.refresh()`を足すこと。
  なお、この更新はReactのトランジション（低優先度の更新）として入るので、**一覧の選択
  ハイライトはURLの反映を待たずに出す**（`issue-list.tsx`・`pull-request-list.tsx`が押された
  行を自分でも持ち、正の選択が追いついたら捨てる）。待つと、右カラムの再描画が終わるまで
  押した行が反応しない。
- **非表示にしたリポジトリ（`HiddenRepository`）を除く場所は、逃げ道が要るかどうかで分かれる**
  （#2279）。**サーバー側で除くのは、逃げ道を持たない経路だけ**——
  `api/pull-requests`・`api/branch-flow`・`api/branch-flow/deploy`が同じ
  `hiddenRepository.findMany`＋`id: { notIn: ... }`で母集団を揃えている（片方だけ除くと、
  同じ画面でPRとブランチの母集団が食い違う）。
  - **Issueとリリース状況はクライアント側で除く。** `getIssuesForUser`と
    `api/repositories/release-pending-merges`は全件返し、
    [`issue-deck-shell.tsx`](../src/components/dashboard/issue-deck-shell.tsx)が
    `selectVisibleIssues`（[`lib/repository-visibility.ts`](../src/lib/repository-visibility.ts)）、
    [`notification-state.tsx`](../src/components/dashboard/notification-state.tsx)が
    `selectVisibleReleaseStatuses`（[`lib/release-activity.ts`](../src/lib/release-activity.ts)）で絞る。
    **サーバー側で除けないのは、非表示のリポジトリを出す画面があるため**——左メニューは選択中の
    行と「すべて表示する」で隠れている行を出せる（#1480）し、スマホのリポジトリ画面も
    「すべて表示する」で並べてリリース状況のバッジを出す。落とすと、押せるのに中身が空になる
  - **Issueの逃げ道は「明示的に選択中のリポジトリ」。** 横断ビュー（確認待ち・作業待ち・コードレビュー）は
    `resolveFiltersForView`がリポジトリの選択を捨てるので、そこでは逃げ道が効かず常に除かれる
  - shellの中の線引きは**横断で並べる・数える先が`issues`（絞った集合）、リポジトリ1件ぶん／
    Issue1件ぶんの解決に使う先が`allIssues`（生の取得結果）**。前提条件の参照先・本文の補完候補・
    参照リンクの解決を`issues`にすると、非表示にした瞬間に解決できなくなる
  - **通知も同じ扱いにする。** 確認待ちのトーストは`selectVisibleIssues`を通した集合で検知し、
    プッシュ通知（[`lib/notifications/check-user-push.ts`](../src/lib/notifications/check-user-push.ts)）は
    宛先の購読を`hiddenRepositories: { none: ... }`で絞る。開いた先に何も無い知らせを送らない
  - 巡回（`conflict-sweep-run.ts`）と無人実行はユーザー単位の
    概念を持たないため、従来どおり全リポジトリを対象にする。**本番マージ待ちのPush通知
    （`notifications/release-merge-push.ts`。#2376）も同じで、母集団は全リポジトリ・
    絞るのは宛先の購読の側**
- **左メニュー・フッタータブの常時バッジは、専用の画面を開いて取得済みの値を優先し、
  閉じている間だけ専用ポーリングへフォールバックする**（#2951。「リリース履歴」行・スマホの
  「リリース」タブの未確認件数）。`NotificationProvider`（[`notification-state.tsx`](../src/components/dashboard/notification-state.tsx)）は
  常時5分間隔でポーリングする軽量専用API（母集団は「確認を追う対象」に選んだリポジトリだけ、
  対象0件ならAPIへ問い合わせない）を持つが、対応する画面（`release-history-panel.tsx`）を
  開いているあいだは、[`issue-deck-shell.tsx`](../src/components/dashboard/issue-deck-shell.tsx)が
  画面のデータ（楽観的更新済みの確認記録を含む）から同じ関数で再計算した値を
  `releaseHistoryUncheckedCountOverride`として渡し、そちらを優先する。ポーリングだけだと
  「確認済みにする」を押した直後もバッジが最大5分古いまま残るため。
- **PR詳細の開き方は2つあり、入口ごとに決まっている**（#2149）。「ユーザーの確認待ち」に並ぶ
  マージ待ちPRのカードだけが**その場に重ねて開く**（`prmodal`クエリ＋
  [`pull-request-detail-dialog.tsx`](../src/components/dashboard/pull-request-detail-dialog.tsx)）。
  確認待ちは上から順に片付ける場所で、1件開くたびにPR一覧画面へ移ると続きを見るのに毎回
  戻る操作が要るため。左メニューのPull Request一覧・ブランチ画面・通知ベル・本文中の参照
  リンクからは、従来どおりPRペイン（`pane=pull-requests`＋`pr`）へ遷移する。
  - **重ね表示の開閉も`prmodal`クエリが正で、stateでは持たない。** 重ね表示の中にアプリ内
    リンク（ヘッダーの「Issue #N」・本文とコメントの参照）があり、stateで持つと押したときに
    下の画面だけが遷移して重ね表示が残る。クエリなら遷移側で`prmodal`を落とすだけで
    「閉じて遷移」になり、戻る操作で重ね表示ごと戻ってくる。落とすのは
    [`use-reference-navigation.ts`](../src/hooks/use-reference-navigation.ts)・
    [`use-mobile-screen.ts`](../src/hooks/use-mobile-screen.ts)の`navigate`・
    `use-issue-filters.ts`のビュー／ペイン切り替えの3か所で、**現在地を進める経路を足したら
    ここでも落とす**。
  - **`pr`クエリと共用しない。** `pr`はスマホのPR詳細画面（`mscreen=pull-requests`）が
    使っており、共用すると「一覧の上に重ねる」と「画面を差し替える」の条件が重なる。
  - ヘッダーの材料（`PullRequestSummary`）を一覧と詳細APIのどちらから採るかは
    `resolvePullRequestHeader`（[`lib/pull-request-list.ts`](../src/lib/pull-request-list.ts)）
    に集約してあり、PRペインと重ね表示で共用する。
- **リンクから詳細を開いたときの左の一覧は、開いた対象が載る一覧にそろえる**（#5024）。
  - PR: [`use-reference-navigation.ts`](../src/hooks/use-reference-navigation.ts)の`openPullRequest`は
    PR一覧の中からでも`prview`を落とし、[`issue-deck-shell.tsx`](../src/components/dashboard/issue-deck-shell.tsx)の
    `effectivePullRequestView`が、`prview`の明示（`all`以外）が無いときに開いたPRから
    `resolvePullRequestViewFor`（[`lib/pull-request-list.ts`](../src/lib/pull-request-list.ts)）でビューを決める。
    本番リリースPRは`all`から外してある（#4542）ため、決めないとRCをブランチ画面から開いても左に出ない。
    URLを組み立てる側（プッシュ通知など）は`prview`を付けなくてよい。一覧の行を押す操作は`prview`を保つ
  - Issue: 一覧の外からの経路（通知ベル・本文中の参照・使用量の明細・確認待ちトースト・実行キュー）は
    シェルの`openIssueFromLink`を通す。今の`filteredIssues`に含まれないときだけ`openIssue`へ
    `resetList`を渡して絞り込み（`view`・`state`・`q`・`labels`・`assignee`・`repos`）を既定へ戻し、
    閉じたIssueなら`state=all`にする。作成直後のIssueはまだ一覧に反映されていないので通さない
- **スマホのPR一覧とPR詳細は同じ`mscreen=pull-requests`を共有し、どちらを出すかは`pr`クエリ
  だけが決める**（#1087・#1260。判定は[`issue-deck-shell.tsx`](../src/components/dashboard/issue-deck-shell.tsx)）。
  そのため**画面を移る遷移では`prmodal`と一緒に`pr`も落とす**——落とし忘れると`pr`がURLに残り、
  ホームの「Pull Request」から一覧を開いた瞬間に`mscreen`だけが戻って直前に見たPRの詳細が
  復活し、一覧へ辿り着けなくなる（#2700）。落とすのは[`use-mobile-screen.ts`](../src/hooks/use-mobile-screen.ts)の
  `navigate`で、PC側は`use-issue-filters.ts`の`selectView`・`selectPullRequestView`・
  `selectFlowPane`・`selectPreviewPane`・`selectUsagePane`が`pr: null`で同じことをしている。
  **`mrepo`・`missue`のようにスマホ専用の現在地だけを畳んで済ませない**——`pr`はPCと共有の
  クエリなので、スマホ側の畳み忘れに気付きにくい。詳細を開く経路（一覧のタップ・本文中の
  参照リンク）は`navigate`を通らないため、ここで一律に消して構わない。
- **スマホのフッターは画面の下端に浮かせた半透明の丸型バーで、4タブ＋中央の「+」**（#5990。
  [`mobile-bottom-nav.tsx`](../src/components/dashboard/mobile-bottom-nav.tsx)）。「+」は短押しでIssue作成、
  長押し（`use-long-press.ts`）でリモートセッションのダイアログ。4枠目は「リモート」タブ（#6249）。右下の丸ボタンはこれに置き換えた。
  **通常の並びに入れず内容へ重ねる**ので、スマホの画面を足すときはスクロール領域に
  `pb-(--mobile-nav-space)`（下端に切り替え行がある一覧は`--mobile-bar-space`）を付ける（`globals.css`）。
  タブは均等割で、中央の64pxを除くと幅360pxで1枠約65px・393pxで約73px。ラベルは10px（360px未満は9px）で
  全角6文字が上限
- **リリース履歴の各リリースに、TestFlight配布済みのバッジを出す**（#3800）。対象は`webview-ios-repos.ts`の
  リポジトリだけで、`release-history`APIが`v*`タグと`ios-testflight/*`タグのコミットを突き合わせて
  `iosDeliveredBuild`を付ける（`iosDeliveryForReleases`）。**タグが無いリリースには何も出さない**——iOS更新が
  不要と判定された版は、成功でもタグを付けないため、タグ無し＝未配布とは言えない。
- **フッターの「ブランチ」タブ・PC左メニューの「ブランチ」行には、人が動く番のリポジトリ数を橙のバッジで重ねる**（#5423）。
  ブランチ画面ヘッダーの「手が要るもの」と同じ基準（新方式の候補の承認・判断待ち、旧方式のマージ待ち、デプロイ失敗）で、
  `release-pending-merges`の応答の各リポジトリに足した`needsUser`を`release-needs-user.ts`の`countReleaseNeedsUser`が数える
  （`notification-state.tsx`の`releaseNeedsUser`。新しい取得は増えない）。**通常PRのCI失敗等は数えない**
  （ヘッダーも本番リリース工程のPRだけを数える）。0件・未取得は出さない。以前のマージ待ち本数（`releaseMergePending`）は
  アプリアイコンのバッジ（`app-badge-count.ts`）だけが使い、ナビの表示は置き換えた。
- **フッターの「ホーム」タブには、ユーザーの確認待ち件数を橙のバッジで重ねる**（#3080）。数字は
  ホームのメニュー・PCの左メニューの「ユーザーの確認待ち」と同じ（`navCounts["check-user"]`
  ＋ユーザーがマージするPR）で、`issue-deck-shell.tsx`から`checkUserCount`propで渡す
  （Providerからは読まない＝新しい取得・ポーリングは増えない）。0件・未取得は出さず、100件以上は
  `99+`（`NotificationBadge`の`max`）。
  **ラベルには`whitespace-nowrap`を付ける**——収まらない枠だけが2行になると、枠ごとの
  並びが食い違う。はみ出させておけば
  「詰まっている」ことが見えるので、次に足すかどうかの判断材料になる。枠を足したときに
  直すのは3か所（`items`・`resolveBottomNavTab`・その画面の戻るボタン）で、
  **タブになった画面の戻るボタンは外す**（タブから直接開く画面には戻り先が無い）。
- **引っ張って更新の`translateY`を包む枠には、`relative`だけでなく`overflow-hidden`も要る**
  （#2885）。一覧を下げるのは`transform: translateY(...)`で、これは**レイアウトを動かさず
  見た目だけをずらす**ため、包む枠が切り抜かないと下がったぶんが枠の外へはみ出し、下に並ぶ
  兄弟の上に重なって描かれる。スマホのIssue一覧では、引っ張るたびに下端の絞り込み行
  （[`mobile/mobile-issue-list-screen.tsx`](../src/components/dashboard/mobile/mobile-issue-list-screen.tsx)）へ
  Issueの行が重なって見えていた——**その行に塗りが無く、ビューのボタンも`bg-primary/10`
  （10%）だった**ので、重なりが「透けて二重に見える」形で出た。`PullToRefreshIndicator`を
  置く4画面（Issue一覧・PR一覧・ブランチ画面・スマホのホーム）は同じ枠の形を共有しているので、
  直すときも4か所そろえる。インジケーター自体は枠の内側（`top-0`＋高さ＝引っ張り量）に
  収まるため、`overflow-hidden`で切られることはない。
  **重なりの受け皿になる部品には面の塗りを入れておく**（浮かせた切り替え行は`glass-surface`。#5990）——
  切り抜きを入れても、塗りの無い部品は次に何かが重なったときに同じ見え方で再発する。
- **同じ実測値を2つの画面に出さない**（#2631）。設定の旧「使用量と障害状況」区分（現「障害状況」）とAI使用量画面が、どちらも
  `ClaudeUsageCard`・`CodexUsageCard`で同じプラン枠のメーターを出していた。**値は同じでも
  取得のタイミングが違う**ので、片方で枠の残りを見た後にもう片方を開くと数字が食い違って
  見え、どちらが本当か分からなくなる。出す場所は1つに寄せ、消えた側には移った先を1行書く
  （開いた人が「無くなった」で終わらないように）。**取得のフック（`useSettingsData`の
  `enabled && statusActive`のような条件）も一緒に移す**——画面から消しただけだと、開いても
  使われない取得だけが残る。
- **Issue一覧の上に並ぶ「〜が n件あります。」の入口バーは、`issue-list.tsx`の
  `COUNT_BAR_*`定数を使う**（#2107）。手作業アシスタントなどが
  同じ作りで、**入りきらない幅ではボタン側が次の行へ落ちる**（`flex-wrap`＋テキストの
  `basis-48`＋ボタン側の`ml-auto`）。**1行固定の`flex`へ戻さない**——中央カラムは手で狭められる
  （#381）ため、縮められるものが`flex-1`のテキストしか無くなると幅0まで潰れ、1文字ずつ縦に
  並ぶ。右が「自動実行 n / m」バッジとボタンの2つになる手作業のバーで最初に起きる。
  **伸ばす指定は`flex-1`ではなく`grow`にする**——`flex-1`は`flex`ショートハンドなので
  `basis-48`と同じ`flex-basis`を奪い合い、どちらが勝つかがTailwindのCSS出力順に依存する。
  折り返しはjsdomでは再現できないため、指定が残っているかは`issue-list.test.tsx`が
  クラスで見張っている。
- **Issue一覧の「まとめて予約」（#3284）は、選択モードの状態を`hooks/use-bulk-reserve.ts`、
  入口の1行と下端に固定する登録バーを`bulk-reserve-bar.tsx`に置き、`issue-list.tsx`は行の
  チェック・理由・行押下の切り替えだけを持つ。** 入口バーは`COUNT_BAR_*`と同じ折り返しの作り
  （`flex-wrap`＋`basis-48`＋`ml-auto`）。登録バーは**スクロール領域（`<ul>`を包む枠）の外＝
  ルートの最後の子**に置く——中に入れると引っ張って更新の`translateY`に引きずられる。
  **スマホではフッターと切り替え行が下端に重なる**（#6182）。スクロール領域の余白だけでは外の固定
  バーが隠れて押せないので、`footerSpacing`のときは登録バー自身が`pb-(--mobile-nav-space)`を持ち、
  切り替え行はバーの目印`data-bulk-dock`を`group-has`で見て隠す。バーは2段（結果だけなら1段）に収める。
  選択モードでは行を包む選択用`<button>`が`role="checkbox"`になり、押しても詳細は開かない。
  **選べるかの判定は`nightly-run.ts`の`resolveBulkReserveRejection`**で、行の状態を読める
  `issue-list.tsx`が材料を渡す。積む口は「実装を開始」と同じ`POST /api/nightly-run`
  （[docs/multi-agent/subpc-dispatch.md](multi-agent/subpc-dispatch.md)「次枠実行」）。
- **親Issueの自動実行**（#4536）は[`lib/parent-run/`](../src/lib/parent-run/)。判定の純関数が`decide.ts`、DB・起動・巡回・操作が`run.ts`、
  受け口が`app/api/parent-runs/`（画面）と`app/api/dispatch/parent-run/sweep/`（poller）、画面が
  [`components/dashboard/parent-run-section.tsx`](../src/components/dashboard/parent-run-section.tsx)。仕様は[parent-run.md](parent-run.md)
- **他リポジトリへの子Issueの起票と起動**（#5421）は[`lib/dispatch/cross-repo-filing.ts`](../src/lib/dispatch/cross-repo-filing.ts)（検証・重複判定・起票→紐付け→起動の順序）と
  `cross-repo-filing-deps.ts`（GitHub・DB・`enqueueDispatchJob`の実体）。受け口は`POST /api/dispatch/cross-repo-issues`、
  送り手は実装セッションの`scripts/report-cross-repo-issue.sh`。仕様は[multi-repo-changes.md](multi-repo-changes.md)

- **Issueの代表状態と次の行動は`lib/issue-attention-state.ts`の`resolveIssueAttention`が1か所で決め**
  （#4425）、Issue一覧の行・PC詳細・スマホ詳細は`issue-attention-line.tsx`で同じ結果を描く。
  一覧のボタンは詳細を開くだけなので「計画を確認」「PRを確認」「質問を確認」と呼び、承認・マージとは
  書かない。権限待ちは外部でしか解消できないことを状態説明に出す。実行キューの待ちは進捗バーが
  言うので、一覧では`queueLabel`を渡さない（同じ状態を2か所で言わせない）。#4426〜#4428も同じ部品を使う
- **Issue一覧の行は「カード全面に敷いた選択用の`<button>`」と本文が兄弟**（#1915。
  `issue-list.tsx`の`renderIssueRow`）。行に操作（リンク・ボタン）を足すときは、
  **本文側（`pointer-events-none`）の中で`pointer-events-auto`を付けて置く**。
  以前のように本文ごと`<button>`で包むと、その中にリンクを置けない——不正なHTMLになるうえ、
  押すとIssueの選択まで走る。枠線・選択ハイライト・ホバーは`<li>`側に付いている。
  - **その行のRemote Controlのボタンを強調するかの判定は
    [`lib/remote-control-attention.ts`](../src/lib/remote-control-attention.ts)の
    `shouldEmphasizeRemoteControl`だけが持つ**（#1964。`question-attention.ts`・
    `manual-step-attention.ts`と同じ形）。**ボタンを出す条件（`summarizeIssueSession`の
    `remoteControlUrl`）とは別物**なので、ボタンの側で両方を組み立てない。中身は
    `isSessionWaitingInput`と`checkUserReason`・`isSessionRemovableCheckUserReason`を
    合成するだけで、条件を書き下ろさない——入力待ちは`ALIVE`のときだけ、理由は
    `00.check-user`とのANDでしか読まない、という既存の担保を二重に持たないため。
    **強調は枠線と文字のamberだけで、中は塗らない**（同じ形の行が縦に続く一覧では、
    塗りつぶしたボタンが1つあるだけで視線を奪う）。色は右上のバッジ
    （`WorkflowStepBadge`）の確認待ちと同じamberを使い、同じ行の中で同じ意味に別の色を当てない。
  - **暖色（amber・orange）は「人の対応待ち」専用に空けておく**（#2635）。amberは
    確認待ち（`CheckUserReasonNotice`・`WorkflowStepBadge`・一覧の「計画を承認」ボタン・
    左メニューの件数）に割り当て済みで、orangeはその隣の色相にあたる。**それ以外の意味を
    暖色で表さない**——Issue一覧の行は確認待ちの表示とラベル行が同じカードに収まるため、
    10pxのチップで色相が30度しか離れていないと「要対応」の合図として読まれる。実装
    エージェントのチップ（[`issue-agent-badge.tsx`](../src/components/dashboard/issue-agent-badge.tsx)）は
    この理由でorangeからindigo/emeraldへ移し、#2667でさらにAI使用量画面（後述）の
    `AGENT_COLORS`と揃えてrose/greenへ移した（indigo/emeraldは`session-usage-panel.tsx`側の
    既存色と近すぎて転用できなかった）。手作業パネル（`manual-step-panel.tsx`）が
    amberを避けているのも同じ理由。
  - **既存の「安全な識別色」を別の画面へ転用するときは、その画面の既存色と再検証する**
    （#2667）。indigo/emeraldはamberから離すために選んだ色だったが、AI使用量画面へ
    そのまま持ち込もうとすると`session-usage-panel.tsx`の`OUTPUT_COLOR`（青）・
    `TOKEN_COLORS["github-actions"]`（紫）と色覚多様性シミュレーション（protanopia/
    deuteranopia）でほぼ見分けが付かないことが分かった——狙いが違う場所で選んだ色は、
    別の画面の別の固定色に対しては何も保証していない。**目視ではなく`dataviz`スキルの
    `scripts/validate_palette.js`で計算して確かめる**（CVDシミュレーション下のΔE・通常視認下の
    ΔEの両方が閾値を超えるか）。
- `components/ui/` はshadcnの生成物なので、変更したい場合は生成物を直接編集せず
  ラップするコンポーネント側で対応する。
- **Issueの作成フォームは、ダイアログでも別ウィンドウでも
  [`create-issue-dialog.tsx`](../src/components/dashboard/create-issue-dialog.tsx)1つだけ**（#1728）。
  `presentation`（`dialog` / `window`）で外枠（見出し・フッター・オーバーレイの有無）だけを
  差し替え、項目・操作の流れ・作成後の動きは共通のまま使う。**別ウィンドウ用にフォームを
  もう一つ作らない**——以降の変更を2か所へ入れ続けることになり、片方だけ古くなる。
  別ウィンドウのページは[`app/issues/new/page.tsx`](../src/app/issues/new/page.tsx)、
  ウィンドウとしての振る舞い（受け渡し・閉じ方・作成の通知）は
  [`create-issue-window.tsx`](../src/components/dashboard/create-issue-window.tsx)が持つ。
  `window.open`では状態を直接渡せないため、書きかけの内容はlocalStorage経由で一度だけ渡す
  （[`lib/issue-create-window.ts`](../src/lib/issue-create-window.ts)。下書きの自動保存
  （`use-issue-draft`）とはキーも意味も別物で、あちらは人が「復元する」を選ぶもの）。
  作成したIssueは`BroadcastChannel`で元のデッキへ伝えて一覧へ加えるが、
  **選択中のIssueは動かさない**（[`lib/issue-broadcast.ts`](../src/lib/issue-broadcast.ts)）。
  伝わらなくても一覧のポーリング（10秒）で現れるので、失敗しても作成は止めない。
- **作成フォームの項目は「種別 → リポジトリ → タイトル → 内容 → ラベル」の順で、
  担当者は`m-guchi`固定**（#1929）。スマホ（393×852）で操作ボタンまで一画面に収めるための
  並びで、「どこへ」→「何を」→「詳しく」の順に読める。担当者の選択欄は出さず、
  **作成時に定数を送る**（画面の状態としても下書きとしても持たない）。`/api/issues/meta`が
  返す割り当て可能ユーザーは見ない——取得の失敗・遅延がそのまま「担当者なしのIssue」になり、
  欄が無い以上そのことに画面から気づけないため。**縦を詰めるための省略は、
  画面から読み取れないことだけ残す**——見出しの説明文は`sr-only`で残す
  （消すと`DialogContent`の説明が無くなりRadixが警告する）。
  入力欄の下の「画像を添付」は最右の添付サムネイルのすぐ右に並べ（はみ出す枚数では右端に
  固定してサムネイル側が見切れる）、「音声入力を整理」は「内容」見出しの右隣へ置く（#3068）。
  **「画像を添付」は文字を出さず、アイコンだけを点線の四角（48×48px）で囲む**（#3074）。
  「ここに画像を置く枠」に見せるためで、名前は`aria-label`・`title`に残す（アップロード中は
  薄く押せないだけで、名前は「アップロード中」。回るスピナーはサムネイル列の点線枠が持つので、
  ボタンには出さない）。入力欄の部品を共有するコメント欄なども同じ見た目になる。
  プレビューへの切り替えはこのフォームでは出さない
  （[`mention-textarea.tsx`](../src/components/dashboard/mention-textarea.tsx)の
  `showPreviewToggle`。コメント欄・Issue編集では既定のまま出る）。
- **書き込み済みの画像から変更内容を読み取る「画像から変更内容を抽出」は、押したときだけ走る**
  （#3243。[`image-extract-button.tsx`](../src/components/dashboard/image-extract-button.tsx)。
  「内容」見出しの右、「音声入力を整理」の隣）。呼び出しごとにプラン枠を消費するため、
  添付・書き込み保存のたびの自動実行にはしない。添付画像（本文末尾の画像記法）が1枚以上あるときだけ
  押せる。サーバー（`POST /api/issues/image-extract`→[`lib/claude/image-extract.ts`](../src/lib/claude/image-extract.ts)）は
  **URLを取りに行かず**、URLに含まれるUUIDファイル名だけを拾って`uploads/images`から読む
  （任意のURL・パスを読ませない）。**1回4枚・1枚5MBまで**（Anthropic APIの画像上限。縮小はせず
  エラー文言で案内する）。結果は`## 画像から読み取った変更内容`＋箇条書きとして
  **`appendToBody`（`lib/markdown-attachments.ts`）で本文末尾（画像記法の上）へ足す**——確定は
  押した人が入力欄で直して決める。読み取りの間に本文を直されても上書きしないよう、書き戻す値は
  最新のものをrefから読む。書き込みが読めなかったときは推測せず「判読できない書き込みがあります」の
  1行を足す。**OpenAI系のモデルを選んでいるときは、`request.ts`の`openAiBody`が`image`ブロックを
  `input_image`へ変換する**（Anthropic形式のcontent配列をそのまま渡せる）。
  **書き込みエディタで保存した添付は、書き込み前の元画像も一緒に読ませる**（#3851。取り消し線の下の
  文字は書き込み後の画像だけでは分からない）。元画像のURLは`mention-textarea.tsx`の`replaceAttachment`が
  [`lib/annotation/original-images.ts`](../src/lib/annotation/original-images.ts)へ登録し（ブラウザのメモリ上だけ。
  リロードで消え、その場合は書き込み後の1枚だけで読む）、ボタンが`originals`（書き込み後URL→元画像URL）として
  送る。サーバーは「元画像→書き込み後」の順に並べ、元画像が読めない・5MB超のときは失敗にせず書き込み後だけで読む。
- **作成した直後にどこへ進むかは、作成フォームではなく作成後の1画面で選ぶ**（#2862）。
  以前は「作成」「作成+実装開始」（と#5047で廃止した「質問する」）のどれを押しても必ず作ったIssueの詳細へ
  移動していた（`issue-deck-shell.tsx`の`handleIssueCreated`が`selectIssue`を呼ぶ）。
  まとめて起票しているときに毎回一覧へ戻る操作が要ったため、作成の直後に
  [`post-create-navigation-dialog.tsx`](../src/components/dashboard/post-create-navigation-dialog.tsx)
  を出し、「Issueを開く」「続けて作成」「元の画面に戻る」のタイルを押した瞬間にそこへ進む。
  - **「続けて作成」は、同じリポジトリだけを引き継いだ空のフォームを開き直す**（#2932）。
    まとめて起票するときの「一覧へ戻る→もう一度開く→リポジトリを選ぶ」をなくすためのもので、
    **呼び出し元のプリフィル（切り出し・レビュー指摘の埋め込み、引き継ぎの接頭辞`bodyPrefix`）は
    持ち込まない**——2件目に無関係な内容が入るため、続けて作成で開いている間だけ抑止する。
    引き継ぎは`create-issue-dialog.tsx`の`startAnotherIssue`が行い、**画面の状態への直接の
    入れ直しと、初期化のeffectが見る控え（`continueRepositoryFullName`）を両方持つ**。
    行き先を「続けて作成」で記憶していると`open`が`false`を経ずに開き直り、初期化のeffectが
    走らないため、どちらか片方だけではリポジトリが落ちる。
  - **一覧への反映（`registerCreatedIssue`）と遷移（`selectIssue`）を分けてある。**
    作成フォームには`onCreated`（反映）と`onNavigateToIssue`（遷移）を別々に渡し、
    **`onNavigateToIssue`を渡さない呼び出しでは選択画面自体を出さない**。別ウィンドウ
    （`/issues/new`）はもともと詳細へ移動しないため、これに当たる。行き先を選ばせない
    ほかの入口（一括作成・コードレビュー・横断質問）は従来どおり`handleIssueCreated`を使う。
    **別ウィンドウでは選ばせないだけで、作成後は常に「続けて作成」する**（#2953）。
    以前は作成のたびにウィンドウ自体が閉じ、続けて書くには毎回開き直す往復が要ったため、
    `askOrApplyPostCreateDestination`の`isWindow`分岐を選択画面を出さずに直接
    `startAnotherIssue`を呼ぶ形へ変え、通常の作成・「作成+実装開始」の選択完了/
    キャンセルのどの経路でもウィンドウを閉じないようにした。手動の「閉じる」/
    「デッキへ戻る」ボタン（`closeDialog`）は変えていない。
    **`startAnotherIssue`が画面の状態へ直接書き込む形で実装されていたおかげで実現できた**
    ——初期化用`useEffect`は`open`がfalse→trueへ変わったことをトリガーにしており、
    別ウィンドウでは`open`が常にtrueで一度も再実行されない。もし直接の書き込みが
    無ければ、別ウィンドウでは「続けて作成」自体が効かなかった。
  - **「作成+実装開始」では実行先の選択（`StartImplementationDialog`）を閉じた後に出す。**
    キャンセルで閉じた場合も出す——起動しなくてもIssueは残っている。
  - **選んだ行き先を覚えるのはチェックを入れて押したときだけ**で、×・Escapeでは覚えない。
    保存先は端末のlocalStorage（`issue-deck:post-create-destination`。判定は
    [`lib/post-create-destination.ts`](../src/lib/post-create-destination.ts)の純粋関数、
    読み書きは[`hooks/use-post-create-destination.ts`](../src/hooks/use-post-create-destination.ts)）。
    **覚えると選択画面ごと出なくなるため、設定＞表示に戻し口を必ず置く**
    （[`settings/post-create-destination-section.tsx`](../src/components/dashboard/settings/post-create-destination-section.tsx)）。
- **画像を拡大して見せるのは[`image-preview-dialog.tsx`](../src/components/dashboard/image-preview-dialog.tsx)だけで、`target="_blank"`で別タブに開かない**（#2065）。
  このアプリはホーム画面へ追加して使う（`app/manifest.ts`の`display: "standalone"`）。
  **その起動のしかたではタブもアドレスバーも無く、別タブで開いた画像を閉じて元の画面へ戻る
  導線が画面から消える。** 画像に入口を足すときは、本文・コメント
  （[`markdown-body.tsx`](../src/components/dashboard/markdown-body.tsx)）でも入力欄の添付
  サムネイル（[`mention-textarea.tsx`](../src/components/dashboard/mention-textarea.tsx)）でも
  このダイアログを通す。別タブで開く導線はプレビューの下辺のリンクとして残してある。
  **アーティファクトの「別ウィンドウ」（#2210）も同じ扱いで、スマホでは出さない**（PCだけの
  `md:`表示）。開くのはPCの別ウィンドウで、スマホでは重ね表示のまま——どちらも全画面になる
  スマホでは並べて見比べられず、戻る導線だけが消えるため。単独ページ（`/artifacts/<id>`）自体は
  URLを送られて開いたときのために残す（見出しに「Issueを開く」を持たせてある）。
  - **全画面に重ねるものは、背景を押して閉じる判定を自分で持つ。** Radixの
    `onPointerDownOutside`は「Contentの外側」を見るが、Contentが画面全体を覆っていると
    外側が存在しない。プレビューは画像そのもの以外のクリック（`event.target`が余白か）で閉じる。
  - **スマホの戻る操作で閉じたい重ね表示は、開いている間だけ履歴を1つ積む**
    （[`hooks/use-history-dismiss.ts`](../src/hooks/use-history-dismiss.ts)）。積まないと
    戻る操作が下の画面へ効き、閉じたつもりが現在地まで変わる。深さの数え方は
    [`lib/history-stack.ts`](../src/lib/history-stack.ts)に合わせ、閉じた時点で
    `history.back()`により自分が積んだぶんを片付ける。
  - **`useHistoryDismiss`を使う重ね表示を、閉じると同時に別の重ね表示へ切り替えない**（#2972）。
    閉じた側の`history.back()`は非同期に届くため、同じ描画で開いた側が積んだエントリを
    外してしまい、開いた直後に閉じる。入力欄の添付をプレビューから書き込みエディタ
    （[`image-annotation-dialog.tsx`](../src/components/dashboard/image-annotation-dialog.tsx)）へ
    移るときは、プレビューを閉じずに上へ重ねている。popstateは開いている全員に届くので、
    エディタを閉じるとプレビューも一緒に閉じる（積んだ1件ぶんは残るが、ズレは安全側）。
  - **全画面の重ね表示を上へ重ねるときは、同じ`z-50`の層どうしの順番をDOM順に任せない**（#2983、#2993）。
    iOS Safariはアニメーション（`animate-in`）や`backdrop-filter`（共通Dialogの暗幕の
    `backdrop-blur-xs`）を持つ層を順番どおりに描かず、下のダイアログの暗幕が書き込み
    エディタの上に乗って、タップも奪われた（PCのChromeでは再現しない）。エディタは
    `z-60`に上げて中身にも背景色を持たせ、下のプレビューは`suspended`で描画だけを外す
    （閉じると上の履歴の問題が起きるため、開いている扱いは保つ）。さらに共通Dialogの中で
    開くときは、親の半透明かつ`backdrop-filter`付き暗幕も書き込み中だけ描画・当たり判定から
    外す。これは共通`Dialog`のContextで行うため、編集Issue・新規Issue・横断質問のすべてに効く。
    上位の暗幕が最前面に合成されると、z-indexを上げても透明なカバーとして操作を塞ぐ。
    **不透明な全画面の層には、別要素の暗幕（Radixの`Overlay`）を重ねない**（#3006）。書き込み
    エディタ自身の暗幕（`bg-black/90`）と中身は同じ`z-60`・DOM順も正しかったが、iOS Safariは
    暗幕を中身より上に描き、画面全体が暗く覆われて入力も奪われた（報告スクショの白が`255→25`で、
    90%の黒と一致した）。中身が不透明ならOverlayは見た目上不要なので置かず、層を1枚にする。
    **スクショの画素値を測ると、どの層が覆っているかを暗幕の不透明度から特定できる。**
- **添付画像への書き込みは保存まで図形として持つ**（#2972。[`lib/annotation/shapes.ts`](../src/lib/annotation/shapes.ts)）。
  座標は元画像のピクセルで持ち、保存時に元の解像度で1枚へ描き出して新しい画像として
  アップロードし、添付を差し替える（元画像は未使用画像の整理で消える）。**色に意味は
  持たせない**——エージェントは線の形（文字に重なる横線・矢印・書き足した文字）で意図を
  読むため、何をしてほしいかは本文にも一言書く。キャンバスの`pointerdown`は既定動作を
  止めている。止めないと互換のmousedownで、出したばかりの文字の入力欄からフォーカスが外れる。
  **2本指ピンチでの拡大・縮小・パン（#3018）は、`canvas`自体でなくそれを包む内側の`div`へ
  CSS `transform`（`translate`+`scale`）を掛けて実現する。** Pointer座標→画像座標の変換
  （`toImagePoint`）は`getBoundingClientRect()`を使っており、これは`transform`適用後の
  実際のスクリーン上の矩形を返すため、ズームしても変換ロジックの変更は不要だった。
  ズームの影響を受けない基準矩形（`outerRef`）を別に持ち、ピンチの中心点をその基準の
  ローカル座標として固定したうえで新しい`translate`を計算する（中心点固定ズーム）。
  2本指目が触れた時点で進行中のペン・移動・文字入力は破棄し、1本指以下に戻るまでは
  ピンチ扱いのままにする——同じ`canvas`上でシングルタッチ操作とピンチが競合するため。
  **消しゴム（#3055）は元の画像を消さず、図形の一覧から消す。** ペンの線は線分単位で削り、
  残った連続部分を別のペンの線へ分ける（`eraseShapesAt`）。矢印・四角・文字は部分で消せない
  ので当たった時点で丸ごと消す。ポインタが1イベントで飛んでも取りこぼさないよう、前の位置から
  半径の半分ずつ刻んで当てる（`eraseShapesAlong`）。**1回のなぞりは離した時点で履歴1件**
  （途中は`moving`と同じく表示用の一時状態）なので、「元に戻す」1回で戻せる。消しゴムの
  輪郭はキャンバスへ描くが、保存時の描き出しには含めない。
- **設定項目の長い補足は、ラベル横の情報アイコン（[`ui/info-hint.tsx`](../src/components/ui/info-hint.tsx)）へ入れる**（#4108）。
  常時表示の段落にしない。現在値・警告（例: 判定AIでJevを選んだときの送信先）・「選んだ時点で保存」のような
  操作結果に直結する短い補足だけは畳まずに出す。
  **設定に限らず、操作の判断に要る理由（押せない・効かない理由）を`title`属性だけに書かない**（#6485。
  スマホではホバーできない）。本文で出すか`InfoHint`を横に置く。ボタンの中には置けない（入れ子になる）。
- **画面内のタブ・表示の切り替えは[`hooks/use-url-tab.ts`](../src/hooks/use-url-tab.ts)でURLに持つ**（#6485）。
  PR詳細は`prtab`（重ね表示は`prmodaltab`）。対象のPRを持つ`pr`・`prmodal`が変わると
  `useHistoryNavigation`がタブ側を落とすので、呼び出し側で概要へ戻す処理は書かない。
- **AI・モデル区分は「①共通（AI実行プロバイダー）→②実行場所ごと（ローカル・GitHub Actions・アプリ内AI）→
  ③工程ごとの個別設定（計画レビュー・PRレビュー修復）→いまの実行内容」の順に並べる**（#5643）。見た目の部品は
  [`settings/ai-model-layout.tsx`](../src/components/dashboard/settings/ai-model-layout.tsx)、値と保存は
  `execution-settings-section.tsx`が持つ。**AIの設定は`AppSetting`の1行で、ホスト（DeskMini・Mac mini）ごとの値は無い。**
  画面では機体名を出さず「ローカル実行（DeskMini・Mac mini 共通）」と書く。新しい欄はどの実行場所のカードに入るかを先に決め、
  場所を問わない欄だけを①に置く。保存は区分下部の固定バー1つに揃え、即時保存の欄（公開承認の自動化）には「すぐ保存」の印を付ける。
  **例外は「本番レビュー」カード**（#5721。[`settings/release-review-settings-card.tsx`](../src/components/dashboard/settings/release-review-settings-card.tsx)）で、
  担当と実行ホスト（ホスト一覧を専用APIから読む）を持ち、変えた時点で保存する。ホストを選べる設定はこの1枚だけ。
- **AIモデル区分の末尾の「いまの実行内容」（[`settings/execution-flow-overview.tsx`](../src/components/dashboard/settings/execution-flow-overview.tsx)）は、
  工程ごとの実効エージェント・モデルを確認用に1枚で見せる**（#4108・#5643）。行の組み立ては
  [`lib/execution-flow-settings.ts`](../src/lib/execution-flow-settings.ts)の`resolveProviderFlowRows`で、モデル名の解決は
  `resolveExecutionFlows`に任せる。**画面へ渡る機能別のAI設定（`githubActionsAgent`・`defaultDispatchAgent`・
  計画レビューのエージェント・アプリ内AIのモデル）は`inherit`を解決済みの値で、追従か個別設定かは値から読めない。**
  そのため生の行から`readAiProviderOverrides`で別に読み、`AppSettingsValues.aiProviderOverrides`として保存後も更新する
  （機能別の値を送る保存は、その項目を`inherit`から固定値へ変えるため）。
- **設定画面に項目を足すときは`components/dashboard/settings/`の該当区分へ入れる**（#1539）。
  区分は[`settings-sections.ts`](../src/components/dashboard/settings/settings-sections.ts)が唯一の定義で、
  PCの設定ダイアログ（[`settings-dialog.tsx`](../src/components/dashboard/settings/settings-dialog.tsx)）と
  スマホの設定画面（[`mobile/mobile-settings-screen.tsx`](../src/components/dashboard/mobile/mobile-settings-screen.tsx)）が
  同じ配列と同じセクションコンポーネントを読む。**片方の画面にだけ項目を足さない。**
- **設定画面はPC・スマホとも全画面で、区分の中は枠で囲まない**（#5889）。器は`Dialog`のままで、
  クラスは[`settings/full-screen-settings.ts`](../src/components/dashboard/settings/full-screen-settings.ts)を共有する。
  区分内のまとまりと一覧の行は`border-b`などの区切り線と余白で分け、`rounded-lg border`のカードを足さない
  （枠の中に枠が重なって読みにくかった）。枠を持つのは入力欄・ボタン・注意／エラーの色付き帯だけ。
  `github-status-list.tsx`・`knowledge-board-panel.tsx`のように`settings/`の外にある中身の部品も同じ。
  `env(safe-area-inset-bottom)`は`viewportFit: "cover"`が無く0になり得るため、下端は固定の余白と併用している。
  **並びは、設定値系（表示・通知・実行設定）→操作系（フリート運用・画像）→読むだけの区分
  （障害状況・共通知識・更新履歴）**（#3767）。実行設定は保存ボタンの上を
  「実行の動かし方」「使うAIモデル」、下を「その場で保存される設定」で分け、フリート運用は
  「配布・同期」「認証情報」の見出しで分ける。
  区分は機能の性質で割っており、**保存を押すまで効かない設定値は「実行設定」、押した瞬間に
  GitHub Actionsが走る操作は「フリート運用」**へ入れる。混ぜると「保存ボタンがどこまで効くのか
  分からない」という元の状態に戻る。読み取り系のデータ取得は
  [`hooks/use-settings-data.ts`](../src/hooks/use-settings-data.ts)へ集約する。
  **「表示」区分（#1552）はそのどちらでもない「ユーザーごとの画面の見え方」**で、
  切り替えた時点で即座に効き、GitHubには何も起こらない。中身はリポジトリの表示・非表示
  （[`settings/repository-visibility-section.tsx`](../src/components/dashboard/settings/repository-visibility-section.tsx)）で、
  実体は既存の`HiddenRepository`。**切り替える口は左メニュー（`sidebar-nav.tsx`）・スマホの
  リポジトリ画面（`mobile-repos-screen.tsx`）・この区分の3か所あるが、状態を持つのは
  `IssueDeckShell`の`repositories`だけ**なので、どこで変えても他へその場で伝わる。
  一括操作（すべて表示・すべて非表示）だけは`PUT /api/repositories/hidden`にまとめ、
  1件ずつのトグルは従来の`POST`/`DELETE`のまま。件数の数え方と一括の対象決定は
  [`lib/repository-visibility.ts`](../src/lib/repository-visibility.ts)へ寄せる。
  **非表示はIssue一覧・各ビューの件数・通知にも効く**（#2279。#367以来「効かない」ままだった
  範囲を揃えた。効く範囲の一覧と、どこで除いているかは下の「非表示にしたリポジトリ〜」を参照）。
  **この区分の行は3項目（全体に表示・Issue作成・ブランチ画面）で、どれも同じ分割ボタン**（#5087。
  行全体のクリックでは何も変わらない。スマホはアコーディオン）。**「ブランチ画面」（`BranchViewRepository`、
  `lib/branch-view-visibility.ts`）は全体非表示と独立で、ブランチ画面の並びだけを変える**——絞るのは
  `BranchFlowView`が取得済みの一覧に対して行い、`/api/branch-flow`の取得は
  狭めない。「動きがある時だけ表示」は取得失敗・読み込み中なら表示側に倒し、左メニューで選んだ
  リポジトリは設定にかかわらず並べる。
- **設定画面は「開いた区分のぶんだけ」読み込む**（#2022）。以前は設定を開いた時点で5本
  （レート制限・API使用量・Claude使用量・GitHubの障害状況・PAT一覧。#3827で使用量系は設定から外した）が走り、さらに
  「フリート運用」を開くと共有ワークフローのタグ照会と同期履歴が走っていた。今は
  **区分を開くまで取りに行かない**という原則で2か所に分けている。
  - [`hooks/use-settings-data.ts`](../src/hooks/use-settings-data.ts)が先読みするのは
    **障害状況とPAT一覧だけ**——どちらも区分を開かずに出す警告バッジの材料で、遅らせるとバッジが出ない。
    GitHubの使用量は#3827でStatusHubへ移し、設定では取らない。
  - フリート運用の3区画は
    [`settings/lazy-fleet-panel.tsx`](../src/components/dashboard/settings/lazy-fleet-panel.tsx)の
    カードで畳み、**押した時点で初めて中身をマウントする**（中のセクションはマウント時点で
    取りに行くため、マウント＝通信になる）。**閉じてもアンマウントしない**（`hidden`で隠すだけ）
    ——開閉のたびに同じ取得が走るのを避け、入力中の対象キーも残す。見出しは各カードが持ち、
    中のセクション側には置かない（同じ文言が2行並ぶ）。
  **PATのカードだけは畳んでも取得が減らない**（上のとおり先読みするため）。減るのは描画だけで、
  代わりに期限切れの件数をカードの見出しへ出して、開かずに気づけるようにしている。
- **設定の「フリート運用」でリポジトリを並べる一覧は
  [`fleet-repository-row.tsx`](../src/components/dashboard/fleet-repository-row.tsx)の行を使う**（#1952）。
  シークレット同期・共有ワークフローのタグ・自動修復ワークフローの3つが同じ画面で隣り合うため、
  行の作り（狭い画面は「名前」「結果」の2段・広い画面は1行・長い文言は段を改めて折り返し・
  行の境目に罫線）をここへ寄せる。**アイコンとリポジトリ名を`truncate`＋`ml-auto shrink-0`で
  並べ直さない**——長い文言がスマホ幅で画面の外へ出て読めなくなる（#1942で片方だけ直した結果、
  同じ画面で行の作りが割れていた）。
- **「Claudeレビューの実行条件」カード（#2948）は、各リポジトリのcaller（`claude-review-develop.yml`）の
  `with:`と、直近のIssue PRで`review / claude-review`が走ったかを並べる**。解析は
  [`lib/review-gate-config.ts`](../src/lib/review-gate-config.ts)の純関数、取得は
  [`lib/github/review-gates.ts`](../src/lib/github/review-gates.ts)、画面は
  [`settings/review-gate-section.tsx`](../src/components/dashboard/settings/review-gate-section.tsx)。
  - **行の内訳の「条件変更のIssueを起案」（#3590）は、現在の条件と直近の実行状況を入れた新規作成ダイアログを開くだけで、起票しない。** 下書きは[`lib/review-gate-issue-draft.ts`](../src/lib/review-gate-issue-draft.ts)。作成ダイアログで選べない（非表示・Issue作成対象外の）リポジトリの行はボタンを無効にする
  - **取得は「callerとPR一覧（リポジトリ5件ずつ）」→「Issue PRのチェック集約（PR10件ずつ・並行4本）」の
    2段階に分けてある（#2963）。** GitHubのGraphQLは約10秒で打ち切られて502・504（`We couldn't
    respond to your request in time`）を返し、所要時間は`statusCheckRollup`を読むPRの件数にほぼ
    比例する（issue-deckで30件約5秒・10件約1.5秒。`checkSuite.workflowRun`を辿るかはほぼ効かない）。
    PR×チェックの入れ子を複数リポジトリぶん1クエリへ並べると、ポイント上限に届かなくても時間で
    落ちる。集約の取得に失敗したクエリは画面全体を500にせず、その行だけ「実行状況を取得できませんでした」にする
  - **「雛形のまま」は`main`の雛形（`.github/templates/callers/claude-review-develop.yml`）の
    risk-paths行との行単位の一致で決める。** 雛形を改訂すると、旧雛形のままのリポジトリは
    「固有パスのみ」に見える（旧版の履歴は持たない）。`risk-paths`の行の読み方（空行と`#`行を
    飛ばし、最初の` :: `で分ける）は再利用ワークフローのループに揃えてあり、片方だけ変えない。
    既定値（`REVIEW_INPUT_DEFAULTS`）も`workflow_call.inputs`の`default`と揃える
  - **callerは`develop`のものを読む**（`pull_request`はマージ先の定義で動くため）。無ければ既定ブランチ
  - **数えるのは`issue-<番号>`ブランチのPRだけ。** `release/`・`workflow-tag/`はゲートの
    「対応Issue番号不明」に当たって常にレビューされるため、含めると割合が実態より高く見える
    （2026-09-14のaide-botでは直近8件のうち実行7件だったが、うち6件は`release/`・`workflow-tag/`で、
    Issue PRは2件中1件がskipだった）
  - **実行・skipの判定はPR一覧と同じ`toAiReview`を通す**（`check-rollup.ts`の`claudeReviewOfContexts`）。
    別に作ると再実行したPRなどでPR一覧の「レビュー未実行」と件数が食い違う。`claude-review`の
    `skipped`は2つの意味を持つ——ゲートで見送られたか、`risk-check`が落ちた（`risk-paths`の書式誤り
    など。`claude-review`は`needs: risk-check`）か。後者は「判定エラー」として分けて出す。
    **`.github/workflows/`を変えるPRは「実行」に数えられる**（claude-code-actionの検証機構で
    Claudeを実行しないまま`success`になり、check-runの結論からは見分けられない）
  - **`/api/workflow-tags`（caller本文を取得済み）へ相乗りさせない。** こちらはPR30件ぶんの
    `statusCheckRollup`まで読むため、配布カードを開くたびに走らせない
- **更新履歴（設定の「更新履歴」区分・#1764）に手で書き足さない。** データは
  [`lib/changelog.ts`](../src/lib/changelog.ts)の`APP_CHANGELOG`で、リリースのたびに
  `package.json`の`"version"` lifecycleスクリプト
  （[`scripts/version-changelog.mjs`](../scripts/version-changelog.mjs)）が、共有ワークフローの
  生成した`RELEASE_CHANGELOG`（何が変わったか）と`RELEASE_USAGE`（どう使うか・#1729）を
  配列の先頭へ足す。**`RELEASE_CHANGELOG`が空のリリースはエントリを作らない**（#3282。かつては
  「（変更内容を追記してください）」の枠を作り、誰も埋めないまま画面に残っていた）。**バンプ時に依存はインストールされないため、このスクリプトはNode標準
  モジュールだけで書き、`preversion`は作らない。** 表示は
  [`settings/changelog-section.tsx`](../src/components/dashboard/settings/changelog-section.tsx)で
  PC・スマホ共通。**バージョン表示（`app-version-button.tsx`）は区分の外**（PCは左タブ最下部・
  スマホは一覧最下部）に置く——アカウント区分の中にあった頃は開かないと見えなかった。
- **GitHub Appのレート制限をサーバー間で読む`GET /api/github/rate-limit/apps`**（#3830）。（かつて設定画面向けにあった`GET /api/github/rate-limit`は#3827で削除。応答の形はその名残）セッションに依存せず全インストールを返す。認証は`/api/typesafe/usage`と同じ`OPS_API_TOKEN`のBearer（新しいシークレットは増やさない）。StatusHubの利用枠画面が読む。
- **枠の消費を出すバーは[`usage-meter.tsx`](../src/components/dashboard/usage-meter.tsx)を使う**（#1651）。
  Claudeプラン使用量（`claude-usage-card.tsx`）などが読む。**使用量を左から右へ伸ばし、経過時間は
  同じバーの上に立つ縦の目盛りで示す。** 以前は残量を描いていたので消費が進むほどバーが縮み、
  経過時間も別の細いバーとして下に並んでいた。**片方だけ旧表示に戻さない**——同じ画面に
  「伸びるバー」と「縮むバー」が混在すると、どちらの向きで読むのかが行ごとに変わる。
  shadcnの`Progress`は`overflow-x-hidden`で端が欠けるため目盛りを重ねられず、この用途では使わない
  。
  リセットの絶対時刻は下段の幅に収まらないため画面には出さず、`title`（ツールチップ）にだけ置く。
- **ヘッダーの利用枠ゲージは[`claude-usage-gauge.tsx`](../src/components/dashboard/claude-usage-gauge.tsx)**（#5927）。
  全画面が定期的に読むので、`GET /api/claude/usage/indicator`は`readClaudeUsagePassively`
  （[`lib/claude/usage-passive.ts`](../src/lib/claude/usage-passive.ts)）を通し、5時間枠が動いているか作業中の
  Claudeセッションがある間しか取り直さない。**人の操作を伴わない読み取りで`fetchClaudeUsage`を直接呼ばない**
  （送信が5時間枠を始める）。**ヘッダーのアイコン列に共通の部品は無い**——PC・iPadは`topbar.tsx`の1か所だが、
  スマホは各画面が自前で並べているので、常設のアイコンを足すときは`MobileDispatchStatusButton`の利用箇所をすべて直す。
- **設定の「障害状況」区分はGitHubの障害状況だけを出す**（#3827）。かつてあった「GitHub使用量」カード
  （`API`のレート制限・呼び出し回数と`ACTIONS`の実行時間。#2212）はStatusHubで扱うため、表示・取得フック・
  専用GET API・Actions課金の取得（`actions-billing.ts`）ごと削除した。呼び出し回数の記録（`lib/github/api-usage.ts`）と
  `GET /api/github/rate-limit/apps`は残る。
- **GitHub App（REST）の消費の内訳は`GET /api/github/api-usage`で見る**（#5367・#5373）。機能×エンドポイント別の
  計測（`features`）に加え、`rateLimits`にGitHubが数えたインストール単位の実消費（`used`）と、同じ窓に入る
  計測ぶん（`measuredInWindow`）・その差（`unmeasuredInWindow`）を返す。**消費源は3系統**ある——
  (1)画面のポーリング、(2)サブPCのpollerが叩く巡回（`*-sweep`。サーバー内に巡回タイマーは無い）、
  (3)各リポジトリのGitHub Actionsが`actions/create-github-app-token`で同じApp（`WORKFLOW_APP_ID`）の
  トークンを発行して使う分。**(3)はプロセス内の計測に載らない**ので、`unmeasuredInWindow`が大きければ
  Actions側を疑う。
  - **ETagの条件付きGET（`conditional-request.ts`）を通る取得は、304を計上しない**——GitHubも304を
    レート制限に数えないため、計測は「呼び出し回数」ではなく「枠を消費した回数」になる。取得をETagへ
    寄せた前後で`last60min`を比べると、減った分は呼び出しの削減ではなく304になった分として読む。
    #5373でリリース系のPR一覧（`fetchOpenPullRequestsForBase`）・`package.json`の版（`fetchPackageVersion`）・
    ブランチ先端（`fetchBranchHeadSha`）をETagへ寄せた。三点比較（`compareBranches`）は応答にファイル差分を
    含み大きく、プロセス内キャッシュへ常駐させると本番のメモリを圧迫するため寄せていない
  - **繰り返し呼ばれるREST取得の一覧**（#5380時点のコードから。量は26リポジトリでの推定で、正は上の
    `features`の実測）。巡回の間隔はサーバー側の`lastSweptAt`（プロセス内）で間引くため、再起動直後は全巡回が即走る。

    | 経路 | 間隔 | 何に比例するか | ETag |
    |---|---|---|---|
    | PR画面の一覧（`/api/pull-requests`。open・`scope=all`のclosed） | 10秒（Issue一覧のPR待ち行は60秒） | リポジトリ数 | あり（`fetchPullRequestPage`） |
    | 衝突巡回・レビュー停滞／引き継ぎの救済（`conflict-sweep`・`auto-repair-sweep`内） | 5分・3分 | リポジトリ数 | あり（`fetchOpenPullRequests`） |
    | リリース通知の巡回（`release-push-sweep`・`release-merge-push-sweep`） | 5分・10分 | リポジトリ数 | 大半あり（#5373でPR一覧も） |
    | 進捗巡回（`progress-sweep-run.ts`） | 5分 | 盤面の対象Issue数（1件あたり数〜十数回） | `fetchPullRequestsForHead`・`fetchBranchHeadSha`はあり。`main`との比較は#5438で先端SHAとのSHA同士にしてメモ。`develop...issue-<番号>`の比較と`fetchCommentsForIssue`は素のGET |
    | Issue詳細のPR（`/api/issues/pull-requests`。CI実行中のみ） | 20秒 | 表示中のPR数（`fetchPullRequest`） | あり（#5382で`actions-api`の`fetchPullRequest`をETag化） |
    | Issue一覧の実行中表示（`/api/issues/workflow-running`） | 20秒 | 実行中のIssue数（`fetchWorkflowRun`＋`fetchWorkflowRunJobs`） | 無し |
    | Issue詳細のコメント再取得（`/api/issues/comments`） | 60秒 | 開いているIssue（ページング） | 無し |
    | 自動修復ループ（`auto-repair-sweep`のrunning分） | 30秒 | 稼働中のループ数 | 無し |
    | 稼働中の系列（本番復旧・リリース完了・修正系列・依存待ち・親run） | 30〜60秒 | 稼働中の系列数（普段は0） | PR単体・ブランチ先端はあり（#5382）。SHA同士のcompareはプロセス内で覚える |
    | 本番公開後のdevelop同期（`runDevelopSyncSweep`） | 5分 | 候補を一度でも持ったリポジトリ数 | ブランチ先端はあり（#5382）。`compare/{develop}...{main}`はSHA同士なので覚える |
    | 作り直し履歴の掃除（`rebuild-history/sweep`） | 5分（#5382で間引き） | 履歴のあるリポジトリ数（iOSは直近のマージ済みリリースPR最大5件） | あり（#5382） |

    一覧系はETag済みで、変化が無ければ枠を消費しない。**素のGETで対象件数に比例するもの（進捗巡回と
    20秒ポーリング）が、削減の候補になる。** Actionsで定期起動するのは`claude-conflict-resolve.yml`の
    15分cronだけで、検出は`github.token`で行うため、App枠を使うのは衝突があるときに限られる。
    削減に手を入れる前に、本番の`GET /api/github/api-usage`で`features`の上位（`last60min`）と
    `rateLimits[].unmeasuredInWindow`を見て、表の推定が実測と合っているかを確かめる（#5382）。
  - **#5382の実測（本番・直近60分7,019回）では、最大は機能未分類の`other`（2,861回）だった。** 中身は
    `GET pulls/{n}`が1,694回、`git/ref/heads/main`・`develop`が約200回ずつ、同じSHA組の`compare`の取り直し。
    表の推定（進捗巡回・20秒ポーリング）ではなく、**pollerが叩く巡回ルート（`/api/repositories/*/sweep`・
    `/api/dispatch/*/sweep`）が`withGithubApiFeature`で包まれておらず`other`へ混ざっていた**のが原因で、
    発生源を切り分けられなかった。巡回ルートを新しく作るときは、必ず固有の機能キーで包む。
    不変な取得（SHA同士の比較）は[`immutable-memo.ts`](../src/lib/github/immutable-memo.ts)で覚え、
    変わりうる単体取得（PR・ブランチ先端）は`githubFetchJsonWithEtag`へ寄せる。後者の戻り値はキャッシュと同じ
    実体なので、呼び出し側が書き換えうる関数（`fetchPullRequest`など）は`structuredClone`で写して返す。
  - **GraphQLは計測に載るが、REST枠の件数には数えない**（#5438）。`githubGraphql`も`githubFetch`を通るため
    `/graphql`として計上されるが、GitHubのレート制限ではRESTの`core`とは別の枠（`graphql`）。以前は混ぜて
    数えており、#5438の実測では「このサーバーの計測」6,706件に対しREST実消費は約4,134件だった（上位の
    「ブランチ状況の取得」はほぼ全部、「進捗の取り残しの巡回回収」は約6割がGraphQL）。いまは`features[].last60min`・
    `measuredInWindow`がRESTだけ、GraphQLは`features[].graphql`・`totalGraphql`に分けて返す。
    **用途別の件数を減らす前に、それがRESTかGraphQLかを`endpoints`で確かめる**（`/graphql`は`endpoints`に出ない）
  - **#5438の実測で実際にREST枠を最も使っていたのはiOS配布結果（`/api/repositories/ios-testflight`）**。
    ブランチ画面の行が未配布の間60秒、内訳を開くと10秒で取り直し、1回に素のGETを約7本使っていた。
    [`ios-testflight-fetch.ts`](../src/lib/github/ios-testflight-fetch.ts)でrun一覧を条件付きGET（使う項目だけを覚える）、
    完了したrunのjobs・注釈とデプロイ成功（`fetchDeployRunForSha`）をメモにし、変化が無い間の取り直しは枠をほぼ消費しない。
    ブランチ状況のmain反映判定（`resolveMainInclusion`のGraphQL 2本）も、main・develop先端とPR番号の組で覚える
    （全PRを判定できたときだけ）。**進捗巡回の盤面全件読み（`fetchProjectItems`。約4,600件を100件ずつ）は
    GraphQLで、5分ごとに約46回投げている**——GraphQL枠を圧迫し始めたら次の削減先になる
  障害状況カードの右上には、`GET /api/github/status`が返す`fetchedAt`を「取得 10/3 13:15」の形で出す。
  カードはPC・スマホ共通の`settings/status-section.tsx`が組み立てる。
- **issue-deck自身が投げたAI API呼び出しは、機能別に計上している（画面には出さない）**（#2347）。
  かつては設定の「使用量と障害状況」→「AI使用量」画面に機能別の内訳カード（「アプリ内AI機能別」）を出していたが、
  **#3062で表示（カード・取得フック・`/api/claude/api-usage`）を削除した**。計上
  （[`lib/claude/api-usage.ts`](../src/lib/claude/api-usage.ts)・`ClaudeApiUsageBucket`）は残っており、
  読む画面は無い。プラン枠（5時間枠・週間枠）のメーターは`claude-usage-card.tsx`・
  [`lib/claude/usage.ts`](../src/lib/claude/usage.ts)が別に受け持つ。
  月次APIクレジットを先に使う切替は[`lib/claude/credit.ts`](../src/lib/claude/credit.ts)、サブPC・Mac miniの`claude -p`は
  `scripts/claude-credit-run.sh`が受け持つ（[claude-api-credit.md](multi-agent/claude-api-credit.md)、#5932）。
  **Anthropic APIを叩くのは[`lib/claude/request.ts`](../src/lib/claude/request.ts)だけにする**——
  数えられるのはそこを通った呼び出しだけで、`fetch`を各機能へ書き戻すと計上から漏れる。
  トークン数は推計ではなく応答の`usage`の実測値で、キャッシュの読み書きも合計に含める
  （どれもプラン枠を消費するため）。集計は5分バケット＋`ClaudeApiUsageBucket`への永続化で、
  `src/instrumentation.ts`が起動時に復元する。**GitHub版と違い、DBへ書くのはバケットの
  繰り上がり時ではなく呼び出しのたび**——GitHub APIは常時ポーリングがあり5分以内に必ず
  繰り上がるが、AIの呼び出しは9つともボタン起点で次まで数時間空くことがあり、繰り上がりを
  待つといちばん見たい直近の消費が保存されないまま再起動で消える。
  **保持は7日で、集計のウィンドウも`過去1日`・`過去7日`の2つだけ**（プラン枠が5時間・週間なので、
  GitHub側の「今時」に当たる区切りがAIには無い）。
  **`lib/claude/`のうち画面からも読む定数・純粋関数は
  [`limits.ts`](../src/lib/claude/limits.ts)、集計の型は
  [`api-usage-totals.ts`](../src/lib/claude/api-usage-totals.ts)へ置く**——
  AI呼び出し本体（`issue-search.ts`など）から値importすると、集計モジュールごと
  クライアントバンドルへ載る（後述の`issues-api.ts`と同じ分け方）。
  **無人実行・ローカルセッション（Claude Code本体）の消費はここに入らない**——転記ファイル
  からしか取れず、読む側は`scripts/lib/session-transcript.sh`を使う限られた場所（使用量集計・中断検知・
  Codexの作業ステップ・別のAIへ引き継ぐときの要約〈#3496〉）に限定してある。
  同じプランを共有しているので、それらは`プラン枠`のメーターに合算で表れる。
  **画面の代わりに、ops-dashboardへ`GET /api/ai-usage`で公開している**（#3263。
  [`lib/ai-usage-export.ts`](../src/lib/ai-usage-export.ts)、認証は`OPS_API_TOKEN`のBearer）。
  月次APIクレジットで使った概算額はStatusHub向けに`GET /api/api-credit/usage`で返す
  （[`lib/api-credit-usage.ts`](../src/lib/api-credit-usage.ts)、#5953）。
  DeepSeekの残高と使用額の概算は`GET /api/deepseek/usage`（[`docs/deepseek.md`](deepseek.md)、#6283）。
  公開リポジトリの計画・コード・全体レビューをDeepSeekで動かす設定と判定は[`lib/review-deepseek.ts`](../src/lib/review-deepseek.ts)・[`-server.ts`](../src/lib/review-deepseek-server.ts)、サブPCが鍵を受け取る口は`GET /api/dispatch/deepseek-key`、隔離した起動は`scripts/deepseek-claude-run.sh`、モデルに使わせる読み取り専用gitは`scripts/deepseek-read-git.sh`（#6290。[`docs/deepseek.md`](deepseek.md)「公開リポジトリのレビュー」）。
  ローカルの実装セッションをDeepSeekで動かす部品は[`scripts/lib/deepseek-session.sh`](../scripts/lib/deepseek-session.sh)、起動の分岐は[`scripts/run-issue-session.sh`](../scripts/run-issue-session.sh)の`DEEPSEEK_MODEL`（#6289。[`docs/deepseek.md`](deepseek.md)「ローカルの実装セッション」）。
  ops-dashboardの「アプリ別のAI利用」の形に合わせ、**Claude・OpenAI・Jevすべてを機能×モデルごとの1行**で返す。
  **`inputTokens`は「キャッシュに載らなかった分」**で、OpenAIだけは記録済みの`input_tokens`が読み込み
  キャッシュを含むため公開時に差し引く（記録側は区別していない）。1行でも形が違うとops-dashboardは
  応答全体を捨てるので、数値は有限の非負整数に丸める。既存の`/api/typesafe/usage`（Jevだけ・回数と入力
  トークンだけ）はそのまま残す。**`/api/typesafe/usage`の任意フィールド`totalInputTokens`は、7日で消える5分バケットとは別のDBテーブル`ClaudeApiUsageCumulative`（モデル別・加算のみの通算カウンタ。呼び出しのたびに`onCallRecorded`から`increment`）のJev分の合計**（#3500。DBを読めないときはフィールドごと省く）。**ops-dashboardはいまこのURLを読んでいない**（#6337で確認）。連携先の一覧
  `src/lib/ai-app-usage/sources.json`へ`issue-deck`の名前で足すと、TypeSafe連携からのJevの補完をやめて
  こちらを正にする（両方を数えるとJevが二重になる）。切り替えはops-dashboard側の変更。
  **単価は[`lib/ai-model-pricing.ts`](../src/lib/ai-model-pricing.ts)にあり**（#2717）、
  API換算の目安の金額を出すときに引く（プランの実費ではないと断る）。
  **単価を知らないモデルが1つでも混じっているときは金額を出さない**——足りない分を0として
  足すと、実際より安い金額になる。
- **「AI使用量」画面の内訳カードは`リポジトリ別`・`セッション種別別`の2枚**（#3062）。
  以前は3枚目に「アプリ内AI機能別」（issue-deck自身のAPI呼び出しの内訳。#2752で種別別の隣へ
  移した）があったが、表示ごと削除した。**`リポジトリ別`は棒ではなく円グラフ**（金額が全体の3%以上
  ＋その他。#3060・#3454。[`repository-pie-chart.tsx`](../src/components/dashboard/repository-pie-chart.tsx)・
  配置は[`lib/pie-chart-layout.ts`](../src/lib/pie-chart-layout.ts)。詳細は
  [multi-agent/session-inspect.md](multi-agent/session-inspect.md)）。
  - **見出しは「何で分けたか」で揃え、`whitespace-nowrap`で折り返させない。** 「種別別」は
    何の種別か分からない、という指摘から揃えた。**スマホ幅ではカードの中身が337pxしか無く**、
    見出しと右の補足が2行ずつに割れて上半分が文字で埋まる。あふれたときに省略記号へ落とすのは
    補足だけにする
  - **期間の指定は画面上部のセレクタ1つに寄せる**（`days`をpropで渡す）。カードが自前の
    「過去1日／過去7日」を持っていた頃は、上を30日にしたまま下だけ1日を見ることができた
- **ローカルセッション（Claude Code本体）の消費は、左メニューの「AI使用量」で見る**（#2504）。
  上のカードに入らないぶんで、**転記からしか取れず、本番のissue-deck（VPS）は転記を持たない**
  ため、サブPCのpollerが`scripts/lib/session-usage.sh`で集計して数値だけを押し込む
  （`POST /api/dispatch/session-usage` → `SessionUsage`）。画面は
  [`session-usage-panel.tsx`](../src/components/dashboard/session-usage-panel.tsx)で、
  集計の畳み込みは[`lib/session-usage-view.ts`](../src/lib/session-usage-view.ts)。
  **1行＝転記1本で毎回上書き**（`(host, sessionId)`で一意）にしてあり、期間の切り出しは
  画面側が`endedAt`で行う。**プラン枠への換算（「枠%」）は逆算した目安**で、実測の枠は
  同じ画面に置いた`ClaudeUsageCard`が受け持つ。流れと決まりは
  [multi-agent/session-inspect.md](multi-agent/session-inspect.md)を参照。
  - **「おまかせ」の判定の当たり外れは、この表と起動ジョブを結んで端末から見る**（#4852。
    `scripts/model-pick-outcomes.sh` → `GET /api/dispatch/model-pick-outcomes` →
    [`lib/model-pick-outcomes.ts`](../src/lib/model-pick-outcomes.ts)）。画面は無い。指標と見直しの基準は
    [multi-agent/prompts-and-models.md](multi-agent/prompts-and-models.md)「判定の当たり外れを測る」
  - **転記の残らないサブPCのPRレビュー（Codex PRレビュー）は別の受け口**（#3995。
    `POST /api/dispatch/review-usage` → [`lib/dispatch/review-usage.ts`](../src/lib/dispatch/review-usage.ts)）。
    `kind: "actions"`（「CI/CD・レビュー」）・`source: "local"`で保存し、試行ごとに1行。送り手は
    [`scripts/lib/review-usage.sh`](../scripts/lib/review-usage.sh)で、送れなかった報告を手元に残して送り直す
  - **サブPCのPRレビュー（Codex）そのものの状態は`DispatchJob`（`kind=PR_REVIEW`）が正本**（#3990）。
    純関数は[`lib/dispatch/pr-review.ts`](../src/lib/dispatch/pr-review.ts)、DB操作（依頼・状態・最終マージ判定の再開）は
    [`lib/dispatch/pr-review-jobs.ts`](../src/lib/dispatch/pr-review-jobs.ts)、受け口は`POST /api/dispatch/pr-review`
    （Actionsの依頼・状態取得）と`POST /api/dispatch/pr-review/resume-sweep`（pollerの巡回）。サブPC側は
    `scripts/start-codex-pr-review.sh --run`が`scripts/lib/pr-review-report.sh`で状態を報告する。経路・設計の判断は
    [multi-agent/code-review.md](multi-agent/code-review.md)「develop向けPRのCodexレビュー」
  - **リリースPRの統合検証は`DispatchJob`（`kind=RELEASE_VERIFY`）**（#4237）。積む処理は
    [`lib/dispatch/release-verify-jobs.ts`](../src/lib/dispatch/release-verify-jobs.ts)（`POST /api/dispatch/release-verify`の`request`が呼ぶ）、
    実行はサブPCの`scripts/run-release-verify.sh`、結果は`/api/dispatch/report`の`releaseVerification`から`ReleaseVerification`へ記録。
    コマンドはリポジトリ別に[`lib/release-verification-config.ts`](../src/lib/release-verification-config.ts)が持つ（全管理対象の導入台帳・根拠付き対象外。#4365）。
    導入状態は[`lib/release-rollout.ts`](../src/lib/release-rollout.ts)が導出し、設定＞フリート運用で一覧できる。
    設計は[multi-agent/release-verification.md](multi-agent/release-verification.md)
  - **リリース全体のAIレビューは`DispatchJob`（`kind=RELEASE_REVIEW`）**（#4238）。積む処理は
    [`lib/dispatch/release-review-jobs.ts`](../src/lib/dispatch/release-review-jobs.ts)、自動経路が統合検証の完了後に開始する判定は[`lib/release-review-start.ts`](../src/lib/release-review-start.ts)（純関数）・[`lib/dispatch/release-review-start.ts`](../src/lib/dispatch/release-review-start.ts)（#4763）、同じbase・headで別PRが完了済みの結果を引き継ぐ判定は[`lib/release-review-reuse.ts`](../src/lib/release-review-reuse.ts)（純関数）・[`lib/dispatch/release-review-reuse.ts`](../src/lib/dispatch/release-review-reuse.ts)（#5956）、
    担当は[`lib/release-review-assignee.ts`](../src/lib/release-review-assignee.ts)（`appAiModelReasoning`に従い、画面とジョブで同じ関数）、
    結果の正規化は[`lib/release-review-result.ts`](../src/lib/release-review-result.ts)（止める指摘か提案かの判定・降格は同じファイルの純関数`decideFindingBlocking`。#4765。ファイルパスの照合前の正規化は`normalizeReviewPath`で、ランナーの`JQ_NPATH`と揃える。#4768）、確認項目は[`lib/release-review-checklist.ts`](../src/lib/release-review-checklist.ts)、再レビューの文脈は[`lib/release-review-context.ts`](../src/lib/release-review-context.ts)・[`-load.ts`](../src/lib/release-review-context-load.ts)（#4559）、指摘ごとのユーザー判断は[`lib/release-review-decision.ts`](../src/lib/release-review-decision.ts)（純関数）・[`-store.ts`](../src/lib/release-review-decision-store.ts)・`POST /api/repositories/release/review-decisions`と画面の[`release-review-decision.tsx`](../src/components/dashboard/release-review-decision.tsx)（#4657）、AIの推奨判断と理由案は[`lib/release-review-recommendation.ts`](../src/lib/release-review-recommendation.ts)（純関数）・[`-store.ts`](../src/lib/release-review-recommendation-store.ts)・[`lib/claude/release-review-recommend.ts`](../src/lib/claude/release-review-recommend.ts)・`POST /api/repositories/release/review-recommendations`（#4676）、実行はサブPCの`scripts/run-release-review.sh`。
    画面の3区分は[`components/dashboard/release-review-sections.tsx`](../src/components/dashboard/release-review-sections.tsx)
    （PC・スマホ・本番マージの確認ダイアログで共通。`GET /api/repositories/release/verification`を部品自身が取る）。
    進捗（待機理由・工程・経過）は[`lib/release-verification-progress.ts`](../src/lib/release-verification-progress.ts)が
    `DispatchJob.progress`（実行側の`running`報告）から作る（#4277）
  - **新方式の公開フロー**（#5713）は[`lib/publish-flow/`](../src/lib/publish-flow/)にまとめる。進める入口は`advance.ts`、
    次の1手は`decide.ts`（純関数）、切り替えと旧方式の拒否は`flow-setting.ts`。APIは`app/api/repositories/publish-flow/`、
    画面は[`components/dashboard/publish/`](../src/components/dashboard/publish/)（リポジトリ画面・まとめて公開。#5715。
    旧「ブランチ」画面の`branch-flow-view.tsx`が各リポジトリの先頭に出す）、未公開の変更は`pending.ts`、版上げは
    `.github/workflows/reusable-release-flow-version.yml`（各リポジトリは`release-flow-version.yml`のcallerだけを持つ。#5881）。自動修正と質問（#5714）は`fix.ts`（IO）・`fix-decide.ts`・
    `fix-risk.ts`（純関数）、起票は`tasks.ts`、ジョブは`lib/dispatch/release-fix-jobs.ts`と`scripts/run-release-fix.sh`、質問画面は
    `publish-question-form.tsx`。設計は[multi-agent/release.md](multi-agent/release.md)「新方式の公開フロー」
  - **リリース候補の修正系列は`ReleaseFixSeries`**（#4317）。判断は[`lib/release-fix-series.ts`](../src/lib/release-fix-series.ts)（純関数）、
    起案・巡回・作り直しは[`lib/release-fix-series-run.ts`](../src/lib/release-fix-series-run.ts)、作り直しの実行は画面と共通の
    [`lib/release-rebuild-run.ts`](../src/lib/release-rebuild-run.ts)、API・巡回の入口は`app/api/repositories/release/fix-series/`、
    画面は[`components/dashboard/release-fix-panel.tsx`](../src/components/dashboard/release-fix-panel.tsx)。設計は[multi-agent/release-verification.md](multi-agent/release-verification.md)
  - **本番PR詳細の上部**（#4428）は[`components/dashboard/release-pull-request-overview.tsx`](../src/components/dashboard/release-pull-request-overview.tsx)。
    `pull-request-detail.tsx`は開いている凍結ブランチのリリースPRのときだけこれを先頭に出し、既存の表示を「詳細・履歴」として下に残す
  - **PRを選んだ作り直しは`ReleaseRebuildRequest`**（#4335）。選択の検証は[`lib/release-rebuild-selection.ts`](../src/lib/release-rebuild-selection.ts)（純関数）、
    起動と二重防止は[`lib/release-rebuild-selection-run.ts`](../src/lib/release-rebuild-selection-run.ts)（画面と修正系列で共通）、
    画面は[`components/dashboard/release-rebuild-selection-list.tsx`](../src/components/dashboard/release-rebuild-selection-list.tsx)。
    リリース準備の失敗は`ReleasePreparationFailure`（[`lib/release-preparation.ts`](../src/lib/release-preparation.ts)・
    `app/api/dispatch/release-preparation/`）で、画面は[`components/dashboard/release-preparation-alert.tsx`](../src/components/dashboard/release-preparation-alert.tsx)
  - **リポジトリ名の変更は`RepositoryNameAlias`で引き継ぐ**（#3613）。`SessionUsage.repository`は
    作業ディレクトリ名の短い名前で、改名すると旧名の行が別リポジトリに分かれる。
    [`lib/repository-alias.ts`](../src/lib/repository-alias.ts)がリポジトリ同期（と
    `installation_repositories`の`added`）で`Repository.name`が変わったときに旧名→新名を記録し、
    `GET /api/session-usage`が読み取り時に旧名を現在名へ寄せる。**行は書き換えない**（旧名の
    worktreeで走るセッションの再報告で上書き戻されるため）。**現存する名前は解決しない**
    （旧名が別リポジトリで再利用されても合算しない）。**同期は手動**（設定＞フリート運用の
    「GitHubからの再取得」）なので、改名後に再同期するまでは新名の行が別に表示され、再同期で
    遡って合算される。myroom→kurashioはマイグレーションで初期投入している
  - **画面の並びは「見出し＋報告の経過時間＋更新ボタン（右端）→ 実行中のセッション → プラン枠 →
    期間選択 → 期間の集計」**（#3257）。期間選択がプラン枠の下にあるのは、切り替わるのが下の
    集計だけだから。**期間を変えてもプラン枠・実行中のセッションは取り直さず描き直さない。**
    `use-session-usage.ts`が期間だけが変わった取得で前の応答を残し、`currentSessions`を前の参照の
    まま引き継ぐ。プラン枠は集計と別の状態（`plan`）なので期間には触られず、`memo`化した
    `PlanUsageSection`が描き直されない。画面は`data.days`が選択中の期間と一致するまで集計を隠す。
    プラン枠を取り直すのは初回と更新ボタンのときだけ
  - **プラン枠は集計と別のリクエスト（`GET /api/session-usage?plan=1`）で取り、画面は枠と
    スケルトンを先に描く**（#3304）。プラン枠の取得はClaudeの最小の推論リクエスト（最大10秒）と
    Codexへの問い合わせ（最大5秒）で、DBだけの集計・実行中のセッションより桁違いに遅い。
    1本にまとめていた頃は、これが終わるまで画面に何も出なかった。**集計（`?days=`）はプラン枠を
    取得せず、`peekClaudeUsageWindows`が返す取得済みのキャッシュから5時間枠の換算を作る**
    （`?current=1`と同じ流儀）。したがって**キャッシュが冷えた状態で開いた初回だけ、集計は換算なし
    （「直近5時間枠のおよそN%」が出ない）で先に届く**。`use-session-usage.ts`はプラン枠が届いて
    換算が求まった時点で、集計を1回だけ静かに取り直して埋める（`isLoading`も`data`の消去もしない。
    取り直しても求まらなければ繰り返さない）。スケルトンは`session-usage-panel.tsx`の
    `PeriodSkeleton`・`CurrentSessionsSkeleton`と`usage-meter.tsx`の`UsageMeterSkeleton`で、
    **実物の`SessionUsagePanel`・`UsageMeter`の並びや文字サイズを変えるときは同時に直す**（高さを
    揃えてあり、届いた瞬間の位置ずれを抑えている）。点滅は`motion-reduce:animate-none`で止める
  - **5時間枠1%あたりの実測換算（`buildQuotaEstimate`）は、#2666（`de23eb8e`）で廃止した
    `buildQuotaScale`/`toQuotaPercent`と同じ計算式の再導入**（#2988）。「向きが違うから別物」
    ではなく、計算自体（窓内の実測消費÷実測の使用率）は同一。**変えたのは2点だけ。**
    (1) 当時は「5時間枠は1セッションで振り切れて物差しとして荒い」として週間枠を優先していたが、
    今回のIssueの要求が5時間枠そのものの内訳のため、荒さ（＝1つのIssueが枠のほとんどを占める
    ことがある）を許容してでも5時間枠に固定し、求まらなければ出さない（週間枠へフォールバック
    しない）。(2) 当時除外していたGitHub Actionsも`CLAUDE_CODE_OAUTH_TOKEN`を共有し同じ枠を
    消費するため按分に含め、計上漏れを1つ減らした。それでもissue-deck以外でのClaude利用・
    アプリ内AI機能（`api-usage.ts`）は含まれないため、**Issue別の枠%は実際より大きめに出る**
    （分母が小さいぶん「1%あたり」が低く出て、割ったときに大きく出る。この断り書きは#3016で
    画面から削除しており、性質の説明としてここにのみ残す）。
  - **DB取得範囲は「期間の開始」と「5時間枠ウィンドウの開始」の早い方まで広げる**（#2988）。
    `sessionUsagePeriodStartMs`が返す期間の開始は日本時間0:00始まりのため、深夜〜早朝に開くと
    5時間枠の前半（`resetsAt - durationMs`）が前日にかかる。`buildSessionUsageSummary`は
    従来どおり期間でしか集計しない（拡張ぶんは`endedAt`のフィルタで自然に落ちる）ため、
    Issue別の枠%（`buildIssueQuotaPercents`）だけは`UsageIssue.entries`（期間内限定）ではなく
    DB取得段階の`entries`（拡張済み）から計算し直す。グルーピングキーは`buildSessionUsageSummary`
    内部と同じ`sessionUsageIssueKey`をexportして共有する。
- **「Issue・PR別」の各行が持つタイトル（`UsageIssue.title`）は、`session-usage-view.ts`の
  純粋関数（`buildSessionUsageSummary`）では解決しない**（#2686）。この関数はDBを読まない方針
  （ファイル冒頭のコメント）を保つため常に`null`を返し、`/api/session-usage`の`resolveIssueTitles`が
  集計後に詰め直す。issueNumberを持つ行はDBの`Issue`テーブル（Issue一覧画面向けに既に同期済み）
  から引くだけで追加のAPI消費が無いが、**issueNumberを持たないPR単体の行（developへのPRレビュー
  等）だけ**GitHub API（`fetchPullRequest`）へ都度問い合わせる。この画面は自動更新を持たず
  手動更新のみ（`use-session-usage.ts`）なので許容している。**リポジトリの突き合わせは
  `SessionUsage.repository`が持つ「ownerを除いた短い名前」でしか行えない**
  （`issue-deck-shell.tsx`の`openUsageIssue`と同じ前提）。
  **開発DBのGitHub同期テーブル（Repository/Issue）は`db:seed:dev`が作るダミーデータ
  （`ci-dummy-org/sample-repo-*`）で、実際の`SessionUsage`が持つ実リポジトリ名とは一致しない**
  ため、通常のシードではタイトル解決を画面上で再現できない。実地確認するには開発DBへ
  実リポジトリ名に対応するRepository・Issueレコードを一時的に作り、確認後に削除する必要がある。
- **「Issue・PR別」の計画／実装／Actionサマリー（`buildPhaseBreakdown`）は、計画・実装の
  トークンを金額比で按分した概算**（#2670）。`SessionUsage`は`planCostUsd`/`implementationCostUsd`
  （**金額**の内訳のみ、`scripts/lib/session-usage.sh`の`ExitPlanMode`呼び出し時刻を境に分けたもの）
  を持つが、**トークンの計画/実装別内訳は保存していない**（同スクリプトの`plan_bucket`/
  `implementation_bucket`は内部でトークンも計算済みだが、最終出力では`costUsd`だけを使い残りは
  捨てている）。画面はこれを`plan.costUsd / entry.costUsd`の比でセッション全体のトークンへ
  按分するが、**入力/キャッシュ/出力の構成比までは分からない**ため、その2行のバーはあえて
  単色1本にして精度を誇張しない（4色に分けられる構成比の実測は、`source: "github-actions"`で
  正確に分離できるActionだけ）。より正確にしたい場合は、上記スクリプトが持つバケットの
  トークンをDBへ送るスキーマ拡張が必要（今回は往復・影響範囲を抑えるため見送った）。
- **`session-usage-panel.render.test.tsx`で、日本語ラベルの`getByText(..., { exact: false })`は
  同じ文字列を出す要素が増えるたびに壊れる**（#2670）。「実装」という文字列は元々`kind`種別の
  ラベル（`sessionUsageKindLabel`）にしか出なかったが、計画/実装/Actionサマリーの追加で同じ画面に
  もう1箇所「実装」が増え、単数系の`getByText`が複数要素にマッチしてエラーになった
  （`queryByText("実装", { exact: false })`で「出ていないこと」を確かめていたテストも同様に壊れる
  ——別の場所の「実装」を拾って偽陰性になる）。**部分一致の`getByText`/`queryByText`で日本語の
  短いラベルを使うテストは、将来同じラベルを出す要素が増える前提で書く**。件数だけを見るなら
  `getAllByText(...).length`、特定の1箇所を狙うなら結合されたテキスト全体（例:
  複数要素をまとめた文字列）やその要素にしか出ない値（セッションの開始・終了日時など）で絞る。
- **`instrumentation.ts`から登録したリスナーは、Route Handler側の同じモジュールからは見えない**（#2347）。
  Next.jsは`instrumentation.ts`とRoute Handlerを別のバンドルへ入れるため、**同じファイルの
  実体が2つでき**、モジュールスコープに置いた配列（リスナー・集計）が共有されない。
  実測（`pnpm dev`）では、起動時に登録したはずのリスナーが記録側から見ると0件で、
  `ClaudeApiUsageBucket`へ1行も書かれなかった。**プロセスで1つに保ちたい状態は
  `globalThis`へ載せる**（`lib/db.ts`のPrismaClientと同じ形。
  [`lib/claude/api-usage.ts`](../src/lib/claude/api-usage.ts)の`ClaudeApiUsageState`）。
  型チェックも単体テストも通り、**画面には「まだ記録がありません」と出るだけ**なので気付きにくい。
- **一覧を下へ引っ張って更新する操作は[`use-pull-to-refresh.ts`](../src/hooks/use-pull-to-refresh.ts)に集約する**（#1893・#1947・#1958・#2182）。
  判定と時間の定数は[`lib/pull-to-refresh.ts`](../src/lib/pull-to-refresh.ts)へ集約し、
  引っ張ったときの表示は[`pull-to-refresh-indicator.tsx`](../src/components/dashboard/pull-to-refresh-indicator.tsx)が持つ。
  `onPullToRefresh`を渡した画面だけで有効になり、渡しているのはスマホのIssue一覧2画面・PR一覧
  （#1947）・ブランチ画面（`BranchFlowView`。#1958）・スマホのホーム（#2182）。
  **取り直す中身が画面ごとに違うのは「ユーザーの確認待ち」とスマホのホームだけ**で、確認待ちは
  Issueに加えてマージ待ちPRも取り直し（#2175。後述）、ホームはIssue・PR・リリース状況の3つを
  取り直す（#2182。後述）。**描画を一覧ごとに書かない**——文言・色・戻りのアニメーションが片方
  だけ変わると、同じ操作なのに画面ごとに見え方が違うことになる。
  **取り直しの完了を待てない画面は、画面側の取得中フラグを`isRefreshing`として渡す**（#1958）。
  ブランチ画面の`refresh`は取り直しの合図を出すだけの同期関数で、待っても取得の完了とは無関係に
  返るため、渡さないと数秒かかる取得の途中で「更新中…」が消える。フックはフラグが立つのを
  待ってから下りるのを待つ（立たない・下りないときはそれぞれ上限で表示だけ戻す）。
  **端末標準の「引っ張って更新」は使えない**——`app/layout.tsx`が`overscroll-none`＋`body`の
  `fixed inset-0`でドキュメントを固定しているため（#607。この固定と高さの決め方については、
  上の「アプリシェルの高さを`position`に依存させない」も参照）。ホーム画面から起動したPWAには
  ツールバーも無く、一覧の画面には更新の手段が無かった（`MobileReloadButton`は設定画面の右上だけ。#4107でホームから移した）。
  実装で外せない点が3つある。**Reactの`onTouchMove`ではなく`{ passive: false }`のネイティブ
  リスナーを張る**（Reactはルートでpassive登録するため`preventDefault()`が効かない）。
  **`preventDefault()`するのは「縦方向かつ下向き」に動いている間だけ**——方向判定
  （`use-swipe-back.ts`と同じ式）は横が明確に優位でない限り縦と見なすので、条件を「縦」だけに
  すると一覧の先頭から上へ読み進めるスクロールごと止まる。**タッチを受けるのはスクロール領域
  （`<ul>`）ではなくそれを包む枠**で、`<ul>`は0件で消えるため直接付けると空の一覧を更新できない。
  取り直すのは`GET /api/issues`（`use-issue-polling.ts`の`refresh`）と実行状況、および
  「ユーザーの確認待ち」に限り`GET /api/pull-requests`（#2175）までで、
  **GitHubからの再同期（`POST /api/sync/issues`）はしない**。再同期はDBの全件を突き合わせ直す
  重い経路で、指を下ろすたびに走ってよい操作ではない（設定の「フリート運用」に置いてある）。
  PRの取得も1回でリポジトリ数ぶんのGitHub APIを呼ぶが、ETagの条件付きGETを通しているため
  変化が無い間は304でレート上限を消費しない（`lib/github/conditional-request.ts`）。
  **ホーム（`mobile-home-screen.tsx`）だけは`useNotificationState`の`refresh`を渡す**（#2182）——
  ホームに出ている数字はIssue一覧・PR一覧・リリース状況の3つから来ており、Issueだけを取り直すと
  「ブランチ」行やPRの件数が古いまま残って、更新したのに変わらない画面になる。ベル右上の
  「更新」ボタンと同じ経路で、`isFetching`をそのまま`isRefreshing`として渡す。リリース状況の
  取得はGitHub APIを使う（通常は5分間隔）ぶん消費は増えるが、押した回数ぶんしか走らない。
  **サブPCのカードの取り直し（`dispatch.refresh`）はホーム側で足す**——実行状況はこの画面が
  自分で取っているもので、ベルの`refresh`には入っていない。**設定画面右上の`MobileReloadButton`は
  残す**（引っ張る方は数字だけ、ボタンはページ全体の再読み込み＝新しいビルドへの追従）。
  **一覧の先頭に固定するセクション（`IssueList`の`pinnedSection`）も、その枠の中に置く**（#2175）——
  「ユーザーの確認待ち」に並ぶマージ待ちPR（#1613）は画面の上半分を占めることがあり、枠の外に
  置くとそこを下へなぞってもタッチが届かず「引っ張っても何も起きない」ことになる。引っ張りに
  追従する`translateY`も`<ul>`ではなく固定セクションごと包む要素へ掛ける（片方だけ下げると、
  引いている最中に固定セクションと一覧の境目が割れて見える）。**#3165で固定セクションは
  `<ul>`の中へ移した**ので、いまはスクロール領域の一部でもある（理由は後述の
  「ユーザーの確認待ち」の節）。
  **確認待ちの一覧では、引っ張ったときにIssueとマージ待ちPRの両方を取り直す**（#2175）——
  このビューではPRの自動更新を止めている（`usePullRequests`へ間隔を渡すのはPR画面とブランチ画面
  だけ）ため、Issueだけ取り直すと画面の上半分は開いた時点のまま残る。呼ぶかどうかの判定は
  `MobileIssuesScreen`が持ち（他のビューで呼ぶと1回でリポジトリ数ぶんのGitHub APIを使う）、
  指で引けないPCは`MergePendingPullRequests`の見出しに置いた「更新」から同じ`refreshFromPull`を
  呼ぶ。
- **Issue詳細の「いま何が起きているか」と補助情報は、PC・スマホで同じ部品を使う**（#1577・#1646）。
  進捗ステップ・積んだジョブ・セッションの様子・回答待ち・実行のキャンセルは
  [`issue-status-card.tsx`](../src/components/dashboard/issue-status-card.tsx)へ、
  対応PR・子Issue・プロパティは
  [`issue-detail-section.tsx`](../src/components/dashboard/issue-detail-section.tsx)の
  折りたたみへ入れる。**どちらかの画面にだけ状態表示を足さない。** 足すとPCとスマホで
  「何が起きているか」の答えが食い違い、片方でしか気付けない状態が生まれる。
  スマホ側で新たに増えたのは、上部の
  [`mobile/mobile-issue-summary-card.tsx`](../src/components/dashboard/mobile/mobile-issue-summary-card.tsx)（読む専用）と
  [`mobile/mobile-issue-properties-section.tsx`](../src/components/dashboard/mobile/mobile-issue-properties-section.tsx)（編集の口）で、
  **サマリーは読むだけ・編集は折りたたみ**が分け方の要点。同じ値を両方に出すのは、担当者と進捗の
  ように**畳んだ行が「変えられる場所はここ」と示す必要がある**ときに限る（#1920）。進捗はこれで
  読める場所が最大3つ（サマリーカード・実行状況カードのステップ表示・畳んだ行）になるが、
  **前の2つは読む専用で、変更の口を指せるのは畳んだ行だけ**。`ready`・`closed`ではステップ表示が
  出ないので2つに収まる。
  `IssueDetailSection`の開閉状態は`issue-detail.section.<id>`のlocalStorageで**セクションごとに1つ**
  持つため、PC・スマホで同じ`id`を使う（端末が違えばストレージも別で、同じ端末なら同じ設定が効く）。
  **積んだジョブの状態（`DispatchJobStatus`）はカードが出すので、`StartLocalSessionButton`へは
  `showJobStatus={false}`を渡す**（両方出すと「順番待ち」が同じ画面に2つ並ぶ）。
- **画面から自前のAPIを定期的に叩くときは`fetchWithTimeout`を通す**（#3387）。
  [`lib/fetch-with-timeout.ts`](../src/lib/fetch-with-timeout.ts)。ブラウザのfetchは自分では
  タイムアウトせず、回線が不安定だと応答が返らないまま決着しない通信が起こる。すると
  「前の取得が飛んでいる間は次を出さない」ガード（`inFlightRef`）や`setTimeout`の再帰で回す
  ポーリングは**画面にエラーも出さないまま更新だけが止まる**。既定は30秒で、リポジトリ横断で
  GitHub APIを束ねる取得（PR一覧・ブランチ状況・リリース状況など）は`SLOW_FETCH_TIMEOUT_MS`
  （90秒）へ延ばす。書き込み（POST等）には付けていない——打ち切っても書き込み自体はサーバーで
  完了し得るため、失敗と表示して押し直させると二重に実行される。
  - **周期の中で前の取得を中断して出し直さない。** 遅い回線で1回が周期を超えると、どの回も
    完了しないまま止まる（`use-session-usage.ts`の実行中セッションの取り直しがそうなっていた）。
    飛んでいる間は次を見送り、詰まりはタイムアウトで解く。
  - **Issue一覧（`GET /api/issues`）は内容のハッシュをETagにして、変わっていなければ304を返す。**
    全Issue（closed含む）の本文ごとを10秒おきに返す、画面で最も大きく頻繁な取得のため。
    `If-None-Match`は`use-issue-polling.ts`が自分で付け、304なら一覧を渡し直さない
    （再描画もしない）。ブラウザのHTTPキャッシュに任せない（`Cache-Control: no-store`）のは、
    304が200へ読み替えられて再描画を省けず、304に添えた取得時刻（`X-Fetched-At`）が
    反映されるかもブラウザ次第になるため。ハッシュが揺れないよう`getIssuesForUser`は
    並び（Issue・ラベル）を`id`で固定している。
  - **一覧（`GET /api/issues`・`/dashboard`の初期表示）はclosedのIssueの本文を外す**（#3390）。
    closedは件数・本文の容量の大半を占めるのに、一覧側で本文を使うのは検索くらいだから。
    外したIssueは`body: ""`に`bodyOmitted: true`が立つ（**空文字は本文が無いことを意味しない**）。
    詳細を開くと[`use-issue-bodies.ts`](../src/hooks/use-issue-bodies.ts)が`GET /api/issues/body`で
    1件ぶんを取り、`issue-deck-shell.tsx`の`allIssues`へ差し込む（下流の詳細・編集・要約は
    差し込んだ後の一覧を受け取るので意識しなくてよい）。取った本文は`updatedAt`で版を突き合わせ、
    一覧の版が進んだら取り直す。**openの本文は外していない**——前提条件の待ち
    （`manual-step-prerequisites.ts`は相手の本文も読む）・手作業の案内・一覧の検索が一覧の本文を
    直接読むため。一覧のキーワード検索はclosedではタイトルだけに当たる（本文はAI検索で探す）。
    `/issues/new`は`#123`補完に番号とタイトルしか使わないので、openも含めて全件外す
    （`getIssuesForUser(userId, { bodies: "none" })`）
- **Issue詳細のコメントは定期的に取り直さない**（#2309）。
  [`use-issue-comments.ts`](../src/hooks/use-issue-comments.ts)が`GET /api/issues/comments`を
  叩くのは**選択中のIssueが切り替わったときだけ**で、Issue一覧のポーリング（10秒ごと・
  `GET /api/issues`はDBだけを読む）には乗っていない。コメントの取得はGitHub APIを消費するため、
  開いている画面のために回し続けない。
  - **開いたまま何かの到着を待つ表示を足すときは、DBに乗る合図で1回だけ取り直す。**
    コメント欄の回答待ちの吹き出し（`CommentThread`の`qaAnswerPending`）は
    `Issue.qaAnswerPendingAt`が**立ち→消えへ変わったこと**を合図にしている。この列は
    `issue_comment`のWebhookで更新され（`updateQaAnswerPendingState`）、一覧のポーリングに
    乗ってクライアントへ届くので、**待っているあいだのGitHub API消費は0で、回答1件につき1回**
    だけ取り直せる。取り直しでは`isLoading`を立てない（立てると読んでいたコメントが
    読み込み中の骨組みへ差し替わる）。
  - **逆に、Webhookが届かないリポジトリではこの合図が来ない。** 回答待ちの表示（一覧の行・
    左メニューのスピナー・コメント欄の吹き出し）が解除されず、Issueを開き直すまで残る。
- **Issue一覧の進捗は、developへのマージが完了するまでを「計画・実装・マージ」の3枠の横棒で・
  本番マージ（release・done）は別デザインの2点トラッカーで出す**（#3941・#2927。
  `components/dashboard/workflow-status-steps.tsx`の`WorkflowStepBadge`）。3枠は
  `lib/issue-progress.ts`の`PROGRESS_SEGMENTS`で定義し、Planning・Implementation・Develop PR〜Developを
  それぞれ対応させる。計画レビュー、実装中、CI・レビュー、マージ待ちなどのフェーズ内の詳細はバー左側の
  状態文言で示し、計画レビュー状態はPlanning中のセッション文言より優先する。
  - **3枠の重みは均等**。済んだ枠＝濃く、いまの枠＝半分、まだの枠＝薄く塗る。develop到達時点で
    3枠すべてを塗り、目安は100%にする。`ready`・未知のStatusではバー自体を出さない。
  - **release・done（本番マージ）は3枠に含めない**。バー右の`ProductionTracker`（○─○）で、develop
    到達時は両方輪郭、release中は1つ目が点灯、doneでは両方が点灯する。
  - **幅は整数pxで固定し、`flex`の伸縮に任せない**。39pxからフェーズ間の2pxのすき間を引いた幅を
    `allocateSegmentWidths`で配り、狭い一覧カラムでも末尾を切らない。
  - **実行中はバーの左隣に回転アイコンを出し、バーは動かさない**（#6483）。順番待ち・起動中は出さない。
    出すかどうかの判定は`isWorkflowBadgeSpinning`へ集約する。
  - **確認待ち（amber）・回答待ち（blue）ではアイコンをバーの左隣に出し、未達のマスも濃く塗る**
    （`emphasizeTrack`）。5px高のバーの中にアイコンは収まらない。そして**一覧の行にはGitHubの
    ラベル（`00.check-user`・`01.check-*`を含む）が出ない**（#3159。未着手ビューの種類ラベル〈30〜69番台〉だけは
    #3285で出す。`00.`・`01.check-*`は種類ではないので同じく出ない）ため、
    このバッジが色で伝える唯一の場所になる。塗った枠だけを色付けると`Planning`の行で
    数pxしか色が乗らないので、18pxの円が全面で色を帯びていた頃と同等の面積を確保する
  - **バーは円より22px幅を取る。** Issue一覧カラムは最小280pxまで詰められるため、行の右側の
    クラスタ（`issue-list.tsx`の`renderIssueRow`）を縮められるようにして、**添える字
    （「実装中（サブPC）」）だけが切り詰められる**ようにしてある（アイコン・バー・アバターは
    `shrink-0`）。ここを`shrink-0`へ戻すと、狭いカラムで行からはみ出す
  - **一覧の行で横幅がいちばん厳しいのはPC・iPadで、スマホではない**（#2516）。PCの一覧カラムは
    既定384px・最小280px（`issue-deck-shell.tsx`の`issueListWidth`）で、iPhone 15の393pxより
    狭い。iPadは768pxを超えるのでスマホ用画面へ切り替わらず、同じ384pxのカラムが出る。
    **行に何かを足すときはスマホ幅ではなく280pxで確かめる。**
- **「developへマージ」の中の進み具合は`lib/issue-pull-request-progress.ts`が1か所で決める**
  （#2816）。進捗Statusの`Develop PR`は、PRを作った瞬間からマージされるまで表示が変わらず、
  CIを待っているのかClaudeのレビューを待っているのかが読めなかった。導出は
  [`issue-pull-request-progress.ts`](../src/lib/issue-pull-request-progress.ts)に置き、
  Issue一覧の行（添える字）とIssue詳細のステータスカード（**実装完了 → CI → Claudeの
  レビュー → マージ**の4チップ）が同じ結果を読む。
  - **材料は既に取っているものだけ**（`ciState`・`mergeJudgement`・`aiReview`）。PR一覧
    （`PullRequestSummary`）はそのまま材料の形をしていて、変換が要るのは`PullRequestCiStatus`を
    持つIssue側だけ（`toIssuePullRequestProgressSource`）。**GitHub APIは1回も増えない**
  - **文言は増やさない。** 「Claudeがレビュー中」「CI通過」はPR画面の`MERGE_JUDGEMENT_STEP_LABEL`・
    `AI_REVIEW_SETTLED_LABEL`と同じ言い方に揃える。同じ状態が画面ごとに違う名前で出ると、
    どちらが新しいのかを読む側が判断できない（#2150で一度そうなっている）
  - **待っているものの優先順は「止まっている > 動いている > 人待ち」。** コンフリクト・CI失敗・
    レビュー失敗を先に出さないと、放っておけば進むもので隠れる。動いているもののうち判定
    （`mergeJudgement`）をCIより先に見るのは`JUDGEMENT_STEP_ORDER`（#2066）と同じ理由で、
    実行順で選ぶとレビュー中もずっと「CI実行中」になる
  - **出すのは`isPullRequestWaitingStatus`が真の段（`Develop PR`・`Release`）だけ。** PRがまだ
    無い段・マージが済んだ段では待っているものが無く、空の内訳は「まだ来ていない」と読める
  - **同じ内訳をIssue詳細の下部の対応PRの各行にも出す**（#3239）。部品は
    [`pull-request-progress-steps.tsx`](../src/components/dashboard/pull-request-progress-steps.tsx)
    （見出しの1語＝`PullRequestProgressLabel`と工程の一覧＝`PullRequestProgressStepList`）に置き、
    上部（`WorkflowStatusSteps`）と`IssuePullRequestList`が同じものを通す。上下で言い方・記号を
    食い違わせないため、行の側で別に組み立てない。**出すのは開いていて下書きでないPRの行だけ**で、
    マージ済み・クローズ・下書き（この画面でマージ／「マージしない」した直後の行も）は従来の状態
    バッジのまま。内訳のある行では、CI・レビュー・コンフリクト・判定のバッジを出さない
    （内訳の工程が言うため）。自動修復のバッジ（`RepairRunBadge`）は経過時間を数え直す生きた
    バッジなので内訳に入れず残す。レビューの実行ログへのリンクは、行の側が`reviewRunUrl`で渡す
  - **レビューの工程名は「レビュー」に固定し、状態は記号で言う**（#3239）。CI・コンフリクトと
    同じ「工程名＋状態記号」に揃え、「レビュー実施中 実施中」のように状態が工程名と記号で2回
    出るのをやめた。実施中・✔・×に加え、**省略だけは記号（✔）だと「済んだ」と読めるため、
    段の`statusText`（「省略」）で言う**。マウスを載せたときの全文（「レビュー省略」など）は段の
    `detail`が持ち、PR一覧のレール（`pull-request-status-rail.ts`）も同じ`detail`・`statusText`を読む
  - **一覧のためにPR一覧を取り直す間隔は1分**（`ISSUE_LIST_PULL_REQUEST_POLL_INTERVAL_MS`）で、
    **Issueペインを開いている AND 「PR待ち」の行がある**ときだけ回す。`useAutoRefresh`が
    止めるのは裏に回ったタブだけで、行の有無だけを条件にするとAI使用量や設定を開いている
    間も回り続ける。PR画面の10秒より粗いのは、PRを見に来ていない人の画面で回るものだから
    （止まったIssueは何時間でも`Develop PR`に居座る）
- **同じ状態を2か所で言わせない。誰が言うかは並べる側（`IssueStatusCard`）が決める**（#2057）。
  `WorkflowStatusSteps`・`CheckUserReasonNotice`・`IssueSessionStatus`・
  `MobileIssueSummaryCard`は、**どれも同じ材料（`00.check-user`＋`01.check-*`・
  `resolveIssueExecutionTarget`）から独立に文言を組み立てる**ため、素直に並べると1つの用件が
  4回出る（確認待ちのIssueで実際にそうなっていた: サマリーのバッジ・ラベルチップ
  `00.check-user`/`01.check-merge`・ステッパー下のバッジ・案内パネルの見出し）。
  子は「出せるかどうか」だけを知っていて「他に誰が言っているか」を知らないので、
  **判断は並べる側に置き、子には`showApprovalBadge`・`showExecutionTarget`・
  `excludeAttention`のような出し分けのpropを渡す。** 子の中で他の部品の有無を推測しない。
  - 状態そのものを表す**形（現在ステップの琥珀色・確認待ちのバッジ色）は消さない**。
    重複しているのは文字だけで、色は一目で読むための別経路。
  - **文言が「押すボタン」を名指しする場合は、その行き先に実在するか確かめる**。
    `01.check-merge`の上部案内は「直したい点があれば『修正を依頼する』」と書いていたが、
    そのボタンはコメント欄の承認カード（`comment-thread.tsx`）にしか無く、案内が送る
    上部の対応PRセクションには「マージ」しか無かった（`buttonsAway`と`buttonsHere`を
    分けているのはこのため）。**#2914で修正依頼欄を対応PRセクションへ移したので、
    いまは両方が「修正を依頼する」に触れる**——`buttonsAway`／`buttonsHere`を直すときは、
    移動先に実在するかを毎回確かめる。
  - **押す先が無く、読んでも次の行動が変わらない表示は出さない。** 「実施順序 1
    前提はそろっている」がその例で、`IssueOrderSection`は前提待ちか被依存があるときだけ描く。
- **セッション・ホストの状態で見た目が変わるものは、`dispatch.isLoaded`が立つまで形を決めない**
  （#1666・#1810）。[`use-dispatch-state.ts`](../src/hooks/use-dispatch-state.ts)の
  `hosts`・`sessions`・`jobs`は**取得前も`[]`を返す**ため、受け取る側からは「1台も無い」
  「セッションが無い＝入力待ちではない」と区別が付かない。区別せずに描くと、開いた直後だけ
  必ず「無い側」の表示が出てからフェッチ完了で書き換わる。実際に、
  実装開始ボタンが「GitHub Actionsで開始」→「サブPCで開始」へ変わり（#1666）、確認待ちの案内と
  承認欄が「承認欄へ移動」「承認」「修正」→「Claude Codeアプリで開く」へ変わっていた（#1810）。
  **`isLoaded`は取得に失敗しても`true`になる**ので、待ち続けて何も出ない状態にはならない。
  判定を持つ`resolveCheckUserGuidance`（`sessionStatePending`）と`ApprovalActions`
  （同名のprop）は、確定するまで**どちらの形も出さない**（推測で片方を出すより、一拍遅れて
  正しいものが出る方が害が小さい）。**マージ待ちだけは例外**で、判定材料がラベルとコメント
  なのでセッションの状態を待たない。
- **スマホのIssue詳細のヘッダーに操作を足さない**（#1646）。置けるのは`←`・タイトル・`★`・`⋯`だけで、
  それ以上並べると390px幅でタイトルが読めなくなる（以前は`▶`と`?`があり、タイトルに120pxしか
  残っていなかった）。**本文に同じ操作があるものはヘッダーに置かない**（`▶`は
  `canStartImplementation`が本文の全幅ボタンと同一条件で必ず二重になっていた）。増やす場合は
  `⋯`メニューへ入れる。**ダイアログを`⋯`から開くときはトリガーを`DropdownMenuItem`にせず**、
  親が`open`・`onOpenChange`を持つ（メニューが閉じるとトリガーごと外れ、ダイアログも消える）。
- **スマホの各画面の縦スクロール領域には`flex-1`を付ける**（#1664）。
  `flex flex-col overflow-hidden`な画面の中で、ヘッダーの下に置く`overflow-y-auto`の領域が対象。
  付け忘れても`flex: 0 1 auto`のまま縮小して収まるので**見た目の高さは変わらず、PCのブラウザでは
  何も起きない**。実害はiOSのホーム画面アプリ（standalone PWA）でだけ出る。高さが「中身の高さから
  縮んだ結果」として決まるため、ポーリングの更新や画像・コメントの読み込みで中身の高さが変わる
  たびにスクロール領域の箱ごと再レイアウトされ、スクローラの描画内容が失われる。**レイアウトは
  正しいのに背景も文字も描かれない領域が残り**、その後Reactが更新した一部（相対時刻など）だけが
  描き直される、という状態になる。ブラウザで再現しないのはURLバーの伸縮で全面の描き直しが
  頻繁に起こるため。付け忘れは
  [`mobile/mobile-screen-scroll-container.test.ts`](../src/components/dashboard/mobile/mobile-screen-scroll-container.test.ts)
  で検出する（`max-h-`で高さの上限を自前で持つ`SheetContent`や小さな枠は対象外）。
- **`input` / `textarea` / `select` の文字サイズをスマホ幅で16px未満にしない。** iOS Safariは
  font-sizeが16px未満の入力欄にフォーカスが入ると画面全体を自動で拡大し、一度拡大すると
  元に戻らない（#1442）。小さくしたい場合は `text-base md:text-sm` のように`md`以上に限定する。
  `cn()`へ`text-sm`を渡すとtailwind-mergeがベースの`text-base`を消してしまう点に注意。
  取りこぼし対策として、[`app/globals.css`](../src/app/globals.css) に`md`未満で16pxを
  下回らせないルールを置いている。
- **リポジトリへの質問機能は#5047で廃止し、リモートセッションに置き換えた。** 新規作成ダイアログ
  （[`create-issue-dialog.tsx`](../src/components/dashboard/create-issue-dialog.tsx)）の種別「質問」（#1641）、
  Issue詳細のコメント欄の「質問する」、左メニュー・スマホのホームの「質問」ビュー（#1514）と
  回答待ち・未確認の合図（#1796・#2309）、`POST /api/issues/comments`の`askQuestion`
  （`lib/dispatch/issue-question.ts`）を削除した。聞きたいことはリモートセッション
  （[remote-session.md](remote-session.md)）でClaude Codeと対話して聞く。
  - **入口の置き換え**: コメント欄の「質問する」の位置に「リモートセッションで聞く」を置く。押すと
    `useReferenceNavigation().openRemoteSessions(<Issueのリポジトリ>)`がリモートセッション画面を
    そのリポジトリを選んだ状態で開く（クエリ`rsrepo`。`REMOTE_SESSION_REPOSITORY_PARAM`）。
    **押しただけでは起動しない**——稼働中のセッションを使うか新しく起動するかは画面で選ばせる
  - **「内容から質問のようです」の提案（#1890）は残す。** タイトルが空のまま「作成」「作成+実装開始」を
    押した送信の直前（または「付け直す」）に呼ぶ`POST /api/issues/suggest`の応答に`kind`
    （`issue` / `question`）が乗っており、`question`のときは提案を出して作成を中断する（#2773）。
    提案の「リモートセッションで聞く」はダイアログを閉じてリモートセッション画面へ移り（書きかけは
    下書きに残り、タイトル・本文は移った先の「最初の指示」欄へ転記される。#5628・[remote-session.md](remote-session.md)）、「Issueのままにする」なら次の「作成」でそのまま作る。別ウィンドウ（`/issues/new`）では
    移る先の画面が無いため、ボタンを出さず案内の文だけにする。判定の実体は
    [`lib/claude/issue-suggest.ts`](../src/lib/claude/issue-suggest.ts)で、タイトル・ラベルの生成と
    同じ1回の呼び出しに相乗りさせる
  - **過去の質問Issueは読み取りの判定だけ残す**（[`lib/github/ask-claude.ts`](../src/lib/github/ask-claude.ts)・
    [`lib/question-attention.ts`](../src/lib/question-attention.ts)）。`[質問] `タイトルのIssueは
    進捗のビューから除外したまま（`excludeQuestions`）「すべてのIssue」に並び、一覧の行の
    「回答待ち」「未確認」、コメントの質問・回答バッジ、「回答を確認してクローズ」は出し続ける
  - **バックエンドも#5051で撤去した**: ジョブ種別`QUESTION`・`CROSS_REPO_QUESTION`（過去の行も
    マイグレーションで削除）、`DispatchHost.crossRepoQuestionCapable`、`scripts/start-cross-repo-question.sh`と
    pollerの実行側（poller版数42）。経緯は[multi-agent/subpc-dispatch.md](multi-agent/subpc-dispatch.md)
    「質問機能は撤去した」
- **そのダイアログは1画面で、項目はすべて最初から見えている**（#1884）。リポジトリ・内容・
  タイトル・ラベル・担当者が縦に並ぶだけで、ステップも「次へ」も無い。#1605で入れた2ステップ
  （内容だけを書く`input` → 推定結果を確かめる`confirm`）と、そこに足された本文テンプレート
  （#1745）・リポジトリ候補チップ（#1710）・リポジトリの先指定（#1733）は**まとめて廃止**した。
  **リポジトリを内容から推定しない。** 初期値になるのは呼び出し側が渡す`defaultRepositoryFullName`
  （＝開いていた画面のリポジトリ）だけで、渡されなければ未選択のまま人に選ばせる。渡された値には
  `表示中のリポジトリ`バッジを添え、人が選び直した時点で外す——リポジトリ別の画面から開くと内容を
  読まずにその値が入るため、出どころを書かないと「Claudeが内容から決めた」と誤解される。
  推定していた`POST /api/issues/quick-suggest`と`lib/claude/repository-suggest.ts`は削除済み。
  **タイトル・ラベルは、空欄があれば送信時に自動で決まる**（`POST /api/issues/suggest`。
  専用の付与ボタンは#2773で廃止）。「作成」「作成+実装開始」を押した送信の直前に、タイトルが
  空ならタイトルとラベルを判定し、タイトルが手入力済みでもラベルが未選択ならタイトルを維持して
  ラベルだけを補う（`ensureTitleAndLabels`・#3295）。人がラベルを選んでいれば判定で上書きしない。
  判定だけをその場で試したい場合はラベル欄の横の「付け直す」を使う（タイトルが空でも押せる）。
  **タイトルも空のときに生成に失敗すると作成を中断する**（空欄のまま自分で書ける状態を保つ）。
  タイトルを手入力済みなら、ラベル判定に失敗してもラベルなしで作成できる。
  Claudeが入れた値には`自動`バッジを出し、人が触った項目からは外す。**バッジは`Label`の外に置く**
  （中に入れるとアクセシブルネームが「タイトル自動」になり、項目名で引けなくなる）。
  **ラベルが1つも決まらなかったときは、その旨を画面に出す**（#1710）。空欄と「決められなかった」
  は見分けが付かず、ラベルの付かないIssueがそのまま作られていた。
  **操作ボタンは「キャンセル → 作成 → 作成+実装開始」の順にDOMへ置き、スマホでも横並びにする**
  （#3123。以前は「キャンセル → 作成+実装開始 → 作成」で、フッター
  〈`DialogFooter`・`WindowFooter`〉の`flex-col-reverse`によりスマホでは縦積みの一番上が主ボタン、
  一番下がキャンセルだった〈#1884〉）。縦に3つ積むとフッターだけで約170px取られて1画面に
  収まらないため、`flex-row justify-end`を渡して横に並べ、左から見た順をそのまま画面の並びにする。
  幅が足りる`sm`以上は右寄せで、「作成」「作成+実装開始」はスマホでだけ`flex-1`で幅を分け合う。
  **先頭に`sm:mr-auto`付きのghostボタンを足さない**（並びの意味が変わる）。
- **作成ダイアログは、見出し・本文・フッターを縦に積み、本文だけがスクロールする**（#3123）。
  スマホで1画面に収め、キーボードが出ていても「キャンセル・作成・作成+実装開始」を常に見せるため
  （実装開始ダイアログの#3119と同じ作り）。**見出しは本文へ入れない**——閉じる・別ウィンドウの
  ボタンは`DialogContent`基準の`absolute`で、本文の中に見出しを入れるとスクロールした項目が
  その下を通って重なる。**内容欄は高さ固定（`h-48`＝192px・`max-h-48`）で、文字が増えても
  伸びず欄の中でスクロールする。** `Textarea`の既定（`field-sizing-content max-h-64`）は
  `field-sizing-fixed`で打ち消し、上限は`max-h-none`ではなく**同じスケールの`max-h-48`**にする
  （tailwind-mergeは`max-h-none`を`max-h-64`と同じグループとして扱わず、両方が残って
  どちらが効くかがCSSの出力順に決まる）。スマホの文字は16pxのまま（16px未満にするとiOSが
  フォーカス時に画面を拡大する・#1442）で、行間だけ`leading-snug`で詰めて表示行数を稼ぐ。
- **ダイアログの中身が横幅を押し広げないよう、`DialogContent`は`grid-cols-[minmax(0,1fr)]`で
  列を止めてある**（#1710）。暗黙の`auto`トラックは最も長い中身に合わせて伸びるため、
  折り返さない長い文字列（畳んだ本文に出る画像URL等）が1つあるだけで列がその幅まで広がり、
  `w-full`の項目とフッターのボタンがまとめて画面外へ出る。スマホ幅で顕在化するが、
  原因は幅ではなく列の伸び方なので、幅の指定を足しても直らない。
  - **`flex`で組むダイアログでは、この列の指定は効かない**（#2402）。`grid-cols-*`は
    tailwind-mergeの別グループなのでクラス文字列には残るが、`display`が`flex`になった時点で
    ただの残りクラスになる。**横幅を止めているのは`DialogContent`自身の
    `w-full max-w-[calc(100%-2rem)]`（と各ダイアログの`sm:max-w-*`）**で、幅が確定した
    フレックスコンテナは子の中身では広がらないため、`flex`で組んでも#1710の症状は戻らない。
    ただし**幅の指定を消すとどちらの組み方でも戻る**ので、`max-w-*`ごと外さない。
- **「読み込み中」と「読み込めなかった」は、どちらも画面が名乗る**（#1978）。ホーム画面から
  起動したPWAにはタブもアドレスバーも無く、白いまま止まった画面が遅いのか終わっているのかを
  外から知る手段が無い。全画面のローディング（`AppLoadingScreen`）とスケルトンに重ねる帯
  （`LoadingStatusPill`）は[`components/loading-screen.tsx`](../src/components/loading-screen.tsx)、
  失敗したときの画面は[`components/app-error-screen.tsx`](../src/components/app-error-screen.tsx)に
  あり、`app/loading.tsx`・`app/dashboard/loading.tsx`・`app/error.tsx`・`app/global-error.tsx`が
  それぞれを差し込む。**待ち時間で文言を変える判断は
  [`lib/loading-screen-message.ts`](../src/lib/loading-screen-message.ts)だけが持つ**——
  全画面と帯で同じ区切り・同じ言い回しにするためで、コンポーネント側でしきい値を書かない。
  進捗率は出さない（サーバー側から分からないため、止まった数字は止まったアプリに見える）。
  **エラー画面はSSRのHTMLには出ず、クライアントで描かれる**ので、`curl`では確認できない
  （レンダリングテストか実ブラウザで見る）。
- **画面内の取得を待つ表示は、1秒以上かかったときだけ出す**（#5846）。小さな表示は
  `loading-screen.tsx`の`DelayedLoadingNote`、待ち時間の判定は
  [`hooks/use-delayed-flag.ts`](../src/hooks/use-delayed-flag.ts)を使う。ポーリング・取り直しで
  `loading`を立てない（定期的に点滅する）。`fetch`を一括で監視する仕組みは置いていない
  - **最初の応答が届くまでの待ちはWeb側では描けない。** iOSアプリは
    [`ios/IssueDeck/LoadingView.swift`](../ios/IssueDeck/LoadingView.swift)が受け持ち、
    PWA・ブラウザには表示が無い（Service Workerは`fetch`を扱わない）
- **後から届くものの場所は、実物と同じクラスで組んだスケルトンで取る**（#2090）。スマホの
  ホームのサブPCのカードは`dispatch.hosts.length > 0`で出し分けていたが、`hosts`は取得前も`[]`
  なので、届くまでカードごと消えて下のメニューがカード1枚ぶん繰り上がっていた。出し分けは
  件数ではなく`useDispatchState`の`isLoaded`（**一度でも確定したか**。失敗しても立つ）で行い、
  確定するまでは[`dashboard/dispatch-host-panel.tsx`](../src/components/dashboard/dispatch-host-panel.tsx)の
  `CompactHostCardSkeleton`を1枚置く。
  - **高さは`min-h-*`の固定値ではなく、実物と同じクラスから取る。** Tailwind v4の任意値
    （`text-[10px]`など）はfont-sizeだけを設定し、行の高さは継承した`line-height: 1.5`を
    自分のfont-sizeへ掛けて決まる。したがって**同じクラスを同じ入れ子で並べれば、高さは
    自動的に一致する**。帯は既存の[`ui/skeleton.tsx`](../src/components/ui/skeleton.tsx)へ
    `text-transparent`と実物と同じ文字列を渡して作る（文字が行の高さと横幅を決め、
    `bg-muted`が帯に見せる）
  - **合わせられるのは1通りだけ。** 実物のカードは「応答なし（見出しのみ）」「最新（見出し＋
    使用率）」「遅れている（＋スクリプトの版が1行）」で高さが違い、どれになるかは取得するまで
    分からない。いちばん普通の1通りに合わせ、残りは差ぶん（約21px／約51px）動くのを許す
  - ずれを防ぐのは`dispatch-host-panel.test.tsx`の「高さを決めるクラスが実物と一致する」で、
    実物とスケルトンから高さに効くクラス（`text-*`のサイズ・`p-*`・`mt-*`・`gap-*`・`h-*`）を
    集めて多重集合として突き合わせる。片方だけ直すと落ちる
  - **`aria-hidden`＋`role="status"`の1行**にして、帯の下の文字を読み上げさせない
- **ホーム画面から起動する先は`/dashboard`**（`app/manifest.ts`の`start_url`。#1978）。
  `/`は`redirect("/dashboard")`するだけの通過点で、以前のように`/login`へ送ると
  middlewareが`/dashboard`へ折り返し、認証の確認を含む往復が毎回1回余計に増える。

## `middleware.ts` は無い。`src/proxy.ts` を見る

Next.js 16 で `middleware.ts` は `proxy.ts` にリネームされた。Supabaseのセッション更新は
[../src/proxy.ts](../src/proxy.ts) が `lib/supabase/middleware.ts` の `updateSession` を呼んでいる。
`middleware.ts` を探しても見つからないのはこのため。

## `PREVIEW_MODE`のガードはルートごとの手書き。追加したらテストで固定する（#2441）

`proxy.ts`は書き込みを止めない。プレビュー環境で本番のGitHubへ書かせないための403は
[../src/lib/preview-mode.ts](../src/lib/preview-mode.ts)の`previewModeGuard()`が返すが、**これは各
ルートの`POST`/`PATCH`/`DELETE`の先頭で個別に呼ぶ約束**で、共通の入口は無い。呼び忘れても型もLintも
何も言わないため、**新しい書き込み系ルートは既定で素通りする側から始まる**（#2441で配布系4ルートが
1年以上その状態だった）。

```ts
export function POST(request: NextRequest) {
  const guard = previewModeGuard();
  if (guard) return guard;
  return withGithubApiFeature("workflow_tags", () => handlePOST(request));
}
```

- 置くのは`withGithubApiFeature`の**外側**。あのラッパーは計測だけを行い、内部に403分岐を挟めない
- **見落としは画面から気付けない。** worktreeの`.env.local`には`PREVIEW_MODE=true`が入っているので、
  塞げているルートは押しても何も起きず、塞げていないルートだけが本番へ通る（配布系は14リポジトリへ
  PRが出る）。「押したら動いた」は、ガードが無いことの証拠
- ルートごとの`route.test.ts`で、`process.env.PREVIEW_MODE = "true"`のとき403を返し**本体の関数が
  呼ばれない**ことを1本ずつ固定する（`src/app/api/workflow-tags/*/route.test.ts`）。次に同じ系統の口が
  増えたときに落ちる

## データの流れ

- **Issueの一次情報源はGitHub、MySQLはキャッシュ。** `lib/github/sync-issues.ts` が取得結果を
  `Issue` テーブルへupsertする。画面の一覧はDBを読む。
- **画面が使うIssueの識別子は`String(githubIssueId)`で、`Issue`テーブルの行id（cuid）ではない**（#1671）。
  `lib/github/issue-mapper.ts`の`dbIssueToDisplayIssue`が`id: String(row.githubIssueId)`で作り、
  URLの`?issue=`・`?missue=`もこれで引く（`hooks/use-reference-navigation.ts`）。**サーバー側から
  「このIssueを開くid」を返すときは、`select: { id: true }`ではなく`githubIssueId`を返すこと。**
  行idを返しても型は`string`で通り、リンクは描かれるが、押しても一覧のどのIssueにも一致しない。
  そのときPCは詳細ペインが閉じるだけ、スマホは`use-mobile-screen.ts`がホーム画面へ落とすため、
  「押しても遷移しない」という形でしか表に出ない（実行状況の行で実際に起きた）。
- **GitHub → DBの取り込み経路は2つ。** `/api/webhooks/github`（HMAC署名を検証）で受けるプッシュ型と、
  `POST /api/sync/issues`（画面の再同期ボタン、`hooks/use-issue-sync.ts`）で明示的に走らせるプル型。
- **`issues.transferred`のペイロードのトップレベルの`issue`は「移動する前のIssue」**（#2406）。
  番号もURLも移動元のままで、移動後のIssue（新しい番号・URL・**新しいGitHub ID**）は
  `changes.new_issue`に、移動先リポジトリは`changes.new_repository`に入る（どちらも
  [octokitのペイロードスキーマ](https://github.com/octokit/webhooks/blob/main/payload-schemas/api.github.com/issues/transferred.schema.json)で必須）。
  **トップレベルの`issue`を移動先の`repositoryId`と組み合わせて書くと、「移動先リポジトリの、
  移動元の番号」というGitHub上に存在しない行ができる**——`guchi-apps/myroom #420`（URLは
  `guchi-apps/dayspan/issues/420`）として報告された。取り込みは`changes.new_issue`で行い、
  IDが変わっているので**移動元の行は`deleteIssueByGithubId`で別途消す**。
  - 画面の「Issueを移動」（`api/issues/transfer`）はWebhookと別経路で、GraphQLの`transferIssue`の後に
    新しい番号でREST APIから取り直して書く。ここでも移動元の行は残るため、
    `deleteTransferredSourceIssue`で消している（Webhookの到着を待たない）。
  - **移動したIssueのラベルは`transferIssue`が付け直す**（#6008）。GitHubは移動先の同名ラベルを
    引き継ぐが、実例では移動の数秒後に全部外れて開始オプションのラベルだけになっていた。直後の
    再取得にラベルが載らず、画面が「ラベル無し」を前提に全置換したためと推定している。移動元の
    ラベル名を控え、移動先に同名の定義があるもの（大文字小文字は無視）を付けてから取り直す。
    付与の失敗は移動の失敗にしない（移動は取り消せない）。
  - **画面側も同じ理由で`onIssueUpdated`（`id`で置換）では反映できない**（#3145）。「Issueを移動」の
    成功後は`issue-deck-shell.tsx`の`handleIssueMoved`が、`replaceMovedIssue`で移動元を一覧から外して
    移動先を入れ、`selectIssue(moved, { history: "replace" })`で移動先の詳細へ移る。履歴は積まない——
    積むと「戻る」が、もう解決できない移動元のURLへ着く。**GitHub上で直接移動した場合は
    サーバーが旧ID→新IDの対応を持たないため、画面は自動で遷移せず、移動元が消えるだけ**。
  - **移動でIssueのGitHub IDが変わるため、移動先では行を作り直すことになる。** `00.check-user`の
    待ち時間計測（`checkUserLabeledAt`）など、DB行に紐づくissue-deck側の記録は引き継がれない。
  - 取り込みそこねて残った行は、画面の「再同期」（`syncRepositoryIssues`の
    `deleteMany`＋`githubIssueId: { notIn: ... }`）で消える。定期実行は無いので、自動では消えない。
- **同じIssueの取り込みは`lib/keyed-mutex.ts`の`runExclusive`で直列化する**（#2365）。
  `sync-issues.ts`の`upsertIssueRow`はDBを「読んでから書く」形で、同時に2本走ると両方が同じ
  読んだ値を見て書きに行く。上のプッシュ型・プル型に加えて画面のPATCH（`upsertIssueAndGetDisplay`）も
  同じ関数を通り、issue-deckはラベルを頻繁に付け替えるため現実に重なる。開発DBでの実測では
  **同時2本×3回のうち6回中5回**が落ち、内訳はユニーク制約違反（P2002・`IssueLabel_issueId_name_key`）と
  デッドロック（P2034）だった。**落ちるとラベルの同期だけでは済まず**、同じ関数の後段にある
  OPEN→CLOSED検知（ローカルセッションを畳む#1518・残ると害になるラベルを外す#2178）へ到達しない。
  本番は`instances: 1`／`exec_mode: "fork"`（`deploy/ecosystem.config.js`）で3経路が同じプロセスに
  載っているため、プロセス内の直列化で足りる。**プロセスを増やすときはDB側のロックが要る。**
  - **ロックの中はDBの読み書きだけにする。** closeの後片付けはGitHubやtmuxを叩いて秒単位かかり、
    中に入れると同じIssueへ続けて届いたWebhookがその間ずっと待たされる。
  - **Prismaの`upsert`は競合の対策にならない。** 複合ユニークキーへの`upsert`はMySQLでは1文にならず
    「SELECT→INSERT／UPDATE」に分かれる（`lib/dispatch/session-artifacts.ts`でも実測済み）。
    競合しても落ちない書き方は`createMany({ skipDuplicates: true })`（＝`INSERT IGNORE`）＋
    ユニークキーを動かさない`updateMany`。ただし**それだけではP2034が残る**——`INSERT`のギャップロックと
    `DELETE ... NOT IN (...)`の範囲ロックを同じトランザクションで取るため。落とさないための本体は直列化のほう。
  - P2002の判定は`lib/prisma-error.ts`の`isUniqueConstraintError`に寄せる（`instanceof`で見ると
    生成物の版が変わったときに静かに外れる）。
- 画面の更新は別の話で、`hooks/use-issue-polling.ts` が10秒間隔で `/api/issues`（＝DB）を読み直す
  （間隔の定数は[`lib/auto-refresh.ts`](../src/lib/auto-refresh.ts)の`ISSUE_POLL_INTERVAL_MS`）。
  ポーリングしてもGitHubには問い合わせないため、Webhookが届いていない変更はここでは拾えない。
- **一覧のヘッダーに出す取得の状態は、3画面（Issue一覧・PR一覧・ブランチ）で同じ並び・同じ文言に
  そろえる**（#1797）。`◯件 ・ HH:MM時点 ・ 自動更新10秒間隔`で、**自動更新していないときも黙らず
  「手動更新のみ」と出す**——何も出さないと「自動更新していない」のか「この画面は状態を出さない」のかを
  見分けられない。文言は`lib/auto-refresh.ts`の`describeAutoRefreshState`（ヘッダー）と
  `describeRefreshButtonHint`（更新ボタンのツールチップ「今すぐ更新（自動更新10秒間隔）」）から
  配り、通知ベル・実行キューの更新インジケーター（`lib/refresh-status.ts`）も同じ言い方を使う。
- **Issue一覧の「HH:MM時点」の初期値は、サーバー側で描いた時刻をpropsで渡す**（#1797。
  `app/dashboard/page.tsx`の`issuesFetchedAt` → `useIssuePolling`の第2引数）。一覧の初期値は
  サーバー描画ぶんで、ポーリングが最初に取りに行くのは10秒後。クライアントで現在時刻を作ると
  初期描画がサーバーと食い違ってハイドレーションが崩れ、effectの中で置くのは
  `react-hooks/set-state-in-effect`（lint）が通さない。
- **コメントはキャッシュせず、都度GitHub APIから取得する**（`/api/issues/comments`）。
- **Issueの親子関係（GitHubネイティブのサブIssue）もキャッシュせず、詳細を開いたときだけ取得する**
  （`/api/issues/sub-issues`・[`lib/github/sub-issues-api.ts`](../src/lib/github/sub-issues-api.ts)）。
  DBへ持たせるとGitHub Appの`sub_issues` Webhookイベント購読の追加（GitHub App設定の手作業変更）と
  スキーマ変更が要るのに対し、得られるのは詳細1回あたり1クエリぶんの節約でしかない。子の
  `projectStatus`だけはDBキャッシュから合流させ、進捗の内訳を出す（`lib/sub-issue-progress.ts`）。
  **サブIssueはリポジトリをまたげるので、親子は必ず`repositoryFullName`とセットで扱う**（#1722）。
  進捗のDB引き当ても画面の行のキーも`owner/repo`＋番号で突き合わせること——番号だけだと、別リポジトリの
  子に**番号が一致する親リポジトリ側の無関係なIssueの進捗**が付く（実際にそうなっていた）。
  別リポジトリの親子の行にはリポジトリ名を添える（`resolveSubIssueRepositoryLabel`）。
  横展開の運用は[multi-repo-changes.md](multi-repo-changes.md)。
  **一覧にはバッジを出していない**（IssueごとにGraphQLを1回叩くN+1になるため）。運用は
  [multi-agent/labels.md](multi-agent/labels.md)。
- **共通GitHubラベルの正本は[`.github/labels.json`](../.github/labels.json)、配布は`scripts/sync-labels.sh`**（#3237）。
  名前・説明・色と旧名から新名への対応を持ち、`labels-manifest.test.ts`が正本とコードの参照名の一致と
  旧名の取りこぼしを検査する。体系・手順は[label-scheme.md](label-scheme.md)。
- **Issueの進捗はGitHub Projects v2のStatusで持ち、進捗ラベルはフォールバック。**
  判定は必ず [`lib/issue-progress.ts`](../src/lib/issue-progress.ts) の `resolveProgressStatus`
  を通す（Status名を直接見ない）。Statusは`projects_v2_item`
  Webhookと再同期（`lib/github/sync-project-status.ts`）で`Issue.projectStatus`へ入り、
  未登録なら`null`のままラベルから解決する。Projects v2はGraphQLのみのため境界は
  [`lib/github/projects-api.ts`](../src/lib/github/projects-api.ts)。
  Projectの場所は`PROJECT_V2_OWNER`・`PROJECT_V2_NUMBER`で指定し、**未設定なら
  Project連携を一切行わない**。設計の一次情報源は
  [progress-status-architecture.md](progress-status-architecture.md)（#991）。
- **Issue詳細（PC・スマホ）は「短い固定ヘッダー → 正式タイトル → 状態と主操作 → 判断材料 →
  概要（説明）→ 関連・対応PR → 活動（コメント）」の順**（#1577・#4425・#4440）。**並びの正は
  [`issue-detail-layout.tsx`](../src/components/dashboard/issue-detail-layout.tsx)の`IssueDetailLayout`**で、
  PC（[`issue-detail.tsx`](../src/components/dashboard/issue-detail.tsx)）とスマホ
  （`mobile/mobile-issue-detail.tsx`）はスロットへ中身を渡すだけにする（並びを各画面に書き戻さない。
  `issue-detail-layout.test.tsx`が固定）。外枠は持たず、スクロール領域の`ref`・`flex-1`・下端の余白は
  各画面が持つ。次の点が判断の要る箇所。
  - **対応PRは、マージ待ち・PR失敗のときだけ判断材料の末尾へ上がる**（`promotePullRequests`）。それ以外は
    プロパティ（スマホの補足）の下・説明の上に畳む（#4959）。以前は常に説明より上に置いて「マージボタンをコメント欄まで下げずに押せる」
    （#1288・#1339）を保っていたが、PRを見る必要があるときだけ上げれば同じ意図を保てる。
  - **ヘッダー**（[`issue-detail-header.tsx`](../src/components/dashboard/issue-detail-header.tsx)）は
    スクロール領域の先頭で`sticky`。リポジトリ・番号・1行に省略したタイトル・操作だけを持ち、
    正式タイトル（全文）とメタは本文先頭の`IssueDetailTitle`に置く（固定領域を薄くする）。
    **実体のボタンとして置くのは主操作だけ**にし、「GitHubで開く」は
    アイコン、編集・クローズ・削除は`⋯`へ寄せる（増やすと折り返しで主操作の位置が動く。#998）。
    メタは`Open`・作成者・更新（相対時刻）だけで、**担当者と日付はプロパティパネルに置く**（重複を作らない）。
    スマホのヘッダー・概要カード（`MobileIssueSummaryCard`）は以前からこの形。
  - **実行状況カード**（[`issue-status-card.tsx`](../src/components/dashboard/issue-status-card.tsx)）は
    進捗ステップ・積んだジョブ・セッション・Claudeの回答待ち・実行キャンセルを1枚に集める。
    **どれも無いIssueではカードごと描かない**ので、判定は各子コンポーネントと同じ関数
    （`getWorkflowStepIndex`・`findDispatchJobForIssue`・`findCrossRepoQuestionJobForIssue`など）を使う。
    片方だけ条件が変わると空の枠が残る。
    **確認待ち（`00.check-user`）の案内パネル（`CheckUserReasonNotice`）は、行き先が
    「承認欄」（コメント欄末尾）のときだけここに出す**（#2924）。行き先がこのカードの
    すぐ下にある本体パネル（計画パネル・質問パネル・対応PRセクション）を指す場合は、
    その本体パネルが既に視界に入っているため、そこへの移動ボタンだけの案内は出さず、
    `WorkflowStatusSteps`のバッジだけにする。`01.check-plan`が付いていても計画パネルの
    待ち（`SessionPlanRequest`）が期限切れなら行き先は承認欄に戻るため、**この出し分けは
    理由ラベル単体ではなく`resolveCheckUserGuidance`が返す`action`のtargetで判定する**
    （`plan`・`question`・`pull-requests`なら出さない。`null`＝承認欄自身、または
    `remote-control`なら出す）。
    **対応PRが止まっている（CI失敗・コンフリクト・Claudeレビュー失敗）ときの停止パネル
    （`01.check-blocked`）は、原因を見出しにして赤にする**（#3144）。以前は「続け方の指示が
    必要です／理由は直近のコメントにあります」という汎用文のままで、止めているのがPRの
    CI失敗だと読み取れなかった。原因は`resolvePullRequestStop`（`lib/issue-pull-request-progress.ts`。
    ステッパーの内訳と同じPRを選ぶ）から`resolveCheckUserGuidance`の`pullRequestStop`へ渡り、
    **リンク（「CIの実行結果を開く」「対応PRへ移動」）は`action`ではなく`guidance.cause`に持たせる**
    ——`action`を`pull-requests`へ向けると、上の判定でパネルごと出なくなる。差し替えるのは
    `blocked`のローカル担当の分岐と通常の分岐だけで、`merge`（マージ待ちの理由表示が別にある）・
    `plan`・`question`・入力待ち（生きているプロンプトへの案内）は差し替えない。上部
    （`IssueDetail`・`MobileIssueDetail`）とコメント欄（`CommentThread`）の3か所が同じ値を渡す。
    **CI失敗・レビュー失敗・コンフリクトのPRでは、内訳の「マージ」段も現在地（琥珀）にしない**
    （`buildIssuePullRequestProgress`。止まっている原因の赤とマージ待ちの琥珀が並ぶのを避ける）。
  - **対応PR・親子Issueは既定で畳む**
    （[`issue-detail-section.tsx`](../src/components/dashboard/issue-detail-section.tsx)）。開閉は
    `usePersistedState`で`issue-detail.section.<id>`へ保存し、**Issueごとではなくセクションごとに1つ**。
    **マージ待ち（`isMergeApprovalPending`）のときだけ対応PRを`forceOpen`で開く** — 押すべきものが
    畳まれていると気付けないため。**畳んでもデータ取得は止めない**（件数と内訳を畳んだ行に出すのに要る）。
- **コメント欄の下の操作列は、主ボタン（塗りつぶし）を1つだけ持ち、それを固定しない**（#2345）。
  どれを主にするかの判定は[`lib/github/ask-claude.ts`](../src/lib/github/ask-claude.ts)の
  `resolveComposerPrimaryAction`にあり、**PC（`issue-detail.tsx`）とスマホ
  （`mobile/mobile-issue-detail.tsx`）が同じ関数を共有する**。回答を読み終えた過去の質問Issueで
  入力欄が空なら「回答を確認してクローズ」が主、書き始めたら「コメント」が主へ移る。
  質問の送信（「質問する」を主にする分岐）は#5047で廃止した。
  - **`Ctrl`+`Enter`の宛先は常に「コメント」。クローズをキーボードショートカットに割り当てない。**
    取り返しの付く操作だけをキーへ載せる。
  - 表示条件そのもの（`canCloseAskRepoQuestion`）は変えていない。**「出るかどうか」と
    「どれが主か」は別の判定**で、前者を強さの判定に流用するとヘッダー側の同名ボタンとずれる。
- **人が進捗を直接動かす入口は、Issue詳細の「進捗」セレクト**（#1350・#1920）。中身・並び・注記は
  [`components/dashboard/issue-progress-select.tsx`](../src/components/dashboard/issue-progress-select.tsx)
  が持ち、**PCとスマホがこれ1つを共有する**——PCはラベル・担当者と並ぶ右パネル
  （[`issue-properties-panel.tsx`](../src/components/dashboard/issue-properties-panel.tsx)。常時表示の
  パネルと狭い画面の「プロパティ」シートが同じコンポーネント）、スマホは「プロパティ」の折りたたみ
  （[`mobile/mobile-issue-properties-section.tsx`](../src/components/dashboard/mobile/mobile-issue-properties-section.tsx)）。
  **片方の画面にだけ挙動や文言を足さない**（足すと「選ぶと何が起きるのか」の答えが端末で変わる）。
  投げ先は`POST /api/issues/progress-status`。**この経路は実行を起動しない。**
  GitHub Projectsのカンバンでカードをドラッグした場合と違い、書くのがissue-deck自身の
  GitHub Appで、かつ`reportProgressStatus`がDBキャッシュを同時に更新するため、
  `projects_v2_item` Webhookを受けた`maybeDispatchFromProjectStatus`が`isOwnAppSender`と
  「遷移前後が同じ」の両方で止まる。実装の起動は「実装を開始」ボタンに一本化したままにしている
  （プルダウンの選択だけで無人実行が始まると誤操作の影響が大きいため）。
  失敗理由の日本語化は[`lib/progress-report-message.ts`](../src/lib/progress-report-message.ts)に
  切り出してある（`lib/github/report-progress.ts`は`db`込みでクライアントからimportできない）。
- **`lib/github/issues-api.ts`を辿るモジュールを、クライアントコンポーネントからimportしない**（#2178）。
  `issues-api.ts` → `request.ts` → `api-usage.ts` と辿って`node:async_hooks`へ届くため、
  画面から読んだ瞬間にクライアントのチャンク生成が失敗し、`/dashboard`が500になる
  （`the chunking context does not support external modules (request: node:async_hooks)`）。
  **型チェックも単体テストも通る**ので、開発サーバーで画面を開くまで分からない。判定・定数の
  ような純粋なものと、GitHubを叩くものはファイルを分ける
  （`lib/github/issue-close.ts`＝両方から読む／`lib/github/issue-close-cleanup.ts`＝サーバー専用。
  `lib/progress-report-message.ts`と`lib/github/report-progress.ts`も同じ分け方）。
- **`src/instrumentation.ts`とRoute Handlerは別バンドルなので、両者で共有する状態は`globalThis`へ
  載せる**（#2360）。素朴にモジュールスコープの`let`・`const`で持つと**同じファイルの実体が2つでき、
  起動時に登録したリスナーが記録側から見えない。** GitHub API使用量の永続化
  （[`lib/github/api-usage.ts`](../src/lib/github/api-usage.ts)）がこれで、`instrumentation.ts`が
  `onBucketClosed()`で登録した書き込みが一度も呼ばれず、`GithubApiUsageBucket`が0行のまま
  「再起動をまたいで引き継ぎます」と表示していた。**型チェックも単体テストも通り、画面の内訳も
  出る**（メモリ側だけで完結するため）ので、再起動して消えることでしか気付けない。
  `lib/db.ts`のPrismaClientと同じ形で1つに寄せる（`AsyncLocalStorage`も同じ理由で共有する。
  同じ作りのAI API消費量`lib/claude/api-usage.ts`も同様）。開発時のHMRで実体が増えるのも防げる。
- **Projectへの書き込み経路は`POST /api/progress`の1本だけ。** ワークフローもローカル実行も
  Projectを直接更新せず、このAPIへ`ProgressStatusKey`を報告する
  （[`lib/github/report-progress.ts`](../src/lib/github/report-progress.ts)）。Projects v2の
  書き込み権限を持つのをissue-deckのGitHub Appだけに閉じるための一本化で、認証は共有シークレット
  `PROGRESS_REPORT_SECRET`。**呼び出し側はこのAPIの失敗で処理を止めない**取り決めのため、
  取りこぼしは再同期（`reconcileProjectStatusesFromLabels`）がラベルを正として是正する。
- **Projectへの「アイテムの追加」もissue-deckが行う。** GitHubのAuto-addはプランごとに
  設定できるリポジトリ数の上限があり（Freeは1、Teamでも5）対象リポジトリ全体に届かないため。
  報告時に未登録なら載せ、再同期では`hasClaudeWorkflow`が真のリポジトリのopenなIssueを
  まとめて載せる（`addMissingProjectItems`）。
- **開発環境のDBは既定で空。データを入れる経路は`pnpm db:seed:dev`だけ**（#1473）。
  実データが入らないのは仕様ではなく`.env.local`のGitHub App設定がCIダミー値のままだからで、
  同期を何度走らせても`Repository`は0件のまま。`scripts/seed-dev-db.sh`がCI用のシード
  （`scripts/ci-seed-user.mjs`・`scripts/seed-ci-db.mjs`）をローカルから投入し、ログイン画面の
  「開発用ダミーユーザーでログイン」（`src/lib/dev-login.ts`・`/api/dev/login`）で入る。
  **全worktreeが同じ`app_issue_deck_dev`を共有する**ので投入は1回でよい。ダミーで埋まるのは
  DBを読む画面だけで、GitHub APIを都度叩く経路（下記のPR一覧・サブIssue）は空のまま。
  線引きは[multi-agent/local-quick-start.md](multi-agent/local-quick-start.md)
  「開発サーバーにデータが出ないとき」。
- **PCの左メニューは、常に出す7項目と「さらに表示」の中の項目に分かれる**（#6530。
  [`sidebar-nav.tsx`](../src/components/dashboard/sidebar-nav.tsx)）。常に出すのはIssue一覧・PR一覧・
  確認待ち・作業待ち・Issue：未着手・公開・リリース履歴だけで、**新しい画面の入口は`moreGroups`へ足す**
  （常設へ足し続けると、項目が多すぎて探せない状態に戻る）。閉じていても、開いている画面の行と
  `emphasis: "attention"`の行は「さらに表示」の上に残るので、対応が必要な行には`emphasis`を渡す。
  開閉は`localStorage`（`issue-deck:sidebar-more-open`）に持つ。
- **左メニューに何をどの順で出すかは、ビューの一覧（`navViews`）とは別に持つ**（#1613。
  [`lib/nav-views.ts`](../src/lib/nav-views.ts)の`sidebarAttentionNavViews`・
  `sidebarQuestionNavViews`・`sidebarIssueNavViews`、
  [`lib/pull-request-views.ts`](../src/lib/pull-request-views.ts)の`sidebarPullRequestViews`）。
  `navViews`はスマホのスワイプ順と件数計算も見る配列なので、**そこから外すとURLごと消える**。
  左メニューから外した「最近追加した」「直近本番に反映した」は
  viewクエリとしては生きており、既存リンクからは今までどおり開ける。
  並びは**最上段が「人が動くまで進まないもの」**（ユーザーの確認待ち・ユーザーの作業待ち）で、
  ここに他のビューを足すと「上から順に手を動かせば盤面が進む」という読み方が崩れる。
  **この`sidebar*`はスマホのホーム画面のタイルも使う**（#1690。
  [`mobile/mobile-home-screen.tsx`](../src/components/dashboard/mobile/mobile-home-screen.tsx)）。
  **スマホは#3650で2列のタイルに組み直し、並びはPCと揃えていない**——「要確認・進行・一覧」の
  3グループへの割り振りは同ファイルの`HOME_TILE_LAYOUT`の1か所で決め、対応表に無い項目は
  「一覧」の末尾へ出る（PRの「実行中」は見出しが無いので「PR実行中」と出す）。
  **スマホの「ユーザーの確認待ち」は、マージ待ちPRの対応Issueを除いた数・一覧にする**（#3650。
  除く対象は`mergePendingIssueKeys`。失敗PR（CI失敗・競合・要修正レビュー）で「マージ待ち」に出るものの対応Issueも除く〈#4963〉。対応するopenなPRが無い`01.check-merge`のIssueは残す）。
  マージ待ちは「マージ待ち」のタイルで見る。フッターの「ホーム」バッジ・アプリアイコンは従来どおり
  確認待ち＋マージ待ちPRの合計で、ホームのタイルの数字と一致しないことがある。
  **片方を足せば両方に出る**のが今の形で、PC専用のまま残しているのは
  「リポジトリ（全件）」「ラベル」の2節だけ（スマホでは、リポジトリはホームの「リポジトリ」の
  行が渡すリポジトリ一覧の画面、ラベルは一覧の絞り込みシートが担う。#2724）。左メニュー下部にあった「よく使うフィルター」（保存した検索条件を
  並べる節）は、スマホから外した後もPCで使われていなかったため#1754で画面・API・
  `QuickFilter`テーブルごと削除した。
  「本番反映待ち」は#1613でIssueの節から外していたが、#1743で戻した（PC・スマホのホーム・
  スマホのIssue一覧の3か所すべてに出る）。**足す先は`sidebarIssueNavViews`で、
  `sidebarAttentionNavViews`ではない**——本番反映待ちで止まっているのはエージェントではなく
  リリースの実行で、要対応の枠へ入れると上記の並びの読み方が崩れる。ホームの先頭にあった
  「いまの状況」の3枚のカードは、タイルと重複するため#3650で外した。
- **検索欄の絞り込みは文字列の部分一致（[`lib/search-query.ts`](../src/lib/search-query.ts)）で、
  「AIで探す」を押したときだけ意味での絞り込みへ切り替わる**（#1788）。押すと表示中の一覧から
  新しい順に最大`ISSUE_SEARCH_CANDIDATE_LIMIT`件のタイトル・ラベル（**本文は送らない**）を
  `POST /api/issues/ai-search`→[`lib/claude/issue-search.ts`](../src/lib/claude/issue-search.ts)へ渡し、
  返ってきたIssueのidの集合で絞る（`matchesSearchQuery`の`aiMatchedIds`）。`label:`等のトークンは
  自由語と別に評価しているのでAI検索中もそのまま効き、AIへ渡すのはトークンを除いた自由語だけ
  （`extractSearchTokens`）。**候補は自由語で絞る前の集合から作る**——文字列一致で0件のときに押す
  機能なので、先に部分一致を掛けると候補まで0件になる。
  **1回ごとにClaudeのプラン枠を消費するため、呼ぶのはボタンを押したときだけ**（入力のたび・
  Enterキーでは呼ばない。`hooks/use-issue-ai-search.ts`）。`CLAUDE_CODE_OAUTH_TOKEN`が未設定なら
  APIが501を返し、画面はボタンを出さなくなる。結果はURLに載せず（プラン枠を使って得たものを
  リロードや共有で勝手に再現しない）、検索語を変えると破棄して通常の検索へ戻る。
  絞り込み条件としては`IssueFilterInput.aiMatchedIds`に載せ、**一覧・左メニューの件数・ラベルの
  件数がすべて同じ`applyIssueFilters`を通る**ため数字は食い違わない（#1689・#1750と同じ理由）。
- **「未着手」の一覧の上に、着手順をClaudeに決めさせる入口は無い**（#3294で廃止した。かつては
  「順番を決めて開始」の帯とダイアログ・`POST /api/issues/order`・1位の自動開始があった）。
  何から手を付けるかは、一覧の並びと「まとめて予約」（#3284）で人が決める。**着手順の判定を
  Claudeへ戻すときは、母集団を絞り込み前の「未着手」にする**（左メニューの件数と揃える。#1750）。
- **「ユーザーの確認待ち」「ユーザーの作業待ち」「コードレビュー」「ブランチ」は、ユーザーの絞り込みを
  適用しない**（#1750。「質問」は#5047で廃止）。左メニューの最上段2つとコードレビューはビューの性質として
  [`lib/nav-views.ts`](../src/lib/nav-views.ts)の`ignoresIssueFilters`に持ち、判定は
  `navViewIgnoresIssueFilters`の1か所。**画面ごとに条件を書かない**——PCとスマホで書くと
  片方だけ直され続ける。落とすのはユーザーが指定した条件（キーワード・リポジトリ・状態・
  ラベル・担当者）だけで、**ビューの定義そのもの**（`00.check-user`・レビューの接頭辞・既定の状態=open）は
  従来どおり効く。解決は[`lib/issue-stats.ts`](../src/lib/issue-stats.ts)の`resolveFiltersForView`で、
  **一覧・件数の両方が必ずここを通す**（片方だけ素の`filters`を使うと、左メニューの件数と一覧の
  件数が食い違う）。そのため`computeNavCounts`（絞り込み済みの2集合を受け取る形）は成立しなくなり、
  `computeNavCountsForFilters`（絞り込み前のIssueと条件を受け取り、ビューごとに解決する）へ
  一本化した。「ユーザーの確認待ち」に並ぶマージ待ちPRも同じ理由でリポジトリ絞り込みを掛けない
  （掛けると同じ一覧の中でIssueだけ全体・PRだけ絞られた状態になる）。
  **絞り込みが効かないことは画面に出す**（`IssueList`の`filtersIgnored`＝`hasIgnoredIssueFilters`）。
  黙って無視すると、キーワードやリポジトリを選んでも件数が変わらない理由が読めない。
  「ブランチ」はビューではないので画面側で同じ扱いにし、**選択中のリポジトリは絞る代わりに
  先頭へ寄せて（`orderRepositoriesBySelection`）展開する**（`BranchFlowView`の
  `expandedRepositoryFullNames`）。**開く向きにしか働かせない**——選択が外れたときに畳むと、
  見ていたリポジトリが勝手に閉じる。理由は、このアプリが複数リポジトリを横断で見るためのもので、
  「人が動くまで進まないもの」は全体で取りこぼしが無いかを確かめる場所だから。個々のIssue一覧・
  PR一覧がリポジトリで絞られるのは従来どおり。
  **PCで左右2ペインに分かれているとき（#2157）は「展開」ではなく「右ペインに表示」になる。**
  同時に出せるのは1件なので選択の先頭を右へ出し、ヘッダーの文言も「絞り込み中の◯件を展開」から
  「絞り込み中の先頭を表示」へ変える（選んだ数と右に出ているものが食い違って見えるため）。
  **右ペインに出しているリポジトリの正はURLではなく端末の記憶**（localStorage）で、URLの`repos`は
  「選択が変わった瞬間にその先頭を右へ出す」きっかけとしてだけ効く。`repos`は複数選択の絞り込み
  条件で、右に出す1件とは粒度が違うため、同じ意味のキーをURLへもう1つ増やさない。左ペインの
  並べ替え（`orderRepositoriesBySelection`）は分割後もそのまま効く。
- **メニューの行の「数字」と「オレンジの丸」は別のものを表す**（#2070）。数字は
  **押した先の一覧に並ぶ件数**、丸は**いま人が手を動かせるものがあるという合図**。数え方は
  [`lib/issue-stats.ts`](../src/lib/issue-stats.ts)の`computeNavCountsForFilters`に集約してあり、
  左メニュー・スマホのホーム・スマホの一覧のビュー切替が同じ数字を見る。
  - 例外は**「ユーザーの作業待ち」だけ**で、数字も`actionable`（いま実行できる手作業）にする
    （#1763）。前提待ちは「まだできない」ものなので、在庫に数えると手を動かせる数が読めない。
    総数との差は一覧ヘッダーの`formatManualStepListCount`（`2件・前提待ち2件`）で読む。
  - **「質問」は#1910で数字を未確認（回答が届いていて未読）へ差し替えていたが、#2070で戻した。**
    読み終えた質問しか無いと、質問が何件も開いたままでも`0`と出て「質問は無い」と読めていた
    （質問の確認済みは作業待ちの前提待ちと違い、「読んだがまだcloseしていない」＝人が片付ける
    余地が残っているもの）。未確認は`countUnconfirmedQuestions`をシェルで別に数え、丸を点ける
    判定と吹き出し（`formatQuestionNavTitle`）にだけ渡す。**総数は`navCounts`から引き、
    画面側で数え直さない**——数え直すと同じ行の数字と吹き出しが別の数え方になる。
- **「ユーザーの確認待ち」にはIssueだけでなく、ユーザーがマージするしかないPRも出す**（#1613。
  一覧の先頭に`MergePendingPullRequests`、選ぶ対象は`pullRequestsAwaitingUserMerge`）。
  develop→mainのリリースPRは対応Issueを持たないため、これが無いとどの確認待ちにも現れない。
  逆にdevelop向けPRは判定結果を対応Issueの`00.check-user`として書く（`requiresUserMerge`）ので、
  **対応Issueが同じ一覧に並ぶPRは除いて**二重表示を避ける。左メニューの件数も同じ数を足す。
  **PRを数に足す画面と、PRを一覧に出す画面は必ずセットにする**（#1713）。スマホは件数
  （ホームの「要対応」・メニューの「ユーザーの確認待ち」）にだけ足して一覧はIssueしか出して
  おらず、「2件と出ているのに開くと何も無い」状態だった。合流はスマホでは
  `MobileIssueListScreen`の`pinned`（固定表示する枠・件数・対象ビューを1つのpropで受け取り、
  ヘッダーの「N件」・下端のビュー行・ビュー選択シートの件数へ同じ数を足す）、PCでは`IssueList`の
  `pinnedSection`と`pinnedCount`が担う。
  - **並べるのは「いま押せば入るPR」だけ**（#2081）。CI実行中（`ciState`が`pending`）と自動マージ
    可否の判定中（`isMergeJudgementPending`）は`pullRequestsAwaitingUserMerge`が外す。前者は
    GitHubがマージを弾き、後者は画面がマージボタンを無効化する（#1968）ので、並べても開いた先に
    操作が無い。リリースPRを各リポジトリへ一斉に起票した直後は、この2つで一覧が埋まっていた。
    **CI失敗・コンフリクト・CI状態不明（`unknown`）は外さない**——待っても解消せず人が動くしか
    ないもので、`unknown`を外さないのは#1433のリリースボタンと同じ倒し方（状態が取れないことを
    理由にマージの導線まで消さない）。
  - **外したぶんは`pullRequestsWaitingForMergeChecks`が返し、枠の下の1行にだけ出す。**
    件数（左メニュー・ホームの「要対応」）には足さない。完全に消すと、対応Issueを持たない
    リリースPRはどこにも現れないまま数分後に突然6件現れる。件数から外して一覧の見出しへ
    内訳を出す手作業待ち（#1763）と同じ扱い。
  - **どちらの関数も母集団は`pullRequestsRequiringUserMerge`1つ**（`requiresUserMerge`＋二重表示の
    除外）。2つの数を足したものが従来の件数と必ず一致するようにするため、判定を2か所に書かない。
  - **先頭に固定するものは、Issueの行と同じスクロール領域（`<ul>`）の中へ置く**（#3165）。
    `<ul>`の外に兄弟として置くと、flexアイテムの`min-height: auto`で枠は縮まない一方、
    `<ul>`は`min-h-0 flex-1`で高さ0まで潰れる。リリースPRを各リポジトリへ一斉に起票した日は
    マージ待ちが10件を超え、**確認待ちのIssueが1件も出ないうえ、枠自身にもスクロールが無いので
    はみ出したカードにも届かなかった**（スマホ・PCの両方で起きる）。**枠の中に別のスクロールを
    作る形では直らない**——引っ張って更新（`use-pull-to-refresh.ts`）は`<ul>`が先頭にいる間の
    下向きのタッチを`preventDefault`するため、入れ子のスクロールは指で動かせない。
    **`<ul>`はIssueが0件でも、固定するものがあれば描く**（`hasPinnedRows`）。
  - **枠が遅れて届いたぶんは、`scrollTop`へ足して打ち消す**（#3165。
    [`lib/issue-list-scroll.ts`](../src/lib/issue-list-scroll.ts)の`computeAboveRowsScrollTop`を
    `use-issue-list-scroll.ts`の`useLayoutEffect`から呼ぶ）。スクロール位置の復元（#773）は
    `scrollKey`ごとに1回しか走らないのに対し、マージ待ちPRはマウント後の取得で遅れて届く。
    枠を`<ul>`の中へ入れた結果、復元で位置を決めた後に枠が先頭へ挿入されると、行だけが枠の
    高さぶん下がって戻ってきた位置がずれるようになった。測るのは**先頭の行の`offsetTop`**
    （＝行より上にあるものの高さ）で、どのIssueが先頭に来ても同じ値になる。
    **ブラウザのスクロールアンカリングには任せない**——iOS Safariは`overflow-anchor`に
    未対応で、報告があったのもiPhoneの画面。
  - **並べるのは既定で先頭3件までで、残りは「他N件を表示」で開く**（#3165。`COLLAPSED_COUNT`）。
    スクロールできるようになっても、10件ぶんのカードを越えないとIssueに届かないのは変わらない。
    **開閉の状態は覚えない**（開いたままにすると、次に来たときまた枠で画面が埋まる）。
    **見出しには並べている数ではなく総件数のバッジを出す**ので、畳んでいても何件あるかは分かる。
    「保留中N件」を開いた中身（`snoozed`を渡した並び）は畳まない——開いたのは中を見るため。
- **「ユーザーの確認待ち」の件数からは、エージェントがまだ動いているIssueを外す**（#2174。
  [`lib/check-user-attention.ts`](../src/lib/check-user-attention.ts)）。`00.check-user`を付ける側は
  エージェントが止まるのを待たないため、develop向けPRを作った直後（`01.check-merge`＋CI実行中・
  自動マージ判定中）やサブPCのセッションが作業を続けている間も確認待ちとして数えられ、開いても
  押せる操作が無いのにオレンジの丸が点いていた。上のPR側（#2081）と同じ扱いをIssue側へ広げたもの。
  - **判定材料は画面が既に持っているものだけ**——対応PRの`isMergeCheckRunning`（#2081の
    `isMergeWaitingForChecks`から、CI失敗・コンフリクトを除いたもの。自動解消中のコンフリクトは実行中）と、
    セッションの`isSessionActivelyWorking`（一覧のバッジの回転と同じ関数。
    [`lib/workflow-badge-activity.ts`](../src/lib/workflow-badge-activity.ts)）。GitHub APIの消費は増えない。
  - **GitHub Actionsの実行そのものは見ていない。** `useIssuesWorkflowRunning`は確認待ちのIssueを
    最初からポーリング対象から外しているため、確認待ちの間はActions側の材料が無い。無人実行で
    確認待ちになる場面はPRを伴うものが大半で、そちらはPR側の材料で拾える。
  - **実行中は色も付けない**（#6398）。一覧の行・Issue詳細は同じ`isMergeCheckRunning`を読み、
    表示には確認待ちラベルを除いたもの（`withoutCheckUserLabels`）を渡す。「PRを確認」は通常の枠で残し、
    ラベル操作・取り直しの条件には元の`issue.labels`を使う。PR詳細・ブランチ画面の
    「ユーザーのマージが必要です」と自動マージの帯も実行中は灰色にする。
  - **一覧には今までどおり並べる**（PR側と違うのはここ）。差はヘッダーの`formatCheckUserListCount`
    （`2件・実行中1件`）で説明する。集合（`selectCheckUserRunningIssueIds`）は`IssueDeckShell`が
    1回だけ作り、左メニューの件数・一覧のヘッダー・ベル・確認待ちトーストへ配る——判定を
    呼び出し側ごとに書くと「メニューからは消えているのにベルには出ている」状態になる。
- **「ユーザーの作業待ち」（`71.manual-step`）は、いま実行できる件数だけを出す**
  （動作の確認だけのものは「公開済み・残作業」へ分ける。#6538、
  [`lib/verification-only-issue.ts`](../src/lib/verification-only-issue.ts)）
  （#1613で橙色の強調を、#1763で件数そのものを。
  [`lib/manual-step-attention.ts`](../src/lib/manual-step-attention.ts)）。
  手作業の多くは起点の変更が本番へ出るまで実行できず、総数のままだと数週間先まで実行できない
  ものが残っている間ずっと数が減らず、「いま手を動かせば片付く数」として読めない。判定は本文の
  `## 前提条件`・`## 関連`に書かれた参照
  （[`lib/manual-step-prerequisites.ts`](../src/lib/manual-step-prerequisites.ts)）の進捗で行い、
  **状態を特定できないものは実行できる側に数える**（見落とすより強調しすぎる方へ倒す）。
  - **数え方の差し替えは`computeNavCounts`（[`lib/issue-stats.ts`](../src/lib/issue-stats.ts)）
    1か所で行う。** 左メニュー・スマホのホーム・ビュー選択シート・リポジトリ別一覧の件数は
    すべてこの関数の結果を見ており、画面ごとに足し引きすると片方だけ古くなる。
    リポジトリで絞り込んだ一覧を数えるときは、`computeNavCountsForFilters`へ**絞り込み前の
    全Issue**を渡す（手作業Issueは別リポジトリのIssueを待っていることがあり、母集団から
    外れると「状態不明＝実行できる」に倒れる）。
  - **スマホの件数と一覧は、PC側の絞り込み（URLの`q`・`repos`・`labels`など）を適用しない**
    （#5972。土台は`UNFILTERED_ISSUE_FILTERS`）。スマホとPCは同じURLを共有し、`repos`は公開画面への
    リンク（`publishScreenHref`）などで残るが、スマホには表示も解除する手段も無い。ホーム・下タブの
    バッジ・リポジトリ画面・PR一覧には、`issue-deck-shell.tsx`の`mobile`で始まる集合
    （`mobileNavCounts`・`mobilePullRequestNavCounts`など）を渡す。PC用の`navCounts`・
    `pullRequestNavCounts`をスマホの部品へ渡さない。
  - **メニューの数（実行できる件数）と一覧の行数はわざと食い違う。** その差は一覧のヘッダー
    （`formatManualStepListCount`が作る`2件・前提待ち2件`）と、各行のアイコンで説明する。
    行のアイコンは[`issue-list.tsx`](../src/components/dashboard/issue-list.tsx)の
    `ManualStepReadinessIcon`で、判定は件数と同じ`computeManualStepReadiness`から引くので
    数と印が食い違わない。**渡す判定は絞り込み前の全Issueを母集団に作る**——「ユーザーの
    作業待ち」の一覧には手作業Issueしか並ばず、そこからは参照先のIssueを1件も引けない。
  - **内訳のホバー吹き出しは付けない**（#1763で削除）。数字がそのまま実行できる件数を指すため、
    同じことを言い直すだけになる。スマホはホバーできず、内訳を読めるのはヘッダーだけ。
- **Issueとマージ待ちPRは「いまは実施しない」として伏せられる**（#2398・#2456。[`lib/snooze.ts`](../src/lib/snooze.ts)）。
  数週間先まで実施しないと決めた項目を、日時を指定するか手動で解除するまで一覧・件数・通知から
  外す。上の2つ（#2081のCI完了待ち・#2174の実行中）が「いま押せないもの」を機械的に外すのに対し、
  こちらは**人の意思で外す**——それまでは close するしか一覧から減らす手が無く、実施していない
  のに close すると実施済みと区別が付かなくなっていた。
  - **保存先はGitHubのラベルではなくDBのユーザーごとの行**（`SnoozedItem`）。ラベルにすると
    全リポジトリへのラベル配布（[cross-repo-setup-guide.md](cross-repo-setup-guide.md)）が要り、
    Issueの履歴に保留の付け外しが残り続ける。IssueとPull Requestを1つの表で持つため、Issueへの
    外部キーではなく`repositoryId` + `kind` + `number`で指す（マージ待ちPRはDBに行を持たない）。
  - **期限切れの行は消さない。** 効いているかどうかは`isSnoozeActive`が現在時刻を見て決めるので、
    何もしなくても件数と通知へ戻る。掃除の巡回を足していない理由でもある。
  - **効かせるのはIssue一覧の全ビュー**（#2456）。#2398では要対応の2ビュー
    （`check-user`・`manual-step`）だけに限っていた——「すべてのIssue」や進捗のビューから消すと
    伏せたIssueがどこにも出てこなくなる、という理由だったが、**日常的に見る一覧から減らないなら
    保留にした意味が無い**ため覆した。**代わりに、どのビューでも一覧の上の1行から「表示」で
    開ける**（下記）ので、消えたまま辿れなくなることはない。判定の差し替えは
    `computeNavCountsForFilters`（[`lib/issue-stats.ts`](../src/lib/issue-stats.ts)）1か所で行い、
    一覧・ベル・トースト・Push通知は同じ`lib/snooze.ts`の関数を通る。
    - **行の時計ボタン（`SnoozeMenu`）もどのビューにも出す。** 伏せたい対象は要対応の一覧に
      居るとは限らず、目に入ったその場で下げられないと「気になったら下げる」使い方にならない。
    - **効かせるかどうかの判定は`isSnoozeEnabledForList`（`lib/snooze.ts`）に1つだけ置く。**
      #2398では同じ`view === "check-user" || view === "manual-step"`が
      [`issue-list.tsx`](../src/components/dashboard/issue-list.tsx)・
      [`mobile-issue-list-screen.tsx`](../src/components/dashboard/mobile/mobile-issue-list-screen.tsx)・
      `issue-stats.ts`の3か所に散っており、#2456で**スマホのヘッダーだけ古い条件のまま残る**
      ところだった（ヘッダーは`10件`のまま行は9行になる）。範囲を変えるときはここだけ直す。
    - **オレンジの丸・スピナー（合図）の母集団からも保留中を引く**
      （[`issue-deck-shell.tsx`](../src/components/dashboard/issue-deck-shell.tsx)の
      `manualStepAttention`・`questionAttentionIssues`）。行に出る数字は`navCounts`＝保留中を
      引いた数なのに、合図だけ別に数えていたため、伏せた時点で**「丸は点いているのに一覧は
      0件」**になる。判定を1か所（`snoozedIssueIds`）から配って、数と合図が同じ集合を読む形に
      そろえる。
    - **ヘッダーの内訳を作る関数は、どれも`snoozedCount`を受け取れるようにしておく**
      （`formatCheckUserListCount`・`formatManualStepListCount`・`formatQuestionListCount`）。
      3つはフォールバック順で1つだけが採られるため、受け取れない関数が1つでもあると、その
      ビューでだけ`保留中N件`が消える（#2456で「質問」がそうなっていた）。
    - **件数を渡す側も全ビューぶんを引く。** スマホのリポジトリ別一覧
      （[`mobile-repo-issues-screen.tsx`](../src/components/dashboard/mobile/mobile-repo-issues-screen.tsx)）は
      #2398では保留を受け取っていなかったので、#2456で渡すようにした。渡さないとその画面
      だけ保留中が並び、同じIssueが画面によって出たり出なかったりする。
  - **消えたことは一覧の1行だけで知らせる**（`describeSnoozeResume`）。件数には足さず、
    「表示」で開くとその場で解除できる——`pullRequestsWaitingForMergeChecks`の1行（#2081）と
    同じ扱いで、完全に消すと「なぜ減ったのか」を画面から読めない。
  - **Push通知は宛先の側で落とす**（[`lib/notifications/check-user-push.ts`](../src/lib/notifications/check-user-push.ts)）。
    非表示リポジトリ（#2279）と同じ形。ただし**宛先が全員保留のときは送信済みの記録を付けない**
    ——`checkUserPushSentAt`は一度立つと`00.check-user`が付き直すまで戻らないため、付けると
    保留を解除しても二度と鳴らない。
  - **Push通知は種類ごとにOFFにできる**（#4159。種類の正は
    [`lib/notifications/push-kinds.ts`](../src/lib/notifications/push-kinds.ts)、設定は
    `PushMutedKind`＝**行があればOFF・ユーザー単位**）。各送信は宛先に`notMutedWhere(kind)`を足す。
    席を先に取る確認待ち・本番マージ待ちは、**OFFのせいで宛先が空になったときも席を取らない**
    （保留と同じ理由。ONに戻したあとに鳴らせなくなる）。
- **作業サマリー（#4524）。通常Issueも旧手作業Issueも、詳細の先頭は「現在地・目的・完了条件・次の操作」だけ。**
  通常Issueの簡素な詳細を基準にし、実施記録・根拠・前提がそろった依存は閉じた「補足」に畳む。
  本文の読み取りと現在地の判定は[`lib/issue-work-summary.ts`](../src/lib/issue-work-summary.ts)
  （目的は`## 目的`／`## この作業でできるようになること`、完了条件は`## 完了条件`、無ければ旧手作業の
  `## 完了の確認方法`。達成数は本文のチェック状態か、#4426の完了検証がすべて成功したときだけ。記載が無ければ
  「記載なし」で、条件は作らない）、表示は[`issue-work-summary.tsx`](../src/components/dashboard/issue-work-summary.tsx)。
  **依存待ちは青（操作不要）、amberは本人の操作待ちだけ。** 一覧の前提待ちアイコンも青にそろえた。
  親実行の詳細は、mainへ反映済みでも本番確認などが残る間「リリース済みですが、機能全体は未完了」と出す。
- **リリース画面（ブランチ・リリース画面のレーン）のIssue行も同じ語彙で追う（#4748）。** 判定は
  [`resolveIssueTracking`](../src/lib/branch-flow.ts)（本人の操作待ち＞依存待ち。前提の結果はshellの
  `prerequisiteReadiness`を`buildBranchFlow`へ渡す）。手作業Issue=リリース後、未マージ／develop止まりのレーン=
  リリース前必須。本番へ届いたレーンで対応Issueがopen・手作業が未完了なら`lane.featureIncomplete`が「機能全体は未完了」の注記になる。
- **【#4315で撤去】手順ウィザード「手作業アシスタント」（`manual-step-guide-dialog.tsx`・一覧の
  「順番に進める」バー・`use-manual-step-guide.ts`・`manual-step-{run,autorun,fix,trouble}-panel.tsx`・
  `manual-step-placeholder-fill.tsx`・自己申告の完了ボタン）は無い。** 手作業Issueは手作業セッション
  （AI主導。`manual-step-session-panel.tsx`・`scripts/prompts/manual-step-agent.md`）が調査・実行・検証を
  進め、詳細は`ManualStepPanel`の「作業の状況」（`lib/manual-step-investigation.ts`が読む事前調査と
  完了検証のコメント。代表状態は`lib/manual-step-phase.ts`。#4426）を出す。実行手段の判断とホスト能力の実測は[docs/multi-agent/manual-step-capabilities.md](multi-agent/manual-step-capabilities.md)（#4522）。完了は検証コマンドがすべて終了コード0のときだけセッションがcloseする。
  **以下の箇条書きは撤去前の設計の記録で、サーバー側の代行実行（`/api/manual-steps/*`・`lib/manual-step-*.ts`）
  は残っている。** 画面側のファイル名・番号表示・ボタンの記述は現行のコードに存在しない。
- **（撤去前の記録）溜まった手作業は「手作業アシスタント」が1手順ずつ順番に案内する**（#1826）。
  本文はテンプレートで見出しの並びが決まっているのに、実行する人は「一覧を開く → Issueを開く →
  本文を上から読み直して、実行する場所とコマンドを自分で拾う」を件数ぶん繰り返していた。
  本文を「目的 → 手順1..n → 完了の確認」へ割り、**実行する場所（デバイス・ディレクトリ・
  ブランチ）のチップをどのステップでも同じ位置に出したまま**1手順ずつ出す。
  **デバイスは手順ごとに持てる**（#2052。手順の文頭の`（サブPC）`。無ければ`## 前提条件`の
  「実行するデバイス」が既定値で、そこに端末が複数書かれていれば既定値は決まらない）。
  - **本文の箇条書きから値を引く正規表現は、`\s*`ではなく`[^\S\n]*`で書く**（#2299）。
    `m`フラグを付けても`\s*`は改行をまたぐため、`- 起きたこと: ` のように値が空の行に当てると、
    **次の行以降を値として拾ってしまう**（`parseManualStepTroubleComments`が、値が空のコメントから
    直後のHTMLコメントを「起きたこと」として読んでいた）。
  - **解析は[`lib/manual-step-guide.ts`](../src/lib/manual-step-guide.ts)の純粋関数だけ**で、
    Claude APIのような推定を挟まない。実行するコマンドを推定で書き換える余地を作ると、
    手作業ではそのまま事故になる。**手順の判定は`lib/markdown-task-list.ts`の
    `TASK_LINE_PATTERN`を共有する**——別の正規表現を書くと、Issue詳細の「タスク 2 / 3 完了」と
    アシスタントの手順数が食い違う。
  - **案内するのは前提条件が満たされたものだけ**（`buildManualStepQueue`。件数・通知ベルと同じ
    `computeManualStepReadiness`）。ただし**Issue詳細から開いた1件だけは前提待ちでも外さない**——
    人が明示的に開いたものを、本文からの推定でしかない判定で締め出さない。
  - **入口は一覧の上に置き、ヘッダーには入れない**。スマホの一覧は`IssueList`のヘッダーを
    出さず（`showHeader={false}`）、画面側のヘッダーには操作を足さない決まり（#1646）のため、
    ヘッダーに置くとPCにしか出ない。Issue詳細側の入口は`ManualStepPanel`の「順番に進める」。
  - **新しい状態もAPIも持たない。** チェックの実体はIssue本文（`use-issue-task-list.ts`）、
    クローズは`ManualStepPanel`と同じ`PATCH /api/issues`。GitHubで付けても一覧で付けても
    アシスタントで付けても、書き換わるのは同じ1か所。
  - **上の進捗レールは押せる目次で、ドットの形が担い手を表す**（#2194。`StageRail`・
    `resolveStageMark`）。#1826では「順番に案内するのがこの画面の役目」として押せなくして
    いたが、前の手順へ戻るのに「戻る」を回数ぶん押す必要があったため覆した。**押しても本文の
    チェックは変わらない**——付くのは「実行した・次へ」と代行実行が終了コード0で終わったときだけ
    なので、先の段へ飛べても記録は飛ばせない。**担い手の印は実行計画（`buildManualStepRunPlan`）の
    `rejection`をそのまま読む**（⚡代行できる／⚡いまは代行できない／✋あなたが実行／✓実行済み）。
    ここに「サブPCならtrue」のような条件を書き直すと、承認パネルの「代行できる／あなたが実行」と
    レールの印が食い違う。同じ印を手順の見出しのバッジにも出すので、コマンドを読む前に自分で
    実行するのか待てばよいのかが分かる。
    - **`rejection`を「あなたが実行」へ畳まない**（`HOST_SIDE_REJECTIONS`）。`rejection`は
      「そもそも代行の対象外」（`device_not_subpc`・`no_command`・`interactive_command`・
      `placeholder_command`）と「ホストの都合でいまは押せない」（`host_unknown`・`host_offline`・
      `manual_step_unsupported`）を1つの値へまとめている。畳むと**pollerが止まっている間だけ
      全段が「あなたが実行」に化け**、本当はサブPCが実行する手順まで手で実行しに行くことになる。
      承認パネルは理由文を隣に出して救っているが、常時見えるドットには理由を書く場所が無いので、
      `title`・`aria-label`へ`describeManualStepExecutionRejection`の理由文を足す。
    - **バッジが意味するのは「その手順が代行の対象か」で、いま実行中かどうかは含めない。**
      `plan`へ`hasActiveJob`を渡していないので`already_queued`はレールには出ない（渡すと、
      実行中のあいだ印が揺れる）。実行中かどうかは`AutoRunBar`と`ManualStepRunPanel`が出す。
    - 実行計画に載らない段の既定。`overview`・`body`は担い手を持たない（`neutral`）。
      `## やること`が`- [ ]`で書かれていない本文は節全体が`line: null`の1手順になり、代行の
      対象そのものが無いので「あなたが実行」。`## 完了の確認方法`のコマンドが複数あるときは
      **いちばん重い1件に合わせる**（1件でも人が実行するなら「あなたが実行」）。
  - **実行済みのチェックは画面から取り消せる**（#2194。手順の見出しの「実行済みを取り消す」）。
    途中で中断していた・実は実行できていなかったと後から分かることがあるため。押すと
    `toggleTask(line, false)`で本文の`- [x]`が`- [ ]`へ戻り、その手順は自動実行の計画へ戻るが、
    **取り消しただけでは実行し直さない**（積むのはサーバーで、「承認して自動実行」か再開のときに
    拾う。画面から積まないのは#1882の決まりのまま）。
  - **サブPC・VPSで実行する手順は「承認して実行」で代行できる**（#1828・#2901。
    [`manual-step-run-panel.tsx`](../src/components/dashboard/manual-step-run-panel.tsx)・
    [`lib/manual-step-command.ts`](../src/lib/manual-step-command.ts)）。押すと既存の
    ジョブキューへ`MANUAL_STEP`のジョブが積まれ、サブPCのpollerが実行して終了コードと出力を
    画面へ返す（終了コード0のときだけチェックが付く）。**実行できるのは本文に書かれた
    コマンドだけで、画面から届いた文字列は照合にしか使わない**（サーバーとpollerが本文と
    独立に2回照合する）。設計は
    [docs/multi-agent/subpc-dispatch.md](multi-agent/subpc-dispatch.md#手作業アシスタントからの代行実行1828)。
    - **`（VPS）`の手順は、サブPCからSSHしてVPSで実行する**（#2901。`resolveManualStepRunTarget`・
      `DispatchJob.manualStepRunTarget`・`DispatchHost.manualStepVpsCapable`・
      [`scripts/run-manual-step.sh`](../scripts/run-manual-step.sh)）。**新しい実行の口は作らず**、
      最後の1歩の走らせ先だけが変わる。SSHの宛先はサブPCの`dispatch.env`
      （`MANUAL_STEP_VPS_SSH_TARGET`）にあり、**issue-deckは接続先を知らない**（ジョブに載るのは
      `subpc`／`vps`の2語だけ）。`sudo`を含むVPSの手順はNOPASSWDが無いため代行しない
  - **承認1回で最後まで流し、失敗したらClaudeが修正案を出す**（#1869。
    [`manual-step-autorun-panel.tsx`](../src/components/dashboard/manual-step-autorun-panel.tsx)・
    [`hooks/use-manual-step-autorun.ts`](../src/hooks/use-manual-step-autorun.ts)・
    [`lib/manual-step-autorun.ts`](../src/lib/manual-step-autorun.ts)・
    [`manual-step-fix-panel.tsx`](../src/components/dashboard/manual-step-fix-panel.tsx)・
    [`lib/claude/manual-step-fix.ts`](../src/lib/claude/manual-step-fix.ts)）。
    最初の画面に実行予定のコマンドを畳まずに並べ、承認すると手順1..n → `## 完了の確認方法`の
    コマンドまで1件ずつ流す。**新しい実行の口は作らず**、既存の`POST /api/dispatch`へ1件ずつ積む。
    - **自動実行の状態はDBが持ち、進めるのはサーバー**（#1882で変更。
      [`lib/manual-step-run.ts`](../src/lib/manual-step-run.ts)・`ManualStepRun`）。
      **アシスタントを閉じても・ブラウザを閉じても続く**（次の1件を積むのは代行実行の結果報告を
      受けたサーバー）。画面は状態を読んで出すだけで、**次を積まない**（両方が積むと二重に走る）。
      進み具合は「ユーザーの作業待ち」ビューの入口バッジとアシスタント本体で追う（#2073で
      実行キューの節は撤去した）。Issueはまたがない（次の手作業は承認し直す）
    - **入口バッジは押すと走っている実行を全部並べる**（#2119。
      [`manual-step-run-badge.tsx`](../src/components/dashboard/manual-step-run-badge.tsx)）。
      #1882のバッジは`.find`で先頭1件しか拾っておらず、複数走っていても2本目以降が画面のどこにも
      出ていなかった（`listManualStepRunViews`は最初から全件返している）。並びは**押す必要がある
      ものが上**（失敗 → あなたが実行 → 実行中。`sortManualStepRunsForList`）で、行を押すと
      そのIssueを先頭にしたアシスタントが開く。**一覧からは中断できない**——進み具合を見るために
      開いた小さな面に、押し間違いで実行が消える操作を並べない
    - **いつでも中断できる**（#1882）。次を積まないだけでなく走っている1件も止める——
      順番待ちは取り消し、走り出したものは`MANUAL_STEP_ABORT`のジョブでpollerが
      `systemctl --user stop`。**止められないpollerでは打ち切り（5分）まで待つことを画面に出す**
    - **失敗した手順・代行できない手順には「手元で実行する」を出す**（#1882。
      [`manual-step-where-to-run.tsx`](../src/components/dashboard/manual-step-where-to-run.tsx)）。
      接続 → 移動 → 実行の3行をまとめてコピーできる。**接続コマンドは本文の
      `## 前提条件`から拾ったものだけ**で、ホスト名から組み立てたりしない
    - **止まったら勝手に進めない**——失敗・代行できない手順・最後の確認のいずれでも止まり、
      クローズは人が押す
    - 失敗の診断は`POST /api/manual-steps/fix`。**送るのはジョブのidだけ**で、コマンドと出力は
      サーバーが読み直す。修正案の適用は必ず人が押し、押されたら**本文のコードブロックを
      差し替えてから**実行する（`replaceManualStepCommand`）。実行するのは常に本文のコマンド、
      という歯止めを崩さないため
    - **出力をClaudeへ送る同意は承認パネルのチェック1か所**（既定オン）。外すと自動では調べず、
      失敗の表示の「原因を調べる」を押したときだけ送る
  - **手作業Issueをセッションと対話しながら実施する**（#2771。
    [`manual-step-session-panel.tsx`](../src/components/dashboard/manual-step-session-panel.tsx)・
    [`scripts/start-manual-step-session.sh`](../scripts/start-manual-step-session.sh)・
    [`scripts/prompts/manual-step-agent.md`](../scripts/prompts/manual-step-agent.md)）。
    アシスタントの最初の画面とIssue詳細の手作業パネルの「AIセッションで進める」から、Claude CodeまたはCodexを選び、
    `DispatchJob`の`MANUAL_STEP_SESSION`を積み、pollerがworktree無しのtmuxセッションを立てる。
    本文・コメント・環境から目的達成に必要な作業を自律して実行し、本人操作・秘密値・未確定の
    不可逆な変更または解消できない失敗だけを質問へ戻す（Claude Codeは`AskUserQuestion`、Codexは`submit-question.sh`。#3870）。本文から抽出する
    一覧は既知の手順であって実行範囲の上限ではない。押せない理由は
    `resolveManualStepSessionRejection`（`lib/dispatch/dispatch-job.ts`）。
    設計は[docs/multi-agent/subpc-dispatch.md](multi-agent/subpc-dispatch.md#手作業issueをセッションと対話しながら実施する2771)。
  - **下端の操作はスマホで1行に畳む**（#2403）。ボタンの高さはスマホ幅で44pxあり、縦積みの
    ままだと手順の画面で最大5段＝276px（画面の約1/3）を占めて、読むべき手順とコマンドが
    その上の狭い窓に押し込まれていた。並びは**左に「戻る」（アイコンのみ）・`⋯`・右に主ボタン**で、
    ふだん押さない操作（あとで・うまくいかない・この手作業は飛ばす・実施せずクローズ）が`⋯`へ入る。
    **PCは幅が余っているので今までどおり全部を横1行に出す。**
    - **操作を1つも消さない。** PC・スマホの両方を`secondaryActions`／`primaryAction`という
      **1つの定義**から描く。片方にだけ操作が増える・出す条件がずれる、を作らない
    - **「中断する」はフッターに置かない。** 自動実行中は実行バー（`AutoRunBar`）に同じボタンが
      必ず出ており、下にも置くと同じことを2か所で言わせることになる（#2057の決まりと同じ）
    - **同じ名前のボタンを幅で出し分けて2つ描かない。** DOMに2つ残ると読み上げにも2つ並ぶ。
      「戻る」は1つだけ置いて、文字を`max-sm:hidden`で隠し、名前は`aria-label`が持つ
  - **`<控えたkey>`のような値は画面で埋められ、埋めれば代行実行もできる**（#2403。
    [`manual-step-placeholder-fill.tsx`](../src/components/dashboard/manual-step-placeholder-fill.tsx)・
    [`hooks/use-manual-step-values.ts`](../src/hooks/use-manual-step-values.ts)・
    [`scripts/lib/manual-step-fill.sh`](../scripts/lib/manual-step-fill.sh)）。
    #2051は穴の空いたコマンドを「あなたが実行」へ倒すところまでで、**埋める場所も、前の手順が
    出した値を持ってくる手段も画面に無かった**。手作業を実際に進めるのはスマホでissue-deckを開き、
    Tailscale越しのターミナルアプリへ切り替えて戻ってくる人で、値の受け渡しが往復のいちばん
    詰まるところだった。
    - **画面から送るのは値だけ。** コマンドの形は今までどおりIssue本文から取り、サーバーと
      pollerが本文と照合したあとで`<…>`の穴にだけ**単引用符で包んで**差し込む。値は常に
      リテラルの1語にしかならず、**「画面から任意のコマンドを流せる口にしない」歯止めは
      そのまま残る**。`DispatchJob.command`はテンプレート（`<…>`が入ったまま）で保存する
    - **差し込みはpollerとissue-deckが独立に行い、突き合わせて一致しなければ実行しない**
      （`resolvedCommand`）。引用の規則を2実装持つことになるが、ずれたときの結果は
      「誤ったコマンドの実行」ではなく「実行しない」になる（本文照合を2回行うのと同じ形）。
      同じ表を両方へ通す回帰テストが[`scripts/manual-step-fill.test.mjs`](../scripts/manual-step-fill.test.mjs)
    - **代行できるかどうかを「山括弧を全部埋めたか」で判定しない**（#2403の計画レビューG1）。
      `findPlaceholder`が拾うのは4種（`<…>`・`***`・全角`…`・語としての`xxx`）で、名前が付いて
      埋められるのは山括弧だけ。判定は**差し込んだ後の文字列へ`findPlaceholder`を掛け直す**
      （`hasUnfilledPlaceholder`）。山括弧の個数で数えると、残り3種の穴が空いたまま素通りする
    - **pollerの申告とセットにする**（`DispatchHost.manualStepValuesCapable`）。古いpollerは
      知らないフィールドを黙って無視し、穴が空いたままの`command`をそのまま実行してしまう。
      `manualStepAbortCapable`と同じ作法で、申告が真でないホストへは値付きのジョブを配らない
    - **値の置き場は3つに分ける。** 画面はそのタブの中だけ（sessionStorage。閉じれば消える）、
      サーバーは走っているジョブの上だけ（終わった時点で列を空にする）、**Issueには一切書かない**。
      トークン・キーが入りうるため、出力（`commandOutput`）と違って後から辿る価値が無い
    - **「貼り付け」はクリップボードを読めるときだけ出す。** 書き込み側（`copyText`）は
      `document.execCommand("copy")`へ落ちて非セキュアコンテキストでも動くが、**読み取りに
      同じ逃げ道は無い**（tailnet越しのhttpでは生えない）。出さずに手入力へ落とす
    - **前の手順の代行実行の出力から値を選べる。** 欲しい値は直前の実行が画面へ返しているので、
      目で探して打ち直させない。**選んだ行がIssueへ入ることはない**
  - **代行できない手順では、コマンドを画面に1回だけ出す**（#2403）。手順の本文（`MarkdownBody`の
    コードブロック）と「手元で実行する」の『実行する』の行で二重に出ていた。**値を差し込んだ
    実行できる形**を持つ後者へ寄せ、前者は`stripCodeBlocks`で畳む。**ただし畳むのは
    `buildWhereToRunLines`が実際に行を返すときだけ**——接続コマンドもカレントディレクトリも
    本文に無い手順ではあちらがセクションごと出ないので、無条件に畳むとコマンドが画面のどこにも
    出なくなる。同じ条件で、下端の主ボタンを「コマンドをコピー」へ差し替える
    （押すと「実行した・次へ」へ変わり、コピー → ターミナルで実行 → 戻って次へ、が下端で閉じる）
  - **想定外だったら「うまくいかない」から相談できる**（#2299。
    [`manual-step-trouble-panel.tsx`](../src/components/dashboard/manual-step-trouble-panel.tsx)・
    [`lib/manual-step-trouble.ts`](../src/lib/manual-step-trouble.ts)）。#1869が拾うのは代行実行が
    0以外で終わったときだけで、**人が自分で実行した手順**（ブラウザ・別デバイス・プレースホルダ入り）は
    終了コードも出力も画面に届かない。手順と`## 完了の確認方法`の画面に出口を置き、分類・自由記述・
    任意の貼り付けを受けて`POST /api/manual-steps/fix`（**jobIdの代わりに行と報告を送る**）で
    診断する。**直せる先はコマンドと手順の説明文の2つ**で、後者は`replaceManualStepInstruction`が
    `- [ ]`の後ろの1行だけを差し替える（**文言を直しても実行はしない**）。解決しなかったものは
    Issueコメント（`<!-- manual-step-trouble:… -->`）として残り、次に開いた人の最初の画面に出る。
    **貼り付けた内容はIssueへ入れず、Claudeへ送るのも同意があるときだけ**（既定オフ）。
    `00.check-user`は付けない（手作業Issueには承認して再開させる相手が居ない）。設計は
    [docs/multi-agent/subpc-dispatch.md](multi-agent/subpc-dispatch.md#想定外だったらうまくいかないから相談する2299)。
  - **診断は「この後にやること」まで出す**（#2310。`ManualStepFixResult.steps`・
    [`manual-step-fix-panel.tsx`](../src/components/dashboard/manual-step-fix-panel.tsx)）。
    本文を直しても進めないとき（`manual`）に返していたのは原因と自由記述の助言だけで、
    「確認してください」「必要に応じて〜」で終わり**次に何を打てばよいかが決まらなかった**。
    1件1行＋コピーできるコマンドで並べ、原因を特定できなかった場合は**何を調べれば分かるか**
    （状況を集めるコマンド → 貼り付けて調べ直す）を手順にする。**ここのコマンドは本文へ入らず、
    issue-deckからも実行しない**——押して実行できるのは変わらず本文に書かれたコマンドだけで、
    できるのはコピーまで。
  - **openな手作業の`## 完了の確認方法`は1日1回、人の操作なしに巡回する**（#2008。
    [`lib/manual-step-verification.ts`](../src/lib/manual-step-verification.ts)・
    [`lib/manual-step-verification-patrol.ts`](../src/lib/manual-step-verification-patrol.ts)・
    `ManualStepVerificationCheck`）。全部が終了コード0で終わったIssueには「完了済みの可能性」の
    印（`Issue.manualStepVerifiedAt`）が付き、一覧の行と`ManualStepPanel`に出る。
    **自動でcloseはしない**（終了コードしか見ていないため）。巡回するのは実行するデバイスの
    既定値がサブPCかVPSに決まり、**確認コマンドが読み取りだけだと読める**Issueに限る
    （`isReadOnlyVerificationCommand`。VPSの確認コマンドはそこへ到達できるホストが居るときだけ。#2901）。動かす契機は`GET /api/dispatch`と結果報告の2つで、
    常駐プロセスは置かない。設計は
    [docs/multi-agent/subpc-dispatch.md](multi-agent/subpc-dispatch.md#完了の確認方法を定期巡回する2008)。
    **起票者がリポジトリのOWNER/MEMBER/COLLABORATOR、または`[bot]`名義（issue-deck自身の
    自動化）でなければ巡回の対象にしない**（`isTrustedManualStepPatrolAuthor`。#3365）。
    `71.manual-step`ラベルはタイトルが`[手作業]`で始まれば起票者を問わず付くため、
    ここで絞らないとPUBLICリポジトリの誰でも無人実行の入口を立てられる。判定材料の
    `Issue.authorAssociation`（GitHubの`author_association`）は同期のたびに書き直すので、
    起票後に権限が変わった場合も次の同期で反映される。
  - **本文の書式は起票時に機械検査する**（#2048。
    [`lib/manual-step-body-check.ts`](../src/lib/manual-step-body-check.ts)・
    `POST /api/manual-steps/body-check`・`reusable-issue-labels.yml`の`manual-step-body-check`）。
    タイトルが`[手作業]`で始まるIssueのopen・editedで、**画面のパーサーが読む書式から
    外れていないか**だけを見て、指摘をマーカー付きコメント1件として貼り直す。判定を
    ワークフローへ写さないのは「検査は通るが画面は読めない」食い違いを作らないため。
    **1Passwordを扱うコマンドもここで見る**（#2401・#2417。`op-signin-in-command`・
    `local-secret-sync`・`op-write-command`）。サブPCは`~/.profile.local`がread専用の
    サービスアカウントを常時exportしており、`op`はそれを`op signin`より優先するため、
    生の`op item edit`を書いた手順は人が実行しても代行実行でも落ちる。**規則を足しても
    ワークフローのタグを配り直す必要は無い**（判定はissue-deck側のAPIにあるため）。
    **ラベルは付けず起票も止めない。** 雛形の正は
    [docs/multi-agent/manual-step-body-template.md](multi-agent/manual-step-body-template.md)で、
    `scripts/generate-prompt-templates.mjs`が起票側の3プロンプトへ差し込む
    （ずれはCIの`Prompt shared template sync check`が落とす）。設計は
    [docs/multi-agent/labels.md](multi-agent/labels.md#本文の書式は起票時に機械検査する2048)。
  - **現在地はIssueのidで持ち、並びの添字では持たない**。クローズした手作業がポーリングで
    一覧から外れると添字がずれ、次の1件を飛ばす。並び自体は開いた時点のスナップショット
    （`hooks/use-manual-step-guide.ts`）で、進めるたびに分母が減らないようにする。
  - **テンプレートに沿っていない本文（`hasTemplate: false`）を隠さない。** 手順に割れない
    だけなので、本文をそのまま1画面で出してクローズの出口だけ付ける。
  - **コマンドのコピーボタンを作らない。** 手順をMarkdownとして描けば、既存の
    `MarkdownBody`のコードブロック（#1726）がそのまま付く。
  - **インラインコード（`` `apps` ``）も、`copyableInlineCode`を渡せば個別にコピーできる**
    （#2753）。1Passwordのボールト名・アイテム名・フィールド名のように、文中の語だけを
    スマホから範囲選択せずに拾いたい場面で使う。既定は`false`（Issue本文・コメント等、
    他の画面の見た目は変えない）。フェンス付きコードブロックの中身も同じ`code`要素として
    描かれる（`<pre><code>`）ため、`lib/rehype-mark-inline-code.ts`が**`pre`の外にある
    `code`だけ**へ印を付けて見分けている——`react-markdown`はv9以降`code`コンポーネントへ
    `inline`真偽値を渡さなくなっており、インラインかどうかは自前で判定する必要がある。
    「1Passwordへ登録した後は`SecretsSyncSection`（設定 ▸ フリート運用 ▸ シークレット同期）
    の「同期」ボタンでも実行できる」という案内は`lib/manual-step-1password.ts`が持つ。
- **質問Issueの状態（回答待ち・未確認・確認済み）の判定は
  [`lib/question-attention.ts`](../src/lib/question-attention.ts)の`resolveQuestionState`だけが持つ**
  （#1796）。一覧の行のラベル（`issue-list.tsx`の`QuestionStateBadge`）・ヘッダーの内訳
  （`formatQuestionListCount`）・左メニューとスマホのホームの色（`countUnconfirmedQuestions`）・
  左メニューのスピナー（`countWaitingQuestions`・#2309）が同じ関数を通す。
  **画面ごとに条件を書き足さない。**
  - **例外は「回答待ち」1つで、質問Issueに限らない**（#2309。`isQaAnswerWaiting`）。
    「質問する」はIssue詳細のコメント欄にもあり、通常のIssueも`qaAnswerPendingAt`が立つ。
    **判定を分けたのはここだけ**で、未確認・確認済みは今までどおり`resolveQuestionState`が持つ
    ——あちらは「質問」ビューの在庫を数えるためのもので、母集団を広げると左メニューの数字と
    一覧の行数が食い違う。だから**左メニューのスピナーも質問Issueだけを数える**
    （押した先に居ないものを数えない）。
  - **同じ行で回答待ちを2回言わせない**（#2309）。右上の進捗バッジ（`WorkflowStepBadge`）は
    以前から`qaAnswerPending`を受け取って青いバーと「（Claudeの回答待ち）」を出しており、
    ラベルを無条件に足すと左右に並ぶ。**どちらを出すかは行を組み立てる`issue-list.tsx`が決める**
    （`docs/code-map.md`「同じ状態を2か所で言わせない。誰が言うかは並べる側が決める」・#2057）。
    バッジが何も描かない行（Project Statusを持たない＝`getWorkflowStepIndex`がnull。質問Issueは
    ふつうここ）と、確認待ちを優先する行でだけラベルが引き受ける。
    **回すかどうかの条件は`isWorkflowBadgeSpinning`に集約したまま**で、`qaAnswerPending`も
    そこへ足した（承認待ちが先に効く順序も同じ場所で決まる）。
  - **「未確認」は回答が届いていて未読のものだけで、回答待ちは含めない。** 未確認は
    *いま読める*ものを指す合図で、質問を投げた直後から点けると回答が返ってきたかどうかを
    そこから読めなくなる。未読の判定は既存の未読管理（`hasUnreadComments`＝行の青いドットと
    同じ。開いた時点で既読）に乗せる——質問だけ別の基準を作ると、同じ行の中でドットとラベルが
    食い違う。
  - **左メニューの丸は、確認待ち・作業待ちと同じ塗りつぶしのオレンジ
    （`NavCount`の`emphasis="attention"`）で、未確認が1件でもあれば点ける**（#1910）。数字の
    文字色だけを変える弱い強調（旧`emphasis="unread"`）は#1796の判断だったが、色だけでは未確認の
    回答に気づけず見落としていたため廃止した。**丸が点いている行は、上から順に手を動かせば
    消える**という読み方に揃える。
  - **ただし行に出す数字は未確認の件数ではなく、一覧に並ぶ件数（開いている質問の総数）**
    （#2070）。#1910では数字も未確認にしていたが、読み終えた質問しか無いと`0`と出て
    「質問は無い」と読めていた。内訳は行の吹き出し（`formatQuestionNavTitle`）と一覧ヘッダー
    （`formatQuestionListCount`）で読む。
    件数の見た目はPC（`sidebar-nav.tsx`）とスマホ（`mobile-home-screen.tsx`）で共通の
    [`nav-count.tsx`](../src/components/dashboard/nav-count.tsx)に置く。
  - **丸（未確認）とスピナー（回答待ち）は併存する**（#2309）。丸は人が動くまで進まないもの、
    スピナーは人が何もしなくても進むもので、促す行為が違う。同じ行に両方出ることがあるので
    片方へ寄せない。`formatQuestionNavTitle`の吹き出しは「回答待ち」→「未確認」の順に並べる。
  - **件数は「いま読める数」で、確認済みを含む総数ではない**（手作業の`actionable`（#1763）と
    同じ考え方。未確認が無ければ`0`になる）。総数との差は一覧のヘッダー（`3件・未確認1件`）で説明する。
  - **数え方の差し替えは`issue-stats.ts`の`computeNavCountsForFilters`で行い、画面側では行わない**
    （#1910）。`navCounts["question"]`はスマホの一覧のビュー切替（`mobile-issue-list-screen.tsx`）と
    ビュー選択シート（`mobile-issue-view-sheet.tsx`）にも出るため、画面ごとに数字を差し替えると
    左メニューの`1`と一覧の`3`が食い違う。手作業（#1763）と同じ置き場。
- **左メニュー・スマホのホームの「ブランチ」行には、リリース・デプロイが片付いていない
  プロジェクト（リポジトリ）の数を出す**（#2167。
  [`lib/release-activity.ts`](../src/lib/release-activity.ts)）。数えるのは**リポジトリ数**で、
  スマホのフッターの「ブランチ」タブのバッジ（マージ待ちPRの**本数**。#2055）とは単位が違う。
  材料は同じ`/api/repositories/release-pending-merges`で、**`status`が`idle`のリポジトリを
  APIが返さない**ため、返ってきた件数がそのまま「片付いていない数」になる。
  - **オレンジの丸（`NavCount`の`emphasis="attention"`）を点けるのは、人が操作するまで進まない
    ものがあるとき**——バージョンバンプPR・リリースPRのマージ待ち（`action_required`）と、
    リリース・本番デプロイの失敗（`error`）。実行中（`progressing`）だけなら点けない。
    **数字（片付いていない数）と丸（操作待ち）で意味が違う**ので、内訳は行の吹き出し
    （`describeReleaseActivity`）で読む——「質問」の行（#2070）と同じ形。
  - **吹き出しでは「実行中」と「失敗」を必ず書き分ける。** `error`の判定
    （`release-button-status.ts`の`hasFailed`）は`cancelled`・`skipped`も失敗として扱い、
    しかも次に成功する実行が現れるまで消えない。まとめて「実行中」と書くと、動いていない
    ものを動いていると言い続けることになる。**それでも`total`からは外さない**——丸の中に
    出るのが数字そのものなので、丸を点けたまま`0`にはできない。
  - **手作業（`71.manual-step`）は数えない。** 上の「ユーザーの作業待ち」が持つ別の項目で、
    両方の行に同じものが出ると、どちらを押せば片付くのか分からなくなる。
  - **左メニューで非表示にしたリポジトリは数えない。** APIの母集団は`archived: false`だけで
    絞っており非表示のものも返すが、この行を押して開くブランチ画面は`visibleRepositories`
    （`hidden`を除く）で組み立てられる。揃えないと「1件と出ているのに開いた先に無い」が起こる。
    **通知ベルの項目とマージ待ちの本数も同じ集合から作る**（#2279。#2167では「取りこぼしを
    防ぐ場所」として項目だけ非表示ぶんを含めていたが、非表示にした以上は開いた先に何も無い）。
    絞るのは`selectVisibleReleaseStatuses`（[`lib/release-activity.ts`](../src/lib/release-activity.ts)）
    の1か所で、**APIの母集団は絞らない**——同じ結果をスマホのリポジトリ画面がバッジに使っており、
    あちらは「すべて表示する」で非表示のリポジトリも並べる。
  - **材料は`NotificationProvider`から`SidebarNav`・`MobileHomeScreen`が自分で読む**——
    これらを描く`issue-deck-shell.tsx`はProviderの親でフックを呼べず、propで配れない。
    新しく`useRepositoryReleaseStatuses`を呼ぶとポーリングが2本走る（フッターと同じ事情。
    #1772）。描画だけの`SidebarNavView`・`MobileHomeScreenView`を別に出してあるのは、
    Providerを立てずに件数を渡して試験するため。
  - **未取得（`null`）と0件は区別する。** 未取得のうちは数字を出さない。
  - **スマホでは「ブランチ」の数字が2か所に出る**（ホームの行＝リポジトリ数、フッターのタブ＝
    マージ待ちPRの本数）。`title`はタップ端末で読めないため、**この2つの違いはスマホの画面上
    だけでは説明できない。** それでもホームの行に出しているのは、ホームのメニューが
    「PCの左メニューと同じ配列・同じ並び」であることを前提に作られているため（#1690）。
    多くの状態では片方しか出ない（フッターのバッジは0件で消える）ので、食い違うのは
    「マージ待ち以外の理由で動いているリポジトリがある」ときだけ。
- **Issue間の実施順序は本文の`## 前提条件`に書き、待つ側と待たれる側の両方へ出す**（#2003。
  [`lib/manual-step-prerequisites.ts`](../src/lib/manual-step-prerequisites.ts)・
  [`lib/issue-dependents.ts`](../src/lib/issue-dependents.ts)）。順序を表せるのは手作業Issueが
  待っている相手だけで、しかも向きが一方向しか無かった（`guchi-apps/subpc`の#38/#39/#40のように
  **対応Issueとそのマージのほうが手作業を待つ**組み合わせでは、順序がPR本文の散文にしか残らない）。
  - **書く場所は`## 前提条件`の1か所。** 手作業Issueのテンプレートにすでにある見出しをどのIssueでも
    読むことにして、新しいラベルもスキーマ変更（`sub_issues`のWebhook購読）も足していない。
  - **`## 関連`の「起点」を前提として補うのは手作業Issueだけ**、かつ**相手が明示的に自分を前提として
    挙げていれば取り消す**（`collectPrerequisiteReferences`）。手作業Issueは起点へ紐付けて起票する
    決まりのため、順序が逆の組み合わせでは放っておくと互いを待ち、逆向きの待ちだけが画面に出る。
  - **逆向き（自分を待っている相手）は`## 前提条件`に書かれたものだけを辿る**
    （`computeIssueDependents`）。起点まで辿ると、実際には待っていない親Issueが並ぶ。
  - **一覧の行アイコンは前提を書いたIssueすべてに出すが、左メニュー「ユーザーの作業待ち」の件数と
    手作業の通知は手作業Issueのままにする**（`computeIssuePrerequisiteReadiness`と
    `computeManualStepReadiness`の使い分け）。あの数は「いま手を動かせば盤面が進む手作業が何件あるか」
    を答えるもので、一般のIssueを混ぜると別の数になる。
  - **手作業Issueは実装→develop→mainの3段階に載せない。** developもmainも通らず、進捗Statusは
    `Ready`のまま実行者がcloseするため、載せると通っていない道を通ったように見える。
- **手作業Issueが待っている相手の状況は、Issue詳細の手作業パネルの中に出す**（#1705。
  [`manual-step-prerequisites.tsx`](../src/components/dashboard/manual-step-prerequisites.tsx)）。
  手作業Issue以外では独立したセクション「実施順序」として出す（#2003。
  [`issue-order-section.tsx`](../src/components/dashboard/issue-order-section.tsx)。
  前提が残っている間は畳めなくする——畳まれていると、書いた側は出したつもりでも読む側が開くまで
  気付かない）。
  参照先のIssueは画面がすでに持っているキャッシュ（進捗）から引くので**GitHub APIを消費せず**、
  Issueとして見つからなかった番号だけ`/api/issues/pull-requests`でPRとして1回引く
  （[`hooks/use-manual-step-prerequisites.ts`](../src/hooks/use-manual-step-prerequisites.ts)。
  同じ番号空間にIssueとPRが同居するため番号だけでは区別できない）。**PRは実装→develop→mainの
  3段階に載せない**——`IssuePullRequest`はbaseブランチを持たず、マージ済みPRがdevelopまでなのか
  mainへ届いたのかを言えないため。左メニューの件数と同じ判定を通すので、**数と詳細が食い違わない**。
- **PR一覧（`/api/pull-requests`）はキャッシュせず都度GitHub APIから取得する。**
  Issueと違い`PullRequest`テーブルもWebhook購読（`pull_request`イベント）も持たない。
  無人実行はPR作成から自動マージまでが短く、openなPRは常時0〜数件しか存在しないため
  （#1058の調査時点で全連携リポジトリ合計0件）、DBキャッシュを持つ効果より
  スキーマ・Webhook設定を増やさない方が勝つと判断した。
  取得コストは「対象リポジトリ数（REST）＋ installationごとに数回（GraphQL。CI状態と
  コンフリクトをPRごとではなくエイリアスでまとめて引く。#1962）」で、母集団が広いぶん
  1回が重い。そのため**自動更新はPR画面（PCのPRペイン・スマホのPR画面）を開いている間だけ**に
  している（ビューによらず10秒間隔。ペイン・画面の外では画面を開いたときと手動更新のみ。
  `hooks/use-pull-requests.ts`。#1531・#1947）。**ブランチ画面で自動更新を有効にしている間は、
  そちらの間隔でもこの取得が回る**（#1767。両方の要求が重なったときは短い方。
  [`lib/auto-refresh.ts`](../src/lib/auto-refresh.ts)の`shorterAutoRefreshInterval`）。
- **10秒間隔で回せるのは、GitHubへの取得がETagの条件付きGETを通っているから**（#1531。
  [`lib/github/conditional-request.ts`](../src/lib/github/conditional-request.ts)）。
  GitHubのREST APIは`If-None-Match`付きのリクエストが`304 Not Modified`を返したとき、
  **その分をレート制限に計上しない**。素で10秒ポーリングすると26リポジトリ×360回/時で
  インストール当たりの上限（5,000回/時）を約2倍超過し、PR一覧だけでなくIssue同期・CI状態・
  マージまで巻き添えで失敗する。通しているのはPR一覧（`fetchOpenPullRequests` /
  `fetchClosedPullRequests`）で、変化が無い間の消費は実質ゼロになる。キャッシュはプロセス内
  メモリのLRU（上限500件）で、`api-usage`と同じく単一プロセス前提。
  **CI状態（`fetchRefCiState`）は#1578でGraphQLへ移したのでこの経路を通らない。**
  条件付きGETが使えなくなるが、消費先がRESTと別枠の5,000ポイント/時になり、PR1件あたりの
  問い合わせも最大3回（check-runsのページング）から1回に減るため、RESTの枠はむしろ空く。
  **キャッシュの古さが表示に出ることはない**——毎回GitHubへ問い合わせており、本文をキャッシュから
  返すのはGitHub自身が「変わっていない」と答えたときだけ。キーはURLのみでトークンを含めないが、
  権限の無いリポジトリには304ではなく404が返るため、別インストールの内容は漏れない。
  **304は使用量（`api-usage`）にも計上しない**ので、設定画面の「GitHub API使用量」の
  `pull_request_list`は実際に消費した回数を表す。
- **CI状態は「GitHubがそのコミットのChecksとして数えるもの」だけを見る**（#1578。
  [`lib/github/check-rollup.ts`](../src/lib/github/check-rollup.ts) → `fetchRefCiState`）。
  **RESTの`/commits/{sha}/check-runs`を使ってはいけない。** あれはSHAに紐づくジョブを分け隔てなく
  返すため、`issues`・`issue_comment`・`workflow_dispatch`・`workflow_run`・`schedule`で起動した
  無人実行のワークフローまで混ざる。issue-deckの`develop`は無人実行が常時走っており、リリースPR
  （headが`develop`そのもの）のheadコミットには**58件のワークフロー実行・218件のcheck-run**が
  ぶら下がっていて、GitHubがChecksとして数えるのは`pull_request`・`push`起動の**5件・27件**
  だけだった（v3.22.0のリリースPR #1573で実測）。残りまで集約していたため、無関係な自動化の
  キャンセル1件で「CI失敗」・実行中1件で「CI実行中」になり、GitHubの画面では成功・マージ可能なのに
  issue-deckだけが失敗を出していた。GraphQLの`Commit.statusCheckRollup`はGitHubの画面が出している
  ものそのもので、この選別を自前で再現しなくてよい（起動イベントで絞る自作フィルタは、GitHub Actions
  以外のチェック——外部CIのcommit status——を落とす）。集約の規則（未完了が1つでもあれば失敗より
  優先して`pending`）は`resolveCiStateFromCheckRuns`のまま変えていない。
- **同じheadコミットで同じジョブが後から走り直していれば、古い実行は数えない**（#4070。
  `check-rollup.ts`の`dropSupersededCheckRuns`）。`statusCheckRollup`は実行ごとのcheck-runを
  全部返すため、失敗→再実行で成功した・キャンセル→後続が成功した場合に、古い失敗が残って
  「CI失敗」になる。外すのは「前の実行が終わった後に始まった再実行がある」か「キャンセル・staleで、
  同時か後に始まった同じジョブがある」ものだけで、時刻が重なる並行実行（`push`と`pull_request`）は
  どちらも残す
- **そのうえで、issue-deckが配る運用自動化のcheck-runは集約に数えない**（#1799。
  `check-rollup.ts`の`NON_CI_WORKFLOW_FILES`）。`pull_request`・`push`起動に絞っても、残るのは
  CIだけではない——ラベル付け（`issue-labels.yml`）・自動レビューと自動マージ
  （`claude-review-develop.yml`）・コンフリクト自動解消・共有知識の提案なども同じheadコミットに
  check-runを付ける。とくに`claude-review-develop.yml`は**レビューして通ったらマージする**
  ワークフローなので、`wait-for-ci`・`risk-check` → `claude-review` → `auto-merge`のいずれかが
  PRの開いている間ずっと実行中で、**自動マージされるPRは一度も「CI通過」を表示できなかった**
  （当時はCIの完了を待ってからレビューする直列構成だった。#2066でレビューはCIと並行になったが、
  `auto-merge`が終わるまでcheck-runが残る点は変わらない）。CIが終わってから詳細画面の更新ボタンを押しても「CI実行中」の
  ままで、ボタンが効いていないように見えていた（#1799。PR #1798の実測では`lint-and-build`の
  完了が13:53:49・`ci.yml`のジョブが出揃ったのが13:53:55なのに対し、`review / auto-merge`の
  完了はマージ後の13:54:27）。同じ詰まりでマージボタンが押せなかった事例は
  [multi-agent/labels.md](multi-agent/labels.md)の「`00.check-user`はレビュー完了後に付ける」にもある。
  外すのはファイル名で分かる運用自動化だけで、`ci.yml`・`deploy.yml`・`version-tag-check.yml`
  などの検査系、リポジトリ固有のワークフロー、外部CIのcommit statusはそのまま数える
  （**知らないものは数える**側へ倒し、CIを見落とさないようにする）。除いた結果が空になる場合は
  除く前をそのまま使う——CIを持たないリポジトリでCI状態が一律「不明」になり、PRが
  「実行中」ビューから出られなくなるのを避けるため。
- **CIの内訳はワークフロー名で分け、同名ジョブは1行にまとめる**（#6537。
  [`lib/ci-workflow-groups.ts`](../src/lib/ci-workflow-groups.ts)）。head commitには同じワークフローの
  `push`と`pull_request`の2本の実行が付くことがあり（公開PRのheadがdevelopの先端と同じ間など）、
  素直に並べるとジョブが2行ずつ出て進み具合の分母が倍になる。新方式の公開の点検中は、
  版上げ前に必ず失敗する`version-tag-check`を`judgeCi`と同じく合否に数えない
- **コンフリクト有無（`mergeable`）は、そのCI状態と同じ1回のGraphQLで取る**（#1742。
  `fetchPullRequestRollup` → `fetchPullRequestCiState`）。`mergeable`はRESTだとPRの単体取得でしか
  返らないため、PR一覧に出すとPR1件につき1回APIが増える——これが理由でPR一覧は長らく
  「CI通過」だけを出しており、**コンフリクトで実際には入らないPRが「入れられる」ように見えていた**。
  GraphQLの`PullRequest`は`mergeable`とheadコミットの`statusCheckRollup`を同じクエリで返すので、
  すでに消費しているCI状態の1回に相乗りさせれば消費は増えない。**PR番号を持つ経路
  （PR一覧・PR詳細・リリース進捗）はこちらを使い、番号を持たない経路（developブランチそのものの
  CI状態など）だけ`fetchRefCiState`を使う。**
  `mergeable`はGitHub側が非同期に計算するため判定中は`null`で、**`null`を「コンフリクトなし」と
  扱わない**（`ConflictBadge`も`repairKindsFor`も`false`のときだけ動く）。draftとclosedなPRでは
  そもそも取得しない（CI状態と同じ方針）。
  表示と操作は一覧・詳細・確認待ち一覧・リリース進捗・ブランチ画面で揃え、コンフリクト中は
  **「マージする」を出さずに「コンフリクトを自動解消」を出す**（`canMergeFromDeck`。押しても
  GitHubが受け付けないため）。自動解消の起動先は[multi-agent/auto-repair.md](multi-agent/auto-repair.md)。
- **Issue画面の「対応PR」も、PR画面と同じ状態を出す**（#2145）。同じPRなのに取得口が2つに
  分かれており（PR画面は`/api/pull-requests`＋`PullRequestSummary`、Issue画面は
  `/api/issues/pull-requests`＋`IssuePullRequest`）、**PR側へ状態を足してもIssue側は
  置いていかれる**。実際、PR画面が「コンフリクトあり」「コンフリクトを自動解消中」を出している
  PRで、Issue画面には「CI通過」しか出ず、押しても入らないマージボタンが並んでいた。
  Issue側もコンフリクト有無（`mergeable`）と修復状況（`repairRun`）を返し、バッジは
  `pull-request-badges.tsx`の同じコンポーネント（`ConflictBadge`・`RepairRunBadge`）を使う。
  **文言も揃える**——CI状態の言い回しがIssue側だけ「CI成功」だった。
  消費は増えない: `mergeable`は上のとおりCI状態と同じGraphQLに相乗りし（1件ずつの
  `fetchRefCheckState`をやめ、`fetchPullRequestCiStates`のまとめ取りにしたので**むしろ減る**）、
  `repairRun`はGitHubではなくDBを1回引くだけ。
- **CI状態の呼び名と見た目を持つのは`CiStateBadge`の1か所だけ**（#2150。
  [`components/dashboard/pull-request-badges.tsx`](../src/components/dashboard/pull-request-badges.tsx)）。
  以前は同じラベル表と同じピルがPR画面・Issue画面（`pull-request-ci-status.tsx`）・リリース進捗
  （`release-progress.tsx`）の3ファイルに複製されており、#2145で文言を「CI通過」へ揃えた後も
  複製そのものは残っていた（揃える前はIssue画面だけ「CI成功」だった）。Issue画面が持つ型は
  `PullRequestCiStatus`でPR画面の`CiState`と違うため、`PullRequestCiStatusBadge`は
  **型を戻して`CiStateBadge`へ渡すだけの薄い層**にしてある。状態や文言を足すときはここだけを触る。
- **「Claudeがレビューし終えたか」はCI状態とも判定全体とも別の軸として持つ**（#2150。
  `check-rollup.ts`の`toAiReview`→ `MergeJudgement.aiReview`、画面は
  `pull-request-badges.tsx`の`AiReviewBadge`）。判定ワークフローのcheck-runはCI状態の集約から
  外してあり（#1799）、判定全体（`mergeJudgement.state`）が`settled`になるのは`auto-merge`まで
  終わってから。そのため**CIが通った後にレビューだけが動いている窓**と、**差分が小さくて
  レビューが走らなかったPR**が、どちらも画面では「何も出ていない」になっていた。
  `claude-review`ジョブのcheck-runだけを見て、完了（`success`）・省略（`skipped`。
  `risk-check`の`needs-review`が偽）・失敗の3つに分けて出す。**実行中は出さない**——その
  言い回しは`MergeJudgementBadge`の「Claudeがレビュー中」が持っており、両方出すと同じことを
  2回言うことになる。**肩代わりジョブ（`claude-review-fallback`）は数えない**（`00.check-user`を
  付けるだけでレビューをやり直さないため）。取得は既存のGraphQLの応答から読むだけで、
  **GitHub APIの消費は増えない**。
- **PR一覧の状態表示は、出るものだけを並べるバッジ列ではなく場所を固定した3枠にする**（#2942。
  判定は[`lib/pull-request-status-rail.ts`](../src/lib/pull-request-status-rail.ts)の
  `buildPullRequestStatusRail`、描画は
  [`components/dashboard/pull-request-status-rail.tsx`](../src/components/dashboard/pull-request-status-rail.tsx)）。
  一覧は長らく「出るものだけ」（CI状態・判定中・コンフリクト・Auto-merge有効・ユーザーの
  マージが必要）を`flex-wrap`で横に並べており、**行ごとにバッジの数も並び順も変わるため縦に
  読み比べられなかった**。さらに`AiReviewBadge`（上のClaudeのレビュー）は一覧に描いておらず、
  **「Claudeの調査が成功したか・失敗したか・そもそも走らないのか」は詳細を開くまで分からない**
  （出ていたのは`MergeJudgementBadge`の「Claudeがレビュー中」だけ）。枠を
  **CI → Claudeのレビュー → マージ**の3つに固定すれば、真ん中の列を縦に見るだけで拾える。
  - **枠は常に3つ返す。** 段そのものが無いPR（レビューのcheck-runが1件も無いリポジトリ・
    リリースPR・起動前）は破線の輪郭と「—」で場所だけ空ける。**空にすると列がずれ、実線に
    すると「まだ来ていない」（`pending`）と区別が付かない。**
  - **状態と文言は新しく作らない。** 材料はIssue詳細の内訳
    （[`lib/issue-pull-request-progress.ts`](../src/lib/issue-pull-request-progress.ts)の
    `buildIssuePullRequestProgress`。#2816）をそのまま通し、PR一覧にしか無い事情
    （ドラフト・コンフリクト・判定中・Auto-merge・ユーザーのマージ待ち）だけをマージの枠へ
    重ねる。判定を2通り書くと、#2145・#2150で起きたように同じ状態が画面ごとに違う名前で出る。
  - **狭い場所へ出すための短縮版は`IssuePullRequestStep.shortLabel`が持ち、文言そのものは
    `lib/pull-request-list.ts`の`AI_REVIEW_SHORT_LABEL`（`AI_REVIEW_SETTLED_LABEL`の隣）に置く。**
    `REPAIR_KIND_RUNNING_LABEL`と`REPAIR_KIND_RUNNING_SHORT_LABEL`が同じ場所に並んでいるのと
    同じ形で、**長短を離すと片方だけ直された状態に気付けない**。あわせて
    `issue-pull-request-progress.ts`にあった`AI_REVIEW_SETTLED_LABEL`の写し（3語）も消し、
    `AI_REVIEW_STEP_LABEL`はそこから組み立てるようにした。**コンポーネント側で文字列を切らない。**
  - **幅は枠ごとの`minmax()`ではなくグリッド全体の`max-w`で決め、狭いときは2行に折る。**
    枠ごとに下限を置くと3枠が別々に縮み、行によって列の位置がずれる。**横幅がいちばん厳しいのは
    スマホではなくPCのカラム**（#2516。上の「一覧の行で横幅がいちばん厳しいのはPC・iPad」）で、
    PR一覧ペインは最小320px（行の余白を引いて実効284px）、確認待ちのマージ待ちカードは
    Issue一覧カラムの最小280pxの中なので実効230px前後しかない。そこへ3枠を並べると1枠に
    3〜4文字しか入らず「レビュー完了」が「レビ…」になる。**2行に折っても同じ一覧の中では全行が
    同時に折れる**ので、列の位置は揃ったまま。
  - **切り替えはコンテナクエリ（`@container` + `@min-[20rem]:grid-cols-3`）で、レール自身が
    コンテナを持つ。** ビューポート幅のブレークポイントは使えない——PCでもPRペインだけが
    狭いことがあり、画面の広さでは枠の広さを決められない。**置く側は何も渡さなくてよい**
    （渡す形にすると、新しい置き場所で指定を忘れたときだけ崩れる）。
  - **自動修復（`RepairRunBadge`）だけはレールの外に残す。** 経過時間を数え直す生きたバッジで、
    めったに出ないものを固定の枠に居座らせると3枠のどれかを常に空けることになる。
  - **「ユーザーの確認待ち」のマージ待ちカードにも同じレールを出す**（`merge-pending-pull-requests.tsx`）。
    ただしカード全体が`<button>`なので`linkable={false}`を渡す——`<button>`の中に`<a>`を置くのは
    HTMLとして不正で、押したときの当たり判定も読み上げも壊れる（レールの外枠を`<div>`ではなく
    `<span>`にしているのも同じ理由）。
  - **PR詳細（`pull-request-detail.tsx`）は#4427で「主操作と6チェック」中心に組み直した**（下の「PR一覧・通常PR詳細の情報階層」）。
- **対応PRのポーリングを止める条件は「CI実行中か」だけにしない**（#2145・#2915。
  [`lib/issue-pull-requests.ts`](../src/lib/issue-pull-requests.ts)の
  `issuePullRequestPollIntervalMs`が間隔を決め、
  [`hooks/use-issue-pull-requests.ts`](../src/hooks/use-issue-pull-requests.ts)が回す）。
  コンフリクトの自動解消と自動マージ可否の判定は**CIが通過したまま**動くため、CI実行中だけを
  見て止めると、解消が終わってもバッジが「自動解消中」で固まり、マージボタンも出てこない
  （Issueを開き直すまで気付けない）。**CIが確定した後にまだ動くものがあるか**で判断する。
  - **コンフリクト（`mergeable === false`）も「まだ動くもの」に数える**（#2915）。
    数えていなかった頃は、CIもレビューも終わったコンフリクト中のPRで取り直しが止まり、
    裏で解消されても「コンフリクトあり」の赤いピルがIssueを開き直すまで残っていた。
    **修復run（`repairRun`）では代用できない**——行が立つのはissue-deckから起動した経路
    （画面のボタン・コンフリクト巡回）だけで、`claude-conflict-resolve.yml`がGitHub側の
    イベントで自分から動いたときはDBに何も残らない。
  - **ただし間隔は2段に分ける**（#2915）。CI・判定・自動修復は数分で確定するので20秒、
    コンフリクトだけが理由のときは1分。**回数・時間での打ち切りは置かない**——諦めた後に
    解消されると、直そうとしている「消えない表示」がそのまま戻ってくるため。
  - **「コンフリクトあり」が出るのはIssue詳細だけではない**（#2915）。Issue一覧の行の添え字
    （[`lib/issue-pull-request-progress.ts`](../src/lib/issue-pull-request-progress.ts)）・
    確認待ちのマージ待ちカード・Issueから重ねて開くPR詳細（#2149）は、材料が
    [`hooks/use-pull-requests.ts`](../src/hooks/use-pull-requests.ts)のPR一覧のほうにある。
    そこにも**コンフリクトが残っている間だけ有効になる間隔**（`conflictAutoRefreshIntervalMs`）を
    渡している。条件を「画面を開いているか」（呼び出し側）と「コンフリクトが残っているか」
    （取得結果）に割っているのは、片方だけでは決められないため。どちらかが欠ければ回さない。
- **左メニューにPRの件数を出すため、PRペインを開いていなくてもダッシュボードのマウント時に
  1回だけ取得する**（#1389）。件数は
  [`lib/pull-request-list.ts`](../src/lib/pull-request-list.ts)の`computePullRequestNavCounts`が
  数え、渡すのは一覧と同じ母集団（マージ済みとして先に反映したPRとリポジトリ絞り込みを適用し、
  状態別ビューは適用する前）にする。取得前は0ではなく件数そのものを出さない。
  **どのビューもopenなPRしか出さなくなったため（#1613）、PR一覧の`scope`は`open`に固定**で、
  `all`を要求するのは「ブランチとPRの流れ」を開いている間だけ（マージ済みPRとブランチの
  突き合わせに要る）。**一度`all`まで広げた母集団はペインを離れても狭めない**（`open`は`all`の
  部分集合なので、狭める向きで取り直すのは消費にしかならない）。
- **画面からマージしたPRは、取得を待たず「マージ済み」として反映する。伏せない**（#1756。
  [`lib/pull-request-list.ts`](../src/lib/pull-request-list.ts)の`applyOptimisticMerges`）。
  マージの成否は押した時点で確定しているのに、それが画面へ届くのは次のPR取得が返ってからで、
  そのあいだ「マージ待ち」のまま残る。**この数秒がもう一度押せると2回目のマージ要求が飛ぶ**
  （GitHubは405で弾き、画面にはエラーだけが残る）。以前は一覧から伏せていたが、伏せるのは
  PR一覧にとってしか正しくない——`IssueDeckShell`の同じ取得結果（`visiblePullRequests`と
  `crossRepositoryPullRequests`）をブランチ画面がレーンの組み立てに使っているため、
  PRが消えるとレーンが「PR未作成」に化けていた。
  マージ済みへ差し替えれば、PR一覧・件数からは今までどおり消え（openだけを通すため）、
  ブランチ画面のレーンは次のリリースの束へ移り、`canMergeFromDeck`がfalseになってボタンも消える。
  **寿命は「次の取得が返るまで」**で、マージできていなければ取得結果にopenのまま現れて元に戻る。
- **ブランチ画面のマージボタンは「ユーザーがマージするしかないPR」にだけ出す**（#1548・#1756。
  `branch-flow-view.tsx`）。判定はPR一覧と同じ`requiresUserMerge`＋`canMergeFromDeck`で、
  待てば自動で入るPR（Auto-merge有効・自動マージ対象）には出さない——押す必要が無いものまで
  押させることになるため。**リリースの束の見出しはPRの行とは別にボタンを持つ**ので、
  その下のPR行には`onMerged`を渡さない（渡すと同じPRのボタンが2つ出る）。
- **スマホのIssue一覧で絞り込みを操作する行は、画面の上ではなく下端（フッタータブのすぐ上）に
  置く**（#1645。[`mobile/mobile-issue-list-screen.tsx`](../src/components/dashboard/mobile/mobile-issue-list-screen.tsx)）。
  元は上部の横スクロールタブだったが、片手で持つと親指が届かず、押して開くシートは下から出るため
  視線と指が上下に往復していた。**現在のビューはボタン1つに畳み**、押すと
  [`mobile-issue-view-sheet.tsx`](../src/components/dashboard/mobile/mobile-issue-view-sheet.tsx)が
  全ビューを縦に並べる（横スクロールでは画面に2つ強しか映らなかった）。表示中のビュー名は
  ヘッダーの件数行にも出し、スクロール中でも何を見ているか確かめられるようにする。
  **ただしIssue以外も並ぶビューでは、見出し（1行目）そのものをビュー名にする**（#2081。判定は
  [`lib/nav-views.ts`](../src/lib/nav-views.ts)の`navViewIsUserActionList`＝「ユーザーの確認待ち」・
  「ユーザーの作業待ち」）。確認待ちにはユーザーのマージを待つPull Requestが混ざり、作業待ちに
  並ぶのは開発のIssueではなく人が実行する手順なので、見出しが「Issue」だと並んでいるものと
  食い違う。**判定はビューの性質としてここに持つ**——画面側で書くと片方だけ直され続ける
  （`ignoresIssueFilters`と同じ理由）。見出しをビュー名にしたぶん件数行からはビュー名が落ちる
  （`MobileIssueListScreen`が見出しと同じ言葉を重ねない）。リポジトリ別一覧は見出しが
  リポジトリ名のままなので、件数行のビュー名も今までどおり出る。
  一覧に出すビューはPCの左メニュー（`sidebarIssueNavViews`）と揃える。外しているのは
  「直近本番に反映した」だけで（「本番反映待ち」は左メニューへ戻した#1743にあわせてこちらにも出す）、
  **既存のURLからはそのビューでも開かれうる**ため、現在のビューが一覧に無いときだけ末尾へ足す
  （足さないと選択中の表示もスワイプ移動先も失われる）。絞り込みが効いているかは色と件数バッジで示し、数えるのは件数を減らす条件だけ
  （[`lib/issue-filter-summary.ts`](../src/lib/issue-filter-summary.ts)）。並び順・グルーピングは
  同じシートにあっても数えない。
- **スマホのPR一覧のビュー切り替えも、Issue一覧と同じ「下端の行＋左右スワイプ」にそろえる**
  （#1691。[`mobile/mobile-pull-requests-screen.tsx`](../src/components/dashboard/mobile/mobile-pull-requests-screen.tsx)）。
  元はヘッダー下の横スクロールタブで、同じ操作なのに画面ごとに置き場所が違っていた。
  ビュー選択のボトムシートはIssueと共通の
  [`mobile/mobile-view-sheet.tsx`](../src/components/dashboard/mobile/mobile-view-sheet.tsx)で、
  Issue側（`mobile-issue-view-sheet.tsx`）はアイコン・件数・強調するビューを渡すだけの包み。
  スワイプは`use-swipe-filter-view`をIssue一覧と同じ形で使い、隣のビューは
  [`lib/pull-request-views.ts`](../src/lib/pull-request-views.ts)の`getAdjacentPullRequestViewId`が決める。
  **一覧本体だけをスワイプに追従させる**ため、`PullRequestList`はスクロール領域だけに掛かる
  `listStyle`と下端に固定する`footer`を受け取る（ヘッダーごと動かすと、ヘッダーを持たないIssue一覧と
  見え方がずれる）。**縦の引っ張りは`listStyle`と別の要素へ掛ける**（#1947）——同じ要素へ両方の
  transformを書くと、ビュー切り替えの追従と引っ張りの追従が互いを打ち消す。
  **ヘッダーに「更新」ボタンは置かない**（#1947。PC・スマホとも）——スマホは下へ引っ張って更新でき、
  PR画面を開いている間はどのビューでも10秒間隔で自動更新するため、Issue一覧のヘッダーと同じ形に
  そろえた。**唯一の例外が「ユーザーの確認待ち」の先頭に固定したPRの節**（`MergePendingPullRequests`。
  #2175）で、そこには「更新」を置く——この決定の前提だった「PR画面を開いている間は10秒間隔で
  自動更新」が確認待ちでは成り立たず（`usePullRequests`へ間隔を渡すのはPR画面とブランチ画面だけ）、
  指で引けないPCには更新の手段が1つも無かったため。**PR画面のヘッダーへ広げないこと**——
  そちらは自動更新も引っ張りも効いており、外した理由がそのまま残っている。**引っ張って更新が呼ぶのは`usePullRequests`の`refreshFromPull`**——`refresh`は取得
  effectを張り直すため引っ張った直後に一覧が「読み込み中...」へ戻り、`refreshInBackground`は
  自動更新と重なると何もせず返る（空振り）うえ失敗も画面に出ない。更新ボタンを外した以上、
  引っ張った結果が嘘にならないよう、**飛んでいる取得があればその完了を待ち、失敗は`error`に
  出す**口を別に用意している。
  **ヘッダーの見出しはビュー名のまま**（「実行中のプルリクエスト」）で下端の行と重なるが、これは
  Issue一覧が見出しの行にもビュー名を出しているのと同じ意図——上は「いま何を見ているか」を
  スクロール中に見上げて確かめるためのもので、下は操作。**件数は`number | null`で、`null`は
  未取得を意味する**ので、行・ドット・シートのいずれでも`null`のときは数を出さない
  （0を出すと「PRが無い」と読めてしまう。`lib/pull-request-list.ts`）。
  **戻るスワイプは`origin === "home"`のときだけ**有効にする——PR一覧は経路によらず`onBack`が
  渡ってくるので、Issue一覧のように`onBack`の有無で分けるとタブから開いたときもホームへ抜ける。
- **スマホのフッターは「ホーム／公開／リリース履歴／リモート」の4タブ（中央の「+」は別。#5990）で、タブのidは`mscreen`の
  値そのもの**（#1436・#1638・#2631・#2724・#2811・#6249）。
  **「リモート」（`mscreen=remote-sessions`）は#6249で、#2631からあった「AI使用量」と入れ替えた。**
  AI使用量（`mscreen=usage`）はヘッダーの使用量メーターから開くドリルダウンになり、戻るボタンを持ち、
  点灯するのは「ホーム」。メーターは使用量の取得が未設定だと出ないので、その場合の入口はURLだけになる。
  リモートセッションはホームの「リモートセッション」タイルからも開ける（ホーム画面は変えていない）。
  **「リリース」（`mscreen=release-history`）は#2811で3枠目に足した。** リリース履歴は#2726では
  ホームのメニューからのドリルダウンだったが、かつてのAI使用量タブ（#2631）と同じ理由——スマホで見たい
  ものが1段掘らないと開けない——でタブへ昇格させた。置き場所を「ブランチ」の隣にしてあるのは、
  マージ待ち→本番へ出た結果、というリリース周りの導線を隣り合わせにするため。
  **あわせてホームのメニューの行は外す**（同じ画面への入口を2か所に持たない）。
  **Issue・Pull Requestに関わる画面はどれもフッターから外し、ホームからのドリルダウンにした。**
  全リポジトリ横断のIssue一覧（`mscreen=issues`）が#1690から、リポジトリ一覧（`mscreen=repos`。
  かつての「Issue」タブ。idが`repos`なのは`mscreen`の値だから）とPR一覧（`mscreen=pull-requests`）が
  #2724から。押す頻度が低いわりに、5枠で1枠78pxまで詰まっていた。**どの画面でも点灯するのは
  「ホーム」**（判定は[`lib/mobile-nav-tab.ts`](../src/lib/mobile-nav-tab.ts)）。設定・確認環境と
  同じ`null`（どのタブも点灯させない）にはしない——いま自分がどの枝にいるのかが画面から消える。
  **入口はホームのメニューに1か所ずつ置く**（[`mobile/mobile-home-screen.tsx`](../src/components/dashboard/mobile/mobile-home-screen.tsx)）。
  「Issue」の節の末尾に「リポジトリ」の行、「Pull Request」の節に状態別ビューの行。
  **「リポジトリ」の行を消さない**——お気に入りリポジトリの枠はお気に入りだけの一覧で、1件も
  無ければ枠ごと出ないため、消すと非お気に入りのリポジトリはURLを直に打つしか開けなくなる。
  横断Issue一覧には**#1951で足したもう1つの入口**（リポジトリ一覧の検索窓の直下）もあり、
  どちらから来たかは`mfrom`＝`MobileIssuesOrigin`（`tab` / `home` / `repos`）が持つ。
  **これは戻り先（`goBack`のフォールバック）と戻る導線の有無を決める**（点灯するタブは
  #2724以降どれも「ホーム」なので、この値では変わらない）。**`home`と`repos`をまとめない**
  ——まとめると、リポジトリ一覧から開いたのにホームへ戻る。
  行に出す件数は`navCounts.all`をそのまま渡す（左メニュー・ホームと同じ数え方。
  #2279以降は**非表示リポジトリのIssueを含まない**——遷移先の横断Issue一覧も同じ集合なので、
  ここで数え直さない限り件数と中身はずれない）。
  **2枠目は#1638で「設定」から「ブランチ」へ入れ替えた。** ブランチは日常的に開くのにホームから
  1段掘る必要があり（#1455）、設定は毎日押すものではない。設定はホームのヘッダー右上
  （`mobile-home-screen.tsx`の歯車→`selectSettings`）へ移した。歯車はその後、他の画面のヘッダー
  にも`MobileSettingsButton`で出したが、**Issue詳細には置かない**（#6374）。`mscreen=settings`のURLはそのまま
  生きており、その画面では`resolveBottomNavTab`が`null`を返して**どのタブも点灯させない**。
  **フッターから外した画面には戻るボタンを置く**（設定・確認環境・リポジトリ一覧）。逆にタブへ
  昇格させた画面では外す——タブから直接開く画面には戻り先が無い。
- **「ブランチ」タブのアイコンには反映待ちの件数を重ねる**（#2055。
  [`lib/release-merge-pending.ts`](../src/lib/release-merge-pending.ts)）。
  数えるのは**PRの本数**で、developへ（バージョンバンプPR `release/v…`）と
  mainへ（リリースPR `develop`）のマージ待ちの合計。**Issueの件数ではない**——進捗Statusの
  `Develop`・`Release`を数える「本番反映待ち」（左メニュー・ホームのカード）とは母集団が違う。
  **出すのは合計だけで、内訳は`title`・`aria-label`に入れる。** 1タブに内訳2つを並べると
  フッターを56px→68pxへ伸ばすことになる。
  材料は`NotificationProvider`が持つ`releaseStatuses`（`releaseMergePending`として配る）で、
  **新しく`useRepositoryReleaseStatuses`を呼ばない**——呼ぶと
  `/api/repositories/release-pending-merges`のポーリングが2本走る（#1772）。
  したがって**CI実行中のPRと、自動マージ可否の判定中のPRは数えない**（`pendingMerge`が
  CIの確定後、かつ判定の完了後にしか埋まらないため。#1433・#2326）。通知ベル・リポジトリ
  一覧のバッジ・ブランチ画面と同じ判定で、ここだけ基準を変えると同じ状態が
  場所によって別の数になる。**未取得（`null`）と0件は区別する**——未取得のうちは何も出さない
  （0を出すと「待っているものが無い」と読めてしまう）。バッジの見た目は
  ベルと同じ`NotificationBadge`を使い回す。
  フッターは`NotificationProvider`の内側にあり、Providerを描く`issue-deck-shell.tsx`は
  その親でフックを呼べないため、**件数はpropで配らず`MobileBottomNav`が自分で読む**。
  描画だけの`MobileBottomNavView`を別に出してあるのは、Providerを立てずに件数を渡して
  試験するため。
- **スマホのPR一覧は、押したビューでそのまま開く**（#2724）。フッターの「PR」タブが持っていた
  既定ビュー（`PULL_REQUEST_TAB_DEFAULT_VIEW`。#1436で`in-progress`、#2176で`completed`）は
  タブごと無くなった。**`DEFAULT_PULL_REQUEST_VIEW`（`all`）はこれとは別物で、変えていない**——
  画面内リンクからマージ済みPRを直接開く経路（#1260）のための既定で、`in-progress`にすると
  開いたPRが一覧の母集団から外れる。画面内のタブでのビュー切り替えはIssue一覧のタブと
  同じく履歴を積まない（`selectPullRequestView`）。
- **PRの状態別ビューは3つで、左メニューにも3つとも出す**（#1312・#1613・#2120）。ビュー定義は[`lib/pull-request-views.ts`](../src/lib/pull-request-views.ts)、判定は
  [`lib/pull-request-list.ts`](../src/lib/pull-request-list.ts)の`filterPullRequestsByView`。
  **どのビューもopenなPRだけを出す。**「実行中」（CI待ち・ドラフト・CI状態不明・CI通過後の
  自動マージ可否の判定中）と「マージ待ち」（CIがsuccessで判定も完了・またはCIがfailure）は
  **同じopen取得の結果をクライアント側で絞るだけ**なので、切り替えてもGitHub APIを叩き直さない。
  **CI通過後の判定中（`isMergeJudgementPending`）を「実行中」側へ入れているのは#2283。**
  判定ワークフローのcheck-runはCI状態の集約から外してある（#1799）ため、Claudeがレビューして
  いる最中でも`ciState`は`success`になり「マージ待ち」に並んでいたが、判定中は画面のマージボタン
  自体が無効（#1968）で押せる操作が無い。**通知ベルのPR区分も同じ母集団を使うため、判定中のPRは
  一覧からも件数バッジからも同時に外れる。**
  **CI失敗だけは判定中でも「マージ待ち」に残す**（#2283）。判定はCIと並行に走り`wait-for-ci`は
  CIのconclusionを見ずに抜ける（#2066）ので、**CIが落ちた後も判定が終わるまでの数分は`pending`の
  まま**になる。ここで外すとベルの赤い「チェック失敗」がその窓だけ消える。判定の結果によらず
  CIが落ちたPRは人が直すしかなく、`isMergeWaitingForChecks`が「待っても解消しないもの」として
  CI失敗を外さないのと同じ扱い。この2つでopenなPRを二分するため、件数の和は「すべてのPR」に一致する。
  **「マージ待ち」は#1613で左メニューから外し、#2120で戻した**（当時の表示名は「完了したPR」。
  ビューidは`completed`のままなので`prview=completed`のURLは一貫して生きている）。
  **件数にオレンジの丸（`NavCount`の`emphasis="attention"`）を点けるのは「マージ待ち」だけ、
  それも人が手を動かすまで進まないPRが残っているとき**（#2334。
  [`lib/merge-pending-attention.ts`](../src/lib/merge-pending-attention.ts)）。
  - **数字は`completed`の総数、丸は`actionRequired`**（「ブランチ」の行と同じ形。上の#2167の項）。
    丸から外すのは**放っておけば片付く2つ**——Auto-merge有効でCI成功（`isAutoMergingPullRequest`。
    GitHubが入れる）と、CI失敗の自動修復中（#2072。エージェントが直しにいっている）。
    **develop向けPRはAuto-mergeが通常の経路**（`claude-review-develop.yml`が自動マージ可と
    判定したら`gh pr merge --auto`）なので、外さないと「マージ待ち」の丸がほぼ常時点いたままになる。
    **修復が走っていないCI失敗は外さない**——待っても解消せず人が直すしかない。
  - **除外の条件は通知ベルと同じ関数を使う**（`lib/notifications.ts`の
    `buildPullRequestNotifications`が元から同じ除外をしていた）。2か所に書くと、片方だけ
    直された時点でベルとメニューの合図が食い違う。
  - **「すべてのPR」（実行中を含む在庫の数）と「実行中」（人が何もしなくても進む）は点けない。**
    0件・未取得でも点けない。
  - **判定（`isPullRequestViewAttention`）は`lib`の関数1つに置き、画面側に書かない**——PCの
    左メニュー・スマホのホーム・スマホのビュー選択シートの3か所に同じ条件が散ると、片方だけ
    直された時点でPCとスマホで意味が食い違う。件数を数えるのは`IssueDeckShell`が1回だけで、
    母集団（`visiblePullRequests`）はメニューの件数とそろえる。
  - **数字と丸で意味が違うぶんは行の吹き出しで補う**（`describeMergePendingAttention`。
    `3件: 要操作1件・自動マージ待ち2件`）。「質問」（#2070）・「ブランチ」（#2167）と同じ形。
  - **対応Issueを持たないリリースPRは「ユーザーの確認待ち」でも数えられるので丸が2行に点くが、
    母集団が別**（あちらはCIの結果を見ず、Auto-merge有効なPRを外す。上の#1613の項）で、
    どちらから入ってもマージ画面へ着く。
  **10秒ごとの自動更新（`PULL_REQUEST_POLL_INTERVAL_MS`）は、元は「マージ待ち」
  ビューだけだったが、PR画面を開いている間はどのビューでも回すようにした**（#1531・#1947）。
  歯止めは「画面を開いている間だけ」「裏に回ったタブでは取りに行かない」の2つで、Issue一覧の
  ポーリングと同じ間隔・同じ止め方にそろえてある。**ただし1巡のコストは「消費0」ではない。**
  「リポジトリ数のREST（ETagの条件付きGETを通すので変化が無い間は304＝消費0）＋ draft以外の
  open PR数のGraphQL（`fetchPullRequestCiState`。条件付きGETが効かず毎回消費する）」で、
  10秒間隔なら毎時「360 × draft以外のopen PR数」ポイント（上限5,000ポイント/時）。共有
  ワークフローのタグ配布のようにPRが10件を超えて並ぶ局面で画面を開き続けると上限に触れうるので、
  **PR1件ごとのGraphQLを1回へまとめる改善を#1962として分けてある。**
  **値が同じでもIssue一覧のポーリング（`lib/auto-refresh.ts`の`ISSUE_POLL_INTERVAL_MS`）とは定数を
  分ける**——あちらは`GET /api/issues`（DBの読み取りだけ）で、`lib/auto-refresh.ts`冒頭の
  「1回の取得コストが重い画面ほど間隔を長くする」に従って片方だけ見直せるようにしておく。
  並び順は「すべてのPR」だけ更新が新しい順で、
  他は作成が古い順＝滞留が長い順。
  マージ済みPRを一覧で振り返りたくなった時点で、キャッシュ層の追加とあわせて再検討する
  （いまはIssue・ブランチ画面のリンクから個別に開く。#1260）。
- **「ユーザーのマージが必要です」の判定は
  [`lib/pull-request-list.ts`](../src/lib/pull-request-list.ts)の`requiresUserMerge`だけを通す**
  （#1469）。develop向けPRを「自動マージしてよい」「ユーザーのマージが必要」のどちらかへ確定
  させるのは`claude-review-develop.yml`と、その経路を持たないリポジトリ向けの保険
  （`reusable-issue-labels.yml`の`develop-pr-opened`。#1470）で、**どちらも結論をPRではなく
  対応Issueの`00.check-user`として書く**。PR一覧・PR詳細はGitHub APIからPRを取るだけでは
  これを知れないため、[`lib/pull-request-check-user.ts`](../src/lib/pull-request-check-user.ts)が
  IssueのDBキャッシュを1クエリ引いて`PullRequestSummary.linkedIssueCheckUser`へ合流させる
  （**GitHub APIの消費は増えない**）。develop→mainのリリースPRは`kind`だけで常に対象、
  バージョンバンプPRはAuto-mergeで入るため対象外。理由別のラベル（`01.check-merge`。
  [multi-agent/labels.md](multi-agent/labels.md)）が入ったら、差し替えるのはこの関数の中だけ。
- **PRの本文・コメント（`/api/pull-requests/detail`）も同じくキャッシュせず、PRを選んだ・
  画面内のリンクからPRを開いたときだけ取得する。** 会話コメント・レビュー・レビューコメントの
  3エンドポイントを
  [`lib/github/pull-request-events.ts`](../src/lib/github/pull-request-events.ts) が1本の時系列へ
  統合する。こちらも自動ポーリングは無い（`hooks/use-pull-request-detail.ts`）。
  ヘッダー表示用の`summary`（タイトル・ブランチ・状態・CI状態）もあわせて返す。
  **「実行中」「マージ待ち」ビューの一覧はopenのPRしか持たないのに、画面内のリンクからはマージ済み・
  クローズ済みのPRも開けるため**（#1260）、一覧の項目が無い経路でもヘッダーを描けるようにしている。
  一覧・詳細の両方が[`lib/github/pull-request-summary.ts`](../src/lib/github/pull-request-summary.ts)
  の`toPullRequestSummary`で同じ形に揃える。
  **両方あるときは`fetchedAt`が新しい方を使う**（#1578。`issue-deck-shell.tsx`の
  `selectedPullRequest`）。一覧を無条件に優先していたころは、詳細ヘッダーの更新ボタンが
  詳細しか取り直さない（一覧はPR画面を開いている間しか自動更新されない）ため、
  CIが通った後に更新を押しても一覧を開いた時点の「CI失敗」バッジと「CI失敗を自動修正」ボタンが
  残り続けていた。
  **そのPRが本番へ出たかは、「マージ済み」の隣のバッジで出す**（#1814。`DeployStatusBadge`）。
  判定の材料も結論もブランチ画面と同じで、
  [`lib/pull-request-deploy.ts`](../src/lib/pull-request-deploy.ts)の
  `resolvePullRequestDeployStatus`が「作業PRのマージ時刻より後、最初にmainへ入ったPRがその変更を
  運んだ」（#1455と同じ前提）で運び手を決め、デプロイの成否は`resolveDeployState`（#1579）を
  そのまま通す。**2か所で違う結論を出さないよう、判定を写さずこの関数から呼ぶ。**
  取得は専用の`GET /api/pull-requests/deploy-status`（PR単体・mainへのクローズ済みPR一覧・
  `deploy.yml`の最新run）で、**マージ済みのPRを開いたときだけ**呼ぶ。詳細APIへ相乗りさせないのは、
  デプロイ中の取り直し（`hooks/use-pull-request-deploy-status.ts`。デプロイ待ち・実行中だけ30秒ごと）の
  たびに本文・コメント・レビューまで取り直さないため。**判定できないときは何も出さない**——
  `deploy.yml`が無いリポジトリ、取得した30件より古いリリースしか関係しないPR、15分待っても実行が
  現れないリポジトリでは、「未反映」と言い切らずバッジごと消す（ブランチ画面と同じ方針）。
  スマホのPR詳細は同じ`PullRequestDetail`を使うため、**片方の画面にだけ出す実装にしない**。
- **リリースPRの「コードレビューの検証結果」は、PR本文を読み直して出す**（#2448。
  [`lib/github/release-verification.ts`](../src/lib/github/release-verification.ts)・
  [`verification-summary-panel.tsx`](../src/components/dashboard/verification-summary-panel.tsx)）。
  **取得は増えない**——判定はdevelop向けPRの本文へ`## 検証結果`として残り
  （`reusable-claude-review-develop.yml`）、リリースPRを作るときに対象issueぶん集められている
  （`reusable-release-develop-to-main.yml`）ので、画面は詳細APIが既に返している`body`を
  parseするだけ。**同じ表は本文にもそのまま出る**が、mainへ出すかを決める人が最初に知りたい
  「何件のうち何件が問題なしか」へ辿り着くのに本文をスクロールさせないため、本文より前に
  内訳の帯を置いている（自動マージされなかった理由を本文と別に出しているのと同じ考え方）。
  見出しを持たないPRではparseがnullを返し、何も出ない。書式は3つのワークフロー・プロンプトと
  またがる契約で、`scripts/check-review-verdict-marker.sh`がCIで突き合わせる
  （[docs/multi-agent/release.md](multi-agent/release.md)「「何がどこまで検証されたか」を
  リリースPRに載せる」）。
  **「要修正」「要確認」の行には「修正をIssueにする」ボタンを出す**（#2838。
  `buildReleaseVerificationFixIssueDraft`）。ここに載る行の対応PRは必ずdevelopへマージ済みで、
  このリポジトリは`delete_branch_on_merge=true`のため`issue-<番号>`ブランチも既に削除済み。
  対象issueへ直接`@claude`コメントを送っても無人実行（`reusable-issue-dispatch.yml`）は
  `mode=additional`（既存ブランチへの追加コミット）にはならず、`mode=implement`として元Issue
  本文から実装し直してしまう（レビュー指摘の修正としては成立しない）。代わりに、リポジトリ
  全体のコードレビュー（`buildCodeReviewFindingIssueDraft`）と同じ立場で、指摘内容を差し込んだ
  新規Issue作成ダイアログを開くだけにしてある（**ここでは起票しない**。立てるかは読んだ人が
  決める。ダイアログの「作成+実装開始」で起票の先まで一続きに進められる）。
  同じ指摘の二重起票防止（`buildCodeReviewFindingIssueIndex`相当の索引）は持たせていない。
  **起票した修正Issueが次のリリースに入ると、元PRの行は「✅ #<修正Issue> で修正済み」になる**
  （#3634）。元PRの本文の`## 検証結果`はマージ済みで書き換わらないため、リリースの
  ワークフローが対象issueの本文の`対応PR: #<番号>`（この下書き）・`対象PR: #<番号>`
  （PR詳細の「修正Issueを起案」）を読み、同じリリースに修正Issueがある場合だけ行を差し替える。
  画面側の変更は無く、判定は`ok`として数える（マージ確認で止めない）。すでに作られたリリースPRには
  効かず、「修正を入れて作り直す」で作り直した時点から反映される。
- **マージ確認ダイアログは、押す直前にそのPRのレビュー判定を出す**（#2843。
  [`pull-request-merge-review.tsx`](../src/components/dashboard/pull-request-merge-review.tsx)・
  [`lib/github/pull-request-review-verdict.ts`](../src/lib/github/pull-request-review-verdict.ts)）。
  **判定はPR本文に文字として残っており、一覧・詳細のどちらの経路も本文を既に受け取っている**
  （`GithubApiOpenPullRequest.body`）ので、読み取りは`toPullRequestSummary`で済ませ、画面へは
  判定だけを渡す。**GitHub APIの消費は増えず、ダイアログを開いた瞬間に出る**——開いてから
  取りに行く「このリリースに含まれる変更」（`/api/pull-requests/changes`）との違いはここ。
  develop向けPRは自分ひとつぶんの`## 検証結果`（`parsePullRequestReviewVerdict`）、リリースPRは
  対象issueぶんを集めた表（`parseReleaseVerification`）を読む。Issue詳細にはマージ確認を
  置かない（#3333。マージはPR詳細だけで行う）。
  **一覧の応答へ載せるとき、指摘の本文（`reviewBody`）は落とす**（`withoutReviewBodies`）。
  PR一覧は全リポジトリぶんを1つの応答で返すため、本文まで載せると数十KB膨らむ。本文を読むのは
  PR詳細のパネルの役割で、そちらは詳細APIの`body`から読み直している。
  **リリース（mainへのPR）では、判定の総合は「マージ前の確認」のレビュー行へ集約し、「このリリースに
  含まれる変更」の一覧には指摘のある行（要修正・要確認）にだけ印を付ける**（#3093・#3592。[`pull-request-merge-precheck.tsx`](../src/components/dashboard/pull-request-merge-precheck.tsx)・
  [`lib/pull-request-merge-precheck.ts`](../src/lib/pull-request-merge-precheck.ts)）。かつては一覧の
  各行に判定を、見出しの下に内訳の帯を出していた（#2843）が、「何のPRが入るか」を読む場所と
  「出してよいか」を判断する場所が混ざっていた。一覧はPR番号・タイトル・バンプの印だけにして
  （行頭はPull Requestの番号。`pullRequestChangeLabel`）、CI・コンフリクト・レビューを総合判定つきの
  1枚に並べる。**判定はマージを止めない**（材料を並べるだけ）。**変更点の取得は
  `PullRequestMergeProduction`が1回だけ行い**、パネルと一覧で共有する（ダイアログの中に置くので、
  閉じると取得結果も消えて開き直すたびに取り直す）。**mainのときだけ、警告リストからCIの1件を
  外す**（同じ内容が二重に並ぶため。`ciWarning`。`mergeWarnings`自体は確認ダイアログを開くかどうかの
  判定に使うので変えない）。
  **レビューの行は「終わったか」と「結果に問題が無いか」を1つにまとめている**——どちらもリリースPR本文
  の検証結果の表から作る同じ情報で、「記録なし」が未実行なのか取得失敗なのかも表から区別できない。
  色は要修正=■、要確認・記録なし=▲、それ以外=●。**判定が1件も無いリリース（自動レビューを持たない
  リポジトリ）は▲にせず灰色の「自動レビューの記録がありません」にして、総合判定の件数に数えない**
  （毎回「確認が必要」になり、本当の指摘が埋もれる。`mergeWarnings`が「記録なし」で止めないのと同じ理由）。
  変更点を取得できなかったときも灰色で、マージは止めない。
  突き合わせの鍵はPR番号で、表の行にPR番号が無いものだけIssue番号で拾う（`applyReviewVerdicts`）。
  件数は表の集計ではなく**並べた行から数える**（`tallyChangeReviews`）——表はIssueを数えたもので、
  画面に並ぶ行（PR）とは母数が違う。
  **表に載るのは、リリースを凍結した時点でopenだった`issue-<番号>`ブランチのPRだけ**
  （`reusable-release-develop-to-main.yml`が対象issueの番号でループし、`select(.state == "OPEN")`で
  絞る）。つまり**バージョンバンプPRは必ず表に無い**ので、「記録を辿れなかった」ではなく
  「レビューの対象ではない」として`skipped`（`–` レビューなし）で出し、内訳の母数からも外す。
  対応Issueが先にcloseされていたPR・`issue-<番号>`以外のブランチのPRは`unknown`（`?` 記録なし）で、
  こちらは母数に入れて「行数と分母が合わない理由」を読めるようにする。
  **`mergeWarnings`は「要修正」「要確認」でも警告を返す**ので、CIが通っていて待ちの無いPRでも
  指摘が残っていれば確認ダイアログを通る。**「実施なし」「記録なし」では止めない**——
  レビューを省くのは設計どおりの動きで（#992のゲート）、そこで止めるとほぼ全てのPRで
  ダイアログが出て本当の指摘が埋もれる（`needsReviewAttention`）。
  色と記号の対応表は[`review-verdict.tsx`](../src/components/dashboard/review-verdict.tsx)の1か所に
  置き、PR詳細の検証結果パネルと共有する（同じ判定が場所によって違う色で出ると、盤面の色が
  意味を持たなくなる）。節のマーカーは`scripts/check-review-verdict-marker.sh`が
  ワークフローと突き合わせる**読み側の1つ**としてこのパーサーも見ている。
- **自動レビューの判定は「いつのコミットに対するものか」まで出す**（#3172。
  [`lib/github/review-verdict-freshness.ts`](../src/lib/github/review-verdict-freshness.ts)・
  [`review-verdict.tsx`](../src/components/dashboard/review-verdict.tsx)の`ReviewVerdictFreshnessNote`）。
  判定はPR本文に残る一方でコミットは進むため、指摘を直してから次のレビューが終わるまでのあいだ、
  PR詳細の帯は前回の「要修正」をそのまま出していた（修正前の話なのか、直したうえでまだ直って
  いないのかが読めない）。**判定時点のコミットを判定と一緒に残し、PRのheadと突き合わせて1行添える。**
  - **古い要修正・要確認は代表状態`review-stale`で出し、再レビューの進み具合を添える**（#5210）。進み具合は
    `MergeJudgement.reviewProgress`（`check-rollup.ts`。待ち行列・実行中・完了・停止）で、`aiReview`は
    `claude-review`の結果の軸なので別に持つ。完了・停止は待っても新しい判定が出ないため人の番にし、
    「AIレビューを再実行」を出す
  - **レビューが実行されないまま止まったPRは代表状態`review-not-run`（レビュー未実施）で出す**（#5212）。`toReviewProgress`が前段のジョブの取り残し・失敗から`mergeJudgement.reviewStopped`を作り（設計どおりの省略には付けない）、取り残されたジョブ（runは完了・ジョブは未着手。`isAbandonedCheckRun`）は判定の待ちから外す。いまのコミットの判定があれば、そちらを優先する（`isReviewNotRun`）。**レビュー本体（`claude-review`・`codex-review`）が走ったうえで失敗した場合も同じ`reviewStopped`（`reason: "failed"`）を作る**（#5261）。判定も本文も残らず「マージする」以外に操作が無かったため。画面では`isReviewExecutorFailure`で見分けて「レビュー失敗」と呼び（コード欄は「■ 失敗」のまま理由付き）、操作は未実施と同じ「AIレビューを再実行」・実行ログ・マージ確認を出す。巡回の自動やり直し（#5215）は`stalled`だけが対象なので、本体の失敗は自動では再実行しない
  - **古い要修正に「PRを自動修正」を出さない**（#5210。`repairKindsFor`に`headSha`を渡す）。
    `reusable-claude-review-fix.yml`は先頭コミットの`sha=`を持つ判定コメントしか読まないので、押しても
    修正済みの指摘を直し直すことはなく、何もせず終わる
  - **PR詳細は自動更新しない。先頭コミットの変化は一覧の取り直しで拾う**（#5210）。一覧を止めていると
    `headSha`が開いた時点のまま固まり、push後も修正前の判定が「最新」に見える。重ね表示（`prmodal`）でも
    一覧を回し、PRペインの詳細はビューの絞り込み前の一覧（`crossRepositoryPullRequests`）から引く
  - 記録先は検証結果の**節の中の1行**（`<!-- issue-deck-verification:sha=<head SHA> -->`）。
    書くのは`reusable-claude-review-develop.yml`とローカルのレビュー・統合エージェント
    （`scripts/prompts/review-agent.md`）で、**`sha=`の有無も`scripts/check-review-verdict-marker.sh`が
    CIで突き合わせる**——ずれても赤くならず、この1行が黙って出なくなるだけだから
  - **開始マーカーの属性にはしない**（計画レビューの指摘）。`review=`・`risk=`の直後が`-->`で
    ある前提の正規表現で読んでいる版が本番に出ているあいだ、属性を増やすと節ごと
    「記録なし」へ倒れ、**要修正のPRでマージ警告が消える**（`mergeWarnings`が空なら確認
    ダイアログを挟まない）。issue-deckのcallerはローカルパス参照なので、この差は画面が
    mainへ出るまで必ず生まれる。別行なら古い読み手は黙って読み飛ばす
  - **「待てば更新されるのか」まで言う**（`isReviewing`）。callerは`synchronize`で毎回起動し、
    節は`if: always()`で毎回置き換わるので、追いコミット直後の古い判定はたいてい再レビュー中
    （同じ画面が「Claudeがレビュー中」とも言っている）。`mergeJudgement`が`pending`のときは
    「いま最新のコミットをレビューし直しています」、そうでなければ「修正後の再レビューは
    走っていません」にする
  - **`unknown`（記録なし）は「古い」へ倒さない。** この変更より前のPRと、共有ワークフローの
    新しいタグがまだ配られていないリポジトリのPRには`sha=`が無い。分からないときに注意書きを
    付けると、最新のレビューにまで付いて本当に古いときの1行が効かなくなる
    （`selectPullRequestReviewComment`の`isStale`が同じ理由でfalseへ倒すのと同じ）
  - **PR詳細の帯だけは、本文に`sha=`が無いときレビューコメントの`sha=`で補う**
    （`PullRequestFixIssueBar`。詳細APIが返す`events`に総評コメントが入っているため取得は増えない）。
    判定が古いときは見出しの時制も「判定していました」へ変える
  - 出す場所はPR詳細の帯・マージ確認ダイアログ（`PullRequestMergeReview`）・PR詳細の指摘パネル
    （`PullRequestReviewFindings`）で、**文と色は`ReviewVerdictFreshnessNote`の1か所**に置く。
    同じ判定が画面ごとに違う結論に読めると、色と記号を1か所に集めた意味が消える。
    突き合わせ先の`headSha`は`PullRequestSummary`・`IssuePullRequest`が持つ（PR本体の
    レスポンスに入っているのでGitHub APIの消費は増えない）
- **developへマージする直前は、判定だけでなく指摘の本文も出し、そのまま修正依頼へ渡せる**
  （#2849。[`lib/github/pull-request-review-comment.ts`](../src/lib/github/pull-request-review-comment.ts)・
  [`pull-request-review-findings.tsx`](../src/components/dashboard/pull-request-review-findings.tsx)）。
  **置き場所はPR詳細**（#3333。#2914ではIssue詳細の対応PRセクションにも修正依頼欄と一緒に
  置いていたが、PRへの操作をPR詳細へ一本化した）。PRへ投稿されたレビューコメントを出す。**材料はPRの会話コメントで、PR本文ではない**——本文に残るのは
  `## 検証結果`の判定だけ（#2843）で、何を指摘されたのかはコメントにしか無い。読むのは
  総評の判定マーカー（`issue-deck-review-verdict:… sha=…`）か転記の印
  （`issue-deck-review-report`。#2488）が付いたコメントで、**headと同じコミットへの最後のもの**を
  選ぶ。同じPRには実装者・自動修復・fallbackのコメントも並ぶため投稿者では絞れない（ローカルの
  レビュー・統合エージェントはユーザー本人のトークンで投稿する）。**headと一致するものが無ければ
  隠さず`isStale`で出す**——隠すと「レビューが無い」と区別が付かない。この読み取りも
  `scripts/check-review-verdict-marker.sh`が契約として見張る。
  **レビュー本文が引けないPRでも、パネルは出して「記録がありません」と書く。** ローカルの
  レビュー・統合セッションは判定をPR本文の`## 検証結果`へ書き、PRコメントに判定マーカーを
  付けない（`scripts/prompts/review-agent.md`）ため、レビュー済みでもここは空になる。何も
  出さないと「指摘が無い」と「誰も本文を残していない」が同じ見た目になる（#2843と同じ考え方）。
  **帯の本文取得はPR詳細の「修正Issueを起案」（送り先がセッションなら「修正を依頼」）を押したときだけ**
  （`GET /api/pull-requests/review`。PR本体＋コメントで2リクエスト、ポーリングなし）。
  PR詳細（#2961。[`pull-request-fix-issue-bar.tsx`](../src/components/dashboard/pull-request-fix-issue-bar.tsx)・
  [`lib/github/pull-request-fix-issue.ts`](../src/lib/github/pull-request-fix-issue.ts)）では、
  ヘッダーと本文の間の帯の強さをPR本文の判定と「変更を要求」のまま残っている人のレビュー
  （レビュアーごとの最新状態。承認し直したものは落とす）だけで決め、本文は押した時点で1回取って
  新規作成ダイアログの下書きへ引用する（起票はしない。引用の上限は`quoteReviewText`で修正依頼と共用）。
  リリースPRには出さない（検証結果パネルの行ごとの「修正をIssueにする」が受け持つ）。
  20秒ごとに回る`/api/issues/pull-requests`へ相乗りさせていない——あちらは全PRぶんの応答が
  膨らむうえ、本文は画面の上部では使わない。**同じ材料を返す`/api/pull-requests/detail`も
  使わない**——あちらは1回4〜5リクエストで、ここで要るのはレビューコメント1件だけ。
  **指摘の本文はアプリ内のPR詳細（`prmodal`）でも読める**ので、塞いだ穴は「読めない」ことでは
  なく「マージを押すのと同じカードの中で読めず、そのまま修正依頼へ渡せない」こと。
  **「指摘を修正依頼に取り込む」はGitHubへ何も送らない**（`buildReviewFixRequestText`）。
  既存の修正依頼欄が引用で埋まるだけで、どの指摘を直させるかは引用から削って決め、送るのは
  「修正を依頼する」を押したとき（＝`@claude`コメント→`mode=additional`。#376）。
  **取り込むのは「気になった点」以降だけ**（`extractReviewConcerns`）。実物のレビューは前半に
  「確認した範囲」「良かった点」を数十行書くため、全部を渡すと修正依頼の大半が直す必要の無い
  文章になる（判定は引用の前の1行に書いてあるので、総評を落としても文脈は残る）。見出しの記法は
  揃っていない（`## 気になった点`・`**気になった点**`）ので語の有無だけを見て、読めなければ
  本文全部を渡す。**パネルに出す本文は絞らない**——読むのと直させるのは別で、
  絞るのは渡す文面だけ。
  **リリース前の「修正をIssueにする」（#2838）とは行き先が違う**。あちらの対応PRは
  developへマージ済みで`issue-<番号>`ブランチも消えているため新規Issueへ切り出すしかないが、
  こちらはPRがまだopenなので同じPRへ修正コミットを積める。
  **「Issueのセッションで直す」（#5493。
  [`lib/dispatch/review-fix-session.ts`](../src/lib/dispatch/review-fix-session.ts)・
  [`review-fix-session-button.tsx`](../src/components/dashboard/review-fix-session-button.tsx)）は、
  指摘を元Issueのセッションへ渡す。** 旧`pr-fix-notify`（#2919）は#3965で削除済み。受け口
  `POST /api/pull-requests/review-fix-session`が依頼をIssueコメントとして投稿してから、動いている
  セッションへは固定の1行、終わっていれば同じホスト・エージェントの起動ジョブ、記録が無ければ
  1台に決まるホストでの起動へ振り分ける。PR詳細APIの`reviewResponse.reviewFixRoute`が送り先、
  依頼より後のジョブが届かずに終わったら`interruptedFixRequest`になる。Issue詳細の入口は
  [`issue-review-fix-band.tsx`](../src/components/dashboard/issue-review-fix-band.tsx)。内訳は
  [multi-agent/labels.md](multi-agent/labels.md)「PRのレビュー指摘は「Issueのセッションで直す」で元Issueのセッションへ渡す」。
- **変更ファイル一覧（`/api/pull-requests/files`）は、詳細の折りたたみを開いたときだけ取りに行く**
  （#1987。[`pull-request-file-list.tsx`](../src/components/dashboard/pull-request-file-list.tsx)・
  [`hooks/use-pull-request-files.ts`](../src/hooks/use-pull-request-files.ts)）。既定は畳んだ状態で、
  そのあいだの消費はゼロ。畳んでいても見出しにファイル数と増減を出せるのは、詳細APIが既に返している
  `changedFiles`・`additions`・`deletions`を使っているため（**件数のために取得しない**）。
  一度取れたら畳んでも捨てず、PRの切り替えとヘッダーの「更新」でだけ取り直す。
  **開閉はPRごとではなくセクション単位で覚えるので、開いたままにしていれば別のPRを開くたびに
  1回消費する**（#1577のIssue詳細と同じ作法）。消費するかどうかを畳むかどうかで選べる点が
  「詳細APIへ相乗りさせて常に取る」形との違いで、同じPRを開き直すぶんはETagの条件付きGET
  （`githubFetchJsonWithEtag`）が304を返すためレート制限を消費しない。
  器を`IssueDetailSection`と共有していないのは枠の見た目が別物（角丸カード対、横幅いっぱいの帯）
  だからで、開閉の作法（`Collapsible`・セクション単位の保存キー）だけを揃えている。
  **ページングはせず100件（`PULL_REQUEST_FILES_PER_PAGE`）で打ち切る**——1PRを開くだけで何十
  リクエストも消費する方が害が大きく、そこまで並べても画面では読めないため、打ち切ったことを
  `truncated`で伝えてGitHubの「Files changed」へ誘導する。
  **各行の「差分を表示」を押すと、その行だけ差分（`patch`）を遅延取得する**（#3383。
  [`pull-request-file-diff-view.tsx`](../src/components/dashboard/pull-request-file-diff-view.tsx)・
  [`hooks/use-pull-request-file-diff.ts`](../src/hooks/use-pull-request-file-diff.ts)・
  `GET /api/pull-requests/file-diff`）。GitHubには1ファイル単体のdiffを返す専用APIが無いため、
  内部では変更ファイル一覧と同じ`GET /pulls/{number}/files`（`fetchPullRequestFiles`）を呼び直し、
  該当パスの`patch`だけを`findPullRequestFilePatch`（`lib/pull-request-files.ts`）で抜き出して返す。
  **URLが一覧取得と同じなのでETagが効き**、一覧を開いた後に複数ファイルの差分を連続で開いても
  GitHub API消費は増えない。差分表示は自前の簡易ビューアー（diff2html等のライブラリは使わず、
  行頭記号で追加・削除・hunk見出しを判定するだけ）で、シンタックスハイライトは行わない。
  GitHubがpatchを省略したファイル（バイナリ・巨大差分）は「GitHubで確認してください」に誘導する。
- **mainへのPRのマージ確認ダイアログには「このリリースに含まれる変更」を並べる**（#2080。
  [`pull-request-merge-changes.tsx`](../src/components/dashboard/pull-request-merge-changes.tsx)・
  [`hooks/use-pull-request-changes.ts`](../src/hooks/use-pull-request-changes.ts)・
  `GET /api/pull-requests/changes`）。押した瞬間に本番デプロイが走るマージなのに、ダイアログには
  PR番号とブランチ名しか出ておらず、何を本番へ出そうとしているのかを確かめるにはGitHubのPRを
  開くしかなかった。材料は`GET /pulls/{number}/commits`から拾ったマージコミット
  （`Merge pull request #<番号> from <owner>/<ブランチ>`）で、ブランチ名`issue-<番号>`から対応Issueまで
  辿り、**タイトルはDBキャッシュ（`Issue`テーブル）から解決する**ためIssueの件数ぶんのリクエストは
  増えない（[`lib/pull-request-changes.ts`](../src/lib/pull-request-changes.ts)）。
  **この一覧は「何が入るか」を出し、レビュー判定は指摘のある行（要修正・要確認）の印だけを載せる**
  （#3093・#3592）。総合判定は同じダイアログの上に置いた「マージ前の確認」（CI・コンフリクトと並べる。
  上の判定の節を参照）へ集約した。**行を押すとダイアログを閉じてPR詳細を開く**
  （`useReferenceNavigation().openPullRequest`。PR番号が取れない行は押せない）。
  **PR本文の`## 対象issue`は使わない**——あれはPRを作った時点の一覧で、PRが開いているあいだに
  developへ入った変更が抜ける。出すのは`isProductionMerge`（`lib/pull-request-list.ts`。
  `mergeWarnings`が本番デプロイの警告を返すのと同じ判定）が真のPRだけで、develop向けPRの
  ダイアログでは取得もしない。100件（`PULL_REQUEST_COMMITS_PER_PAGE`）で打ち切る方針も、同じPRを
  開き直すぶんがETagの304になる点も変更ファイル一覧と同じ。**取得できなくてもマージは止めない**
  ——変更点は判断材料であって、マージの前提条件ではない。マージコミットが1件も無いリポジトリ
  （squash運用）ではコミットの件名をそのまま並べる。
  **ダイアログは上から「バージョン」→「マージ前の確認」→この一覧の順で、ボタンは本文と別に下端へ
  固定する**（#3260）。**版は一覧の見出しから切り出して独立した帯にする**
  （[`pull-request-merge-version.tsx`](../src/components/dashboard/pull-request-merge-version.tsx)）——
  「v旧 → v新」で出し、新しい版はリリースPRのタイトル、**前の版は`/api/pull-requests/changes`が
  同じ呼び出しで添える`previousVersion`（mainの`package.json`。`fetchPackageVersion`）**から取る。
  `version.json`型のリポジトリや読み取りの失敗では取れないが、版は判断材料なので変更点は返し、
  新しい版だけを出す。**バージョンバンプのPRは一覧の行にも件数にも出さない**
  （毎回必ず前の版のバンプが入るため。`withoutVersionBumps`）。ボタンは横1列の
  ［キャンセル］［マージする］で、本文だけがスクロールする（`PullRequestMergeButton`）。
  「マージする」は破壊的操作ではないので`AlertDialogAction`の`variant="default"`（黒）にしている
  （既定は`destructive`）。見出し・説明文（「リポジトリ名 #番号」のみ）・警告は中央揃え。
- **「ブランチ」画面（`pane=flow`・スマホは`mscreen=flow`＝フッターの4枠目。#1638）は、
  新しく取りに行くのをブランチの存在確認だけに絞る**（#1455）。IssueとPRの対応・ブランチに対するPRの状態を1画面で
  俯瞰する画面で、Issueは既存のDBキャッシュ、PRは既存の`/api/pull-requests`の結果をそのまま使い、
  **PRからは分からない「そのブランチが実在するか」だけ**を`GET /api/branch-flow`で取る
  （[`lib/github/branches-api.ts`](../src/lib/github/branches-api.ts)）。消費は**リポジトリあたり
  1回**（GraphQL。ブランチの存在確認と`main...develop`の差分を1クエリに相乗りさせる）。
  **ブランチ一覧は列挙しない。** RESTの一覧はアルファベット順・1ページ100件で、ブランチが
  溜まったリポジトリでは全部読むのに何回もかかるうえ、読めた範囲が名前の並び次第になる
  （この設計を決めた時点でissue-deckには670のブランチが残っていた。#1478で掃除して
  `delete_branch_on_merge`も有効にしたが、**ブランチ数に依存しない作りのままにしてある**）。
  代わりに
  **進行中のIssueに対応するブランチ（`issue-<番号>`）だけをGraphQLのエイリアスで名指しして引く**。
  走るのは画面を開いたときと更新ボタンのとき、そして**ユーザーが自動更新の間隔を選んでいれば
  その周期**（#1767。既定は自動更新しない。`hooks/use-branch-flow.ts`。一度取った内容は
  画面を離れても保持する）。
  この画面を開いている間はPR一覧の母集団を`all`にする——マージ済みのPRまで見ないと
  「どのバージョンで本番へ出たか」を出せないため。組み立ては
  [`lib/branch-flow.ts`](../src/lib/branch-flow.ts)の`buildBranchFlow`で、
  **レーンはPRのheadブランチと、実在が確認できた作業ブランチの和集合**で作る。
  **「マージ済みなのにブランチが残っている」は状態として持たない**——設計時は`delete_branch_on_merge`が
  無効で数百本が該当し、出しても情報にならなかった。掃除の仕組みは#1478が持つ（この画面は
  ブランチの後始末を扱わない）。
  **PRの状態表示（#4015）**は[`lib/pull-request-health.ts`](../src/lib/pull-request-health.ts)が1か所で
  持つ。PR一覧・PR詳細は**CI・レビュー・コンフリクト・自動修正の4枠を並列**に出す
  （`components/dashboard/pull-request-health-chips.tsx`。CI枠は#3662の内訳を開く）。
  **ブランチ画面は本番リリース工程だけを扱う**（#4540）。畳んだ行の件数チップ・ヘッダーの
  「手が要るもの」は、同じ判定を**バンプPR・リリースPRだけ**に当てた数
  （`summary.pullRequestHealth`）と候補の検証・マージ待ち・デプロイから決め、通常PRの
  CI・レビュー・コンフリクト・修正・ユーザーのマージ待ち（旧`needsUserMerge`）は数えない。
  展開した通常PR行は番号・タイトルのリンクとマージ導線だけを置き、結果バッジは並べない
  （`PullRequestLine`の`showStatus`。リリース候補PRの行だけが渡す）。工程を止めている理由には
  候補PRへのリンクを添える（`ReleaseCandidateVerificationReason`）。**件数は
  カテゴリごとのPR数で、同じPRが複数に数えられるため合計はPR数ではない。**
  **実行中の工程は工程名つきのバッジで出す**（#4602。`lib/release-stage-badges.ts`の
  `resolveReleaseStageBadges`。畳んだ行・展開見出しが同じ結果を読む）。実行中だけ円が回り、
  開始待ち・キュー待ち・取得できていない状態は点線の円で回さない。「バージョンバンプのCI実行中」
  「リリース候補のCI実行中」「マージ判定中」「全体レビュー中」「統合検証中」「iOS検証中」を並べ、
  工程を特定できないときは「工程を確認できません」。汎用の「リリース中」と件数チップの
  「CI実行中」「レビュー中」は出さない（同じ実行の二重表示を避ける）。iOS事前検証は統合検証とは別系統で、
  開いているリリース候補PRだけ`pull-request-list-fetch.ts`が追加で引く。
  根拠が無い状態は成功・完了に見せない（CIの待機/実行は`ciChecks[].status`が分かるときだけ区別、
  ジョブ終了でも判定が読めなければ「判定未記録」、旧HEADの判定は「再検証待ち」、
  `mergeable`未取得は「判定中」）。**「手が要るもの」（`humanCount`）と「待てば進むもの」
  （`autoCount`）は`disposition`で排他に分類**し、自動修正中・再検証待ちは後者へ回す。
  自動修復系列（`PullRequestAutoRepairLoop`）の状態は`/api/pull-requests`が`autoRepair`として載せる
  （`lib/github/pull-request-auto-repair-status.ts`。DB1クエリでGitHub APIは増えない）。
  **Codexなどエージェント別のレビュー判定は`PullRequestSummary`に載っていないため、この表示の対象外**。
  **配色の意味（#4293）**: 琥珀＝人の承認・確認・操作待ち（`wait`）、赤＝失敗・要修正・問題による停止
  （`bad`）、紫＝実行中（`run`）、灰＋アイコン＝実行待ち・未確認・意図的な停止（`idle`）、緑＝成功（`ok`）。
  3枠（CI・レビュー・競合）は1行に固定し、修正中・再検証待ち・修正停止は別行。自動修正の停止理由は
  `classifyAutoRepairStopReason`で「意図的（灰）／人の判断待ち（琥珀）／問題（赤）」に分け、理由不明は問題
  （意図的と推測しない）。レビュー失敗は`review-failed`カテゴリで赤、要確認（琥珀）と分けて数える。
  **IssueとPRの対応は1対1に限らない。** 同じIssueでもブランチが違えばレーンは分かれ（レーンの
  キーはブランチ名）、1本のPRが複数のIssueを扱う場合は`PullRequestSummary.linkedIssueNumbers`
  （`extractLinkedIssueNumbers`が確度の高い順に全参照を返す）の2件目以降を「関連Issue」として
  同じレーンに並べる。**本文の`#番号`には単なる言及も混ざるため、2件目以降は「対応」ではなく
  「関連」と呼ぶ。** 関連として画面に出したIssueは「ブランチもPRも見つからないIssue」へ
  重複させない。
  **画面はリポジトリ単位で畳み、既定は全リポジトリが1行**（#1510）。8リポジトリを扱う画面なのに
  1画面へ2件しか入らず、動きの無いリポジトリまでフルサイズのカードで「何も無い」と言っていた
  （カードを省く`isQuiet`はレーンの総数で判定しており、畳んだ完了レーンしか無いリポジトリを
  静かとみなさなかった）。**動きの無いリポジトリも隠さず1行で並べる**——畳むようになったことで
  隠す理由が場所ではなくなり、隠す方が「集計から漏れていないか」を確かめられなくなる。
  **開いた直後は自動で展開しない**（#1932）。当初は手が要るもの（CI失敗・ユーザーのマージ待ち・
  リリース中）だけを初回に開いていたが、そのぶん初期表示が縦に伸び、1行に畳んで俯瞰する
  という画面の趣旨と食い違っていた。手が要ることはヘッダーの「手が要るもの◯件」
  （`needsAttention`）と畳んだ行のピルが伝え、開くかどうかは行のクリックか「すべて開く」で
  ユーザーが決める。**左メニューで選択中のリポジトリを開く動き（#1750）はこれとは別で残す。**
  **畳んだ行に出すピルからPRのマージ待ちは外した**（#2172）。文言（「ユーザーのマージが必要」）が
  長く、スマホ幅ではその行だけが2段に折り返していた。畳んだ行に残る琥珀はリリースのマージ待ち・
  手作業・CI失敗（赤）だけで、PRのマージ待ちは行を開いたPR行（`PullRequestLine`の
  `UserMergeRequiredBadge`とマージボタン）に出る。**`needsAttention`の数え方は変えていない**ので、
  件数に数えたぶんの一部はブランチ画面の行から探せない。どのリポジトリかは左メニューの
  「ユーザーの確認待ち」（`lib/nav-views.ts`・`pullRequestsRequiringUserMerge`）と
  PR一覧の「マージ待ち」（`lib/pull-request-views.ts`）で特定できるので、画面をまたげば導線は残る。
  **PCで幅が足りるときは左右2ペインに分ける**（#2157。`BranchFlowView`の`splitLayout`）。
  左は畳んだ1行の一覧のまま、選んだ1件の流れ図を右ペインへ出して独立にスクロールさせる。
  1カラムのまま行の下へ展開していたころは、横幅が余っているのに縦へ伸び、一覧と中身を
  同時に見られなかった。**分けるかどうかはウィンドウ幅ではなく、この画面が占めている幅の
  実測（`ResizeObserver`。`SPLIT_MIN_WIDTH`＝880px）で決める**——左メニューは畳めるうえ幅も
  変えられるので、同じウィンドウ幅でも中央に残る幅は倍近く違う。幅が足りないPCとスマホ
  （`splitLayout`を渡さない）は従来どおり行の下へ開く。**分割中は「すべて開く」を出さない**
  （同時に出せるのは1件のため）。右に出しているリポジトリと左ペインの幅は端末ごとに覚える
  （`issue-deck:branch-flow-selected-repository`・`issue-deck:branch-flow-list-width`。幅の
  ドラッグは左メニュー・Issue一覧と同じ`useResizableWidth`＋`ResizeHandle`）。
  **右ペインは別コンポーネントにせず、`RepositorySection`が中身を`createPortal`で送り込む。**
  行と中身を別々に組み立てると`useTriggerPending`（起動中）を2か所から呼ぶことになり、
  押した瞬間の書き込みが互いに伝わらない状態（#1955でわざわざ1か所へまとめたもの）が戻る。
  **実測で分岐するUIは、jsdomのテストでは既定で「狭い側」を通る**（#2157）。jsdomはレイアウトを
  持たず`getBoundingClientRect()`が常に0を返すため、幅を差し替えないテストは自動的に従来の
  折りたたみのままになり、既存のテストへ手を入れずに分岐を足せる。広い側を通したいテストだけ
  `vi.spyOn(HTMLElement.prototype, "getBoundingClientRect")`で幅を差し替える
  （`branch-flow-view.test.tsx`の`mockWideLayout`）。**`ResizeObserver`はjsdomに無い**ので、
  生成側に`typeof ResizeObserver === "undefined"`のガードを置く（無いと`ReferenceError`で
  そのコンポーネントのテストが全滅する）。
  **畳んだ行のピルは、紫（待てば進む）と琥珀（あなたの番）で書き分ける**（#2038）。リリースが
  動いている間はCI実行中も、CIが終わって人のマージを待っている間も同じ紫の「リリース中」で、
  違いは回るアイコンの有無しか無かった（#1931）ため、一覧を流し見して自分の番のリポジトリを
  見つけられなかった。判定は`lib/branch-flow.ts`の`resolveReleaseMergeTarget`
  （→`summary.releaseMergeTarget`）で、基準は展開したときのリリースの見出しと同じ
  「CIが`pending`でなくなり、**自動マージ可否の判定も終わった**時点」。
  **判定中（`isMergeJudgementPending`）を待ちに数えないのは#2326。** 判定ワークフロー
  （`claude-review-develop`）のcheck-runはCI状態の集約から外してある（#1799）ため、
  Claudeがレビューしている最中でも`ciState`は`success`になり、琥珀の「mainへマージ待ち」が
  出ていた。その窓のあいだ隣のマージボタンは「判定中」で無効（#1968）＝押せる操作が無いので、
  「あなたの番」と促すのは誤り。**PR一覧・通知ベルが#2283で同じ理由の判定を先に入れており、
  リリース側の表示だけが取り残されていた**（判定を通す場所は
  `resolveReleaseMergeTarget`・`ReleaseGroupHeader`の`waitingUserMerge`・
  `summarizeReleaseStatus`の3つで、**この3つは同時に直す**——1か所でも残ると同じ状態が
  画面によって紫と琥珀に割れる）。判定中は紫の「リリース中」に戻り、回るアイコンも付く
  （`isReleaseAutoProgressing`＝`summary.releaseAutoProgressing`。CI実行中に加えて判定中も
  「自動で進んでいる」に数えるようにしたのが#2326で、それまでは判定中だけアイコンが止まり
  「止まっているリリース」に見えた）。
  **`failure`だけは待ちに数えない**——同じ行に赤の「CI失敗」が
  出るため、「直す必要がある」と「マージすればよい」を取り違えさせない（#1059と同じ優先順位）。
  auto-mergeが効いているバンプPRも待ちにしない（放っておけばdevelopへ入る）。文言は
  `lib/github/release-button-status.ts`の`releaseMergeTargetLabel`に寄せ、スマホのリポジトリ一覧・
  PCヘッダーのリリース状況と同じ言い方にする。琥珀のピルは`AttentionPill`が持ち、「手作業◯」
  「優先度 高」や開いたPR行の「ユーザーのマージが必要です」と同じ見た目にしてある
  （**この画面の琥珀は「あなたの番」**）。
  **ヘッダーに出す件数は「手が要るもの◯件」だけ**（#5664。#2038で足した「待てば進むもの◯件」と
  #5087の「設定で◯件を省略中」は、スマホで行が切れるうえ不要として削除した）。
  `needsAttention`はCI失敗・ユーザーのマージ待ち（#2172で行のピルは消したが件数には残す）・
  リリースのマージ待ち・デプロイ失敗だけになり、
  自動で進んでいるぶん（CI実行中のリリース・デプロイ中）はヘッダーでは数えず、畳んだ行の工程表示で
  分かる。`isProgressing`は「動きがある時だけ表示」（`hasBranchActivity`）の判定に残る。
  **展開した中身は「バージョンへ何が合流したか」の流れ図**（#1510）。`main`と`develop`の
  2本の縦レールに対し、**横線1本がリリース（develop→mainのマージ）**で、その下にぶら下がる枝が
  その版に乗った変更になる（`BranchFlowReleaseGroup`）。既定で出すのは**次のリリースに乗る分まで**
  （未リリースの束＋まだdevelopへ向かっているレーン）で、本番へ出た版の束と「どの版で出たか
  特定できないレーン」は「過去のリリース」アコーディオン（初期は閉じる。#4721）で開く（#1586。#1510当初は
  ひとつ前の版まで出していたが、済んだ変更が「次に何が出るか」を押し下げていた）。
  **取得範囲（更新順30件）より古い版は、押したときだけ取り足す**（#4844）。アコーディオンで
  表示済みの版を出し切ったあとの「さらに表示」が`GET /api/branch-flow/history`を呼び、
  develop宛1ページ（作成順100件）と、main宛を**develop宛と同じ深さになるまで**（最大3ページ）取る。
  main宛が浅いと、取った版より古いレーンが取得済みの最古の版へ誤って束ねられるため
  （`resolveReleaseState`は後続の最初の版を運び手にする）。サーバーは状態を持たず、次のページ番号は
  画面（[`hooks/use-branch-flow-history.ts`](../src/hooks/use-branch-flow-history.ts)）が持つ。
  取った分は`mergeHistoryPullRequests`で母集団へ重複なしに足すだけで、束は作り直しで増える
  （[`lib/branch-flow-history.ts`](../src/lib/branch-flow-history.ts)）。どちらの向きも上限件数を
  割ったら「ここまでが全履歴です」を出す。開き直したら取り直し（ETagで同じページは消費しない）。
  **畳んだぶんに残る未完了の手作業（`71.manual-step`）だけは束の外へ出して常に見せる**——
  版が出た後も残る作業で、畳んだ束と一緒に隠すと画面のどこにも現れなくなるため。
  同じ理由で、畳んだリポジトリ行にも件数（`BranchFlowRepositorySummary.openManualStepCount`）を
  出す。**ただし「手が要るもの」の判定（`needsAttention`）には加えない**（手作業はこの画面で
  押すものではない）。
  この形にしたことで
  「developへマージ済み」「main未反映」「vX.Y.Zで本番反映」のピルは**どの横線の下にいるか**が
  表すようになり、レーンに残るピルは上段（マージ待ち・PR未作成・クローズ）だけになった。
  レールが占める幅は固定（PC 3.35rem・スマホ 2.6rem）なので、スマホでも横スクロールは出ない。
  **どの束に入るかは、リリースPRの「マージ時刻」ではなく「凍結時刻」で決める**（#2489）。
  リリースPRのheadは固定ブランチ`release-main/vX.Y.Z`で、**PRを作った時点でその内容が
  止まっている**（#2117）。develop→mainのマージは人が行うため、PRが開いている窓は数十分〜数日
  あり、その間にdevelopへ入った作業まで「その版で本番反映」と出ていた（実例: PR #2485は
  17:58にdevelopへ入り、17:33に作られたv4.51.0のリリースPRが18:04にマージされたことで本番
  反映と表示されたが、`release-main/v4.51.0`にそのコミットは入っていない）。版の取り違えも
  同じ原因で起きる（PR #2471はv4.50.0のリリースPRが開いている間にdevelopへ入ったので、
  実際に出たのはv4.51.0）。判定は`lib/branch-flow.ts`の`releaseContentFrozenAt`に寄せ、
  **head が`release-main/v`で始まるときだけ作成時刻**、`develop`をheadにする#2117以前の形
  （共有ワークフローの参照タグが古いリポジトリ）は従来どおりマージ時刻にする——あちらはheadが
  ブランチの先端を追い続けるため、作成時刻で切ると「入っているのに未反映」と逆向きに誤る。
  **PR詳細のデプロイ表示（`lib/pull-request-deploy.ts`の`findCarrier`）も同じ関数を通す**
  ——#1814で「2つの画面で結論がずれない」ようにしてあるため、片方だけ直すとそこが割れる。
  厳密な凍結点はバンプPRのhead（＝バンプPRを作った時点のdevelop）で、リリースPRの作成は
  その数十秒〜数分後になる。**それでもバンプPRは見ない**——PR詳細は`base=main`のPRしか
  取らずバンプPRを持てないため、使うと2つの画面がその窓のぶんだけずれる。
  **判定に使う値はどちらもPR1件が既に持っているので、GitHub APIの消費は増えない。**
  **それでも「凍結時刻」はあくまで近似で、リリース作業そのものが長引くと誤判定が残る**（#2661）。
  バンプPRのコミット（`e11ea9a0`のような版バンプ）は**その作成に使ったチェックアウトの時点で
  親が決まる**ため、ワークフローの実行に時間がかかると、コミット自体のタイムスタンプや
  リリースPRの作成時刻より「実際の凍結点（親コミット）」がずっと古くなる。実例:
  developへ12:36にマージされた#2657が、12:42に作られたv4.69.0のリリースPRの「作成時刻」
  だけで比べると含まれるように見えたが、実際のバンプコミットの親は12:12時点のdevelop
  （#2657が入るより前）で、`main`にそのコミットは無かった。**タイムスタンプの比較だけでは
  この窓の広さを予測できない**（ワークフローの実行時間次第で数十秒にも数十分にもなる）ため、
  `lib/branch-flow.ts`の`buildLane`は**発生源の一致するもう1つの材料で裏取りする**：
  同じ1回のGraphQL取得で読んでいる`develop...main`の比較（`branches-api.ts`の
  `toUnreleasedUnits`）から、実際にまだ`main`へ入っていないマージコミットのheadブランチ名
  （`UnreleasedUnits.mergedHeadRefs`）を集めておき、レーンのブランチ名がそこに含まれていれば
  タイムスタンプの判定結果を`pending`で上書きする。**GitHub APIの消費は増えない**
  （既存の「未リリース ◯件」表示のために取っている応答を読み直すだけ）。**PR詳細のデプロイ
  表示（`lib/pull-request-deploy.ts`）にはこの裏取りを足していない**——あちらは`develop`と
  `main`の比較を取っておらず、追加すると#1814の「GitHub APIの消費を増やさない」前提が崩れる
  ため、この画面（ブランチ画面）だけがタイムスタンプ判定より優先して正しい側へ倒る
  （後述の#2704で、「本番未反映」と判定したときだけ比較を1回取る例外だけを足した）。
  **どちらの裏取りも「コミットがmainへ到達したか」しか見ておらず、back-mergeでは中身と食い違う**
  （#2704）。`main`の内容へ`develop`を揃え直すPRをdevelopへマージすると、**マージコミットは
  developにしか無いのにファイルの中身はすべてmainにある**——`resolveReleaseState`は後続の
  リリースが無いので`pending`を返し、`mergedHeadRefs`にもそのブランチ名が残るため、レーンは
  「次のリリース（本番未反映）」に居座る。一方「リリースする」ボタンは中身（tree）で決まる
  `unreleasedCommitCount`が0を返して出ない。**画面が「次のリリースに1件乗る」と言いながら、
  リリースを起こす手段を出さない**状態になっていた（実例: guchi-apps/vps#211。`main`と
  `develop`のtree OIDはどちらも`d5de5b6e`で、compareの変更ファイルは0件）。#2316・#2678は
  ボタン側だけを直してレーン側を直していなかったのが原因なので、**両方を同じ材料で決める**：
  `isDevelopContentInMain`（＝`unreleasedCommitCount`が0）がtrueのときはレーンを`pending`に
  せず、`unknown`（「どの版で本番へ出たか特定できない変更」）へ落とす。**`released`と言い切ら
  ない**のは、中身がmainにあることは分かっても、それを運んだ版までは決められないため。
  **PR一覧・PR詳細の「本番未反映（developまで）」バッジも同じ扱いにした**（`lib/pull-request-deploy.ts`
  の`developContentInMain`）。ただし**この判定が要るときにしか比較を取りに行かない**——
  `resolvePullRequestDeployStatus`が`develop-only`を返したときだけ`lookupBranchRefs`を
  ブランチ名なしで1回呼ぶ（`api/pull-requests/deploy-status/route.ts`）。すでに版が決まっている
  PRでは消費が増えず、取得に失敗しても従来どおり「本番未反映」を出すだけでバッジは落とさない。
  **`behindBy`（mainにあってdevelopに無いコミット数）は出さない。** develop→mainをマージコミットで
  入れる運用ではリリースのたびに必ず1つ増え、中身は全部`Merge pull request … from guchi-apps/develop`
  になる（issue-deck本体で72件）。異常を示すバッジの形なのに行動につながらないため落とした。
  マージコミットを除いて数える案はコミット一覧を引く必要があり、この画面の前提（取得を増やさない）
  と噛み合わないので採らなかった。
  **実行ボタンを押したがまだブランチが無いIssueは「着手中」として流れ図の上流に並べる**（#1704・#2386）。
  レーンはPRのheadブランチと実在する作業ブランチの和集合なので、押した直後のIssueは画面のどこにも
  現れなかった（作業ブランチがGitHubへ現れるのは最初のpushから）。対象は進捗が
  `planning`・`implementation`のopen Issueのうち、どのレーンにも現れていないもの（`lib/branch-flow.ts`の
  `STARTED_ISSUE_PROGRESS_STATUSES`・`collectStartedIssues`）。
  **`ready`（未着手）は着手中へ含めない**（#2386）。含めていたころ（「実装予定」）は畳んだ1行の件数が
  バックログ全体の大きさになり、見ても何も起こせなかった。数えたいのは「いま何本走っているか」なので、
  着手中は実行ボタンを押した後の2状態だけにする。**未着手は別の数字として、畳んだ行にだけ薄く出す**
  （#3163。`summary.readyIssueCount`・`countReadyIssues`）。保留のIssueも含むため、着手中より薄い色
  （不透明度55%）にして目立たせない。数える条件は左メニューの「未着手」ビューに揃え、**Project Statusが
  無いIssue（`resolveProgressStatus`は未登録を一律`ready`とみなす）も数える**（#3651。Issueとして登録済みの
  ものを、セッション起動の有無に関わらず未着手のバックログとして出す。**盤面に載せていないリポジトリでは
  open Issue全件が未着手になる**）。**`dispatchPendingAt`が立った
  Issue（押した直後はStatusが`Ready`のまま。#1347）・手作業／質問／レビューIssueは数えない**。
  `00.check-user`が付いた保留のIssueだけは意図して含める。一覧としては並べず、`hasAnything`
  （「動きなし」の判定）にも入れないので、未着手だけのリポジトリは「動きなし」の左に件数が並ぶ。**レーンとして出ているIssueを除くのは、畳んだ1行の
  「進行中」（レーンの本数）と足して総数になるようにするため**——ブランチが上がったぶんはそちらが数える。
  **除外に使うのはレーンの対応Issueだけ**（`laneMainIssueNumbers`。#2386）。`orphanIssues`が使う
  `linkedIssueNumbers`には、PRのタイトル・本文の`#番号`をそのまま拾った「関連」まで入っており、
  そちらで除くと**走っているIssueが他のPRの本文で言及されているだけで件数から消える**
  （実例: PR #2387の本文にある`#2388`）。
  **ブランチの存在確認（`ACTIVE_ISSUE_PROGRESS_STATUSES`）には`planning`を足さない**——ブランチが無いのが
  正常な状態で、名指しで問い合わせてもGitHub APIの消費が増えるだけになる。
  並びは計画検討中 → 優先度（`80.Priority: High` → 無印 → `89.Priority: Low`）→ 番号の新しい順で、
  **頭出しはせず全件出す**（#2386）。3件までに畳んでいたのは未着手を並べていたときの都合で、
  着手中は同時に走っているセッションの本数しかない。
  **畳んだ1行の件数（未着手・着手中・進行中・未リリース）はアイコンと数字だけで出す**（#1886・`SummaryCount`）。
  同じ灰色の文字だったため、右端まで読まないとリリース待ちなのか着手中なのか分からなかった。
  破線の丸（未着手・薄い灰。#3163で着手中から移した）／再生マークの丸（着手中・灰）／枝分かれ（進行中・青）／
  上向き矢印（未リリース・紫）と**形でも区別が付く**ようにし、言葉は`title`と`aria-label`に持たせる。
  **破線の意味は「ブランチがまだ無い」**で、未着手も着手中もそれに当たる。流れ図の着手中の点は破線のまま。
  並びはIssueが進む順（手作業・未着手・着手中・進行中・未リリース）。
  **手が要るものではないので、`needsAttention`（ヘッダーの「手が要るもの◯件」）には加えない。**
  枝と点は破線で描き、実在するブランチのレーンと見分けが付くようにする。
  **`orphanIssues`（ブランチもPRも見つからないIssue）とは別物**で、あちらは「developへマージの段階なのに
  PRが見つからない」異常を隠さないための枠（`ORPHAN_ISSUE_PROGRESS_SET`）。**実装中はそこに含めない**
  （#2386）——押した直後は必ずブランチが無い状態を通るため、異常として警告すると起動したセッションの
  ぶんだけ琥珀の枠が出ていた。**平時はほぼ空になるのを承知で残している**（`Implementation` →
  `Develop PR`はpushとPR作成をトリガーに報告されるため、この進捗のIssueはほぼ必ずPRを持つ）。
  取得済みPRの範囲外・報告だけ進んだといった例外を検知する口として置いてあり、出たときは
  実際に見るべき状態になっている。手作業Issue（`71.manual-step`）は実装するものではないため着手中に混ぜない。
  **手作業Issue（`71.manual-step`）は本文から起点Issueを推定してレーンへぶら下げる**（#1510）。
  GitHubネイティブのサブIssue関係はDBへキャッシュしておらず（`/api/issues/sub-issues`はIssue詳細を
  開いたときだけ取る）、持たせるにはGitHub Appの`sub_issues`Webhook購読の追加とスキーマ変更が要る。
  手作業Issueは本文の`## 関連`へ起点Issueの番号を書く決まりなので、DBキャッシュにある`body`と
  ラベルだけで足りる（`extractManualStepOrigin`）。**本文の先頭から最初の`#番号`を拾うのは誤り**で、
  `## 前提条件`に別Issueへの参照が入るため見出しの中だけを読む。一般のサブIssueは表示しない。
  **「未リリース ◯コミット」はコミット数ではなく中身の差分で決める**（#2316・`unreleasedCommitCount`）。
  `main...develop`の`aheadBy`をそのまま出すと、**リリース直後のリポジトリがすべて
  「未リリース 1コミット」になる**。リリースフローはバンプPR（`release/vX.Y.Z`→develop）の
  head（`$GITHUB_SHA^2`）を`release-main/vX.Y.Z`として凍結してmainへ出すため（#2117）、
  バンプPRを`develop`へマージしたときにできる**マージコミットだけがdevelop側に取り残される**
  ——差分は0ファイルなのに`aheadBy`は1になる（実測: aide v0.14.2 は`ahead_by=1 files=0`で、
  `main`と`develop`のtree OIDはどちらも同じ）。表示だけの問題ではなく、`canTriggerRelease`が
  `aheadBy > 0`で決まっていたため、**出すものが無くても「リリースする」が押せて中身ゼロの
  リリースが1本走る**状態だった。そこで`branches-api.ts`のGraphQLで`compare`の
  `baseTarget`/`headTarget`のtree OIDも取り（**同じ1リクエストに乗るのでAPI消費は増えない**）、
  一致すれば`BranchComparison.sameContent`をtrueにして数を0へ倒す。
  **tree OIDが取れなかった場合はfalse（＝差分があるものとして扱う）へ倒す**——取得の失敗で
  リリースを止めないため。**凍結点（#2117の設計）は触っていない。**
  **本番候補（リリースPR・本番反映中の候補）があるときは、畳んだ行の件数を「候補に入っていない（左・破線）／入っている（右）」へ分ける**
  （#5489・`splitUnreleasedByReleaseCandidate`。振り分けは`splitLanesByReleaseCandidate`と同じ規則で、候補外は総数を超えない。候補が無いときは分けない）。
  **残った数はコミット数ではなく「マージコミット単位の件数」で出す**（#2333・`unreleasedSummary`）。
  通常マージ運用ではPR 1件のマージにつき作業ブランチ側のコミット（1個とは限らない）と
  マージコミットが両方`aheadBy`へ載るため、**コミット数は実質的な作業の件数より必ず多く出る**
  （実測: issue-deckの`main..develop`が12コミット＝マージ6個＋作業6個で、PR単位では6件）。
  そこで同じGraphQLの`compare`から`commits`（各コミットの`oid`・`messageHeadline`・親のOID）まで取り、
  **developの先端から`parents[0]`をたどったfirst-parentの列だけ**を数える
  （`git log --first-parent main..develop`と同じ数。`branches-api.ts`の`toUnreleasedUnits`）。
  **一覧の並び順に依存しない**——GitHubは古い順で返すが、一覧は「その比較に含まれるか」の集合として
  しか使わず、幹をたどる起点は`headTarget.oid`にしている。
  **squash mergeのリポジトリも同じ数え方でよい。** 1PR＝1コミットが幹に載るだけなので、
  マージコミットを持たない列は「直接載ったコミット」（`directCount`）としてそのまま件数になる。
  **バージョンバンプPRのマージだけは件数の本体から外し、「（+バージョンバンプ1件）」として添える**
  （リリースの配管であって出す中身ではないため）。バンプかどうかはマージコミットのメッセージから
  取り込んだブランチ名を読んで判定する（`mergedHeadRefFromHeadline`＋`isVersionBumpHeadRef`）——
  `associatedPullRequests`を引けば確実だが、コミット100件ぶんのネストした問い合わせになり
  1画面ぶんの取得コストが跳ね上がる。
  **数えられないときはコミット数へ落とす**（`BranchComparison.units`が`null`）。該当するのは
  比較のコミットが取得上限（100件）を超えているときと、`headTarget`のOIDが読めず幹をたどれないとき。
  数え落としたまま「◯件」と言い切るより害が小さい。
  **`sameContent`はtree OIDの一致（`main`・`develop`の先端同士の内容比較）でしかなく、`main`が
  `develop`より先行しているリポジトリでは常にfalseになる**（#2678。実例: guchi-apps/vps#209。
  `main`だけが持つ19ファイルの差分で先端同士のtree OIDが永久に一致せず、バンプのマージしか
  無い`develop`が「未リリース1件」のまま消えず、押すたびに中身ゼロのリリースが発行されていた）。
  GitHubのGraphQL `Comparison`型（`Ref.compare`が返す型）には`mergeBaseCommit`・`files`に
  相当するフィールドが無い（`gh api graphql`のintrospectionで確認済み。`aheadBy`・`baseTarget`・
  `behindBy`・`commits`・`headTarget`・`id`・`status`のみ）ため、マージベース基準のtree比較は
  取れない。そこで`unreleasedCommitCount`は`sameContent`に加え、`units`
  （`main`の先行状況を見ずdevelopの先端からfirst-parentでたどるだけなので、`main`がどれだけ
  先行していても影響を受けない）の`mergeCount + directCount`が0ならバンプのみとみなして0を返す。
  `unreleasedSummary`もこの判定に揃え、「tree差分が残る場合だけバンプ件数を本体で数える」安全策
  （#2333時点の判断）は削除した——その状態は「想定外」ではなく`main`先行の正常系だったため。
  **`canTriggerRelease`の判定は`unreleasedCommitCount`（コミット数）のままにしてある**——
  押してよいかは「出すものがあるか」で決まり、件数の数え方を変えたことでリリースの可否が
  動くべきではないため。
  **`develop`を持たないリポジトリでも、この1クエリを失敗させない**（#2364）。`compare`に
  相乗りさせている都合で、`develop`が無いリポジトリ（`docs`・`question`・`uptime-kuma`・
  `claude-config`は単一ブランチ運用）ではGitHubが`Could not resolve head ref 'develop'.`を
  `errors`へ入れて返す。`githubGraphql`は既定で`errors`が1件でもあれば例外にするため、
  **同じクエリに相乗りしていたブランチ存在確認まで丸ごと落ち**、ポーリングのたびに
  そのリポジトリが`failedRepositories`へ入って本番のエラーログが埋まっていた（#2331の
  再起動調査で発見）。**GraphQLのフィールド単位のエラーは`data`を返す**——実際の応答は
  `data.repository`の中で`comparison.compare`だけが`null`になり、`b0`以降のブランチ確認は
  そのまま入っている。そこで`githubGraphql`に`ignoreErrors`（正常な状態でも返るエラーを
  失敗にも警告にもしない）を足し、`branches-api.ts`の`isMissingCompareHeadRef`で
  「`path`の末尾が`compare`」かつ「`Could not resolve head ref`」のときだけ落とす。
  **`allowPartialData`（`check-rollup.ts`・`workflow-tags.ts`が使う）とは別物**——あちらは
  「一部が欠けても残りを返す（＋警告を出す）」で、こちらは「そのエラーが出るのが正常」。
  取り違えると本物の失敗が静かに握り潰される。
  **この画面からリリースworkflowを起動できる**（#1510）。押してよいかの判定は
  `BranchFlowRepository.canTriggerRelease`（リリース用workflowがある・openなリリースPRが無い・
  openなバンプPRが無い・未リリースの変更がある）で決まる。
  **押せないときもボタンを消さず、無効のボタンと理由を出す**（#2711）。以前は
  `canTriggerRelease`がfalseだとボタンごと描画しなかったため、「次のリリース（本番未反映）」と
  出ている束から本番へ出す手段が画面のどこにも無く、**押せないのか操作がそもそも無いのかを
  区別できなかった**。**レーンの束はPR一覧だけからでも組み立てられる**のに対し、
  `canTriggerRelease`はブランチ状況（`GET /api/branch-flow`）が要る——この非対称のせいで、
  ブランチ状況がまだ返っていない・そのリポジトリだけ取得に失敗した状態では、束は
  「本番未反映」と出ているのにボタンだけが無い、という画面になる（#2711の報告がこの形）。
  理由は`lib/branch-flow.ts`の`resolveReleaseBlockedReason`が`canTriggerRelease`と同じ材料・同じ
  順で決め（`branches-unloaded`／`no-workflow`／`release-in-progress`／`nothing-to-release`）、
  文言は`repository-release-button.tsx`の`BLOCKED_REASON_LABEL`が持つ。
  **リリースPR・バンプPRが出ている間は無効のボタンも出さない**——その行が「mainへマージ」
  （`ReleaseMergeButton`）を持っているため、押せる操作の隣に押せない操作を並べることになる。
  **「リリース用workflowがある」は`release-develop-to-main.yml`の実在で判定する**（#1538）。
  当初は`claude-issue-dispatch.yml`の有無（`Repository.hasClaudeWorkflow`）で代用していたが、
  この2つは一致しない——Claude運用には載っていてもリリースフローを持たないリポジトリ
  （例: clip-hive）でボタンが出てしまい、押すとdispatchが404で失敗した。判定は
  `POST /api/repositories/release`と同じ`releaseWorkflowExists`（プロセス内に10分キャッシュ）を`GET /api/branch-flow`
  から通し、結果を`RepositoryBranchStatus.hasReleaseWorkflow`として返す。**取得できていない
  リポジトリはfalse（＝出さない）へ倒す。** さらに`POST /api/repositories/release`側でも起動前に
  同じ判定を行い、workflowが無ければ`release_workflow_missing`を返して日本語の文言を出す
  （キャッシュが古い場合の保険。GitHubの生の404本文からは何が足りないのか読み取れないため）。
  起動そのものはスマホのリリースシートと同じ`POST /api/repositories/release`で、
  [`lib/release-request.ts`](../src/lib/release-request.ts)の`requestRelease`に寄せて2か所が
  同じ結果になるようにしてある。**PCでリリースを起動できるのはこの画面だけ**（#1614でヘッダーの
  ロケットボタンを通知ベルへ置き換えた）。**流れ画面が持つのは起動と、取得済みのPRだけで成立する
  操作と、本番デプロイの状態まで。** バンプPR作成→develop反映→PR作成→mainへマージの4段の進捗
  （`ReleaseProgress`）はPCでは出さず、スマホのリリースシートにだけ残る——ここで全部を追うと
  取得を増やさない前提が崩れる。PCで段階まで見たいときはGitHub Actionsの実行ログを開く。
  **本番デプロイだけを例外にしているのは、PRの情報だけでは誤ったことを言ってしまうから**（#1579）。
  リリースPRがマージされた瞬間に束の見出しが「◯/◯に本番反映」へ変わっていたが、見ているのは
  mainへマージされた事実だけで、そこから`deploy.yml`が数分走り、失敗すればmainに入ったまま
  本番へは出ない。**デプロイが済むまで「本番反映」と書かない**ようにし、実行中・失敗・待ちを
  束の見出しと畳んだ1行に出す（デプロイ失敗は`needsAttention`＝「手が要るもの◯件」に数える。
  デプロイ中は`isProgressing`だがヘッダーの件数には出さない。#2038・#5664）。
  取得は専用の軽いエンドポイント`GET /api/branch-flow/deploy`（mainブランチの`deploy.yml`の
  最新run 1件。`fetchLatestDeployWorkflowRun`）で、**`deploy.yml`を持つリポジトリだけ**を
  対象にする（#2020。元はリリース用workflowの有無で絞っていたが、再デプロイのボタンを足したことで
  リリースの束が無くても状態を出す先ができた。**ボタンを出す条件と同じ条件で絞る**——片方だけ
  `deploy.yml`を持つリポジトリが現れた瞬間に「押せるのに進捗が出ない」が起こるため）。判定（`lib/branch-flow.ts`の`resolveDeployState`）は**直近のリリースPRのマージ時刻と
  runの開始時刻の比較だけ**で、追加の照合は要らない。runが取得できない（`deploy.yml`が無い等）
  場合は状態を出さず従来表示のままにし、**実行が現れないまま15分が過ぎた「デプロイ待ち」も
  打ち切る**（mainへのpushでデプロイしないリポジトリで永久に待ちと言い続けないため）。
  デプロイ状況は**常に自動更新の対象**（`hooks/use-deploy-status.ts`。デプロイが動いている間だけ
  30秒ごと）。消費が釣り合うのは、リポジトリあたりREST 1回であることと、
  `fetchLatestWorkflowRun`がETagの条件付きGETを通す（変化が無ければ304でレート制限を消費しない）
  ため。
  **一度起動したら、バンプPRが現れるまでボタンを押せなくする**（#1548）。起動からPRが現れるまでの
  数十秒は`canTriggerRelease`がtrueのまま残り、その間の連打がworkflowの多重起動になっていた
  （既存のバンプPRがあれば作成はスキップされるが、バージョン判定のClaude実行は毎回走る）。
  起動時刻は端末のlocalStorageへ置き、判定は[`lib/trigger-pending-guard.ts`](../src/lib/trigger-pending-guard.ts)。
  **10分で失効させる**のは、workflowが失敗してバンプPRが1本も作られなかったときにボタンが
  二度と押せなくなるのを防ぐため。サーバー側に押下を記録しないのは、問い合わせるとこの画面の
  前提（取得を増やさない）が崩れるから。
  **起動中は畳んだ1行にも「リリース起動中」の紫のピルを出す**（#1955）。開いたときのボタンにしか
  出ておらず、畳むと押す前と同じ行に戻っていた。保持は[`hooks/use-trigger-pending.ts`](../src/hooks/use-trigger-pending.ts)が
  リポジトリ1件ぶんで1回だけ行い、行とボタンの両方へ配る——同じキーで`usePersistedState`を
  2か所から読むと、押した瞬間の書き込みが互いに伝わらないため。出すのは`canTriggerRelease`が
  trueの間だけにして、リリース完了後も10分残る起動時刻で古いピルが出ないようにしている。
  経過を見る時計（`hooks/use-now.ts`）は**起動時刻が入っている間だけ回す**——このhookは畳んだぶんも
  含めてリポジトリ全件でマウントされるため、既定のまま呼ぶと普段から全件で30秒ごとの再描画が走る。
  「手が要るもの◯件」（`needsAttention`）には数えない。**押す操作の有無ではなく、記録が端末ローカル
  だから**で、数えると同じ画面でも見る端末によって件数が食い違う。
  **この画面から本番デプロイだけをやり直せる**（#2020）。「本番へ再デプロイ」は`main`をそのまま
  出し直す操作（`deploy.yml`を`ref: main`・input無しでdispatchする）で、**リリースとは別物**。
  GitHubのSecretsや環境変数を変えると本番へ反映するのに`deploy.yml`を走らせる必要があるが
  （`deploy.yml`が本番の`.env`をまるごと書き直す）、それまで手段はdevelop→mainのマージだけで、
  出すコードが無いのにリリースを1回まわしていた。押してよいかは`canTriggerDeploy`
  （`deploy.yml`がある・デプロイが動いていない）で決まり、**未リリースの変更の有無は見ない**——
  developとの差分は出ないため、リリースの可否とは関係が無い。デプロイ中に押させないのは、
  `deploy.yml`の`concurrency`が`cancel-in-progress: true`で、重ねると走っている実行を打ち切るため。
  **置き場所はリポジトリの節（レールの凡例の行）で、リリースの束ではない。** 束は畳まれたり
  本番反映済みで隠れたりするので、束に付けると押したいときに画面から消える。
  ボタンは[`repository-deploy-button.tsx`](../src/components/dashboard/repository-deploy-button.tsx)、
  起動は`POST /api/repositories/deploy`（[`lib/deploy-request.ts`](../src/lib/deploy-request.ts)）。
  **一時的な失敗は、人が押す前に1回だけ自動で流し直される**（#2134）。`.github/workflows/deploy-retry.yml`
  （本体は`reusable-deploy-retry.yml`）が`Deploy to Production`の完了を`workflow_run`で購読し、
  失敗したジョブが`build`・`deploy`だけなら`gh run rerun --failed`する。**上限が1回であることは
  GitHubの`run_attempt`が保証する**（rerunは新しいrunを作らず同じrunのattemptを増やすため、
  `run_attempt == 1`のときだけ再実行すればよい。issue-deckのDBへは何も記録しない——デプロイが
  落ちているときにissue-deck自身が落ちている可能性があるため）。再実行は`createdAt`も`event`も
  変えないので、画面で言える材料は`runAttempt`だけ。2以上なら`BranchFlowDeployState.autoRetried`が
  立ち、バッジが「自動で再デプロイ中」「再デプロイしても失敗」になる。設計は
  [multi-agent/auto-repair.md](multi-agent/auto-repair.md)「本番デプロイの一時的な失敗の再実行」。
  **`deploy.yml`があっても`workflow_dispatch`を書いていないリポジトリがある**（portfolio）。
  ファイルの有無からは区別できない（GitHubのworkflow APIが起動条件を返さない）ため、dispatchが
  422で落ちた時点で`deploy_dispatch_unsupported`へ振り分け、「workflow_dispatchを足すと押せる」と
  出す——押し直しても直らないので、起動そのものの失敗と同じ文言にしない。
  起動から実行が現れるまでの数秒は、リリースと同じ仕組み（`useTriggerPending("deploy", …)`。
  失効は3分）でボタンを「デプロイ起動中…」にする。**そのあいだデプロイ状況のポーリングも続ける**
  （`hasUnseenDeployTrigger`）——押した直後は「まだ本番へ出ていない」材料が応答側に無く、
  そのままでは実行が現れても画面が「デプロイ成功」のまま止まる。
  **出し直しの実行を、版が本番へ出たかの判定に混ぜない**（#2020の計画レビュー指摘1）。
  デプロイ状態は最新のリリースの束にだけ乗り、`success`以外だとその版の見出しが「本番反映」から
  「mainへマージ」へ戻る。出し直しは**すでに出ている版をもう一度出しているだけ**なので、そのまま
  流すと走っている間と失敗した後に「出ている版が出ていない」表示になる。runの`event`
  （`push`＝リリースの本番反映／`workflow_dispatch`＝手動の出し直し）で区別し、
  `BranchFlowDeployState.manual`として渡して、**見出しの「本番反映」を取り消さない**。
  バッジの文言も「本番へ再デプロイ中」「再デプロイ失敗」と分ける——同じ「デプロイ失敗」でも、
  版が出ていないのか出し直しに失敗したのかで次にやることが違う。
  **mainへのマージもこの画面から行える**（#1548）。束の見出しのマージボタンは一覧・詳細と同じ
  `PullRequestMergeButton`（`POST /api/issues/pull-request-merge`。merge commit）で、
  `mergeWarnings`がbase`main`のPRに「本番デプロイが走る」警告を必ず返すため確認ダイアログを通る。
  マージ成功後は「マージ済み」で無効のまま残す——再取得が終わるまでの数秒に押せると、
  2回目のマージ要求が飛ぶため。
  **バージョンバンプPR（`release/vX.Y.Z`→develop）はレーンではなく幹として描く**（#1548）。
  レーンとして扱っていたころは、バンプPR本文に並ぶ「今回のリリース対象issue」を
  `linkedIssueNumbers`が拾い、無関係なIssueが対応Issue・関連としてぶら下がっていた。
  openなバンプPRは未リリースの束の`bumpPullRequest`に入り、束の版もそのブランチ名から決まる。
  マージ済みのバンプPRは表示しない（どの版で本番へ出たかは束の見出しが表しているため）。
  この行のマージボタンは**Auto-mergeが効いていないとき（＝滞留しているとき）だけ**出す。
  **「どのバージョンで本番へ出たか」は、追加の取得をせずPRのマージ時刻だけで決める。**
  develop→mainのリリースPRはマージ時点のdevelopをそのままmainへ入れるので、作業PRが
  developへ入った後**最初にマージされたリリースPR**がその変更を運んだことになる。版はその
  リリースPRのタイトル（`v3.17.0をmainへリリースする`。文面は
  `reusable-release-develop-to-main.yml`が作る）から取る。クローズ済みPRの取得は直近30件で
  打ち切っているが、作業PRが取得できていればその後のリリースPRも必ず取得できている
  （後からマージされたPRの方が更新が新しく、先に切り捨てられない）ため、「後続のリリースが
  無い＝本番未反映」と読んでよい。リリースPRを1件も取得できていないときだけ判定不能として
  「バージョン不明」を出す（誤った版を出さないため）。
- **「ブランチ」画面のヘッダーのボタンは「表示リポジトリを編集」と「更新」の2つだけ**（#5452）。
  以前あった「未リリースN件をまとめてリリース」（#2770）・「すべて開く」・「クローズも表示」・
  「省略中のN件を一時表示」（#5087）は、用途が分かりにくいため削除した。「表示リポジトリを編集」は
  設定の「リポジトリ」区分を開く（`onEditBranchView`。PCは`SettingsDialog`、スマホは
  `MobileSettingsScreen`へ`initialSection`を渡し、`key`で作り直して初期区分を反映する）。
  個別の「リリースする」ボタンは各リポジトリの行に残っている。クローズ（未マージ）のレーンは
  常に隠す。
- **ブランチ状況とPR一覧の自動更新は、ユーザーが間隔を選んだときだけ回る**（#1767。
  更新ボタンの右のメニューで「自動更新しない（既定）／1分／5分／10分」。選択は端末の
  localStorage（`issue-deck:flow-auto-refresh-interval`）に残り、間隔は
  [`lib/auto-refresh.ts`](../src/lib/auto-refresh.ts)が持つ）。**既定を「自動更新しない」に
  しているのは1巡の消費が重いから**——ブランチ状況はリポジトリあたりGraphQL 1回、PR一覧は
  リポジトリあたりREST 2回（ETagで304なら消費0）＋CI状態をinstallationごとにGraphQL 数回で、
  26リポジトリを1分間隔で回すとGraphQLだけで毎時1,600ポイント前後（上限5,000ポイント/時）になる。
  回すのは**この画面を開いていて、かつタブが前面にある間だけ**（`hooks/use-auto-refresh.ts`が
  Page Visibility APIで止め、前面へ戻った時点で次の周期を待たずに取り直す）。
  **自動更新の取得では読み込み表示（ボタンの無効化・「読み込み中...」）を出さず、更新アイコンの
  回転（`isRefreshing`）だけを出す。** 周期ごとに操作できなくなるのを避けつつ、画面が勝手に
  変わったときに何が起きたのかが分かるようにするため。失敗も画面に出さない（次の周期で回復する）。
- **Issue詳細は「何を完了させるか」、PR詳細は「変更をどう統合するか」を扱う**（#3333）。
  Issue詳細の対応PRには状態の要約（状態・CI・レビュー・コンフリクト・マージ判定）とPR詳細を開く
  導線（「PR詳細で操作」、マージ待ちの行は「PR詳細でマージ・修正依頼」）だけを置き、**PRを変更する
  操作（マージ・クローズ・レビュー指摘の確認・修正依頼・コンフリクト解消の起動・PR起点の修正
  Issueの起案）はPR詳細だけが持つ。** 以前はIssue詳細の行にも「マージする」（`IssueMergeButton`・
  #1288）・「マージしない」（#2780。PRと一緒にIssueも対応終了で閉じた）とレビュー本文＋修正依頼欄
  （`MergeApprovalActions`・#2914）があり、同じマージAPIを使いながら確認ダイアログと判定
  （PR詳細の`mergeWarnings`・本番マージ判定・リリース内容確認）が2系統に割れ、修正依頼の送信も
  Issue詳細（PC・スマホ）と`issue-deck-shell.tsx`の3か所に同じ手順があった。いまは確認ダイアログは
  `PullRequestMergeButton`、修正依頼の送信は`issue-deck-shell.tsx`の`handlePullRequestFixSessionRequest`
  の1系統。**PR詳細からPRを閉じても元Issueは閉じない**（#3161）——Issueの完了・対応終了は
  Issue詳細のクローズで明示的に行う。PC版・スマホ版でPR操作が戻ってこないことは
  `issue-detail-pr-actions.test.ts`がソースの形で見張る。
- **Issue画面の「対応PR」は複数持てる**（#1339）。
  対応PRの番号はIssueコメント中のPR URLから拾い（[`lib/github/pull-request-link.ts`](../src/lib/github/pull-request-link.ts)の
  `extractPullRequestLinks`）、**1件も見つからないときだけ**Timeline APIのcross-referenceへ
  フォールバックする（`/api/issues/pull-request-link`）。タイトル・状態・CI状態は番号を渡して
  `GET /api/issues/pull-requests`で引き、消費はPR1件あたり1リクエスト（openかつdraftでなければ
  CI状態を足して2）。**コメント中のPR URLは単なる言及も混ざるため**、PR側から推定した対応Issue番号
  （`extractLinkedIssueNumber`）が別のIssueを指すものは
  [`lib/issue-pull-requests.ts`](../src/lib/issue-pull-requests.ts)の`selectIssuePullRequests`が落とす
  （推定できない`null`は残す）。行は
  [`components/dashboard/issue-pull-request-list.tsx`](../src/components/dashboard/issue-pull-request-list.tsx)
  が描き、詳細が取れていない行でも番号とPR詳細への導線は出す。この一覧はIssue本文より上に置く。
  ポーリングするのはマージ待ち かつ CI実行中のときだけで、CIが確定したら自分で止まる
  （`hooks/use-issue-pull-requests.ts`）。
- **詰まったPRの修復は、画面から`POST /api/pull-requests/repair`でGitHub Actionsを起動する**
  （#1293）。ボタンは「CI失敗を自動修正」「コンフリクトを自動解消」の2種類で、マージ待ちPR
  一覧・PR詳細・スマホのリリースシートの進捗に出る。**どのワークフローを起動するかの判定は
  サーバー側**（[`lib/github/pull-request-repair.ts`](../src/lib/github/pull-request-repair.ts)）
  で、`issue-<番号>`のdevelop向けPRは既存の`claude-ci-fix.yml`・`claude-conflict-resolve.yml`へ、
  Issueに紐づかないPR（バンプPR・develop→mainのリリースPR）は新設の`claude-pr-repair.yml`へ
  振り分ける。設計は[multi-agent/auto-repair.md](multi-agent/auto-repair.md)。
  自動レビューが要修正のdevelop向け`issue-<番号>`PRには3つめの「PRを自動修正」
  （`claude-review-fix.yml`。#3363）が出る。**この種類だけはIssueに紐づかないPRへ起動先が無い**
  ため、`supportsRepairKind`でボタンの表示とAPIの受け付けの両方を絞っている。
- **コンフリクトしたPRは、GitHubのイベントを待たずにissue-deck側から巡回して見つける**
  （#2116。判定は[`lib/github/conflict-sweep.ts`](../src/lib/github/conflict-sweep.ts)、IOは
  [`lib/github/conflict-sweep-run.ts`](../src/lib/github/conflict-sweep-run.ts)）。
  サブPCのpollerが1巡ごとに`POST /api/pull-requests/conflict-sweep`（認証は`DISPATCH_SECRET`）を
  叩き、連携済みリポジトリ全部のdevelop向け`issue-<番号>`PRのうちコンフリクトしているものへ
  `claude-conflict-resolve.yml`を`workflow_dispatch`する。**GitHub Actions側の自動検知は
  取りこぼす**——`pull_request(opened)`のイベントが1本も配送されないことがあり
  （guchi-apps/myroom#191）、安全網の`schedule`も15分の指定に対して実測24〜36分でしか走らない。
  **実際に巡回するかどうかを決めるのはサーバー側**（`CONFLICT_SWEEP_INTERVAL_MINUTES`・既定5分・
  0で無効）で、pollerは毎巡素直に呼ぶ。同じPRへは30分（`CONFLICT_SWEEP_RETRY_COOLDOWN_MINUTES`）
  空けるまで起動し直さず、対応Issueに`00.check-user`が付いていれば起動しない（自動解消を断念した
  ワークフローが付けるラベルなので、そのまま「人が見ると決めたもの」の目印にする）。
  設計は[multi-agent/auto-repair.md](multi-agent/auto-repair.md)「issue-deckからの巡回検知」。
- **本番デプロイの失敗は、ブランチ画面とPR詳細で表示し、その場で「本番へ再デプロイ」を押せる**
  （#2020）。失敗を理由にIssueを自動作成しないため、修正が必要な場合は利用者が明示的に起案する。
- iOS配布（`ios-testflight.yml`）の失敗も同じ形で巡回し起票する（#3745。判定・本文は
  [`lib/ios-distribution-failure.ts`](../src/lib/ios-distribution-failure.ts)、IOは
  [`lib/github/ios-distribution-failure-sweep-run.ts`](../src/lib/github/ios-distribution-failure-sweep-run.ts)、
  受け口は`POST /api/repositories/ios-distribution-failure-sweep`）。対象は`Repository`の行を`webview-ios-repos.ts`で絞る
  - 画面からの手動起案（#3784）: ブランチ画面のiOS配布欄が失敗のとき、自動起票済みなら「起票済み（#N）」のリンク（`GET /api/repositories/ios-testflight`の`trackedIssue`）、無ければ「修正Issueを起案」（下書き入りの新規作成ダイアログ。`buildIosDistributionFixIssueDraft`）を出す。人が起票したIssueは`POST /api/repositories/ios-testflight/tracked-issue`（[`lib/github/ios-distribution-failure-register.ts`](../src/lib/github/ios-distribution-failure-register.ts)）で追跡Issueの行として登録し、以後の二重起票の抑止・書き足し・自動クローズは巡回に任せる。リポジトリごとに`open`の行は1件に保つ
- **mainへマージしたのにデプロイが起動しなかったときは、issue-deckが起動し直す**
  （#2703。判定は[`lib/deploy-launch.ts`](../src/lib/deploy-launch.ts)、IOは
  [`lib/github/deploy-launch-sweep-run.ts`](../src/lib/github/deploy-launch-sweep-run.ts)）。
  **GitHubはmainへのマージに対してワークフローを1件も作らないことがある**（実測でmainへの
  マージ55件中1件。guchi-apps/myroom#315では本番が20分間古い版のまま残った）。落ちているのは
  ワークフローの定義ではなく**イベントの配送**なので、`on:`の書き方でも`deploy-retry.yml`でも
  直らない。マージした主体だけがマージコミットのSHAを知っているため、`POST
  /api/issues/pull-request-merge`がmainへのマージを成功させた時点で`DeployLaunchWatch`へ1行置き、
  pollerが1巡ごとに`POST /api/repositories/deploy-launch-sweep`を叩いて照合する。
  **この巡回だけは間隔で間引かない**（遅れがそのまま本番が古いままの時間になる）代わりに、
  見張っている行が無ければGitHubを1回も叩かない。猶予（`DEPLOY_LAUNCH_GRACE_SECONDS`・既定90秒・
  0で無効）を過ぎても実行が無ければ`deploy.yml`を**`main`から**起動し直し（リリースブランチの
  refから起動すると`tag`ジョブが`v<version>`をmain上に無いコミットへ付けてしまう）、マージ済みPRへ
  コメントを残してPush通知を鳴らす。照合は`head_sha`・`head_commit.tree_id`・「mainでマージより
  後に作られた実行があるか」の3つで、treeの取得は起動し直す直前にだけ行う。
  **GitHubの画面から直接マージした場合は見張りが立たない**（SHAを知る側を経由しないため）。
  設計は[multi-agent/release.md](multi-agent/release.md)「mainへマージしてもデプロイが起動しないことがある」。
- **developへのマージ後に取り残された進捗も、issue-deckが巡回して回収する**
  （#2294。判定は[`lib/github/progress-sweep.ts`](../src/lib/github/progress-sweep.ts)、IOは
  [`lib/github/progress-sweep-run.ts`](../src/lib/github/progress-sweep-run.ts)）。上の2本と同じ形で、
  pollerが1巡ごとに`POST /api/issues/progress-sweep`を叩き、間隔
  （`PROGRESS_SWEEP_INTERVAL_MINUTES`・既定5分・0で無効）はサーバー側が決める。
  対象はDB（`Issue.projectStatus`・`state`）から選ぶ。盤面（Project）の全件読みは
  `PROGRESS_SWEEP_BOARD_INTERVAL_MINUTES`（既定60分）に1回の安全網で、その巡回ではDBの分と和集合にする（#5440）。
  `Develop PR`・`Implementation`にいるopenなIssueについて、`issue-<番号>`→developのPRが
  マージ済みなら`Develop`へ進め、`00.check-user`と理由ラベルを外し、マージ完了を通知する。
  マージ済みPRの先端とブランチの先端が食い違う場合は`compare/develop...issue-<番号>`を引き、
  **developへ入らないコミットが猶予（120分）を過ぎて残っていれば`00.check-user`＋`01.check-blocked`で
  人へ渡す**（#1999）。残ったコミットの中身がdevelopの先端に既にあれば取り残しではないので進める
  （#4070。`isResidualAlreadyInBase`）。進めるときマージより後に付いた`00.check-user`は、待つ理由
  （子Issue・前提条件・途中PR・`## 未対応事項`）が残っていれば外さない（`decidePostMergeCheckUser`）。
  ラベルの無い手作業Issueへ`71.manual-step`を付け直すのも同じ巡回で、
  そちらの探し先はDB（`Issue.title`が`[手作業]`で始まりラベルが無いもの）。
  **マージ時に外しそこねた`00.check-user`を外すのも同じ巡回**（#2335。判定は
  `decideStaleCheckUser`）。マージ時の除去は7枚まとめての1回で再試行が無く、GitHubの
  一時的な5xxに当たると次のmainリリースまで確認待ちが残る（guchi-apps/signaly#200で18分）。
  こちらも探し先はDBで、対象は**`Develop`・`Release`にいるopenなIssue**。開いているPRが
  あるIssue・`issue-<番号>`のマージ済みPRが無いIssue・**`00.check-user`が最後のマージより
  後に付いたIssue**（#1968の事後確認）には触らない。設計は
  [multi-agent/labels.md](multi-agent/labels.md)「マージ時に外しそこねた`00.check-user`は
  巡回が外す」。
  **全指摘が対応済み（起票したIssueがすべてclose済み）になったコードレビューIssueを閉じるのも同じ巡回**
  （#3216。判定は[`lib/github/code-review-close-sweep.ts`](../src/lib/github/code-review-close-sweep.ts)、
  IOは`code-review-close-sweep-run.ts`。画面の`対応済み n/n`と同じ`summarizeCodeReviewFindingProgress`を使い、
  再レビュー依頼中・開け直し済みは閉じない。設計は[multi-agent/code-review.md](multi-agent/code-review.md)
  「全指摘が対応済みなら自動でcloseする」）。
  **これは新設ではなくGitHub Actionsからの移設**——`reusable-issue-labels.yml`の
  `develop-merge-sweep`・`manual-step-label`が各リポジトリの15分ごとのcronで動いており、
  Actionsの課金はジョブ単位で1分未満切り上げのため、実測20秒・5秒の2ジョブでも1回の実行で
  2分が課金されていた（privateリポジトリの従量課金のほとんどがこれ）。
  設計は[progress-status-architecture.md](progress-status-architecture.md)「取り残しの回収は
  issue-deck側の巡回が担う」と[github-billing.md](github-billing.md)。
  **対象PRがマージされた修正Issueを閉じるのも同じ巡回**（#3353。判定は
  [`lib/github/fix-issue-close-sweep.ts`](../src/lib/github/fix-issue-close-sweep.ts)、IOは
  `fix-issue-close-sweep-run.ts`）。PR詳細の「修正Issueを起案」（`pull-request-fix-issue.ts`）が
  作る修正Issueは、本文に`対象PR: #NN`マーカーを持つが、レビュー指摘への対応が対象PR側への
  追加コミットとして直接取り込まれることが多く、修正Issue自身は`issue-<番号>`ブランチを持たない。
  そのため上の「本番反映を検知してcloseする」巡回はブランチの有無が前提になっておりこの形を
  拾えず、対象PRがマージされても手動closeを忘れると残り続けていた。探し先はDBの本文検索
  （`body.contains("対象PR: #")`）で、対象PRが実際にマージされたかだけをGitHubへ確認し、
  開け直し済みのものは閉じ直さない。
- **自動修復が「いま走っているか」だけは、GitHubではなくissue-deckのDBが持つ**（#2072。
  `PullRequestRepairRun`と[`lib/github/pull-request-repair-run.ts`](../src/lib/github/pull-request-repair-run.ts)）。
  修復ワークフローは`workflow_run`で起動するため、runの`head_branch`・`head_sha`が対象PRでは
  なくデフォルトブランチを指し、**GitHub APIからは実行と対象PRを結び付けられない**。走っている
  側が`POST /api/pull-requests/repair-runs`（認証は`PROGRESS_REPORT_SECRET`）で開始・終了を
  報告する。PR一覧・PR詳細・リリース進捗はこれを`PullRequestSummary.repairRun`として受け取り、
  `RepairRunBadge`（`components/dashboard/pull-request-badges.tsx`）と通知ベルへ出す。
  終了の報告が届かなかった実行は開始から60分で失効させる。
- **リリースの進捗を出す経路は2本ある。リポジトリ1件の詳細と、全リポジトリ横断のサマリ。**
  詳細は`GET /api/repositories/release`（`hooks/use-release-status.ts`）で、**モバイルの
  リリースシートだけ**が使う（#1614でPCヘッダーのロケットを外したため。シートは一覧の左上の
  リポジトリアイコンから開く。#6446で、リポジトリ名の幅を空けるためにヘッダー右側のロケットと
  使用量メーターを外した）。1回でGitHub APIを
  7〜8回消費するため、開いている間だけポーリングする。横断のサマリは
  `GET /api/repositories/release-pending-merges`
  （`hooks/use-repository-release-statuses.ts`）で、通知ベル（後述。PC・スマホとも
  `NotificationProvider`が1回だけ取る）と**モバイルのリポジトリ一覧のバッジ**（#1117）が共有する。**状態の4値への畳み込み
  （`idle`/`progressing`/`action_required`/`error`）と表示文言は、どちらの経路も
  [`lib/github/release-button-status.ts`](../src/lib/github/release-button-status.ts)の
  `summarizeReleaseStatus`・`describeReleaseStatusBadge`だけを通す**（画面ごとに分岐を書くと
  同じ状態が別の言葉で出る）。横断のサマリは**版数（`package.json`）を取りに行かないため
  `release_pending`（developだけbump済みでdevelop→mainのPRが未作成）を判定しない**。
  リポジトリあたり2リクエスト増えるのに対し、その状態はほぼ常にリリースworkflowのrunが
  実行中か失敗として現れるため。`idle`のリポジトリは応答に含めない。
  **マージ待ちPRを「要操作」（オレンジ強調）にする基準は、バンプPR・develop→mainのリリースPRの
  どちらも「CIが`pending`でなくなった時点」で揃えている**（#1433）。PRが作られた直後はまだ
  マージできないため、押しても弾かれる操作を強調して促さない。`unknown`（`Checks: read`が無い・
  取得失敗）は「要操作」のまま残す（CI状態が取れないだけでマージの導線が消えないように）。
- **通知ベルが、リポジトリ横断で「人の操作が要るもの」を見る唯一の場所**
  （#1614。[`components/dashboard/notification-button.tsx`](../src/components/dashboard/notification-button.tsx)）。
  PCはヘッダー右端、スマホは各画面のヘッダーの実行状況の右隣に置く（#1772）。
  元はリリース専用のロケットボタンだったが、リリースの起動・マージ・版の確認は「ブランチ」画面が
  同じものを持っていたため、**横断で拾えること**だけを残してリリース以外へ広げた。集めるのは
  リリースのマージ待ち・失敗／`00.check-user`／マージ待ちPR（左メニューの「マージ待ち」と同じ
  母集団。Claudeのレビュー・マージ可否の判定が動いているPRは入らない。#2283）／
  `71.manual-step`の4区分。
  - **判定は[`lib/notifications.ts`](../src/lib/notifications.ts)（純粋関数）に閉じ、新しい基準を
    作らない。** 文言・トーンは既存の`describeReleaseStatusBadge`・`CHECK_USER_REASON_TEXT`・
    `filterPullRequestsByView`・`computeManualStepReadiness`から得る。ここで独自判定を書くと、
    同じ状態が画面ごとに別の言葉で出る。
  - **`71.manual-step`は前提条件が満たされたものだけを出す**（#1801。判定は左メニューの
    「ユーザーの作業待ち」と同じ`computeManualStepReadiness`）。先行する変更が本番へ出るまで
    実行できない手作業まで並べると、ベルが「いま人が動けば盤面が進むもの」の集まりでなくなり、
    一覧の行数も左メニューの件数（`actionable`だけを数える。#1763）と食い違う。前提待ちの
    手作業は「ユーザーの作業待ち」ビューに橙の時計付きで残るので、見えなくなるわけではない。
  - **件数バッジと一覧で母集団が違う。バッジ（とツールチップ）は手作業待ちを数えない**
    （#1936。`lib/notifications.ts`の`BADGE_EXCLUDED_GROUPS`・`countBadgeNotifications`）。
    手作業Issueは実行できる状態になってからも数日〜数週間openのまま残るため、数えると常時点灯し
    確認待ち・マージ待ちPRの増減に気づけない。**一覧からは外さない**（横断で手作業待ちを見られる
    場所は他に無い）ので、差は開いたときの見出し（`describeNotificationCount`の
    `1件・手作業待ち1件`）で説明する。
  - **Codexの応答終了は「セッション確認」としてアクション通知へ出す**（#2618）。Codexは
    構造化された確認要求のフックを持たないため、ユーザーへの確認文を出したまま応答が止まっても
    `00.check-user`や質問パネルが作られないことがある。`DispatchSessionView`の
    `ALIVE`・`RESPONDED`・`codexThreadKnown === true`を使い、通知からIssue詳細へ進んで
    既存の「追加指示」で続けられるようにする。`00.check-user`が既に付いているIssueは既存の
    確認待ち通知へ任せて二重表示し、通常のClaude Codeセッションと終了済みセッションは出さない。
  - **追加のGitHub API消費は、閉じている間はゼロ**（開いている間だけ30秒ごとに取り直す。
    #1909。後述）。Issue・PRは`IssueDeckShell`が既に取得済みのものを受け取り、
    リリース状況はロケットが使っていた`useRepositoryReleaseStatuses`をそのまま引き継ぐ。
    **材料を用意するのは`NotificationProvider`だけ**（#1772。
    [`components/dashboard/notification-state.tsx`](../src/components/dashboard/notification-state.tsx)）。
    ベルを置く場所がPCの1か所ではなくなったため、各ボタンが自分でフックを呼ぶとポーリングが
    増える——PCのトップバーは`hidden md:flex`でCSSで隠れているだけで、スマホでもmountされたまま
    だからで、どちらのレイアウトかはJS側から判別できない。
  - **開いている間だけ30秒ごとに取り直し、右上に「いつ時点の内容か」を出す**（#1909。
    [`components/dashboard/notification-refresh-button.tsx`](../src/components/dashboard/notification-refresh-button.tsx)）。
    開いた時点で1回取り、以後30秒ごと（裏に回ったタブでは取りに行かず、前面へ戻った時点で
    取り直す。`hooks/use-auto-refresh.ts`）。**自動更新を持つのは開いた中身の側**——
    ポップオーバー・シートは閉じている間そもそも描かれないので、開いているかどうかを
    Providerへ伝える仕組みが要らない。取り直す先はベルの材料3つで、まとめて呼べるように
    `NotificationProvider`が`refresh`として配る。**PR一覧だけは`refreshInBackground`**
    （#1909。`refresh`だと取得effectが張り直されて`isLoading`が立ち、後ろに開いているPR一覧が
    30秒ごとに「読み込み中...」へ戻る）。**取れなかった周は「最後に取れた時刻」を進めない**
    ——進めると、取れていないのに「たった今更新」と出る。文言・配色（「12秒前に更新・30秒ごと」・
    取得中の回転・3周期落ちたら橙）と見た目は実行キュー（#1773）と共通で、
    [`lib/refresh-status.ts`](../src/lib/refresh-status.ts)と
    [`components/dashboard/refresh-indicator-button.tsx`](../src/components/dashboard/refresh-indicator-button.tsx)
    にある。
  - **同じ操作を2行に出さない。** リリースのマージ待ちとして出したPRと、確認待ちとして出した
    Issueに紐づくPRは、PRの区分から落とす（Issue詳細の対応PRからPR詳細を開けるので
    操作は失われず、左メニューの「確認待ち」件数とも食い違わない）。
  - **自動で進行中のもの（`progressing`・Auto-merge有効でCI成功）は出さない。** 人が何も
    しなくてよいものを並べるとベルを開く意味が薄れる。
  - **TopBarの絞り込みには追随しない。** 横断で見る場所なので、Issue側と同じく絞り込み前の
    集合を渡す（`IssueDeckShell`の`notifiablePullRequests`）。
  - **スマホは中身を共有し、出し方だけを変える**（#1772。
    [`components/dashboard/notification-content.tsx`](../src/components/dashboard/notification-content.tsx)を
    PCのポップオーバーと[`components/dashboard/mobile/mobile-notification-button.tsx`](../src/components/dashboard/mobile/mobile-notification-button.tsx)の
    ボトムシートが共有する。実行キューの`dispatch-queue-content.tsx`と同じ三分割）。
    置き場所は**実行状況（#1638）を置いている画面すべての、その右隣**で、PCの並び
    （実行キュー → ベル → アバター）と同じ順序になる。**遷移先だけはスマホ側が自分で決める**
    ——PCは`pane`を切り替えれば済むが、スマホは`mscreen`を進めないと画面が変わらない。
    ホーム画面の件数・リポジトリ画面のリリースシートという従来の経路もそのまま残る。
- **アプリを閉じているときの確認待ちはPush通知で届く**（#838。
  [`lib/notifications/check-user-push.ts`](../src/lib/notifications/check-user-push.ts)・
  [`lib/notifications/push.ts`](../src/lib/notifications/push.ts)・[`public/sw.js`](../public/sw.js)）。
  ベルとトーストは画面を開いていないと見えないため、`00.check-user`が付いたIssueをOSの通知として
  届ける。登録・解除は設定の「通知」区分（`settings/notification-settings-section.tsx`。PCの
  ダイアログとスマホの設定画面が共有する）で、**購読は端末×ブラウザごと**に1行（`PushSubscription`）。
  - **ラベルが付いた瞬間には送らず、少し待ってから、そのとき残っているラベルを読んで送る。**
    鳴ってからでは取り消せないため。理由は2つで、(1) 実装エージェントがPR作成の直後に付ける
    `00.check-user`＋`01.check-merge`は、10分後に自動マージされてラベルごと消えることがある
    （#1709。トーストは保留で済むがOSの通知はそうはいかない）、(2) 理由ラベル（`01.check-*`）は
    `00.check-user`より後の別リクエストで付く（`dispatch/check-user-labels.ts`）ため、瞬間に読むと
    「確認待ち」としか言えない。待ち時間は既定3分、`01.check-merge`だけ15分
    （トーストの保留上限`CHECK_USER_TOAST_MAX_HOLD_MS`＝10分より長く取り、**自動で消えるものは
    鳴る前に消えている**状態にする）。24時間より古い確認待ちは送らずに畳む（機能を入れた直後や
    購読を後から足したときに、溜まっていたものが一斉に鳴らないように）。
  - **送信済みかどうかは`Issue.checkUserPushSentAt`**。`00.check-user`が付き直すたびに
    `checkUserLabeledAt`とセットでnullへ戻す（落とす口は`github/sync-issues.ts`の
    `upsertIssueRow`だけ）。「nullで、付与から待ち時間が過ぎたもの」が未送信の集合になる。
  - **送る前にこの列を立てて席を取る**（#2300。`reserveCheckUserPush`）。**巡回は同時に何本も
    走る**——下記のとおり呼び口がpollerとWebhookの2つあり、Webhookは`00.check-user`が付くとき
    何件かまとめて届く（ラベルの付与・理由ラベルの付与・計画コメントの投稿）。送ってから記録を
    付けていると、Pushサービスへの往復（数百ms）のあいだに入った別の巡回も同じIssueを未送信
    として拾い、**同じ通知が続けて2件届く**。`updateMany`の`where`に`checkUserPushSentAt: null`を
    含めて更新件数で確定させる楽観的な取り方（`dispatch/jobs.ts`の`claimCandidates`と同じ）に
    しておけば、取り合いが起きても勝つのは1本だけで、トランザクションもロックも要らない。
    送信の成否で記録は戻さない（一時的な失敗のために巡回のたび鳴らし直すより、1件落とす方が軽い）。
  - **落とさないときは、`upsertIssueRow`はこの列を書かない**（#2300）。読んだ値をそのまま
    書き戻すと、`existing`を読んでからupsertするまでの隙間に巡回側が立てた記録を消してしまい
    （Webhookの取り込みと通知の巡回は同時に走る）、次の巡回が同じ通知をもう一度送る。
    **Webhookの取り込みで「変えないつもりの列」を書き戻さない**のは、この列に限らず効く。
  - **常駐プロセスは置かない**（`runManualStepVerificationPatrol`と同じ方針）。巡回を呼ぶのは
    サブPCのpollerが30秒ごとに叩く`POST /api/dispatch/claim`——**ブラウザを開いていなくても回る
    唯一の定期経路**で、画面のポーリングに載せると閉じているときのための通知が閉じている間だけ
    止まる。GitHub Actionsの無人実行はサブPCを介さずにラベルを付けるため、Webhookの受け口
    （`api/webhooks/github`）にも同じ呼び出しを置いてある。どちらも失敗しても本来の処理は続ける。
  - **`public/sw.js`は`src/proxy.ts`のmatcherから除外する。** 除外しないと、Supabaseのセッションが
    切れた状態でのService Workerの更新チェックに`/login`のHTMLが返り、MIMEタイプ不一致で更新が
    落ちる（＝通知が届かなくなる）。`manifest.webmanifest`と同じ扱い。Service Workerは`fetch`を
    扱わない——キャッシュを持つと古い画面が残る事故と、認証済みの応答が漏れる事故を抱える。
  - **届いたpushには必ず通知を出す。表示中かどうかで出し分けない**（#2196）。購読は
    `userVisibleOnly: true`で作っており、**通知を出さないpushが続くとiOSは購読そのものを失効させる**
    （Chromeは代わりに「バックグラウンドで更新されました」を出す）。以前は表示中のウィンドウがあると
    `showNotification`を呼ばずに終えていた（`sw.js`の`hasVisibleClient`）ため、アプリを開いている間に
    `00.check-user`が付くたびにサイレントpushが積み上がり、**閉じているときにも届かなくなりうる**
    状態だった。`visibilityState`はウィンドウが他のアプリの背後にあるだけでも`visible`のままなので、
    PCで開きっぱなしにしている間の通知をまるごと握りつぶしてもいた。タップして開くURLは
    `useReferenceNavigation.openIssue`と同じ形で、PC（`issue`）とスマホ（`mscreen`・`missue`）の
    両方の現在地を載せる。**この分岐を戻さない**ことは`lib/notifications/sw-push.test.ts`が
    **`public/sw.js`を読み込んで偽の`self`で動かして**確かめる（Service Workerはバンドルされない
    素のJSでimportできない）。#2195で入れた`force`（テスト通知だけ抑止を抜ける口）は**新しい
    sw.jsでは読まないが、送信側には残してある**——サーバーの更新と端末のService Workerの更新は
    同時ではなく、古いsw.jsを持ったままの端末では抑止が生きているため（消すと#2195が再発する）。
    全端末が更新されたら`push.ts`の型と`api/notifications/test`から消してよい。
  - **画面内のトーストは既定で出さない**（#4262）。設定＞表示の「確認待ちのトースト通知」（`hooks/use-check-user-toast-enabled.ts`、
    端末ごとのlocalStorage・標準OFF）をONにした端末だけ、`IssueDeckShell`が検知したIssueを積む。
  - **二重に出さないための調整は画面側にある。確認待ちの知らせの出口は端末ごとに1つ**（#2196）。
    `usePushDeliveryState`（`hooks/use-push-delivery.ts`）がこの端末の受け取り状況を判定し、
    OSの通知として届いているあいだは`IssueDeckShell`が画面内のトーストを積まない。判定は
    `describePushDeliveryState`（`lib/push-client.ts`）の純粋関数で、**「届いている」と言い切れる
    ときだけ`delivering`**——判断できないものをそちらへ倒すと、通知もトーストも出ない状態になりうる。
    材料はブラウザ側の購読（`getSubscription`。**`register`はしない**）・`Notification.permission`・
    サーバー側の行（`GET /api/notifications/subscribe`）の3つで、購読を持たない端末はサーバーへ
    問い合わせずに終える。設定画面での登録・解除は`lib/push-subscription-change.ts`の
    ブラウザイベントで伝える（親子関係が無く、渡す材料も無いため状態を持ち上げない）。
    **開いた瞬間の1回で固定しない**——送信時の404/410で購読行はその場で消えるため、開いたまま
    失効するとトーストが止まったままになる。5分ごと（`PUSH_DELIVERY_RECHECK_INTERVAL_MS`）と
    画面へ戻ったときに取り直す。
  - **開いている間の「押せないうちは知らせない」（#2174・#1709）は、OSの通知には効かない。**
    保留を判断しているのは画面側の`resolveCheckUserToasts`だけで、`sweepCheckUserPushNotifications`は
    待ち時間（3分・`01.check-merge`は15分）しか見ない。トーストを止めた端末では、エージェントが
    まだ動いている確認待ちでも付与3分後に鳴りうる。`01.check-merge`は15分がトーストの上限10分を
    上回るのでほぼ揃い、計画の承認・質問への回答はそもそも保留の対象外（`isSessionActivelyWorking`は
    入力待ちのセッションを実行中と数えない）なので、残るのは「`00.check-user`を付けたあとも
    セッションが作業を続けている」場合。**揃えるなら保留の判定をサーバー側（巡回）へ寄せる**
    ことになるため、必要になってから行う。
  - **計画レビュー待ちの保留は、トーストもOSの通知もサーバー側の同じ判定を使う**（#6284）。
    `getIssuesForUser`が`selectPlanReviewHoldKeys`の結果を`Issue.planReviewPending`として載せ、
    `resolveCheckUserToasts`は真の間（10分の上限より優先して）出さずに持つ。画面の別間隔の取得
    （`useDispatchState`のジョブ）で判定しないのは、ラベルを検知した時点で古いと先に出るため。
    トーストは計画の返事待ちが無い場合もレビュー作成中なら持つ（ジョブを積んでから15分まで）。
  - **失効（ブラウザには購読が残っているのにサーバー側の行が無い）を「オフ」と混ぜない**（#2196）。
    送信時の404/410で消された状態で、ユーザーがやることは「登録し直す」。設定画面はこれを専用の
    文言とバッジで出し、`subscribe`は**サーバー側に行が無い購読を`unsubscribe()`してから取り直す**
    （そのまま登録し直すと、画面は「受け取り中」に戻るのに通知だけ届かない）。失効している間は
    トーストが出る側へ倒れるので、通知とトーストの両方が消えることはない。
  - **設定画面を開くたびにService Workerの更新を確かめる**（`use-push-subscription.ts`の
    `registration.update()`）。`register`を呼ぶのは購読するときだけで、ホーム画面から開きっぱなしの
    PWAは読み込み直す機会が無く、通知の出し方を直しても古い版が動き続ける。
  - **テスト通知の結果は「送れた／失効で消した／送れなかった」を区別して出す。** `sendPushNotification`の
    戻り値（`sent`・`removed`・`failed`）をそのまま画面へ出し分ける。失効（404/410）で行が消えた場合は
    登録し直しが要り、一時的な失敗とは次にやることが違う。
  - **VAPID鍵（`VAPID_PUBLIC_KEY`・`VAPID_PRIVATE_KEY`・`VAPID_SUBJECT`）が未設定なら機能ごと
    無効**で、設定画面は「利用できません」を出す。**公開鍵も`NEXT_PUBLIC_`にせず実行時にAPIから
    返す**（ビルドし直さずに鍵を差し替えられる）。iOS・iPadOSはホーム画面に追加したとき
    （standalone起動）しかWeb Pushを許さないので、判定を「未対応」と分けて案内する
    （`lib/push-client.ts`の`detectPushAvailability`）。
- **本番へのマージ待ちもPush通知で届く**（#2376。
  [`lib/notifications/release-merge-push.ts`](../src/lib/notifications/release-merge-push.ts)）。
  develop→mainのリリースPR（`release-main/vX.Y.Z`→`main`）は**対応Issue番号を持たないため
  自動マージが掛からず**、人がマージするまで本番が古い版のまま止まる。それが分かるのは通知ベルと
  バッジだけで、どちらもブラウザを開いていないと見えない。**`deploy.yml`の実行履歴からも
  気づけない**——`main`へのpushでしか走らないため、止まっている間は「直近すべて成功」に見える
  （[docs/multi-agent/release.md](multi-agent/release.md)）。#2230では止まったリリースが
  18時間放置され、そのあいだ`main`は`4.31.0`・`develop`は`4.32.0`のままだった。
  - **判定は`isWaitingUserMerge`（`github/release-button-status.ts`）の1か所を通す。** CIが
    走っている最中・自動マージ可否の判定中は画面も「押す番」にしない（#1433・#2326）ので、
    ここで別の基準を作ると**画面が我慢している最中に通知だけが鳴る**。`release-pending-merges`が
    同じ判定を書き写していたのも#2376でここへ寄せた。
  - **鳴らした記録は`ReleaseMergePushNotice`（リポジトリ＋PR番号＋最後に鳴らした時刻）。**
    巡回の間隔と違って**プロセス内には置けない**——巡回の再実行は冪等でも通知は鳴り直すもので、
    本番はPM2の`max_memory_restart`で落ちることがあり（#2331）、`public/sw.js`は
    `renotify: true`で出すため同じ`tag`でも静かには置き換わらない。確認待ちが
    `Issue.checkUserPushSentAt`へ送信前に席を取っている（#2300）のと同じ役割で、リリースPRは
    Issueに紐づかないため表を分けてある。マージ・クローズされたPRの行は次の巡回が消す。
  - **1回鳴らして終わりにしない。** 気づかれずに残るのがこの待ちの問題そのものなので、
    マージされないあいだは`RELEASE_MERGE_PUSH_RENOTIFY_HOURS`（既定6時間）ごとに鳴らし直す
    （`0`で1回きり）。
  - **`POST /api/dispatch/claim`へは相乗りさせない**（確認待ちの巡回とはここが違う）。あちらは
    ジョブの払い出しで、poller側は`--max-time 30`の中で待ち、失敗するとその巡はジョブを1本も
    取りに行かない。GitHub APIを叩く巡回をそこへ入れると、通知の遅さがそのまま実装セッションの
    起動の遅さになる。**pollerが`--dry-run`で呼ぶのもclaimの側**で、相乗りすると本物の通知が飛ぶ。
    既存3本（コンフリクト・デプロイ失敗・進捗）と同じ専用の受け口
    （`POST /api/repositories/release-merge-push-sweep`）を持ち、間隔は
    `RELEASE_MERGE_PUSH_SWEEP_INTERVAL_MINUTES`（既定10分）でサーバー側が決める。
  - **購読が1件も無ければGitHubを叩かない。** 送り先の無い巡回でレート制限を使わない。
    消費は巡回1回あたり、リリースworkflowを持つリポジトリごとにREST 1回（`main`宛のopen PR一覧）で、
    リリースPRがあるときだけCI状態のGraphQLが1回増える。
  - 種別ごとのON/OFFは**持たない**（設定は購読の有無だけ）。通知する2種類はどちらも
    「人が動かないと止まるもの」で、片方だけ止めたい理由が出ていないため。
- **リリース（本番反映）の完了はDiscordのチャンネルへ埋め込みで届く**（#2725でPush通知として導入し、#4791でSlack投稿へ、#4994でDiscord Webhook投稿へ、#5031でフォーラム投稿へ替え、#5046でテキストチャンネル宛て〈`thread_name`なし。リリース画面リンク付き〉に戻した。投稿は`lib/discord/webhook.ts`の`postWebhookMessage`、投稿先は同ファイルの`loadReleaseDiscordTarget`（`DISCORD_RELEASE_WEBHOOK_URL`）。以下のPush・購読・ミュートに関する記述は#4791より前の経緯で、送り先以外の検知・記録の仕組みは今も同じ。
  [`lib/notifications/release-push.ts`](../src/lib/notifications/release-push.ts)）。
  かつてリリース通知は別アプリ（Signaly）へのwebhookにしか流れておらず、**フリート全体の
  リリースを画面で扱っているissue-deck自身のPWAには届かなかった。** 巡回で新しいリリースを
  見つけ、確認待ち・本番マージ待ち・デプロイ起動漏れと同じ経路に載せる。Signalyは廃止した（#5180）。
  - **判定はGitHub Releaseそのものを見る**（`fetchLatestRelease`。issue-deckがReleaseのAPIを
    呼ぶのはここだけで、他は全部PRとworkflow runを見ている）。「本番へ出た版」を一意に指す
    値はタグしか無く、`releases/latest`は**draftとprereleaseを除く**ので欲しい絞り込みが
    そのまま得られる。取得はETagの条件付きGETを通すため、**リリースが増えない間は
    レート制限を消費しない**。
  - **鳴らした記録は`ReleasePushNotice`（リポジトリごとに1行）。** `releases/latest`は
    「新しいかどうか」を教えないので、記録したタグと違うものが返ったときだけ鳴らす、という
    形でしか判定できない。**記録の無いリポジトリは鳴らさずタグだけ入れる（種まき）**——
    入れずに始めると導入直後の1巡で連携済みリポジトリぶんが一斉に鳴る。あわせて
    `RELEASE_PUSH_MAX_AGE_HOURS`（既定24時間）より古いリリースも鳴らさない。
  - **既存3種と違い「報せるだけ」の通知なので、鳴らし直しを持たない。** 代わりに
    `RELEASE_PUSH_SWEEP_INTERVAL_MINUTES=0`で丸ごと止められるようにしてある。種別ごとの
    ON/OFFのUIはまだ無い（設定は購読の有無だけ）。
  - **本文は`.github/release-notes.md`を読む**（`parseReleaseNotes`）。
    **見出し`# vX.Y.Z`がタグと一致したときだけ載せる**。
    これはリリースの流れの外でファイルが取り残されたとき、**古い文面を新しいバージョンの通知へ
    貼るほうが本文が無いことより悪い**ため。取得に失敗しても通知そのものは出す。
  - `POST /api/dispatch/claim`へ相乗りさせない理由・専用の受け口
    （`POST /api/repositories/release-push-sweep`）を持つ理由は#2376と同じ。
  - **タップ先はブランチ画面**（`pane=flow`・`mscreen=flow`）。押す操作は無いが、本番へ
    出ている版と次に乗るIssueがそこに揃っている。`tag`はリポジトリ＋バージョンで一意に
    する（**マージ待ちと違い1件ずつが別の出来事**で、同じ`tag`にすると前のリリースの
    通知を置き換えてしまう）。
- **用の済んだPush通知は、画面を開いた時点で閉じる**（#2407。
  [`hooks/use-push-notification-cleanup.ts`](../src/hooks/use-push-notification-cleanup.ts)・
  [`lib/notifications/stale-push.ts`](../src/lib/notifications/stale-push.ts)）。`public/sw.js`が
  `notification.close()`を呼ぶのは`notificationclick`だけなので、確認待ちのラベルが外れても、
  リリースPRをマージしても、**通知はタップするまでロック画面に残り続ける**。閉じられるのは
  通知を出したService Workerだけなので、`IssueDeckShell`が`registration.getNotifications()`で
  表示中のものを引き、済んだぶんを閉じる。
  - **鳴らす条件と消す条件を別々に書かない。** 判定は`selectStalePushTags`（純粋関数）に閉じ、
    確認待ちは`isApprovalPending`（＝`check-user-push.ts`が見ているのと同じラベル）、
    本番マージ待ちは「そのPRがopenなPR一覧にまだ載っているか」だけを見る。ずれると
    「まだ済んでいないのに消える」か「済んでいるのに残る」のどちらかになる。CIが落ちたまま
    残っているリリースPRの通知は**閉じない**——押す操作が修正へ変わるだけで、人が動かないと
    止まっているのは同じ（#2376）。
  - **判断できないものは残す側へ倒す。** Issue一覧に載っていない（同期対象外・削除済み）ものと、
    PR一覧の取得に失敗したリポジトリ（`failedRepositories`）のものは触らない。消しすぎると
    知らせが黙って消え、ユーザーには何も起きていないように見える。知らない`tag`（テスト通知の
    `test`など）も対象外。
  - **公開完了の通知は「リリース履歴」を開いたら閉じる**（#6241）。タグは`publish-done:<公開ID>`で、
    判定は`selectViewedReleaseTags`。開いた時点と表示に戻った時点だけで見る（Issue一覧の再取得に
    合わせると、開きっぱなしの画面で届いた知らせが読む前に消える）。「あなたの番」（`publish:<公開ID>`）は
    対応が要るので残す。完了の通知が同じ公開の「あなたの番」を置き換える動きは、送信内容の`replaces`で
    保つ（`public/sw.js`が閉じ、APNsは`apns-collapse-id`に使う）。
  - **閉じられるのは画面を開いた端末の通知だけ。** 他の端末に出ているものはその端末で開くまで
    残る——購読は`userVisibleOnly: true`で作っており、**「閉じるだけのpush」は送れない**（#2196）。
    送信するpayloadへ「いま鳴っているべきタグの一覧」を載せてService Worker側で閉じる案もあるが、
    2つの巡回に全タグの計算が要るうえ、効くのは次の通知が届いたときだけなので採っていない。
  - `register`はしない（`use-push-delivery.ts`と同じ作法）。走らせるのはIssue一覧の
    ポーリングで`issues`が差し替わったときと、画面が表に戻ったとき。中身はローカルの読み取り
    2回だけで、通信もGitHub APIの消費も増えない。
- **画面内のIssue・PRリンクはGitHubへ飛ばさず、IssueDeckの中で開く**（#1260）。リンクは
  `<a href="https://github.com/...">`のまま出しておき、
  [`components/dashboard/github-reference-link.tsx`](../src/components/dashboard/github-reference-link.tsx)
  が通常クリックだけを奪ってアプリ内遷移に差し替える（Ctrl/⌘クリック・中クリックはGitHubを開ける）。
  遷移の実体は`IssueDeckShell`の`openReference`だけが持ち、Markdown本文の中のような深い位置へは
  contextで配る（`github-reference-navigation.tsx`）。**providerが無い場所では素の外部リンクに
  戻るだけ**なので、ダイアログ単体のテストでも壊れない。GitHubは`/issues/<番号>`でPRも開けるため、
  Issue参照はまずDBキャッシュのIssueを探し、無ければPRとして開き直す。PC（`pane`・`pr`・`issue`）と
  スマホ（`mscreen`・`missue`）は現在地の持ち方が別なので、**両方を1回のURL更新で
  進める**（`hooks/use-reference-navigation.ts`。2回に分けると後の1回が前の1回の変更を落とす）。
  「GitHubで開く」ボタン・Actionsの実行ログ・GitHub Appのインストールは、アプリ内に対応する
  画面が無いため外部リンクのまま残している。
- **現在地はURLクエリが正で、履歴を積むのは現在地が変わる操作だけ**（#1396）。URL更新は
  [`hooks/use-history-navigation.ts`](../src/hooks/use-history-navigation.ts)の`navigateParams`に
  集約し、画面遷移（スマホの`mscreen`・`missue`、PCの`view`・`pane`・`prview`・`pr`・`issue`）は
  `router.push`、絞り込み条件（`q`・`state`・`labels`・`assignee`・`sort`・`repos`、スマホの
  絞り込みシート内の操作）は`router.replace`にする。**絞り込みまで積むと、戻る操作が条件の
  巻き戻しに費やされて前の画面へ着かない**（特に`q`は1文字ごとに積まれる）。結果が今のURLと
  同じ更新は行わない（同じURLを積むと戻る操作が2回必要になる）。
- **PC版の選択中Issueも`issue`クエリが正**（#1396）。stateで持つとIssueを開く操作が履歴に
  載らず、戻る操作でアプリの外へ出る。`IssueDeckShell`の`selectedIssue`は
  `issues`＋`issue`クエリからの派生値で、ポーリングや編集の結果は`issues`の更新だけで追従する
  （**選択中Issueに個別の更新処理を足さない**）。`?issue=<id>`で直接開けるのは#688から。
- **アプリ内の「戻る」（ヘッダーの戻るボタン・右スワイプ）は、自分が積んだ履歴があれば
  `router.back()`で巻き戻す**（#1396）。押すたびに新しいエントリを積むと、戻る操作が往復を
  積み上げるだけになりブラウザ・OSの戻るが前の画面へ着かなくなる。共有URLで詳細画面をいきなり
  開いた場合は巻き戻せる履歴が無く、そこで`router.back()`を呼ぶとアプリの外へ出てしまうため、
  戻り先を計算して遷移するフォールバックを残してある。判別に使う深さは
  [`lib/history-stack.ts`](../src/lib/history-stack.ts)が数え、**ズレは必ずフォールバック側
  （アプリの外へ出さない側）に倒れる**ようにしている。ダイアログ（Issue作成・編集・設定）は
  履歴に載せない。戻る操作で入力中の本文が消える方が損失が大きいため。
- **PC版のヘッダー（`topbar.tsx`）にも同じ戻るボタンを置いている**（#1771）。**パソコンで
  アプリとして起動（PWA）するとブラウザのツールバーごと戻る矢印が消え、戻る操作の手段が画面上に
  無くなる**ため。呼ぶのはスマホと同じ`goBackOrFallback`で、**戻るの定義を増やさない**。
  押せるかどうかは`useCanGoBackInApp()`（`lib/history-stack.ts`の`subscribeHistoryStack`を
  `useSyncExternalStore`で読む）で、巻き戻せないときは**隠さずに押せない状態で残す**
  （消すとヘッダーの並びが左右にずれ、隣のサイドバー開閉ボタンの位置が変わる）。
  「更新」ボタン（`mobile-reload-button.tsx`）と同じく`display-mode: standalone`では
  出し分けない（判定に実機差があり、外すと要求そのものが満たされないため）。
- **サブPCへのディスパッチはpull型で、書き込み経路は`/api/dispatch/*`の1本。** 画面はジョブを
  `DispatchJob`へ積むだけで、サブPCのpollerが`POST /api/dispatch/claim`で取りに来る（VPSが
  tailnetに参加しておらず、Tailscale SSHにforced commandが無いためpush型は採れない。#1176）。
  **ジョブの`succeeded`は「tmuxセッションが立った」までで、実装の完了ではない**（以降の進捗は
  Project Statusが持つ）。その後のセッションは`DispatchSession`が持ち、**tmuxのメタデータ
  （poller）とフック（#1219）の両方から埋まる**。入力待ちとRemote ControlのURLはフック側で、
  受け口は`POST /api/dispatch/sessions/activity`（pollerの一括報告とは別。あちらは含まれない
  行を`GONE`へ倒すため）。**セッションの終了だけは`run-issue-session.sh`のtrapが
  `POST /api/dispatch/sessions/ended`へ即時に報告する**（#1321。pollerの巡回は最大75秒遅れ、
  #1311の起動抑止がそのぶん解けないため。trapを通らない経路はpollerが従来どおり拾う）。
  画面は状態を様子より優先する（`lib/dispatch/issue-session.ts`）。
  **エージェント（`DispatchJob.agent`）とClaudeのモデル（`DispatchJob.claudeModel`）は
  ジョブごとに選べる**（#2505・#2717。どちらも「実装を開始」ダイアログで、実行先がサブPCの
  ときだけ欄が出る）。**モデルは`null`が「設定の既定に従う」**で、
  `POST /api/dispatch/claim`が`job.claudeModel ?? 設定`を`claudeLocalModel`として載せる
  ——**pollerは従来どおり`claudeLocalModel`しか読まない**ので、Issueごとの指定を足すのに
  poller側の変更は要らない。GitHub Actionsは設定を全体で読む別経路（`reusable-issue-dispatch.yml`）
  なので、ジョブに積んだ値は届かない。判断の根拠と単価は
  [multi-agent/prompts-and-models.md](multi-agent/prompts-and-models.md)「重いIssueだけ
  モデルを上げる」を参照。
  **「おまかせ」はissue-deckがIssueを読んで選ぶ**（#2723。`lib/claude/model-pick.ts`と
  `POST /api/issues/model-pick`。押したときだけ呼び、AIが使えなければ本文の未解決の判断を見るルール
  （ラベル・分量では昇格しない。#4106）へ倒す。**設定`claudeLocalModel`が`pick`（おまかせ）のときは、モデル欄が出た時点で
  自動で1回呼ぶ**〈#3106。最初の選択は設定の値で、「設定に従う」は削除した。検証は
  `parseClaudeLocalModelSetting`〈`pick`を通す〉と`parseClaudeLocalModel`〈弾く〉に分かれる〉。
  **判定をJevで行うときは、聞くのも出すのもモデルの選択だけ**〈#3255。難しさ・調査の要否・
  確信度はモデルの選択に使っていなかったため、質問ごとやめた〉）。**積むのは決まった具体的なモデル名**で、`auto`（`--model`を付けない＝
  画面の表記は「CLIの既定」）ではない。**そのセッションが実際に使っているモデル**は
  `DispatchSessionView.models`に載り、セッションの行に印として出る——出どころは転記の集計
  （`SessionUsage.models`）しか無く、pollerの報告は5分ごとなので**最初の応答が集計される
  までは空**（`lib/dispatch/sessions.ts`の`resolveSessionModels`）。
  **CodexのセッションにはそのRemote ControlのURLが無い**（#2524）。Codexが出すのは
  `XXXX-XXXX`の**10分で切れるペアリングコード**で、繋がる先も`serverName`＝ホストごと
  （そのホストのCodexセッション全部）。そのため**実行キューのホストのカード**と、
  **Codexで動いているセッションの行**（#2537）の両方に「Codexに繋ぐ」を置き、押すと
  `CODEX_PAIRING`のジョブが積まれてpollerが発行する（判定と表示は
  `lib/dispatch/codex-pairing.ts`、ボタンは`components/dashboard/codex-pairing-control.tsx`を
  2か所から呼ぶ、発行は`subpc-dispatch-poller.sh`の`run_codex_pairing_job`）。
  **セッションの行に置いても、送るのはホスト名だけ**（Issueには紐づかない）で、
  文言だけを「このIssueだけでなく」から始める形に変えている。**コードは資格情報**なので、
  `DispatchJob.codexPairingCode`はログイン必須の画面にだけ出し、期限を過ぎたら
  `expireStaleDispatchJobs`が列ごと空にする。
  **「別のAIで続ける」（稼働中はセッション詳細の中・#6031）は、いまのセッションのやり取りとブランチの状態を引き継いだ新しい
  セッションを別のAI・モデルで起こす**（#3496。使い方の中心はClaudeの枠切れ→Codex CLI）。ボタンとダイアログは
  `components/dashboard/session-handoff-dialog.tsx`（エージェント・モデルのチップは
  `agent-model-chips.tsx`を「実装を開始」と共有。終了したセッションでは復旧メニューの項目から開く・#3516）、枠の使い切り判定とIssueへ残す記録の文面は
  `lib/dispatch/session-handoff.ts`。積むのは`POST /api/dispatch`のLAUNCHに`handoffFrom`・
  `handoffTranscript`を付けたもの（`DispatchJob`の2列。`enqueueDispatchJob`は引き継ぎのときだけ
  生きているセッションで弾かない）。要約の生成は`scripts/lib/session-handoff.sh`、元セッションを止めてから
  起こす順序はpollerの`prepare_handoff_launch`、起動プロンプトへの追記は両ランチャーの
  `session_handoff_append_to_prompt`。**要約を書いてから元を止める・引き継ぎ先は新しい会話で始める**
  など、仕様の全体は[docs/multi-agent/codex.md](multi-agent/codex.md)「別のAIで続ける」。
  **`21.plan-required`のセッションが提示した計画は、`ExitPlanMode`の`PreToolUse`フックから
  `POST /api/dispatch/sessions/plan`へ流れ、Issueのコメント＋`00.check-user`になる**
  （#1342。組み立ては`lib/dispatch/session-plan.ts`。GitHubへ書く経路は`session-escalation.ts`と
  同じで、ラベルを外してよいかの印はホスト側の`<セッション名>.plan`が持つ）。
  **その計画の承認・修正はIssue詳細の画面から送れる**（#2061。計画を投稿したフックが
  `GET /api/dispatch/sessions/plan/decision`を引いて返事を待ち、決まった内容をClaude Code自身の
  許可判定として返す。押す側は`POST /api/dispatch/plan-decision`。値の検証・表示の判定は
  `lib/dispatch/session-plan-request.ts`、DBは`lib/dispatch/plan-requests.ts`、画面は
  `components/dashboard/plan-approval-panel.tsx`。**`send-keys`は使わない**ので
  `docs/multi-agent/gates.md`の禁止に触れず、返事が決まらなければ端末に従来どおりの承認
  プロンプトが出る）。**押す先の案内もアプリの中へ向ける**——一覧の行は「計画を承認」を出して
  Remote Controlの強調（`lib/remote-control-attention.ts`）を下ろし、確認待ちの案内は
  `plan`ターゲットへスクロールさせる（`lib/github/check-user-guidance.ts`）。
  **計画を出し直したときは、同じIssueの直前の計画（`previousPlan`。`listSessionPlanRequests`が付ける）と
  行単位で比べ、追加・変更行を`<ins>`で包んで赤字にする**（`lib/plan-diff.ts`・#5504。表・コードは対象外）。
  **パネルはPC版・スマホ版の両方の詳細に置く**（`plan-approval-mount.test.ts`が置き忘れを捕まえる）。
  **Codexのセッションでは、判断を待つのではなく、issue-deck側から押し込む**（#3218。Codexは
  シェルの実行を30秒で打ち切って完了と解釈しターンを終えるため、`submit-plan.sh`・
  `submit-question.sh`が待っても受け取る当事者がいない。両スクリプトは登録だけして返り、
  判断が決まった時点で`lib/dispatch/codex-decision-notify.ts`が固定文面の`INSTRUCTION`ジョブを積む
  ＝pollerが`codex queue`で次のターンを起こす。修正の内容と回答はIssueコメントから読ませる。
  積めたかどうかは`SessionPlanRequest.deliveryStatus`の`CODEX_QUEUED`／`CODEX_QUEUE_FAILED`として
  計画パネルに出る）。
  **返事を待つあいだの1回のHTTP失敗で降りない**（#2108）。降りるのは届かない状態が
  `SESSION_PLAN_POLL_GRACE_SECONDS`（既定60秒）続いたときだけで、そのときは
  `POST /api/dispatch/sessions/plan/decision`で画面の待ちも畳ませる（畳ませないと、押しても
  誰も受け取らないボタンがカウントダウン付きで残る）。返事待ちを作るかどうかは
  **Issueコメントを投稿できたかとは切り離す**（パネルはDBに保存した計画本文を描くため）。
  **`AskUserQuestion`の選択肢も同じ形で画面から選べる**（#2189。`PreToolUse`フックが
  `POST /api/dispatch/sessions/question`へ質問を送り、`GET /api/dispatch/sessions/question/decision`
  を引いて回答を待って、`allow`＋`updatedInput.answers`として返す＝端末に選択フォームが出ない。
  押す側は`POST /api/dispatch/question-answer`。値の検証・表示の判定は
  `lib/dispatch/session-question-request.ts`、DBは`lib/dispatch/question-requests.ts`、画面は
  `components/dashboard/question-answer-panel.tsx`。**画面から届いたラベルはDBの質問と
  突き合わせてから回答に載せる**——`updatedInput`はツールのスキーマ検証を通るため、質問に
  無い値を載せると回答ごと弾かれる。Issueコメントは**答えたときに1件だけ**書く）。
  **どちらもセッション単位で降ろせる**（#2822。Issue詳細のセッション詳細の「アプリで答える」
  ＝`DispatchSession.answerInApp`。ONのあいだ受け口が待ちを作らないので、フックはすぐ降りて
  Claude Codeが端末へ出したフォームがClaude Codeアプリにも見える。判定と切り替えは
  `lib/dispatch/session-answer-mode.ts`、押す側は`POST /api/dispatch/sessions/answer-mode`。
  **Issueコメント・`00.check-user`・Push通知は変えない**——変わるのは答え先だけ。
  **既定へ戻すのは`POST /api/dispatch/sessions/started`**（pollerの`isRevivedSession`は次の巡回
  まで動かず、`ALIVE`のまま立ち上がり直した行では動かない）。**Codexのセッションでは切り替え
  られない**——同じ受け口を`scripts/submit-question.sh`が共有しているのに、CodexにはRemote
  Controlが無いため答える出口が消える）。
  **`question.question`はMarkdownとして描画しないプレーンテキスト**（`QuestionBlock`の
  `<p>`）。埋め込まれたコマンドだけは`lib/session-question-commands.ts`の
  `extractQuestionCommandBlocks`が取り出し、`question-command-card.tsx`の枠（実行先の見出し・
  折り返し表示・全幅のコピーボタン）で描く（#2818・#5652）。対象は```` ```bash VPS ````の
  ようなフェンス（言語指定の後が実行先。1フェンス＝1枠で、改行や`&&`で分けない）と、1個の
  バッククォートのうち引数付きのコマンド。**実行先は書かれた語だけを読み**、無ければ`ssh`始まりを
  「手元の端末」とする以外は「指定なし」。書き方は`scripts/prompts/`の各プロンプトにある。
  地の文そのものをMarkdown化したわけではないので、太字・リンク等の他の記法は素通りする。
  質問文は回答の照合キーなので、加工は表示（と回答コメント）だけで行い、保存値は変えない。
  **手作業Issue（`71.manual-step`）では、質問が指している手順の中身も同じパネルに出す**
  （#2820。当て方は`lib/manual-step-question.ts`＝引用された手順名で本文の手順を引き、
  質問文の`手順N`は食い違いを弾くのにだけ使う。描くのは手順のMarkdown・実行する端末・
  `manual-step-where-to-run.tsx`の「手元で実行する」で、**当たらなければカードごと出さない**。
  代行できない理由は`describeManualStepExecutionRejection`から取り、アシスタントと同じ文にする）。
  **ローカル実行のコメントをActions同等にする残り2件も同じ経路で書く**（#1119）。起動直後の
  受付コメントは`run-issue-session.sh`が`POST /api/dispatch/sessions/started`へ投げ
  （`lib/dispatch/session-start.ts`）、**Issueに何も記録が残らないまま終わったセッション**には
  終了時に締めのコメントを書く（`lib/dispatch/session-wrapup.ts`。`/sessions/ended`とpollerの
  巡回の両方から呼ばれるが、**自分のマーカーを「記録あり」に数えるので投稿は1回**。
  `00.check-user`は付けない）。インストールトークンの取得は
  `lib/dispatch/installation-token.ts`に寄せてある。
  開発サーバーを起動するセッションは開発サーバーを`tailscale serve`でtailnetへ出し、そのURLも
  同じ経路で報告する（#1265。**出すのはFQDNのみ。serveはHostヘッダーで振り分けるため生IPは404**）。
  かつては複数リポジトリ横断の質問（#1454。`kind`は`CROSS_REPO_QUESTION`）もこのキューで流していたが、
  #5051で撤去した。読み取り用のスナップショット（`scripts/lib/question-refs.sh`）は計画レビュー・
  コードレビューが引き継いでいる。
  **計画の関門（G1）のセッションも同じキューで流す**（#1855。`kind`は`PLAN_REVIEW`）。
  積むのは人ではなく**計画コメントの投稿**（`lib/dispatch/session-plan.ts`の`postSessionPlan`）で、
  この種別だけが自動で積まれる。画面（Issue詳細の承認カード）の「計画をレビュー」は補助の入口
  （`components/dashboard/plan-review-button.tsx`）。**動いているセッションを理由に断らない**
  （計画を出したセッションは承認待ちで生きているのが常態）。
  立ったセッションの停止（`C-c`）・終了（`kill-session`）も同じキューを通る（#1332。`DispatchJob.kind`。
  **pollerはセッション名を`repositoryFullName`/`issueNumber`から組み立て直して突き合わせ、
  受け取った名前をtmuxへ渡さない**）。タイムアウトは定期実行を持たず、enqueue・claim・一覧取得のたびに
  `expireStaleDispatchJobs`が掃く遅延評価。**セッション本数の上限（#1361）で待っていることは、
  pollerが申告する`maxSessions`/`liveSessions`から画面に出す**（#1394。文言は
  `lib/dispatch/queue-summary.ts`。**割り当ての判定はpoller側のままで、issue-deckは表示にしか
  使わない**）。**ヘッダーの実行キューのバッジの数字も同じ`liveSessions`**（#2265。
  `countDispatchQueueBadge`。ジョブの件数はセッションが立った時点で0へ戻るため、
  混み具合を映せなかった）。**順番待ちは`DispatchJob.queuePriority`（既定0）で先頭へ上げられる**
  （#1541。`POST /api/dispatch/<id>/prioritize`。順番待ちは待っているホストのカード内に出し、別ホストへは`POST /api/dispatch/<id>/reassign`で移せる〈#5589。[subpc-dispatch.md](multi-agent/subpc-dispatch.md)「順番待ちはホストのカードの中に出て」〉。払い出しも画面も`queuePriority`降順→`createdAt`昇順で、
  **見えている順番と走る順番を一致させる**。任意の並べ替えは持たない）。
  「どのリポジトリを起動できるか」はサブPCが申告し、
  判定は受け口とpollerが`scripts/lib/local-repo-resolve.sh`で共有する。設計は
  [multi-agent/subpc-dispatch.md](multi-agent/subpc-dispatch.md)。
  **一覧の行には計画レビューの状態バッジ**（作成中／提示済。#3607）が出る。判定は`lib/dispatch/plan-review-list-state.ts`、
  表示は`components/dashboard/plan-review-state-badge.tsx`。**対象判定は`lib/dispatch/plan-review-scope.ts`、種別・打ち止めは`lib/dispatch/plan-review-kind.ts`**（#3765。`requestPlanReview`が使う）。「提示済」はコメントの実在ではなく、成功したジョブ＋`01.check-plan`ラベルで見る
  （`WAITING`は30分で一覧から消えるため）。
- **サブPCで起動するリポジトリは、対象リポジトリ側に何も置かない**（#1224）。契約適合の
  `scripts/start-issue.sh`を持つリポジトリ（issue-deck自身）だけが自前のスクリプトで起動し、
  それ以外はissue-deck側の`scripts/generic-start-issue.sh`（汎用ランチャー）が起こす。
  issue-deck自身の実装プロンプト（`scripts/prompts/implementation-agent.md`）は毎回使う指示だけを載せ、
  一部のセッションしか使わない手順は`docs/multi-agent/implementation-agent-reference.md`へ置いている（#3021）。
  無人実行の`.github/prompts/implement.md`も同じ整理で、必要なときに読む手順は
  `docs/multi-agent/unattended-implementation-reference.md`へ置いている（#3024）。
  ポート帯は`scripts/local-repo-ports.conf`、プロンプトは`scripts/prompts/generic-implementation-agent.md`
  （毎回使う指示だけ。手作業Issueの起票などは`scripts/prompts/generic-implementation-agent-reference.md`へ置き、
  ひな形の索引から絶対パスで読ませる。#3023）。
  **画面の`canStartLocalSession`は「起動コマンドをコピー」のゲートに限定**しており、サブPC導線はサブPCの
  申告だけで判定する。設計は[multi-agent/generic-launcher.md](multi-agent/generic-launcher.md)。
- **そのホストで初めて開くリポジトリは、起こす前に止める**（#1838。`scripts/lib/claude-trust.sh`）。
  Claude Codeのフォルダ信頼確認（`Is this a project you created or one you trust?`）に答えるまで
  セッションは始まらず、その間はフックが1つも飛ばない（#1465）。`start-local-session.sh`・
  `generic-start-issue.sh`が`~/.claude.json`を**読んで**未信頼を見分け、worktreeを作る前に
  「本体チェックアウトで1回だけ答えてください」と出して止まる。**信頼は本体チェックアウトの
  パスに記録される**ためリポジトリにつき1回で済む。**書き換えはしない**（「信頼確認そのものは
  自動化しない」）。判定できないときは通す（fail open。`ISSUE_DECK_SKIP_CLAUDE_TRUST_CHECK=1`で
  丸ごと飛ばせる）。
- **起動したセッションの後始末はpollerの1巡に相乗りさせ、常駐プロセスを増やさない。**
  `scripts/reap-dev-servers.sh`が開発サーバーを（#1223）、`scripts/reap-sessions.sh`が作業の
  終わったtmuxセッションそのものを畳む（#1256）。判定材料は`scripts/lib/session-state.sh`が
  読み書きする状態ファイル（`~/.local/state/issue-deck/sessions/`。`run-issue-session.sh`が
  起動時の記述子を、`session-notify.sh`がフックの最後のイベントを書く）と、gitとGitHubの事実だけで、
  **画面（`capture-pane`）の内容は読まない**。**PRを作り`11.local`も外した引き渡し済みの
  セッションも畳む**（#1541。猶予は`SESSION_HANDOFF_IDLE_MINUTES`。畳まれても
  `run-issue-session.sh`の`--continue`で前回の会話の続きから再開できる）。**猶予待ちのセッションには
  「あと何分で畳むか」を状態ファイル（`.reap`）へ残し、pollerが`DispatchSession.reapAt`として
  運ぶ**（#1817。画面の文言は`lib/dispatch/issue-session.ts`の`describeSessionReap`。
  **判定を画面側へ写さない**——worktreeがcleanか・push済みかはホストにしか無く、写すと必ずずれて
  終わらないセッションに終了予告が出る）。**手作業セッションは
  手作業IssueがOPENのままでも放置で畳む**（#1648・#4973。猶予は`MANUAL_STEP_SESSION_IDLE_MINUTES`〈既定720〉。
  cwdがIssue間で共有されるため`--continue`ではなく、Issueごとに控えたsessionIdで
  `--resume`する。#3033・#4231）。設計は
  [multi-agent/local-quick-start.md](multi-agent/local-quick-start.md)。
- **Pull Requestを人の指示で作るリポジトリは、PRができるまで畳まない**（#2499）。一覧は
  `scripts/local-repo-pr-policy.conf`、判定は`scripts/lib/pr-policy.sh`で、**起動プロンプトを
  組み立てる`generic-start-issue.sh`と回収の`reap-sessions.sh`が同じ関数を読む**（片方だけ
  変えると、PRを作らない前提のセッションが「PRを作らずに終えた」と読まれて猶予5分で畳まれる）。
  今の対象は`guchi-apps/ideas`だけで、構想を同じセッションで練り直す使い方に合わせている。
  画面の「実装プロンプトをコピー」はブラウザで動きconfを読めないため、`lib/prompts/pr-policy.ts`が
  一覧と文面の写しを持ち、ずれは`templates.test.ts`が実物のconfを読んで検出する。設計は
  [supported-repositories.md](supported-repositories.md)「`guchi-apps/ideas`（構想の置き場）」。
- **worktreeの掃除も同じ1巡に相乗りさせる**（#1716・#2123）。pollerは
  `WORKTREE_CLEANUP_INTERVAL_MINUTES`（既定60分・0で無効）の間隔で
  `scripts/cleanup-worktrees.sh --all-repos --yes`を呼ぶ。**足りなかったのは
  判定ではなく起点**で、スクリプトは#1100からあったのに実行の起点がどこにも無く、3日で181本・38GB
  溜まってルートFSが77%に達した。**次に足りなかったのは範囲**で、起点を置いたあともissue-deckの
  worktreeしか見ておらず、汎用ランチャー（#1224）で起こした他リポジトリのworktreeが166本中153本
  まで溜まってルートFSが91%に達した（#2123。`--repo <owner/repo>`で1リポジトリ、`--all-repos`で
  `local-repos.conf`の全リポジトリ）。無人で回すための安全弁が2つあり、(1)起動の準備から30分が
  経っていないworktreeは触らない（`--min-age-minutes`。`start-issue.sh`が作ってからセッションの
  プロセスが立つまでの数分間は削除条件をすべて満たしてしまうため）、(2)残すworktreeの`.next`は
  消す（ビルド成果物で作り直せる。実測で163本が`.next/dev`だけで16GB）。設計は
  [multi-agent/branching.md](multi-agent/branching.md)「掃除を回す起点」。
- **`node_modules`の重複回収も同じ1巡に相乗りさせる**（#2124）。pollerは
  `NODE_MODULES_DEDUPE_INTERVAL_MINUTES`（既定1440分＝1日1回・0で無効）の間隔で
  `scripts/dedupe-node-modules.sh --yes --quiet`を呼ぶ。**掃除と違い同期実行しない**——走査は
  全リポジトリで15分前後かかり、同期にするとその間ジョブの取得が止まる（掃除の上限は5分）。
  `setsid`で別プロセスへ出し、多重起動はスクリプト側の`flock`が防ぐ。まとめてよいかの判定は
  `hardlink`(util-linux)、共有から外すディレクトリは`scripts/lib/node-modules-share.sh`が持ち、
  同じ判定を`generic-start-issue.sh`のシード（worktree作成時の`cp -al`）と共有する。設計は
  [multi-agent/branching.md](multi-agent/branching.md)「`node_modules`の実消費」。
- **開発サーバーの回収は在庫を2通り持つ**（#1525）。PIDファイル（`.dev-servers/issue-<番号>.pid`）
  だけを見ていると、エージェントが手で起こし直した2本目は載らないため存在自体が見えない。
  `scripts/reap-dev-servers.sh`は`/proc`も走査し、動いているプロセスから入る経路を併せ持つ。
  **プロセスの特定はコマンドラインの部分一致で行わない**——`claude`はプロンプト全文をargvに持ち、
  Issue本文の`next-server`という記述に`grep`が当たった実績がある（#1523）。判定は
  `scripts/lib/dev-server.sh`の`dev_server_is_dev_command`（`/proc/<pid>/cmdline`をNUL区切りで
  読み、argvの位置で見る）。**systemd timerは新設していない**（周期ではなく在庫の問題なので、
  足すと同じ役が2つになる）。
- **重いコマンド（テスト・ビルド）は機体全体で同時2本までに絞る**（#2076。
  `scripts/heavy-command.sh`）。`package.json`の`test:unit`・`build`が`flock`で枠を取ってから
  走る。既存の上限（`AppSetting.dispatchConcurrency`・`DISPATCH_MAX_SESSIONS`）は**ジョブの
  払い出しとセッション本数にしか効かず**、立った後の12本が同時にテストを始められた
  （1本でピーク3.24GiB・12スレッド）。枠の置き場はリポジトリの外
  （`${XDG_CACHE_HOME:-~/.cache}/heavy-command`）で、制約が機体にあるため他リポジトリと共有できる。
  1本あたりのワーカー数は`vitest.config.ts`が6に絞る。設計は
  [multi-agent/subpc-dispatch.md](multi-agent/subpc-dispatch.md)「立った後のセッションが走らせるものには上限が無い」。
- **走っているセッション同士の関係を見るのは`scripts/fleet-status.sh`**（#1215）。tmux（一次情報源）・
  worktreeの分岐元SHA・未マージPRの変更ファイルを突き合わせ、**同じファイルを触っている組**を出す。
  既定は人が読む表、`--json`はプロンプトへの差し込み用。整形と重なりの判定は
  `scripts/lib/fleet-status.sh`の純粋関数にあり、tmux・gh・gitを叩くのは入口だけなので、
  出力を固定したfixtureで検証できる（`src/lib/fleet-status.test.ts`）。**LLMを使わず、
  画面（`capture-pane`）も読まない計器**で、判断はしない。計画が前提としたSHAからの変化を見せる
  `scripts/lib/plan-base.sh`（`<!-- plan-base: <SHA> -->`。**止めず、見せるだけ**）と対で、
  設計は[multi-agent/gates.md](multi-agent/gates.md)。**`--root <dir>`で突き合わせ先のリポジトリを
  差し替えられる**（#1218）。GitHub Actionsの計画レビューは他リポジトリからも呼ばれ、そのとき
  このスクリプトは`.shared-prompts/`（issue-deck側のcheckout）に置かれるため、既定のままでは
  呼び出し元ではなくissue-deckの先端を出してしまう。
- **計画の関門（G1）は`.github/prompts/plan-review.md`（無人）と`scripts/prompts/plan-review-agent.md`
  （ローカル。持たないリポジトリは`scripts/prompts/generic-plan-review-agent.md`）の兄弟プロンプト**
  （#1218・#1855）。無人は`reusable-issue-dispatch.yml`の`mode=plan`で計画コメントの投稿直後に
  自動で走る。ローカルは入口が2つで、**計画コメントの投稿を契機に自動**（#1855。
  `lib/dispatch/session-plan.ts` → `DispatchJob`の`PLAN_REVIEW` → poller →
  `scripts/start-plan-review.sh`）と、`scripts/start-reviewer.sh --plan <Issue番号>`で人が起こす
  手動（引数なしは従来どおり成果物の関門G2）。どちらも`fleet-status.sh`の出力を差し込み、
  差し込み方は`scripts/lib/plan-review-prompt.sh`で共有する。
  **承認せず、PR操作もラベル操作も持たない**（`--allowedTools`から外してある。自動の入口も
  Actionsと同じ一覧を渡す）。設計は[multi-agent/gates.md](multi-agent/gates.md)「G1の実装」。
- **届いた計画レビューは、Issue詳細で指摘ごとに読み「反映する／見送る」を選んで送れる**（#3554）。ただし**Jevが採用と判断した指摘はClaude Codeのセッションへ自動で反映される**（#3616・#3648。`lib/dispatch/plan-review-auto-reflect.ts`・採否判定は`lib/claude/plan-review-pick.ts`。指摘がなくなるか、人の修正を挟まない連続上限〈設定＞実行設定〉に達するまで繰り返す。不採用・判断不能・設定OFFなら通知して人が選ぶ。採否が決まった時刻は`DispatchJob.planReviewDecidedAt`で、通知の保留・一覧・承認パネルが同じ`isPlanReviewJobCreating`を読む）。
  どのコメントが未反映のレビューかは`lib/github/plan-review.ts`の`findPendingPlanReviewComment`
  （最新の計画より後で、`plan-reviser`の応答がまだ無いもの）、本文の分解は同じファイルの
  `parsePlanReview`（`**N. 見出し**`で区切り、`- **指摘**`／`- **根拠**`／`- **提案**`と末尾の
  `推奨:`を拾う。書式は3つのプロンプトの「指摘の書式」で指示している）。画面は
  `components/dashboard/plan-review-findings.tsx`で、ローカルの計画は計画承認パネルの中
  （`decidePlan`の`revise`）、無人実行の計画は対応PRより上に単独で出して承認欄の「修正」と同じ
  `handleReject`（`@claude`コメント）で送る。**無人実行向けのカードは`expectsActionsRun`の
  ときだけ出す**（ローカルでも出すと、パネル内のカードと送信ボタンが2つ並ぶ）。
  **各指摘は、閉じている間は指摘＋提案をつないだ要約（`buildFindingSummary`・最大3行）だけを出し、
  「詳細を開く」で指摘・提案・根拠の全文を出す**（#5579。根拠が無く短い指摘には詳細ボタンを出さない）。
  **送る文は番号・見出し・判断・見送る理由だけ**（`buildPlanReviewDecisionRequestText`）。
  本文はレビューコメントを読ませる——引用すると修正の上限（`SESSION_PLAN_REVISION_MAX_LENGTH`）に
  3件ほどで届く。**分けられないレビューは本文を1枚で出し、従来の一括の依頼文
  （`PLAN_REVIEW_REFLECT_REQUEST_TEXT`）に戻す**。見送りの判断はDBに持たず、送った修正の
  Issueコメントにだけ残る。
- **計画レビューのセッションは`<リポジトリ名>-plan-review-<番号>`で、実装セッションの
  `-issue-`規約から外す**（#1855）。pollerのセッション報告・本数の計上・停止／終了の突き合わせは
  すべて`-issue-`に依存しており、混ぜると計画レビューを実装セッションと取り違えて畳む。
  読むのは対象リポジトリの`origin/develop`のスナップショット（コードレビューと同じ
  `scripts/lib/question-refs.sh`）で、**本体チェックアウトを占有しない**（G2の`gh pr checkout`と
  衝突しないため）。フックは付けない（`Stop`フックがそのIssueの`00.check-user`＝計画の承認待ちを
  外してしまうため）。積むのは`21.plan-required`が付いた計画だけ。
- **リポジトリ全体のコードレビュー（#698）は、計画レビューと同じ作りの別の種別**
  （`CODE_REVIEW`。`scripts/start-code-review.sh` ＋ `scripts/prompts/code-review-agent.md`）。
  画面の「コードレビューを実行」（`code-review-dialog.tsx`）がレビューIssueを1件立て、
  依頼コメントを投稿し、ジョブを積む。結果は**そのIssueへの1件のコメント**として返り、
  画面（`code-review-panel.tsx`）が`lib/github/code-review.ts`の`parseCodeReviewReport`で
  指摘カードにする。**結果の書式を変えるときはプロンプトとパーサーを必ず両方直す**
  （片方だけだと、投稿はされるのにカードにならず「レビュー中のまま」に見える）。
  指摘の起票はエージェントに任せず（`gh issue create`を渡していない）、カードの
  「Issueを作成」が**埋めた新規作成ダイアログを開くだけ**にしてある。設計は
  [multi-agent/code-review.md](multi-agent/code-review.md)。
- **他セッションのやり取りを読むのは`scripts/inspect-session.sh`だけ**（#1477）。人が叩いたときに
  1回だけ転記（`~/.claude/projects/<スラッグ>/*.jsonl`）を解決して端末へ畳んで出す読み取り専用の
  道具で、常駐せず、**読んだ結果から対象セッションへ何も送らない**。転記を読む処理をここと
  `session-notify.sh`の外へ広げないこと（Claude Codeの内部仕様に依存しているため）。設計は
  [multi-agent/session-inspect.md](multi-agent/session-inspect.md)。
- **ローカルセッションのトークン使用量は`scripts/session-usage.sh`が集計する**（#2350）。転記の
  `message.usage`を`message.id`で重複除去して足し、種別（実装／計画レビュー／横断質問）・
  Issue番号ごとにAPI換算の目安を出す。**`message.id`で除去しないと約2.5倍に膨らむ**
  （`guchi-apps/question#34`）。集計と整形は`scripts/lib/session-usage.sh`にあり、
  `inspect-session.sh`は見出しの1行（`oneline`）だけを借りる。これも転記を読むが、読むのは
  usageと時刻・作業ディレクトリだけで、**やり取りの中身は出力に載せない**。設計は
  [multi-agent/session-inspect.md](multi-agent/session-inspect.md)「使用量を集計する」。
  **`run-issue-session.sh`が同じ置き場を見るのは「`*.jsonl`が1つでもあるか」だけ**
  （#1541。`claude --continue`を付けるかの判定で、**中身は開かない**）。名前の導き方が変われば
  ヒットしなくなり、新規会話で始まるだけなので、上のルールの主旨（内部仕様への依存を広げない）は
  守れている。
- **セッション別のAPI換算は、計画（Plan mode）・実装の内訳とモデル名も持つ**（#2646）。
  転記に残る`ExitPlanMode`のtool_use呼び出し（`PreToolUse`フックが飛ぶのと同じ行に、
  `message.usage`も同居している）の**最後の出現時刻**を境に、それ以前を「計画」・以降を
  「実装」として振り分ける（計画の修正で複数回呼ばれても最後の1回だけを境に使う）。
  Plan modeを使っていないセッション・Codexの行は`planCostUsd`/`implementationCostUsd`が
  両方nullになり、画面は「区分なし」として合算のみ出す（`inputCostUsd`/`outputCostUsd`の
  内訳・#2626と同じ「集計側で割ってnullable列で運ぶ」形）。
  明細のカードは、区分のあるセッションを「計画立案」と「実装」の2枚に分けて「種別別」と同じ順に
  並べる（#5654。`sessionUsageDetailRows`。金額以外は金額比の按分で、時刻・モデルは2枚とも同じ）。モデル名（`models`列）は
  以前から集計・保存されていたが、画面（`session-usage-panel.tsx`）には出していなかった。
- **ブランチの掃除はローカルとリモートで担当スクリプトが違う**（#1478）。ローカルのworktreeと
  ブランチは`scripts/cleanup-worktrees.sh`（#1100）が、GitHub上のリモートブランチは
  `scripts/cleanup-merged-branches.sh`が扱う。後者は「最新PRがマージ済み」かつ
  **ブランチの現在SHAがそのPRの`head.sha`と一致する**ものだけを消し、`develop`など名前で
  保護する。今後のぶんはリポジトリ設定`delete_branch_on_merge`（適用は
  `scripts/set-delete-branch-on-merge.sh`）が自動で消す。**リモートブランチを消すと無人実行の
  mode判定が変わる**点を含め、設計は[multi-agent/branching.md](multi-agent/branching.md)。
- **個人設定（`~/.claude/CLAUDE.md`・個人skill）の実体は`guchi-apps/claude-config`にあり、
  両機は`~/.claude/`側をsymlinkにして同じファイルを見る**（#1190）。issue-deckが持つのは
  「取り残しに気づく手当て」だけで、`scripts/lib/personal-config-sync.sh`の
  `warn_personal_config_drift`を`start-issue.sh`・`generic-start-issue.sh`が起動前に呼ぶ。
  **警告するだけで起動は止めず、リポジトリが無い環境（Actions・セットアップ前）では
  黙って素通りする。** 設計は
  [multi-agent/personal-config-sync.md](multi-agent/personal-config-sync.md)。
- **セッションへ最初に渡す文面は`run-issue-session.sh`が組み立てる。** 渡すのはプロンプト
  ファイルの中身ではなく「そのファイルを読んで着手せよ」の1文（#1105）と、**概要・オプション・
  開発環境の3行**（#1559。`scripts/lib/kickoff-prompt.sh`）。**概要は先頭150文字までの抜粋で、
  本文全文は載せない**（`ps`に出るのを避ける#1405の判断を引き継ぐ）。オプションの日本語名は
  画面（`src/lib/github/start-implementation.ts`の`START_IMPLEMENTATION_OPTIONS`）と同じもので、
  ずれは`src/lib/prompts/kickoff-prompt.test.ts`が検出する。設計は
  [multi-agent/local-quick-start.md](multi-agent/local-quick-start.md)。
- **エージェントの出力を日本語に揃える指示と、公開リポジトリへ勤務先・業務の情報を書かない指示は、
  起動フラグとプロンプト本文の二層で持つ**（#1395・#6215）。文面の正は`scripts/lib/agent-language.sh`で、
  `run-issue-session.sh`・`start-reviewer.sh`・`start-remote-session.sh`が1本の
  `--append-system-prompt`にまとめて渡す（2回渡すと後勝ち）。そこを通らない無人実行のために、同じ文面を
  `.github/prompts/`・`scripts/prompts/`の「## 出力言語」「## 公開リポジトリへ書かない情報」にも置いている。
  **片方だけ変えない。** 設計は
  [multi-agent/prompts-and-models.md](multi-agent/prompts-and-models.md)。
- **セッションと一緒に動くスクリプト（`run-issue-session.sh`・`session-notify.sh`・
  `scripts/lib/`・`scripts/prompts/`）は、`origin/develop`から取り出した同期コピーから走る**
  （#1274・#1438）。worktreeは毎回`origin/develop`から作られるのに、本体の作業ツリー
  （`~/apps/issue-deck/scripts/`）を新しくするのは人の`git pull`だけで、`scripts/`の修正は
  マージしただけでは反映されなかった（#1438は、承認と同時に`00.check-user`を外すフック設定が
  生成されないという形でこれを踏んだ）。`scripts/lib/launcher-scripts-sync.sh`の
  `resolve_launcher_scripts_dir`が置き場所を決め、`warn_launcher_scripts_stale`が差分を警告する。
  **同期コピーを使うのは作業ツリーが単に古いだけのときに限り、未コミットの変更があれば
  そちらを優先する。作業ツリーには触れない（自動pullはしない）。** 「単に古いだけ」の判定は
  **HEADがリモート追跡ブランチのどれかに含まれているか**で行う（#1583）。`origin/develop`の
  祖先であることを条件にしていた頃は、本体チェックアウトが`main`に乗っているだけで
  同期コピーが丸ごと無効化されていた（`main`のマージコミットは`develop`に含まれないため）。
  入口の`start-issue.sh`とpollerは作業ツリーのままだった（同期コピーから自分を実行し直していた
  横断質問のランチャー・#1583は#5051で撤去した）。経路の表は
  [multi-agent/session-notify.md](multi-agent/session-notify.md)。
- **ディスパッチの画面側（#1180）は`GET /api/dispatch`1本だけを見る。** 起動先の選択・選べない
  理由・積んだ後の状態表示が、この応答（ホストの申告・未完了ジョブ・直近24時間の終了ジョブ・
  同時実行数）で足りる。取得は`hooks/use-dispatch-state.ts`で、**未完了ジョブがある間だけ5秒
  間隔**（それ以外は20秒。#1439でActionsの実行状況ポーリングと揃えた）。押してから起動が
  始まるまでポーリング間隔ぶん待つため、その間の状態が見えないと「押しても何も起きていない」
  ようにしか見えない。**押した本人の画面はポーリングを待たない**——`enqueue`が応答のジョブを
  その場で状態へ足す。画面とAPIで判定が分かれない
  よう、選べない理由は`lib/dispatch/dispatch-job.ts`の純粋関数を両者が共有する（同ファイルは
  Prismaに触れないため、クライアントコンポーネントからimportできる。`lib/dispatch/jobs.ts`は
  できない）。
- **順番待ちのIssueは「未着手」ではなく「実行中」に出す**（#1347）。押してからサブPCの
  セッションが`Implementation`を報告するまで進捗Statusは`Ready`のままで、そのままだと
  起動済みのIssueが未着手ビューに居座り、そこから同じIssueをもう一度選んでしまう。
  Issue一覧（`lib/issues-for-user.ts`）が`DispatchJob.activeKey`（未完了の間だけ
  `owner/repo#番号`が入るunique列）を1本引いて`Issue.dispatchPendingAt`へ合流させ、
  振り分けは`lib/issue-stats.ts`の`filterIssuesByView`で行う（`qaAnswerPendingAt`と同じ形）。
  **Statusは書き換えない。変えるのは画面の振り分けだけ**で、進捗の唯一の正はProject Statusのまま。
  - **振り分けだけでは、行を見ても何が起きているか読めない**（#2449）。移した先で行の見た目は
    押す前とまったく同じで、右上の進捗バー（`WorkflowStepBadge`）はStatusが`Ready`だと
    `getWorkflowStepIndex`がnullを返して何も描かない。そこで**同じ位置・同じ寸法のバー**で
    「順番待ち ◯番目」「起動中」を出す（`components/dashboard/workflow-status-steps.tsx`の
    `QueueStepBadge`。材料は`lib/dispatch/issue-queue-state.ts`が`GET /api/dispatch`の
    ジョブから組み、DBもAPIも増やさない）。**番号の並びは払い出し・実行キューと同じ**
    （`queuePriority`降順→`createdAt`昇順）で、ここだけ別にすると「先頭へ上げる」（#1541）を
    押した結果が一覧に映らない。**順番待ちも起動中も動かさず**、未着手の固定表示＋文言で
    伝える（#4056。現在フェーズが未確定なので、どの区間も実行中として動かすと誤読を招く）。**バーは2つ並べない。** Statusが進んでいる行では`WorkflowStepBadge`へ
    `queue`を渡して添える字（「サブPC・順番待ち 2番目」）にし、どちらを出すかは並べる側
    （`issue-list.tsx`の`renderIssueRow`）が決める。
  同じく**質問Issueは「未着手」「実行中」ではなく専用の「質問」ビューに出す**（#1514）。質問Issueは
  Projectに載らずStatusが常に`Ready`扱いになり、回答を読んで承認した後は`00.check-user`も外れるため、
  ビューが無いとcloseするまで「未着手」に居座る。判定材料はタイトル接頭辞
  （`lib/github/ask-claude.ts`の`isAskRepoQuestionIssue`。`[質問] `と旧形式`質問: `の両方）で、
  ラベルにもStatusにも現れないため`NavView`の`questionOnly`/`excludeQuestions`という専用条件にしている。
  **`excludeQuestions`は`qaAnswerPendingAt`の特例より先に判定する**（順序が逆だと回答待ちの質問Issueが
  「実行中」へ抜ける）。「ユーザーの確認待ち」からは除外しない（回答が届いた合図なので出し続ける）。
  引く側を`lib/dispatch/pending-dispatch.ts`に分けているのは、`lib/dispatch/jobs.ts`が
  セッション経由でGitHub Appの認証（読み込み時点で`GITHUB_APP_*`を要求する）を引きずるため。
  Issue一覧にその資格情報を要求させない。
- **1Password→GitHubのシークレット同期は、issue-deckが書くのではなく対象リポジトリのActionsを
  起動する**（#1309）。設定ダイアログの「1Password → GitHub のシークレット同期」から
  `POST /api/secrets-sync`が`sync-secrets.yml`を`workflow_dispatch`し、1Passwordの読み取りも
  GitHubへの書き込みも対象リポジトリのAction（`reusable-sync-secrets.yml`が
  `scripts/sync-github-secrets.sh`をそのまま実行する）の中で完結する。**issue-deckはSecretsを
  書けないままにする**——16リポジトリを操作する立場のため、書き込み権限を持たせると侵害時の
  影響範囲が全リポジトリのデプロイ用シークレットに広がる（`docs/cross-repo-automation.md`）。
  結果は`POST /api/secrets-sync/report`（認証は`PROGRESS_REPORT_SECRET`。進捗報告APIと同じ値）で
  戻り、`SecretSyncRun`に残る。**保存も表示も件数と項目名だけで、値も値の長さも持たない**
  （長さも手がかりになる）。項目名は失敗・同期・スキップの3種類を残し、画面では行ごとの
  「内訳」で出す（#2022。件数だけでは「値を変えた項目が本当に入ったのか」を確かめられず、
  Actionsのログを開きに行くしかなかった）。**項目名を拾うのは共有ワークフロー側**
  （`reusable-sync-secrets.yml`がログの`ok`/`skip`/`FAIL`の行頭から取る）だが、
  **そのログを出すのは各リポジトリが実体で持つ`scripts/sync-github-secrets.sh`**で、
  タグでは配られない。したがって内訳が空になる経路は2つある——配布先が古いタグを参照している
  あいだと、そのリポジトリのスクリプトが書式を変えたとき。どちらも件数は正しいままなので、
  画面は「項目名が記録されていません」と明示する（0件と読み違えないため）。
  この事情があるので、`ok`/`skip`/`FAIL`と末尾の集計行は**スクリプト冒頭で契約として宣言している**。
  判断は[`lib/secrets-sync.ts`](../src/lib/secrets-sync.ts)の純粋関数、
  DBとの往復は[`lib/secrets-sync-runs.ts`](../src/lib/secrets-sync-runs.ts)。
  **CLIから直接叩く経路とActions経由では、消費する1Passwordの枠が違う**——CLIは個人アカウントの
  セッションで枠を消費しないが、Actionsはサービスアカウント（アカウント全体で1,000件/日）を使う。
  そのため画面側にキーの絞り込み・確認ダイアログ・クールダウン（直近の成功から10分）を置いている。
  **失敗の理由は、失敗したときだけログから消えていた**（#2049）。`run:`の既定シェルは
  `bash -e {0}`で、ステップ冒頭の`set -uo pipefail`は-uとpipefailを足すだけで**-eを打ち消さない**。
  同期スクリプトを素で呼ぶと非ゼロ終了の瞬間にステップが終わり、次行の`cat "$LOG"`にも件数の集計にも
  到達しない。スクリプトは1件でも失敗すれば必ず非ゼロで終わる作りのため、**成功したときだけログが出て、
  失敗したときは`##[error]Process completed with exit code 1.`しか残らない**という、いちばん困る形に
  なっていた（画面にも`同期=0 スキップ=0 失敗=0`としか出ず、「同期処理が始まる前に失敗しました」の
  判定にも誤ってかかった。実際には始まっていた）。終了コードは`|| rc=$?`で明示的に受け、
  失敗時は`::error::`の注釈にも失敗した項目名を出す。失敗経路は実際に走らせないと確かめられないため、
  [`scripts/reusable-sync-secrets.test.mjs`](../scripts/reusable-sync-secrets.test.mjs)が
  YAMLから`run:`本文を取り出し、同期スクリプトをスタブに差し替えて`bash -e`で実行する
  （`scripts/reusable-issue-labels.test.mjs`と同じ形）。
- 独自テーブルを持つのは、既読状態・クイックフィルタ・リポジトリの非表示など
  **GitHub側に存在しない情報だけ**。GitHubにある情報を二重に持たない。

## 時刻を見る判定は`now`を引数で受け取る（描画中に`Date.now()`を呼ばない）（#2398）

ESLintの`react-hooks/purity`が**描画中の`Date.now()`をエラーにする**（`Cannot call impure
function during render`）。「期限を過ぎたら元に戻す」のような**時刻で結果が変わる判定**を
書くときは、次の形にそろえる。

- **純粋関数は`now: number | null`を引数で受け取る。** `null`（現在時刻が未取得）は
  「判定できない」として、**強調しすぎる側へ倒す**（保留なら「効いていない」＝項目を出す）。
  関数の中で既定値に`Date.now()`を入れない
- **呼び出し側は`useNow()`の値を渡す**（[`hooks/use-now.ts`](../src/hooks/use-now.ts)）。
  マウント前は`null`で、サーバーで描いた分とハイドレーション時で結果が食い違わない。
  `now ?? Date.now()`と書くと同じルールに引っかかるので書かない
- **開いた瞬間の時刻が要る部品は、イベントハンドラで刻む。**
  [`snooze-menu.tsx`](../src/components/dashboard/snooze-menu.tsx)は選択肢の日付
  （「明日まで 8/28」）を出すために時刻が要るが、`useNow()`は30秒間隔なので開いた瞬間には
  遅れうる。`onOpenChange`（＝イベント）の中で`Date.now()`を読んで状態に置く。**イベント
  ハンドラの中なら`Date.now()`は呼んでよい**
- **日付の境界をまたぐ組み立ては[`lib/format-date-time.ts`](../src/lib/format-date-time.ts)を通す**
  （`startOfJstDayMs`）。`getDate()`で「明日の0:00」を作ると、UTCで動く本番・CIでは境界が
  9時間ずれる

## GitHub Actionsの実行の「進み具合」と「所要時間」（#2777）

デプロイ・CIの内訳（[`lib/workflow-run-progress.ts`](../src/lib/workflow-run-progress.ts)・
`GET /api/workflow-runs`・[`WorkflowRunProgressPanel`](../src/components/dashboard/workflow-run-progress-panel.tsx)）
を触るときに要る前提。

- **runには完了時刻のフィールドが無い。** 所要時間は`updated_at - run_started_at`で求める
  （`WorkflowRunStatus`も同じ求め方）。`updated_at`は完了で止まるので、これが実質の終了時刻になる。
- **見込みは「成功した実行だけ」の中央値**（`fetchRecentSuccessfulRuns` → `medianMs`）。失敗・
  キャンセルは途中で打ち切られた時間なので、混ぜると見込みが実際より短くなる。**平均にしない**
  ——ランナーの待ちが長かった1回に引きずられ、いつまで待っても「あと少し」にならない見込みになる。
  実績が3件に満たないときは**見込みを出さない**（外れた数字を出すと、以後その数字ごと信用されなくなる）。
- **ジョブ単位の実績を全体の見込みに足し込まない。** CIのジョブは並列に走るため、合計すると実際の
  倍以上になる。ジョブの実績は待ちの行へ「通常 ◯分」と添える目安にだけ使い、全体はrun単位の中央値で見る。
- **`/actions/runs/{id}/jobs`の`steps`は、キューに入っただけのジョブでは返らないことがある。**
  `job.steps.find(...)`はそこで落ちるので、`GithubApiWorkflowJob.steps`は任意にしてある
  （`workflow-run-jobs.ts`が`?? []`で受ける）。
- **キュー待ちのジョブの`started_at`は開始前の時刻**（GitHubがキュー投入時刻を入れる）。そのまま
  経過時間にすると、待っているだけのジョブが何分も走っているように見える（`jobElapsedMs`が
  `queued`を除いているのはこのため）。
- **CIの内訳の行は、run 1本のジョブではなく`statusCheckRollup`のチェック一覧から作る**
  （`ciChecks` → `toCiRunProgress`）。`CiStateBadge`が表しているのは`ci.yml`単体ではなく
  **運用自動化を除いた全チェックの集約**で、mainへのリリースPRでは`version-tag-check.yml`の
  ジョブも入る。run 1本だけを開くと「バッジは失敗・内訳は全部成功」という食い違いを作れる。
  チェックの`name`・`detailsUrl`・`startedAt`・`completedAt`は**CI状態と同じ1回のGraphQL**で
  取れるので、内訳のためにGitHub APIは増えない（run側は現在ステップと見込みを足すためだけに使う）。
- **外部CIのcommit status（`StatusContext`）が混ざるときは内訳を出さない。** 名前も時刻も
  持たないため行にできず、並べると「バッジは失敗なのに行は全部成功」に見える。
- **見込みを出せるのは、チェックが1本のrunに収まっているときだけ。** 複数のワークフローに
  またがっているのに1本ぶんの中央値を出すと、必ず短く出る。
- **run idは`detailsUrl`から取る**（`extractRunIdFromDetailsUrl`）。読めなければnullにし、
  内訳を出さない側（従来どおりバッジだけ）へ倒す。
- **内訳の取得はパネルを開いている間だけ。** 閉じている間は1回も呼ばない。過去の実績は
  ワークフロー単位で10分キャッシュする（[`lib/github/workflow-run-baseline.ts`](../src/lib/github/workflow-run-baseline.ts)）。

## Radixのポップオーバーをドロップダウンメニューの中に置くと、マウスを動かしただけで閉じる（#2458）

**Radixのメニューは、マウスが乗った項目へフォーカスを移す**（`MenuItem`の`onPointerMove`が
`item.focus()`を呼ぶ）。メニュー項目をトリガーにしたポップオーバー（`Popover`）を開くと、
その項目はポップオーバーの外側にあるため、**マウスを少し動かしただけで
「フォーカスが外へ出た」と判定され、`DismissableLayer`の既定の自動クローズが走る**。
Issue詳細の⋯メニューの「いまは実施しない」がこれで、パソコンからは選択肢を押す前に必ず
閉じてしまい、機能ごと使えなくなっていた（スマホは`pointermove`が飛ばないので気づけない）。

- **直し方は`PopoverContent`の`onFocusOutside`で、メニューの中への移動だけ`preventDefault()`する**
  （[`snooze-menu.tsx`](../src/components/dashboard/snooze-menu.tsx)）。
  `event.detail.originalEvent.target`が`[data-radix-menu-content]`の中かで見分ける。
  丸ごと止めると、単独で開いたとき（一覧の行・保留中の帯）にフォーカスが外れて閉じる
  挙動まで消える
- **クリックのほうは直さなくてよい。** ポップオーバーの中身はポータルへ出ても**Reactツリー上は
  メニューの子**なので、`DismissableLayer`の「自分のReactツリーの中か」の判定に引っかかり、
  親メニューは`pointerdown`で閉じない
- **選び終えたら親メニューも閉じる。** 項目の`onSelect`で`preventDefault()`してメニューを開いた
  ままにする作りなので、選択後に閉じるには**親の`DropdownMenu`の開閉を画面側で持つ**
  （`issue-detail.tsx`・`mobile-issue-detail.tsx`の`isMoreMenuOpen`）
- **jsdomで再現できる。** `hasPointerCapture`等を補ったうえで、メニュー項目へ
  `fireEvent.pointerMove(..., { pointerType: "mouse" })`を送るとRadixが`focus()`を呼び、
  直す前のコードでは選択肢が消える（`issue-detail.render.test.tsx`）

## 条件付きで消えるアイコンボタンは、隣の`flex-1`要素の幅を変えてしまう（#2685）

**幅%ベースの棒グラフ・進捗バーを`flex-1`要素の中に置き、その隣に条件付きレンダリング
（`{condition && <Button/>}`）のアイコンボタンを並べると、ボタンが消える行だけ`flex-1`要素が
広がり、中の棒グラフの見た目の長さが他の行とそろわなくなる。** 「AI使用量」画面の
「Issue・PR別」一覧（[`session-usage-panel.tsx`](../src/components/dashboard/session-usage-panel.tsx)の
`IssueGroupRow`）で、Issue番号もPR番号も特定できない行だけ「Issueを開く」ボタンがDOMごと
無く、棒グラフのレールだけ右へ伸びていた。

- **直し方はボタンをDOMごと消さず、常に同じ寸法で描画したうえで`disabled`・
  `aria-hidden`・`invisible`クラスで見た目とキーボード操作だけを消す。** 同じパターンは
  [`issue-detail-section.tsx`](../src/components/dashboard/issue-detail-section.tsx)の
  Chevronなど他にもある
- **jsdomのテストで`invisible`クラス自体は検証できない**（テスト環境にTailwindのCSSは
  適用されないため）。存在確認とインタラクション不能の確認は`aria-hidden="true"`・
  `disabled`属性で行う。デフォルトの`getByRole("button", ...)`は`aria-hidden`要素を
  自動で除外するため、見えるボタンだけを数える既存の書き方はそのまま通る
- **`Button`の`size="icon"`（`size-11 md:size-8`）に`className="size-N"`を渡すと、
  ブレークポイントによって実際の寸法が変わりうる**（`tailwind-merge`は`md:`付きクラスと
  無印クラスを別グループとして扱うため、無印側だけ上書きされ`md:`側は残る）。
  プレースホルダーを別要素で用意せず**実ボタンと同じ`<Button>`をそのまま常時描画**すれば、
  この挙動があっても寸法は常に一致する

## ダイアログの初期値を開くたびに作り直すなら、`useEffect`ではなく条件付きレンダリングでマウントし直す（#3009）

**`open`が変わったときに`useState`の値を作り直したくて`useEffect(() => { if (open) setState(...) }, [open, ...])`
と書くと、ESLintの`react-hooks/set-state-in-effect`に引っかかる。** エフェクト内での同期的な
`setState`はカスケードするレンダーを招くため非推奨（旧`pull-request-fix-session-dialog.tsx`〈#3965で削除〉で実際に発生）。

- **直し方はダイアログの中身を条件付きレンダリング（`open && <Dialog.../>`）にし、
  `useState(initialProp)`をマウント時の初期値としてだけ使う。** 開くたびに新しいコンポーネント
  インスタンスとしてマウントされるので、その時点の`initialProp`で初期化し直される
- Radixの`Dialog`は`forceMount`を渡さない限り、閉じている間は元々中身をDOMから外している
  （`Presence`によるアンマウント）ため、条件付きレンダリングを重ねても見た目の挙動は変わらない

## 「修正をセッションへ送る」の送り先判定は、画面ごとに前段の絞り込みを足して再利用する（#3009）

**送り先の判定関数は「セッションの記録」だけを材料にし、画面ごとの条件（PRがopenか・要修正か・
元Issueが1件に絞れるか）は呼び出し側の前段で絞る。** #3009では旧`resolvePrFixRequestRoute`
（#3965で削除）を、#5493では`resolveReviewFixSessionRoute`
（[`review-fix-session.ts`](../src/lib/dispatch/review-fix-session.ts)）をこの形にしてあり、
PR詳細（`deriveReviewAction`が前段）とIssue詳細（`selectReviewFixPullRequest`が前段）が同じ関数を使う。
**送り先判定を増やすときは、既存の判定関数を複製・改造せず、呼び出し側で前段の絞り込みを足せないかを
先に検討する。**

## Prismaの`upsert`は「同時に2回来る」を吸収しない（#2154）

**複合ユニークキーに対する`upsert`はMySQLでは1文にならない。** PrismaはSELECTしてから
INSERTかUPDATEを選ぶため、同じキーへ同時に2本届くと**どちらも「無い」を見てINSERTへ進み、
片方が`P2002`（ユニーク制約違反）で落ちる**。実測で確認した（3本同時に投げて1本が500）。

同じキーへ複数の経路・複数のプロセスから書きうる受け口では、`upsert`を`try`で包み、
`P2002`を捕まえたら`update`へ回すこと（`lib/dispatch/session-artifacts.ts`の
`saveSessionArtifact`）。**`instanceof PrismaClientKnownRequestError`ではなく`code`で判定する**
——生成物の版が変わったときに静かに外れ、外れると「2回届いた方」が500として捨てられる。

**「同時に2回来る」は珍しくない。** セッションのフックは、issue-deck自身のworktreeでは
`--settings`（`run-issue-session.sh`）と`.claude/settings.json`（#1456）の両方に
`PostToolUse`が登録されており、1回の操作で2回走る。

## 画像・アーティファクトはVPSのローカルディスクに置く

- `POST /api/issues/images` … ログイン必須。**`Authorization: Bearer IMAGE_UPLOAD_SECRET`でも受け付ける**（#3507。AIDEのMCPツール用。認証は`lib/images/image-upload-auth.ts`。ヘッダが付けばBearerだけを見てCookieへフォールバックせず、未設定なら503`not_configured`。`PROGRESS_REPORT_SECRET`・`DISPATCH_SECRET`は流用しない）。`uploads/images/` へUUID名で保存する。
  **受け付ける形式はPNG・JPEG・GIF・WebP・SVG**（#3286）。SVGは拡張子・MIMEを名乗るだけの
  HTMLなどを保存しないよう、先頭が`<svg`（XML宣言・コメント・DOCTYPEは読み飛ばす）かを
  `looksLikeSvg`（`lib/uploaded-images.ts`）で確かめ、外れたら415`invalid_svg`を返す。
  **SVGの扱いは他の形式と3点違う。** (1) 配信（`GET`）にだけ`Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; sandbox`と
  `X-Content-Type-Options: nosniff`を付ける（`<img>`経由なら実行されないが、URLを新しいタブで
  直接開くと同一オリジンでスクリプトが動きログインCookieの権限で実行され得るため。中身の無害化は
  しない）。(2) 入力欄のサムネイルは市松の地に全体を出し「SVG」の印を付け、**「書き込む」は出さない**
  （書き込みはcanvasを介してPNGへ描き出すため。判定は`isSvgImageUrl`）。(3) 「書き込みから変更内容を
  読み取る」（`lib/claude/image-extract.ts`）はSVGをAnthropic APIへ送らず外す（送ると400になる）。
  AIの取得（`scripts/fetch-issue-images.sh`）はSVGも保存し、`Read`でXMLテキストとして読める。
- `GET /api/issues/images/[filename]` … **ログイン中の本人か、共有シークレットを持つAIだけに返す**
  （#2967）。以前は未認証で、GitHub.com側のIssue画面でも表示できたが、**URLが公開リポジトリの
  本文に載るため誰でも中身を見られた。** 読めるのはログインCookie・`Bearer PROGRESS_REPORT_SECRET`
  （無人実行）・`Bearer DISPATCH_SECRET`（サブPCのローカルセッション）の3つで、未認証なら
  ファイルの有無にかかわらず401。GitHub.comは画像を匿名のプロキシ（camo）経由で取るので、
  **GitHub上では代替テキストだけが出る**（意図どおり）。`Cache-Control`は`private`。
  UUID形式のファイル名だけを許可してパストラバーサルを防ぐのは従来どおり。
- **AIは`scripts/fetch-issue-images.sh`で鍵を付けて取得し、保存先を`Read`で開く。** 無人実行は
  Claudeステップの前に`reusable-issue-dispatch.yml`がIssue本文・コメントの画像を
  `/tmp/issue-images/`へ落としておく（**鍵をClaudeの環境へ渡さないため**。Claudeには`curl`が
  許可されている）。スクリプトは**鍵を設定の`APP_BASE_URL`にしか送らず**、URLからはファイル名
  だけを取り出す（本文に紛れた別ホストのURLへ鍵を送らない）。
  **拡張子の欠けたURL（`.../images/<UUID>`）も拾い、配信側が受け付ける拡張子を順に試して取得する**
  （#5425。エージェントは本文のURLを写すときに`.png`を落とすことがあり、以前は「見つかりませんでした」
  で終了コード0になって画像を見ないまま作業が進んでいた）。画像URLらしき文字列があるのにファイル名を
  読み取れないときは終了コード2で失敗を返す。
- `GET /api/issues/images`（一覧）・`DELETE /api/issues/images/[filename]`（削除）…
  **どちらもログイン必須**（#2462）。一覧はファイル名をまとめて明かし、削除は取り消せないため、
  配信と違ってシークレットでは通さない。ファイル名の検証は
  [`lib/uploaded-images.ts`](../src/lib/uploaded-images.ts)の
  `UPLOADED_IMAGE_FILENAME_PATTERN`が唯一の正で、一覧・配信・削除の3つが同じものを読む
  （写すと片方だけ緩んだときに防波堤が崩れる）。**置き場のパスの正は
  [`lib/images/image-storage.ts`](../src/lib/images/image-storage.ts)**（#2475。受け口ごとに
  `path.join(process.cwd(), "uploads", "images")`を写していたのをやめた）。
- 画面は設定の「画像」区分（[`settings/images-section.tsx`](../src/components/dashboard/settings/images-section.tsx)）。
  サムネイルの×で1枚ずつ消す。**削除するのはVPS上の実ファイルだけで、その画像を貼った
  Issue本文・コメントのMarkdownはGitHub側に残る**（貼り付け先では画像が表示されなくなる）ため、
  確認ダイアログでそれを伝えてから消す。
- **消しても「もう見られない」とは言い切れない。** 配信は`Cache-Control: immutable`で1年
  キャッシュさせ、GitHub.com側のIssue画面は画像プロキシ越しに表示するため、原本を消しても
  すでに開いた画面・GitHub側の表示はしばらく残る。確認ダイアログはその前提で文面を書いてある。
- **サムネイルは原本をそのまま縮めて出している**（配信APIに縮小版を作る経路が無く、1枚10MBまで
  受け付ける）。一覧は`loading="lazy"`＋表示件数24枚ずつの「さらに表示」で区切ってあり、
  一覧API自体は全件返す（区切りを画面側に置いているので、古い画像が消せなくなることはない）。
- `uploads/` は`.gitignore`済みで配布物にも含まれず、デプロイ（VPSの`app-deploy-gate`。#4804）の
  クリーンアップ対象（前回の配布物に入っていたファイルと固定の一覧）にも入っていないため本番で永続する。
  **配布物（`deploy.yml`の`Create archive`）に `uploads` を入れると、次回のデプロイでユーザーがアップロードした画像が消える。**

### 「使っていない画像」は参照の索引で判定する（#2475）

**画像に持ち主・貼り付け先の記録が無いのが元の制約だった。** コメント本文もDBに持っていないため
「未使用」を判定できず、一覧に貼り付け先を出していなかった。#2475でその索引
（`UploadedImageReference`）を巡回で作り、容量の可視化と自動削除を載せた。

- **索引の収集元は2つだけ**（[`lib/images/image-references.ts`](../src/lib/images/image-references.ts)）。
  Issue本文はDBの`Issue.body`（GitHubのキャッシュなのでAPIを使わない・毎回全部読み直す）、
  コメントは`GET /repos/{owner}/{repo}/issues/comments`を`since`で差分取得する。
  **見ていないのはPR本文・PRのレビューコメント・リポジトリ内のファイル・投稿前の下書き・
  GitHub外への貼り付け**で、そこに貼った画像は「未使用」に見える。この一覧は画面にも書く
  （書かないと「未使用＝安全に消せる」と読まれる）。
- **`UploadedImageReference`に外部キーを張らない。** `Issue.repository`は`onDelete: Cascade`で、
  リポジトリの連携が外れると（`repository-sync.ts`の`deleteMany`）Issue行が全部消える。
  FKを張ると参照も道連れになり、GitHub上では今も表示されている画像が一斉に「未使用」へ変わる。
  **参照は消えずに古びる方が安全**。行を消すのは「その参照元をもう一度読んで、そこに画像が
  無くなっていた」ときだけで、読まなかった参照元の行には触らない。
- **コメントのカーソル（`Repository.imageCommentScanAt`）に巡回の開始時刻を書かない。**
  ページ数の上限（1リポジトリ10ページ＝1,000件）で打ち切る作りなので、開始時刻を書くと
  打ち切った残りを丸ごと飛ばす。書くのは**読み終えた最後のコメントの`updated_at`**で、
  `since`の境界が仕様上`>`か`>=`か保証されていないぶん1分戻して重ねて読む
  （`nextCommentScanCursor`）。並びを`sort=updated&direction=asc`で固定するのも同じ理由で、
  `desc`にするとページングの最中に更新された項目を読み飛ばす。
- **「全部読み終えた」は毎回計算する**（`isImageScanComplete`）。フラグを1つ持って立てっぱなしに
  すると、マイグレーション直後やバックアップからの復元直後に「全件確認済み・参照0件」という
  最悪の状態が成立し、次の巡回が全部消しにかかる。`AppSetting.imageScanCompletedAt`に
  `@default(now())`を置いていないのも同じ理由。
- **自動削除はいきなり消さず、`uploads/images/.trash/`へ`rename`する**
  （[`lib/images/image-storage.ts`](../src/lib/images/image-storage.ts)）。ゴミ箱にある間に参照が
  見つかれば巡回が自分で戻し（`decideTrashRestore`）、見つからないまま`IMAGE_TRASH_DAYS`
  （既定30日）が過ぎたら完全に削除する。**猶予が二段（保持期間 → ゴミ箱）になっているのが
  安全装置の本体**で、「参照0件を観測し続けた期間」をゴミ箱の滞在期間が兼ねている。
  ゴミ箱は一覧に出さないが**容量には数える**（消したのに空き容量が増えていないように見えるため）。
  **配信（`GET /api/issues/images/[filename]`）はゴミ箱も読む。** 移した瞬間に404になるのでは
  猶予が表示の上で意味を持たず（貼り付け先の画像がその場で壊れる）、誤判定の被害を先送りに
  できない。`Cache-Control: immutable`が効くのは既に取得済みのクライアントだけなので、
  **ここを2か所読みにしない限り「戻せる」は人が気づいた場合の話にしかならない**。
  移すときに`utimes`でmtimeを打ち直しているのは、`rename`がmtimeを引き継いでしまい古い画像が
  移した瞬間に完全削除の条件を満たすため。
- **削除の条件は5つ全部**（`decideImageCleanup`）。設定でON（既定OFF）／参照0件／保持期間
  （`AppSetting.imageRetentionDays`・既定30日）を過ぎている／索引が一巡し終わったのが
  画像のアップロードより後／この巡回で参照が急に減っていない。最後のものは連携解除の
  カスケードやGitHubの一時障害で参照が一斉に消えたときに、削除を丸ごと見送るための保険。
- 巡回はpollerから`POST /api/issues/images/cleanup-sweep`（既存の巡回4本と同じ形。間隔は
  `IMAGE_CLEANUP_SWEEP_INTERVAL_MINUTES`・**既定60分**）。他より間隔が長いのは、初回の
  バックログでリポジトリあたり最大1,000件のコメントを読むため。`{"full": true}`でカーソルを
  捨てて全再スキャンできる（削除されたコメントの参照は`since`では拾えず残り続けるので、
  溜まったら作り直す）。
- **判定できていない画像は「未使用」ではなく「確認中」と出す。** 索引が一巡するまでは
  `usage: "unknown"`で、自動削除の対象にも一括削除の対象にも数えない。
- **セッションが公開したアーティファクトも同じ置き場**（`uploads/artifacts/`。#2154）。
  受け取りは`POST /api/dispatch/sessions/artifact`（`DISPATCH_SECRET`。フックから）、配信は
  `GET /api/issues/artifacts/[id]`（**ログイン必須**——画像と違い、GitHub.com側から表示する
  必要が無い）。**claude.aiのページは`frame-ancestors 'self'`でiframeに入らない**ため、
  URLではなくHTMLの原本を運んで自分のオリジンから出し直している。
  組み立てとCSPは[`lib/artifact-document.ts`](../src/lib/artifact-document.ts)、保存と
  取り出しは[`lib/dispatch/session-artifacts.ts`](../src/lib/dispatch/session-artifacts.ts)。
  **入り口はもう1つあり、計画の承認前はこちらだけが通る**（#2200）。Plan modeで書けるのは
  計画ファイルだけなので、その中に置かれたHTMLを`POST /api/dispatch/sessions/plan`が
  切り出して同じ保存へ回す（[`lib/dispatch/plan-artifact.ts`](../src/lib/dispatch/plan-artifact.ts)）。
  **中身はエージェントが書いた任意のHTML・JSなので、配信のCSPと画面のiframeの両方で
  `sandbox`し、`allow-same-origin`は付けない**（付けるとissue-deckのCookie・localStorageへ
  手が届く）。**Issue詳細のカードに出るサムネイルも同じ配信URLのiframe**（#2190。幅1200pxで
  描かせて`transform`で縮める）なので、この約束はそちらにも掛かる。**別ウィンドウの単独ページ
  （[`app/artifacts/[id]/page.tsx`](../src/app/artifacts/[id]/page.tsx)。#2210）も同じ配信URLを
  iframeで開くだけ**で、HTMLをページに直接描かない（同じオリジンで描くと隔離が丸ごと外れる）。
  開く導線はカード・重ね表示・本文中のリンクの3か所で、`window.open`の組み立ては
  [`lib/artifact-window.ts`](../src/lib/artifact-window.ts)。運用の全体像は
  [multi-agent/session-notify.md](multi-agent/session-notify.md)を参照。
- **入力欄（[`mention-textarea.tsx`](../src/components/dashboard/mention-textarea.tsx)）は、本文の
  末尾に連続する画像記法（`![alt](url)`だけの行）を「添付」として扱い、入力欄には出さずに
  サムネイルで横に並べる**（#1819）。呼び出し元へ渡す`value`は従来どおり画像記法込みの1本の
  文字列なので、下書きの保存も投稿も変わらない。**入力欄の表示と`value`がズレているのはここだけ**で、
  分解・合成は同ファイルの`splitAttachments` / `composeAttachments`が持つ。文章の途中に書かれた
  画像記法は本文の文字のまま残す（既存のIssue・コメントを編集で書き換えないため）。
  **分解・合成の実体は[`lib/markdown-attachments.ts`](../src/lib/markdown-attachments.ts)**
  （#2425でサーバー側からも使うようになったため移した。`mention-textarea.tsx`は
  再エクスポートするだけ）。**計画への修正送信（`plan-approval-panel.tsx`）もこの入力欄**で、
  文字数の上限を数えるのは本文だけ・添付は枚数で抑える、という勘定を
  `parseSessionPlanRevision`と画面の両方が同じ関数で出している。
  **呼び出し元が`value`へ文字列を足すときは、`splitAttachments`で本文と添付に分けてから
  本文の末尾へ足す**（#2425）。素朴に`value + "\n" + text`と書くと画像記法の下に文が来て、
  次の`splitAttachments`が添付として読めなくなる——**サムネイルが黙って消え、入力欄に
  URLが現れる**（計画の定型文ボタンで踏んだ）。

## 画面のボタンは`@claude`コメントで動く

「実装を開始」「計画を承認」などのボタンは、ワークフローを直接起動するのではなく、
**Issueへ定型の`@claude`コメントを投稿する**ことで `claude-issue-dispatch.yml` のトリガーを踏む
（[`lib/github/start-implementation.ts`](../src/lib/github/start-implementation.ts)・
[`lib/github/approval-labels.ts`](../src/lib/github/approval-labels.ts)）。
ボタンの表示条件はIssueのラベルから判定する（[`lib/github/workflow-status.ts`](../src/lib/github/workflow-status.ts)）。

**`00.check-user`が付いている理由（`01.check-*`。#1490）を読むのも`approval-labels.ts`1か所。**
`checkUserReason`が`00.check-user`とのANDでしか理由を返さないため、外し忘れた理由ラベルが単独で
残っていても画面は無視する。理由が読めないリポジトリ（ラベル未配布）ではnullになり、
`isMergeApprovalPending`・`requiresUserMerge`は従来どおりの推測へフォールバックする。
**理由ラベルを付ける側**は経路が3つに分かれ、ワークフローとプロンプトは`gh label list`と
突き合わせ、issue-deck本体は[`lib/dispatch/check-user-labels.ts`](../src/lib/dispatch/check-user-labels.ts)
を通す（付与エンドポイントは存在しないラベル名を渡すとその場で作ってしまうため）。
一覧は[multi-agent/labels.md](multi-agent/labels.md)「理由を表す`01.check-*`ラベル」。

**ラベル名の番号帯で「そのラベルをどう扱うか」を決める判定は
[`lib/issue-status.ts`](../src/lib/issue-status.ts)に集めてある。** 3つあり、用途が違うので
使い分ける。`isAttentionLabel`＝`00.`帯と`01.check-*`（一覧カードのラベル表示から外す）、
`isProgressLabel`＝それに廃止済みの`01.`〜`09.`ステップを足したもの（人が選ぶ対象から外す。
人が選べる範囲そのものは`lib/github/start-implementation.ts`の`isSelectableLabelName`が
実装オプション用ラベルも足して決める）、`isAutoAssignableLabelName`＝**Claudeがタイトルと
一緒に推定してよい範囲**（30〜89番台。71番台と番号プレフィックスの無いラベルを除く。#1662）。
推定の経路は「新しいIssueを作成」ダイアログの「作成」「作成+実装開始」（タイトルまたはラベルが
空のときに送信前に自動で。#1884・#2773・#3295）と「付け直す」が呼ぶ`POST /api/issues/suggest`だけで、
プロンプトの候補一覧・応答の後処理（[`lib/claude/issue-suggest.ts`](../src/lib/claude/issue-suggest.ts)）と
画面側のリセット範囲（`create-issue-dialog.tsx`の`mergeSuggestedLabels`）が同じ判定を通る。
どれか1つでもずれると、範囲外のラベルが付くか、人が選んだラベルが黙って消える。
**応答のラベル名は完全一致では突き合わせない**（`matchSuggestedLabels`・#1710）。候補一覧を
`- 30.bug: 不具合`の形で渡している以上、記号や説明が付いたまま返ることがあり、完全一致だけを
見ているとその場合にラベルが1つも付かない（タイトルだけが入った状態になる）。
理由は[multi-agent/labels.md](multi-agent/labels.md)「Claudeによるラベル自動付与の対象は30〜89番台に限る」。
**設定（`AppSetting.modelPickEngine`）が`jev`のときは、ラベルだけをJevが判定する**（#3245。
`suggestLabelsByJev`。タイトルと種別はアプリ内AIのまま）。ラベル1つずつのnoul（しきい値0.5・
どれも届かなければ最大の1つ）と、優先度だけの`choice`（「付けない」を含む）で聞き、対象の集合は
上と同じ`isAutoAssignableLabelName`。Jevが使えないときはAIにラベルも選ばせる従来の経路へ倒れる
（[multi-agent/prompts-and-models.md](multi-agent/prompts-and-models.md)「Issue作成のラベル付与にも同じ設定が効く」）。

**理由から「次にどこの何を押すか」を組み立てるのは
[`lib/github/check-user-guidance.ts`](../src/lib/github/check-user-guidance.ts)1か所**（#1663）。
Remote Controlを開くのか・対応PRをマージするのか・コメント欄の「承認」を押すのかは、理由
（`01.check-*`）と実行先（無人実行かローカルセッションか）で変わる。表示は
[`components/dashboard/check-user-reason-notice.tsx`](../src/components/dashboard/check-user-reason-notice.tsx)、
移動先の目印（`data-check-user-target`）と着地のハイライトは
[`lib/check-user-focus.ts`](../src/lib/check-user-focus.ts)。**idを使わないのは、PC版と
スマホ版の詳細が同時にDOMへ乗り、非表示側が選ばれてしまうため。**
Issue詳細の上部（`IssueStatusCard`）とコメント欄の承認カードの2か所へ**同じ内容を同じ体裁で**出す
（PC・スマホ共通）。**上部側は、`action`のtargetが承認欄自身（`null`）かRemote Controlのときだけ
出す**（#2924）。targetが`plan`・`question`・`pull-requests`のとき（行き先がこのカードのすぐ下の
本体パネルを指すとき）は、その本体パネルが既に視界に入っているため出さない。`01.check-plan`が
付いていても計画パネルの待ち（`SessionPlanRequest`）が期限切れならtargetは承認欄に戻るため、
判定は理由ラベル単体ではなく`action`のtargetで行う。

定型文やマーカーコメントを変更するときは、ワークフロー側のトリガー条件と対になっているため
両方を確認する。

**GitHub ProjectsでStatusを`Ready`から動かしても同じ`@claude`コメントが投稿される**（#991 Phase 3）。
起動するかどうかの判定は[`lib/github/project-status-dispatch.ts`](../src/lib/github/project-status-dispatch.ts)
に集約されており、ボタンとカンバンのドラッグが同じ関数を通る。ただし**コメントの投稿者は経路で
異なる**（ボタン＝操作した人間、ドラッグ＝issue-deckのApp）。ワークフローが投稿者のwrite権限を
検証するため、ドラッグ経路では`<!-- issue-deck:posted-by:<login> -->`で人間を復元させている。
`21.plan-required`ラベルがワークフローのmodeを決めるので、`Planning`へ動かすときはコメントより
先にラベルを書く。

## 画面の表示名を変えるときは、旧名を名指ししている記述を「置換」しない

このリポジトリのコメント・docsは、判定の母集団や自動更新の条件を**画面の表示名で説明している**
（「左メニューの『完了したPR』と同じ母集団」のように）。表示名を変えると、それらが画面に
無いものを指すようになるので、`grep -rn "<旧名>" src/ docs/`で全部引いてから直す。

**そのとき一括置換をかけない**（#2120）。「マージ待ち」への改名（旧「完了したPR」）で旧名を
引いたところ、`src/hooks/use-pull-requests.ts`・`src/lib/auto-refresh.ts`・
`src/components/dashboard/issue-deck-shell.tsx`・`docs/code-map.md`の「自動更新は『完了したPR』
ビューを表示している間だけ」が、**#1947（ヘッダーの「更新」ボタン廃止）の時点で既に事実と
違っていた**（実際はPR画面を開いている間ビューによらず回る）。名前だけ置換していれば、その
誤りが新しい名前で生き延びていた。旧名を名指ししている記述は「いま読んでも正しいか」を
確かめる単位として扱う。

例外は**出荷済みのリリースノート本文**（[`lib/changelog.ts`](../src/lib/changelog.ts)）。
公開済みの版の文面は書き換えない運用なので、一括置換をかけるならここだけ除外する。

## テスト

```bash
pnpm test        # lint + typecheck + vitest run
pnpm test:unit   # vitestのみ
```

**shadcn（Radix）の`Select`は、jsdomでそのままでは開けない**（#1733）。`hasPointerCapture`・
`setPointerCapture`・`releasePointerCapture`・`scrollIntoView`をテスト側で補ってから、
トリガーへ`keyDown`（`ArrowDown`）を送ると`role="option"`が出て`click`で選べる。補わないと
ドロップダウンが開かず、選択を伴う画面の挙動をテストできない（`create-issue-dialog.render.test.tsx`の
`stubPointerApisForSelect`が実装）。トリガーの表示値を読むだけなら
`getByRole("combobox", { name: ... })`の`textContent`で足り、補う必要は無い。

**`fetch`をまるごとモックしている画面テストは、その画面へデータ取得フックを1つ足しただけで
壊れる**（#2299）。`manual-step-guide-dialog.test.tsx`は`vi.stubGlobal("fetch", fetchMock)`で
`POST /api/manual-steps/fix`の応答を返していたため、あとから足した`useIssueComments`が同じ応答を
受け取り、`data.comments`が配列でないまま画面へ流れて`comments is not iterable`で落ちた
（**失敗するのは足したテストではなく、既存のテスト全部**）。画面へ取得フックを足すときは、
そのフックごと`vi.mock`で差し込む。URLで振り分ける形にすると、`fetchMock.mock.calls[0]`を
見ている既存の検証が呼び出し順のずれで壊れる。

**「今日を含むN日」で切る集計のテストは、時計を止めないとある日を境に落ちる**（#2816）。
`api/session-usage`のテストは固定日時のフィクスチャ（2026-08-30）を`days=7`の窓へ入れる
前提で書かれていたため、**日本時間2026-09-06 00:00を回った瞬間**にコード変更ゼロで3件とも
落ちた（`sessionUsagePeriodStartMs`はJSTの日境で切る）。**発覚するのは無関係のPRのCIで**、
直すまでどのPRも自動マージまで進めない。期間で切る集計を検証するテストは
`vi.useFakeTimers()` + `vi.setSystemTime(...)`で時刻を固定し、`afterEach`で戻す。

**`@testing-library/jest-dom`のマッチャは使えない**（#838）。パッケージは`devDependencies`に
入っているが、読み込むsetupファイルが無いため`toBeInTheDocument`・`toBeDisabled`は
`Invalid Chai property`で落ちる。存在は`toBeTruthy()`／`queryBy...`が`toBeNull()`、
無効判定は`getByRole<HTMLButtonElement>(...).disabled`で書く。

**Push通知（#838）の送信は、ローカルの偽Pushサービス相手に実際に流して確かめられる。**
`web-push`は**購読の`endpoint`のスキームに関わらずTLSで接続する**ので、受け口は`https`で立てる
必要がある（`http`で立てると`EPROTO ... wrong version number`になる）。自己署名証明書を作り、
`NODE_EXTRA_CA_CERTS=<cert.pem> pnpm dev`で開発サーバーを起こせば、`Content-Encoding: aes128gcm`と
`Authorization: vapid ...`が付いたPOSTが届くところまで見える。偽サービスに404/410を返させると、
失効した購読が`PushSubscription`から消えることも確認できる。

`pnpm dev` は `next dev` の単純なラッパーではなく、[../scripts/dev.sh](../scripts/dev.sh) が
`.env.local` の読み込み・LAN内の別端末から見るためのポートフォワード設定・smeeによるWebhook中継の
起動を行う。`next dev` を直接叩くとGitHubからのWebhookがローカルに届かない。

確認環境（[../scripts/start-preview-dev.sh](../scripts/start-preview-dev.sh)・#1289・#2444）は、
**どのリポジトリでも**ベースブランチ（`origin/HEAD`）の最新状態を専用worktree
（`~/apps/<repo>-worktrees/preview`・detached HEAD）へ取り直し、帯のベース値+0のポートで開発
サーバーを常駐させる。Issueごとの開発サーバーが映すのは実装中のブランチだけで、マージ済みが
積み上がった`develop`を見る場所が別に要るため
（[multi-agent/local-quick-start.md](multi-agent/local-quick-start.md)「developの状態を確認環境で見る」）。

- 入口のサイドメニュー「確認環境」（スマホはホームのメニュー）は#3647で隠し、**#5495で復活**した（`lib/nav-views.ts`の`PREVIEW_NAV_VISIBLE`）。あわせてブランチ画面のリポジトリの流れ図に、ワンタップの[`dashboard/preview-open-button.tsx`](../src/components/dashboard/preview-open-button.tsx)（シェルが1回だけ取得したディスパッチ状態をコンテキストで受け、起動→準備中→「developを開く」へ切り替わる）を置いた。起動時にはダミーデータも自動投入する（`db:seed:dev`・結果は`DispatchHost.previewSeed*`）。組み立ては
  [`lib/dispatch/preview-server.ts`](../src/lib/dispatch/preview-server.ts)、画面は
  [`dashboard/preview-panel.tsx`](../src/components/dashboard/preview-panel.tsx)（PC・スマホ共用）
- 経路は**既存のディスパッチのまま**（`POST /api/dispatch`の`kind: preview` → `DispatchJob`の
  `PREVIEW` → pollerが`claim`で取る）。新しい受信経路も認証も増やさない
- **同時に動かせるのは1つ**（サブPCの実効RAMは13Gi・#1523）。どれが動いているかは
  `~/.local/state/issue-deck/preview.env`にあり、pollerが`--status --json`で読んで30秒ごとの申告
  （`DispatchHost.preview*`）に載せる。画面はその写しを出すだけで、判定には使わない
- CLI（`pnpm dev:preview`）はサブPCへSSHしているときの逃げ道として残してある

ポートフォワード設定（[../scripts/setup-lan-access.sh](../scripts/setup-lan-access.sh)）はWindowsの
管理者権限を要求するため、`ISSUE_DECK_SKIP_LAN_SETUP=1` が設定されている場合はスキップする
（ワンクリック起動経路でUAC待ちから戻らずdevサーバーが起動しなくなるため。#1094。詳細は
[multi-agent/local-quick-start.md](multi-agent/local-quick-start.md)）。

## 新規アプリの立ち上げ

画面の「新規アプリを立ち上げる」（#2188）。相談 → 設定 → 確認の4ステップで、GitHub
リポジトリの作成と残りの作業のIssue起票までを行う。設計と「何を自動化し、何を人へ残すか」の
線引きは[new-app-launch.md](new-app-launch.md)を参照。

- **判定・本文の組み立ては`lib/new-app/`の純粋関数**（`spec.ts`＝決めごとの型と導出、
  `vps-inventory.ts`＝vps READMEとvhostの解析、`local-port-bands.ts`＝ローカルセッションの
  ポート帯の採番、`plan.ts`＝作られるものとIssue本文、`scaffold.ts`・`scaffold-workflows.ts`＝新しい
  リポジトリへ最初に置く雛形、`parse.ts`＝APIが受け取る値の検証、`idea-doc.ts`＝構想メモの解析）。
  **ウィザードのコンポーネントが直接importするので、ここから`lib/github/`を読まない**
  （上記の`issues-api.ts`の制約）。GitHubを叩くのは`lib/github/vps-inventory-api.ts`・
  `lib/github/repositories-api.ts`・`lib/github/local-port-band-api.ts`・
  `lib/github/scaffold-api.ts`・`lib/github/ideas-api.ts`。
- **リポジトリを作った直後に雛形一式をコミットする**（#2247）。`claude-issue-dispatch.yml`が
  デフォルトブランチにあることが盤面へ載る条件で、以前はそれを作るのが初期化Issue自身
  だった。`develop`を切る前にGit Data API（blob → tree → commit → ref）で1コミット置くので、
  初期化Issueも最初から無人実行で回せる。**雛形の正はissue-deck内**（`.github/templates/`は
  本番の配布物に入らず実行時に読めないため、TypeScriptのモジュールで持つ）。**issue-deck自身が
  実物を持つファイルは写しを作らず`main`からそのまま配る**（`discord-alert.sh`など）。
- **ポートとホスト名は`guchi-apps/vps`の実物から決める。** READMEの2つの表（アプリ一覧・
  予約済みポート）と、vhostの`ServerName`／`ServerAlias`。**READMEの散文の「空きは〜」と
  vhostのファイル名は読まない**——どちらも実態とずれる（`wordpress.conf`の`ServerName`は
  `blog.gucchii.com`）。読めなかったときは自動採番せず手入力に倒す。
- **ローカルセッションの開発サーバーのポート帯（`scripts/local-repo-ports.conf`）も
  立ち上げが払い出す**（#2225）。「現状の最大の帯の次」（幅100）を決め、issue-deck自身のdevelopへ
  1行足すPull Requestを作る。**帯を決められないときは何も作る前に止める**
  （`port_band_unavailable`）——載っていないと汎用ランチャーの既定 `3000 + Issue番号` に
  落ち、未登録のリポジトリ同士でポートが衝突する（#2213で実際に漏れた）。
- **生成する手作業Issueのうち、サブPCのものは代行実行の条件を満たす形で書く**
  （デバイスがサブPC1つ・1手順1コマンドブロック・対話コマンドとプレースホルダ無し）。
  `lib/new-app/plan.test.ts`が実物の`buildManualStepRunPlan`に通して見張っている。
- **構想メモ（`guchi-apps/ideas`）から仕様案を読み込める**（#2432）。解析は
  `lib/new-app/idea-doc.ts`（純粋関数）、取得は`lib/github/ideas-api.ts`、入口は
  `GET /api/new-app/ideas`。**読めなかった項目は既定値のままにして、読めたものだけを返す**
  ——`parse.ts`が「知らない値は全体を`null`」にしているのとは方針が逆で、あちらは実際に
  リポジトリを作る経路、こちらは人が見て直せる入力欄を埋めるだけの経路だから。
- **完了の判定は公開URLの`curl`で行う**（#2252）。`deploy.yml`のヘルスチェックはVPS内の
  `http://127.0.0.1:<port>/`宛で、ApacheのVirtualHostが無くてもdeployジョブは成功するため、
  「デプロイが通った＝公開できた」にはならない。親Issueの`## 完了条件`（先頭が
  `curl -I https://<host>/`）と、新しいリポジトリへ立てる「初回デプロイ前チェックと公開確認」
  Issue（`buildDeployCheckIssueBody`）の2つで担保する。

## 「リリース履歴」画面はGitHubの自動生成本文に依存する（#2726）

全リポジトリのGitHub Releaseを時系列で見る画面（`pane=releases`・PC左メニュー／スマホは
ホームのメニューから開く「確認環境」と同じ形のドリルダウン）。材料は
`fetchRecentReleases`（[`lib/github/release-api.ts`](../src/lib/github/release-api.ts)）が
`GET /repos/{owner}/{repo}/releases`で取る生のGitHub Releaseで、**issue-deckの`更新履歴`画面
（`APP_CHANGELOG`）のような日本語の利用者向け要約ではない。** 各リポジトリの`deploy.yml`が
`softprops/action-gh-release`を`generate_release_notes: true`で呼んでいるため、本文は
GitHubが自動生成した「マージ済みPRタイトルの箇条書き＋Full Changelogリンク」になる。

[`lib/release-history.ts`](../src/lib/release-history.ts)の`extractReleaseHighlights`は、
この決まった書式（`* タイトル by @user in owner/repo#123`）だけを前提に箇条書きを抜き出している。
**`softprops/action-gh-release`のバージョンアップ等でGitHubの自動生成フォーマットが変われば、
この抽出は静かに効かなくなる**（例外にはならず、単に箇条書きが0件になる）。

### 一覧を先に出し、iOS配布の状況は後から重ねる（#5214）

**iOS配布runの一覧は1回約1MB・約2.5〜3.3秒で、リリース履歴の取得で最も重い。** 条件付きGETでも
304が返るまで約2秒かかるため（ETagで減るのはレート制限の消費とJSONの処理だけ）、応答から切り離した。

- `GET /api/repositories/release-history`はReleaseとタグだけを返し、画面はこの応答で一覧を描く
- 続けて`GET /api/repositories/release-history/ios-status`を呼び、`applyIosReleaseStatuses`で重ねる。
  取得中は状況の無いカードに「iOS配布を確認中」を出し、取り直しの間は前回の状況を残す
- **前回の状況を重ねるときは、その状況が調べていない版（`judgedTags`に無い版）を否定しない**（#6156）。
  否定すると、状況を取った後に公開されて配布中の版が「iOS自動配布なし」になる
- 状況は配布の実行中と公開直後30分の未確定の版がある間だけ、約1分ごとに取り直す
  （`needsIosStatusPolling`。裏タブでは止める）
- run一覧はワークフロー未導入（404）だけを空として扱い、他の失敗は「取得できなかった」と出す
  （空にすると全部の版に「iOS自動配布なし」が付く）
- 確認対象リポジトリの2ページ目以降は並列に取る（`fetchReleasesBackTo`）。基準時刻はリポジトリを
  対象に加えた時刻なので、**未確認が無くても対象に加えて日が経つほど5ページまで伸びる**

### 表示しないPRタイトル（#5214）

`extractReleaseHighlights`は、バージョンバンプ（`vXをmainへリリースする`など）・develop同期
（`release-develop-sync-run.ts`の`…の公開をdevelopへ同期する`）・リリース候補（`リリース候補 RC-N`）の
行を外す。**表示だけを変え、本文のタスクリストは書き換えない。** 判定はタイトルの完全一致なので、
生成側の文面を変えるときはここの正規表現も揃える。

### GitHub Releaseが無い版は、タグから補って修正版へ紐付ける（#4003）

`deploy.yml`の`release`ジョブは`needs: [tag, deploy]`なので、**タグを打った後に本番デプロイが
落ちるとReleaseが作られず、Releaseだけを見ていた履歴からその版が説明ごと消える。** 修正版の
Release本文は`前の版...修正版`の差分だけなので、元の版の機能はどこにも出なくなっていた
（v8.34.0→v8.34.1で実際に起きた）。

- **DBへ写さず、表示のたびにGitから補う**（[`lib/github/unreleased-versions.ts`](../src/lib/github/unreleased-versions.ts)、
  判定は[`lib/release-recovery.ts`](../src/lib/release-recovery.ts)の純粋関数）。タグと
  `.github/release-notes.md`はデプロイの成否と無関係に残るので、既存の版もそのまま補完される。
  対象は「取得したReleaseのうち最も古い版より新しく、Releaseの無い`vX.Y.Z`タグ」（1リポジトリ5件まで）
- 説明はタグ時点の`.github/release-notes.md`で、**見出しが版と一致したときだけ使う**（文面が生成され
  なかった版ではファイルが前の版のまま残る。v8.34.1の見出しはv8.34.0だった）。PRの一覧は
  `POST /releases/generate-notes`（Releaseを作らない）で、通常の版と同じ書式の本文を作らせる。
  取れなかったものは**空欄にせず理由を出す**
- 状態は、そのコミットに対する`deploy.yml`の最新の実行（`fetchDeployRunForSha`）から
  失敗／実行中／結果不明／成功したがRelease未作成に分ける
- **失敗版の変更は、それより後で最初にデプロイが成功した版が届けたとみなし、compare APIで
  祖先関係を確かめた組だけを紐付ける**（版番号の隣接では決めない）。届けた版には失敗版それ自身の
  説明とPRだけを持たせるので、失敗が続いても同じ項目は1回ずつしか載らない
- **Releaseが無い版は動作確認の対象外**（`resolveReleaseCheckStatus`）。その変更の確認は届けた版の
  カード（引き継いだ変更の行チェック）で行う。未確認件数（`unchecked-count`）はReleaseだけを
  数えるので、件数は画面と食い違わない。Push通知（`release-push.ts`）は`releases/latest`しか
  見ないため、補完で鳴ることはない

### 箇条書きの行から、PR詳細をその場に重ねて開く（#3128）

行のタイトルを押すと、確認待ちのマージ待ちPR（#2149）と同じ`PullRequestDetailDialog`
（`prmodal`クエリ）が開く。**新しい画面・APIは持たず、`selectPullRequestModal`を
`ReleaseHistoryPanel`の`onOpenPullRequest`へ渡すだけ**（PC・スマホは同じ1つのダイアログを開く）。
PR一覧画面（`pane=pull-requests`）へは遷移しない——リリース履歴のスクロール位置を失うため。

- **PR idへの変換は`resolveReleasePullRequestId`。** 実際の本文の参照は
  `in https://github.com/owner/repo/pull/123`（GitHubの自動生成）で、`owner/repo#123`は
  手書き・過去の書式。**どちらも受ける**（`ReleaseHighlightLine.key`が参照そのもの）。
  取れない行（手書き・Issue URL）は押せないテキストのまま
- 対象がマージ済みPRなので、ヘッダーは一覧（openのみ）に無く、詳細の`summary`から採る
  （`resolvePullRequestHeader`）。連携していないリポジトリのPRは詳細APIが404になり、
  ダイアログにその旨が出る

### 行から開いたPR詳細に「修正Issueを起案」を出す（#4154）

実機確認で「反映されていない」と分かったときに、そのまま修正依頼へ進めるための導線。マージ済みの
リリースPR以外のPR詳細ヘッダー下に「修正Issueを起案」を出し、押すと対象PR・元Issue・マージ日時を
引用した下書き入りの新規Issue作成ダイアログを開く（`buildPullRequestFixIssueDraft`・
[`lib/github/pull-request-release-fix-issue.ts`](../src/lib/github/pull-request-release-fix-issue.ts)）。
**ここでは起票しない**（`openIssueDraftDialog`経由）。レビュー指摘を起点にした旧導線（#3965で廃止）とは別で、
`対象PR:`を読んで自動closeする巡回は持たない。

### 動作確認のフラグは「対象を選ぶ」ことでしか絞れない（#2930）

リリースした機能が本番で動いているかを確かめたかどうかを、カードの「未確認」「確認済み」で
追う。**フラグを立てる母集団は、リポジトリとリリースの2軸で絞る**——この画面は
全リポジトリ×最大20件（`PER_REPOSITORY_LIMIT`）を並べるので、無条件に立てると初回に数百件の
未確認が湧き、消し込みが終わらない。

- **リポジトリは明示的なオプトイン**（`ReleaseCheckTarget`。既定はどれも対象外）。
  **リポジトリ側の属性からは決められない**——`Repository`が持つのは`hasClaudeWorkflow`・
  `hasLocalStartScript`のような自動化の対応状況だけで、「本番で人が触るアプリか」を表す列は
  無い。「リリースを持つか」で代用すると`vps`・`subpc`は落ちるが、`db-console`・
  `ops-dashboard`のような管理用も残るため、結局選ぶ操作が要る
- **リリースは対象に加えた時点（`ReleaseCheckTarget.createdAt`）より後に公開されたものだけ。**
  過去分は確認済みとして扱う。そのため`POST /api/repositories/release-checks/targets`は
  `upsert`の`update: {}`で**既存行の時刻を動かさない**——押し直すたびに基準が今へ動くと、
  未確認のまま残っていたリリースが黙って対象外になる
- **判定は[`lib/release-check.ts`](../src/lib/release-check.ts)の純粋関数に閉じる。**
  APIは状態へ畳まず材料（確認済みの記録）をそのまま返し、画面が畳む。「確認済みにする」を
  押した直後の楽観的更新が、サーバーと同じ判定で描き直せるようにするため
- **対象フラグは`ConnectedRepository.releaseCheckSince`で配る**（`hidden`・`favorite`・
  `excludedFromIssueCreation`と同じく`dashboard/page.tsx`が読む）。リリース履歴APIの応答へ
  相乗りさせると、**対象の選択欄が「全リポジトリぶんのGitHub APIを叩く重い取得」の完了まで
  全部オフに見える**（#2930の計画レビューの指摘）。値は真偽ではなく「いつから対象か」で、
  日付の判定にそのまま使う
- **対象リポジトリは、基準時刻へ届くまでページを足して取る**（`MAX_PAGES_FOR_CHECK_TARGET`＝5）。
  1ページ（`PER_REPOSITORY_LIMIT`＝20件）は**リリースの多いリポジトリでは数日ぶんにしか
  ならない**——issue-deck自身は直近7日で22件リリースしており、1ページだと約6日ぶん。確認を
  1週間サボると未確認のカードが一覧から静かに落ち、「未確認 N件」からも消える（#2930の計画
  レビューの指摘）。止まる条件は`hasReachedReleaseCheckSince`（基準より前のリリースが1件
  出たら、一覧は新しい順なのでその先は全部対象外）なので、**対象に加えた直後は1ページで済み、
  伸びるのは確認を溜めているあいだだけ**。対象でないリポジトリは従来どおり1ページ
- **対象かどうかを、記録の有無より先に見る。** 対象から外したリポジトリの`ReleaseCheck`は
  消さない（また戻したときのために残す）ので、記録を先に見ると外したはずのカードに
  「確認済み」が出る
- **「対象外」の印は、対象を1つ以上選んでいて、かつそのリポジトリを選んでいないときだけ出す。**
  既定はどれも対象外なので、無条件に出すと最初は全カードがこの印で埋まる。対象リポジトリの
  古いリリース（加えた時点より前）にも出さない——1リポジトリにつき最大20件あり、印だけが並ぶ
- **初期表示は未確認のリリースだけで、確認済み・対象外は「確認済みも表示」ボタンで戻す**
  （#3170。`ReleaseHistoryPanel`の`showAll`、既定false）。絞り込みは`selectUncheckedReleases`を
  表示の直前に掛けるだけで、件数（「未確認 N件」）は絞り込み前の母集団から数えるため切り替えても
  動かない。**状態は永続化せず、画面を開くたびに未確認のみへ戻る。** 対象リポジトリを1つも
  選んでいないと初期表示は空になるため、案内文の横に同名の入口を置いてある
- **取得状況と失敗は、一覧の上の高さ固定の1行（`StatusLine`）にだけ出す**（#5994）。取得は一覧より
  後に終わるため、状態に応じて行を増減させると下のチェックがずれて押し間違える。長い失敗の理由は
  省略して「詳細」で全文を出す。一覧の上に案内を足すときも、行を後から挿し込まない
- **左メニュー・ボトムナビの未確認バッジは持たない。** 件数を出すには画面を開いていない間も
  全リポジトリぶんのGitHub APIを叩き続けることになる（`useReleaseHistory`は
  `enabled`のときだけ取りに行く設計）

## 「共通知識」画面は書式の揺れを前提に、best-effortで読む（#2912）

フリート各リポジトリのIssueに残った知見メモ（`<!-- knowledge-candidate -->`）と、
`guchi-apps/docs`の`knowledge/`にたまった共通知識を1画面で見る（設定の「共通知識」区分。#3645で左メニューの専用画面から移した）。取得は
[`lib/github/knowledge-api.ts`](../src/lib/github/knowledge-api.ts)、整形は
[`lib/knowledge-board.ts`](../src/lib/knowledge-board.ts)、表示は
[`components/dashboard/knowledge-board-panel.tsx`](../src/components/dashboard/knowledge-board-panel.tsx)。
**判定させるボタンも共有知識を書き換えるボタンも置かない**——書き込めるのは`guchi-apps/docs`側の
`promote-knowledge.yml`だけ、という[shared-knowledge.md](shared-knowledge.md)「9.4 汚染を防ぐための
3重のガード」を崩さないため。反映PRのマージは、以前は画面のボタン（#2950）で人が行っていたが、
#3645でpollerの巡回（`POST /api/knowledge/promotion-merge-sweep`。実体は
[`lib/github/knowledge-promotion-merge-run.ts`](../src/lib/github/knowledge-promotion-merge-run.ts)）が
自動で行うようになった。`mergeable_state`が`clean`のPRだけをマージし、失敗・コンフリクト・
判定待ちは見送る。共有知識を書き換えるのは変わらず`promote-knowledge.yml`が作ったPRだけで、
巡回はそのPRをマージするだけ。間隔は`KNOWLEDGE_PROMOTION_MERGE_INTERVAL_MINUTES`（既定10分、0で停止）。
格上げ判定そのものの都度起動（#3814）は`src/lib/github/knowledge-promotion-dispatch.ts`で、`reportProgressStatus`が`develop`・`done`・`closed`へ進めたときにdocsの`promote-knowledge.yml`を`workflow_dispatch`する。間引きは`KNOWLEDGE_PROMOTION_DISPATCH_INTERVAL_MINUTES`（既定10分、0で停止）。
下の#2950の記述にある「マージする」「マージしない」ボタンは、この変更で無くなっている。

- **マーカーは「行全体が一致するか」で見る**（`guchi-apps/aide#161`の共有知識）。この仕組みを
  設計したIssue（#2029・`guchi-apps/docs#65`）は、書式の説明としてマーカーをコードフェンスや
  地の文に貼っている。単なる`includes`だと、判定していないIssueが「判定済み」になり、知見でも
  ないコメント（計画・実装完了の報告）が知見として並ぶ。`stripCodeFences`＋行全体一致の2段で分ける
- **知見メモの書式は実際には揃っていない。** `###`の見出し・`##`の見出し・`**太字**`・地の文が
  混在し、マーカーの位置も先頭だったり末尾だったりする。したがって解析はbest-effortに振り、
  **取れなかったものは落とさず本文の冒頭を見出しとして出す**（落とすと「メモを書いたのに一覧に
  出ない」という最悪の形になる）。実データ73件で見出しが取れない件数が0になるまで詰めてある
  - **`**知見メモ**`のような前置きだけの行を見出しにしない。** 実データで最も多い形で、そのまま
    出すと一覧が「知見メモ」で埋まる。剥がしてから中身が残るかを見る
  - **太字の行を知見の見出しと見なすのは16文字以上のときだけ**（`MEMO_HEADING_MIN_LENGTH`）。
    `**根拠**`・`**なぜ非自明か**`・`**記載先**`はメモの中の小見出しで、長さで切らないと一覧が
    それらで埋まる。知見の結論は一行で言い切る決まりなので必ずこれより長い
  - **折り返した続きの行をつなぐ**（`joinContinuation`）。共有知識の`- **結論**:`も判定コメントの
    `- 理由:`も、実データではほとんどが複数行。1行目だけを取ると文の途中で切れた文字列が出る
- **一覧の取得は打ち切るが、件数は総数から出す。** `org:guchi-apps knowledge-candidate`は573件
  ヒットするので、一覧は更新の新しい順に3ページ（300件）で止め、**打ち切ったことは`truncated`で
  返して画面にも出す**。一方でKPIの「未判定の候補」は`GET /search/issues`の`total_count`
  （1リクエスト）から出す——一覧から数えると「表示範囲での下限」にしかならないため。
  **総数は本文で言及しているだけのIssueも含む概算**（実測で5%ほど多い）なので、単位に
  「およそ」と添えて一覧の確かめ済みの件数と役割を分ける。
  **否定は`NOT "knowledge-promotion:judged"`で書く**——`-"..."`のハイフンによる否定は効かず、
  判定済みの件数がそのまま返るので、除外できていないことに気付けない
- **「毎晩`success`なのに1件も判定していない」を出す**（#2912の計画レビューで判明）。
  `promote-knowledge.yml`の収集は`gh search issues … --limit 200 --sort created --order asc`、
  つまり**作成の古い順200件**だけを見る。窓は古い側から数えるので判定済みの件数はこの数を超えず、
  **200に張り付いた時点で新しい知見メモへは構造的に到達できない**（2026-09-04〜09-07の実行は
  すべて`success`だが、収集0件でClaudeステップが`skipped`だった）。issue-deck側は
  `PROMOTION_COLLECT_LIMIT`（`lib/github/knowledge-api.ts`）にその上限の写しを持ち、
  `判定済み >= 上限`のときに専用の警告を出す。**向こうの`--limit`を変えたらここも変える**
  （ずれると警告が出ない・誤って出る）。滞留の警告（メモが古いまま残っている）とは
  **別の帯として出す**——落ちているのと窓が埋まっているのとでは打つ手が違う
- **取得は実測15秒**（GraphQLを最大4回＋検索2回。3つは並行）かかるので、`GET /api/knowledge`が
  ユーザーごとに5分キャッシュする。更新ボタンは`?refresh=1`でそれを捨てさせる
- 暖色（amber）を使うのは滞留の警告だけ。上の「暖色は『人の対応待ち』専用に空けておく」に従い、
  承認はemerald、却下は色を当てない（失敗ではないため）
- **「マージ待ちの反映PR」は、`guchi-apps/docs`のオープンPRのうちブランチ名が
  `knowledge/promote-`で始まるものを検出する**（#2950。`knowledge-api.ts`の
  `fetchOpenPromotionPullRequests`）。このプレフィックスは`promote-knowledge.yml`のPR作成
  ステップ（`BRANCH="knowledge/promote-$(date -u +%Y%m%d-%H%M%S)"`）の写しで、**未マージの
  反映PRが残っている間、同ワークフローは次回の判定を丸ごと見送る**（同じ`knowledge/*.md`を
  触るPRが並んでコンフリクトするのを避けるため）。**向こうのブランチ名を変えたらここも変える**
  （`PROMOTION_COLLECT_LIMIT`と同じ「写しを持つ」構造）。接頭辞と`guchi-apps/docs`の定数は
  クライアントからも読めるよう[`lib/knowledge-promotion-pr.ts`](../src/lib/knowledge-promotion-pr.ts)
  に置き、`knowledge-api.ts`はそこからimportする
- **反映PRは、PR一覧の「実行中」「マージ待ち」から外し、左メニュー「共通知識」の件数で見る**
  （#3082）。除外は`pull-request-list.ts`の`filterPullRequestsByView`（`in-progress`・`completed`）
  の1か所で、**一覧・左メニューの件数・オレンジの丸・ベルはどれもここを通る**ので個別に外す
  必要は無い。「すべてのPR」には残す。「共通知識」行の件数は取得済みのPR一覧から
  `countOpenPromotionPullRequests`で数える（`/api/knowledge`は取得に十数秒かかり、画面を開くまで
  数が出ないため使わない）。0件・未取得のときは数字も丸も出さない。**未判定の知見メモの数は
  従来どおり出さない**（#2912）
- **出典Issueの抽出は、PR本文の`## 出典Issue`見出し以降に限定する**（`parsePromotionSourceIssues`）。
  本文の前半はClaudeが自由記述で書くため、`出典: issue-deck#2350, aide-bot#51, #56`のような
  短縮記法が混じることがある（実例: `guchi-apps/docs#133`）。`## 出典Issue`より後ろは
  シェルステップが`- owner/repo#番号: URL`の固定書式で機械的に追記する節なので、ここだけを
  対象にすれば誤検出しない
- **「入った順」タブは、見出し行のgit blameから共通知識へ入った日時を取る**（#3695。
  `knowledge-api.ts`の`fetchKnowledgeBlame`・`knowledge-board.ts`の`attachEnteredAt`・
  `groupKnowledgeByEntered`）。`knowledge/*.md`約85ファイルのblameは30ファイルずつエイリアスで束ね、
  `fetchKnowledgeFiles`が読んだ`HEAD`の`oid`に対して引く（ファイル取得のすぐ後ろへつなぎ、他の取得と
  並べる）。**blameのコミット日時は反映PRのheadコミット＝PRの作成時刻**で、マージより数時間〜半日
  早いため、`associatedPullRequests`の`mergedAt`を優先し、PRを経ない行だけ`committedDate`を使う。
  blameの行番号は生テキストのものなので、`findHeadingLines`がフェンスを考慮して見出し行を出し、
  セクションとは見出し文字列＋出現順で突き合わせる。日ごとのまとめは`toJstParts`でJSTの日付にする
  （UTCで切ると約4分の1が前日に入る）。取れなかった行は「日時不明」として末尾に置く
- **「マージされる知識」は、PR本文ではなくPRの前後の`knowledge/*.md`を`##`セクション単位で比べて
  出す**（#3107。`knowledge-board.ts`の`diffKnowledgeSections`・`buildPromotionKnowledgeFiles`、
  表示は`PromotionKnowledgeList`）。出典Issueと違い、PR本文の`## Summary`は**読まない**——
  Claudeの自由記述でファイル名・件数・書式が毎回変わるため。見出しが新しく現れれば「追加」、同じ
  見出しの本文が変われば「更新」（既存の知見への追記もここ。PRの`patch`から`+## `行を拾う方式だと
  追記を区別できない）、見出しごと消えれば「削除」。結論は共通知識の一覧と同じ`parseKnowledgeFile`
  で取る。取得は`knowledge-api.ts`の`fetchPromotionFileTexts`で、PRごとに1リクエスト
  （`object(expression: "<oid>:<path>")`のaliasを並べる。上限は`KNOWLEDGE_FILES_TO_READ`=40）
  - **`knowledge/README.md`（索引）は除く。** 反映PRはほぼ毎回索引も更新し、混ぜると索引の節が
    「更新」の知識として並ぶ。除外は`isKnowledgeFilePath`の1か所で、`fetchKnowledgeFiles`
    （たまった共通知識）と共有する
  - **比較元は`baseRefOid`（baseブランチの先端）ではなく、PRの最初のコミットの親。** 反映PRは
    数日開いたままになり、その間に`main`の`knowledge/`が別経路で変わると、先端との比較では他人の
    変更が「更新」「削除」に混ざる。取れなければ先端で代用する
  - **存在しないパスの`null`は失敗ではない。** 新規ファイル（`changeType`が`ADDED`・`RENAMED`・
    `COPIED`）の比較元は空文字で持ち、全セクションを「追加」にする。既存ファイルなのに`null`・
    切り詰められた大きなファイル・取得の失敗は`texts: null`にして、セクションは出さず
    ファイル名と`+N −M行`だけの表示に落とす（全部「追加」に見せない・PRを一覧から落とさない）
  - 見出しで取り出せない変更（最初の`##`より前だけが変わったなど）も同じ表示で残す
- **唯一の書き込み操作である「マージする」「マージしない」ボタンは、既存のPRマージ機構を
  そのまま再利用する**（`usePullRequestMergeMutation`の`mergePullRequest`・`closePullRequest`、
  `POST /api/issues/pull-request-merge`・`POST /api/issues/pull-request-close`。
  [`pull-request-merge-button.tsx`](../src/components/dashboard/pull-request-merge-button.tsx)と
  同じ経路）。issue-deckのインストールトークンで実行するため、`guchi-apps/docs`が
  GitHub Appのインストール範囲（`repository_selection: all`）に含まれ、`Repository`テーブルへ
  同期済みであることが前提になる（`repository-sync.ts`はインストール範囲の全リポジトリを
  絞り込まず`upsert`するため問題ない）。**「マージしない」を置くのは、
  `promote-knowledge.yml`が「マージ**またはclose**されるまで次回の判定を見送る」仕様のため**
  （#2950の計画レビューで判明）——closeできないと、判定を再開する手段が無くなる。
  対応するissue-deck上のIssueは無いため、Issueのクローズは行わない（通常のPRでもPRのクローズと
  Issueのクローズは連動させない。#3333）

## エージェントの種別は`src/lib/agents/registry.ts`が正（#5720）

ローカルセッションのエージェント（`claude`・`codex`）の種別・表示名・性質（Remote Control／Plan mode／
5時間枠の有無）は[`src/lib/agents/registry.ts`](../src/lib/agents/registry.ts)だけで定義し、
`DispatchAgent`などの型と一覧はそこから派生させる。**`agent === "codex" ? … : …`の2択で「Codexで
なければClaude」と決め打ちしない**——性質は登録表から引き、種別ごとの処理は`switch`＋
`assertNeverAgent`か`Record<AgentId, …>`で書く。書き方と、3種類目を足すときに触る場所は
[docs/multi-agent/adding-an-agent.md](multi-agent/adding-an-agent.md)。

## エージェント別の一時停止（#2994）とサブスク枠の読み方

Claude Code・Codex CLIそれぞれの新規実行の一時停止（`AppSetting.claudeDispatchPauseReason`・
`codexDispatchPauseReason`。`null`/`"manual"`/`"usage_limit"`）は`src/lib/dispatch/jobs.ts`の
`enqueueDispatchJob`が積む前に弾き、`sweepAgentUsageLimitPause`（`POST /api/dispatch/claim`への
相乗り）が枠の状態を見て自動でON/OFFする。

- **`fetchClaudeUsage`（`src/lib/claude/usage.ts`）はサブPCのローカルセッションと同じサブスク枠を
  読んでいる。** 探りリクエストの認証は`CLAUDE_CODE_OAUTH_TOKEN`（`src/lib/claude/request.ts`）で、
  `claude`コマンドのOAuthトークンを
  そのまま環境変数に入れている（他のAI機能は月次APIクレジットのキーがあればそちらを先に使うが、この探りは
  常にサブスク。[claude-api-credit.md](multi-agent/claude-api-credit.md)、#5932）。したがって「issue-deckのサーバー側からClaude Code CLIのサブスク枠
  使用率を見る」ための新しい取得経路は要らず、既存のこの関数（5分キャッシュ込み）をそのまま呼べばよい
- **Codexの`CodexUsageSnapshot`は新しいセッションが動かない限り更新されない。** pollerが
  `~/.codex/sessions/*.jsonl`の`rate_limits`を拾って上書きするだけの表なので、新規実行を一時停止すると
  その瞬間の値のまま凍結する。**解除の判定を`usedPercent`が下がったかで書くと、一時停止したエージェントは
  永久に自動解除されない。** 凍結時点で確定している`primaryResetsAt`（未来の固定時刻）の経過で判定すること
- **画面のCodex枠（`/api/codex/usage`・`/api/session-usage`の`planUsage.codex`）はops-dashboardの値を正とする**
  （#3037）。`getCodexUsage`（`src/lib/dispatch/codex-usage.ts`）が`OPS_DASHBOARD_URL`＋`OPS_API_TOKEN`で
  ops-dashboardの`GET /api/ai-usage`から`chatgpt`の枠を読み（`ops-dashboard-codex-usage.ts`、5分キャッシュ）、
  読めないときだけ上の`CodexUsageSnapshot`へ戻る。**`wham/usage`をissue-deckから直接叩かない**——リフレッシュ
  トークンが使うたびにローテーションするため、ops-dashboard・Codex CLIのどちらかのトークンを失効させる。
  スナップショットへ戻ったときは、画面に取得元（サブPCの転記・最終観測時刻）を注記し、リセット時刻を過ぎた枠は
  `expired`として「まだ取得できていません」と出す（#3052）。以前（#3037）は0%・推定リセット時刻を出していたが、
  週間枠は時計の境界で始まらず他端末での使用も転記に載らないため、実際と食い違った。**`OPS_API_TOKEN`が
  issue-deckのGitHub secretに無いと`deploy.yml`が空値を書き、黙って転記へ戻る**（#3052の原因）。
  自動一時停止（上の`sweepAgentUsageLimitPause`）は今もスナップショットを直接読んでいる
- **AI使用量画面ではCodexを「GPT」と表示し、週間・5時間の両方の枠を出す**（#6350）。表示名の差し替えは
  この画面だけで（`session-usage-panel.tsx`の`USAGE_AGENT_LABELS`）、`agents/registry.ts`の`label`は`Codex`のまま。
  5時間枠（`primary`）は取得元が返したときだけ週間枠（`secondary`）の下に出る。iOSウィジェットは週間枠だけ
- **Claudeの自動検知は5時間枠（`5h`）と週間枠（`7d`）の両方を見る**（#3013）。片方でも`rejected`
  （または残り0%）なら`usage_limit`で止め、**両方**が戻ったときだけ解除する。週間枠を使い切った場合は
  5時間枠側が`allowed`のままのことがあり、`5h`だけを見ると自動一時停止が発火しない
- **自動検知（サブスク枠の使い切り）は動いているセッションへ何も送らない。** `sweepAgentUsageLimitPause`は
  `AppSetting`のフラグを立てる／解くだけで、`send-keys`は一切呼ばない。動いているセッションへ中断
  （C-c）を送るのは、人がトグルを手動でOFFにしたときだけ（既存の個別「停止」ボタン・#1332と同じ経路を
  対象セッションの本数ぶん繰り返す）。この線引きにより、`docs/multi-agent/gates.md`の
  「実行体が判断して送信する」禁止事項に触れず、新しい例外を追加する必要が無くなる
- **自動で止まったあとに、動いているセッションを止める手段。** 一括トグルは自動で止まった時点で
  すでにOFF表示になっており、そこを押すと`turnOn()`（再開）へ進むだけで、動いているセッションへの
  C-cは送られない（C-c付きの`turnOffConfirmed`は、稼働中のトグルをOFFにするときだけ走る）。
  したがって**自動一時停止のあとで動いているセッションを止めるには、Issue詳細の個別「停止」ボタン
  （`issue-session-status.tsx`・#1332）を使う**。こちらはエージェント単位の一時停止の状態に
  関わらず、セッションごとに固定のC-cを積む
- **「停止」「再開」ボタン（#3045）。** 一覧は横2列のエージェントカード（状態表示のみ）で、カードを押して開く詳細ダイアログ（#5293）の中に、トグルと、稼働中は「停止」・停止中は「再開」を出し、
  どちらも確認ダイアログを挟む（`agent-bulk-control-panel.tsx`）。「停止」はトグルをOFFにするのと
  同じ処理。**「再開」は新規実行のブロック解除に加えて、一括停止で止まったセッションへ固定の1行を送る**
  （`POST /api/dispatch/agent-resume`・`agent-resume-run.ts`）。止まったセッションの判定は
  スキーマを足さず、`selectStoppedSessions`（`agent-resume.ts`）が「ALIVE、成功済みの`INTERRUPT`
  ジョブがあり、その完了時刻以降に`activityAt`・`stepSeenAt`が進んでおらず、中断の時点で作業中だった」
  ものを選ぶ（C-cでは`Stop`フックが飛ばないため、動き出せばどちらかが進む）。**作業中だったかは
  `activity`の`WORKING`では見られない**（承認に答えた直後にしか報告されない）ので、`WAITING_INPUT`・
  `NOT_STARTED`と「`Stop`が最後のツール実行より新しい」ものを外す（人の答えを待っていたセッションへ
  「続けて」を送らないため）。再開ダイアログには送る固定の1行の全文を出す。画面の対象表示は直近24時間のジョブしか見えない目安で、
  実際の対象はサーバーが7日ぶんのジョブから選び直す。**トグルだけをONにした場合はブロック解除のみ**
  （止めたセッションは動かない）。再開のジョブは`recovery`付きだが、`report`が本文を見て
  `00.check-user`を外さない。**畳まれた（GONE）セッションには送れない**（対象外）

## AIDE向け開発状況サマリAPI（#3999）

`GET /api/integrations/aide/development-summary`は、進捗・要対応・予約・PR・本番反映・最近の完了を全体合計とリポジトリ別内訳で返す**読み取り専用**API。契約・集計定義・制約は[aide-development-summary-api.md](aide-development-summary-api.md)。

- 集計は純関数`lib/aide-development-summary.ts`、材料の読み取りは`lib/aide-development-summary-load.ts`、クエリ解釈・ページングは`lib/aide-development-summary-response.ts`、認証は`lib/aide-summary-auth.ts`。
- **Issueの件数は画面の左メニューと同じ`selectNavViewIssues`（`computeNavCountsForFilters`が1ビューぶんとして呼ぶ）を通す。** AIDE側に進捗判定を複製しない。
- **読み取りでDBを更新する既存関数には`sweepExpired: false`を渡す**（`listDispatchState`・`listSessionPlanRequests`・`listSessionQuestionRequests`）。5時間枠は`readClaudeWindowSnapshot`ではなく`peekClaudeWindowSnapshot`（メモリ上の最後の値）だけを読む。
- PR一覧の取得は`lib/pull-request-list-fetch.ts`の`fetchPullRequestListForUser`（`GET /api/pull-requests`と共用。installation単位のCI一括取得・ETag・部分失敗）。

## 環境変数

`.env.local.example` が一次情報源。DB・Supabase・GitHub App・Push通知の4系統に分かれる。

既存のworktree（`~/apps/issue-deck-worktrees/issue-<番号>`）の`.env.local`には、`start-issue.sh`が
セッション再開時に本体の`.env.local`との差分キーを追記する（#1099）。本体さえ更新しておけば、
古いworktreeを開き直したときに自動で埋まる。

**追記されるのはキーだけで、値は空のまま**（本体側にも実値が無いものがある）。`PROGRESS_REPORT_SECRET`が
その典型で、これを使う共有シークレット認証のAPI（`POST /api/progress`・
`POST /api/manual-steps/body-check`など）は、worktreeの開発サーバーでは`503 {"error":"not_configured"}`
を返す。**ローカルでこれらのAPIを叩いて挙動を確かめようとすると、認証で弾かれた応答を
「結果が空だった」と読み違える**（`.findings[]?`のようにエラーを黙って潰すjqを書くと特に気付けない。
#2417で実際に起きた）。判定関数を直接呼ぶテストで確かめるほうが確実。

追加するときはローカルの`.env.local.example`だけでなく、1Password・`.github/secrets-manifest.tsv`・
`deploy.yml` の `Send environment variables` ステップ（`env:`・改行チェックの`for name in`・`printf`の行）まで更新する
（#4804。VPSの`app-deploy-gate`が受け取った`KEY=VALUE`だけを`.env`へ書く。改行を含む値は送れない）。
マニフェストへ追記したら`scripts/sync-github-secrets.sh`でGitHub側へ同期する（#1302）。詳細は共有知識の
[knowledge/deployment.md](https://github.com/guchi-apps/docs/blob/main/knowledge/deployment.md) を参照。

**他のアプリと共有する認証値を足すときは、提供側の`op://`をそのまま参照する**（#2624）。
利用側のアイテムへ同じ値を入れ直すと、片方だけ入れ替えた時点で連携が黙って止まる。
複製と参照先の不在は`scripts/check-duplicate-secret-values.sh`が検出する（判断基準は
[cross-repo-setup-guide.md](cross-repo-setup-guide.md)「アプリ間で共有する認証値は提供側の`op://`を参照する」）。

ワークフローが実行時に値を組み立てる経路は`.github/actions/load-secrets`（複合アクション）にある。
マニフェストを読んで、GitHubのsecret/variableと1Passwordのどちらからでも同じ環境変数を作り、
片方で解決できない項目はもう片方から補う（#1306）。供給元が揃っているかは
`.github/workflows/load-secrets-check.yml`を`workflow_dispatch`で実行すると確認できる。

## 必須検査の正本（#4065）

**必須検査の正本は[`ci/required-checks.json`](../ci/required-checks.json)**で、`ci.yml`は
`scripts/ci/run-required-checks.mjs`経由でこれを実行する（ci.ymlへ直接ステップを足すと
`scripts/ci/check-ci-definition-sync.mjs`が落とす）。CircleCIによるバックアップCIと共通チェック
`issue-deck/ci-gate`は#5254で廃止した。

`ci.yml`は`lint`・`typecheck`・`unit-tests`（3分割）・`build`を同時に実行し、必須チェックの
`lint-and-build`はその結果をまとめるだけのジョブ（定義の`aggregates`。#5786）。

- まとめ役は`if: always()`で全部が`success`かを確かめる。**skippedは必須チェックを通る**ため外さない
- まとめ役の**チェックは`needs`が終わるまで作られない**。CIの合否は現れたチェックだけで決めず、
  `fetchUnmetRequiredChecks`で必須チェックの未成功も見る
- 分割はmatrixの`shard`と`strategy.job-total`を`VITEST_SHARD`で渡す。分割数はmatrixの連番を足すだけで変わる。
  ジョブの表示名に`/`を入れない（`check-rollup.ts`は最後の`/`より後ろだけを名前にする）
- `ci.yml`の`node-version`は数値を直書きする（`scripts/lib/os-compat.sh`が最初の行を読む）

**GitHub側の必須チェックは、ルールセット（`protect develop`）とclassicのブランチ保護の2か所に置けて、
両方が同時に効く**（#5298）。#5257はルールセットだけを`lint-and-build`へ戻し、classic保護に
`issue-deck/ci-gate`が残ったため、発行元の無いステータスを待ってdevelop向けPRが全件`blocked`になった。
必須チェックを変えるときは両方を読み、両方を直す。

```bash
gh api repos/guchi-apps/issue-deck/rules/branches/develop --jq '[.[]|select(.type=="required_status_checks")|.parameters.required_status_checks[].context]'
gh api repos/guchi-apps/issue-deck/branches/develop --jq '.protection.required_status_checks.contexts'
```

classic側を直す更新コマンドは次のとおり（`contexts[]`に残したいチェック名を並べる。空にするなら
`-f 'contexts[]'`だけを渡す。#5298では`issue-deck/ci-gate`を除くためにこれで空にした）。

```bash
# 空にする（実績のあるコマンド）
gh api -X PATCH repos/guchi-apps/issue-deck/branches/develop/protection/required_status_checks -F strict=false -f 'contexts[]'
# 特定のチェックだけにする
gh api -X PATCH repos/guchi-apps/issue-deck/branches/develop/protection/required_status_checks -F strict=false -f 'contexts[]=lint-and-build'
```

**classic保護の更新は、エージェントが実行できない。** エージェント実行環境の分類器が「CI Bypass」
として拒否するため、**ユーザーが実行する手順として書く**（実行してもらうコマンドは`cd`込みの
コピペ用ブロックにしてIssueコメントへ残す）。ルールセット側は同じ制約を受けない。更新後は上の
2つの読み取りコマンドを打ち直し、両方に発行元のあるチェックだけが残っていることを確かめる。

**ずれは巡回で自動検知する**（#5313）。pollerが`POST /api/repositories/required-checks-drift-sweep`を呼び
（間隔は`REQUIRED_CHECKS_DRIFT_SWEEP_INTERVAL_MINUTES`・既定60分・0で停止）、issue-deckのdevelop・mainについて
ルールセットとclassic保護の必須チェックを取得して、(1)片方にしか無い項目、(2)`ci/required-checks.json`のグループ名・
ワークフローのジョブ名・コードが発行するcommit status（`CODE_PUBLISHED_CONTEXTS`）のどれにも無い項目を見つける。
あれば`00.check-user`＋`01.check-blocked`付きのIssueを1件起票し（本文の署名が同じなら更新せず、解消したら自動でクローズ）、
**修正はしない**。判定は[`src/lib/required-checks-drift.ts`](../src/lib/required-checks-drift.ts)、取得・通知は
[`src/lib/github/required-checks-drift-run.ts`](../src/lib/github/required-checks-drift-run.ts)。発行元を取得できないときは
全項目を誤報しないよう巡回を失敗として止める。

**必須チェックを変えるPRの確認項目**: PR本文の「確認方法」に、次の1行を入れてチェックする。

- [ ] ルールセットとclassic保護の2か所の必須チェックを読み、どちらにも発行元の無いチェックが残っていないことを確認した（classic側の更新が要る場合は、ユーザーへ依頼するコメントを残した）

画面側では、CI状態（`ciState`）は必須のcommit statusを数えない。PR詳細は`blocked`のときだけ
`fetchUnmetRequiredChecks`（`src/lib/github/required-checks.ts`）で未成功の必須チェックを引き、代表状態
（「必須チェック待ち」）とチェック行の「CI」（`cellsFromSummary`の「必須待ち」）・指摘タブのCI行の要約に重ねる。
PR一覧は引かないため、一覧の「CI」は実CIの結果のまま。

## 一覧の行に出す親子関係（#3469）

- 一覧の行は`Issue.hierarchy`（`src/types/issue.ts`）で親Issue／子Issueのバッジを出す。材料はGitHubのIssue payload（REST・Webhook）に載る`sub_issues_summary`と`parent_issue_url`で、`sync-issues.ts`が`Issue`テーブルの`subIssuesTotal`・`subIssuesCompleted`・`parentIssueUrl`へ保存し、`issue-mapper.ts`が`lib/issue-hierarchy.ts`の`buildIssueHierarchy`で写す。判定と文言は`resolveIssueHierarchyBadges`
- **一覧のための近似値**で、詳細の「子Issue」（`/api/issues/sub-issues`、GitHubのネイティブ関係を都度取得）が正。列が埋まるのは同期後で、それまではバッジが出ないだけ
- スマホ一覧も`IssueList`を使うため、バッジは同じ実装で出る

## iOS拡張の一覧（#3708）

- 左メニュー「iOS拡張」（`?pane=ios-extensions`・スマホは`screen=ios-extensions`）。ウィジェット・ロック画面・ライブアクティビティ・コントロールを、iOSアプリのリポジトリごとに一覧する。パネルは`components/dashboard/ios-extensions-panel.tsx`（PC・スマホ共用）、取得は`hooks/use-ios-extensions.ts`
- 対象リポジトリは`lib/ios-extensions.ts`の`IOS_EXTENSION_REPOSITORY_NAMES`の固定リスト（`Repository`に種別の列は無い。`webview-ios-repos.ts`・`device-build-repos.ts`と同じ判断）。**新しいiOSアプリを足すときはここにも足す**
- **対象を足したときの反映のタイミング**（#4887）: リストはコード上の定数なので、本番の画面に出るのは`develop`→`main`のリリースPRがマージされ`deploy.yml`が反映した後（`develop`へのマージだけでは本番は変わらない）。反映後は、画面を開いた時点でそのリポジトリのカードが1枚増え、「追加」の起票ダイアログのリポジトリ選択にも出る。走査はリポジトリの既定ブランチ（issue-deckは`develop`）が対象で、結果はサーバーのメモリに5分キャッシュされる（「更新」ボタンで取り直す。デプロイの再起動で消える）。共有拡張（Share Extension）は検出の種類に無いため、それしか持たないissue-deckのカードは「拡張なし」と出る
- 一覧はSwiftソースの宣言（`: Widget`・`ActivityConfiguration`・`ControlWidget`・`.accessory*`）からの**推定**。`api/repositories/ios-extensions/route.ts`がデフォルトブランチのツリーから拡張らしい名前のSwiftを最大40件読み、5分キャッシュする。命名次第で漏れるため画面にも「検出結果」と出している
- 画面は同じ`Widget`構造体の置き場所を1つの**機能**にまとめる（`groupIosExtensionFeatures`。件数も機能数。#6014）。対応サイズは`.supportedFamilies(`の括弧内だけから読む（構造体の切り出しは次の`struct`までなので、本体全体を見ると`#Preview`の指定を拾う）。パスに`Watch`を含むものはApple Watch扱い
- 配置イメージ図の組み立ては`lib/ios-extension-layout.ts`、描画は`ios-extension-layout-preview.tsx`。中身の図はボタンを押したときだけ`POST api/repositories/ios-extensions/preview`がAI（`lib/claude/ios-widget-preview.ts`・機能名`ios_widget_preview`・推論側）に決まった形のJSONで作らせ、`IosWidgetPreview`へ保存する（AIの出力をHTMLとして画面へ入れない）。ウィジェットと同じディレクトリのSwiftが変わると「ソースが変わっています」を出す。一覧の走査結果はキャッシュなので、走査より後に作った図は次の走査まで古いと判定しない（`isIosPreviewStale`）
- **Macでの実描画**（#6025）: 書き出しスクリプト（`ios/scripts/render-widget-snapshots.sh`）を持つアプリは、カードの「Macで実際の描画を取り込む」で`IOS_WIDGET_SNAPSHOT`ジョブを積み（`lib/ios-widget-snapshot-jobs.ts`）、pollerの`scripts/run-ios-widget-snapshot.sh`がMacで描いた画像を`POST /api/dispatch/ios-widget-snapshots`へ送って`IosWidgetSnapshot`へ保存する。画像は`GET api/repositories/ios-extensions/snapshots/[id]`で配り、図は画像のあるサイズだけ実画像で描く。取り決め・書き出せる範囲・他アプリへの導入は[ios-app.md](ios-app.md)「ウィジェットの実描画」
- 起票ダイアログ（`ios-extension-issue-dialog.tsx`）は、起票後の「実装を開始」を閉じる（キャンセル含む）とIssue詳細へ移る（#4172）。計画の承認パネル・計画コメントは詳細にしか出ないため、通常の作成フォームと同じ挙動に揃えている
- **件数表示**（#6015）: スマホのホームのカードと左メニューは、一覧の行数の合計（`countIosExtensions`）を出す。`useIosExtensionsCount`がアプリを開いたときに`?summary=1`（サーバーのキャッシュを1時間まで使う）で取り、一覧を取り直したときはその結果で置き換える。失敗・読めないファイルがあるリポジトリが1つでもあれば数字を出さない。BlobはSHAでメモリに持つので、再走査はリポジトリごとにツリー1回で済む
- 追加・編集は画面からSwiftを生成せず、種類別テンプレート（`buildIosExtensionIssue`）でIssueを起票して通常の実装経路へ渡す（`POST /api/issues`）
- **Apple Watch向けの追加**（#6043）: 追加ダイアログの「対象」でApple Watchを選ぶと、Watchの表示方法6種類（文字盤〈コンプリケーション〉・スマートスタック・ライブアクティビティ・コントロール・Watchアプリ・通知）から選ぶ。文字盤は形（丸型・角・横長・1行）も複数選べる。定義は`WATCH_EXTENSION_KINDS`・`WATCH_COMPLICATION_SHAPES`で、**検出側の`IosExtensionKind`とは別に持つ**（検出・一覧・件数・配置図へ波及させないため。検出は従来どおりパスの`Watch`で推定する）。種類ごとの実装の目安はwatchOS 26/27時点の調査（コントロールはwatchOS 26以降、iPhoneのライブアクティビティのWatch表示はwatchOS 11以降、iPhoneのApp GroupはWatchと共有されない）で、起票する本文にも「版は実装時に確かめる」と書く

### PR一覧・通常PR詳細の情報階層（#4427）

- **代表状態は[`lib/pull-request-primary-state.ts`](../src/lib/pull-request-primary-state.ts)の`derivePrimaryState`が1か所で決める。** CI失敗・競合・レビュー指摘・修正中・判定中・マージ可能などを既存の値（`ciState`・`mergeable`・`reviewVerdict`・`repairRun`・`deriveMergeHold`）から畳むだけの表示用の純関数で、**マージ可否の判定は変えない**（マージ可否は`canMergeFromDeck`・`mergeWarnings`・確認ダイアログのまま）。古いheadへのレビュー判定は現在の指摘にしない。読めない値は成功へ倒さない。
- **リリース候補の有無（`describeReleaseCandidate`）は通常PRの代表状態とは別軸。** 候補が無くても通常PRに新しいマージ条件は足さない。
- 一覧（`pull-request-list.tsx`）の行は「リポジトリ・番号 → タイトル → 代表状態と理由（＋自動マージ保留）→ 6チェック → 詳細への導線」。**マージ・自動修正の操作は一覧に置かず**、詳細の主操作帯へ集約した。
- 詳細（`pull-request-detail.tsx`）は「短い固定ヘッダー → 本文内の全文タイトル → 主操作帯（状態・理由・自動修正・マージ・保留・デプロイ）→ 6チェック → 補足の属性 → タブ（概要／指摘／変更ファイル／活動）」。CI・レビューの根拠は「指摘」タブ、バックアップCIは「概要」の補足。
- 6チェック（`pull-request-merge-checks.tsx`）は`grouped`で「このPR（CI・コード・競合）」「リリース候補（全体・統合・Mac）」に分ける。ブランチ画面・本番マージ確認は従来の1列表示（`grouped`省略）のまま。
- **ドラフトPRは詳細の主操作帯の「レビュー可能にする」で解除する（#4453）。** 一覧は理由の文言で案内するだけで、状態は変えない。`POST /api/pull-requests/ready-for-review`が**操作の直前にGitHubから現在のPRを取り直し**、`decideReadyForReview`（[`lib/pull-request-ready-for-review.ts`](../src/lib/pull-request-ready-for-review.ts)）でopen・head SHA一致・draftを確かめてから、Node IDで`markPullRequestReadyForReview`（GraphQL）を1回だけ実行する。既にレビュー可能なら**mutationを撃たず**成功（`alreadyReady`）で返して画面に取り直させる。closed/merged・head変更は409、権限不足は403（`permission_denied`）で、いずれも成功扱いにせず日本語の理由を出す。解除後のマージ条件・確認ダイアログ・ブランチ保護は迂回しない。

### VPSメモリの自動計測（#4256）

サブPCの`scripts/vps-memory-probe.mjs`（純粋な部分は`scripts/lib/vps-memory-probe-core.mjs`）がSSH経由でVPSの`/proc`を読み、`POST /api/integrations/vps-memory/samples`で`VpsMemorySample`へ保存する。AIDE向けの読み取りは`GET /api/integrations/vps-memory`。検証・区間分け・保存は`lib/vps-memory/`、認証は`lib/vps-memory/auth.ts`。設定・取得できる項目・保存期間は[vps-memory-probe.md](vps-memory-probe.md)。
- **通常PRの詳細に「最新のbaseを取り込む」と「CIを再実行」がある（#4626）。** どちらもPC・スマホ共通の`PullRequestDetail`に置き、リリースPR・バージョンバンプPR・クローズ済みには出さない。`POST /api/pull-requests/update-branch`は操作の直前にPRを取り直し、`decideUpdateBranch`（[`lib/pull-request-update-branch.ts`](../src/lib/pull-request-update-branch.ts)）でopen・head SHA一致・フォーク・競合を確かめてから、`expected_head_sha`付きで`PUT /pulls/{n}/update-branch`（headへbaseをマージ。force pushなし）を呼ぶ。取り込みで生まれた新しいheadへ`synchronize`でCI・レビューが起動するので、自動マージ判定は既存のまま。`mergeable_state`の`behind`は詳細だけが`mergeableState`として載せ、待機理由を出す。`POST /api/pull-requests/ci-rerun`は`decideCiRerun`（[`lib/pull-request-ci-rerun.ts`](../src/lib/pull-request-ci-rerun.ts)）で、**現在のheadの`pull_request`イベントのCI runだけ**（AIレビュー・デプロイ・リリース系のworkflowと古いSHAのrunは除く）を、失敗分（`rerun-failed-jobs`）か全体（`rerun`）で再実行する。実行中・実行記録なし・head変更は409。headに実行記録が無いときの強制起動は行わず、取り込みで新headを作る案内を出す。`GET`は画面に対象workflow・状態・SHAを見せる。
- **PR詳細の対応パネルに「AIレビューを再実行」がある（#5158）。** secretの同期など、コードを変えずに指摘の前提を解消したときに使う。`POST /api/pull-requests/review-rerun`は操作の直前にPRを取り直し、`decideReviewRerun`（[`lib/pull-request-review-rerun.ts`](../src/lib/pull-request-review-rerun.ts)）でopen・develop向け・head SHA一致を確かめ、**現在のheadの`claude-review-develop.yml`（`pull_request`イベント）の最新run**を`rerun`する。実行中・実行記録なし（ローカルのレビューで判定されたPRなど）は409。PRのclose→reopenで起動し直す`restartReviewAtSameHead`は、他のワークフローや通知まで動かしreopen失敗でPRが閉じたまま残りうるため、画面の操作には使わない。**GitHubが再実行を`cannot be retried`の403で拒んだときだけ**（ジョブが`queued`のまま取り残されたrun。#5212）、取り直したPRを`decideReviewRestart`で確かめて、下書き→レビュー可能の往復で`ready_for_review`のrunを起こす。権限不足の403とは`isWorkflowRunRetryRefused`で分ける。実行機待ちで取り残されたPRは、巡回`runReviewStallRescueSweep`（[`lib/github/pull-request-review-stall-rescue.ts`](../src/lib/github/pull-request-review-stall-rescue.ts)。#5215）が同じ手順（`rerunPullRequestReview`）で1回やり直し、直らなければPushで知らせる。同じ巡回は、**自動マージを予約したままGitHubがマージを起こさず止まったPR**（判定から10分以上・チェック成功のまま。判定は[`lib/pull-request-auto-merge-stuck.ts`](../src/lib/pull-request-auto-merge-stuck.ts)。#5326）も拾い、`auto-merge`ジョブだけをHEADごとに1回再実行する（[`lib/github/pull-request-auto-merge-rerun.ts`](../src/lib/github/pull-request-auto-merge-rerun.ts)の`rerunPullRequestAutoMerge`。停滞から動き出したセッションの確認待ちを外したときの`resolveInterruptedSession`も同じ部品を使う）。同じパネルは**要確認（人の確認待ち）と要修正（不具合）を色・文言・並びで分ける**（要確認は空色の枠でマージ確認を先頭に置き、指摘タブの印も赤ではなく空色）。

## 全体レビュー・修正の外部エージェント向けAPI／MCP（#4588）

詳細・接続手順・異常系は[docs/review-agent-api.md](review-agent-api.md)。

- `src/lib/review-agent/auth.ts` … 専用トークン（`ReviewAgentToken`。SHA-256のみ保存・期限・失効・repository許可・read/write/resume）の発行・検証と監査（`ReviewAgentAuditLog`）
- `src/lib/review-agent/service.ts` … ツール定義と`callReviewAgentTool`（RESTとMCPの共通の入口）。取得は既存台帳の読み取りのみ、更新は`release-fix-internal-run.ts`へ委譲し、冪等性（`ReviewAgentIdempotency`）・SHA照合・独立レビュー判定を持つ
- `src/lib/review-agent/mcp.ts` … JSON-RPC（initialize・tools/list・tools/call・ping）
- `GET /api/review-agent/tools`・`POST /api/review-agent/tools/<name>` … REST。`POST /api/mcp/review-agent` … MCP（Streamable HTTP・POSTのみ）。認証は`Authorization: Bearer ida_…`
- `GET/POST/DELETE /api/settings/review-agent-tokens` … トークンの一覧・発行・失効（ログイン済みの本人のみ。UIは設定＞フリート運用）
- `release-fix-internal-run.ts`は、報告に省略可の`expectedSha`（外部向けは必須。HEADと違えば`stale_sha`）と`reviewer`（担当と別主体のレビューを独立レビューとして記録。`ReleaseFixInternalRound.reviewerKind/reviewerRef`）を受ける。旧実行ホストの経路は挙動不変

## DiscordなどのリンクプレビューのIssue・PRカード（#5036）

Discordに貼るURLは従来の`/dashboard?issue=…`・`?pr=…`のまま（#5035のUniversal Linkも`/dashboard`だけが対象）。
リンクプレビューのクローラーは未ログインで`/login`へ転送されるため、[../src/proxy.ts](../src/proxy.ts)が
**`updateSession`より前**に、クローラーUA＋`/dashboard`＋妥当な`issue=`/`pr=`のときだけ`/share/...`へrewriteする。

- `src/lib/share-card.ts`: UA判定・クエリ検証・`/share`パスの組み立て（純関数）。`share-card-server.ts`がDBから**リポジトリ名・種別・番号**と、Issueのみ**タイトル・GitHub上の作成日時**（#5090）を引く（selectはこれらと公開判定の`private`のみ。本文は読まない）
- `src/app/share/issue/[id]`・`share/pr/[owner]/[repo]/[number]`: OGメタ（`page.tsx`）とカード画像（`opengraph-image.tsx`。描画は`share-card-image.tsx`）。人が直接開くと`ShareRedirect`が`/dashboard?...`へ移す
- `/share`は`publicPaths`に入れてある（ログイン不要）。**本文・状態・担当者・コメント数はメタにも画像にも出さない**（タイトルと作成日は公開Issueに限って出す。#5090）。未存在・不正IDは存在を示さない汎用カード（200）
- カード画像（`next/og`のsatori）の既定フォントは日本語を持たない。`share-card-font.ts`が、画面用に入っている`@fontsource/murecho`のwoff（unicode-range別の分割。satoriはwoff2を読めない）から描く文字を含む分割だけを読む。**分割は1つずつ別名で登録して`fontFamily`に並べる**（同名だとsatoriは名前ごとに1つしか太さを合わせず、太字が効かない）。`lineClamp`に`overflow: hidden`を併用すると末尾の「…」が切れる
- カード画像のルートは`force-dynamic`。既定だと初回の結果がキャッシュされ、公開→非公開へ切り替えた後も古い画像を返し得る
- **公開リポジトリ（`Repository.private=false`）のIssue・PRだけがカードになる**（#5054）。非公開リポジトリは、未存在・不正IDと同じ汎用カードを返し、リポジトリ名・番号を匿名の相手へ開示しない（IssueのIDは列挙できるため）。非公開リポジトリのリンクはプレビューが出ない
- Discordはカードを長くキャッシュする。更新を確かめるときはURLに`&v=<任意>`を付ける

## 秘密値の入力（#6452）

エージェントが依頼した秘密値を設定画面の「秘密値」で受け取り、DeskMiniが1Passwordへ登録してGitHubのsecretへ同期する。設計は[secret-input.md](secret-input.md)。

- 検証・状態・固定文面: `src/lib/dispatch/secret-input.ts`。DB操作と値の寿命: `src/lib/dispatch/secret-input-run.ts`
- 受け口: 画面は`POST /api/dispatch/secret-input`、ローカルのホストは`POST /api/dispatch/sessions/secret-input`（値を返すのはここの`take`だけ）
- 画面: 設定の区分`src/components/dashboard/settings/secrets-section.tsx`（1Issueぶんの枠は`secret-input-panel.tsx`）。Issue詳細は`secret-input-link.tsx`のカードから移るだけ
- スクリプト: 依頼は`scripts/request-secret-input.sh`、登録は`scripts/run-secret-provision.sh`（`SECRET_PROVISION`ジョブ）

## 公開情報の点検（#6212）

公開リポジトリのIssue・コメントへ勤務先などの伏せたい情報が載っていないかを、起票前・投稿時（Webhook）・一括で点検する。設計と守っていることは[privacy-guard.md](privacy-guard.md)。

- `src/lib/privacy/match.ts`: 語の照合・伏せ字・手掛かり語（純関数）。`check.ts`: 語の復号・Jevの判定・`PrivacyFinding`への記録・Push通知。`scan.ts`: 一括点検を1歩ずつ進める。`precheck.ts`: 起票前の点検の共通部分（対象リポジトリの公開判定＋点検）
- API: `/api/privacy/terms`（語のCRUD。一覧は伏せ字だけ）・`/api/privacy/check`（起票前）・`/api/share/privacy-check`（iOSの共有画面の起票前。共有トークン。#6214）・`/api/privacy/findings`（一覧・問題なし）・`/api/privacy/scan`（一括点検）
- Webhook（`src/app/api/webhooks/github/route.ts`）は取り込みの後に`after()`で点検する。**登録した語はGitHub・ログ・通知の本文へ出さない**
- コミット（#6213）: ホストのpre-push（`scripts/git-hooks/privacy-pre-push.sh`。`scripts/install-privacy-git-hook.sh`が`core.hooksPath`で全リポジトリへ効かせる）と履歴の一括点検（`scripts/privacy-scan-git-history.sh`）が`git log -p`を`/api/dispatch/privacy/inspect-commits`（`DISPATCH_SECRET`）へ送る。解析は`git-log.ts`、照合・`PrivacyCommitFinding`への記録・通知は`commit-scan.ts`。**語はホストへ返さない**（場所と伏せ字だけ）
