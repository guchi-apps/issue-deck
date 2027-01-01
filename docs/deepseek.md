# DeepSeekのモデルを使う（#6283）

**いつ読むか**: アプリ内AI・サブPCのレビュー・ローカルの実装セッションでDeepSeekを使う機能を足す・直すとき。DeepSeekへ何を送ってよいかを判断するとき。

## いま使える範囲

- 設定＞AI・モデルの「アプリ内AI」（通常・推論）で`deepseek-flash`・`deepseek-v4-pro`を選べる
- 公開リポジトリの計画・コード・全体レビュー（サブPC）は、「公開リポジトリのレビュー」で選べる（#6290。下の「公開リポジトリのレビュー」）
- 「実装を開始」とその予約で、公開リポジトリのIssueに限りDeepSeekのモデルを選べる（#6289。下の「ローカルの実装セッション」）
- 既定モデルの設定・PRレビュー・手作業セッション・`claude -p`の月次APIクレジットの経路
  （`scripts/claude-credit-run.sh`）では使えない

## 送ってよいのは公開リポジトリの内容だけ

`src/lib/claude/request.ts`の`callClaudeMessages`は、次を**すべて**満たすときだけDeepSeek APIへ送る。
満たさなければClaude系の既定モデル（通常はHaiku、推論はSonnet）で実行する。

- 機能が`DEEPSEEK_FEATURES`（`src/lib/claude/deepseek.ts`）にある
- 呼び出し元が`repositories`（`owner/repo`）を渡していて、すべて公開リポジトリ。DBの`private`は
  同期時にしか変わらないので、GitHubにも確認する（10分キャッシュ）
- メッセージに画像が無い（添付画像は公開されていない）

`DEEPSEEK_FEATURES`から外しているもの: 利用枠の探り、新規アプリの相談・画像の読み取り（対象
リポジトリが無い）、iOS見本図（構造化出力`output_config.format`にDeepSeekが対応しない）、手作業の
失敗診断（ホストで実行した出力を含む）、全体レビューの判断の推奨。

全体レビューの判断の推奨は、対象リポジトリが公開でも送らない（#6298）。渡す指摘の本文・根拠は、
全体レビューが読んだ連携先の資料（非公開リポジトリを含みうる）を引用することがあり、利用者が過去に
書いた判断理由も含むため。推論の機能はいまどれもDeepSeekへ送らないので、「アプリ内AI（推論）」で
DeepSeekを選んでもClaudeの既定モデルで実行する。

**機能を足すときは、送る内容がすべて公開情報だと言えるかを先に確かめる。** 非公開の設定・メモリ・
共有知識を含むもの（ローカルセッションなど）は、この判定だけでは足りない。

呼び出しに失敗したら（キー未登録を含む）エラーにし、Claudeへは戻さない（Codex経路と同じ扱い）。

## APIキーと料金

- キーは共有トークン画面に`DEEPSEEK_API_KEY`の名前で登録する。再デプロイは要らない
- 単価は`src/lib/ai-model-pricing.ts`。ピーク時間帯は倍額だが、安い側で換算するので表示は概算
- 学習利用・保持期間は、公式の料金・互換APIのページに記載が無い（2026-12時点）

## 公開リポジトリのレビュー（#6290）

設定＞AI・モデルの「公開リポジトリのレビュー」でモデル（使わない／V4 Pro／Flash）と対象（計画レビュー・
コードレビュー・本番の全体レビュー）を選ぶ。既定は「使わない」。**非公開リポジトリは設定にかかわらず
従来の担当・モデルで動く。** Claude Code CLIの接続先をDeepSeekのAnthropic互換API
（`https://api.deepseek.com/anthropic`）へ替えて動かす。

### どこで決まるか

| 段 | 何を確かめるか | 場所 |
| --- | --- | --- |
| ジョブを積む | 設定の対象か・対象リポジトリが公開か。DeepSeekなら担当をClaude Codeに固定し、モデルを`DispatchJob.deepSeekModel`へ載せる（戻し先は、全体レビューでは担当がCodexなら`codexModel`、Claude Codeなら`claudeModel`。計画レビューは`codexModel`を残さないので、担当がCodexでも戻し先はClaude。コードレビューはもともとClaude Code） | `src/lib/review-deepseek-server.ts`・`src/lib/dispatch/jobs.ts`・`release-review-jobs.ts` |
| サブPCで起動する | 公開を`gh api repos/<repo> --jq .private`で確かめ直し、`GET /api/dispatch/deepseek-key`から鍵を受け取る（サーバーも同じ確認をして、公開でなければ鍵を返さない） | `scripts/lib/deepseek-review.sh` |
| 全体レビューの資料 | 連携資料に入るリポジトリ（連携先Issue/PR・API契約・連携リポジトリ）もすべて公開か。Secrets／Variablesの名前の照合・共有トークンの登録状況・利用者の判断理由が資料に入る回、連携資料を取れなかった回はDeepSeekへ回さない | `scripts/run-release-review.sh`の`release_review_decide_deepseek` |

