# 新方式の公開フローの横展開: 棚卸し（#5716）

**いつ読むか**: 他アプリを新方式の公開フロー（[multi-agent/release.md](multi-agent/release.md)「新方式の公開フロー」）へ
切り替えるとき。切り替えIssueを起票する前に、対象の行を確かめる。

2026-11-29に各リポジトリの`develop`（iOSの起動条件は`main`）を読んで作った。コードの基準は`5aa288d1`で、
**#5715（新しいリリース画面と本番復旧の統合）はまだ入っていない**。#5715のマージ後に読み直す。

## 対象と対象外

| 区分 | リポジトリ | 理由 |
|---|---|---|
| 切り替え済みの扱い | issue-deck | 新方式を最初に作ったリポジトリ |
| 切り替え可能（#5881） | morrow | 一覧には追加済み。**callerの追加と参照タグの更新（guchi-apps/morrow#1397）が済むまで切り替えない**（切り替えの操作もサーバーが拒む。#5886） |
| 切り替え可能（#5919） | aide・asset-manager・car-care・clip-hive・db-console・kurashio・status-hub・work-relay・yoteiflow | developからmainへのリリースがあり、`deploy.yml`が稼働版を照合する。一覧には追加済みで、下の「切り替えの手順」の①②が済むまでサーバーが切り替えを拒む |
| 切り替え可能（#6109） | quiz-live | 棚卸しの後に立ち上げたアプリ。一覧には追加済みで、版上げcallerと`deploy.yml`の戻し対応はguchi-apps/quiz-live#15。リリース検証の導入台帳への登録（#6103）も本番へ反映されている必要がある |
| 切り替え可能（#6426） | pi0w | `deploy.yml`が無く、ソースをReleaseで配る。`release-artifacts.yml`の成功とReleaseの公開を確かめて完了する |
| 切り替え可能（#6426） | kakitori | `deploy.yml`が無く、mainへのマージでTestFlightへ自動配信する。`ios-testflight.yml`の成功とReleaseの公開を確かめて完了する（#6447）。版上げcallerの追加はguchi-apps/kakitori#30 |
| 切り替え可能（#6532） | agent-toban | Windowsデスクトップアプリ。`deploy.yml`が無く、mainへのマージでインストーラーをReleaseへ公開する。`release-artifacts.yml`の成功とReleaseの公開を確かめて完了する。版上げcallerは導入済み |
| 切り替え済みの扱い（#6541） | kasane | 画面から立ち上げたNext.jsアプリで、立ち上げの時点で新方式が有効（#6427）。初回公開にはリリース検証の台帳（#6548）と実行ホストへの登録（#6543）が要る |
| 対象外 | solitaire | 公開停止中（guchi-apps/solitaire#214）。`RELEASE_PRODUCTION_SUSPENSIONS`に登録済み |
| 対象外 | stockly | 運用終了（guchi-apps/stockly#158）。`RELEASE_PRODUCTION_SUSPENSIONS`に登録済み |
| 対象外 | vps・subpc | mainへのマージで実機へ反映する方式で、リリースPRを持たない |
| 対象外 | docs・ideas・claude-config・uptime-kuma・wifi-speed・sensor_260218・sensor_260531・gucchii-os | developからmainへのリリース経路が無い |
| 対象外 | アーカイブ済みのリポジトリ | 運用終了 |

**solitaireは#5717の前に扱いを決める。** 共有のリリースcallerを持つため、旧方式のコードを消すと、
再公開する場合のリリースの手段が無くなる。

`deploy.yml`の無いアプリは、`publish-flow/manual-release.ts`へ確かめ方を登録する（登録が無いと本番反映で止まる）。
`publish-flow/branch.ts`は対象外だけを持つので、対象にするための追記は要らない。

## アプリごとの個別事情

稼働版の照合は、公開フローが使う`hasVersionCheck`（`src/lib/deploy-version-check.ts`）を各`deploy.yml`へ
当てた結果。**棚卸しで対象にした10件はすべて合格**する（後から足したquiz-liveは#6109で別に確認した）。

**clip-hiveはその後、本番をサブPCへ移して`deploy.yml`から照合が無くなった。** 配備先が書くcommit statusで確かめる
（#6501。[multi-agent/release.md](multi-agent/release.md)「新方式の公開フロー」）。

