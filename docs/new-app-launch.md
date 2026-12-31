# 新規アプリの立ち上げ

**いつ読むか**: 画面の「新規アプリを立ち上げる」を触るとき。立ち上げで作られるIssueの中身を変えるとき。

新しい個人アプリの立ち上げ（#2188）を、issue-deckの画面から一続きで行う仕組み。
「何を作るか」の相談から、GitHubリポジトリの作成と残りの作業のIssue起票までを扱う。

作業手順そのものの正は共有知識（`guchi-apps/docs`の`guides/new-app-checklist.md`）で、
**ここに手順を複製しない。** このドキュメントが持つのは「issue-deckが何を自動化し、
何を人へ残すか」の線引きと、その理由。

## 入口

- PC: 左メニューの最下部「新規アプリを立ち上げる」
- スマホ: ホーム画面のメニューの最下部（同じ1行）

**丸ボタン（FAB）は増やさない。** 使うのは年に数回で、いちばん使うIssue作成の導線を
1タップ遠くする理由が無い。常設するのも1行だけにして、上の常用の並びには混ぜない。

## 4つのステップ

| ステップ | すること | 実装 |
|---|---|---|
| 0. 相談 | 構想メモから仕様案を読み込むか、何を作るかをAIと数往復して固める。仕様案（名前・種別・DB・認証・URL）が下にまとまる | [`lib/claude/new-app-consult.ts`](../src/lib/claude/new-app-consult.ts)・[`lib/new-app/idea-doc.ts`](../src/lib/new-app/idea-doc.ts) |
| 1. 基本 | アプリ名・リポジトリ名・公開範囲・概要。リポジトリ名の空きをGitHubで確かめる | [`lib/new-app/spec.ts`](../src/lib/new-app/spec.ts) |
| 2. 配置 | 種別・公開URL・本番ポート・DB名・認証・マルチエージェント運用の要否と、畳んだ「体裁と運用」（表示名・アイコン・PWA・更新履歴・撮影バイパス） | 同上 |
| 3. 確認 | 作られるもの8件（共通ログインのアプリは9件）を「自動 / 代行できる / あなたが実行」の内訳付きで出す | [`lib/new-app/plan.ts`](../src/lib/new-app/plan.ts) |

**相談と設定を同じ画面に混ぜない。** 会話しながら横で仕様が埋まっていく形も検討したが、
スマホでは会話と設定の両方を1画面に収めることになる。相談を先に終えて値を引き渡す形なら、
どちらのステップも393pxに素直に収まる。

**相談で決まっていない項目は空のまま渡す**（`normalizeDraft`が知らない値・使えない値を
`null`へ落とす）。埋めさせると、聞かれていない前提が既定値として設定ステップへ流れ込む。

### 構想メモから読み込む（#2432）

構想の置き場（`guchi-apps/ideas`。#2430）で仕様を固めてある場合、ステップ0の先頭の
「構想から読み込む」で`ideas/<候補名>/README.md`を選べば、雛形（`templates/idea.md`）の
末尾の「仕様案」の表がステップ1・2の入力欄へ入る。**相談は要らない**——読み込むとそのまま
設定ステップへ進む。

- **解析は`lib/new-app/idea-doc.ts`（純粋関数）、取得は`lib/github/ideas-api.ts`**。
  ウィザードのコンポーネントが前者を直接importするので、この分け方は`spec.ts`と同じ制約
- **項目名は括弧書きを外した部分一致で突き合わせる**（`アプリ名（画面に出る名前。日本語可）`
  → `アプリ名`）。人が手で書くファイルなので、完全一致では拾えない
- **雛形のまま触られていない行は取り込まない。** 雛形の値の欄には選択肢そのもの
  （`public / private`・`はい / いいえ`）が入っているため、**選択肢を2つ以上同時に指せる値は
  選ばれていない**と見て「未決」に回す。実物の`templates/idea.md`を通すと、取り込まれるのは
  既定値が書いてある「テーマカラー」1件だけになる
- **1項目でも読めなかったときに全体を捨てない。** `lib/new-app/parse.ts`が「知らない値は
  全体を`null`」にしているのとは方針が逆で、あちらは実際にリポジトリを作る経路、こちらは
  **人が見て直せる入力欄を埋めるだけ**の経路だから。読めた項目・未決の項目・読めなかった値の
  3つを読み込んだ直後に並べ、設定ステップにも「構想から読み込んだ項目」を1枚出す
- **入力欄ごとにバッジは付けない。** 構想由来の値も人が直せる普通の値で、欄ごとに印を付けると
  「直してはいけない値」に見える
- **パスは`ideas/<候補名>/<ファイル>.md`に限る**（`isIdeaDocPath`）。画面から来た文字列を
  contents APIへ渡す経路なので、構想の置き場の他の場所を読める形にしない
- **`guchi-apps/ideas`を読めなくてもエラーにしない。** 一覧が空・権限が無い場合は1行の案内に
  なるだけで、相談から始める人の邪魔をしない

### 構想の正と一覧・削除（#3251）

構想の正は引き続き`guchi-apps/ideas`に置く。立ち上げ前でissue-deckのDB上に対象リポジトリが
無い段階からMarkdownを編集でき、Git履歴も残るためである。issue-deckは本文をDBへ複製せず、
「構想」画面を開いたときだけ一覧と本文を取得する。

削除は`README.md`だけでなく`ideas/<候補名>/`配下を対象にする。ファイルごとのContents APIでは
途中失敗で一部だけ残りうるため、Git Trees APIで削除ツリーを作り、1コミットで反映する。
書き込み開始後の401では処理全体を再試行しない。コミット作成済みか分からない状態から再実行すると、
同じ削除コミットを二重に作る可能性があるためである。

### 相談の応答は、プロンプトではなく構造化出力で縛る（#2281）

相談は`lib/claude/`で唯一の多ターンの会話で、**履歴へ積み直すassistantの発言は`reply`の
地の文だけ**になる（画面が持っているのがそれだけのため）。モデルは自分の直前の発言が地の文
なのを見て**3往復目あたりから地の文で返し始め**、「Claudeの応答をJSONとして解析できません
でした」で会話が止まっていた。システムプロンプトに「JSONだけを出力してください」と書いても
効かない——実測で5回中4回、地の文が返る。

そこでリクエストに`output_config.format`（構造化出力）で`CONSULT_RESPONSE_SCHEMA`を渡し、
形をAPI側で縛る。同じ会話をスキーマ付きで投げると5回中5回JSONで返った。

- **`required`と`additionalProperties: false`は必須条件**で、どちらかを欠くとAPIがスキーマを
  受け付けない。まだ決まっていない項目は`anyOf`で`null`を許して表す（`type`の配列は使えない）
- `CLAUDE_CODE_OAUTH_TOKEN`（`user:inference`）で`/v1/messages`を直接叩く経路でも効く。
  対応モデルはClaude Haiku 5.5を含む（`lib/claude/`が使っているのはこれ）