公開と確かめられない回・設定が途中で「使わない」に変わった回は、**Claudeの従来モデル（ジョブの
`claudeModel`）で実行する**。全体レビューは担当がCodexならCodexで実行する（#6305。払い出しの
`releaseReviewFallbackCodexModel`。Codexを実行できるホストにだけ積み、結果の担当はCodexで記録する。
全体レビューの進捗は、実行側がCodexへ戻したと報告した時点からCodexで出す。
ジョブの担当を読むほかの一覧はClaude Codeのまま）。鍵が未登録・鍵の取得や呼び出しの失敗はエラーにし、Claudeへは戻さない
（アプリ内AIと同じ扱い）。全体レビューの保存（`*.batches`）は担当の記録にDeepSeekかどうかを含め、
Claudeで確認した結果と混ぜない。

### 何を送らないか（隔離した起動）

DeepSeekで動かすときは`claude-credit-run.sh`ではなく`scripts/deepseek-claude-run.sh`を呼ぶ。
**送らないものはこの1か所で決め、呼び出し元の引数を信用しない。**

- `claude-credit-run.sh`を通さない。あちらは`ANTHROPIC_API_KEY`へAnthropicのクレジット用キーを入れるので、
  接続先がDeepSeekのままだとそのキーがDeepSeekへ渡る
- `env -i`で起動する（OAuthトークン・Anthropicのキー・GitHubのトークンを引き継がない）。`--bare`
  （CLAUDE.mdの自動読み込み・自動メモリ・フック・プラグインを切る）、空の`CLAUDE_CONFIG_DIR`、
  `--strict-mcp-config`。共有知識の`--add-dir`は捨てる
- 設定フォルダは終了時に削除する。**全体レビューだけ**は`ISSUE_DECK_DEEPSEEK_KEEP_TRANSCRIPT=1`で、削除の
  前に転記を`~/.claude/projects`へ移す（使用量を公開PRの行に出すため。#6334）
- 許可するのは作業フォルダ内の`Read`と、`scripts/deepseek-read-git.sh`（`grep`・`ls-files`・`log`・
  `show`。挙げたオプション以外は断る）だけ。`git`そのものは持たせない（`git grep -O`はコマンドを実行し、
  `git log`・`git show`の`--output`はファイルを書けるため、前方一致の許可では塞げない）。`gh`
  （URL指定で他のリポジトリへ届く）・`cat`など（どこでも読める）も持たせない。`.env*`の`Read`は拒否する。
  `--bare`ではGrep・Globのツールが無いので、このスクリプトを使うよう伝える
- `origin/develop`のスナップショットを用意できず本体チェックアウトを読む回は、DeepSeekを使わない
  （追跡していないファイルがある）。計画レビューのプロンプトには並行状況の一覧（他リポジトリの
  セッション名が載る）を入れない
- 対象リポジトリの`CLAUDE.md`（公開ファイル）だけは`--append-system-prompt-file`で明示的に渡す
- 鍵は`~/.local/state/issue-deck/deepseek/`（モデルから読めない場所）に置き、使い終わったら消す

`gh`を持たせないので、計画レビューはランチャーがIssueの題名・本文・コメントを取得してプロンプトへ入れ、
最終応答（`<!-- supervisor:plan-review -->`必須）を`scripts/run-deepseek-plan-review.sh`が投稿する。
コードレビューは`run-code-review.sh`の投稿し直し（最終応答から結果コメントを取り出す）を使う。
モデルへの読み替えの指示は`scripts/prompts/deepseek-review-supplement.md`。

### 送信内容を確かめる

