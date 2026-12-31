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
Claude Codeの接続先を`https://api.deepseek.com/anthropic`へ切り替えて起動する。部品は
`scripts/lib/deepseek-session.sh`、起動の分岐は`scripts/run-issue-session.sh`の`DEEPSEEK_MODEL`。

### 終了したセッションを起こし直す（#6311）

公開リポジトリのIssueでは、「作業を再開」の▼メニューにV4 Pro・Flashが出る（非公開と手作業Issueには出ない）。
過去の会話は再開せず、新しい会話になる。使い回すworktreeで立てるときは、起動指示に「前の作業を確かめてから
続ける」の1段落を足す（`run-issue-session.sh`）。

本体の「作業を再開」はモデルを指定しないので、設定の既定のClaudeで立ち、DeepSeekの会話を`--continue`
する（Claude Code 2.1.346で、DeepSeekの転記の写しをSonnetで再開できることを確認）。直前がDeepSeekだけだった
かは転記の集計（`DispatchSessionView.models`）で見て、その旨をボタンの下に出す。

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
   `fetch-issue-images.sh`。`~/.claude/plans/`はPlan modeの計画ファイルの置き場なので塞がない（DeepSeekの実装セッションは
   #6317からPlan modeを使わない）。ホーム配下の規則は
   `~/`で書く（先頭`/`1つは相対扱いで当たらない）。起動プロンプトには、同じホストの他セッション名と、
   公開を確かめられない別リポジトリの親子Issueを載せない（`scripts/lib/prompt-context.sh`）

**残る抜け道**（#6289の計画レビューで、指示と規則で抑える方針にした）:

- Bashと本人の`gh`トークンを使えば、非公開リポジトリやホームのファイルは読める
- `~/.claude/plans/`に残る他のセッションの計画ファイルは読める
- フックの出力（issue-deckの画面からの指示・計画の承認など）はそのまま会話に入る

### auto mode

ユーザー設定を読まないので、auto modeの環境の説明（`autoMode.environment`）は公開してよい一般的な文だけを
`--settings`で渡す（渡さないと起動直後に「Teach auto mode about your environment?」の選択フォームで止まる）。

**DeepSeekではauto modeの安全確認（分類器）が通らない**（#6302の通し確認。2026-12）。安全確認は接続先の側で
動くため、`api.deepseek.com`を経由すると実行されず、画面に「Auto mode can't check actions in this session」と
出て、**許可規則に無い`Bash`の操作はすべて端末の承認待ちになる**。作業フォルダ内の`Read`・`Edit`・`Write`は
承認なしで通る。DeepSeekのセッションはRemote Controlを使えないので、承認は端末でしか答えられない。

そこでDeepSeekの実装セッションは、`scripts/lib/agent-allowed-tools.sh`の規則（Claudeと共通の分）に
`agent_deepseek_allowed_tools`の規則を足し、**`--permission-mode dontAsk`で起動する**（#6313）。規則に無い
操作は聞かずに拒否され、モデルに理由が返るので、別の形で呼び直せる。条件はPRを自動で作るリポジトリで、
ブランチが`issue-<番号>`（満たさないセッションと、`ISSUE_DECK_CLAUDE_PERMISSION_MODE`を指定した起動は変えない）。

| 足す操作 | 範囲の絞り方 |
| --- | --- |
| `Edit`・`Write` | 作業ツリーの中だけ。`.git/`・`.claude/`はこの規則があっても拒否される |
| `git add --`・`git rm --`・`git mv --` | `--`まで一致させる。後ろはオプションとして解釈されないので、`git add -f`で`.env`を載せられない |
| `git commit` | 前方一致 |
| `pnpm typecheck`・`npm test`・`npm run typecheck`・`npm run lint`・`npm run build` | 前方一致 |
| `wait-plan-review.sh` | 担当Issueの番号まで完全一致 |
| `submit-plan.sh` | issue-deckのスクリプトの絶対パスだけ（作業ツリーの`scripts/`は`Edit`で書き換えられるので相対は入れない）。通すのは標準入力（`-`）と`--wait`の2つの形だけ。ファイル引数と`< ファイル`は`submit-plan.sh`も断る（`ISSUE_DECK_PLAN_STDIN_ONLY`。任意のファイルを公開Issueへ送れないようにする） |

