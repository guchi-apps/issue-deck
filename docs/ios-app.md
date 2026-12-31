# IssueDeckのiOSアプリ（全体設計）

**いつ読むか**: IssueDeckのiOSアプリ（#3845）の実装・配布・更新に関わるとき。子Issue #3846・#3847の実装前。

親Issue #3845は全体の契約と追跡を持つ。実装は子Issueで行い、このファイルは方針の正とする。実装が進んで事実が変わったら、子IssueのPR側でここを更新する。

## 目的と範囲

外出先のiPhoneでIssue・PR・実装進捗を確認し、不具合のスクリーンショットやURLからIssueを起案できるようにする。

| 子Issue | 内容 | 順序 |
| --- | --- | --- |
| #3846 | iOS基盤・認証・既存画面・TestFlight配布 | 先 |
| #3847 | 共有メニューから画像・URL・文章を起案へ取り込む | #3846の完了後 |

対象外: App Store一般公開、Web画面全面のネイティブ化、スマホ上でのXcodeビルド、承認操作や本番リリースの無人自動化。ウィジェット・Live Activities・ネイティブ通知・ショートカットは後続。

## 方式

**SwiftUI＋素のWKWebViewの薄い殻**とする。Morrow・Yoteiflow・Kurashioが同じ方式で、Capacitorは使わない。画面・認証・データは本番のWebとサーバーを正とし、ネイティブ側へ二重実装しない。

| 項目 | 方針 |
| --- | --- |
| iOSプロジェクトの置き場 | 本リポジトリの`ios/`（他アプリと同じ） |
| Bundle ID | `com.gucchii.issuedeck`（`com.gucchii.<アプリ名小文字>`の規約） |
| 署名 | Teamは他アプリと共用、Automaticのクラウド署名（ASC APIキー＋`-allowProvisioningUpdates`） |
| 認証コールバック | `issuedeck://auth-callback`（他アプリのスキームと衝突させない） |
| 名称・アイコン | IssueDeckの既存のものを使う |

再利用元は`morrow/ios/`（#3846で`ios/`へ移植済み。Swiftは`ios/IssueDeck/`、手順は[ios/README.md](../ios/README.md)）（`NativeAuth.swift`・`WebViewModel.swift`・`ConnectionErrorView.swift`など）と、`ios/scripts/`・`ios-testflight*.yml`。

## 認証

現在の認証はSupabase AuthのGitHubプロバイダーで、GitHub APIの利用に`provider_token`が必須（`src/lib/supabase/github-oauth.ts`・`src/app/auth/callback/route.ts`）。Googleログインのアプリとは事情が違う。

- GitHubは埋め込みWebView内のOAuthを拒否し得るため、`ASWebAuthenticationSession`（エフェメラル）でログインする
- Morrowの方式を移植した（#3846）: `/auth/native/start`（GitHubプロバイダー・スコープ`repo user:email`はWeb版と同一、PKCEのchallenge）→ `/auth/callback?native=1`が既存の許可判定・GitHub本人確認・`provider_token`暗号化保存を通したあと60秒有効の一度限りのコードを`issuedeck://auth-callback?code=…`で返す（分岐は最後のリダイレクト先だけ）→ アプリが`/auth/native/consume`（code＋verifier）を呼んでCookieを得る。引き継ぎ用テーブルは`NativeAuthHandoff`で、暗号化の鍵は`GITHUB_USER_TOKEN_ENCRYPTION_KEY`から用途別に導出する（VAPID鍵は流用しない）
- Web側のログインボタンは変えない。クライアントのSupabaseが遷移する`…/auth/v1/authorize?provider=github`をアプリが捕まえて認証シートへ渡す（`ios/IssueDeck/AppConfig.swift`の`InterceptedRoute`）
- 許可メール判定（`isEmailAllowed`）と`provider_token`・`refresh_token`の暗号化保存を迂回する新経路を作らない
- `src/lib/supabase/middleware.ts`の`publicPaths`へ`/auth/native`を足した。他の`/api/*`の認可は変えない
- ログアウトはアプリ単位。他アプリ・他端末のセッションを巻き込まない
- GitHub App秘密鍵・サーバー用トークン・DB接続情報はアプリへ同梱しない

## 共有メニューからの起案（#3847・#4298）

> **#4298で、拡張がその場でIssueを作成できるようになった**（次節「共有画面からの直接作成」）。以下の「下書き→本体で作成」は、ログインが切れているときと結果不明のまま閉じたときの退避経路として残している。