起動の形を変えたら、`ISSUE_DECK_DEEPSEEK_BASE_URL`をローカルの捕捉サーバー（Anthropic互換の
SSEを返し、受け取ったリクエストを記録するもの）へ向けて実際に起動し、個人の`~/.claude/CLAUDE.md`・
メモリ・共有知識の文字列、Anthropicのキー、作業フォルダ外のファイルの中身がリクエストに含まれない
ことを確かめる。#6290の時点（Claude Code 2.1.346）では、作業フォルダ外の`Read`は権限なし、`cat`・
`git diff --no-index`は拒否され、送られたのは作業フォルダ内の内容と対象リポジトリの`CLAUDE.md`だけだった。
起動の引数・環境の組み立ては`scripts/deepseek-review.test.mjs`が固定している。

権限の判定だけを確かめるなら、上のサーバーにツール呼び出し（`tool_use`）を返させ、次の要求の`tool_result`を
見る。#6305の時点（Claude Code 2.1.346・macOS）では、レビューの起動で`bash deepseek-read-git.sh grep …`は
実行でき、`git grep -O…`と、許可した呼び出しへ`&&`で`git grep -O…`を続けたものは拒否された。

## StatusHub向けのAPI

`GET /api/deepseek/usage?since=<ISO 8601>`（`OPS_API_TOKEN`のBearer）が、残高（DeepSeekの
`/user/balance`）と、`since`以降にissue-deckが記録した呼び出しの概算額を返す。DeepSeekには使用履歴の
APIが無いため、使用額はissue-deckを通った分だけになる。記録は62日残る（Jevと月次APIクレジット以外の行は7日で消える）。

`daily`は`since`に関係なく直近62日（日本時間の暦日・古い順）のモデル別の内訳で、`dailyRecordedSince`より
前は記録が無い（#6382）。`inputTokens`は応答の`input_tokens`で、キャッシュ読み出し分は含まない
（`costUsd`には含む）。`GET /api/typesafe/usage`も同じ形で、Jevの機能別の内訳を金額なしで返す
（組み立ては`src/lib/usage-daily.ts`）。

## ローカルの実装セッション（#6289）

画面では「実装を開始」のエージェント欄で、Claude Code・Codex CLIと並ぶ「DeepSeek」を選んでからモデルを選ぶ（#6353。
公開リポジトリのIssueだけに出る。`DispatchAgent`は増やさず、積む値は`claude`＋DeepSeekのモデル）。

「実装を開始」（とその予約）でDeepSeekのモデルを選ぶと、サブPC・Mac miniのローカルセッションが
`bwrap`の隔離内でClaude Codeを起動し、接続先をDeepSeekにする（下の「隔離して起動する」）。起動してよいかの
判定は`scripts/lib/deepseek-session.sh`。

### 終了したセッションを起こし直す（#6311）

公開リポジトリのIssueでは、「作業を再開」の▼メニューにV4 Pro・Flashが出る（非公開と手作業Issueには出ない）。
過去の会話は再開せず、新しい会話になる。使い回すworktreeで立てるときは、起動指示に「前の作業を確かめてから
続ける」の1段落を足す（`run-issue-session.sh`）。

本体の「作業を再開」はモデルを指定しないので、設定の既定のClaudeで立つ。**DeepSeekの会話は引き継がない**
（#6783。下の「隔離して起動する」）。

### 公開かどうかを確かめる場所

選べるのは公開リポジトリのIssueだけ。次の4か所で確かめ、どこかで通らなければ起動しない。

| 場所 | 確かめ方 |
| --- | --- |
| 「実装を開始」ダイアログ | `issue.repositoryPrivate`が偽のときだけチップを出す（同期時点の値なので出し分けだけ） |
| 起動API・予約API（`POST /api/dispatch`・`POST /api/nightly-run`）と予約の起動 | `areAllRepositoriesPublic`（DBとGitHub） |
| 払い出し（`POST /api/dispatch/claim`） | 同上。通らなければジョブを失敗にして渡さない（積んだ後に非公開へ切り替えた場合） |
| 起動直前（`run-issue-session.sh`） | `gh api repos/<owner>/<repo>`の`private`。判定できなければ止める |

APIキーはホストに置かない。起動のたびに`GET /api/dispatch/deepseek-key?repository=<owner/repo>`
（`DISPATCH_SECRET`で認証）から受け取り、ホスト側の中継のプロセスにだけ渡す。このAPIも公開リポジトリが
対象のときだけ返す。`SHARED_TOKEN_API_SECRET`をホストへ配らないのは、他の共有トークンまで読めるようになるため。