規則を足すだけ（`auto`のまま）では足りなかった。通し確認で、モデルが`node --test --test-reporter=dot`や
`git --no-pager diff`のように少し違う形で呼び、そのたびに止まった。承認待ちの直前に`PermissionRequest`フックで
拒否する案も使えない（安全確認の失敗を知らせる画面が先に出て、フックは呼ばれない）。

`dontAsk`で変わること・残ること:

- 質問（`AskUserQuestion`）と計画の承認は、issue-deckの画面から答える（`session-notify.sh`の`PreToolUse`
  フックが許可を返すので通る）。**端末では答えられない**——画面の待ち時間が切れると拒否される
- 依存の導入・`git restore`・`gh issue close`・`report-dependency-wait.sh`・`report-cross-repo-issue.sh`など、
  表と共通の規則に無い操作は実行できない。指示ファイルは、拒否されたままの操作をIssueコメントに残すよう書いている
- **`21.plan-required`の計画はPlan modeで出さず、`submit-plan.sh`で出す**（#6317）。計画モードに入ると権限モードが
  `plan`に置き換わり、規則に無いコマンドが承認待ちになる（指定の計画ファイルの書き込みは通る。応答を模擬する
  サーバーで確認。Claude Code 2.1.346）。読み取りの規則を足しても、呼び方の違いで止まる問題が残るので、
  計画モード自体を使わない。中身は次のとおり
  - 起動時に`EnterPlanMode`を`--disallowedTools`へ足し、指示ファイルの計画の出し方をCodexと同じ
    `submit-plan.sh`へ差し替える（`start-issue.sh`・`generic-start-issue.sh`）
  - 計画は`submit-plan.sh - <<'EOF'`の標準入力で渡す。`dontAsk`では作業ツリーの外へ書けず、
    作業ツリーの中に置くとコミットに紛れうるため
  - 前面の`Bash`は既定2分・最長10分で打ち切られるので、`BASH_DEFAULT_TIMEOUT_MS`・`BASH_MAX_TIMEOUT_MS`を
    10分にし、`SESSION_PLAN_CALL_WAIT_SECONDS=540`で1回の待ちを区切る。区切りで返る（終了コード4）と、
    出力に示した`submit-plan.sh --wait <ID>`で同じ計画の判断を待ち直す（返事待ちは解除しない）
  - 計画・デザインの関門（`session-notify.sh`の`enforce_required_gates`）は、`submit-plan.sh`の結果に
    承認の1行が出ていれば計画を提示済みとみなす。差し戻しの文面も`submit-plan.sh`を案内する
- **コミットとpushは安全確認なしで進むので、防御はPRの後段（自動レビュー・自動マージ不可カテゴリ）が持つ。**

### シェルの展開を含むコマンドは拒否する

セッションの環境変数にはDeepSeekのAPIキー（`ANTHROPIC_AUTH_TOKEN`）があり、コミット・Issueコメント・計画の本文は
公開リポジトリへ出る。引用符なしのヒアドキュメント（`<<EOF`）や二重引用符の中の`$VAR`は、受け取るコマンドが
動く前にシェルが値へ置き換えるので、`submit-plan.sh`側の検査では防げない。そこでDeepSeekのセッションには
`PreToolUse`フック`scripts/deepseek-bash-guard-hook.py`を足し、単一引用符と引用符付きヒアドキュメント（`<<'EOF'`）の
外に`$`・バッククォートがあるコマンドと、区切り語を引用符で囲まないヒアドキュメントを拒否する。

このフックは許可規則の照合結果に関係なく拒否するためのもの。判定の拒否・通過は架空の値で
`scripts/deepseek-bash-guard-hook.test.mjs`に置いてある。

#### 許可規則だけでの判定（#6337の実測）

このフックが無いセッションでも、**引用符なしヒアドキュメントは許可規則に当たらない**。下の「確かめ方」の形で、
実装セッションの許可規則（`agent_allowed_tools`・`agent_pr_allowed_tools`・`agent_push_allowed_tools`）を渡し、
`--permission-mode dontAsk`で測った（Claude Code 2.1.346・Linux。`gh`は呼び出しを記録するだけの代役、値は架空）。

