# Issueの進捗管理の設計

**いつ読むか**: Issueの進捗（未着手〜本番反映済）の扱いに関わるコードを触るとき。
進捗をどこから読むべきか（＝issue-deckのDB）を確かめたいとき。

**この文書が進捗管理の設計の一次情報源**で、各段階のIssueはここを参照する（Issue側に設計を複製しない）。
「Ready」〜「Done」の各状態が概念的に何を意味するか（検討中・レビュー中・確認待ち等との対応）は
[Issue・PRの責任モデル](issue-pr-responsibility-model.md)「状態モデル」も参照。

## 現在の設計：進捗の正はissue-deckのDB（#6670）

**進捗の唯一の正は、issue-deckのDBの`Issue.projectStatus`。** #991ではGitHub ProjectsのStatusを正とし、
DBをその写しにしていたが、盤面をGitHub上で直接使うことが無く、更新のたびの通信と、ずれを直す仕組みだけが
残ったため、#6670で正をDBへ移した。**進捗の更新・問い合わせ・巡回・再同期はGitHub Projectsを読み書きしない。**
盤面の値は切り替え時点で止まっており、GitHub上で動かしても反映されない（`projects_v2_item`のWebhookは
届いても無視する）。列名と`Ready`〜`Closed`の値、`not_in_project`などの理由の名前は、当時のまま据え置いている。

この文書で「Status」と書いているものは、すべてこの列の値を指す。

| 操作 | 実体 |
|---|---|
| 書き込み（進捗報告API・画面・Webhook・巡回） | [`report-progress.ts`](../src/lib/github/report-progress.ts)の`reportProgressStatus` |
| 問い合わせ（`GET /api/progress`） | [`query-progress.ts`](../src/lib/github/query-progress.ts) |
| 再同期での補完と整理 | [`progress-reconcile.ts`](../src/lib/github/progress-reconcile.ts) |
| 取り残しの巡回 | [`progress-sweep-run.ts`](../src/lib/github/progress-sweep-run.ts) |

- **判定に使った値を更新の条件に含める**（compare-and-set）。読んでから書くまでに別の報告やcloseが入ると
  0件更新になり、読み直して判定からやり直す。「closedのIssueは終端以外へ戻さない」「`onlyFrom`」は
  これで同時実行でも守られる
- **開閉もDBの値で判定する。** closeのWebhookが届く前の報告は通りうるが、届いた時点で
  `closeStrandedProgress`が、`Develop`以降は巡回が回収する
- **Issueの行がまだ無いときは、GitHubからIssue本体だけを取り込んでから書く**（起票直後の報告。
  [`issue-import.ts`](../src/lib/github/issue-import.ts)）。番号がPRのもの・移動済みのものは取り込まず、
  `not_in_project`を返す
- 再同期は、ホストが実行できるリポジトリの未設定のopenなIssueを`Ready`にし、closedの取り残しを`Closed`へ寄せる

### 進捗が失われる条件とバックアップ

**DBのほかに控えは無い。** Issueの行が消えると進捗も消え、行を取り込み直しても未設定になる。

- GitHub Appの接続を外す、またはリポジトリを対象から外す（リポジトリの行ごと消える）
- 再同期で、GitHubから無くなったIssue（削除・移動）の行が消える。一覧に無いだけでは消さず、1件ずつ
  取り直して無いと確かめた行だけを消す（同期を始めた後に取り込まれた行は対象外。#6688）
- 別リポジトリへの移動では、移動元の進捗を移動先へ引き継ぐ（`carryProgressToTransferredIssue`）。
  移動直後にGitHubから移動先を取得できなかったときだけは引き継げない

戻す手段はDBのバックアップだけになる。本番DBは毎日3:00に全体を`mysqldump`しており、VPSとGoogle Driveに
30日分ある（手順は`guchi-apps/vps`の`docs/backup.md`）。最悪で約1日分の進捗を失う。

### 切り替えと、旧版へ戻すとき

- 切り替えの前に、旧版の画面の「再同期」で盤面の値をDBへ取り込む（旧版の再同期は盤面を正としてDBへ写す）
- **#6670より前の版へ戻したら、「再同期」を押さない。** 止まった盤面の古い値でDBが上書きされる。旧版の
  進捗報告も盤面の現在値で判定するため、戻した間の進捗は信用しない
- `PROJECT_V2_OWNER`・`PROJECT_V2_NUMBER`・`Issue.projectItemId`・GitHub AppのProjects権限は使っていないが、
  戻せるように残してある。撤去は別Issueで行う

---

**ここから下は、設計の経緯と、いまも有効な個別の規則。** GitHub Projectsを正としていた頃の説明が含まれるが、
上と食い違う箇所は上を優先する。

## 背景

issue-deckはIssueの進捗を`01.planning` → `02.wip` → `03.d:marge` → `05.develop` →
`07.m:marge` → `09.main`のラベルで管理してきた。#991は「GitHub Projectsのカンバンで
同じことができないか」という検討で、当初は`m-guchi`がUserアカウントだったため
`projects_v2_item` Webhookが使えず（Organization限定）実現に無理があった。

#996 でOrganization `guchi-apps`への移行が完了し、GitHub Appのインストールトークンで
Projects v2を読み書きできるようになったため前提が整った（経緯は
[organization-migration.md](organization-migration.md)）。

## 決定事項

議論の結果、以下を最終形とする。**この4点が各段階の設計を規定した。**

1. **進捗ラベル（`01.planning`〜`09.main`）は最終的に廃止する。** Statusを唯一の正にする
   （Phase 5・#1010で実施済み。Statusの置き場所は#6670でDBへ移した）
2. **対象はマルチエージェント対応リポジトリ全体。** `shopping-list`・`dayspan`も同じProjectで管理する
3. **実行基盤はGitHub ActionsとミニPC上のClaude Codeを併用する。** ローカル実行の主目的は
   セッションの保持
4. **privateアプリを統合する段階でGitHub Team（$4/月）へ上げる**

`00.check-user`・`21.plan-required`・
`70.needs-decision`・`11.local`・Priority系は**ラベルのまま残す**。
Status = 今どこにいるか、Label = どんな性質・条件があるか、という役割分担にする。

### StatusとProgressStatusKeyの対応

| Status（`Issue.projectStatus`） | `ProgressStatusKey` | かつての進捗ラベル（Phase 5で廃止） |
|---|---|---|
| Ready | `ready` | （進捗ラベル無し） |
| Planning | `planning` | `01.planning` |
| Implementation | `implementation` | `02.wip` |
| Develop PR | `develop-pr` | `03.d:marge` |
| Develop | `develop` | `05.develop` |
| Release | `release` | `07.m:marge` |
| Done | `done` | `09.main` |
| Closed | `closed` | （対応する進捗ラベルは無い。#1856で追加） |

対応表の実体は[`src/lib/issue-progress.ts`](../src/lib/issue-progress.ts)の`PROGRESS_STATUSES`
にあり、Status名・表示名・アイコンを1箇所に集約している。**ラベル名の列は履歴であり、
コード上には存在しない**（Phase 5・#1010で削除した）。

**`Closed`（対応終了）だけは`Ready` → `Done`の本流から外れた終端**で、PRを経ずに終わった
Issueのcloseで入る（後述「closeは終端`Closed`への遷移として扱う」）。ステップ表示
（`ADVANCED_PROGRESS_STATUSES`／`WORKFLOW_STEPS`）には含めない。含めると通常のIssueの表示まで
「実装中（2/7）」のように分母が増え、到達し得ない段が常に1つ残るため。

### 進捗を持つのはIssueだけで、PRは持たない

- **Statusの7段階がIssueの形をしている。** `Planning`・`Implementation`はPRにとって意味を持たない
- **1つのIssueに複数のPRが発生する。** #991は4本のPR（#1000・#1001・#1003・#1006）を生んだ。PRの状態は
  `pull-request-link.ts`・`pull-request-ci.ts`・`pull-request-timeline.ts`がIssueのカードに出す
- リリースPR（develop→main）には対応するIssueが無い。リリースの進捗は「リリースされる側のIssue」が
  `Release` → `Done`と進むことで表す

### `Develop PR`・`Develop`は最新のPRの状態であり、Issueの完了ではない

1つのIssueに複数のPRが発生するため、Statusは往復する。

```
Develop PR → Develop →（次のPR）→ Develop PR → Develop → ...
```

**各時点では正確だが、作業が続いているのに`Develop`（develop反映済）で止まって見える期間が
生まれる。** 実際に#991で発生した。PR #1000がマージされた時点で`develop-pr-merged`ジョブが
当時の`05.develop`ラベルを付け、作業を続けるために人が手で外した。**#991でラベルとStatusが
ズレた原因はこれである。**