| リポジトリ | 版ファイル | 版の上げ方（callerの`bump-command`と`version`スクリプト） | iOS配布 | Mac検証の設定 |
|---|---|---|---|---|
| aide | `package.json` | `bump-command`で`ios/scripts/sync-version.mjs` | あり | あり |
| asset-manager | `package.json` | `version`スクリプトでiOSを同期 | あり | **なし** |
| car-care | `package.json` | `npm version`だけ | なし | — |
| clip-hive | `package.json` | `bump-command`（`--ignore-scripts`＋更新履歴） | なし | — |
| db-console | `package.json` | `version`スクリプトで更新履歴 | なし | — |
| kurashio | **`frontend/package.json`** | `version-file`と`bump-command`（`--prefix frontend`・更新履歴・iOS同期） | あり | あり |
| morrow | `package.json` | `version`スクリプトでiOSを同期 | あり | あり |
| quiz-live | `package.json` | `version`スクリプトで更新履歴 | なし | — |
| status-hub | `package.json` | `version`スクリプトで更新履歴 | なし | — |
| work-relay | `package.json` | `version`スクリプトで更新履歴とiOS同期 | あり | **なし** |
| yoteiflow | `package.json` | `version`スクリプトでiOSの同期と更新履歴 | あり | あり |
| （参考）pi0w | **`version.json`** | `python3 scripts/bump_version.py` | なし | — |

- Mac検証の設定は`release-verification-config.ts`の`macBuildCheck`。asset-managerとwork-relayはiOSがあるが
  設定が無い。切り替えIssueで、Macでのビルド確認を足すかを決める
- iOSのTestFlight配布（`ios-testflight-trigger.yml`）は**mainのデプロイ成功**（`workflow_run`）で起動するので、
  ブランチ名が`release/<番号>`に変わっても影響しない
- 統合検証のコマンドは、棚卸しで対象にした10件とquiz-live（#6103）が`release-verification-config.ts`に登録済み

## 切り替える前に要る共通の対応

版上げworkflowは`reusable-release-flow-version.yml`として共有化した（#5881）。`version-file`・`version-query`・
`bump-command`は旧方式の`reusable-release-develop-to-main.yml`と同じ意味で受け取る（依存はインストールしない）。
残りは次のとおり。

1. **サーバーが版ファイルの場所を読む**（#5919で対応済み）。developの版上げcallerの`version-file`・`version-query`を
   `readVersion`・`isVersionOnlyDiff`・前の版の読み取りに使う（無ければ`package.json`・`.version`）
2. **版ファイル・更新履歴の分類を各アプリで確かめる。** 版上げ後の差分は`categorizeChangedFile`
   （`src/lib/release-finalize.ts`）が版・更新履歴・iOSの版番号行と認めるものだけ。各アプリの更新履歴の
   置き場所が外れると、点検と版上げを繰り返す（morrowは確認済み）
3. **対象は列挙せず、対象外だけを持つ**（#6427。以前は対象の一覧へ1件ずつ足していた）。`publish-flow/branch.ts`の
   `supportsPublishFlow`は、`guchi-apps`のリポジトリのうち、リリース検証の台帳の除外（`RELEASE_VERIFICATION_EXCLUSIONS`）と
   公開停止の台帳（`RELEASE_PRODUCTION_SUSPENSIONS`。solitaire・stockly）を除くものを対象にする。対象には画面に
   切り替えのボタンが出るが、**切り替えはdevelopに版上げcallerがあり、callerの`uses:`が指す参照先（タグ）に
   共有の版上げworkflowがあるときだけ受け付ける**（`setPublishFlowEnabled`。#5886）
4. **参照タグを配る。** 版上げの共有化と、`release/<番号>`の公開PRに対応した`reusable-issue-labels.yml`は
   `workflows/v57`から使える（`v56`には含まれない）。タグは`main`の先端から切るので、
   developからmainへリリースしてから配る

### 切り替えの手順（#5919）

対象のリポジトリは、次の順で切り替える。①②は設定＞フリート運用の画面から行い、リポジトリごとのIssueは立てない。

1. **参照タグを`workflows/v57`以上へ配る**（「新しいタグを切って配る」または既存タグの配布）。`issue-labels.yml`が
   `v56`以前だと公開PRの進捗連携が動かないので、切り替えの確認（`setPublishFlowEnabled`）が拒む