- **`max_tokens`は2048**。返事＋仕様案で1024を超えると途中で切れ、切れた応答は必ず壊れたJSONに
  なる。`stop_reason`が`max_tokens`のときだけは「長すぎて途中で切れました」と原因の分かる
  文言で返す（「解析できませんでした」では短く言い直せばよいと分からない）
- **それでも地の文が返ってきたら、それを返事として扱って会話を続ける。** 詰まるのは会話の
  途中で、止めても利用者にできることが無い（仕様案が進まないだけで、設定ステップへは進める）

## 配置先（VPS／Cloudflare Workers。#6155）

「2. 配置」の先頭で選ぶ。既定はVPSで、下の「作られるもの」はVPSの内訳。
Cloudflare Workersは`guchi-apps/quiz-live`と同じ1構成（TypeScript・npm・静的ファイル＋`/api/*`の
Worker。保存はDurable ObjectsのSQLiteか、なし）だけを扱う。

| 違い | Cloudflare Workers |
|---|---|
| 聞かない項目 | 種別・公開URLの取り方・本番ポート・DB名・認証（`applyNewAppTarget`が落とす） |
| 公開URL | `https://<リポジトリ名>.guchi-apps.workers.dev/`（独自ドメインは`gucchii.com`のDNSがCloudflareに無いため扱わない） |
| 作らないもの | `guchi-apps/vps`のIssue、VPS受け入れの手作業 |
| 雛形（[`cloudflare-scaffold.ts`](../src/lib/new-app/cloudflare-scaffold.ts)） | `wrangler.jsonc`・`ci.yml`・`deploy.yml`・`preview.yml` |
| サブPCの手作業 | clone・対応表・フォルダ信頼・`CLOUDFLARE_API_TOKEN`／`CLOUDFLARE_ACCOUNT_ID`の同期 |

- Cloudflareの2つの値は1Passwordの`op://apps/Cloudflare/…`をアプリごとのrepo secretへ同期する。
  organization secretへは移していない。`apps`ボールトの`Cloudflare`アイテムに`api-token`・`account-id`が
  あることは確認済み（#6171）
- 同期には`provision-app-secrets.sh`を使えない（アプリ自身のアイテム`op://apps/<アプリ名>/…`しか同期しない）。
  新しいリポジトリの`sync-github-secrets.sh --only`を使い、代行実行は`op`にサインインしていないので
  `~/.config/issue-deck/op-writer.env`をサブシェルで読み込む
- **同じ名前のWorkerがあると初回デプロイで上書きされる。** issue-deckはCloudflareを読めないので、
  防げるのはGitHubのリポジトリ名の重複確認まで。初回デプロイ前チェックの項目にしている
- ローカルセッションのポート帯は配置先に関わらず払い出す（`wrangler dev`が`PORT`で使う）
- 雛形の`deploy.yml`は公開URLの`/api/app-version`を照合するので、初期化Issueはこの応答の実装を必須にしている
- 構想メモ（`guchi-apps/ideas`）からは配置先を読まない。相談では「Cloudflareで」と言えば反映する

## 作られるもの（8件。共通ログインのアプリは9件）

| 作られるもの | 場所 | 自動化 |
|---|---|---|
| リポジトリ | `guchi-apps/<name>` | 自動（`develop`既定・ラベル一式を写す・**雛形一式をコミット**） |
| StatusHubへの登録（共通ログインのアプリだけ） | StatusHub | 自動（オーナー専用で登録。下の「共通ログインとStatusHubへの自動登録」） |
| 親Issue「◯◯の立ち上げ」 | `guchi-apps/issue-deck` | 自動 |
| ポート帯を足すPull Request | `guchi-apps/issue-deck` | 自動（`scripts/local-repo-ports.conf`へ1行） |
| プロジェクトを初期化する | 新しいリポジトリ | 自動（起票のみ。**実装は盤面から無人実行で回せる**） |
| 初回デプロイ前チェックと公開確認 | 新しいリポジトリ | 自動（起票のみ。同上） |
| VirtualHostを追加し、アプリ一覧に載せる | `guchi-apps/vps` | 自動（起票のみ） |
| `[手作業] サブPC: VPSへ受け入れる（置き場・DB・証明書）` | `guchi-apps/issue-deck` | 代行実行できる |
| `[手作業] サブPC: シークレットを投入する` | `guchi-apps/issue-deck` | 代行実行できる |

これに加えて、GitHub Appのインストール対象が`selected`のときだけ
`[手作業] ブラウザ: GitHub Appのインストール対象へ追加する`が、さらに1件（共通ログインでなければ9件目、共通ログインなら10件目）として作られる（#2248・#2246）。

**`guchi-apps/vps`のIssueだけは、同じ対象のopenなIssueが既にあれば作らない**（#2250。
後述「同じ対象のIssueが`guchi-apps/vps`に開いていれば、起票しない」）。そのときは既存Issueへ
コメントを書き足し、画面の一覧には「既存」の印を付けて出す。

手作業の2件（か3件）は`71.manual-step`ラベル付きで、親Issueのサブissueとして紐付く。
**進捗を追う専用の画面は持たない**——サブIssueはいつもの盤面と「ユーザーの作業待ち」に
出るので、同じ状態を2か所で持たない。

サブPCの手作業Issueはclone・対応表登録・シークレット投入に加えて、Claude Codeのフォルダ信頼確認も
持つ。信頼確認だけは対象リポジトリを人が確認して答えるため「あなたが実行」とし、残りは代行できる。
ここを完了条件から外すと、新規リポジトリは申告に載っても最初のローカルセッションが起動前に失敗する。

ここで作られるものが、そのままアプリを終了させるときに片付ける対象になる。逆順の手順は
[app-shutdown.md](app-shutdown.md)を参照する。

## 共通ログインとStatusHubへの自動登録（#6616）

**対象は、VPSのNext.js（DBの有無は問わない）＋Supabase Auth＋サブドメイン配置**
（`usesSharedLogin`。[`lib/new-app/spec.ts`](../src/lib/new-app/spec.ts)）。仕様の正は
`guchi-apps/status-hub`の`docs/sso-gateway.md`。FastAPI・パス配置・Cloudflareは従来どおりで、
許可メールの投入も残る（パス配置の戻り先は登録APIが受け付けない）。

| すること | 内容 |
|---|---|
| 登録 | リポジトリを作った直後に`POST /api/access/v1/registrations`を呼ぶ。戻り先は`https://<サブドメイン>.gucchii.com/auth/sso/callback`、権限は`member`、付与は作らないので使えるのはオーナーだけ |
| 資格情報 | `ACCESS_REGISTRATION_TOKEN`（正は`op://apps/status-hub/access-registration-token`）。アプリ別トークンはStatusHubが共有トークン`<アプリID>_ACCESS_APP_TOKEN`へ書く |
| 雛形 | [`templates/shared-login/`](../templates/shared-login)を`main`から配る（接続・判定・`src/proxy.ts`・ログイン画面） |
| アプリの値 | `SHARED_TOKEN_API_SECRET`（そのアプリ専用の利用元の鍵。手作業Issueの手順で発行し、`apps/<アプリ名>`へ登録して同期。#6620）・`ISSUE_DECK_URL`（organizationの`APP_BASE_URL`） |
| 手作業から外したもの | 許可メールの写し、Google・SupabaseのRedirect URL追加（このアプリはGoogleへ直接行かない） |