したがって**`Develop PR`・`Develop`は「最新のPRがどうなっているか」を表すものと定義する。**
「Issueの作業が終わったか」ではない。Issueが終わるのは`Done`（本番反映）のときだけ。

この定義なら往復は正常な挙動であり、盤面も嘘をつかない。「Develop列にあるがIssueはopen」は
「直近のPRは反映済みだが作業は継続中」と読む。

Phase 2でActionsから進捗を報告する際も、**PRのマージをもって`Develop`にするのが正しい**。
Issueの完了判定をそこへ持ち込まない。

#### ただしclosedなIssueは`Done`より手前へ戻さない（#1348）

上の往復が成立するのはIssueがopenの間だけ。**closedなIssueが`Develop`へ戻ると、そこから
二度と`Done`へ戻れない。**

- `develop-pr-merged`（`.github/workflows/reusable-issue-labels.yml`）はブランチ名
  `issue-<番号>`だけを見て`develop`を報告する。Issueの開閉は見ていない
- リリース時に`Release`・`Done`へ一括遷移させる対象を引く`queryIssuesByProgressStatus`
  （`GET /api/progress?status=...`）は、**openなIssueしか返さない**

したがって`Done`でcloseされた後に同じブランチからdevelopへPRがマージされると、Statusだけが
`Develop`へ巻き戻り、以降どれだけリリースを回してもそのIssueは拾われない。#1181が実際にこうなり、
リリース確認ダイアログの「今回反映する内容」に永久に並び続けた（#1348）。

対処は2か所に入れてある。

- **書き込み側**: `reportProgressStatus`が、closedなIssueに対する`done`以外の報告を
  `reason: "issue_closed"`で捨てる。`done`だけ通すのは、`main-pr-merged`が
  「closeしてから`done`を報告する」順序で動いているため
- **表示側**: リリース確認ダイアログの一覧・件数バッジは`isNextReleaseIssue`・
  `isReleasePendingIssue`（`src/lib/issue-progress.ts`）を通し、closedなIssueを除く。
  一括遷移の対象（openのみ）と画面の見え方を揃える

**`Done`のIssueへ追加作業が必要になった場合は、新しいIssueを立てる。** closeされたIssueへ
作業を積み増すと、そのdevelopの変更はどのリリースの対象一覧にも出てこない。

#### `develop`を持たないリポジトリでは`main`宛のPRが遷移を担う（#1901）

上の遷移はすべて「作業ブランチ → `develop` → `main`」を前提にしており、
`reusable-issue-labels.yml`のジョブは`base.ref == 'develop'`か`head.ref == 'develop'`の
どちらかを必ず見る。**`guchi-apps/docs`のように`develop`を置かないリポジトリでは、PRが
`issue-<番号>` → `main`の形にしかならないため、どのジョブも発火しない。**
`Implementation`から先へ進む経路が1つも無く、内容が`main`へ反映された後もIssueが
盤面の「実行中」に残り続けた（guchi-apps/docs#3）。

`workflows/v23`で足した2ジョブがこの形を拾う。

| ジョブ | 発火条件 | 報告 |
| --- | --- | --- |
| `main-direct-pr-opened` | `base.ref == 'main'` かつ `head.ref` が `issue-<番号>`・`opened` | `develop-pr`（＋`00.check-user`・`01.check-merge`の付与） |
| `main-direct-merged` | 同左の`closed` かつ `merged == true` | `done`（＋確認系ラベルの除去・issueのclose） |

- **既存の11リポジトリの挙動は変わらない。** develop運用では作業ブランチが`main`を直接
  狙うことが無く、`if:`の条件に一致しない
- **`claude-review-develop.yml`は`base: main`のPRを判定しない**（callerのトリガーが
  `branches: [develop]`固定）。したがってこのPRは必ず人がマージする前提で、
  `main-direct-pr-opened`は経路の有無を調べず常に`00.check-user`を付ける
- **定期実行の安全網は無い。** 取り残しの巡回（後述「取り残しの回収はissue-deck側の巡回が担う」）が
  見るのは`base: develop`のマージ済みPRだけで、main直行の取りこぼしは拾えない。`docs`は自動マージの経路を持たず人が手でマージする
  ため`pull_request: closed`は確実に発火するが、報告が5xxに当たり続けた場合は画面の
  「進捗」セレクトで直す
- **拾い直せない以上、巻き戻す側を先に塞いである。** `wip-on-push`のマージ済み判定が
  `base.ref == 'main'`も見る（前節）。ここがdevelop決め打ちのままだと、runの作成が遅れた
  pushが`Done`を`Implementation`へ戻し、そのまま誰も拾わない

#### push起点の報告は、runの作成が遅れるとマージ済みのIssueを巻き戻す（#1511）

**ワークフローの報告順は、イベントの発生順ではなくGitHubがrunを作った順で決まる。**
`wip-on-push`（`.github/workflows/reusable-issue-labels.yml`）は`issue-<番号>`ブランチへの
pushで`implementation`を報告するが、このrunの作成が遅れると、既に先へ進んだStatusを
後から上書きする。

#1503で実測した並び。

| 時刻(UTC) | 出来事 | 報告 |
| --- | --- | --- |
| 07:48:41 | `issue-1503`へpush | （runの作成が遅延） |
| 07:49:19 | develop向けPR #1507 をopen | `develop-pr` |
| 07:51:35 | PR #1507 をdevelopへマージ | `develop` |
| 07:59:29 | 07:48:41のpushのrunがようやく作られる | **`implementation`** |

**この巻き戻りは、当時どの安全網でも戻せなかった。** `develop-merge-sweep`が拾い直すのは
`Develop PR`にいるIssueだけで、`Implementation`は対象外だったため。リリース時の一括遷移
（`Develop`・`Release`を`Done`へ）も拾わず、マージ済みのIssueが実装中の列に残り続けた
（#1861で`develop-merge-sweep`が`Implementation`も見るようになり、現在はこの経路でも拾える。
次節を参照）。

対処は`wip-on-push`側に入れてある。**pushされたコミットを先端とする、同じブランチから
`develop`または`main`へのマージ済みPRが既にあれば報告しない。** `.head.ref`まで見るのは、
developの先端から切ったブランチをコミット前にpushした場合を巻き込まないため（そのSHAはdevelopの
マージコミットでもあるため、ブランチ名を見ないと「マージ済み」と誤判定する）。マージ後の追加対応で
pushされた新しいコミットにはマージ済みPRが紐づかないので、`Develop` → `Implementation`という
正規の戻り（`reusable-issue-dispatch.yml`の`mode=additional`）は妨げない。

**`main`も見るのは、main直行リポジトリで同じ巻き戻りが起きるため**（#1901。当初は
`.base.ref == "develop"`の決め打ちだった）。そちらのマージ済みPRは`base.ref == 'main'`なので、
developだけを見ていると常に「マージ済みでない」と判定し、遅れて走った`wip-on-push`が
`main-direct-merged`の`Done`を`Implementation`へ巻き戻す。**しかも`develop-merge-sweep`は
`--base develop`固定で拾い直せない。** develop運用のリポジトリでは`issue-<番号>` → `main`のPRを
作らないため、条件を緩めても挙動は変わらない。

**報告の成否はHTTPコードだけでは分からない点にも注意する。** `POST /api/progress`は
反映されなかった場合（未接続のリポジトリ・Issueが無い・既に同じStatus）も200で
`{"applied": false, "reason": ...}`を返す仕様で、各ワークフローは`-o /dev/null`で本文を
捨てているため、ログの「報告しました」は「届いた」以上の意味を持たない。

#### 報告が一時的なAPI不調に当たると、`Implementation`のまま取り残される（#1861）

**「報告の失敗はジョブを落とさない」という取り決めは、失敗した報告を誰かが拾い直せることが
前提になっている。** その前提が成り立たない組み合わせが#1583で実際に起きた。

| 時刻(UTC) | 出来事 | 結果 |
| --- | --- | --- |
| 17:06 | `develop-pr-opened`が`POST /api/progress`（`status=develop-pr`）を実行 | **HTTP 500**。`::warning::`止まりでジョブは`success`、Statusは`Implementation`のまま |
| 17:13 | PR #1857 をdevelopへマージ、`develop-pr-merged`が起動 | ラベル一覧を引く`gh label list`が**HTTP 503**で落ち、`bash -e`でステップごと異常終了 |
| 〃 | 同ジョブの「Project Status を報告する」ステップ | 前のステップが落ちたため**実行されない**。`00.check-user`・`01.check-merge`も残留 |

