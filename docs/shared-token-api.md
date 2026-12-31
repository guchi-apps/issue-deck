# アプリ間共有トークンAPI

**いつ読むか**: issue-deckへ移行した共有トークンを、他アプリまたはAIエージェントから利用するとき。

`issue-deck`が共有トークンの唯一の正です。値を各アプリのDB・設定ファイルへ複製せず、必要な時点で
このAPIから取得します。値の登録と表示はissue-deckの設定画面でも行えます。

## 置いてよいもの・置かないもの（#4048）

共有トークンに置くのは**アプリ間の認証トークンだけ**（アプリAがアプリBのAPIを呼ぶときのBearer鍵、またはその検証側が持つ同じ値）。次の基準で判断する。

| 置く | 置かない |
| --- | --- |
| アプリ間のAPI認証に使う鍵（`OPS_API_TOKEN`・`ISSUE_DECK_IMAGE_UPLOAD_SECRET`・`ISSUE_DECK_DEVELOPMENT_SUMMARY_TOKEN`など） | 設定値（集計対象のGitHubログイン名など）。環境変数＋`.github/secrets-manifest.tsv`で持つ |
| 複数のアプリが同じ値を読む必要があるもの | 外部サービスのAPIキー（`TYPESAFE_API_KEY`・`OPENAI_API_KEY`など）。アプリ間認証ではないため、従来の環境変数（1Password→GitHub secret→本番`.env`）で持つ |

## 認証と利用元

全リクエストに`Authorization: Bearer <SHARED_TOKEN_API_SECRET>`と、利用元を表す
`X-Shared-Token-Consumer: <アプリまたはエージェント名>`を付けます。利用元と取得時刻は記録しますが、
トークン値とBearer値は記録・ログ出力しません。

`SHARED_TOKEN_API_SECRET`が未設定のときは`503`、値が違うときは`401`を返します。

## 利用元ごとの鍵（#6617）

共通の`SHARED_TOKEN_API_SECRET`のほかに、設定画面の「アプリ間共有トークン」→「利用元ごとの鍵」で利用元ごとの鍵（`stk_`で始まる値）を発行できる。

- 利用側は`SHARED_TOKEN_API_SECRET`の値をこの鍵へ差し替えるだけでよい。ヘッダーの形は同じで、利用元は鍵から決まる（`X-Shared-Token-Consumer`は無くてもよく、値は使わない）
- 読み取れる名前・書き込める名前を鍵ごとに登録する。登録外は`403 forbidden_name`。登録内容の下書きは利用記録から出る
- 書き込める名前にだけ`*_ACCESS_APP_TOKEN`を指定できる（#6620）。アプリを足すたびに名前が増える利用元（StatusHub）向けで、読み取りと他の`*`は指定できない
- 利用元の名前は、その利用元が`X-Shared-Token-Consumer`で名乗っている値と同じにする（利用記録・想定利用元と突き合わせるため）
- 拒否（`403 forbidden_name`）はサーバーのログへ利用元・名前を残す
- 保存するのはSHA-256だけで、値が画面に出るのは発行・作り直しの直後だけ。作り直し・削除をすると古い鍵はその場で使えなくなる
- 共通の鍵は切り替えが済むまで併用する。まだ共通の鍵で呼んでいる利用元は同じ区画に出る（直近30日の利用記録）。
  鍵での最初の成功より後に共通の鍵の利用記録が無い利用元は
  「切り替え済み」へ分かれ、後から共通の鍵で呼べば一覧へ戻る。全部切り替わったら`SHARED_TOKEN_API_SECRET`をサーバーの環境変数から外すと共通の鍵が止まる（鍵ごとの呼び出しは残る）

## 取得

`GET /api/shared-tokens?name=<トークン名>`は、見つかったトークンを`{ "name", "value" }`で返し、
利用記録を1件作成します。存在しないときは`404`です。

```bash
curl -fsS "$ISSUE_DECK_URL/api/shared-tokens?name=EXAMPLE_TOKEN" \
  -H "Authorization: Bearer $SHARED_TOKEN_API_SECRET" \
  -H "X-Shared-Token-Consumer: example-app"
```

## 想定外の利用元の検知（#4998）

