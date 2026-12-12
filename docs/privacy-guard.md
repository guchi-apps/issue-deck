# 公開情報の点検（#6212）

公開リポジトリのIssue・コメントに、勤務先・扱う商品・取引先など**書き手の個人を推測できる情報**が載るのを防ぐ仕組み。
設定＞「公開情報の点検」から使う。

## 何をするか

| 経路 | いつ | 結果の出し方 |
| --- | --- | --- |
| 起票前の点検 | Issue作成ダイアログで入力が止まってから1.2秒後（公開リポジトリのみ） | ダイアログ内の警告。**作成は止めない** |
| 起票前の点検（共有画面。#6214） | iOSの共有画面で「作成」を押したとき（公開リポジトリのみ。`POST /api/share/privacy-check`） | 該当すれば作らずに警告を出し、ボタンを「このまま作成」に変える。直して押すと点検し直す。点検に失敗したときはそのまま作る |
| 起票前の点検（リモートセッション。#6225） | Claude Codeが`gh issue`/`gh pr`の`create`・`comment`・`edit`を実行する直前（`PreToolUse`フック。公開リポジトリのみ。`POST /api/dispatch/privacy/precheck`） | 該当すれば承認プロンプトで会話している本人に確認を求める（許可すれば作る）。点検に失敗したときはそのまま通す |
| 投稿時の点検 | Webhook（`issues`の`opened`/`edited`、`issue_comment`の`created`/`edited`） | `PrivacyFinding`に記録し、新しく要確認になったらPush通知（種類`privacy`） |
| 一括点検 | 設定画面の「点検を始める」 | 同じ一覧に出す（Push通知はしない） |

投稿時の点検は**Webhookで届くものすべてが対象**になる。画面からの起票に限らず、エージェントの`gh issue create`・Chat・共有画面・iOS拡張から作られたIssueとコメントも点検する。

## 判定

1. **登録した語との照合**（`src/lib/privacy/match.ts`。純関数）。照合する前に、NFKC・大文字小文字・カタカナとひらがな・空白と区切り記号の違いを畳む。英数字だけの語は、単語の境界に当たったときだけ該当にする。1文字の語は登録できない
2. **Jevの判定**（`src/lib/privacy/check.ts`の`judgePrivacyByAi`）。noulで「勤務先・業務・個人を特定できる記述か」を聞き、確率が0.7以上なら該当にする。Jevへ送るのは、語に当たった本文か、勤務・業務の手掛かり語（`hasWorkHint`）を含む本文だけ。**送るのは本文だけで、登録した語は送らない**

## 守っていること

- **登録した語をリポジトリ・GitHub・ログへ出さない。** 語の表（`PrivacyTerm`）は暗号化して保存する（`secret-cipher.ts`。鍵は`GITHUB_USER_TOKEN_ENCRYPTION_KEY`）。ただし該当の記録に残す抜粋（`PrivacyFinding.termMatches`・`PrivacyCommitFinding.excerpt`）は本文の一部なので、**該当した語を含む文が平文で残る**。API・画面には伏せ字（先頭1文字＋●を最大8個）だけを返す。そのため、CIやgitleaksの設定に語を書く方式は採っていない（公開リポジトリでは設定ファイルとActionsのログから語が漏れる）
- **GitHubへは何も書かない。** 「この語が個人情報です」とコメントすれば、それ自体が漏えいになる。Push通知の本文にも、語や抜粋は入れない（ロック画面に出るため）
- **Webhookの応答を遅らせない。** 点検は`after()`で応答の後に走らせる。Jevを待つとGitHubがWebhookを再送し、Issueの取り込みが二重に走る。記録の扱いは下の「該当の状態」
- 非公開リポジトリは点検しない（`Repository.private`）

## 該当の状態

`PrivacyFinding`は対象（リポジトリ×Issue番号×コメントID）ごとに1行で、再送・再点検で行は増えない（`check.ts`の`recordPrivacyFinding`）。状態は`open`（要確認）・`dismissed`（問題なし）・`resolved`（解消）。