拾い直す経路が無かった理由は2つある。**`develop-merge-sweep`は`Develop PR`にいるIssueしか
見ておらず、`develop-pr`への報告自体が失敗した今回はそこへ一度も到達していない。** そして
`develop-pr-merged`は、進捗の報告より先にラベル操作とコメント投稿を行う順序だった。

対処は3つ入れてある（`.github/workflows/reusable-issue-labels.yml`）。

- **`develop-merge-sweep`の対象に`Implementation`を加えた。** `Develop PR`へ到達しないまま
  マージされたIssueも15分ごとに拾える。ただし`Implementation`には「developへマージした後、
  追加対応でブランチへpushした」正規の状態（`mode=additional`）も含まれるため、
  **マージ済みPRの先端と現在のブランチの先端が一致するときだけ進める**（#1513と同じ考え方。
  マージでブランチが削除されている場合は追加のpushが無い証拠として扱う）
- **通知より先に対象Issue番号を`GITHUB_OUTPUT`へ書く。** ラベル操作・コメント投稿の失敗は
  すべて警告に留め、進捗の報告ステップまで必ず到達させる。ラベル一覧の取得にも再試行を入れた
- **`POST`/`GET /api/progress`に、5xxと接続失敗に限った再試行**（4回・10/20/30秒）。4xxは
  設定や実装の誤りで待っても変わらないため再試行しない

**再試行だけでは足りない。** #1583のAPI不調は7分続いており、この長さは`develop-merge-sweep`が
拾うことで吸収する。再試行は数十秒の揺らぎ、sweepはそれより長い障害、という役割分担になっている。

判定の失敗経路は実際に走らせないと確かめられないため、`scripts/reusable-issue-labels.test.mjs`が
YAMLから`run:`本文を取り出し、`gh`・`curl`をスタブに差し替えて`bash -e`で実行している。

#### PRマージとほぼ同時のpushは、どのPRにも載らないまま取り残される（#1999）

上の「マージ済みPRの先端とブランチの先端が一致するときだけ進める」というガードには、
**進めないと決めた後に何もしない**という穴があった。先端が一致しない理由は2つあり、
`develop-merge-sweep`はどちらも同じ1行をログへ書いて見送っていた。

- **追加対応で実装中**（`mode=additional`）。いずれPRが作られるので、見送るのが正しい
- **PRのマージとほぼ同時にpushされ、どのPRにも載らないコミット。** そのPRは既にcloseされて
  いるためdevelopへは入らず、新しいPRを誰も作らない。**放っておくと永久に取り残される**

`guchi-apps/subscription-lists#99`で起きたのは後者で、PR #97 のマージ（10:02:24）の2秒後に
ローカルセッションがコミットし、10:03:11に`issue-42`へpushした。各ワークフローの挙動は
設計どおりで、`wip-on-push`は「未マージの新規コミット」なので`implementation`を報告し、
`develop-merge-sweep`は先端不一致なので見送り続けた。**誰も間違っていないのに、developに
画面のルートが入らないまま本番が404を返し続け、人が手でブランチを調べるまで気付けなかった。**

そこで見送る前に「本当に取り残しか」を確かめ、取り残しなら人へ渡すようにした。

- **`compare/develop...issue-<番号>`でdevelopへ入っていないコミットの有無を見る。** 1件も
  無ければ先端が違っても取り残しは無いので、そのまま`Develop`へ進める（人がcherry-pick等で
  解消した後、ここで止まり続けないための経路でもある）
- **コミットが残っていても、`files`が空なら取り残しではない**（#2289）。compareは三点比較
  なので、`files`が空＝そのブランチをマージしてもdevelopへ何も入らない。**コミット数だけで
  判定すると、中身の無いマージコミットで`00.check-user`が付く。** 実際に起きたのは#2249で、
  コンフリクト解消のワークフロー（`claude-conflict-resolve`）とローカルセッションが同じ
  コンフリクトを別々に解消し、PRには片方だけが載ってマージされたため、`ahead_by=2`・
  変更ファイル0件のブランチが残った。`files`が読めない応答は従来どおり取り残しとして扱う
  （読み違えて見送ると、#1999で直したはずの「黙って取り残す」に戻るため）
- **中身が既にdevelopにあるコミットも取り残しではない**（#4070）。CI自動修正（`claude-ci-fix`）は
  PRが開いている間に起動し、修正をpushするまでに数分かかるため、その間に自動マージされると
  修正コミットだけがブランチに残る。#4039・#4056・#4022はどれもプロンプト共有テンプレートの
  再生成で、同じ内容は別のコミットで既にdevelopへ入っていたが、三点比較はmerge-base基準なので
  差分を返し、実装もマージも済んだIssueに`00.check-user`＋`01.check-blocked`が付いた。
  そこで`files`の各blobをdevelopの先端のblobと突き合わせ（GraphQL 1回。30ファイルまで）、
  全部一致すれば猶予を待たずに`Develop`へ進める。1件でも確かめられなければ従来どおり取り残し
- **未マージのコミットがある場合だけ、取り残しかを判定する。** develop向けPRが開いていれば
  実装中なので何もしない。開いておらず、最後のコミットから猶予時間（既定120分）が過ぎている
  ものだけを取り残しとして扱う。**回数ではなく時間で見るのは、巡回が実行と実行の間に
  状態を持てないため**（定期的に走るだけで、前回何をしたかを覚えていない）
- **通知は`00.check-user`＋`01.check-blocked`とIssueコメント。** ユーザーがやることは計画の
  承認ではなく続け方の指示（新しいPRを作る／ブランチを捨てる）なので理由は`01.check-blocked`
- **同じ先端について繰り返さない。** コメント末尾の`<!-- issue-deck-stranded:issue-<番号>@<SHA> -->`
  を既存コメントから探して冪等にする。新しいコミットがpushされればSHAが変わり、また通知される。
  既存コメントの取得に失敗したときは通知せず次回の巡回へ回す（二重投稿の方が重いため）

**検知できるのは`Develop PR`・`Implementation`にいるIssueだけ**（走査対象がそこに
限られるため）。取り残しを生むpushは`wip-on-push`が`implementation`を報告するので、実際に
起きた形はこの範囲に入る。`Develop`のまま取り残された場合は拾えないが、走査対象を広げると
リリース待ちの全Issueに対して巡回のたびにPRとcompareを引くことになるため広げていない。

**取り残しが解消されると自動で`Develop`へ進む。** 新しいPRを作ってマージすれば
`develop-pr-merged`が、cherry-pick等で解消した場合は上の「未マージのコミットが無ければ進める」が
拾い、どちらでも`00.check-user`は進捗の遷移とあわせて外れる。

### 取り残しの回収はissue-deck側の巡回が担う（#2294）

上の回収はもともと`reusable-issue-labels.yml`の`develop-merge-sweep`ジョブで、各リポジトリの
`issue-labels.yml`が持つ15分ごとのcronで動いていた。**判定の中身は変えずに、実行する場所だけを
issue-deck側の巡回（`POST /api/issues/progress-sweep`）へ移した。**

移した理由は課金。**Actionsの課金はジョブ単位で1分未満切り上げ**なので、実測20秒しか動かない
このジョブでも1回の実行で1分が課金される。同じcronで動く`manual-step-label`の埋め直しと
あわせて2分で、privateリポジトリ（`vps`・`subpc`・`docs`・`claude-config`）のActions従量課金の
ほとんどがこれになっていた（[github-billing.md](github-billing.md)）。

- **判定は[`lib/github/progress-sweep.ts`](../src/lib/github/progress-sweep.ts)、IOは
  [`lib/github/progress-sweep-run.ts`](../src/lib/github/progress-sweep-run.ts)。** コンフリクト
  巡回（#2116）・デプロイ失敗巡回（#2236）と同じ分け方で、サブPCのpollerが1巡ごとに叩く
- **速くなった。** GitHubのscheduleはcronに15分と書いてもそのとおりには走らず、実測は24〜36分
  間隔だった。巡回の間隔はissue-deck側の`PROGRESS_SWEEP_INTERVAL_MINUTES`（既定5分・0で無効）
  だけで決まる
- **対象選びはissue-deckのDBだけ**（#5440・#6670）。`Issue.projectStatus`・`state`から全リポジトリぶんを
  1回で引く。以前は盤面（約4,600件）をGraphQLで読んでおり、#5440で1時間に1回の安全網まで減らしたあと、
  正をDBへ移した#6670で無くした
- **pollerが止まっている間は巡回も止まる。** 既存の巡回2本と同じ前提で、GitHubのスケジューラ
  への依存がサブPCへの依存に変わっている
- **本番へデプロイしても、pollerは新しい受け口を叩き始めない**（#2298）。下記「移設は『外す側』
  だけが即座に効く」を参照