**DeepSeekの構成を持つのは`run-issue-session.sh`を通るランチャーだけ。** それらはファイルに
`# issue-deck-deepseek: 1`の行を持ち（`scripts/start-issue.sh`・`scripts/generic-start-issue.sh`）、
`scripts/start-local-session.sh`は、この行が無いランチャー（独自に`claude`を起動するリポジトリ）では
DeepSeekでの起動を断る。別のAIからの引き継ぎ（元の会話を渡す）も断る。

### 隔離して起動する（#6783）

DeepSeekの実装セッションは`bwrap`の隔離内で動く。**境界は許可規則や指示の文面ではなく、「隔離内に
存在しないものは読めない・届かない」**。部品は次の4つで、起動の分岐は`run-issue-session.sh`の
「DeepSeekの隔離起動」。

| 部品 | 役割 |
| --- | --- |
| `scripts/lib/deepseek-sandbox.sh` | `bwrap`の引数・隔離内の環境変数と設定。**隔離内にあるものはここに挙げたものだけ** |
| `scripts/deepseek-sandbox-broker.py` | ホスト側の中継（モデルAPI・パッケージ取得先）と、GitHubへの操作の代行 |
| `scripts/deepseek-sandbox-client.py` | 隔離内の`ids`コマンドと、`127.0.0.1:3128`から中継のソケットへの転送 |
| `scripts/lib/deepseek-push-check.py` | push・投稿の前の検査 |

- **隔離内にあるもの**: 担当Issue用の独立clone（ホストのworktreeと同じパスに見せる）・使い捨ての
  ホームと設定・`claude`とnodeの実体（読み取り専用）・`/usr`と`/etc`の一部・中継のソケット。
  ホーム・GitHubの認証・個人設定・メモリ・共有知識・`.env`・`dispatch.env`・tmuxのソケットは無い
- **通信**: ネットワークの名前空間を分けるので、外へ出る道は中継だけ。通すのはモデルの
  `/v1/messages`（キーはホストで付ける。隔離内の値は`sandbox`）と、`registry.npmjs.org`・
  `binaries.prisma.sh`への`CONNECT`
- **渡すもの**: Issueの本文と、本人・collaborator・issue-deckなどの仕組みのコメントだけ。第三者が起票した
  Issueは扱わない。指示ファイルは`scripts/prompts/deepseek-implementation-agent.md`から中継が作る
- **代行**: 読む（Issue・担当PRのコメント・レビュー・CI）・push・PR作成・コメント・質問（`ids ask`・`ids ask-wait`。作業の依頼もこれ。#6809）・計画・
  見た目案の登録・計画レビュー待ち・依存待ちの登録・`11.local`の解除。リポジトリ・Issue・ブランチは起動時の値に固定する。
  Issueの起票・別リポジトリへの依頼・秘密値の入力依頼は代行しない
- **pushの前の検査**: `.github/**`・依存関係のファイル・`.env`・秘密値・個人情報・バイナリ・
  シンボリックリンク・Issueを閉じる語・Authorの違い・登録した語（公開情報の点検API）。引っかかれば
  pushせず、Issueへ理由を書いて`00.check-user`＋`01.check-blocked`を付ける。**点検APIに届かないときも
  送らない**。`21.plan-required`のIssueは計画、`25.artifact-required`のIssueは登録した見た目案が承認されるまでpushしない。見た目案は`ids artifact`で登録し、`ids plan`で承認を待つ。再登録すると承認は無効になる

見た目案のHTMLは2MiB以下とし、投稿と同じ秘密値・公開情報の点検をホストで行う。表示は不透明なオリジンのsandbox内でスクリプトを許可し、通信はCSPで制限する。Google Fontsとポップアップは許可されるため、外部通信を完全に禁止する仕組みではない。

**ホストは、隔離内が書ける`.git`で`git`を実行しない。** `.git/config`（`core.fsmonitor`など）とフックで
ホストのコマンドが動くため。コミットはbundleの中身として受け取り、隔離内から見えない`host/repo.git`へ
取り込んで調べてからpushする。poller・回収はホストのworktree（手つかず）を見る。