`X-Shared-Token-Consumer`は自己申告で、`SHARED_TOKEN_API_SECRET`を持つ者はトークン名さえ分かれば
登録済みのどのトークンも取得できる。そこでトークンごとに**想定される利用元**を設定画面から登録し、
`GET`のたびに利用元と突き合わせて、**想定外ならPush通知で知らせる**（`src/lib/shared-token-consumer-alert.ts`）。

- 想定される利用元が**未設定のトークンは検知しない**。書込専用トークンなど重要なものから設定して段階的に広げる。
  設定画面では未設定のトークンに「未設定（想定外の取得を通知しません）」と出し、利用元の一覧で想定外のものを「想定外:」付きで表示する
- 突き合わせは大文字小文字を区別しない。登録値は小文字へ正規化して`SharedToken.expectedConsumers`（JSON配列）に持つ
- 通知はトークン名・利用元・時刻だけで、**値は含めない**。Web PushとiOSアプリの購読へ送る（#6549）。共有トークンはユーザーに紐づかないため、通知の種類「共有トークンの警告」をOFFにしていない全購読が宛先。購読が無い・Pushが未設定なら記録を取らず何もしない
- **同じトークン×利用元の組は24時間に1回だけ**通知する。記録は`SharedTokenConsumerAlert`に置き、条件付き更新で鳴らす権利を1つだけ取るので、
  複数プロセス・再起動でも重複しない。1件も届かなければ記録を戻し、次の取得で鳴らし直す
- 通知は応答の後（`after()`）に送り、失敗しても取得の応答は変わらない
- **事後の検知であって、取得は止めない。** 想定内の名前を名乗られると検知できない（名乗りと鍵の結びつけ・読み取り許可リストは別途検討）

## 使用状況のチェックと削除（#6294）

設定画面の「アプリ間共有トークン」で「使用状況をチェック」を押すと、全トークンを順に調べる（40件で約5分。
1件ずつの調べ直しは行を開いて押す）。説明・1Password参照先・想定される利用元は、行の「編集」で後から直せる
（名前と値はアプリが名前で取得するため変えない）。

| 判定 | 条件 |
| --- | --- |
| 使用中 | 60日以内に取得された（`action: "read"`だけ）か、コードに参照がある |
| 要確認 | 文書だけ・語が近いだけの参照、登録から60日以内、調べ切れなかった |
| 削除候補 | 上のどれでもない |

- 検索は`guchi-apps`のコード検索（既定ブランチだけ・毎分10回まで）。アーカイブ済みリポジトリの参照は数えない
- **非公開リポジトリを引けていないと0件が正常に返る**ため、`SHARED_TOKEN_API_SECRET`を引いて非公開の結果が出ることを
  先に確かめ、出なければ全件を「要確認」にする
- **削除候補は未使用の証明ではない。** 実機の`.env`へ値を直接書いた利用と、名前を組み立てる利用は見つからない。自動では削除しない
- 参照箇所からアプリ内AIが用途を推定する。送るのはトークン名・パス・該当行だけで、鍵らしい文字列は伏せる
- 結果は`SharedTokenInspection`に持つ。`SharedToken`へ書くと`updatedAt`が動き、全体レビューが設定の変更と扱うため

## 登録

`POST /api/shared-tokens`は`name`を必須とし、任意で`value`・`description`と移行元の
`sourceReference`（`op://`参照など）を受け取ります。**`value`を省略するとissue-deckがランダムな値（URLセーフなbase64・43文字）を生成して**
暗号化保存します（#4121。アプリ間認証用のように値に意味が無いものは省略する）。1Passwordなど外部で値が決まっているものを移すときだけ`value`を渡します。
成功時は`201`でIDと名称を返し、**自動生成したときだけ`generatedValue`を同じ応答に含めます（返すのはこの1回だけ）**。以降は利用側が`GET`で取得します。
同じ名称があるときは`409`です。設定画面でも値を空欄のまま登録すると自動生成し、作成直後に1回だけ表示します。

```json
{
  "name": "EXAMPLE_TOKEN",
  "value": "<トークン値>",
  "description": "example-appの外部API認証用",
  "sourceReference": "op://apps/example-app/external-api-token"
}
```

## 上書き（#3786）