- **登録に失敗しても立ち上げは止めない。** トークンが無い間は誰も入れない。サブPCの手作業Issueに
  [`scripts/register-shared-login.sh`](../scripts/register-shared-login.sh)の手順が足される。
  同じ内容なら何度実行してもよく、内容を変えると409になる
- リポジトリ名がアプリIDになる。41文字以上・連続ハイフンは立ち上げの前に断る
- 雛形の`src/proxy.ts`は公開パス以外（`/api/*`を含む）を許可された利用者にだけ返す
- 雛形のコードは`templates/`にあり、issue-deckの型チェックの対象外（依存の`@supabase/*`が無い）。
  直すときは、`@supabase/ssr`の入ったアプリへ写して型チェックする
- **前提**: StatusHubの本番に登録API・共通ログインが反映され、`SUPABASE_SECRET_KEY`と
  `ACCESS_REGISTRATION_TOKEN`が入っていること。2アプリの検証はSupabase Authを模擬したもので、
  実際のGoogleでの確認は`guchi-apps/car-care#491`・`guchi-apps/kurashio#980`が持つ

## リリース検証の導入台帳への登録は、立ち上げが自動化しない（#6103）

台帳（`src/lib/release-verification-config.ts`）に無いリポジトリは、初回の公開の統合検証が
「未導入」で失敗する（`guchi-apps/quiz-live#13`）。検証コマンドは雛形を作った後のアプリの`ci.yml`で
決まるため、立ち上げの時点では登録せず、**初回デプロイ前チェックのIssueの確認項目にする**。
登録の手順は[release-verification.md](multi-agent/release-verification.md)「新規リポジトリを足すとき」。

## 空振りの手順を出さない（#2246）

`aide-bot`の立ち上げ（#2213）では、手作業Issue 3件がそれぞれ人の着手を待つ形になっていた。
依存関係を洗い直すと、**実際に順序が必要なのは「初期化 → デプロイ」だけ**で、残りは
「Issueが分かれていたために直列に見えていた」か、**そもそも実施する必要が無い手順**だった。
とくに`#2215`（ブラウザの手作業）は5手順のうち独自に必要なものが実質1つも無かった。

外したものと、その根拠は次のとおり。**「一応書いておく」は選ばない**——不要な手順が1つでも
残っていると、それが済むまで後続が止まっているように見えるため。

| 外した手順 | 根拠 |
|---|---|
| DNSのAレコードの登録 | `*.gucchii.com`のワイルドカードAレコードを登録済み（`guchi-apps/vps#131`）。新しいサブドメインは追加登録なしで引ける |
| リポジトリごとのActions secretsの登録 | `OP_SERVICE_ACCOUNT_TOKEN`・`CLAUDE_CODE_OAUTH_TOKEN`・`WORKFLOW_PAT`はorganizationに`visibility=all`で登録済み |
| VPSへSSHしての置き場作成・`CREATE DATABASE`・`pm2 start`・certbot | `guchi-apps/vps`の「アプリをプロビジョニングする」ワークフローが実機の`scripts/provision-app.sh`を叩く（`guchi-apps/vps#132`） |
| 2つの再同期（リポジトリ・Issue） | 立ち上げ自身が実行する（#2248・`lib/new-app/resync.ts`） |
| Signalyのチャンネル作成とWebhook URLの登録 | Signalyを廃止したため通知自体が無い（#5180） |

**手順は外しても、確認は残す。** ワイルドカードのAレコードと共通secretは`## 完了の確認方法`の
コマンドとしてサブPCの手作業Issueへ移した（`sharedSecretCheck`・`wildcardDnsCheck`）。
`visibility`が`selected`へ戻されたときや、DNSが壊れたときに、定期巡回がそれを拾えるようにしておく。

### VPS実機の受け入れは、ワークフローへ流すだけにする

`guchi-apps/vps#132`が`scripts/provision-app.sh`と「アプリをプロビジョニングする」ワークフロー
（`workflow_dispatch`）を作ったので、issue-deckが出す手順は`gh workflow run`の1行になった。
`sudo`は`github-user`のNOPASSWD設定で通る（`guchi-apps/vps`のREADME「運用方針」）。

- **同じコマンドを2回流す。** スクリプトは冪等で、済んだ段は`(変更なし)`と出る。
  PM2への登録は`deploy/ecosystem.config.js`が配置されてからでないと進まないので、
  初回デプロイの前に1回、後にもう1回流す
- **実行するデバイスがサブPCになったので、手作業アシスタントの代行実行で流せる。**
  タイトルの先頭も`[手作業] VPS:`から`[手作業] サブPC:`へ変えている
  （CLAUDE.mdの`[手作業] <実行する場所>: <やること>`）
- **常駐プロセスを持たない種別（静的サイト）だけは、従来どおり実機の手順を出す。**
  ワークフローの`app_port`が必須で、`provision-app.sh`も1024〜65535を要求するため
  （`vpsProvisionable`）

## 自動化できないこと（そう決めた理由）

- **GitHub Secrets（`OP_SERVICE_ACCOUNT_TOKEN`など）の変更。** 無断で変更してよい設定ではない。
  ただし新規リポジトリでは**登録そのものが要らない**（organizationに`visibility=all`で
  入っている）。アプリ自身の値（配置先・DB名・許可メール）は後述のとおり自動で投入する。
- **GitHub Appのインストール対象への追加は、必要なときだけ残す**（#2248）。`issue-deck`・
  `issue-deck-dev`とも`repository_selection=all`で入っているので、新しく作ったリポジトリは
  何もしなくても対象に入る。`selected`へ戻されたとき（と選び方を読めなかったとき）だけ、
  ブラウザの手作業Issueを作る。**それ以外のときはIssue自体を作らない**（#2246。
  中身が空のIssueが人の着手を待つ形になっていた）。

## 体裁と運用は、既定値で畳んで置く（#2254）

共有知識の新規アプリ作成チェックリストは、計画段階で公開URLやDBのほかに**表示名・PWA対応方針・
オフライン対応・更新履歴・開発用ログイン**も決めるとしている。ウィザードはこれを
決めていなかったため、`aide-bot`ではPWA対応まで入ったものの**アイコンのデザインもテーマカラー
（`#0f766e`）も人が決めておらず**、更新履歴は持たないまま始まった。

**ステップは増やさず、「2. 配置」の末尾に畳んだパネルとして置く。** 5項目すべてに標準の
既定値を持たせ、畳んだ1行に決まった値を出す（[`lib/new-app/spec.ts`](../src/lib/new-app/spec.ts)の
`appearanceSummary`）。**開かずに「次へ」を押せることが要件**で、項目を入力欄として並べると
立ち上げの手数がそのぶん増える。