写真・Safari・他アプリの共有メニューに「IssueDeck」（Share Extension。`ios/ShareExtension/`）が出る。**拡張は素材を端末内の「下書き」に保存するだけで、Issueは作らない。** WKWebViewのCookie認証は拡張から読めず、トークンを拡張へ持たせると認証面のリスクが増えるため、確認・アップロード・作成はアプリ本体（既存のWeb起案画面）で行う。拡張から本体を強制起動する前提は置かず、次にアプリを開いたとき（前面化・ページ読込完了・ログイン後）に取り込む。

| 項目 | 方針 |
| --- | --- |
| 受け取る素材 | 画像（最大10枚。PNG/JPEG/GIF/WebP、HEIC等はJPEGへ変換）・URL・文章。動画・任意ファイルは対象外 |
| 上限 | 1枚10MB（`POST /api/issues/images`の`MAX_FILE_SIZE`と`ios/scripts/check-consistency.mjs`で照合）、文章20,000文字。超過・未対応は共有シートで案内し受け取らない |
| 保管 | App Group `group.com.gucchii.issuedeck`の端末内（`ShareDrafts/<id>/`、ファイル保護つき）。サーバーへは取り込むまで送らない |
| 取り込み | アプリがWebViewの中で画像を`/api/issues/images`へアップロードし、既存の別ウィンドウ起案の受け渡し（localStorage `issue-create-handoff`）へ本文（メモ・文章・URL・`![image](URL)`）を書いて`/issues/new`を開く。リポジトリ・タイトル・本文・画像の確認／除外は既存画面のまま。起案画面を開いている間は次の素材を入れない |
| 認証失効 | 素材は端末に残し、バナーで「ログインすると続きから取り込めます」と案内。ログイン後に自動で再開 |
| 保持・破棄 | 取り込み完了で削除。取り込めないまま7日で自動破棄。バナーの「破棄」で手動削除。共有の取消（キャンセル）では保存しない |
| アカウント切替 | 下書きは共有時の最終ログインユーザー（`GET /api/account`のID）を所有者として持つ。別ユーザーでログインしたアプリは、所有者が違う下書きを取り込まずに破棄する |
| 重複作成の防止 | `POST /api/issues`が冪等キー（`idempotencyKey`）を受け取る。GitHubへ作成する前に予約し、同じキーの再送は作成済みの結果を返す。予約済みで結果が不明なときは409（`create_in_progress`）で「確認中」と案内し、再作成しない。確実に失敗したときだけ予約を外す。キーは起案フォームのフックが、成功するまで同じ内容の再送で使い回す（Webの起案も同じ） |

署名: 拡張のBundle IDは`com.gucchii.issuedeck.ShareExtension`、両ターゲットにApp Group entitlement（`ios/Config/`）。初回の配布でApp Group／拡張のApp IDが未登録で署名に失敗した場合は、Developerサイトでの登録（手作業）が要る。

### 共有画面からの直接作成（#4298）

共有画面でリポジトリを選び、タイトル（空欄可）・本文・画像を確認して「Issueを作成」まで完了する。**共有しただけでは登録せず、作成ボタンの操作が登録の意思。**