2. **版上げcallerを配る**（「不足・破損しているワークフローを配る」。`release-flow-version.yml`が不足に挙がる）。
   `propagate-repair-workflows.sh`が雛形`.github/templates/callers/release-flow-version.yml`から作る。不足に挙がるのは
   `supportsPublishFlow`が対象にするリポジトリだけ。参照タグは旧Issue caller（`claude-issue-dispatch.yml`。タグ配布の
   対象外で古いまま残る）を除く既存callerの最大の版で、`v57`未満なら本体が無いので作らずに警告を残す。
   `version-file`・`version-query`・`bump-command`は`release-develop-to-main.yml`から写す。
   配布PRは自動マージされないので、各リポジトリで中身を確かめてマージする
3. **公開画面で新方式へ切り替える**。callerと参照タグが揃っていなければ、理由を出して拒む
4. **初回の公開を通す**。版上げは依存をインストールせずに動くので、`bump-command`が依存を読むスクリプトを呼ぶ
   アプリはここで確かめる。問題が出たリポジトリだけIssueにする

**新しく立ち上げたアプリ**は、画面の「新規アプリを立ち上げる」で作ったNext.js・Cloudflareの構成なら、版上げcallerを
雛形に含め、立ち上げの時点で新方式を有効にする（#6427）。手で作ったリポジトリは、上の②③で切り替える（PRは要らない）。
どちらも、リリース検証の導入台帳（`release-verification-config.ts`）への登録は別に要る（#6103。無いと統合ビルドが「未導入」で失敗する）。

**初回公開は`main`に版ファイルが無くてよい。** `develop`の版をそのまま最初の版にし、版上げworkflowは起動しない
（更新履歴の初回分は自動では書かれない）。`main`に版ファイルがあるのに読めないとき・`develop`の版が読めないときは、理由を出して止まる。

### 版上げのcaller

各リポジトリは`.github/workflows/release-flow-version.yml`を置き、**ファイル名を変えない**（サーバーがこの名前を
`develop`で起動する）。次はcallerが持つ。issue-deckの同名ファイルを写し、`uses:`をタグ参照にするのが早い。

- `run-name: release-flow-version ${{ inputs.branch }} ${{ inputs.expected_sha }}`（呼ばれる側では効かない。
  ずれると起動した実行を見つけられない）
- `workflow_dispatch`の入力`branch`・`expected_sha`・`bump_kind`と、`concurrency`
- ジョブの`permissions: contents: write・id-token: write`と`secrets: inherit`
- `uses: guchi-apps/issue-deck/.github/workflows/reusable-release-flow-version.yml@workflows/vN`と、
  `with:`の`branch`・`expected-sha`・`bump-kind`（版ファイルの場所が違うときは`version-file`なども）

自動修正・競合解消のジョブ（`RELEASE_FIX`）は実行ホストに対象リポジトリが登録されている必要がある。
切り替えIssueで確かめる。

**#5715で増えた前提**（版の上げ方・本番復旧）。

- **版の上げ方**: 画面では選ばず、版上げworkflowが差分から判定する。APIの`start`に`bump`を指定した場合だけ、
  版上げworkflowの入力`bump_kind`で渡る。共有化するworkflowにも同じ入力を持たせる（空なら差分から判定）
- **前の版へ戻す**: 選べるのは`deploy.yml`の`workflow_dispatch`が入力`rollback_ref`（戻す先のタグ）と`rollback_request`（依頼の識別子。`run-name`へ入れる）を持ち、全ジョブが
  その版をチェックアウトし、稼働版の照合をチェックアウトした版のSHAで行うアプリだけ（issue-deckの`deploy.yml`が実例）。
  持たないアプリでは「自動で直して再公開」だけを聞く。切り替えIssueで足すかを決める
- 前の版へ戻すのは、前の版のタグから今回のマージまでに`prisma/migrations/`の変更が無いときだけ。DBを持つが
  Prisma以外でマイグレーションを管理するアプリは、判定（`recovery-decide.ts`の`decideRollback`）に置き場所を足す

## 進める順番

1. #5715の完了（issue-deckで新方式が一通り使える）
2. 上の共通の対応と、`main`へのリリース・タグ配布
3. 切り替えIssueを**着手するときに**1リポジトリずつ起票する（[multi-repo-changes.md](multi-repo-changes.md)）。
   版の上げ方が素直でiOSの無いもの（car-care・db-console・status-hub）から始め、次に更新履歴を独自に
   持つclip-hive、iOSのあるもの、版ファイルの場所が違うkurashioの順
4. 各リポジトリで新方式の公開を1回通したら、そのIssueを閉じる