`PUT /api/shared-tokens`は`POST`と同じ本文で（ただし`value`は必須。省略は`400`）、**名前が既にあれば値を置き換え**（`200`）、無ければ作成します（`201`）。
アクセストークンを再発行すると旧値が即座に失効するアプリ（StatusHubの`<アプリID大文字>_ACCESS_APP_TOKEN`など）が、
再発行の直後に新しい値へ差し替えるための経路です。`description`・`sourceReference`は指定したときだけ更新し、
省略すると既存の値を保ちます。利用記録には操作`update`（新規作成時は`create`）と利用元を残し、応答にもログにも値は出しません。
`GET`は60秒キャッシュを持たないので、上書き直後の読み取りから新しい値が返ります。

**書き込める利用元を限定している名前がある（#4164）。** issue-deck自身のログイン判定に使う`ISSUE_DECK_ACCESS_APP_TOKEN`は、
誤った値で上書きされると全員拒否になり、直す設定画面もログインの後ろにあるため画面から戻せない。
`POST`/`PUT`は利用元`status-hub`・`statushub`・`ops-dashboard`に加えて、
`X-Shared-Token-Write-Authorization: Bearer <SHARED_TOKEN_WRITE_SECRET>`を必須にする。
利用元ヘッダーは認証ではなく、専用シークレットを検証してからDBへアクセスする。
専用キーはIssueDeckとStatusHubのサーバーにのみ配り、SharedTokenのDB・読み取りAPIへ登録しない。
読み取りキーとの共用または未設定は`503 write_auth_not_configured`、不一致・欠落は`403 forbidden_write`。
通常名のPOST/PUTとGETの認証は従来どおり。

### #4164の導入順序

1. 独立した`SHARED_TOKEN_WRITE_SECRET`を作成し、IssueDeckとStatusHubのサーバー環境へ同じ値を設定する。
2. StatusHubの送信側を更新し、`ISSUE_DECK_ACCESS_APP_TOKEN`のPUT時のみ専用認証ヘッダーを付ける。
3. IssueDeckの本修正をリリースする。設定・送信側の準備前にはリリースしない。
4. StatusHubで再発行し共有トークン書き込み成功を確認する。既存トークンはこの変更では失効させない。

未設定のまま導入すると既存のログイン判定は維持するが、再発行の書き込みは停止する。
StatusHubでは書き込み失敗でも旧値が失効するため、準備が揃うまで再発行を行わない。

各アプリを切り替えたら、issue-deckの設定画面で利用日時と利用元を確認してから、1Password側の旧値を削除します。

## issue-deck自身が使う値は自DBから読む（#3561）

issue-deckは共有トークンの保存先なので、自分が使うアプリ間認証のトークンはAPIを経由せず`src/lib/shared-token-reader.ts`の`resolveSharedToken(共有トークン名, 環境変数名)`でDBから直接復号して読む。60秒メモリへ置き、DBを読んだ時点で利用元`issue-deck`の`SharedTokenUsage`を1件残す（記録の頻度はキャッシュ単位）。**取得できなければ同名の環境変数へ倒す**ので、フォールバックに黙って落ちていないかは設定画面の利用元に`issue-deck`が出ているかで確かめる。

| 共有トークン名 | フォールバックの環境変数 | 読む箇所 |
| --- | --- | --- |
| `OPS_API_TOKEN` | `OPS_API_TOKEN` | `ai-usage-export.ts`・`typesafe/usage-auth.ts`・`dispatch/ops-dashboard-codex-usage.ts` |
| `ISSUE_DECK_IMAGE_UPLOAD_SECRET` | `IMAGE_UPLOAD_SECRET` | `images/image-upload-auth.ts` |
| `ISSUE_DECK_DEVELOPMENT_SUMMARY_TOKEN` | `AIDE_SUMMARY_SECRET` | `aide-summary-auth.ts`（AIDE向け開発状況サマリAPI。#3999） |
| `ISSUE_DECK_VPS_MEMORY_TOKEN` | `VPS_MEMORY_READ_SECRET` | `vps-memory/auth.ts`（AIDEのMCPがVPSのメモリ状況を読む。#4779） |

**`OPS_API_TOKEN`は本番の`.env`へ配らない**（#4778）。設定画面の利用元に`issue-deck`が出ていることを確かめたうえで、`.github/secrets-manifest.tsv`・`deploy.yml`・`load-secrets-check.yml`から撤去した。ほかの行も、利用元を確かめてから同じ形で撤去する（共有トークンに値が無いまま配布をやめると、フォールバック先も消えて連携が止まる）。