| 項目 | 方針 |
| --- | --- |
| 認証 | 本体がログイン中にWebView内から`POST /api/share/token`（Cookie認証）で専用トークンを発行し、Keychain共有グループ（`$(AppIdentifierPrefix)com.gucchii.issuedeck.share`）へ置く。拡張はこのトークンで呼ぶ。GitHub App秘密鍵・サーバー用トークンは同梱しない |
| トークン | `idsh_`＋256bitランダム。DBは`ShareToken`にSHA-256のみ保存。有効30日で、ページを読み終えるたびに再発行（端末識別子`deviceId`単位で前のトークンは失効。ユーザーが替わっても同じ）。Webのログアウトで`DELETE /api/share/token`が全端末分を失効。アプリは未ログイン（401）を検知してKeychainを消す |
| 使える範囲 | `GET /api/share/repositories`・`POST /api/share/issues`・`POST /api/issues/images`と、ロック画面ウィジェットの`GET /api/share/usage`（#4890）だけ。他の`/api/*`はCookieしか通らない。失効・期限切れ・形式違いは401 |
| 認可 | 検証のたびに許可判定（`decideAccess`。`ShareToken.emailVerified`は発行時の値）を通し、許可リストから外れた利用者は発行済みトークンでも401。リポジトリは起案画面と同じ対象（連携リポジトリのうちアーカイブ・非表示・「Issue作成の対象外」を除く。#5673）で、一覧には対象だけを返し、対象外・非表示への作成は403。サーバーで毎回検証する |
| 重複防止 | 冪等キーは必須（`POST /api/issues`と同じ予約方式）。キーは1回の作成操作で固定し、連打・再試行・結果不明の確認で使い回す。作成中は主操作を押せない。結果不明（通信断・409・502）は「作成済みか確認する」で同じキーを再送し、二重に作らない |
| ラベル・タイトルの自動記入（#5673） | 空欄なら仮タイトル（本文の先頭行／URLだけなら`共有: <ホスト>`）で作る。応答後にサーバー（`fillSharedIssueByAi`）が自動付与対象のラベル（30〜89番台。71を除く）を追加し、空欄だったタイトルを書き換える。画像があればアプリ内AIに画像ごと渡し（Jevは画像を読めない）、無ければ起案画面と同じJev→アプリ内AI。AI未設定・失敗は仮タイトル・ラベル無しのまま（作成は成功扱い） |
| AIが読む画像（#5673） | 本人が共有トークンでアップロードした画像だけ（本文のURLは資格にしない）。`uploads/images/.share-owners/`の記録で照合し、判定後に消す（24時間で失効）。SVG・5MB超は除き、最大3枚 |
| 失敗 | 通信・添付・サーバー拒否では入力・選択・素材を保持して再試行できる。画像は1枚ずつ上げ、上げ済みは再試行で上げ直さない |
| 保存・破棄 | 作成が成功するまで素材を破棄しない。成功したら拡張内の素材を手放し、下書きは作らない（従来の自動取り込みで二重登録されない）。ログイン切れ・結果不明で閉じるときだけ、利用者が「内容を保存して閉じる」を押した場合に下書きとして保存する。キャンセルでは何も保存・登録しない |
| アカウント切替 | リポジトリの記憶は利用者ごと。Keychainのセッションは別ユーザーのログインで置き換わり、前のトークンはサーバー側で失効する |
| 既知の制約 | 「Issueを開く」は`issuedeck://issue?id=<IssueDeckのIssue ID>`でアプリ本体を前面にし、IssueDeckのIssue詳細（`/dashboard?issue=…&mscreen=issue-detail&missue=…`）を開く（GitHubへは遷移しない。#4346）。結果不明のまま保存した下書きを本体で取り込むと、作成済みのIssueと重複し得るため、取り込み画面で確認する |

署名: 両ターゲットに`keychain-access-groups`を足した。自動署名で通る想定だが、TestFlightのビルドで署名エラーが出た場合はDeveloperサイトでの確認（手作業）が要る。

## ロック画面ウィジェット（#4890）

ロック画面の横長（2マス。`accessoryRectangular`）に、ClaudeとChatGPT（Codex）の**週間枠**を2本のバーで出す（Claudeは週間バーの上に**5時間枠**のバーも足す。グラフのみで文字は出さない。`claudeFiveHour`）（`ios/UsageWidget/`。Bundle ID `com.gucchii.issuedeck.UsageWidget`）。読み方はWeb版「AI使用量」のメーター（`usage-meter.tsx`）と同じで、塗り＝使用率、縦の目盛り＝週の経過、目盛りを越えた分（時間より速く使っている分）は斜線。ロック画面は白の濃淡だけで描かれるため、色分けはしない。

| 項目 | 方針 |
| --- | --- |
| 値の出どころ | `GET /api/share/usage`（`src/lib/widget-usage.ts`）。Claudeは`src/lib/claude/usage.ts`のキャッシュ、ChatGPTは`getCodexUsage`の`secondary`（週間枠） |
| Claudeの取り直し | 値は探り（推論1回）でしか取れず、**送信が5時間枠を開始する**。ウィジェットからの呼び出しでは、5時間枠が動いている間だけ取り直し（5分キャッシュ経由）、止まっている・値が無いときは最後に見た値を返す。サーバー再起動直後でまだ一度も取れていなければ「—」 |
| 認証 | 共有メニューと同じ専用トークン（Keychain共有グループ）。アプリでログインしてページを開いていれば発行済み。無い・失効は「IssueDeckを開くと表示されます」。トークンが使えるようになった／使えなくなった時だけアプリがウィジェットを描き直させる |
| 更新 | 30分おきを頼み（実際の間隔はiOSが決める）、その間も10分刻みのエントリで経過の目盛りを進める。通信できないときはApp Groupに置いた前回の値を出す。値が2時間以上古い・リセット時刻を過ぎた行は薄く出す |
| ホーム画面（#5460） | 同じWidgetが`systemSmall`・`systemMedium`・`systemLarge`にも対応する（`HomeUsageView`）。バーの読み方はロック画面と同じ（背景は端末の外観に合わせる）。小はClaude（5時間＋週間）・ChatGPTのバーと使用率、中は5時間枠・週の使用率とリセットまでの文字を足し、大は5時間枠・Claude週間・ChatGPT週間の3段に凡例と更新時刻を出す。データ・認証・更新間隔はロック画面と共通 |
| タップ | `issuedeck://usage`で「AI使用量」（`/dashboard?pane=usage&mscreen=usage`）を開く |