| 点検の結果 | いまの行 | 扱い |
| --- | --- | --- |
| 該当 | 無し | `open`で作る |
| 該当・同じ本文 | `open`／`dismissed` | 状態は変えない（「問題なし」は開き直らない）。一括点検だけ`termMatches`・`aiProbability`を更新する |
| 該当・本文が変わった | `open`／`dismissed` | 中身を更新して`open`にする |
| 該当（同じ本文でも） | `resolved` | `open`へ戻す |
| 非該当 | `open` | `resolved`にする（同じ本文でも。語を削除した後の一括点検など） |
| 非該当 | `dismissed`／`resolved`／無し | 何もしない |

- Push通知は、投稿時の点検で新しく`open`になったとき（新規の行と、`dismissed`・`resolved`から戻ったとき）だけ送る
- Jevの判定に失敗したときは、Jevが該当とした`open`の行を`resolved`にしない。行を更新するときも、前に得た確率は消さない

## 一括点検の読み方

- Issueは、DBの`Issue`（タイトル＋本文）を200件ずつ読む
- **コメント本文はDBに無い**（コメントはキャッシュしない設計）。`GET /repos/{owner}/{repo}/issues/comments`を100件×5ページずつ読む。PRの会話のコメントもこの一覧に入る
- 1回の呼び出しで全部は終わらない。`POST /api/privacy/scan`が`next`（カーソル）を返し、画面が`null`になるまで呼び直す。GitHub APIの計上区分は`privacy_scan`

## 直し方の注意

**GitHubは、編集前の本文を「編集履歴」として公開し続ける。** 本文を書き換えただけでは消えない。
Issueの「edited」から該当の版を削除するか、Issueごと削除する。issue-deckから本文を自動で書き換えることはしない。

## コミットの点検（#6213）

Issue・コメントと同じ語で、**コミットメッセージと差分の追加行**を点検する。リポジトリ内のファイルは、いずれかのコミットで追加された行なので、履歴を点検すれば今のファイルも含まれる。

| 経路 | いつ | 結果の出し方 |
| --- | --- | --- |
| pushの前 | ホストのpre-push（`scripts/git-hooks/privacy-pre-push.sh`） | **pushを止める**（終了コード1）。`PrivacyCommitFinding`に記録し、Push通知（種類`privacy`） |
| 履歴の一括点検 | 手で`scripts/privacy-scan-git-history.sh <owner/repo>…`（`--owner <owner>`で公開・非アーカイブの全リポジトリ） | 同じ一覧に「履歴の点検」として出す（Push通知はしない） |
| 新着の点検（#6219） | 15分に1回、issue-deckがGitHub APIで公開リポジトリの新着コミットを取る | 同じ一覧に「新着の点検」として出し、新しく要確認になったらPush通知（種類`privacy`） |