| 項目 | 既定 | 出どころ |
|---|---|---|
| 表示名 | アプリ名と同じ | `title` / `applicationName` / `appleWebApp.title` |
| アイコン・テーマカラー | 暫定で始める（`#0f172a`） | 標準方針（`standards/tech-stack.md`） |
| PWA・オフライン | PWA対応する／オフラインは対応しない | 同上 |
| 更新履歴 | 持つ | `RELEASE_CHANGELOG`（[supported-repositories.md](supported-repositories.md)） |
| 開発用ログイン | 用意する（認証があるときだけ） | ログイン後の画面をローカル・無人実行から検証する手段（issue-deck自身の`/api/dev/login`と同じ仕組み） |

守っている点が4つある。

- **決めた事実は必ず表に残す。** 「標準どおりで通した」も決定なので、親Issueと初期化Issueの
  決めごとの表へ5行として出す（`specTable`）。**ApacheのVirtualHostと疎通確認のIssueには
  出さない**——あちらの判断材料にならないので、`specTable(spec, { appearance: false })`で呼ぶ。
- **「やらない」と決めたものは、初期化Issueの「やること」に並べない**（`appearanceSteps`）。
  「PWA対応はしない」のようなチェックを置くと、消し込む相手が無い項目が増える。
- **暫定で始めたものは、親Issueの「後で決めること」に残す。** ただし**完了条件には入れない**
  ——暫定のアイコンでも公開はできるので、条件にすると立ち上げを閉じられなくなる。
- **認証が無いアプリでは開発用ログインの項目そのものを出さない**（`devLoginBypassEnabled`）。
  迂回する相手が無いので、チェックを残すと「用意したのに効かない」ものになる。

雛形（#2247）が`manifest`・アイコン・更新履歴を含むようになれば、ここで決めた値は
**雛形をどう埋めるか**の指定になる。決める場所はここのままでよい。

## 実装のうえで外せない前提

### ポートとホスト名は`guchi-apps/vps`の実物から決める

読むのは2つだけ（[`lib/github/vps-inventory-api.ts`](../src/lib/github/vps-inventory-api.ts)）。

1. **READMEの2つの表**（「アプリ一覧」と「予約済みポート（未デプロイ）」）。README自身が
   「ドメイン・ポート・プロセス管理方式の一次情報はこの表のみです」と書いている。
   **予約済みの表も必ず読む**——まだデプロイしていないぶんを落とすと二重に払い出す。
2. **`apache/sites-available/`の各vhostの`ServerName`／`ServerAlias`。**

守るべき点が3つある。

- **READMEの散文（「空きは3103・3112、および3114以降」）は読まない。** 実際に古くなっている
  （`aide`が3114を使い始めた後もそのままだった）。表から計算する。
- **vhostはファイル名で判定しない。** `wordpress.conf`の`ServerName`は`blog.gucchii.com`、
  `gucchii.conf`は`gucchii.com`というように、ファイル名とホスト名は一致しない。ファイル名で
  見ると`blog`を空きだと誤って答える。
- **PM2の設定は読まない。** `guchi-apps/vps`に`pm2/`は無く（READMEの構成図には残っているが
  実体が無い）、`ecosystem.config.js`は各アプリの自リポジトリで管理されている。プロセス管理
  方式もアプリ一覧の表にある。

**`guchi-apps/vps`を読めなかったときは自動採番せず、手入力に倒す**（`vpsRead: false`）。
ここで失敗にすると、vpsを読む権限が無いだけでウィザードが一切使えなくなる。

`githubFetch`は`Accept`ヘッダを`application/vnd.github+json`で上書きするので、
**`application/vnd.github.raw`は使えない。** base64の`content`を自分で戻す。

### ローカルセッションのポート帯は、立ち上げが払い出す

**Issueにせず、issue-deck自身のdevelopへPull Requestを作る**（#2225）。追記の内容は
「現状の最大の帯の次」（幅100）で機械的に決まり、変更は1行。Issueにすると立ち上げのたびに1行のために
実装セッションを1回起こすことになる（CLAUDE.md「同じ作業が繰り返し発生するものは、その作業を
なくすIssueを立てる」）。develop向けPRなので`claude-review-develop.yml`がCIの完了を待って
自動マージする。

- 採番は[`lib/new-app/local-port-bands.ts`](../src/lib/new-app/local-port-bands.ts)（純粋関数）。
  **空きを詰め直さない**——帯を外したリポジトリの番号を再利用すると、古いチェックアウトが
  残っているサブPCで前の持ち主と衝突しうる。
- **書式の正はシェル側**（`scripts/lib/local-repo-resolve.sh`の`local_repo_port_base`）。
  行全体が`<名前><空白><数字>`に一致しないと読まれないので、**行末コメントは書けない**。
  `local-port-bands.test.ts`が、生成した行を実際に`bash`へ読ませて突き合わせている。
- **帯を決められないときは、何も作る前に止める**（`port_band_unavailable`）。`guchi-apps/vps`の
  読み取り（`vpsRead: false`で続行）と扱いが違うのは、黙って飛ばすと帯が未確保のまま立ち上げが
  終わり、#2213と同じ漏れが再発するから。まだ何も作っていない時点なので押し直せる。
- **Pull Requestの作成そのものに失敗したときは止めない。** 残りのIssueを作らずに終える方が
  損失が大きいので、`warnings`として画面へ返す（帯の値は親Issueの本文にも残る）。
- **developへマージしただけでは効かない。** このファイルはサブPCの本体チェックアウト
  （`~/apps/issue-deck/scripts/`）から読まれるため、画面のホスト一覧で「更新して再起動」を
  押すまで反映されない（[multi-agent/generic-launcher.md](multi-agent/generic-launcher.md)）。
  **これは手作業Issueにしない**——画面のボタン1つで済む操作だから（#2009）。サブPCの手作業
  Issueの`## 前提条件`に1行書いてある。

### デプロイ用のSSH鍵は、アプリごとに専用の鍵を発行する（#3348）

雛形の`deploy.yml`は、organization共通の`SERVER_SSH_PRIVATE_KEY`ではなく**アプリ専用の鍵**（`.github/secrets-manifest.tsv`の`SSH_PRIVATE_KEY`行＝`op://apps/<リポジトリ名>/deploy-ssh-key`）でVPSへ入る。VPS側の`authorized_keys`の`command=`（`/usr/local/sbin/app-deploy-gate <アプリ名>`。`guchi-apps/vps#275`）が対象アプリを固定するため、この鍵では**そのアプリの`upload`・`env`・`deploy`の3語しか実行できず**、任意のシェルコマンドも他アプリの`.env`・PM2にも触れない。