署名: 拡張のApp ID（`com.gucchii.issuedeck.UsageWidget`）はDeveloperサイトで登録し、App Group（`group.com.gucchii.issuedeck`）を付けてある（#4899）。**クラウド署名（`-allowProvisioningUpdates`＋APIキー）はApp IDへApp Groupを割り当てられない**ため、拡張を足すときは共有メニュー（#4267）と同じく、リリース前に本人がDeveloperサイトで登録する。Keychain共有はApp ID側の設定が要らず、entitlementsの`keychain-access-groups`だけで通る。登録の有無はApp Store Connect APIの`GET /v1/bundleIds?filter[identifier]=…&include=bundleIdCapabilities`で読み取りのみで確かめられる（手順の例は#4899の「完了の確認方法」）。v8.71.0（build 701）でTestFlightへ配布し、実機で表示・タップ・見た目を確認済み（#4893）。

## 確認待ちウィジェット（#6151）

ホーム画面の小（`systemSmall`）・中（`systemMedium`）・大（`systemLarge`。中・大は#6503）に、対応を待っているものの合計件数と上位の一覧を出す（`ios/UsageWidget/CheckUserWidget*.swift`）。**使用量ウィジェットと同じ拡張に同居させる**（拡張を増やすとApp IDの登録が手作業になるため）。

| 項目 | 方針 |
| --- | --- |
| 値の出どころ | `GET /api/share/check-user`（`src/lib/widget-check-user.ts`）。材料と「何が人の番か」の判定はAIDE向けサマリ（`buildDevelopmentSummary`）と同じで、読み取りのみ |
| 出すもの | 本番公開 → マージ待ちのPR → Issueの確認待ち（それぞれ待っている時間が長い順）。PRとして出す案件の対応Issueは重ねて数えない。保留中のIssue・PRと、エージェント稼働中のIssueは出さない。**件数は画面の「確認待ち」タイルとは一致しないことがある** |
| 認証 | 使用量ウィジェットと同じ共有トークン。この追加で、トークンから非公開リポジトリのIssue・PRの件名も読める |
| 打ち切り | サーバーはPRの取得を10秒で打ち切って「PRは未取得」を返し、端末は25秒待つ |
| 更新 | 30分おきを頼む（実際の間隔はiOSが決める）。通信できないときはApp Groupの前回の値（取得した利用者が同じ場合だけ）を出し、2時間以上古ければ薄く出す |
| 件数 | 小・中は3件（中は高さが小と同じで、件名が長く読める）。大は8件で、画面の小さい端末で高さが足りなければ`ViewThatFits`で7件・6件へ減らす。APIが返すのは8件まで |
| タップ | `issuedeck://home`でアプリのホームを開く（全サイズ共通。小サイズはタップ先が1つで、確認待ち・マージ待ち・本番リリースがそろう画面にする） |

ホーム画面向けのサイズはiPhoneのロック画面には置けない（ロック画面向けのサイズは追加していない）。

## ネイティブ通知（#4250）

既存のPush通知（確認待ち・リリース関連）を、iOSアプリへAPNsで届ける。**送信の呼び出し側は変えず**、送信口`sendPushNotification`（`src/lib/notifications/push.ts`）が宛先で振り分ける。

| 項目 | 方針 |
| --- | --- |
| 宛先の保存 | `PushSubscription`へ`endpoint = "apns:<端末トークン>"`で相乗り（`p256dh`・`auth`は空）。登録・解除は`POST/DELETE /api/notifications/apns`（ログイン必須・トークンは16進のみ）。設定画面の一覧・ミュート・解除はそのまま効く |
| 端末側 | `ios/IssueDeck/PushNotifications.swift`が許可要求とトークン取得、タップ時の遷移を持つ。トークンはログインCookieのあるWebViewの中から`fetch`で登録し、ページを読み終えるたびに（未ログインなら無視されるので）再試行する。前面でもバナーを出す |
| 送信 | `src/lib/notifications/apns.ts`。Node標準の`http2`・`crypto`でトークン方式（ES256のJWT。50分キャッシュ）。`apns-topic`は`com.gucchii.issuedeck` |
| 設定（サーバーの`.env`。secrets-manifestには載せない） | `APNS_KEY_P8`（`.p8`のPEM。改行は`\n`可）・`APNS_KEY_ID`・`APNS_TEAM_ID`・`APNS_ENVIRONMENT`（`production`が既定／Xcode実機デバッグは`sandbox`）。揃っていなければAPNsへは送らない |
| 失効 | 410と`Unregistered`だけ行を削除。`BadDeviceToken`は環境の取り違えでも出るため削除せず失敗として記録する |

