# 新方式の公開フローの横展開: 棚卸し（#5716）

**いつ読むか**: 他アプリを新方式の公開フロー（[multi-agent/release.md](multi-agent/release.md)「新方式の公開フロー」）へ
切り替えるとき。切り替えIssueを起票する前に、対象の行を確かめる。

2026-11-29に各リポジトリの`develop`（iOSの起動条件は`main`）を読んで作った。コードの基準は`5aa288d1`で、
**#5715（新しいリリース画面と本番復旧の統合）はまだ入っていない**。#5715のマージ後に読み直す。

## 対象と対象外

| 区分 | リポジトリ | 理由 |
|---|---|---|
| 切り替え済みの扱い | issue-deck | 新方式を最初に作ったリポジトリ |
| 対象（10件） | aide・asset-manager・car-care・clip-hive・db-console・kurashio・morrow・status-hub・work-relay・yoteiflow | developからmainへのリリースがあり、`deploy.yml`が稼働版を照合する |
| 要判断 | pi0w | `deploy.yml`が無く、ソースをReleaseで配る。今の新方式は「稼働版の照合が無い」で止まる |
| 対象外 | solitaire | 公開停止中（guchi-apps/solitaire#214）。`RELEASE_PRODUCTION_SUSPENSIONS`に登録済み |
| 対象外 | vps・subpc | mainへのマージで実機へ反映する方式で、リリースPRを持たない |
| 対象外 | docs・ideas・claude-config・uptime-kuma・wifi-speed・sensor_260218・sensor_260531・gucchii-os | developからmainへのリリース経路が無い |
| 対象外 | アーカイブ済みのリポジトリ | 運用終了 |

**pi0wとsolitaireは#5717の前に扱いを決める。** どちらも共有のリリースcallerを持つため、旧方式のコードを
消すとリリースの手段が無くなる（solitaireは再公開する場合）。pi0wを対象にするなら、Releaseの公開確認
（`source_publish_only`）を稼働確認の代わりにする対応が要る。

## アプリごとの個別事情

稼働版の照合は、公開フローが使う`hasVersionCheck`（`src/lib/deploy-version-check.ts`）を各`deploy.yml`へ
当てた結果。**対象の10件はすべて合格**する。

| リポジトリ | 版ファイル | 版の上げ方（callerの`bump-command`と`version`スクリプト） | iOS配布 | Mac検証の設定 |
|---|---|---|---|---|
| aide | `package.json` | `bump-command`で`ios/scripts/sync-version.mjs` | あり | あり |
| asset-manager | `package.json` | `version`スクリプトでiOSを同期 | あり | **なし** |
| car-care | `package.json` | `npm version`だけ | なし | — |
| clip-hive | `package.json` | `bump-command`（`--ignore-scripts`＋更新履歴） | なし | — |
| db-console | `package.json` | `version`スクリプトで更新履歴 | なし | — |
| kurashio | **`frontend/package.json`** | `version-file`と`bump-command`（`--prefix frontend`・更新履歴・iOS同期） | あり | あり |
| morrow | `package.json` | `version`スクリプトでiOSを同期 | あり | あり |
| status-hub | `package.json` | `version`スクリプトで更新履歴 | なし | — |
| work-relay | `package.json` | `version`スクリプトで更新履歴とiOS同期 | あり | **なし** |
| yoteiflow | `package.json` | `version`スクリプトでiOSの同期と更新履歴 | あり | あり |
| （参考）pi0w | **`version.json`** | `python3 scripts/bump_version.py` | なし | — |

- Mac検証の設定は`release-verification-config.ts`の`macBuildCheck`。asset-managerとwork-relayはiOSがあるが
  設定が無い。切り替えIssueで、Macでのビルド確認を足すかを決める
- iOSのTestFlight配布（`ios-testflight-trigger.yml`）は**mainのデプロイ成功**（`workflow_run`）で起動するので、
  ブランチ名が`release/<番号>`に変わっても影響しない
- 統合検証のコマンドは、対象の10件とも`release-verification-config.ts`に登録済み

## 切り替える前に要る共通の対応

今の新方式は`package.json`と`npm version`を決め打ちしている。次を直すまで、他アプリは切り替えられない。

1. **版上げworkflowを共有化する。** `release-flow-version.yml`はissue-deckにしか無い。
   `reusable-release-develop-to-main.yml`と同じ`version-file`・`version-query`・`bump-command`を受け取る
   再利用可能workflowにして、各リポジトリへはcallerを配る。依存関係の準備など版を書き換える前の手順も、
   旧方式の再利用可能workflowに揃える
2. **サーバーが版ファイルの場所を読む。** `publish-flow/advance.ts`の`readVersion`と`decide.ts`の
   `isVersionOnlyDiff`が`package.json`固定。旧方式がcallerから読んでいる`versionFile`・`versionQuery`を使う。
   直さないとkurashioは版を読めず、pi0wは版上げ後の差分が「版以外の変更」と判定される
3. **版ファイル・更新履歴の分類を各アプリで確かめる。** 版上げ後の差分は`categorizeChangedFile`
   （`src/lib/release-finalize.ts`）が版・更新履歴・iOSの版番号行と認めるものだけ。各アプリの更新履歴の
   置き場所が外れると、点検と版上げを繰り返す
4. **切り替えられる一覧を広げる。** `publish-flow/branch.ts`の`PUBLISH_FLOW_REPOSITORIES`
5. **参照タグを配る。** 現在は`workflows/v56`。タグは`main`の先端から切るので、上の対応を
   developからmainへリリースしてから配る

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
2. 上の共通の対応（このIssue）と、`main`へのリリース・タグ配布
3. 切り替えIssueを**着手するときに**1リポジトリずつ起票する（[multi-repo-changes.md](multi-repo-changes.md)）。
   版の上げ方が素直でiOSの無いもの（car-care・db-console・status-hub）から始め、次に更新履歴を独自に
   持つclip-hive、iOSのあるもの、版ファイルの場所が違うkurashioの順
4. 各リポジトリで新方式の公開を1回通したら、そのIssueを閉じる