- **ワークフローの呼び出し形**: `ssh ... upload < deploy.tar.gz` → 変数を`KEY=VALUE`で標準入力から`ssh ... env` → `ssh ... deploy`。展開・`.env`更新・`pnpm install`・`prisma migrate deploy`・`pm2`・ヘルスチェックはgate側が行うので、雛形はそれらを持たない（`TARGET_DIR`もgateが固定するためワークフローには出てこない）
- **鍵の発行手順**（サブPCで1回。秘密鍵はファイルに残さない）:
  1. `ssh-keygen -t ed25519 -N "" -C "deploy-<アプリ名>" -f "$(mktemp -u)"`で鍵を作り、秘密鍵を1Passwordの`op://apps/<リポジトリ名>/deploy-ssh-key`へ、公開鍵をVPSでの登録に使う
  2. VPSで`sudo scripts/setup-app-keys.sh add --app <アプリ名> --pubkey <公開鍵ファイル>`（`guchi-apps/vps`。`sudo`を含むため代行実行の対象外）
  3. `scripts/sync-github-secrets.sh`で`SSH_PRIVATE_KEY`をGitHubのrepository secretへ同期する
- **既存アプリも、同じ形へ移している**（#4759。repoごとのサブIssueで進める。organization共通鍵のままのアプリは移行が済むまで従来の`deploy.yml`で動く）。雛形と違って次の点に注意する
  - **gateでのアプリ名は、リポジトリ名ではなく既存の置き場とpm2のプロセス名に合わせる。** gateは`/home/github-user/apps/<アプリ名>`を置き場にし、同じ名前で`pm2 delete`する（`guchi-apps/vps`の`scripts/app-deploy-gate.sh`）。表示名・リポジトリ名を変えたアプリ（yoteiflowは置き場もプロセス名も`dayspan`）は旧名で登録する。置き場とプロセス名が食い違うアプリ・`deploy/ecosystem.config.js`以外の場所にecosystemを置くアプリ・Prisma CLIがdevDependenciesにあるアプリは、gate側の対応（guchi-apps/vps#300）を待つ
  - **gateの`env`は1行1変数で受けるため、改行を含む値を送れない。** PEMのまま1Passwordにある鍵（APNsの`.p8`など）は、ワークフローでbase64の1行へ直して送り、アプリ側でbase64も読めることを確かめる（guchi-apps/yoteiflow#1257）
  - 鍵の発行・登録・同期は**`develop`→`main`のリリースPRをマージする前に**済ませる。`deploy`ジョブが動くのは`main`へのpushなので、`develop`へのマージだけでは本番は変わらない。マニフェストの`SSH_PRIVATE_KEY`を`repo`項目へ変えると、`ci.yml`の`secrets-check`が同期まで落ちる

### 1Passwordのアイテムは、コマンドで投入する（#2249）

**フィールド名の羅列を手作業Issueに書かない。** `aide-bot`の立ち上げでは
「`db-name = app_aide_bot / ci-webhook-url / target-dir = /apps/aide-bot`」という
羅列を書いていたため、値が未登録のまま初回の本番デプロイが走り
`DB_NAME: DB_NAME is required` で失敗した（`guchi-apps/aide-bot#4`→`#8`）。

投入は[`scripts/provision-app-secrets.sh`](../scripts/provision-app-secrets.sh)が行う。
**画面（立ち上げのAPI）からは実行しない**——本番のissue-deckは1Passwordを直接読み書きせず、
書き込み用のサービスアカウント（`~/.config/issue-deck/op-writer.env`）を持つのはサブPCだけ
（画面の「シークレット同期」もワークフローを起こしているだけ。#1309）。したがって実行の場は
**サブPCの手作業Issueとローカルセッション**になる。

- **機械的に定まる値**（`target-dir`・`db-name`・`allowed-google-emails`）は**サブPCの手作業
  Issue**の1手順として出す。代行実行の条件を満たしているので、画面のボタンで流せる。
- **通知用のWebhook URLはここで扱わない。** Signalyを廃止したため（#5180）、通知先の登録手順は無く、
  スクリプトの`--ci-webhook-url`オプションも削除した。
- **`provision-secret.sh`（#1874）とは役割が違う。** あちらはマニフェストに行がある**1キー**を
  発行して本番へ反映するまでを通すもので、アイテムがまだ無い立ち上げでは使えない。こちらは
  **アイテムの新規作成と複数フィールドの一括投入**で、デプロイは起こさない。
- **GitHubのsecretへの同期には`.github/secrets-manifest.tsv`が要る**（どのKEYがどのフィールドを
  読むかの正はマニフェストで、スクリプトは参照を引数で受けない）。それを作るのは初期化Issue
  なので、サブPCの手順の時点では1Passwordへ入るだけで同期は見送られる。**同じコマンドを後から
  実行すると同期まで進む**——何度実行してもよい作りにしてあるのはこのため。初期化Issueの
  やることにも、マニフェストを作った後の同期を1項目として入れてある。
- **入ったことはGitHub側から引き直して確かめる**（`actions/secrets`の`total_count`）。同期
  スクリプトの出力は送った側の記録でしかなく、名前の取り違えや権限不足に気付けない。

### 新しいリポジトリのIssueは、立ち上げ自身が取り込む

リポジトリを作っただけでは、issue-deckのDBに現れない。`repository_selection=all`の
インストールでは新しいリポジトリを足しても`installation_repositories`のwebhookが飛ばず、
設定の「リポジトリを再同期」を押すまでDBに入らないためで、Issueの取り込みはさらにその後に
なる。当初はこの2つを人が押す手順としてブラウザの手作業Issueへ入れていたが、押し忘れると
初期化Issueが画面に出ないままになる（#2215で実際に押されていなかった）。

そこで**立ち上げの最後で、issue-deck自身が同じ2つを実行する**（#2248。
[`lib/new-app/resync.ts`](../src/lib/new-app/resync.ts)）。

- **初期化Issueを作ったあとに置く。** 先に回すと取り込むIssueがまだ無い。
- **Issueの再同期は作ったリポジトリ1つだけに絞る。** 画面のボタンは接続中の全リポジトリを
  回すが、ここで欲しいのは今作ったものだけ。
- **進捗の補完（`fillMissingProgress`）は呼ばない。** 対象はホストが実行できると
  申告したリポジトリに限られ、作った直後はまだ登録されていないので、この時点では何も変わらない。
- **失敗しても止めない。** `warnings`で「設定で2つを押してください」と画面へ返す
  （ポート帯のPull Requestと同じ扱い）。

**カンバンの盤面へ載る条件は別で、ホストがそのリポジトリを実行できること**
（[cross-repo-setup-guide.md](cross-repo-setup-guide.md)）。

### リポジトリを作った直後に、雛形一式をコミットする

盤面へ載る条件（`claude-issue-dispatch.yml`）を作るのが初期化Issue自身だったため、以前は
初期化Issueだけが無人実行で回せず、実行経路をサブPCのローカルセッションに固定し、その前提と
してcloneと`local-repos.conf`への追記を`## 前提条件`に置いていた。**リポジトリを作った時点で
callerを置いてしまえば、初期化Issueも最初から無人実行で回せる**（#2247）。

- 置くファイルの宣言は[`lib/new-app/scaffold.ts`](../src/lib/new-app/scaffold.ts)、
  ワークフローの中身は[`lib/new-app/scaffold-workflows.ts`](../src/lib/new-app/scaffold-workflows.ts)、
  GitHubとのやり取りは[`lib/github/scaffold-api.ts`](../src/lib/github/scaffold-api.ts)。