**済んだ通知は、アプリでダッシュボードを開いたとき・前面へ戻ったときに通知センターから消す**（#4921）。APNsの通知はService Workerを通らないため、Web Push用の掃除（`registration.getNotifications()`。#2407）では消えず、確認待ちを片付けても残り続けていた。`src/hooks/use-push-notification-cleanup.ts`がアプリ内（UAに`IssueDeckIOS`）では`issueDeckPush`の`deliveredTags`／`removeDelivered`を使い、済みかどうかは同じ`selectStalePushTags`で判定する。照合の鍵は`aps.thread-id`（＝Web Pushのタグ）で、Swift側は`threadIdentifier`が一致する通知を`removeDeliveredNotifications`で消す。この操作を持たない古いビルドでは失敗するので、何もしない（従来どおり残る）。

公開完了の通知（`thread-id`は`publish-done:<公開ID>`）は、「リリース履歴」を開いたときに消す（#6241）。完了の通知が「あなたの番」を置き換えられるよう、`apns-collapse-id`は`publish:<公開ID>`のままにしてある。

`isPushConfigured()`はVAPIDまたはAPNsのどちらかが設定済みで真。Apple Developerでの鍵発行・App IDのPush Notifications有効化・`.env`への登録は本人の手作業（`71.manual-step`）。

### 設定 > 通知からのオン・オフ（#4275）

アプリ内（UAに`IssueDeckIOS`）の通知欄はWeb Push（`usePushSubscription`）ではなく、`src/hooks/use-native-push.ts`が状態を決める。Swift側の窓口はWebViewModelの`issueDeckPush`メッセージハンドラ（`status`／`enable`／`disable`／`openSettings`、#4921で`deliveredTags`／`removeDelivered`。アプリ自身のメインフレームからだけ受け付ける）。

| 項目 | 方針 |
| --- | --- |
| 状態 | 純関数`describeNativePushState`（`src/lib/native-push.ts`）。許可・受信設定・端末トークン・サーバーの`endpointKey`（`apns:<token>`）がそろったときだけ「オン」。トークンはあるのにサーバーに無ければ「失効」、取れていなければ「確認中」 |
| 受信設定 | `UserDefaults`の`pushReceivingEnabled`（既定オン）。**オフの間は起動時の許可要求・トークン登録・ページ読み込み後の再登録をしない**。オフのときはページ読み込みのたびに、サーバーに残った登録の解除（DELETE）を再試行する（最後のトークンは`pushLastDeviceToken`に残す） |
| 拒否済み | OSの許可は変えず、「iPhoneの設定を開く」だけを出す。前面復帰時にSwiftが`issue-deck:native-push-refresh`を投げ、状態を取り直す |
| テスト通知 | `POST /api/notifications/test`に`endpointKey`を渡すと、その端末だけに送る（省略時は従来どおり全購読） |

### アプリアイコンのバッジ（#5203）

WKWebViewには`navigator.setAppBadge`が無いため、`AppBadgeSync`（PWA用・#3433。確認待ち＋ブランチの反映待ち＋リリース未確認の合計。「ホーム」タブの「あなたの番」とは数え方が違う）はアプリ内では`issueDeckPush`の`setBadge`で件数をSwiftへ渡し、`UNUserNotificationCenter.setBadgeCount`で表示する。表示のオン・オフは設定 > 通知の「アプリアイコンのバッジ」（`use-native-badge.ts`。`badgeStatus`／`setBadgeEnabled`）で、`UserDefaults`の`appBadgeEnabled`（既定オン・端末ごと・通知の受信設定とは独立）。**Webは件数を常に送り、オフのときの消去はSwift側が持つ**（オンに戻した瞬間に最後の件数を出せる）。バッジの許可が無いときは画面に「iPhoneの設定を開く」を出す。数える対象は同じ欄の「リリース未確認も数える」（`use-app-badge-include-release.ts`。localStorage・端末ごと・既定オン。#5961）で選べ、Web側で件数を計算するためアプリの再ビルドは要らない。ブラウザ・PWAの通知欄にも、`setAppBadge`があるときだけ同じスイッチを出す。更新はWebViewが動いている間だけで、バックグラウンドの更新（APNsの`aps.badge`）は対象外。操作を持たない古いビルドでは呼び出しが失敗するので握りつぶす。