| 渡したコマンド | 結果 |
| --- | --- |
| `gh issue comment … --body-file - <<'EOF'`（本文に`$VAR`の文字。対照） | 許可。値は展開されない |
| 同じコマンドを許可規則なしで実行（対照） | 拒否 |
| `<<EOF`で本文が固定の文字だけ | 拒否 |
| `<<EOF`・`<<-EOF`で本文に`$VAR`・`${VAR}`・`$(…)`・バッククォート | 拒否 |
| `gh issue create`・`gh pr create`に`<<EOF`と`$VAR` | 拒否 |
| `--body "$VAR"`・`--body $VAR`・`cat <<EOF`と`$VAR` | 拒否 |

拒否した回は、代役の`gh`が呼ばれていない。測ったのは許可規則の照合だけで、**`auto`で起動するClaudeのセッションでは、
規則に当たらないコマンドは安全確認（分類器）の判定へ回る**。そこでの判定は測っていない（受信サーバーでは
分類器を再現できない）。

### 確かめ方

受信サーバー（Anthropic Messages API互換で、届いた本文を保存し最小の応答を返すもの）を立て、
`ISSUE_DECK_DEEPSEEK_BASE_URL`と`APP_BASE_URL`・`DISPATCH_SECRET`をそこへ向けて`run-issue-session.sh`を
tmuxの中で起動する。保存した本文に、個人の`CLAUDE.md`・`MEMORY.md`・共有知識・個人のスキルに固有の文字列や
tailnetのホスト名が含まれないことをgrepで見る。比べるため、通常の構成（`--add-dir`あり）でも同じことをして
それらが含まれることを先に確かめておく。**tmuxの環境に本番の`APP_BASE_URL`・`DISPATCH_SECRET`が入っていることがある**ので、
起動コマンドで明示して上書きする。

許可規則で通るかは、受信サーバーに`tool_use`を返させて`claude -p --permission-mode dontAsk`（`auto`との比較も可）を起こすと確かめられる。
本体以外の呼び出し（`tools`に`Bash`が無いもの）へ400を返すと、上の「安全確認が通らない」状態も再現できる
（#6313。Claude Code 2.1.346）。

権限の判定は、#6305の時点（同上）で、`~/apps/_docs/`と`~/.claude/CLAUDE.md`の`Read`が拒否され、拒否規則を
外すと読めた。`~/.claude/CLAUDE.md`がシンボリックリンクの場合は、リンク先のパスを指定しても拒否された。

使用額は`scripts/lib/session-usage.sh`の単価表（`deepseek-v4-pro`・`deepseek-flash`）で、セッションの転記から集計する。
この分は上の「StatusHub向けのAPI」の使用額（issue-deckがDeepSeek APIを直接呼んだ分）には入らない。

## developへのマージ前の確認（#6782）

DeepSeekなどが実装したPRは、`reusable-claude-review-develop.yml`が別のモデル（Claude）に確認させてから自動マージする。

- **判定はサーバーの記録だけ**（`POST /api/dispatch/pr-author-trust`、`src/lib/dispatch/author-trust.ts`）。起動ジョブの指定と使用量の記録のどちらかに、Claude・Codex・Gemini以外が一度でもあれば対象。許可リスト方式なので、モデルを増やすと既定で対象になる
- 記録の無いPR（`issue-<番号>`でないブランチなど）は、そのリポジトリで30日以内に対象のモデルを起動していれば対象
- 対象のPRは必ずレビューし（不審な通信・コード、Issueと無関係な変更は差し戻し）、認証・DB・本番設定・Actions・Secrets・課金・依存関係・エージェントへの指示に触れれば`00.check-user`。自動修正へは渡さない
- 今のHEADにClaudeの「問題なし」が無い、判定を問い合わせられない、のいずれでも自動マージしない
- **防げないもの**: 実行中の読み取り・送信、セッション自身の`gh`によるマージ、PRが書き換えたワークフロー（issue-deckはPR側の版が走る）、記録のある別Issueのブランチ名を使ったPR。隔離（#6783）の範囲
- issue-deck自身は、受け口が本番へ出るまで404になるため従来どおり扱う。配布先は新しいワークフローのタグを配ってから効く