- **`schedule`で動くジョブはもう無い。** 他リポジトリのcallerに`cron`が残っていても、reusable側で
  受けるジョブが1つも無いので全ジョブがskipされ、課金は発生しない（skipジョブは課金対象外）

#### 移設は「外す側」だけが即座に効く（#2298）

**「本番へデプロイした」＝「新しい経路が動き出した」ではない。** Actionsの定期実行を常駐プロセスへ
移すと、次の3つが**別々のタイミングで効く**。

1. **外す側（callerの`schedule`削除・reusable側のジョブ削除）** — `develop`へマージした瞬間に効く。
   issue-deck自身の定期実行はそこで止まる
2. **他リポジトリへ効く（`workflows/vN`の作成と画面からの配布）** — 人がタグを切って配るまで
   効かない。本番のデプロイとは無関係
3. **移設先が動き出す（pollerが新しい受け口を叩く）** — pollerが動かしているチェックアウトを
   更新するまで効かない。**本番アプリとは別のチェックアウトなので、`deploy.yml`では更新されない**。
   確認と更新の手順は[multi-agent/subpc-dispatch.md](multi-agent/subpc-dispatch.md)
   「pollerが動かすのは`~/apps/issue-deck`のスクリプト」（遅れは画面のホストの行にも出る。#1612）

結果、**自リポジトリだけが1が効いて3が効いていない状態**になり、安全網が空白になる。#2294では
実装PRのマージ（2026-08-25T00:03Z）から約3時間、取り残しの巡回が旧ジョブ・新しい巡回のどちらでも
走っていなかった。他リポジトリは2が未実施で旧ジョブが動き続けていたため、逆に空白にならない。

**3つのうち忘れられやすいのは3。** 上の節にある「回収まわりを直したら、この更新まで含めて1つの
作業と考える」が、Actionsから移設する場合にも同じように当てはまる。

## アーキテクチャ

```
   GitHub Actions ─┐
   ローカルのホスト ─┤ POST / GET /api/progress
   Claudeアプリ等 ─┘          │
                             ▼
   画面の操作 ────────▶  issue-deck ──▶ DB（Issue.projectStatus ＝ 進捗の唯一の正）
   issues Webhook ───▶  （状態の唯一の出入口）
```

### 中核の判断：進捗の読み書きはissue-deckに一本化する

実行基盤は進捗を直接書かず、**issue-deckのAPIへ報告する**。

- **権限の配布が1箇所で済む。** 対象リポジトリや実行基盤が増えても、増えるのは「APIを叩く」ことだけ
- **実行基盤を差し替えられる。** どこから実装しても同じAPIへ報告すればよい
- **正の置き場所を変えても呼び出し側に影響しない。** #6670でGitHub ProjectsからDBへ移したときも、
  APIの形は変わらず、各リポジトリのワークフローは変更していない

**前例がある。** `reusable-issue-dispatch.yml`は既に`$APP_BASE_URL/api/settings/claude-model`を
curlで叩き、疎通失敗時は警告を出してフォールバックする作りになっている。同じ流儀を使う。

### 受け入れるリスク

- **issue-deckが進捗更新の単一障害点になる。** 呼び出し側は失敗してもワークフローを止めない。
  取りこぼしは巡回（`progress-sweep`）が回収する
- **書き込みAPIには認証が要る。** `CI_LOGIN_BYPASS_SECRET`は本番で無効化される作り
  （[`src/lib/ci-auth-bypass.ts`](../src/lib/ci-auth-bypass.ts)）のため転用できない。専用の
  共有シークレットをorganization secretとして持つ

## 段階

| Phase | 内容 | 状態 |
|---|---|---|
| 1 | 読み取りをStatus優先に。`resolveProgressStatus`へ集約 | ✅ 完了（v2.12.0・PR #1003） |
| 2 | 進捗報告APIを作り、issue-deckがProjectを更新する（ラベルと併走） | ✅ 実装済み（#1007） |
| 3 | 起動をStatus起点にする。カンバンのドラッグで実行が始まる | 廃止済み（#1008で実装・#6670で削除） |
| 4 | `shopping-list`・`dayspan`へ展開 | ✅ 完了（#1009。残りのリポジトリは #1047） |
| 5 | 進捗ラベルを廃止 | ✅ 実装済み（#1010） |
| 6 | privateアプリを統合（**この時点でTeamへ上げる**） | |
| — | 進捗の正をGitHub ProjectsからDBへ移す | ✅ 実装済み（#6670） |

**Phase 5を後半に置いたのは、ラベルが安全網として機能していたため。** Statusが壊れてもラベルが
あれば`resolveProgressStatus`がフォールバックできた。**Phase 5でその保険は無くなった。**

### Phase 1（完了）

進捗の判定を[`src/lib/issue-progress.ts`](../src/lib/issue-progress.ts)の
`resolveProgressStatus`へ集約し、**Project Statusがあればそれを優先、無ければ進捗ラベルへ
フォールバック**する形にした。これが #991 のスコープ項目5「実行環境に依存しない状態管理
インターフェース」の実体で、GitHub Actionsから更新されようとミニPCから更新されようと、
読む側は同じ入口を通る。

**ナビゲーションビューの絞り込みはこの段階ではラベルベースのまま据え置いた。** 二重運用中は
両者が一致するため実害が無く、`filterIssuesByView`のラベル配列マッチを状態ベースへ変える改修は
影響範囲が広いため。Phase 5（#1010）で移した。

### Phase 2（実装済み）

**進捗報告API `POST /api/progress` を作り、進捗の書き込みをissue-deckへ一本化した**（#1007）。

```
ワークフロー / ローカル実行
        │  POST /api/progress
        │  {"repository":"owner/name","issue":1007,"status":"implementation"}
        ▼
   issue-deck の DB（Issue.projectStatus）
```

- **受け取るのは`ProgressStatusKey`**（`implementation`等）で、ラベル名でもStatus名でもない。
  ラベルを廃止するPhase 5で呼び出し側を書き換えずに済ませるため
- **共有ワークフローからは実行ごとの短期の値でも認証できる**（#6622。[actions-auth.md](actions-auth.md)）。
- **認証は共有シークレット`PROGRESS_REPORT_SECRET`**（[`progress-report-auth.ts`](../src/lib/progress-report-auth.ts)）。
  呼び出し側は無人実行でログインセッションを持てない。GitHub側にはorganization secretとして置く
- 反映されなかったケース（未接続のリポジトリ・Issueが無い・変化なし）も**200で理由を返す**。呼び出し側に
  とってはエラーではないため

報告する側は次のとおり。**すべて失敗してもジョブを落とさない**（issue-deckを単一障害点にしない）。

| 遷移 | 報告元 | `status` |
|---|---|---|
| 計画着手 | `reusable-issue-dispatch.yml`（mode=plan） | `planning` |
| 実装着手 | `reusable-issue-dispatch.yml`（mode=implement/additional）・`reusable-issue-labels.yml`（push） | `implementation` |
| develop向けPR作成 | `reusable-issue-labels.yml`（PRオープン）・`reusable-issue-dispatch.yml`（実装ステップ後の実態合わせ） | `develop-pr` |
| developへマージ | `reusable-issue-labels.yml`（PRマージ・sweep） | `develop` |
| main向けPRオープン | `reusable-issue-labels.yml` | `release` |
| mainへマージ | `reusable-issue-labels.yml` | `done` |
| Issueのクローズ | **issue-deck自身**（`issues` Webhook。#1856） | `closed` |

**ワークフローの`cleanup-on-close`は進捗を報告しない。** ここで`ready`を報告すると、
`Done`のIssueを人が閉じ直しただけで盤面が巻き戻る。closeを終端への遷移として扱うのは
issue-deck側で、次節のとおり遷移元を限定している。

### closeは終端`Closed`への遷移として扱う（#1856）

**`issue-<番号>`ブランチをheadとするPRが存在しない限り、`develop-pr`以降は誰も報告しない。**
上の表のとおり`develop-pr`・`develop`を報告するのは`reusable-issue-labels.yml`のPRオープン・
PRマージ・sweepだけで、どれも対象Issueをブランチ名から特定するためである。したがって
**PRを作らずに完了したIssueは`Implementation`に取り残され、自動では二度と進まない。**

PRを作らずに終わるのは例外ではなく、いずれも各リポジトリの実装プロンプトが正しい振る舞いとして
指示している経路である。

- 他ブランチ・他PRへ反映して完了した（コンフリクト解消など）
- 「すでに実装済み・対応不要」と判断して自動closeした（ファイルを変更せずPRも作らない。#6203）
- 成果が別リポジトリのPR、または`71.manual-step` Issueの起票だった
- 重複・見送りでcloseした