- **雛形の正はissue-deck内に置く。** `uses:`のタグ（`workflows/vN`）と`prompts-ref`を揃え
  続ける必要があり、タグを切るのも配るのもissue-deck側だから。ただし
  **`.github/templates/`には置けない**——本番の配布物（`deploy.yml`の`tar`）に`.github/`は
  入らず、実行中のNext.jsサーバーからは読めない。TypeScriptのモジュールにしてビルド成果物へ
  入れている。
- **issue-deck自身が実物を持っているファイルは、写しを作らず`main`からそのまま配る**
  （`scripts/update-env-file.sh`・
  `scripts/construct-database-url.sh`・`scripts/sync-github-secrets.sh`・
  `scripts/generate-workflow-env-block.sh`・`scripts/version-changelog.mjs`）。写しを置くと
  「実物を直したのに配られるのは古い写し」という食い違いが起こる（#2240で共有スクリプトの
  配布に同じ方針を採った）。**そのままでは置けない1行だけを、行を丸ごと指定して差し替える**
  （`sync-github-secrets.sh`の`REPO`の既定値）。目印が見つからなければ配らずに警告へ回す。
- **`develop`を切る前にコミットする。** そうすると`main`と`develop`の両方が最初から雛形を
  持つ（`develop`はこのコミットから枝分かれする）。
- **1コミットにまとめる**（Git Data APIのblob → tree → commit → ref）。Contents APIで
  1ファイルずつPUTすると、失敗したときに「どこまで置かれたのか」が履歴からしか分からない。
- **参照タグを読めなかったらcallerを1枚も置かない。** 存在しないタグを指すcallerは、置いた
  瞬間から全イベントで失敗し続ける。`warnings`で画面へ返す。
- **雛形のコミットに失敗しても立ち上げを止めない。** 初期化Issueの本文が従来の
  （サブPCのローカルセッション前提の）書き方へ切り替わる。
- **`.github/workflows/`への書き込みにはWorkflows権限が要る**（issue-deckのGitHub Appは
  `Workflows: Read and write`を持つ。[github-app-permissions.md](github-app-permissions.md)）。
  外れるとここだけが403で落ちる。

**版上げcaller（`release-flow-version.yml`）と`version-tag-check.yml`は全構成に置く**（#6427・#6536）。
`package.json`の無いfastapi・静的サイトは`version.json`（`{"version": "0.1.0"}`）も置き、callerの
`version-file`・`bump-command`をそれに向ける。公開は画面の「公開する」だけで、初回公開も同じ
（[publish-flow-rollout.md](publish-flow-rollout.md)）。

**自動マージ判定と修復系のcallerも置く**（#6578。マルチエージェント運用に対応させ、参照タグを
読めたときだけ）。以前は「画面から配る」前提で外していたが、写し元の修復callerが1つも無い新規
リポジトリは画面から配れず、自動マージされないまま残った。

- 中身は写しを作らず、`main`の`.github/templates/callers/`を読んで値を差し込む
  （[`lib/new-app/scaffold-callers.ts`](../src/lib/new-app/scaffold-callers.ts)）
- `claude-pr-repair.yml`・`deploy-retry.yml`は`deploy.yml`が要るので、Next.js系とCloudflareだけ。
  他の構成は`deploy.yml`ができてから画面で配る
- `develop`を作った後に、作成に使ったユーザーのトークンで`Allow auto-merge`と`develop`の
  必須チェック（`lint-and-build`）を設定する。失敗したぶんと、`ci.yml`がまだ無い構成の保護は、
  `warnings`と初期化Issueの手作業（`scripts/setup-develop-auto-merge.sh`）に残す

雛形に含めないものは2つ。**アプリ本体の雛形**（`create-next-app`が作るもの。空の
ディレクトリを前提にするため、初期化Issueが一時ディレクトリで作って取り込む）、
**アイコンのPNGとテーマカラーの確定**（#2254）。

**サブPCの手作業Issueは残る。** あちらの目的は1Passwordへの値の投入（#2249）で、雛形では
代われない。ただし初期化Issueの前提ではなくなり、`.github/secrets-manifest.tsv`が作成時点で
あるぶん、GitHubのsecretへの同期もその場で終わる。

### 失敗が静かに通るものは、雛形かIssue本文で先回りする（#2378）

`guchi-apps/trainroute`を**この機能を使わず手写しで**立ち上げたときに踏んだ3点は、いずれも
**失敗が警告どまりか、別の経路では成功する**ため、初期化を担当するエージェントが自力で
気づけない。テストや型チェックが通ることと動くことが別、という形で出てくる。

- **`typecheck`は`next typegen && tsc --noEmit`にする。** Next.js 16の`PageProps`・
  `LayoutProps`・`RouteContext`は`.next/types`へ生成されるグローバル型で、生成前は
  `Cannot find name 'LayoutProps'`になる。`next build`は内部で型生成するため、
  **ビルドは通るのに`typecheck`だけが落ちる**。初期化Issueにnpm scriptsごと書いてある
  （[`lib/new-app/plan.ts`](../src/lib/new-app/plan.ts)の`typecheckScript`）。
- **依存のビルドスクリプトは`pnpm-workspace.yaml`で承認済みにして始める。** pnpm 10系は
  依存の`install`/`postinstall`を既定で実行せず、**警告だけ出して終了コード0で素通りする**
  （実測: 未承認だと`Ignored build scripts: …`の枠が出るだけで`pnpm install`は成功扱い、
  `allowBuilds`を書くと`postinstall`が走る）。Prismaはこの段でクエリエンジンを取りに行く。
  承認は対話的な`pnpm approve-builds`でしか求められないので、CIでも無人実行でも承認漏れに
  気づけない。**効くのはCIとローカルだけで、VPSへは配られない**——`deploy.yml`が作るtarの
  中身（`scaffold-workflows.ts`の`archiveEntries`）にこのファイルは無く、本番で要る
  `prisma generate`はアプリ自身の`postinstall`（＝依存のビルドスクリプトではない）なので
  承認の対象外。**要否を確かめずに配布物へ足さないこと。** あわせて初期化Issueで
  `package.json`の`packageManager`を書かせる——`pnpm/action-setup@v4`もVPSの
  `corepack enable pnpm`も、ここを見てpnpmの版を決める。
- **初回の`main`マージが`v<version>`のタグを作る。** その後versionを上げずに次の
  `develop`→`main`を出すと、`deploy.yml`のtagジョブが`Tag v0.1.0 already exists`で落ちて
  本番デプロイが止まる。**雛形の`version-tag-check.yml`がmain宛PRのCIで先に落とす**ので、
  trainrouteが詰まったのは手写しでこのcallerが無かったから。初回デプロイ前チェックIssueには
  版が上がる経路（公開画面の「公開する」）を書いてある。
  **初期versionを`0.0.0`にする案は採らなかった**——タグが無ければ`version-tag-check`は
  素通りするので、最初の公開が版上げを通ることを強制できず、詰まる位置が1つずれるだけだった。