この変更は`ios/`に及ぶため、TestFlightの再配布後に実機で確認する。

## HTTPSリンクをアプリで開く（Universal Links。#5035）

チャット等に貼った`https://issuedeck.gucchii.com/dashboard?issue=<id>&mscreen=issue-detail&missue=<id>`（Issue詳細）と`/dashboard?pane=pull-requests&pr=<id>&mscreen=pull-requests`（PR詳細）に加え、リリース画面（`/dashboard?pane=releases&mscreen=release-history`。#5046）を、インストール済みのアプリで開く。未インストール・PCは同じURLのWeb版が開く。`issuedeck://`の認証・共有・ウィジェット用経路は別で、触れていない。

- **AASA**: `/.well-known/apple-app-site-association`と`/apple-app-site-association`（`src/app/`のルートハンドラ）。内容の正は`src/lib/ios-universal-links.ts`で、`/dashboard`＋`mscreen`が`issue-detail`／`pull-requests`／`release-history`のときだけ対象にする。`src/proxy.ts`のmatcherから除外してあり、認証もリダイレクトも掛からない
- **アプリ**: `IssueDeck.entitlements`の`applinks:issuedeck.gucchii.com`。受け取ったURLは`UniversalLink.swift`がホスト・パス・数字のIDを検証し、**IDからパスを組み立て直して**WebViewへ渡す（任意のパス・クエリは通さない）
- **未ログイン**: `middleware.ts`が`callbackUrl`にクエリも含めるので、ログイン後に元の詳細へ戻る。`toSafeRedirectPath`が内部パス以外を弾く
- **公開プレビュー**: 同じ`/dashboard?…&mscreen=`形式に載せれば同じ詳細へ遷移できる
- **署名**: Associated Domainsはプロビジョニングプロファイルにcapabilityが要る。自動署名で通るかは配布ビルドと実機で確認する

## 読み込み画面（#5846）

最初の応答が届くまではWebの読み込み画面を描けないため、アプリ側の`LoadingView`が受け持つ。

- 画面全体の読み込みが1秒を超えたら出し、8秒を超えたら「時間がかかっています」と再読み込みへ変える（文言はWebの`loading-screen-message.ts`と揃える）
- **下ろすのはWebの画面が描けた時点**（`didCommit`の後に2フレーム待つ）。`didFinish`まで覆うと、先に流れてくるダッシュボードのスケルトンが隠れる
- **開始と終了は`webView.isLoading`でも見る。** 中断（`NSURLErrorCancelled`・WebKitの102）と5xxで自分から止めた場合は失敗の処理が走らないため、これが無いと読み込み画面が残る
- 認証シートをキャンセルすると`issue-deck:native-auth-cancelled`をWebへ投げ、ログインボタンを押し直せる状態へ戻す。合図を持たない古いビルドでは、Web側が8秒で戻す


## 更新と配布

**Webだけの更新とiOSバイナリの更新を区別する。**

| 変更の種類 | 反映 |
| --- | --- |
| Web・サーバー（`src/`など） | 本番デプロイ（`main`）で即時にアプリへも反映。TestFlightの再配布は不要 |
| `ios/`配下（Swift・設定・アイコン・共有拡張） | `ios/`に実質変更があるときだけTestFlightへ再配布する |

配布は他アプリと同じ流れにする。`deploy.yml`成功→`ios-testflight-trigger.yml`→`ios-testflight.yml`（macOSランナーで署名・アーカイブ・アップロード・ASCでの処理待ち・内部グループ配布）。ビルド番号は`run_number*100+run_attempt`、完了時にタグ`ios-testflight/<ビルド番号>`を打つ。認証情報は`ASC_KEY_ID`・`ASC_ISSUER_ID`・`ASC_KEY_P8`（1Passwordの`apps/AppStoreConnect`を共用）。

issue-deck自身の配布状況は、既存の他アプリと同じ経路で画面に出す。**ビルド成功と実際の配布成功を混同しない**。接続は**#3846で**`src/lib/webview-ios-repos.ts`（固定リスト）へissue-deck自身を追加済みで、完了タグは`ios-testflight/<ビルド番号>`の規約に揃える。判定は`src/lib/ios-testflight-status.ts`の6段階判定で行う。失敗の自動起票は`src/lib/ios-distribution-failure.ts`が受け持つ。詳細は[multi-agent/release.md](multi-agent/release.md)のiOS節。

