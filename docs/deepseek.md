# DeepSeekのモデルを使う（#6283）

**いつ読むか**: アプリ内AIやローカルの実装セッションでDeepSeekを使う機能を足す・直すとき。DeepSeekへ何を送ってよいかを判断するとき。

## いま使える範囲

- 設定＞AI・モデルの「アプリ内AI」（通常・推論）で`deepseek-flash`・`deepseek-v4-pro`を選べる
- 「実装を開始」とその予約で、公開リポジトリのIssueに限りDeepSeekのモデルを選べる（#6289。下の「ローカルの実装セッション」）
- 既定モデルの設定・計画レビュー・全体レビュー・PRレビュー・手作業セッション・`claude -p`の月次APIクレジットの経路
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

## StatusHub向けのAPI

`GET /api/deepseek/usage?since=<ISO 8601>`（`OPS_API_TOKEN`のBearer）が、残高（DeepSeekの
`/user/balance`）と、`since`以降にissue-deckが記録した呼び出しの概算額を返す。DeepSeekには使用履歴の
APIが無いため、使用額はissue-deckを通った分だけになる。記録は62日残る（他のモデルの行は7日で消える）。

## ローカルの実装セッション（#6289）

「実装を開始」（とその予約）でDeepSeekのモデルを選ぶと、サブPC・Mac miniのローカルセッションが
Claude Codeの接続先を`https://api.deepseek.com/anthropic`へ切り替えて起動する。部品は
`scripts/lib/deepseek-session.sh`、起動の分岐は`scripts/run-issue-session.sh`の`DEEPSEEK_MODEL`。

### 公開かどうかを確かめる場所

選べるのは公開リポジトリのIssueだけ。次の4か所で確かめ、どこかで通らなければ起動しない。

| 場所 | 確かめ方 |
| --- | --- |
| 「実装を開始」ダイアログ | `issue.repositoryPrivate`が偽のときだけチップを出す（同期時点の値なので出し分けだけ） |
| 起動API・予約API（`POST /api/dispatch`・`POST /api/nightly-run`）と予約の起動 | `areAllRepositoriesPublic`（DBとGitHub） |
| 払い出し（`POST /api/dispatch/claim`） | 同上。通らなければジョブを失敗にして渡さない（積んだ後に非公開へ切り替えた場合） |
| 起動直前（`run-issue-session.sh`） | `gh api repos/<owner>/<repo>`の`private`。判定できなければ止める |

APIキーはホストに置かない。起動のたびに`GET /api/dispatch/deepseek-key?repository=<owner/repo>`
（`DISPATCH_SECRET`で認証）から受け取り、そのセッションの環境変数にだけ渡す。このAPIも公開リポジトリが
対象のときだけ返す。`SHARED_TOKEN_API_SECRET`をホストへ配らないのは、他の共有トークンまで読めるようになるため。

**DeepSeekの構成を持つのは`run-issue-session.sh`を通るランチャーだけ。** それらはファイルに
`# issue-deck-deepseek: 1`の行を持ち（`scripts/start-issue.sh`・`scripts/generic-start-issue.sh`）、
`scripts/start-local-session.sh`は、この行が無いランチャー（独自に`claude`を起動するリポジトリ）では
DeepSeekでの起動を断る。別のAIからの引き継ぎ（元の会話を渡す）も断る。

### リポジトリの外の非公開の情報を遮る

ローカルセッションは、リポジトリの外の個人設定・メモリ・共有知識も読む。公開判定だけでは足りないので、3つの層で遮る。

1. **自動で読み込まれるもの**は起動の構成で止める
   - `--setting-sources project,local`: ユーザー設定と個人のスキル・エージェント・コマンドを読まない
   - `--strict-mcp-config`: MCPサーバーを読まない（claude.aiのコネクタも、ログインを使わないので出ない）
   - `--settings`の`claudeMdExcludes`: worktreeより上のディレクトリにある`CLAUDE.md`類を読まない。
     **`--setting-sources`からuserを外しても、`~/.claude/CLAUDE.md`は親ディレクトリ`/home/<user>`の
     `.claude/CLAUDE.md`として読み込まれる**（受信サーバーで実測）ので、こちらで外す。worktree自身の
     `CLAUDE.md`は公開リポジトリの中身なので残す
   - `autoMemoryEnabled: false`と`CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`: 自動メモリを読み書きしない
   - 共有知識の`--add-dir`・Remote Control（claude.aiのログインが前提）・`--continue`／`--resume`を付けない。
     **過去の会話を再開しない**のは、同じworktreeで前にClaudeが動いていれば、その会話が個人設定・メモリ・
     共有知識を読んだもので、丸ごと送られるため
   - キックオフ文面にtailnetのURL（ホスト名を含む）を載せない
   - `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`
2. **プロンプト**: ひな形の`<!-- private-context:start -->`〜`end`で囲んだ節（添付画像の取得・共有知識）を
   ランチャーが外し、「DeepSeekのセッションについて」の節で読まないよう明示する。DeepSeekでないときは印の行だけを消す
3. **エージェントが自分から読みに行く経路**は`--disallowedTools`で抑える。対象は`.env*`・`~/apps/_docs/**`・
   `~/.claude/`配下（`CLAUDE.md`・`projects/`・`skills/`・`agents/`・`commands/`・`plugins/`）・
   `fetch-issue-images.sh`。`~/.claude/plans/`は計画ファイルの置き場なので塞がない

**残る抜け道**（#6289の計画レビューで、指示と規則で抑える方針にした）:

- Bashと本人の`gh`トークンを使えば、非公開リポジトリやホームのファイルは読める
- `~/.claude/plans/`に残る他のセッションの計画ファイルは読める
- フックの出力（issue-deckの画面からの指示・計画の承認など）はそのまま会話に入る

### auto mode

ユーザー設定を読まないので、auto modeの環境の説明（`autoMode.environment`）は公開してよい一般的な文だけを
`--settings`で渡す（渡さないと起動直後に「Teach auto mode about your environment?」の選択フォームで止まる）。

**auto modeの分類器はClaudeのモデルが前提になる予定。** Claude Code 2.1.346は、接続先がゲートウェイのとき
「分類器の呼び出しは2027-02-16で終わり、その後は確認が要る操作を承認待ちにするか実行しない」と表示する。
それ以降はDeepSeekのセッションで承認待ちが増えうる。

### 確かめ方

受信サーバー（Anthropic Messages API互換で、届いた本文を保存し最小の応答を返すもの）を立て、
`ISSUE_DECK_DEEPSEEK_BASE_URL`と`APP_BASE_URL`・`DISPATCH_SECRET`をそこへ向けて`run-issue-session.sh`を
tmuxの中で起動する。保存した本文に、個人の`CLAUDE.md`・`MEMORY.md`・共有知識・個人のスキルに固有の文字列や
tailnetのホスト名が含まれないことをgrepで見る。比べるため、通常の構成（`--add-dir`あり）でも同じことをして
それらが含まれることを先に確かめておく。**tmuxの環境に本番の`APP_BASE_URL`・`DISPATCH_SECRET`が入っていることがある**ので、
起動コマンドで明示して上書きする。

使用額は`scripts/lib/session-usage.sh`の単価表（`deepseek-v4-pro`・`deepseek-flash`）で、セッションの転記から集計する。
この分は上の「StatusHub向けのAPI」の使用額（issue-deckがDeepSeek APIを直接呼んだ分）には入らない。