**closeは上のどの経路でも必ず起きる唯一確実な完了のシグナル**なので、これを終端への遷移として
扱う。実体は[`route.ts`](../src/app/api/webhooks/github/route.ts)の`closeStrandedProgress`。

#### 遷移先に`Done`を使わない

`Done`は「mainへマージ完了」で、リリース関連の表示と一括遷移がその意味に依存している。
特に「直近本番に反映した」ビューは、`filterLatestReleaseIssues`（[`issue-stats.ts`](../src/lib/issue-stats.ts)）が
**「そのリポジトリで最後にcloseされた`Done`のIssue」を基準に一定時間の窓を取る**作りのため、
リリースと無関係な手動closeが`Done`に混ざると基準を奪い、**本当のリリース分が一覧から消える。**
専用の終端`Closed`を足すことでこれを避けている。

#### 遷移元は`Planning`・`Implementation`・`Develop PR`に限る

定数は`CLOSE_TERMINAL_SOURCE_STATUSES`（[`issue-progress.ts`](../src/lib/issue-progress.ts)）。

- **`Develop`・`Release`は含めない。** developまで入って本番へ出ていない変更を抱えており、
  終端へ送ると「終わった」という嘘になる
- **`Ready`は含めない。** 未着手のまま終わっただけで、取り残されているわけではない
- **`Done`は含めない。** これにより「`Done`まで進んだIssueを人が閉じ直しても盤面が巻き戻らない」
  という現行の性質が構造的に保たれる

#### ワークフローではなくissue-deckのWebhookに置く

- 「進捗の読み書きはissue-deckに一本化する」という中核の判断に沿う
- `cleanup-on-close`へ入れると、`workflows/vN`タグを配布先リポジトリすべてへ配り直すまで効かない。
  issue-deck側なら接続済みの全リポジトリへ同時に効く
- **`GITHUB_TOKEN`起点のcloseでもApp宛のWebhookは届く**（「他のワークフローを起動しない」という
  GitHubの仕様はActionsの中だけの話で、Webhookの配信には及ばない）。そのため`main-pr-merged`が
  `gh issue close`した場合もここへ来るが、そちらは`Develop`・`Release`からのcloseなので対象外に
  なり、`done`の報告と競合しない
- **ただし`main-direct-merged`（#1901）は競合しうるので、報告とcloseの順序が仕様になっている。**
  こちらが閉じるのは`Implementation`・`Develop PR`にいるIssueで、上の3つの遷移元にそのまま
  当てはまる。**`done`を報告してからcloseする**ことで、Webhook側は`onlyFrom`で現在の進捗を
  確かめて対象外（既に`Done`）と判断する。逆順にすると`Done`ではなく`Closed`へ落ちうる

#### 既存の取り残しと取りこぼしの回収

再同期の`closeStrandedProgress`（[`progress-reconcile.ts`](../src/lib/github/progress-reconcile.ts)）が、
closedなのに上の3状態に残っているIssueをまとめて`Closed`へ寄せる。

#### `reopened`では何も戻さない

戻す先（`Implementation`だったのか`Ready`だったのか）を復元する材料が無く、推測で書くと人が
意図して置いた状態を壊す。必要なら画面右パネルの進捗セレクトから選ぶ（`PROGRESS_STATUSES`を
そのまま描画しているため、「対応終了」も手で選べる）。

> **Phase 5（#1010）で削除した経路**: Phase 2には「手で付け替えたラベルもStatusへ反映する」
> （#1042。`issues` Webhookの`labeled`・`unlabeled`起点）と「再同期がラベルを正としてStatusへ
> 書き戻す」（`reconcileProjectStatusesFromLabels`）の2つがあった。どちらも**ラベルが正で
> Statusがその写し**という二重運用期の前提に立つもので、ラベルの廃止で写し元そのものが
> 無くなったため削除した。報告の取りこぼしは画面の進捗セレクトで直すか、同じ遷移をもう一度
> 起こして回収する。

#### 前提となる設定

| 設定 | 場所 | 未設定時 |
|---|---|---|
| `PROGRESS_REPORT_SECRET` | 1Password → issue-deckの`.env`（`deploy.yml`が配る） | APIが503を返す |
| `PROGRESS_REPORT_SECRET` | organization secret（ワークフロー側） | 報告ステップがスキップ |
| `APP_BASE_URL` | organization/repository変数 | 報告ステップがスキップ |

#### 有効になるのはmainへのリリース後

報告先の`/api/progress`は**本番へデプロイされて初めて存在する**。`APP_BASE_URL`は本番を指しており、
developへマージしただけでは報告は届かない。またシークレットを本番の`.env`へ配るのは
`deploy.yml`（mainへのpushで動く）なので、**ワークフロー側の設定が揃っていてもリリース前は
HTTP 404、直後の一瞬は503になりうる**。

いずれも警告に留まりジョブは成功するため実害は無く、**リリース後の最初の遷移から自然に効き始める**。
リリース前に進んだぶんのズレは画面の進捗セレクトで直す。

### 通らなかった段はStatusに残らないので、コメントで見分ける（#2069）

Statusは**いまどこにいるか**しか持たず、**どの段を通ってきたか**は持たない。したがって
`Implementation`にいるIssueを見ても、`Planning`を通ってきたのか飛ばしてきたのかは分からない。
進捗ステッパー（[`workflow-status-steps.tsx`](../src/components/dashboard/workflow-status-steps.tsx)）は
現在位置より手前の段をすべて済み（チェック）で描いていたため、**計画を立てて承認まで通したIssueと、
`21.plan-required`を付けずに実装へ直行したIssueが画面上まったく同じ**に見えていた。

**ラベルでは判定できない。** `21.plan-required`は計画の承認時に外れる
（`labelsAfterApproval`。[`approval-labels.ts`](../src/lib/github/approval-labels.ts)）ので、
「承認済み」と「最初から計画を求めていない」がどちらもラベル無しになる。

そこで**Issueに残り続ける計画コメント**を根拠にする（[`planning-phase.ts`](../src/lib/github/planning-phase.ts)）。
無人実行の`<!-- issue-deck-plan-type:... -->`、ローカルセッションが手で投稿する
`<!-- issue-deck-agent:planner -->`、`ExitPlanMode`のフック経由の`<!-- issue-deck:session-plan -->`、
マーカー導入前の絵文字（🔍・🔀）のいずれかがあれば通ったと見なし、どれも無ければスキップとして
描く（破線の輪郭＋マイナス）。

- **判定できないときはスキップと言い切らない。** コメントの取得前は従来どおりの表示に留める。
  一瞬「計画スキップ」と出てから戻るのが最も紛らわしいため、`commentCount`と突き合わせて
  「取得前の空配列」と「コメントが1件も無いIssue」を区別する
- **Issue一覧の進捗バッジ（横棒）はコメントを持たないので判定しない。** もともとチェックを
  出しておらず進んだ段までのマスを塗るだけなので、見分けが付かない問題自体が起きない
- **DBへ「Planningを通った日時」を持たせる案は採っていない。** スキーマ変更が要るうえ、
  すでに進んでいるIssueには値が入らない
- **`<!-- issue-deck:session-plan -->`は`session-plan.ts`からimportせず文字列で持つ。**
  あちらはGitHub Appのトークン解決とジョブの積み込み（Prisma）を抱えたサーバー専用モジュールで、
  `"use client"`のIssue詳細から辿ると同じバンドルへ入る（`session-wrapup.ts`も同じ理由で
  同じマーカーを文字列で持っている）。二重管理は**正とずれたら落ちるテスト**
  （[`planning-phase.test.ts`](../src/lib/github/planning-phase.test.ts)）で潰す——テストは
  サーバー側のモジュールを読んでよい

### Phase 3（廃止済み）

カンバンのドラッグで実行を起動していたが、Issueの実装をActionsからホストのセッションへ移したときに
起動をやめ、#6670で判定のコードも削除した。実装の開始は「実装を開始」ボタンからだけ行う。

**ローカルセッションの計画承認は、issue-deckが`Planning → Implementation`を報告する**（#3213）。
`POST /api/dispatch/plan-decision`が承認（`approve`）を保存した直後に`advanceSessionPlanProgress`
（`lib/dispatch/session-plan-progress.ts`。`onlyFrom: planning`）を呼ぶ。**`Planning`にいるものだけ**を
動かすので、進んだIssueを巻き戻さない。**端末・Remote Controlで承認した場合は画面を通らないので動かない。**

過去の起動コメント（App名義・`issue-deck-source:project-status-dispatch`）は、画面上は操作者本人のコメント
として表示する（#1026。`posted-by`マーカーから解決するが、GitHub上の投稿者がissue-deck自身のAppの場合に
限って信用する。[`issue-mapper.ts`](../src/lib/github/issue-mapper.ts)の`resolveCommentAuthorLogin`）。