本人の手作業（App Store Connectでのアプリ登録・初回の内部テスターグループ作成など）が残る場合は、`71.manual-step`の単独Issueとして切り出す。

## 既知の懸念

- WKWebViewではWeb Push（`public/sw.js`）が動かない。ネイティブ通知は「ネイティブ通知（#4250）」のとおりAPNsで受け取る
- キーボード・日本語入力・画面余白は実機で確認する（Webのsafe-area対応との両立を#3846で確認）
- WebViewは下端まで広げており、`contentInsetAdjustmentBehavior`が既定のままだと下の安全領域ぶんだけWebのレイアウト高さが縮み、フッター下に空きが出る（#4258）。`.never`にしてPWAと同じ下端までの描画に揃えている。実機（TestFlight）で確認する
- iPad対応（#4283）: 以前は対応端末がiPhoneのみ（`TARGETED_DEVICE_FAMILY = 1`）だったため、iPadでは互換モードのスマホ縦画面（幅約393px）で動いていた。アプリ本体・ShareExtensionとも`1,2`にし、iPadの向きは縦・横すべてを許可している（iPhoneは縦のまま）。iPadの横向き（幅1180px）はWebの`md:`・`lg:`の既存レスポンシブでPC相当の配置になる。Xcodeがsubpcに無いため、iPadでの見た目と回転は実機（TestFlight）で確認する

## 完了の判定と記録

PRのマージだけでは完了としない。次は子Issueのコメントに実機での確認結果を残す。

| 記録する項目 | 記録先 |
| --- | --- |
| TestFlight経由のインストール・起動、確認したビルド番号／バージョン | #3846 |
| ログイン成功・取消・失敗・権限不足、再起動後の復元、失効時の再ログイン | #3846 |
| 日本語入力・キーボード表示中の主要操作、通信不能時の再試行 | #3846 |
| 共有メニューから画像・URL・文章を起案できること | #3847 |
| Web/PWAに回帰が無いこと | #3846・#3847 |

## Macでのビルド確認（#3846）

subpcにXcodeは無いが、Tailscale SSHでMac（`guchimac-mini`）へ入れる。`ios/scripts/remote-build-check.sh`は作業ツリーの`ios/`をMacへ送り、共有スキーム`IssueDeck`を署名なしの`xcodebuild`（iOS Simulator向け）でビルドする。コンパイルが通るかの確認用で、署名・TestFlight・実機の挙動は確かめない（実機の項目は上の表のとおり本人が確認する）。

## 不要な拡張の削除依頼（#6056）

「iOS拡張」画面の機能の行にある「削除を依頼」から、削除依頼のIssueを起票できる（置き場所を複数選べ、全部選ぶと丸ごと削除、一部ならその置き場所だけを外す）。一覧はソースからの検出結果なので、画面側で非表示にしても次の更新で復活するため、削除は実装エージェントがSwiftから消す形にした。起票の経路は「編集を依頼」と同じ（`buildIosExtensionIssue`の`mode: "delete"`）。この場でファイルは消さない。

## ウィジェットの実描画（#6025）

「iOS拡張」画面の配置イメージ図は、**Macのシミュレータで実際に描画した画像**があるサイズはその画像で、無いサイズは#6014のAIの図で描く。画面の各アプリのカードにある「Macで実際の描画を取り込む」を押すと、そのアプリの既定ブランチの先頭コミットを描いて取り込む（数分かかる。値は見本データ）。

### タップしたときのアプリ画面（#6057）

配置イメージ図の右に、ウィジェット・コンプリケーションを**タップしたとき開くアプリ画面**（Apple Watch向けはウォッチアプリの画面）を「→ タップで開く」として並べる。「中身の図を作る／作り直す」のAI生成が、ウィジェット側のソースに加えて、タップ先を受けるアプリ側のファイル（`*App.swift`・`ContentView.swift`・`UniversalLink.swift`など。Watch向けはWatchのパスのものだけ。最大4件・20,000字の別枠）を読んで作る。実描画ではないため「AIによる推定」と明記する。

- 保存JSONの`tap`は3状態: キー無し＝未生成（#6014以降の既存の図。「作り直す」を促す）／`null`＝調べたが読めなかった（「タップ先: 未検出」）／オブジェクト＝遷移先の図（`parseIosWidgetPreview`が区別する）
- アプリ側ファイルは図の古さ判定（`sourceHash`）に含めない。含めると保存済みの図が全て古くなるため、遷移先の変更は「作り直す」で反映する