**隔離cloneへ渡るのはコミットだけ。** 元のworktreeに未コミットの変更・このブランチのstashがある場合と、
clone作成後に未pushのコミットが増えた場合は起動しないので、コミット・pushしてから再開する。起動時の
同期で担当ブランチを取得できない・再開を許可するときに確かめたコミットがcloneへ渡らない場合も、
古い状態では始めずに終了する。逆に、
隔離cloneに未pushの作業が残りうる状態でClaude・Codexなどのセッションを起動すると、警告を出して
利用者への確認を指示する。

置き場は`<worktreeの置き場>/.deepseek-sandbox/<repo>-issue-<番号>`。`cleanup-worktrees.sh`が
worktreeと一緒に消すが、**pushしていない作業が無いと確認できたものだけ**で、ほかは残す。中継は起動時と
モデル・ツールの利用のたびに「未push作業あり」と記録し、下げるのは`Stop`フックで作業ツリー・stash・
別ブランチを確かめられたときだけ（途中終了や通知の失敗では残る）。

**ほかのClaudeのセッションと違う点**

- 開発サーバー（画面確認）・Remote Control・`AskUserQuestion`・Plan mode・共有知識は使えない
- 権限の確認は出さない（`dontAsk`に`Bash`などを丸ごと許可）。安全確認（auto modeの分類器）が
  DeepSeekでは通らないことの対策は、隔離に置き換わった
- 転記は中継が`~/.claude/projects`へ写す（使用量の集計・中断の検知が読む）。写した先には
  `.issue-deck-deepseek`の目印を置き、**Claudeのセッションはその会話を`--continue`で引き継がない**
  （隔離内が作った文章を、権限のある場所で続けないため）
- `bwrap`を使えないホスト（Mac miniなど）では起動しない。Ubuntu 24.04では`/usr/bin/bwrap`に
  user namespaceを許すAppArmorのプロファイルが要る（`guchi-apps/subpc`が置く）

**残る抜け道**

- 同じカーネル・同じuidなので、カーネルの脆弱性には効かない
- パッケージ取得先を使った送信（公開や取得名に内容を載せる）は止められない。隔離内に秘密値は無い
- 検査は機械的な照合なので、分割や符号化をした値は通りうる。CIで動くコードは、CIに秘密値を
  渡さないこと（`ci.yml`は`secrets`を使わない）と、マージ前の確認が持つ

起動の形を変えたら`scripts/deepseek-sandbox.test.mjs`を通し、応答を模擬するモデルへ
`ISSUE_DECK_DEEPSEEK_BASE_URL`を向けて実際に起動して確かめる。

### 使用額

使用額は`scripts/lib/session-usage.sh`の単価表（`deepseek-v4-pro`・`deepseek-flash`）で、セッションの転記から集計する。
この分は上の「StatusHub向けのAPI」の使用額（issue-deckがDeepSeek APIを直接呼んだ分）には入らない。

## developへのマージ前の確認（#6782）

DeepSeekなどが実装したPRは、`reusable-claude-review-develop.yml`が別のモデル（Claude）に確認させてから自動マージする。

- **判定はサーバーの記録だけ**（`POST /api/dispatch/pr-author-trust`、`src/lib/dispatch/author-trust.ts`）。起動ジョブの指定と使用量の記録のどちらかに、Claude・Codex・Gemini以外が一度でもあれば対象。許可リスト方式なので、モデルを増やすと既定で対象になる
- ownerを確かめられない使用量（旧pollerの報告・`repositoryFullName`の列を足す前の行）は、短い名前とIssue番号が一致すれば対象の判定に含める。同名の別リポジトリの記録で対象になることがある。信頼する根拠には数えない
- 記録の無いPR（`issue-<番号>`でないブランチなど）は、そのリポジトリで30日以内に対象のモデルを起動していれば対象
- 対象のPRは必ずレビューし（不審な通信・コード、Issueと無関係な変更は差し戻し）、認証・DB・本番設定・Actions・Secrets・課金・依存関係・エージェントへの指示に触れれば`00.check-user`。自動修正へは渡さない
- 今のHEADにClaudeの「問題なし」が無い、判定を問い合わせられない、のいずれでも自動マージしない
- **防げないもの**: 実行中の読み取り・送信、セッション自身の`gh`によるマージ、PRが書き換えたワークフロー（issue-deckはPR側の版が走る）、記録のある別Issueのブランチ名を使ったPR。隔離（#6783）の範囲
- issue-deck自身は、受け口が本番へ出るまで404になるため従来どおり扱う。配布先は新しいワークフローのタグを配ってから効く