#### 「起動待ち」表示

`Planning`・`Implementation`にいるのにGitHub Actionsの実行が1つも紐づいていない状態を
ステップバッジに「（起動待ち）」と出す（[`workflow-status-steps.tsx`](../src/components/dashboard/workflow-status-steps.tsx)）。
判定材料は`/api/issues/workflow-running`が返す`runId`で、専用の状態は持たない。

### Phase 5（実装済み）：進捗ラベルを廃止しStatusを唯一の正にする

**進捗ラベル（`01.planning`〜`09.main`）を廃止した**（#1010）。Phase 1〜4はラベルとStatusの
二重運用で、ラベルが「Statusが壊れても表示を失わない」安全網になっていた。Phase 5はその保険を
外し、Statusだけを判断材料にする段階である。

`00.check-user`・`21.plan-required`・
`70.needs-decision`・`11.local`・Priority系は**ラベルのまま残る**。
Status = 今どこにいるか、Label = どんな性質・条件があるか、という役割分担は変わらない。

#### 変わったこと

| 対象 | Phase 4まで | Phase 5以降 |
|---|---|---|
| `resolveProgressStatus` | Status優先・無ければラベル | **Statusのみ**。無ければ`ready` |
| ナビゲーションビューの絞り込み | ラベル配列のOR一致 | `LabelFilterPreset.statuses`（`ProgressStatusKey`のOR一致） |
| `reusable-issue-labels.yml` | ラベル付け替え＋Status報告 | **Status報告のみ**（`00.check-user`の除去だけラベル操作が残る） |
| 対象issueの検索（sweep・リリース） | `gh issue list --label "05.develop"` | `GET /api/progress?...&status=develop` |
| 実行モードの判定（dispatch） | `02.wip`・`03.d:marge`の有無 | `GET /api/progress?...&issue=N`の`status` |
| 再同期の是正 | ラベル → Status（`reconcileProjectStatusesFromLabels`） | **無し**（写し元が存在しない） |
| 手動ラベル付け替えの追従（#1042） | ラベル → Status | **無し**（同上） |

#### 進捗の問い合わせAPI `GET /api/progress`

ラベルを外した結果、**「いま何がどの段階にあるか」をGitHubのラベルから知る手段が無くなった。**
進捗の読み書きはissue-deckへ一本化する（上記「中核の判断」）ため、書き込みの`POST`と対になる読み取りの入口を作った。認証は同じ`PROGRESS_REPORT_SECRET`。

| 形 | 返すもの | 使う側 |
|---|---|---|
| `?repository=owner/name&issue=123` | `{ status: "implementation" \| null }` | `reusable-issue-dispatch.yml`の実行モード判定 |
| `?repository=owner/name&status=develop,release` | `{ issues: [12, 34] }`（openのみ・昇順） | `main-pr-in-progress`・`main-pr-merged` |

実体は[`query-progress.ts`](../src/lib/github/query-progress.ts)。DBの`projectStatus`を引く（#6670）。

#### ラベル定義の削除はリリース後に行う

コードの入れ替えとラベル定義の削除は**同時にできない**。本番へ反映されるまでの間、
稼働中のワークフロー（`reusable-issue-dispatch.yml`の実行モード判定・
`reusable-issue-labels.yml`の対象issue検索）はまだラベルを参照している。先に消すと、
進行中のIssueの追加対応（`mode=additional`）やdevelop→mainの一括遷移が動かなくなる。

順序は次のとおりで、手順は[`scripts/remove-progress-labels.sh`](../scripts/remove-progress-labels.sh)
にまとめてある（既定はdry-run・対象はissue-deckのみ）。

1. #1010 を develop → main へリリースし、本番へデプロイする（`GET /api/progress`が生える）
2. 本番で疎通を確認する。`GET /api/progress`が**405なら未反映・401なら反映済み**
3. `scripts/remove-progress-labels.sh --apply` を実行する（issue-deckのラベルだけ消える）

**他リポジトリ（`dayspan`・`shopping-list`）は同時に対応しなくてよい。** あちらのcallerは
`workflows/v8`にタグ固定されており、issue-deckの`develop`/`main`を進めても影響を受けない。
ラベルもあちらのリポジトリに残ったままなので、v8のワークフローは今までどおりラベル遷移と
Status報告の両方を行う。新しいタグ（`workflows/v9`）を切ってcallerを更新したあとで、
そのリポジトリのラベルを個別に消す（`--repo dayspan`）。

**リリース直後の一括close（`main-pr-merged`）は1回だけ空振りしうる。** develop→mainのマージで
`deploy.yml`（本番反映）と`main-pr-merged`が同時に走り、後者が対象issueを引きに行く時点では
まだ`GET /api/progress`が生えていない可能性がある。**このリリースまではラベルが残っている**ため、
古い版のワークフローが動けば従来どおり成立する。空振りした場合はデプロイ完了後に該当runの
`main-pr-merged`ジョブを再実行すれば回収できる。

#### 受け入れたリスク（Phase 5で増えたもの）

- **issue-deckへ届かない間、リリース時の一括遷移が止まる。** `main-pr-merged`は対象issueを
  1件も見つけられず、issueがcloseされない。Phase 4まではラベルで探しており、issue-deckに
  依存せず完結していた。取りこぼした場合はissue-deckの復旧後にrunを再実行する
  - **このリスクは実際に踏んだ。** 「届かない」の中身はサービス断ではなく**遅さ**で、当時の
    `GET /api/progress?status=...`は盤面の全アイテムをGraphQLでページングしており、1,600件を超えた時点で
    約40秒かかって呼び出し側の`curl -m 20`が必ず時間切れになった（#2715・#2774）。**規模で壊れる作りは、
    壊れるまで正常に見える。** いまはDBを1回引くだけ（#6670）
  - あわせて、当時のリリースPR本文の対象一覧はこのAPIを使わずgitのマージコミットから作った
    （旧方式は#6536で廃止）。**判断材料をissue-deckの外で完結させられる場面では、そうする**
- **ローカルセッション（`scripts/start-issue.sh`・`scripts/generic-start-issue.sh`）は
  `APP_BASE_URL`・`PROGRESS_REPORT_SECRET`が見つからないと進捗を進められない。** 探索順は
  環境変数 → 本体の`.env.local` → `~/.config/issue-deck/dispatch.env`（#1236。
  [scripts/lib/progress-report.sh](../scripts/lib/progress-report.sh)）。どこにも無い場合は
  スクリプトが案内を出し、issue-deckの画面（カンバン・「実装を開始」ボタン）から進める

### Phase 6：privateリポジトリ統合時にGitHub Teamへ上げる

privateアプリ（`ops-dashboard`・`vps`・`db-console`・`clip-hive`）を統合する際、GitHub Freeの
制約に2つ同時にぶつかる。