- **`release-flow-version.yml`と`version-tag-check.yml`は`multiAgent`で出し分けない。**
  どちらもエージェント運用とは関係がなく、雛形の`CLAUDE.md`も両方が存在する前提で一覧に載せている。

### 設定ファイルは`next.config.mjs`で出す（#3223）

`create-next-app`が作る`next.config.ts`のままだと、本番の`next start`が起動時にこれを
トランスパイルするためだけにSWCのネイティブバイナリを読み込み、そのまま常駐する。
ops-dashboardのカナリア（guchi-apps/ops-dashboard#291・#304）で`.mjs`化は`VmHWM`が−87MB
（−35%）・`Threads`が−3本・`restarts`が0だった（issue-deck自身は#3017で済んでいる）。
一方`--max-semi-space-size=8`はヒープが小さいアプリでは寄与がほぼ無かったため、雛形の
`node_args`には入れていない。

- **`deploy.yml`が配るのは`next.config.mjs`**（`scaffold-workflows.ts`の`archiveEntries`。
  掃除の`rm -rf`も同じ配列から作る）。新規アプリだけが対象で、本番に旧名は無いので、
  掃除の行に`next.config.ts`は並べない。
- **`next.config.ts`を`.mjs`へ置き換える手順は、初期化Issueの「やること」に書く**
  （[`lib/new-app/plan.ts`](../src/lib/new-app/plan.ts)の`nextConfigTask`）。`next.config.ts`は
  雛形が生成するのではなく`create-next-app`が作るもので、初期化Issueが取り込む段階でしか
  置き換えられないため。個人スキル（`new-app-setup`）は無人実行から読めず、
  `guchi-apps/docs`の標準は別リポジトリなので、実行する場所に近いここへ置いた。
  置き換えないと`deploy.yml`の`tar`が`next.config.mjs`を見つけられずに落ちる。

### `repository_selection`はDBではなくGitHubへ聞く

DBの`GithubInstallation.repositorySelection`は`installation`イベントでしか更新されず、
インストール画面で対象を選び直したときに飛ぶ`installation_repositories`イベントでは
更新されない。立ち上げの判断に使うと、`selected`へ戻されたことに気付かないまま手順を落とす。
そのためApp JWTで取り直す（[`lib/new-app/installation-scope.ts`](../src/lib/new-app/installation-scope.ts)）。
**読めなかったときは手順を出す側に倒す**——余分な手順が1つ増えるだけで済み、落とすと
立ち上げが黙って壊れる。

### サブPCの手作業Issueは代行実行の条件を満たす形で書く

`lib/dispatch/dispatch-job.ts`の`manualStepExecutionRejection`が見る条件をすべて満たすこと。

- `## 前提条件`の「実行するデバイス」が**サブPC1つだけ**
- 1手順にコマンドブロックが**ちょうど1つ**
- 対話が要るコマンド（`op signin`など）を含まない
- `<…>`のプレースホルダを含まない（値はすべて埋めて出す）

1つでも崩すと、その手順は「あなたが実行」として並ぶだけになる。
`lib/new-app/plan.test.ts`が、生成した本文を実物の`buildManualStepRunPlan`に通して見張っている。

### 手作業Issueの`## 完了の確認方法`は、手順と1対1のコマンドにする（#2256）

`aide-bot`の立ち上げでは、**チェックが付いているのに実際には行われていない手順**が複数あった。
1Passwordへの登録は未実施のままIssueがcloseされ、初回デプロイが`DB_NAME: DB_NAME is required`で
失敗した（`guchi-apps/aide-bot#8`として起票し直し）。原因は確認節が散文で、
**「登録されたか」を見ていなかった**こと。手作業Issueはいずれも、
`## やること`の手順ぶんの確認コマンドを`## 完了の確認方法`へ並べる。

- **効いていなければ終了コードが0にならないコマンドにする。** 代行実行も定期巡回（#2008）も
  見ているのは終了コードだけで、「期待する出力」との照合はしない。`--dry-run`のように常に0で
  終わるものを置くと、確かめていないのに通ったことになる
- **1Passwordの投入は`provision-app-secrets.sh --check`で確かめる。** 投入と同じ引数に
  `--check`を足しただけの形にしてあり、未登録が1つでもあれば終了コード1で終わる。引数がずれると
  「確かめていないフィールド」が生まれるので、`provisionCommand`が両方を1か所から組み立てている
- **secretsの確認はorganizationのsecretも数える**（`repos/{repo}/actions/organization-secrets`）。
  リポジトリのsecretだけを見ると、`visibility=all`のorganization secretで足りている場合に
  「未登録」と読めてしまう。`aide-bot`ではまさにそれで、Actions secretsへの登録は不要な手順だった
- DNSの`dig`と共通secretの数え上げは、**手順を丸ごと外した後も確認だけ残してある**（#2246。
  サブPCの手作業Issueの`## 完了の確認方法`）。確認節に置いたものだけが代行実行・巡回の対象に
  なるので、ワイルドカードDNSやorganization secretが壊れたときはここが拾う
### 同じ対象のIssueが`guchi-apps/vps`に開いていれば、起票しない（#2250）

`aide-bot`の立ち上げでは、**同じ「vhostを作って公開する」作業のIssueが`guchi-apps/vps`へ4件**
並んだ（`#121`＝立ち上げが起票・`#122`＝別セッションが「受け入れる設定が無い」として起票・
`#124`＝手作業Issue・`#128`＝デプロイ失敗の調査から起票）。**後から入ったエージェントが既存の
Issueを見つけられず、起票し直した**のが原因。

対策は2つで、判定は[`lib/new-app/launch-marker.ts`](../src/lib/new-app/launch-marker.ts)（純粋関数）、
IOは[`lib/github/new-app-existing-issue.ts`](../src/lib/github/new-app-existing-issue.ts)にある。

**1. 立ち上げが作るIssueの本文へ、不可視のマーカーを埋める。**

```
<!-- new-app-launch: {"app":"aide-bot","repo":"guchi-apps/aide-bot","host":"aide-bot.gucchii.com","kind":"vps-issue","parent":"guchi-apps/issue-deck#2213"} -->
```

**GitHubのIssue検索はHTMLコメントの中身も索引している**ので、これで引ける。人が読む本文は
変わらない（本文の先頭へ不可視のマーカーを埋める方法）。

```bash
gh issue list --repo guchi-apps/vps --state open --search "new-app-launch aide-bot" --json number,title
```

**2. 起票の前に、`guchi-apps/vps`のopenなIssueから同じ対象のものを探す。** 見つかったら
新しく作らず、そのIssueへコメントを書き足し、以降の本文（VPSの手作業Issue）もそちらを指す。

- 判定の強さは **マーカー > ホスト名 > タイトルのアプリ名** の順。同じ理由の中では**いちばん
  番号の小さい（古い）Issue**へ寄せる——重複の元になった1件目へ集約したいため