- **語の受け渡しはしない。** ホストは`git log -p`の出力をそのまま`POST /api/dispatch/privacy/inspect-commits`（`DISPATCH_SECRET`）へ送り、照合はサーバー内で行う。ホストへ返すのはコミット・場所・行・分類・伏せ字だけ。`match.ts`の正規化（NFKC・かなの畳み込み）をホスト側で再現しなくて済み、語がホストのプロセスへ出ない
- **端末には該当行の中身を出さない。** pushするのはエージェントのことが多く、端末の出力はClaude Codeの転記に残る。抜粋はDB（本人の画面）にだけ置く。pushを止めたことはPush通知で本人へ知らせる（端末の表示は本人に届かない）
- **「問題なし」はコミットを作り直しても効く。** 該当のキーはリポジトリ×場所（パスか`message`）×語×正規化した該当行で、SHAを含めない。誤検知を「問題なし」にすれば次からpushを止めない。`--no-verify`は案内しない（常用されると点検の意味が無くなる）
- 照合は追加行だけ（削除行・文脈行は公開内容を増やさない）。マージは`--diff-merges=dense-combined`で、競合解消でだけ入った行も拾う（`git log -p`の既定はマージの差分を出さない）
- 履歴の一括点検は一時ディレクトリへ`git clone --mirror`する。PRのコミット（`refs/pull/*`）とタグはGitHub上で公開されたままなので対象に含める。**履歴は書き換えない**（報告だけ）
- 1コミットの差分が受け口の上限（16MB）を超える場合（依存ライブラリ一式のコミットなど）は、ファイルの区切りで分けて送る（`scripts/lib/privacy-split-patch.awk`）。一時的な接続失敗は再試行する（#6218）
- 公開済みのコミットは追いコミットでは消えない。直すには履歴の書き換えが要り、それは本人が判断する
- Jevの判定はコミットには掛けない（コードの差分で誤検知が多く、回数も膨らむ）
- issue-deckへ届かない・未登録・非公開のリポジトリではpushを止めない（警告だけ）。点検自体の不具合でpushできないときは`ISSUE_DECK_PRIVACY_HOOK=off`で飛ばせる

### ホストで有効にする

各ホスト（サブPC・Mac mini）で、issue-deckの**本体のチェックアウト**から1回実行する（worktreeは消えるので拒否する）。何度実行しても同じ結果になる。

```bash
cd ~/apps/issue-deck && scripts/install-privacy-git-hook.sh
cd ~/apps/issue-deck && scripts/install-privacy-git-hook.sh --check   # 未設定なら終了コード1
```

pre-pushの点検には`jq`と`~/.config/issue-deck/dispatch.env`が要る（`jq`が無いと点検せずに通す）。履歴の一括点検はさらに`gh`とbash 4以降（`mapfile`）が要るので、macOSの`/bin/bash`（3.2）では動かない。1台で流せば足りるため、サブPCで実行する。

Mac miniでもPATHが短いとmacOS標準のbash 3.2が選ばれる。3.2は`$x）`の全角文字まで変数名と解釈し、`set -u`のもとでは`unbound variable`で落ちるため、点検のスクリプトでは全角文字の直前の変数を`${x}）`と書く（`scripts/privacy-git-hook.test.mjs`が確かめる。#6218）。

`git config --global core.hooksPath`を`~/.config/issue-deck/git-hooks`へ向け、gitの全種類のフックの中継を置く。`core.hooksPath`を設定すると各リポジトリの`.git/hooks/`が読まれなくなるため、中継が`.git/hooks/<名前>`（git-lfsなどが入れるもの）を呼び直す。別の場所へ`core.hooksPath`が設定済みなら上書きせずに止まる。

### コミットで通らない経路

- GitHub Actions・GitHubのWeb画面で作られたコミット（ホストを通らない）
- `git -c core.hooksPath=/dev/null`でpushするもの（`scripts/run-release-fix.sh`の`release-fix/*`）
- リポジトリ側で`core.hooksPath`を設定しているもの（huskyなど。そちらが優先される）と、`git push --no-verify`

これらは公開された後に、下の「新着の点検」で拾う。

### 新着の点検（#6219）

ホストを通らないコミットを、公開後に拾う（`src/lib/privacy/commit-watch.ts`）。**GitHubへは何も書かない。**