- **organization secretをprivateリポジトリから参照できない**（GitHub Docs
  [Use secrets in GitHub Actions](https://docs.github.com/en/actions/how-tos/write-workflows/choose-what-workflows-do/use-secrets)）。
  上記の共有シークレットが届かない
- **privateリポジトリでブランチ保護が使えない**ため`gh pr merge --auto`が成立せず、最後の
  マージが毎回手動になる

Free前提の分岐（repo secretを配る・auto-mergeを諦める）を設計に持ち込まず、**Teamへ上げることを
前提とする**。費用対効果は[organization-migration.md](organization-migration.md)で「privateを
無人運用へ載せたくなった時点でCへ上げる」と整理済みで、まさにその時点にあたる。

## 実行モードは4つある

実行基盤は「Actions か ローカルか」の二択ではない。**必要なインターフェースがモードごとに違う**
点が設計上重要になる。

| モード | 起動 | セッション | 常時性 | 必要なインターフェース |
|---|---|---|---|---|
| GitHub Actions | issue-deckがディスパッチ | 保持しない | 常時 | 報告のみ |
| ミニPC（常駐） | issue-deckがディスパッチ | 保持する | 常時 | ディスパッチ受け口＋報告 |
| メインPC（VS Code） | **人がその場で開始する** | 保持する | 断続的 | **報告のみ** |
| Claudeアプリ（`claude.ai/code`） | **人がその場で開始する** | 保持する | 常時（PC不要） | **報告のみ**（画面からの導線は#1769で削除） |

**ディスパッチできるのは上2つだけ。** 下2つは人が開いた時点で始まる引き取り型で、開いていない
セッションへジョブを送ることはできない。したがって必要なのは**進捗の報告だけ**である。

裏を返すと、**Phase 2の報告APIは4モードすべてに効く**。ディスパッチ（Phase 3・ミニPCのIssue）は
モードごとに別々でよいが、**報告は共通化する価値が最も高い**。ここが実行基盤に依存しない
インターフェースの核心にあたる。

### 下2つは既に運用されている

- **メインPC（VS Code）**: [`scripts/start-issue.sh`](../scripts/start-issue.sh)がworktreeを作り
  Claude Codeセッションを起動する。`11.local`ラベルを付けている間は`claude-issue-dispatch.yml`が
  そのIssueに対して何もしない（[multi-agent/branching.md](multi-agent/branching.md)）
- **Claudeアプリ**: かつてはIssueを指定して`claude.ai/code/new`を開くボタンを画面に置いていたが
  （#360・#499）、質問する・サブPCで実行するで用途が代替されたため**#1769で削除した**。
  人がClaudeアプリでIssueに取り組むこと自体は妨げられないが、issue-deckからの導線は無い

**現状、これらのモードで進捗を動かすと、ラベルを人が手で付け替えることになる。** 報告APIが
できれば、どのモードから実装しても同じようにカンバンが追従する。

## ローカル実行の主目的はセッションの保持

GitHub Actionsは実行のたびにまっさらなプロセスが立ち、計画・実装・CI修正がそれぞれ独立する。
毎回Issue本文を読み直し、`.shared-context/`をcheckoutし直し、コードを読み直すため、トークンと
待ち時間を消費する。

**self-hosted runnerではこれは解決しない。** ワークフローは毎回新しく起動し
`claude-code-action`も新しいプロセスになる。温まるのはマシン（キャッシュ・worktree）だけで、
会話の文脈は毎回捨てられる。

セッションを保つには**ミニPC上に長時間生きるプロセス**が要る。既存の
[`scripts/run-issue-session.sh`](../scripts/run-issue-session.sh)が「Issue専用worktree＋
開発サーバー＋Claude Codeセッション」を1本のプロセスとして起動しており、部品は揃っている。
現在はフォアグラウンドで1回きりの実行なので、セッションを生かしたまま次の指示を受け取る構造への
作り替えが要る（`claude --resume`）。

振り分けには既存の`11.local`ラベルが使える。付いている間は`claude-issue-dispatch.yml`が
そのIssueに対して何もしない仕組みが既にある（[multi-agent/branching.md](multi-agent/branching.md)）。

方式の詳細設計は規模が別なので専用のIssueで扱う。

## developの一部だけをリリースすることはできない

`develop → main`はブランチ丸ごとのマージで、developにあるものはすべてmainへ行く。
チェリーピックで一部だけ持っていくと、同じ内容でSHAの違うコミットができてmerge-baseがずれ、
以後のリリースで**見かけ上のコンフリクトが多発する**（squash mergeで2回発生した問題と同じ構造。
`.claude/skills/release-to-main/SKILL.md`に記録あり）。

**選択性はブランチではなくフィーチャーフラグで確保する。** 「マージするか」と「有効にするか」を分離する。

## 本番へ出たのにStatusが取り残されたときの直し方（#2140）

`Done`への一括遷移は`reusable-issue-labels.yml`の`main-pr-merged`ジョブが1回だけ行う。
**この1回を取りこぼしたIssueは`Release`のまま誰にも拾われない。** ジョブ自身のコメントにも
「取りこぼした場合はissue-deckの復旧後にこのrunを再実行する」とあるが、再実行では直らない
ケースがある。

- **対象はリリースPR本文の`## 対象issue`が先で、無いときだけ進捗で探す。**
  本文の一覧はバージョンバンプの時点で凍結されるため、**その後にdevelopへ入ったIssueは
  一覧に載らないまま`develop`のマージでmainへ出る**（#2117以前、リリースPRのheadが`develop`
  だった頃の構造。v4.23.0のPR #2132 で#2117・#2121・#2123・#2126の4件が実際に取り残された）
- 再実行しても本文の一覧は変わらないので、**取り残しは手で直す**

直し方は次の3手順。**進捗を先に`done`にしてからcloseする**——順番を逆にすると、closeを
受けたissue-deckが終端`Closed`（対応終了）へ送る条件（`Planning`・`Implementation`・
`Develop PR`）に当たる可能性があり、本番反映済みのIssueが`Done`と別の終端に落ちる。

1. 取り残しを引く。`APP_BASE_URL`・`PROGRESS_REPORT_SECRET`は`.env.local`（サブPCは
   `~/.config/issue-deck/dispatch.env`）にあり、`scripts/lib/progress-report.sh`の
   `progress_resolve_endpoint`で解決できる

   ```bash
   source scripts/lib/progress-report.sh && progress_resolve_endpoint "$PWD"
   curl -sS -H "Authorization: Bearer $PROGRESS_SECRET" \
     "$PROGRESS_BASE_URL/api/progress?repository=guchi-apps/issue-deck&status=release"
   ```

2. mainに入っていることを実物で確かめる（`git log origin/main --oneline --merges`に
   `from guchi-apps/issue-<番号>`のマージコミットがあること、その先端の`deploy.yml`が
   成功していること）
3. `done`を報告してからcloseする

   ```bash
   curl -sS -X POST "$PROGRESS_BASE_URL/api/progress" \
     -H "Authorization: Bearer $PROGRESS_SECRET" -H "Content-Type: application/json" \
     -d '{"repository":"guchi-apps/issue-deck","issue":<番号>,"status":"done"}'
   gh issue close <番号> --reason completed
   ```

**DBの列やGitHub Projectsの盤面を直接書き換えないこと。** 進捗の書き込みは報告APIに一本化してあり
（上記「中核の判断」）、直接書くと遷移の制約を通らない。盤面を動かしても画面には反映されない。

### 取り残しが本当に起きる原因は3パターンある（#2689）

`Develop`/`Release`のまま本番反映済みのIssueが15件（`issue-deck`・`dayspan`・`aide-bot`・`aide`・
`shopping-list`・`ops-dashboard`・`db-console`・`vps`の8リポジトリ）残っていたのを調査し、
上記の手順で`done`報告→closeして解消した（2026-08-31）。原因は1つではなく、次の3パターンが
確認できた。**共通するのは「Issueがcloseされた後は、`queryIssuesByProgressStatus`がcloseな
Issueを除外するため、以後どのリリースの一括遷移にも二度と拾われない」という一点。**

1. **`main-pr-in-progress`の一括スイープが、まだ凍結されていない変更まで`Release`へ進める
   （race condition）。** バージョンバンプPR（`release/vX.Y.Z`）が本文の対象issue一覧を
   凍結した**後**・リリースPR（`release-main/vX.Y.Z`）を開く**前**の数分間にdevelopへ
   マージされたIssueは、対象issue一覧には載らない（正しい）のに、`main-pr-in-progress`は
   「その時点で`Develop`にいる全issue」を無条件で`Release`へ進めてしまう（誤り）。
   本来は次のリリースで自己修復するはずだが、**この誤った`Release`表示を見た人が
   「もう終わった」と誤解して手でcloseする**と、`Release`は`closeStrandedProgress`の
   救済対象（`Planning`・`Implementation`・`Develop PR`）に入っていないため、
   二度と`Done`へ進まず永久に取り残される（`issue-deck#2255`で実際に発生）
2. **古い共有ワークフロー参照タグ（`workflows/vN`）には#1861の再試行が無い。** `dayspan`は
   `workflows/v19`のままで、`POST /api/progress`の一時的な5xxに対する再試行（#1861・
   `workflows/v23`以降）を持たない。closeは成功したが`done`報告が単発の503で失敗し、
   `Release`のまま取り残された（`dayspan#241`・`#247`）
3. **issue-deck自体が一定時間まるごと不通になると、フォールバックの問い合わせも道連れで
   失敗する。** リリースPR本文の対象issue取得（バンプ時点）と`main-pr-merged`の
   フォールバック問い合わせ（`GET /api/progress?status=develop,release`）は同じ
   `APP_BASE_URL`を叩くため、issue-deckが数分〜数十分単位で応答不能（`curl: (28) timeout`）に
   なる間は**両方とも失敗し、対象issueを1件も特定できない。** ジョブ自体は成功扱いで終わり、
   Issueはopenのまま`Release`に取り残される（`aide-bot#116`・`aide#230`。2026-08-31の
   issuedeck.gucchii.com不通時に発生）

**恒久対応は別Issueとして起票し、このIssueでは手動回収のみ行った。** `Develop`/`Release`に
いるcloseなIssue・および`main-pr-merged`が0件のまま終わった直後のopenなIssueを、
`develop-merge-sweep`／`progress-sweep.ts`と同じ要領で定期的に拾い直す仕組みが無いことが
共通の欠落点で、対応は#2690を参照。

### closedなIssueの取り残しをissue-deck側の巡回で回収する（#2690）

上記3パターンに共通する欠落点（closeされた後は`queryIssuesByProgressStatus`がcloseな
Issueを除外するため、以後どのリリースの一括遷移にも二度と拾われない）を塞ぐため、
`progress-sweep-run.ts`の巡回に**closedなIssue専用の経路**を足した。判定は
[`decideClosedStrandedIssue`](../src/lib/github/progress-sweep.ts)、IOは
[`sweepClosedIssue`](../src/lib/github/progress-sweep-run.ts)。

- **対象はDBから、closedで`Develop`・`Release`のIssueを直接拾う。** `queryIssuesByProgressStatus`は
  設計上closeを除外するため使えない
- **判定は`issue-<番号>`ブランチの直近マージ済みPRのheadが`main`の祖先か**
  （`GET /repos/{repo}/compare/main...{head}`の`aheadBy === 0`、すなわち`identical`／
  `behind`）だけを見る。developへのマージは常にマージコミット方式（`gh pr merge --merge`）
  なので、PRのhead SHA自体がdevelopのマージコミットの親であり、develop→mainも同じ方式で
  祖先関係が保たれる。祖先なら本番へ既に出ているということなので`done`を報告する
  （Issueは既にcloseされているため`close`は行わない）
- **openなIssueは対象にしなかった**（この判断は#2715で覆した。次節を参照）。パターン3
  （issue-deck不通で`main-pr-merged`が対象を1件も特定できなかった場合）はopenなIssueのまま
  `Release`に残る形で発生するが、この巡回では拾わないことにしていた。`Develop`には次の
  リリースを待っているだけの**正常な**openなIssueが常に一定数いるため、それら全部を巡回の
  たびに`compare`APIへ問い合わせるとGitHub APIの消費が跳ね上がる、という理由。openな
  取りこぼしはissue-deck復旧後に`main-pr-merged`のrunを再実行する経路に委ねていた
- 進める際、developへのマージ時に外しそこねた`00.check-user`（#2335）もついでに外し、
  回収した旨をコメントで知らせる（発信元マーカーは既存の巡回と同じ`progress-sweep`）

### 本番反映済みなのにopenのまま残るIssueも巡回でcloseする（#2715）

#2690が委ねた「issue-deck復旧後に`main-pr-merged`のrunを再実行する」経路は、**誰も実行しない
まま溜まり続けた。** 2026-09-01時点でフリート全体に次の2種類が残っていた。

- **`Done`のままopenなIssueが13件**（`aide-bot`・`asset-manager`・`dayspan`・`issue-deck`・
  `meisai-lab`・`myroom`・`vps`）。全件がclose・reopenのイベントを1つも持たず、`done`は
  報告されたのにcloseだけが行われていない
- **`Develop`のままだが実物は既に`main`へ入っているIssueが10件**。v4.73.0のリリースPR
  （issue-deck#2713）の本文は`## 対象issue`が「issue-deckへ問い合わせできず…HTTP 000」の
  注記になっており、`main-pr-merged`のフォールバック問い合わせも同じ不通に巻き込まれて
  **対象0件のまま成功で終わった**。#2700・#2703・#2704・#2705がその場で増えた分

`progress-sweep`にopenなIssue向けの経路を足して回収する。判定は
[`decideMergedOpenIssue`](../src/lib/github/progress-sweep.ts)、IOは
[`sweepMergedOpenIssue`](../src/lib/github/progress-sweep-run.ts)。

- **`Done`でopenなものはGitHubへ1回も問い合わせずにcloseする。** `Done`は「mainへマージ完了」
  の定義そのもので、DBの値だけで判定が閉じる。`done`の再報告も行わない
- **`Develop`・`Release`でopenなものは`decideClosedStrandedIssue`と同じ判定**
  （`issue-<番号>`の直近マージ済みPRのheadが`main`の祖先か＝`compare/main...head`の
  `aheadBy === 0`）で確かめ、**`done`を報告してからclose**する。順序が意味を持つ——
  先にcloseすると`closeStrandedProgress`（#1856）の救済対象に当たって終端`Closed`へ
  落ちうる
- **一度でもreopenされたIssueは閉じ直さない。** `Done`でopenには「closeし忘れ」と
  「closeした後に追加対応のため人が開け直した」の2通りがあり、closedなIssueは`Done`より
  手前へ戻さない運用（#1348）なのでStatusでは見分けられない。`issues/{n}/events`に
  `reopened`があるかを見て、**確かめられなければ閉じない**（`hasReopenedEvent`）
- **走っているローカルセッションが担当しているIssueにも触らない。** `Done`のままopenな
  Issueから追加対応を始めることがあるため（2026-09-01時点の`myroom#302`が実例）。判定は
  issue-deckのDB（`DispatchSession`が`ALIVE`）で、GitHubへの問い合わせは増やさない
- **問い合わせは「closeすると決めてから」の1回だけ。** 見送るだけの巡回でイベント一覧を
  引かない（`notify_stranded`が`hasStrandedNotice`を書く直前に確かめるのと同じ形）
- **#2690が挙げたAPI消費の懸念は実測で否定できる。** `compare`を投げるのは`Develop`・
  `Release`でopenなものだけで、フリート全体で13件（2026-09-01実測）。PR一覧は条件付きGETで
  304になりレート制限を消費せず、closeしたIssueは次の巡回の対象から外れる

**根本原因（リリース時にissue-deck本体へ到達できずHTTP 000になる）はこの安全網では直らない。**
`main-pr-merged`が対象0件で成功して終わる構造そのものは残るので、この巡回は最後の受け皿として
扱う。

### 途中PRだけが本番へ出たIssueはcloseしない（#5756）

PR本文が`issue-deck-pr-role:interim`の途中PRは、mainへ出てもIssueの完了ではない。#5716が文書だけの
途中PRを出して依存待ちで保留中に巡回がcloseし、その`closed`を待っていた後続Issueの再開条件が
成立した。**`issue-<番号>`→developの直近マージ済みPRが途中PRなら、次の経路はどれもcloseしない。**

| 経路 | 扱い |
| --- | --- |
| 巡回（`decideMergedOpenIssue`。`Develop`・`Release`） | closeしない。`main`へ出たかは確かめて記録する（下の「公開済み・残作業」） |
| `main-pr-merged`（新方式の公開`release/<番号>`もここ） | 対象から除く。ラベル・進捗にも触らない。PRを読めないときも除き、巡回に任せる |
| `main-direct-merged` | `done`の報告もcloseもしない |

- 進捗は動かさないので、`Develop`・`Release`（main直行は`Develop PR`）に残る。後続PRの作業が始まれば
  `Implementation`へ戻り、最終PR（またはマーカーの無いPR）がマージされれば通常どおりcloseする
- 見るのは役割のマーカーだけで、`## 未対応事項`は見ない（最終PRでもリリース後の確認などが書かれる）
- 進捗が`Done`でopenなものと、close済みのIssueを`Done`へ回収する経路（#2690）は変えていない。
  前者は上の経路が途中PRに`Done`を付けなくなり、後者はIssueをcloseしない
- **配布先のワークフローは、参照タグ（`workflows/vN`）を配るまで旧挙動のまま**

### 公開済み・残作業は「本番反映待ち」と分けて表示する（#6257）

`main`へ出てもopenのまま残るIssueは、進捗が`Develop`・`Release`なので公開待ちに見える。進捗は増やさず、
巡回が`Issue.releaseLeftover`へ理由を記録し、画面は`resolveReleaseLeftover`（openで`Develop`・`Release`・
`Done`のものに限る）を通して「公開済み・残作業」へ分ける。

- `interim`: 直近のマージ済みPRが途中PRで、`main`へ反映済み（祖先・候補経由の取り込み・内容一致）。
  一部だけ一致・比較できないときは前の値を保つ。途中PRは通知もcloseもしない
- `reopened`: 反映済みと決まった後にreopenを確かめて記録する。途中PRかつ再openは`interim`を優先する
- 稼働中のセッションがあっても記録はする（抑えるのはcloseと通知だけ）
- closeされたもの・`Develop`より前へ戻ったものは、巡回の先頭でDBだけを見て消す
- 公開直後から次の巡回までは「本番反映待ち」に残る
- 同じビューに、動作の確認だけの手作業Issueも並ぶ（#6538。記録は持たず題で判定する。
  [labels.md](multi-agent/labels.md)「動作の確認だけのIssue」）

## 参考リンク

- GitHub Docs: [Use secrets in GitHub Actions](https://docs.github.com/en/actions/how-tos/write-workflows/choose-what-workflows-do/use-secrets)（organization secretのプラン制約）
- 関連ドキュメント: [organization-migration.md](organization-migration.md)（Organization移行の判断材料）・[code-map.md](code-map.md)（データの流れ）