### 流れ

1. 画面が`POST /api/repositories/ios-extensions/snapshots`で`IOS_WIDGET_SNAPSHOT`ジョブを積む。実行先は申告（`iosWidgetSnapshotCapable`）のあるオンラインのホストを手作業と同じ優先順で選ぶ。描くコミットは積んだ時点の既定ブランチの先頭に固定する（`DispatchJob.headSha`）
2. pollerがジョブを取り、`scripts/run-ios-widget-snapshot.sh`をバックグラウンドで起こす。ランナーは対象リポジトリをそのコミットで一時ディレクトリへcloneし、`ios/scripts/render-widget-snapshots.sh <出力先>`を実行する。描画中は2分おきに`running`を報告して生存を知らせる
3. 書き出しスクリプトは`ios/`をMacへ送り（Mac自身ならその場で）、テストターゲットを`xcodebuild test`で実行する。テストが出力先へ画像と`manifest.json`を書く
4. ランナーが`POST /api/dispatch/ios-widget-snapshots`へ送り、サーバーがリポジトリぶんの画像（`IosWidgetSnapshot`）を丸ごと置き換える。そのあと`succeeded`を報告する

ジョブの状態はiOS拡張の画面にだけ出す（実行状況パネルの一覧には載せない。アプリ内AIのCodex実行と同じ扱い）。ホストがオフライン・pollerが未更新だと`QUEUED`のまま5分で時間切れになり、画面に「実行先へ届きませんでした」と出る。

### 書き出せる範囲

| 置き場所 | 書き出し | 備考 |
| --- | --- | --- |
| ホーム画面（小・中・大・特大） | する | 既定の余白16pt・角丸・ライト外観の背景を付けて描く |
| ロック画面（丸型・横長・日付の行） | する | ダーク外観・透過背景で白の濃淡として描く。実機の単色（vibrant）描画とは色味が少しずれる |
| ライブアクティビティ（ロック画面の表示） | する | `ActivityConfiguration`のロック画面側のビューを描く |
| Dynamic Island・コントロール | しない | システムが描くため。画面ではAIの図のまま |

### 各アプリへの導入（取り決め）

1. **ビューはサイズを引数で受ける。** `@Environment(\.widgetFamily)`は外から差し替えられないので、`Widget`の`StaticConfiguration`などの中では環境値を読んで渡し、表示のビューは`family: WidgetFamily`を引数で受ける（issue-deckは`ios/UsageWidget/UsageWidgetViews.swift`）
2. **表示のビュー・見本データを、`Widget`・`TimelineProvider`・`@main`と別のファイルに置く。** 書き出しのテストターゲットはこのファイルだけをコンパイルする（同期フォルダの`membershipExceptions`で`@main`のあるファイルを外す）。**表示のファイルはウィジェットと同じディレクトリに置く**——画面の「古い描画」の判定は、ウィジェットのファイルと同じディレクトリのSwiftの版で行うため
3. **Unitテストターゲット（ホストアプリ無し）と、それだけを持つ共有スキームを足す。** issue-deckは`IssueDeckSnapshotTests`と`IssueDeckSnapshots.xcscheme`。`ios/SnapshotTests/WidgetSnapshotWriter.swift`はそのまま写して使い、アプリごとのテスト（issue-deckは`UsageWidgetSnapshotTests.swift`）で、`supportedFamilies`のサイズごとに`writer.write(path:widget:surface:)`を呼ぶ。`path`はリポジトリのルートからのウィジェットのファイル、`widget`は`Widget`に準拠した構造体名（画面の機能の`パス#構造体名`と一致させる）。**ウィジェットが複数あっても書き出すテストは1つにする**（`finish()`が`manifest.json`を丸ごと書くため、テストを分けると後のテストが前の分を消す。#6151）
4. **`ios/scripts/render-widget-snapshots.sh <出力先>`を置く。** issue-deckのものを写し、プロジェクト名・スキーム名だけ直す。この名前のファイルがあるリポジトリだけ、画面にボタンが出る

`manifest.json`の形・検証は`src/lib/ios-widget-snapshots.ts`（`parseIosWidgetSnapshotManifest`）が正。ツリーに無いパス・PNGでない画像・知らないサイズは保存しない。手元で試すときは`ios/scripts/render-widget-snapshots.sh /tmp/out`を実行し、`/tmp/out`の画像を見る。