- 契機はpollerの`POST /api/dispatch/claim`への相乗りで、15分に1回だけ`after()`で走る（`AppSetting.privacyCommitWatchRanAt`の条件付き更新で1台だけが取る）。Webhook（`push`）にしなかったのは、App設定の手作業が要り、取りこぼした配信を拾う巡回が結局要るため
- 公開・非アーカイブのリポジトリのブランチごとに、最後に点検し終えた先端を`PrivacyCommitWatch`に持ち、前回..今回を`compare`で取る。**リポジトリを初めて見たときは先端を記録するだけ**（それまでの履歴は一括点検で見る）。語が1つも無い間は何もしない
- 新しいブランチと、force pushで前回の先端が消えた（`compare`が404の）ブランチは、既定ブランチとの差を見る
- 照合し終えたSHAを`PrivacyScannedCommit`に90日持ち、取得の前に除く。1つのコミットは作業ブランチ→develop→release→mainと流れるたびに「新着」になるため
- 照合は`inspectCommitPatch`の`mode=watch`。pre-pushと同じ行に記録する。新着の点検での扱いは次の2つが違う
  - pre-pushで止めた要確認の行（`source=push`）が見つかったら、公開されたとみなして知らせる（`source`を`watch`へ移すので1回だけ）
  - 「直した」にした行は、同じコミットでは開き直さない（公開済みのコミットは履歴を書き換えない限り残る）
- 1回に取る単一コミットは300件まで。`compare`を追い切れない・上限に達したブランチは先端を進めず、次の巡回で続きから見る
- API回数は計上区分`privacy_scan`。リポジトリごとのブランチ一覧1回＋先端が進んだブランチの`compare`＋未照合のコミット1件ずつ

見落とすもの:

- **マージコミットの差分。** メッセージだけを照合する（単一コミットAPIの差分は第1親との差で、取り込んだコミットの行が全部入る。それらは個別に照合される）。Web画面やActions（`conflict-resolve`）での競合解消でだけ入った行は拾えない
- 単一コミットAPIが`patch`を省く大きいファイル
- ブランチ以外の参照（フォークからのPRの`refs/pull/*`、タグだけが指すコミット）

## まだ見ていないもの

- 新着の点検で見落とすもの（上の「新着の点検」）
- PR本文（Webhookの`pull_request`を受けていない）。PRの会話のコメントは`issue_comment`で届くので点検する
- Slack起案（Chatの確認カード`confirm_issue`・`confirm_epic`の唯一の利用者。アプリ内チャットは#4743で廃止）の起票前の警告。使っていないため点検を足さず、廃止する（#6224）。作成後の投稿時の点検では拾える
- 実装セッション（Issueごとのセッション）の`gh issue create`・`gh issue comment`の起票前の点検。人が会話していないため、承認プロンプトで止めると作業が止まる。作成後の投稿時の点検で拾う
- `gh api`での投稿（リモートセッションのフックは`gh issue`/`gh pr`だけを見る）

## リモートセッションの起票前の点検（#6225）

リモートセッション（Claude Codeアプリでの会話。`scripts/start-remote-session.sh`が起こす）には、`--settings`で`PreToolUse`（matcher: `Bash`）のフック`scripts/privacy-gh-precheck-hook.sh`だけを渡す。

- 対象は`gh issue`/`gh pr`の`create`・`comment`・`edit`。リポジトリは`--repo`/`-R`、無ければ作業ディレクトリのoriginから引く
- 送るのは**コマンド文字列そのもの**（`--body-file -`のヒアドキュメントもここに入る）と、`--body-file <パス>`の中身。本文だけを切り出さないのは、シェルの引用を解く処理をホストに持たせないため（タイトルも一緒に点検できる）
- 照合はサーバー内（`POST /api/dispatch/privacy/precheck`。`DISPATCH_SECRET`）。**返すのは分類・件数・AIの確率だけ**で、語・抜粋は返さない（フックの出力はClaude Codeの転記に残る）。`PrivacyFinding`には記録しない（作られればWebhookが記録する）
- 該当すれば`permissionDecision: "ask"`を返す。auto modeでも承認プロンプトが出て、Remote Controlならアプリ側で本人が許可・拒否する。**止めきらない**のは誤検知で作業が止まらないようにするため。拒否すればエージェントは書き直して出し直す
- issue-deckへ届かない・未登録・非公開のリポジトリ・`jq`が無いときは通す。`ISSUE_DECK_PRIVACY_HOOK=off`で飛ばせる（pre-pushと共通）