- **ホスト名で照合するのはサブドメインのときだけ。** パス配下（`gucchii.com/foo`）では
  ホスト名が既存アプリと共有で、そのホストに関わるIssueがすべて当たってしまう
- アプリ名は**タイトルだけ**を見る。本文には「他のアプリでは〜」のような言及が入りうる
- 語として一致したときだけ拾う（`aide-bot`は`aide-bottle`に当たらない）
- **検索API（`/search/issues`）は使わない。** 作った直後のIssueが索引に載るまで数十秒かかり、
  「押した直後にもう一度押す」形の重複を取りこぼす。openなIssueの一覧なら`guchi-apps/vps`でも
  1〜2ページで収まる
- **読めなかったときは従来どおり起票する。** 判定できないことを理由に起票を止めると、必要な
  Issueが1件も無いまま立ち上げが終わる。重複は人が閉じられるが、欠落は気付かれない
- **既存Issueをサブissueとして紐付けない。** 別の親が付いていることがあり、付け替えると元の
  追跡が外れる。つながりはコメントのリンクで残す
- 押す前の確認ステップにも同じ判定を出す（`POST /api/new-app/preflight`の`existingVpsIssue`）。
  後から警告だけ出しても、何が起きたのか分からない

**エージェント側にも「起票の前に探す」を書いてある**（`.github/prompts/`・`scripts/prompts/`の
実装・質問応答プロンプトと[multi-agent/labels.md](multi-agent/labels.md)）。#1875で「更新して
再起動」を入れた後も同じ形の手作業Issueが立ち続けたのと同じで、**仕組みを作っただけでは
止まらず、起票する側の基準に書いて初めて止まる。**

### 手作業の分担は、Issueの本文に書いて固定する（#2250）

`#2216`（issue-deck側のVPSの手作業）と`guchi-apps/vps#124`では、certbotの実行と
`-le-ssl.conf`を控える手順が**両方に書かれていた**。`aide-bot`では`#124`の側で実施され、
`#2216`の同じ手順が宙に浮いた。

現在の分担は**vhostの追加と`-le-ssl.conf`の取り込み＝vps側、置き場・DB・PM2・certbot＝
プロビジョニングのワークフローを流すサブPCの手作業**で、DNSは分担ごと消えた（#2246）。
分担を固定するために、`guchi-apps/vps`のIssueへ**「このIssueが持たない作業」の表を置いた**。
読んだ人・エージェントが、足りない手順を見つけたときに新しいIssueを立てず、担当のIssueへ
書き足せるようにする。

**1件へ統合はしない。** `guchi-apps/vps#132`（プロビジョニングの受け口）が入ったことで
置き場・DB・PM2・certbotはワークフロー1本になったが、`-le-ssl.conf`の取り込みは
`guchi-apps/vps`のリポジトリへのコミットなので、担当はvps側のままにする。

### 完了の判定は本番URLの`curl`で行う（deployジョブの成功は公開を保証しない）

`deploy.yml`のヘルスチェックが叩くのは**VPS内の`http://127.0.0.1:<port>/`**なので、
ApacheのVirtualHostが無くてもdeployジョブは成功する。`aide-bot`ではそのせいで
「デプロイが通った＝公開できた」と読めてしまい、vhostが無いことに気づくのが
`guchi-apps/vps#128`の調査まで遅れた（#2252）。

そこで置いているのが次の2つ。

- **親Issueの`## 完了条件`**（`buildParentIssueBody`）。先頭が
  `curl -I https://<host>/`が200か3xxを返すことで、「一覧への登録」の3項目もここへ畳んである。
  DNS・Apache・TLS・アプリのすべてを通る確認はこの1本だけ。
- **新しいリポジトリの「初回デプロイ前チェックと公開確認」Issue**（`buildDeployCheckIssueBody`）。
  初回デプロイの前に周辺インフラの疎通を確かめ、デプロイ後に公開URLまで見届ける。返らない
  ときの切り分け（名前解決→DNS、404→vhost、502/503→PM2、TLS→certbot）を表で持たせてある。

**初期化Issueへ畳まない。** 初期化Issueは`develop`へのマージで`Done`になるが、初回デプロイは
`develop`→`main`のリリースPRをマージした後なので、そこまで開いたまま追えるものが残らない。

**実行経路はサブPCのローカルセッション**（初期化Issueと同じ）。実地確認の手順は個人スキル
`initial-deploy-check`にあり、GitHub Actions上の無人実行は個人スキルを読めない。1Passwordの
解決やVPSへのSSHも無人実行からは行えない。

**雛形の`deploy.yml`（#2247）には、失敗させない形で入れる。** 疎通の確認をdeployジョブの成否に
するとcertbot前の初回デプロイが必ず落ちるので、`::warning::`として出すだけにする。初回だけの
分岐は持たない——2回目以降もApacheの設定が壊れていれば拾えるほうがよい。

### certbotが作る`-le-ssl.conf`は`guchi-apps/vps`へ戻す

`guchi-apps/vps`のドリフト検知（`.github/scripts/check-drift.sh`）は**実機の
`/etc/apache2/sites-available/*.conf`を正として列挙する**ため、certbotが作った
`<host>-le-ssl.conf`を取り込むまで「[新規（未取り込み）]」として毎日出続ける。
VPS受け入れの手作業Issueに「実行ログの末尾『リポジトリへ取り込む差分』を控えてvpsのIssueへ
コメントする」手順を置き、vpsのIssue側に2段目として取り込みを書いてある
（`provision-app.sh`が取り込むべき`:80`・`:443`両方の内容をそのまま貼れる形で出力する）。

**`:443`側の`X-Forwarded-Proto`は`"https"`でなければならない**（#2253）。certbotは`:80`の
VirtualHostをそのまま`:443`へ複製するため、`RequestHeader set X-Forwarded-Proto "http"`が
残る。アプリは自分を`http://`だと誤認し、生成したリダイレクトURIが登録済みの`https://`と
一致せず、**本番でだけOAuthログインが失敗する**。共有知識には2026-08-09の時点で記録があった
（`guchi-apps/docs`の`knowledge/deployment.md`）のに、生成する手順に入っていなかったのが
`guchi-apps/vps#124`で顕在化した理由。**認証の有無にかかわらず必ず通す**（後から認証を足す
アプリがあるため）。

現在は`scripts/provision-app.sh`がcertbotの直後にこれを直すので（`guchi-apps/vps#132`）、
issue-deckが手順として書くのは**プロビジョニングのワークフローを使えない種別（静的サイト）
だけ**になった（#2246）。

## 失敗したときの扱い

**途中で失敗しても、作り終えたものは消さない。** 作成済みのリポジトリ・Issueを`created`として
返し、画面はそれをリンクとして出す。自動で消すと、名前だけ取られたのか何も起きていないのかが
分からなくなる。**同じ内容での押し直しもしない**（リポジトリの作成で弾かれる）。続きは
作られたIssueから人が進める。

サブIssueの紐付けだけは失敗しても止めない——紐付きが欠けても各Issueは独立して読める。
