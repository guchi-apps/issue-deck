# ローカルセッションの起動（クイックスタート）

対象リポジトリのworktreeを作り、開発サーバーを立て、Claude Codeセッションを起こすまでの仕組み
（#1049）。**起動元はサブPC（`subpc-dispatch-poller.sh`）と、手元のターミナルの2つ。**

索引: [Issueごとの複数Claude Codeエージェント運用 設計](../multi-agent-workflow.md)

> **画面の「このPC」（`issuedeck://`によるワンクリック起動）は#1263で廃止した。** 手元で作業する
> ときはVS Codeを自分で開いているので、必要なのはセッションを丸ごと立てることではなく、開いて
> いるセッションへ貼れる文面だった。その出口だった「実装プロンプトをコピー」「起動コマンドを
> コピー」も#6863で外した。詳細は後述の[「このPC」を廃止した経緯](#このpcを廃止した経緯1263)。
>
> サブPCへの起動は[subpc-dispatch.md](subpc-dispatch.md)を参照。

## なぜ必要だったか

起動経路は3つあるが、自動化されていたのは2つだけだった。

| 起点 | 実体 | 自動化 |
|---|---|---|
| GitHub Issue（`@claude`コメント） | `claude-issue-dispatch.yml` | 全自動（無人実行） |
| WSLのターミナル・SSH越しのターミナル | `scripts/start-issue.sh` | worktree作成〜devサーバー〜`claude`起動まで全自動 |
| 画面を見ていて「これをローカルでやろう」と思った瞬間 | — | 無かった |

（`start-issue.sh`がWindows Terminalの無い環境でも使えるようになったのは#1178から。
後述の[ヘッドレス（tmux）で起動する](#ヘッドレスtmuxで起動する)）

3つ目を画面のボタンへ畳んだのが#1049で、**その後サブPCへのディスパッチ（#1179）が同じ穴を
より広く埋めた**ため、#1263でメインPC向けの経路（`issuedeck://`）を畳んでいる。

## 「このPC」を廃止した経緯（#1263）

`issuedeck://start/<owner>/<repo>/<番号>` をWindowsへ登録し、そのハンドラから
`wt.exe`→`wsl.exe`→受け口→対象リポジトリの`scripts/start-issue.sh`と辿る経路があった。
**ブラウザからWSLのプロセスを直接起動する手段が無い**ための踏み台で、VS Codeが
`vscode://vscode-remote/wsl+<ディストロ>/<パス>`を受けているのと同じ仕組み。

畳んだ理由は、**手元で作業する場面ではVS Codeを既に開いているから**。新しいセッションを
丸ごと立てるより、開いているセッションへ貼れる文面の方が要る。

畳んだことで、この経路が抱えていた次の問題も同時に消えている。

| 問題 | 内容 |
|---|---|
| 登録済みかを検知できない（#1088） | 押しても何も起きない環境と、起きた環境を区別できなかった。初回だけセットアップ手順を出す回避策を置いていた |
| 受け口の複製が陳腐化する（#1085・#1179） | 登録スクリプトが`~/.local/share/issue-deck/`へ複製した受け口を使うため、内容が変わるたびに登録の再実行が要った |
| UAC待ちで固まる（#1094） | ハンドラ経由の起動ではLANアクセス設定がUACの承認待ちから戻らず、devサーバーが立たなかった |
| PowerShellのBOM問題 | ハンドラを日本語コメント入りで置くと、BOM無しでは文字化けして起動に失敗した |

削除したもの: `scripts/windows/`（プロトコルハンドラと登録スクリプト）・
`src/components/dashboard/local-session-setup-dialog.tsx`・`src/lib/local-session-setup.ts`・
`lib/local-session.ts`のURL組み立てと登録コマンド。

**残したもの**: 後述の[ローカル起動プロトコル](#ローカル起動プロトコル-v2)（サブPCの受け口が
「対象リポジトリ自前の`start-issue.sh`を使うか、汎用ランチャーで起こすか」を決める分岐に使う）と、
`buildLocalSessionCommand`（「起動コマンドをコピー」が渡す1行）。

## 手元で作業するときの出口（#6863で廃止）

「実装を開始」ダイアログの実行先は、登録ホストと「次枠」だけになった。手元で起こすときは
ターミナルで`scripts/start-local-session.sh <owner> <repo> <番号>`を実行する。文面を組み立てる
`src/lib/prompts/build-implementation-prompt.ts`は画面からは呼ばれない。

## セッションに渡す最初のプロンプト

`run-issue-session.sh`が`claude`へ渡すのは、プロンプトファイル（`.prompts/issue-<番号>.md`）の
中身そのものではなく、次の1文と**そのセッションの状況を表す3行**だけにする（#1105・#1559）。

```text
Issue #<番号>「<Issueのタイトル>」の実装を開始してください。あなたへの指示は <プロンプトファイルのパス> にあります。まずこのファイルを読み、確認を待たずにそのまま指示に従って着手してください。

このIssueの作業そのもの（指示ファイルを読む・計画する・実装する）を Agent ツールのサブエージェントや fork へ委任せず、このセッションで行ってください（調査を Explore へ委ねるのは構いません）。

- 概要: <Issue本文の先頭150文字までの抜粋>…
- オプション: 計画を立案 / デザインを提示
- 開発環境: http://localhost:<ポート>（起動済み / tailnet: <URL>）
```

- **届かなかったときに貼り直せる。** 数KBのプロンプト全文を貼り直すのは現実的でない。起動前に
  この文面を必ず端末へ表示しておく
- **2つ目の段落（丸投げの禁止）は#2896で足した。** これを外すと、キックオフへの最初の応答で
  作業まるごとを`Agent(fork)`へ委任しようとし、その呼び出しがtool_useにならずテキストで出て
  セッションが止まる現象が戻る（直近45日で31件・全件`sonnet-5`。
  [session-notify.md](session-notify.md)「起こしているのは`sonnet-5`の…」）。再開
  （`--continue`）の文面にも同じ段落が付く
- プロンプトファイルを読むのは起動後なので、渡した後に再生成された場合でも最新の内容で動く
- `ps`の出力にIssue本文が丸ごと出るのを避けられる

タイトルは呼び出し元から引数で受け取らず、`run-issue-session.sh`が
プロンプトファイルの`- タイトル: `行から読む（tmuxへ渡すコマンド文字列にIssue由来のテキストを
持ち込まないため。この行は汎用ランチャーのテンプレートにもあるので両経路で効く）。
**読めなかった場合はタイトル無しの従来の文面へ落とす**ので、書式が変わっても起動は止まらない。

### 状況を表す3行（#1559）

番号・パス・タイトルだけだと、**Claude Codeの画面を見ても、そのセッションが何をしていて、
どのオプションで起動され、開発環境がどこにあるのかが分からない**。組み立てるのは
[`scripts/lib/kickoff-prompt.sh`](../../scripts/lib/kickoff-prompt.sh)で、
エージェントへの指示は増やさず**事実だけ**を足す。

| 行 | 出どころ | 出ない条件 |
|---|---|---|
| 概要 | プロンプトファイルの`### 本文`（画像・リンク・見出し・箇条書きの記号・コードブロックを落として1行に畳む） | 本文が無い（`(本文なし)`）・本文セクションが無い |
| オプション | `- ラベル: `行のうち`21`〜`25`のオプションラベルを日本語名にしたもの | オプションのラベルが1つも付いていない |
| 開発環境 | `run-issue-session.sh`が受け取ったポートと`tailscale serve`で公開したURL（#1265） | ポートが無い（手作業セッション） |

- **本文は全文を載せない**（#1405の判断はここまで引き継ぐ）。載せるのは**先頭150文字までの
  抜粋**で、`ps`にIssue本文が丸ごと出るのは引き続き避ける。全文はプロンプトファイルを読めば分かる
- **オプションの日本語名は画面と同じもの**にする（`src/lib/github/start-implementation.ts`の
  `START_IMPLEMENTATION_OPTIONS`）。名前が2か所にあるため、ずれは
  `src/lib/prompts/kickoff-prompt.test.ts`のドリフト検知で落とす
- 3行はいずれも**取れなければ黙って落とす**。汎用ランチャー・手作業セッションも同じ
  `run-issue-session.sh`を通るので、無い項目は行ごと消えるだけで起動は変わらない

#### 文面を手元で確かめるとき

組み立てだけなら`scripts/lib/kickoff-prompt.sh`を直接叩けば足りる（`kickoff_prompt_context_block
<プロンプトファイル> <ポート> <tailnetのURL> <起動したか>`）。

セッションへ実際に渡る引数まで見たい場合に`run-issue-session.sh`を手で走らせるなら、
**`TMUX`を外し、`ISSUE_DECK_WORKTREE_BASE`を捨ててよい場所へ向ける**（#1559で実際に踏んだ）。
tmuxの中でそのまま走らせると、走っているセッションの状態ファイル（#1256）とフック設定を
Issue番号のキーで上書きし、`POST /api/dispatch/sessions/started`で**Issueに受付コメントまで
投稿してしまう**（#1119）。`claude`は、引数を表示するだけの実行ファイルを`PATH`の先頭に置いて
差し替える。

```bash
env -u TMUX PATH=/tmp/fakebin:$PATH ISSUE_DECK_WORKTREE_BASE=/tmp/wtbase \
  ISSUE_DECK_DEV_SERVER=0 ISSUE_DECK_CLAUDE_RESUME=0 ISSUE_DECK_CLAUDE_REMOTE_CONTROL=0 \
  bash scripts/run-issue-session.sh 9999 5999 ../.prompts/issue-<番号>.md
```

Issue番号とポートも**動いているセッションと別の値**にする。`cleanup`が
`tailscale_serve_unpublish`で渡されたポートの公開を外すため、同じポートを渡すと動いている
セッションのtailnetのURL（#1265）が切れる。

「確認を待たずに着手する」ことは、プロンプトファイル側（`scripts/prompts/implementation-agent.md`）
にも明記している。ここが曖昧だと、セッションは開いたのに指示待ちで止まる。

**前回の会話を引き継ぐ場合（#1541）は別の1行を渡す。**

```text
Issue #<番号>「<Issueのタイトル>」のセッションを再開しました。前回の会話の続きです。最初からやり直さず、まず gh issue view <番号> --comments で前回以降に追加されたコメント・レビュー指摘を確認し、<プロンプトファイルのパス> を読み直したうえで、残っている作業を続けてください。
```

前回の会話が載った状態で「実装を開始してください」を渡すと、**済んだ作業を最初からやり直しかねない**。
代わりに、前回以降に増えたもの（Issueコメント・レビュー指摘）を読ませてから続きへ入らせる。
引き継ぐかどうかの判定は[畳んだ後に追加指示が来たら](#畳んだ後に追加指示が来たら)を参照。
上の3行（概要・オプション・開発環境）は**再開時にも同じものを足す**。画面を見たときに分かる
ようにしたいという目的は、再開したセッションでも変わらない。

### 起動直後に何も始まらない場合

セッションは開いたのに実装が始まらないときは、端末に表示された上の文面を貼り付ける。

この事象は実際に起きている（#1105の時点で、worktree上の過去9セッションすべて、最初のメッセージ
が手打ちだった＝渡したプロンプトが1度も届いていない）。一方、**すでに信頼済みのディレクトリ**では、
同じフラグ・同じ長さ（6KB超・複数行）のプロンプトでも自動送信されることを確認できている。
差分は「worktreeが新規ディレクトリで、初回起動時にフォルダの信頼確認
（`Is this a project you created or one you trust?`）が出ること」だけだが、**承認時にプロンプトが
失われると確定させたわけではない**。信頼確認はこちらから自動化するものではないため、原因を
追うのではなく、貼り直せる形にして先へ進めるようにしている。

### 信頼確認で止まっていることは画面に出る（#1465）

信頼確認が出るのは**そのリポジトリを初めてクローンしたとき**で、既にどこかで信頼済みの
リポジトリのworktreeでは出ない（Claude Codeはリポジトリ単位で覚えている）。出ている間は
セッションが始まっておらず、フックが1つも飛ばないため、以前は画面に`subpcで実行中`とだけ
出たまま何も進まなかった。

現在は起動から3分たっても始まっていなければ、issue-deckの画面のセッション欄に
「まだ開始していません」と出て、Issueへも同じ内容が投稿され`00.check-user`が付く。
**答えられるのは端末だけ**（Remote Controlはセッションが始まっていないので繋がっていない）。

```bash
tmux attach -t <リポジトリ名>-issue-<番号>
```

### 信頼確認はリポジトリにつき1回。先に答えておけば止まらない（#1838）

信頼は**worktreeのパスではなく本体チェックアウトのパス**へ記録される（実測: `~/.claude.json`の
`projects`に載っているのは本体チェックアウトと非gitのディレクトリだけで、約100件の会話履歴が
あるworktreeは1件も無い）。したがって、そのリポジトリで**一度答えれば以後は聞かれない**。

```bash
cd ~/apps/<repo> && claude   # 「Yes, I trust this folder」を選び、/exit で抜ける
```

新しいリポジトリを対象に加えるときの手順に入れてある
（[generic-launcher.md](generic-launcher.md)「対象リポジトリを増やす」）。飛ばしたまま起動しても
**worktreeは作られない**。`start-local-session.sh`・`generic-start-issue.sh`が起動前に
`~/.claude.json`を読んで確かめ、未信頼なら上のコマンドを出して止まる
（[scripts/lib/claude-trust.sh](../../scripts/lib/claude-trust.sh)）。

**信頼確認に答える前は会話履歴が1件も作られない。** `~/.claude/projects/<cwdの名前>/`に`.jsonl`が
できるのはセッションが始まってからで、止まったまま終えたセッションは`--continue`で引き継ぐ材料を
残さない（`run-issue-session.sh`の再開判定はこの`.jsonl`の有無を見ている）。**信頼確認で止まった
セッションは「再開」ではなく起こし直しになる**、と考えてよい。

仕組みは[session-notify.md](session-notify.md)「セッションが始まる前は、フックでは何も
分からない（#1465）」を参照。

## 権限モードは環境変数で切り替える

`run-issue-session.sh`（実装セッション）と`start-reviewer.sh`（レビュー・統合セッション）は、
`claude --permission-mode`へ渡す値を`ISSUE_DECK_CLAUDE_PERMISSION_MODE`から取り、**既定を`auto`
とする**（#1205）。

```bash
PERMISSION_MODE="${ISSUE_DECK_CLAUDE_PERMISSION_MODE:-auto}"
claude --permission-mode "$PERMISSION_MODE" ...
```

元の既定だった`acceptEdits`は**ファイル編集だけを自動承認し、Bashコマンドは都度確認する**。
そのためセッションは`npx tsc --noEmit`・`npx vitest run`・`python3`・`gh issue comment`のたびに
停止し、人が承認しないと進まない（#1179の実装セッションでは1回の実装で6回以上停止した）。
サブPCでの無人実行・外出先からの起動は、この状態では成立しない。

代償は**人が個々のコマンドを目視する機会が失われる**ことで、これは取り戻せない。それでも`auto`を
既定とするのは、後段に防御が残っているため。

- 変更は必ずPull Requestになり、`claude-review-develop.yml`のレビューを通る
- DBスキーマ・認証・本番設定・Secrets等は自動マージ不可カテゴリとして`00.check-user`で止まる
- worktreeがIssueごとに分離されており、他Issueの作業を壊さない

運用上の約束。

- 慎重に進めたいときは`ISSUE_DECK_CLAUDE_PERMISSION_MODE=acceptEdits`で従来の挙動に戻せる。
  ワンクリック起動の経路でもtmuxが`bash -lc`でログインシェルを経由するため、`~/.bashrc`等に
  `export`しておけば効く
- **`bypassPermissions`を既定にはしない。** すべての権限チェックを飛ばすため、破壊的な操作も
  無確認で通る
- 値の妥当性検査は**claude側に任せる**。issue-deck側で受け付ける値を列挙すると、claudeの更新で
  ずれる。不正な値を渡した場合はclaudeが起動時にエラーで落ちるだけで、意図しないモードで
  動き出すことはない（`--permission-mode nonexistent`は
  `option '--permission-mode <mode>' argument 'nonexistent' is invalid.`（＋許可値の一覧）を出して
  終了コード1で落ちる）

なお[セキュリティ上の前提](#セキュリティ上の前提)のとおり、プロトコル経由の起動は
「心当たりのないタブが開いたら閉じる」で受けている。`auto`ではその開いてしまったセッションが
コマンドを確認なしで実行できるため、**閉じる判断は早いほどよい**。

### CLI引数だけでは足りず、設定ファイルにも`defaultMode`を書く（#2733）

**`--permission-mode auto`をCLI引数で渡すだけでは、auto modeの同意状態が保たれない。**
Claude Code本体には、`settings.json`側に`permissions.defaultMode: "auto"`が書かれていない状態だと
auto modeの同意（`skipAutoPermissionPrompt`）を打ち消すマイグレーションがある（v2.1.258で確認）。
打ち消されるとクラシファイアの自動承認が働かず、**`grep`のような読み取り専用のコマンドまで
1件ずつ承認を求められる**。サブPCの無人に近い起動では誰も答えられず、セッションが進まない。

実際に#2733の報告時点で、サブPCの`~/.claude.json`には実行済みの印（`hasResetAutoModeOptInForDefaultOffer`）が
立っている一方、`~/.claude/settings.json`には`permissions`セクションが無かった。症状は
`gh issue view --comments`や`grep`で実機確認している。**gh固有ではなくコマンドの種類を問わない**ため、
`--allowedTools`へ個別のコマンドを足す形（下の#2017）では追いつかない。

そこで2か所に同じ意図を残す。どちらも「既定は`auto`」で、CLI引数と矛盾しない。

- `~/.claude/settings.json`の`permissions.defaultMode` — `start-issue.sh`・`start-reviewer.sh`が
  起動時に揃える（[scripts/lib/claude-auto-mode-setup.sh](../../scripts/lib/claude-auto-mode-setup.sh)）
- `--settings`で渡すフック設定ファイル — `run-issue-session.sh`が生成時に含める。画面のボタン以外の
  経路（ターミナル直叩き・pollerからの起動）でも効かせるための二重の備え

書き換えるのは`permissions.defaultMode`の1キーだけで、**既に何か入っていれば上書きしない**
（人が選んだ値かもしれない）。`ISSUE_DECK_CLAUDE_PERMISSION_MODE`で`auto`以外を選んでいるときは
どちらも書かない。python3が無い・設定が壊れている・書き込めないときは何もせず起動を続ける
（fail open。理由は[claude-trust.sh](../../scripts/lib/claude-trust.sh)と同じで、ここで止めると
症状が元の不具合より重くなる）。`ISSUE_DECK_SKIP_AUTO_MODE_SETUP=1`で丸ごと飛ばせる。

**根拠がClaude Code本体の内部実装である点は割り引いて読む。** キー名も挙動もバージョンで
変わりうる（現に一度リセットが走っている）。効かなくなったら、まず`~/.claude/settings.json`と
`~/.claude.json`の実物を見て、ここに書いた前提が残っているか確かめる。

### 定型のコマンドは許可規則として渡す（#2017・#2762）

`auto`の権限クラシファイアは**同じコマンドでも実行のたびに判断が変わる**。`gh issue create`は
通ることも拒否されることもあり、拒否された側は「弾かれました」と書き残して終えるしかない。
guchi-apps/dayspan#292 では実際に起票が拒否され、質問への回答で挙がった改善が**Issueとして
残らないまま、質問Issue自身で実装されてPRが作られた**。

そこで`run-issue-session.sh`は`--allowedTools`を常に渡す。許可規則は
クラシファイアより先に評価される（拒否メッセージ自身が「add a Bash permission rule to their
settings」と案内する）ため、これでブレが無くなる。**この経路を通るセッション全て**——手作業
セッションと、汎用ランチャーで起こす各リポジトリの実装セッション——に効く。

**同じことが起票以外でも起きていた**（#2762）。「haiku以外のモデルでも読み書きに承認が必要」と
いう報告を追ったところ、**権限モードは`auto`のままだった**——会話転記
（`~/.claude/projects/<cwd>/<session-id>.jsonl`）には`{"type":"permission-mode","permissionMode":…}`が
残っており、報告のあったセッションは全ターンが`auto`だった（`default`へ落ちていたのは
#2756で候補から外したhaikuのセッションだけ）。それでも`gh issue view`・`git log`のような
読み取りだけのコマンドが**セッション開始直後から**1件ずつ承認待ちになる。原因は上と同じ
クラシファイアの判断のブレなので、対処も同じ——定型のコマンドを規則として渡す。

**規則の中身は[scripts/lib/agent-allowed-tools.sh](../../scripts/lib/agent-allowed-tools.sh)が
1か所で持ち**、実装セッション（`run-issue-session.sh`）とレビュー・統合セッション
（`start-reviewer.sh`）が共有する。入れるのは次の3種類だけで、**書き込み・破壊・本番へ出る操作・
シークレットに触れる操作は入れない**（`git push`・`gh pr merge`・`gh issue edit`・`gh api`・
`rm`・`sudo`・`op`など。入れると、Pull Request必須・`claude-review-develop.yml`のレビュー・
自動マージ不可カテゴリという後段の防御より手前で無条件に通る）。

- 読み取りだけのgit・ghの副コマンド（`git log`・`git diff`・`gh pr view`など）
- 検証コマンド（lint・型チェック・テスト・ビルド）
- Issueへの起票とコメント

**ファイルを読むための`Bash`の規則は入れない。** `cat`・`grep`のような規則は前方一致で当たるため、
`cat > file`のようなリダイレクトによる書き込みまで通してしまう。読む・探すのは`Read`・`Grep`・
`Glob`を使う方針（各実装プロンプトの「調査は往復を減らす形で行う」）で、この3つは**作業
ディレクトリの中なら**承認を挟まない。

#### PRを自動で作る実装セッションには、PR作成と絞ったsecret同期も渡す（#5082）

指示ファイルは「このプロンプトがPR作成の明示的な指示」「マニフェストへキーを足したら1Passwordへの
登録とGitHubへの同期まで済ませる」と書き、`--append-system-prompt`でも同じ趣旨を渡している
（#3752）。それでも**クラシファイアは`gh pr create`を`External System Writes`、secretの同期を
`Secret-Store Writes`として拒否した**（guchi-apps/vps#319。1操作ずつ別のBash呼び出しにしても
拒否された）。**クラシファイアはプロンプトの明示を許可の根拠として当てにできない**ので、
指示どおりの操作は規則で通す。

上の「入れない」原則は崩さず、**範囲を絞った別の関数`agent_pr_allowed_tools`**に置く。
`run-issue-session.sh`は、PR作成の明示指示（`append_pr_system_prompt`）を付けるのと同じ条件
（実装セッションで、`pr-policy.sh`がPRを人の指示で作るリポジトリと判定しないとき）でだけ足す。
レビュー・統合セッションと手作業セッションには渡らない。

- `gh pr create`——マージは後段（自動レビュー・自動マージ不可カテゴリ）が持つ。`gh pr merge`は
  入れない。`git push`はこの関数には入れず、下の`agent_push_allowed_tools`で担当ブランチの形だけを足す
- `provision-secret.sh --repo <このセッションのリポジトリ>`——`--repo`まで前方一致させ、他リポジトリの
  secretには届かせない。絶対パス（汎用ランチャーのプロンプトの形）と`scripts/`からの相対パス
  （issue-deck自身のプロンプトの形）の両方
- `sync-github-secrets.sh --only`——キーを絞った同期だけ。マニフェスト全体の同期は通さない。
  置き場所が`.github/scripts/`（配布先）と`scripts/`（issue-deck）で違うので両方
- `gh issue edit <担当番号> [--repo <このセッションのリポジトリ>] --remove-label 11.local`（#5117）——
  指示ファイルが「PRを作ったら`11.local`を外す」と求めるのに、クラシファイアが`dangerous`として
  拒否した（guchi-apps/yoteiflow#1457）。外し損ねると無人実行がそのIssueへ一切追加対応できない。
  **`:*`を付けない完全一致**にしてあり、他のIssue・他のラベル・`--add-label`を足した形は通らない。
  そのため指示ファイルはこの形のままの1コマンドを示し、単独の`Bash`呼び出しで実行させる
  （`--repo`の有無は起動経路で違うので両方を規則にする）

PR作成を契機にissue-deck側で`11.local`を自動で外す案（#5117の対策2）は採らなかった。PRを作った
あとも同じセッションでレビュー指摘への対応を続けることがあり、「ローカルで作業を続けている間は
付けたままにする」運用との境目をサーバー側からは判定できないため。拒否されたまま止まった
セッションは、#5011の引き上げ（`00.check-user`＋Issueコメント）が拾う。

#### 担当ブランチへの`git push`も完全一致の規則で渡す（#5282）

指示ファイルは「コミット・pushする」と求めるのに、クラシファイアは`git push -u origin issue-<番号>`を
拒否することが多かった（guchi-apps/morrow#852では2回連続。1操作ずつ別のBash呼び出しでも起きる）。
拒否のたびに`AskUserQuestion`で人待ちになり、PRまで進まない。

そこで**別の関数`agent_push_allowed_tools`**が、担当ブランチをoriginへpushする3形
（`git push origin issue-<番号>`・`-u`・`--set-upstream`）だけを**`:*`を付けない完全一致**で返す。
渡す条件は`agent_pr_allowed_tools`と同じで、加えて**起動時の作業ツリーのブランチが`issue-<番号>`と
一致するときだけ**足す（規則がmain・developを指すことは無い）。前方一致の`Bash(git push:*)`は
`develop`へのpushや`--force`まで通すので採らない。素の`git push`（upstream任せ）も、押し先が
その時点のブランチ次第で規則から範囲を決められないので入れない。指示ファイルは
`git push -u origin issue-<番号>`をこの形のまま単独の`Bash`呼び出しで実行させる。

使い捨てのbareリポジトリ相手に`claude -p --permission-mode default`で実測し、規則なしでは
`git push -u origin issue-852`が拒否され、規則ありでは通り、規則ありでも`git push --force origin issue-852`は
拒否されることを確かめた。

#### 担当ブランチへの`origin/develop`取り込みも決まった入口だけ完全一致で渡す（#6893）

CIが`develop`との重複で失敗したときに、実装セッションが自分のPRを直すために`origin/develop`を
取り込みたい場面がある（#6864・PR #6884）。素の`git merge`を許可すると`main`や`develop`への直接
マージや任意ブランチの取り込みまで通してしまうため、引数と現在のブランチを検査する
`scripts/agent-own-branch.sh merge-develop`を通す。

**`agent_merge_develop_allowed_tools`**が、`agent_push_allowed_tools`と同じ条件（PRを自動で作る
実装セッションで、起動時の作業ツリーのブランチが`issue-<番号>`と一致し、`scripts_dir`が安全な
絶対パスのとき）で`Bash(<scripts_dir>/agent-own-branch.sh merge-develop)`だけを**`:*`を付けない
完全一致**で返す。作業ツリー内の相対パスは改ざんできるため許可しない。`merge-develop`は担当
ブランチと担当Issue番号（`ISSUE_DECK_ISSUE_NUMBER`）を確かめて`origin/develop`を取り込み、競合
したら`git merge --abort`で元の状態へ戻して終了する（今までどおりの扱いに委ねる）。
`main`・`develop`への直接マージや`gh pr merge`は従来どおり許可しない。

#### 起動時に読むworktree外のファイルは`Read`規則で渡す（#2778）

`Read`が承認不要なのは作業ディレクトリの中だけで、**外のファイルは`Read`でも1件ずつ承認を
求められる。** キックオフ文面は「あなたへの指示は`<worktree親>/.prompts/issue-<番号>.md`にあります」
という1文なので、セッションを開いた直後に必ず「Readが次へのアクセスを要求しています」が出て、
無人に近い起動ではそこで止まっていた。

そこで`run-issue-session.sh`は、worktreeの外にあってセッションが読むファイルの絶対パスを
`agent_allowed_tools`へ渡し、`Read`規則として足す。渡すのは次の2つで、性質が違う。

- **指示ファイル**（`.prompts/issue-<番号>.md`）— 起動直後に必ず読む。承認プロンプトが実際に
  出ていたのはこちら
- **開発サーバーのログ**（`.dev-servers/issue-<番号>.log`）— 繋がらないときだけ見る。場所が載る
  だけで読めという指示は無いので、ついでに許可しておくもの。開発サーバーを使わない起動
  （ポート`0`の手作業セッション）では渡さない

**許可されるのは渡した絶対パスだけで、`.prompts`ディレクトリごとは開かない**（他Issueの
指示ファイルは従来どおり承認が要る）。`--add-dir`で`.prompts`を渡す案は、そこが書き込み可能に
なり他Issueの指示ファイルまで触れるので採っていない。規則にできるのは**絶対パスで、空白・
カンマ・`*`を含まないもの**だけ（置き場所は`ISSUE_DECK_WORKTREE_BASE`などで差し替えられるため
素通しにしない）。`--allowedTools`は "Comma or space-separated list"（`claude --help`）なので、
空白やカンマを含むパスをそのまま足すと1つの規則が2つに割れる。

**絶対パスはスラッシュ2つで始める。** 1つだけだと設定ファイルからの相対として扱われ、規則が
当たらない。`claude -p`でworktree外のファイルを読ませて確かめた結果が次のとおり
（`--permission-mode default`は規則に無いものが即座に承認待ちになるため、規則の当たり判定だけを
見るのに使う）。

| 渡した規則 | 権限モード | 結果 |
|---|---|---|
| `Read(//home/guchi/apps/issue-deck-worktrees/.prompts/issue-2778.md)` | `default` | 読めた（規則が当たっている） |
| `Read(/home/guchi/apps/issue-deck-worktrees/.prompts/issue-2778.md)` | `default` | 承認待ちで停止（スラッシュ1つでは当たらない） |
| 規則なし | `default` | 承認待ちで停止（規則の効果であることの対照） |
| `Read(//…/issue-2778.md)` | `auto` | 読めた |
| 規則なし | `auto` | 承認待ちで停止（**実際に報告された症状はこれ**） |

最後の2行が示すとおり、**`auto`のままでも規則があれば通り、無ければ止まる。** worktree外の
`Read`はクラシファイアのブレではなく毎回承認が要るので、#2762の`Bash`側より確実に効く。

#### 添付画像の保存先はディレクトリごと渡す（#3039）

#2967で画像の配信に認証が要るようになり、ローカルセッションは`fetch-issue-images.sh`で画像を
`/tmp/issue-deck-images/`へ落としてから`Read`で開く形に変わった。**ここもworktreeの外なので、
画像を開くたびに承認待ちになっていた。** 「今日はReadの許可を頻繁に求められる」という報告
（#3039）を、会話転記の`tool_use`→`tool_result`の時間差（ファイル系ツールは通常1秒未満）で
追うと、9/17〜18に承認待ちになった`Read`はほぼ全件がこの画像で、実装・横断質問のどちらの
セッションでも、issue-deck以外のリポジトリでも起きていた。権限モードは全ターン`auto`のまま
（`permission-mode`レコード）で、設定ファイルも変わっていなかった。

画像のファイル名は起動時に決まらないため、ここだけ**末尾`/`付きのディレクトリとして渡し、
`Read(//tmp/issue-deck-images/**)`にする**（`--permission-mode default`で、規則ありなら読め、
無ければ拒否されることを確かめた）。スクリプトの既定の保存先は`TMPDIR`で変わるので、
`run-issue-session.sh`が`ISSUE_DECK_IMAGE_DIR`をセッションの環境へ明示し、規則と保存先を
同じ値に揃えている。ルート（`/`）を渡しても規則にはしない。無人実行（Actions）は
`--out /tmp/issue-images`で別の場所へ落としており、この規則の対象外。

**承認が増えたと報告されたら、まず転記の時間差を見る。** 承認プロンプトそのものは転記に
記録されないが、承認を待った呼び出しは`tool_result`が数十秒〜数十分遅れて返るので、
遅れた呼び出しの対象パスを並べれば、どこへのアクセスが承認を求めているかが分かる。

禁止側は`src/lib/agent-allowed-tools.test.ts`が固定している。**足したことに気付かないまま
規則が増えていくのがいちばん危ない**ので、書き込み系のコマンドを通す規則が入るとテストが落ちる。

**効くのは静的解析できる形のコマンドだけ**（#2017で実測）。規則の当たり判定だけを見るため、
クラシファイアを外した`--permission-mode default`（規則に無いものは即座に承認待ち）で
3通りを試した結果が次のとおり。

| コマンド | 結果 |
|---|---|
| `gh issue create --repo … --title "…" --body "line1"` | 実行された（規則が当たっている） |
| `gh issue create --repo … --body "$(printf %s line2)"` | 拒否。`Contains shell syntax (string) that cannot be statically analyzed` |
| `gh --version`（規則に無い） | 承認待ちで停止（規則の効果であることの対照） |

つまり**コマンド置換（`$(...)`）を含む起票は許可規則の対象外**で、`gh`が起動すらしない。回答
コメントの投稿は`--body "$(cat <<'EOF' … EOF)"`の形を指示しているため、そのまま起票にも使うと
ここで落ちる。質問応答のプロンプト（[.github/prompts/question.md](../../.github/prompts/question.md)。
横断質問のプロンプトは#5051で撤去）には、**起票の`--body`は複数行のままそのまま渡す**と書いてある。

- **書き込み系のghは許可しない。** `gh issue edit`・`gh issue close`は質問セッションの禁止事項であり、
  進捗の付け替えはそもそも`gh issue edit`では動かない（Project Statusが正）
- **質問セッションだけに絞らない。** 実装セッションも`71.manual-step`の起票で同じコマンドを使う
  （#1486・#2009）。同じ理由の許可を経路ごとに書き分けると、拒否されたときに原因を探し直すことになる
- 暴発の歯止め（`70.needs-decision`を付ける・1回に目安3件まで・起票しても実装しない）は
  プロンプト側にある（#735・#1528）
- `--allowedTools`は許可の**追加**で、挙げていないツールを禁止するものではない。禁止は
  `--disallowedTools`が持つ（基本セットの`Bash(pkill:*)`など。かつては横断質問セッションの`Edit,Write,NotebookEdit`も）
- GitHub Actionsの無人実行にはクラシファイアが無く、`--allowedTools`に
  `Bash(gh issue create:*)`が既に入っている（[dispatch.md](dispatch.md)「無人実行時の権限モード」）

## タブは非対話シェルで始まる（nvmが読まれない）

`wt.exe` → `wsl.exe -d <ディストロ> -- bash -lc` で開くタブは**非対話シェル**で、Ubuntuの
`~/.bashrc` は冒頭で非対話シェルを弾く。

```sh
# If not running interactively, don't do anything
case $- in
    *i*) ;;
      *) return;;
esac
```

nvmの設定は`~/.bashrc`のこれより後ろにあるため読まれない。結果、タブの中では
**システムのnodeしか見えず、nvm管理下のnodeとpnpmがPATHに乗らない**（#1085で実際に踏み、
`pnpm: command not found`で終了コード127になった）。

| | 通常のWSLターミナル | タブ（`bash -lc`） |
| --- | --- | --- |
| node | v24.18.0（nvm） | v20.20.2（システム） |
| pnpm | あり | **無し** |
| claude | あり | あり（`~/.local/bin`。nvmと無関係） |

`claude`は見つかるので`start-issue.sh`冒頭のコマンド存在チェックを通過してしまい、
worktreeを作ったあとで落ちていた。

`start-local-session.sh`が、`pnpm`が見つからない場合に`nvm.sh`を明示的に読み込む。
`nvm.sh`は`set -u`下で未定義変数を参照し`set -e`とも相性が悪いため、読み込みの前後で
`set +eu`／`set -eu`を挟んでいる。あわせて`start-issue.sh`の冒頭で`pnpm`の存在も確認する
（`gh`・`claude`と同じ位置。worktreeを作ってから落ちると中途半端な状態が残るため）。

この問題は**ワンクリック経路に固有**で、`start-issue.sh`を普通のWSLターミナルから叩く
従来の経路では対話シェルなので出ない。作ったことで初めて表に出た類のもの。

## ワンクリック起動ではLANアクセス設定を行わない

`start-issue.sh`を素で叩くと`setup-lan-access.sh`（Windows側のポートフォワーディングと
ファイアウォール規則）が走り、**UACダイアログが出る**。ところがwt.exeで開いたタブでは、
UACを承認して中の処理が成功しても`Start-Process -Verb RunAs -Wait`が待ちから戻らず、
**タブが固まる**（#1076で実際に踏んだ。portproxyとファイアウォール規則は作成済みなのに
画面は無反応、という判断のつかない状態になる）。

そのためワンクリック経路では行わない。`start-local-session.sh`が
`ISSUE_DECK_SKIP_LAN_SETUP=1`を設定し、`start-issue.sh`と`dev.sh`がそれを見てスキップする。
LAN内の別端末（スマホ等）から見たくなったら、そのworktreeで
`scripts/setup-lan-access.sh <ポート>`を直接実行する。

コマンドライン引数ではなく環境変数で渡しているのは、この指定を解釈しない他リポジトリの
`start-issue.sh`へ渡っても無害にするため（未知のフラグはissue番号として扱われて失敗する）。

`start-issue.sh`だけでなく`dev.sh`も見る必要がある点に注意（#1094）。`setup-lan-access.sh`の
呼び出し口は2つあり、#1076で`start-issue.sh`側だけを外した結果、まったく同じ症状が
`pnpm dev` → `dev.sh`側に残っていた。呼び出し経路は次のとおりで、`pnpm dev`は
`run-issue-session.sh`の子プロセスなので`export`した環境変数がそのまま届く。

```text
start-local-session.sh（ISSUE_DECK_SKIP_LAN_SETUP=1 を export）
  → start-issue.sh          ← 見てスキップする
    → run-issue-session.sh
      → pnpm dev → dev.sh   ← 見てスキップする
```

`pnpm dev`を普通のターミナルから叩く従来の使い方（環境変数なし）では、これまでどおり
LANアクセス設定が走る。

**WSL以外の環境では環境変数によらずスキップする**（#1178）。`powershell.exe`が無い環境には
Windows側のポートフォワーディングという概念自体が無いため。前述の
[Tailscale経由でスマホから画面を見る](#tailscale経由でスマホから画面を見る)を参照。

### 止まる正体はUAC待ちではなくSIGTTIN

「UAC待ちから戻らない」ように見えるが、#1094の調査で実際の機構が分かった。**バックグラウンドの
プロセスグループが端末から読もうとして`SIGTTIN`で停止している。**

`run-issue-session.sh`は`pnpm dev`をバックグラウンドジョブとして起動する。`set -m`があるため
これは独立したプロセスグループになり、端末のフォアグラウンドプロセスグループは`claude`のままになる。
出力は`.dev-servers/issue-<n>.log`へ逃がしてあるが、**stdinは端末のまま**だった。この状態で
`setup-lan-access.sh`が起動する`powershell.exe`（WSL interop）が端末を読もうとすると、
カーネルがプロセスグループ全体に`SIGTTIN`を送って停止させる。誰も`SIGCONT`しないので永久に止まる。

止まっているプロセスは`ps`の`STAT`列が`T`（`wchan`は`do_signal_stop`）になる。**`S`ではなく`T`
なら、待っているのではなく止められている。**UACダイアログを承認しても動かないのはこのため。

普通のWSLターミナルから`pnpm dev`を叩く場合はフォアグラウンドプロセスグループなので端末を
読んでよく、停止しない。**ワンクリック経路に固有**なのはこれが理由。

対策は3層になっている。

1. **`ISSUE_DECK_SKIP_LAN_SETUP=1`**（上記）。ワンクリック経路ではそもそも呼ばない
2. **`run-issue-session.sh`が`pnpm dev </dev/null`で起動する**。stdinが端末でなければ
   `SIGTTIN`は原理的に発生しない。devサーバー配下のあらゆる子プロセスに効く
3. **`setup-lan-access.sh`のUAC待ちに`timeout`（既定60秒）**。`ISSUE_DECK_LAN_SETUP_TIMEOUT`で
   変更でき`0`で無制限。打ち切り・失敗のいずれも終了コード1を返し、呼び出し元は警告を出して
   先へ進む（devサーバーの起動は止めない）

3が`SIGTTIN`停止にも効くのは、`timeout`が子を**別のプロセスグループ**に置くため。停止するのは
子だけで`timeout`自身は生き残り、時間になれば落とせる。停止中のプロセスには`SIGTERM`が届かない
ので`--kill-after`を併用している（GNU timeoutはシグナル送出後に`SIGCONT`も送る）。

## VSCodeのタブから始める（`/issue <番号>`）

上のワンクリック起動はWindows Terminalの**タブ**を開くため、同時に見えるのは1つだけになる。
VSCodeのClaude Codeタブを横に並べて複数Issueを並行で進める使い方（1ウィンドウ・Nタブ）には、
`.claude/commands/issue.md` のスラッシュコマンドを使う。

```text
VSCodeでClaude Codeのタブを開く（Claude Code: Open in New Tab）
  ↓
/issue 1049
  ↓
worktree準備・ラベル付与（scripts/start-issue.sh --prepare-only）→ プロンプト適用
```

`--prepare-only`はworktree・ブランチ・`.env.local`・ポート採番・`pnpm install`・起動用
プロンプトの生成までを行い、**開発サーバーもClaude Codeも起動せずに終了する**。既に
セッションの中にいるので、さらに`claude`を起動しても意味がないため。LANアクセス設定
（Windowsの管理者権限＝UACダイアログが出る）も、開発サーバーを立てない以上は不要なので
スキップする。

worktreeが既にある場合は作り直さず再利用する（この挙動は`start-issue.sh`自体が持つため、
画面のボタンから起動したときも同じ。前述の「2回目以降は再開になる」を参照）。

### worktreeを編集できるようにする

Claude Codeタブのカレントディレクトリは、VSCodeで開いているフォルダ（＝本体チェックアウト）
になる。worktreeはその外にあるため、**そのままではEdit/Writeが通らない**。

その場限りで通すなら、セッション内で一度だけ実行する。

```text
/add-dir ~/apps/issue-deck-worktrees/issue-1049
```

毎回不要にするなら、**本体チェックアウト**の`.claude/settings.local.json`（ローカル専用。
gitで無視される）に追記する。Claudeタブのカレントディレクトリは本体チェックアウトなので、
worktree側ではなくこちらに書く。

```json
{
  "permissions": {
    "additionalDirectories": ["/tmp", "/home/<ユーザー名>/apps/issue-deck-worktrees"]
  }
}
```

パスは絶対パスで書く。このファイルはコミットされないマシン固有の設定なので、`~`の展開に
依存させる必要がない。既存の`additionalDirectories`がある場合は**上書きせず追記する**
（`/tmp`等が消えると別の場所で権限エラーになる）。

**コミット対象の`.claude/settings.json`には書かない。** そちらはGitHub Actions上の無人実行でも
読まれるため、Actions側に存在しないパスを持ち込むことになる。

### なぜ本体チェックアウトで作業しないか

タブを複数開くと、全タブのカレントディレクトリが同じ本体チェックアウトになる。そこで
`git switch`すると**他タブのセッションの作業ツリーごと切り替わる**。実際、このIssueの作業中に
本体が`issue-1049`から`issue-834`へ切り替わり、未コミットの変更が別Issueのセッション側へ
持ち越される事故が起きた。`/issue`が必ずworktreeへ寄せるのはこのため。

### Claude Code純正のworktree機能を使わない理由

Claude Codeには`claude -w/--worktree`とVSCode拡張の`Claude Code: Create Worktree`があるが、
このリポジトリでは採用していない。実測（2026-08-11、CLI 2.1.220 / 拡張 2.1.227）での差分は次のとおり。

| 項目 | 純正worktree | issue-deckの規約 | |
|---|---|---|---|
| 作成先 | `<repo>/.claude/worktrees/<name>` | `~/apps/issue-deck-worktrees/<name>` | リポジトリ内部に入る |
| ブランチ名 | `worktree-<name>` 固定 | `issue-<番号>` | **衝突** |
| 分岐元 | `origin/HEAD`（このリポジトリでは`develop`） | `develop` | 一致 |
| gitignore | 追加されない（`?? .claude/`が出る） | — | 除外設定が要る |

**ブランチ名が決定的**で、`worktree-issue-1049`のような名前になる。`issue-<番号>`の命名規約を
前提にした`issue-labels.yml`等の自動化（[labels.md](labels.md)）が対象外と判定して空振りする。
設定スキーマに`branchPrefix`・`branchName`にあたる項目は無く、コード上も`worktree-${name}`の
ハードコードのため、設定で回避できない。

一方`worktree.symlinkDirectories`で`node_modules`をメインリポジトリから共有できる点は純正が
優れており、`--prepare-only`が毎回`pnpm install`する現状より速い。命名の制約が外れたら再検討する。

## マージ済みIssueで再開したときの扱い

再開できるようにしたことで、**マージ済みのIssueでボタンを押すと古いworktreeがそのまま
再利用される**という副作用が出た（#1100）。以前は「既に存在します」で止まっていたぶん、
黙って進む方がかえって気づきにくい。マージ済みブランチは`develop`から分岐し直されておらず、
以降のdevelopの変更を含まないまま作業を始めることになる。

そのため`start-issue.sh`は再開時に`gh pr list --head issue-<番号> --state merged`を見て、
マージ済みPRがあれば警告する。そのうえで**消しても失われないと確認できたときだけ**、
作り直すかどうかを尋ねる。

| 状態 | 挙動 |
| --- | --- |
| マージ済みPRが無い | 何も表示せず再利用（通常の再開） |
| マージ済み・クリーン・端末あり | 警告し、`[Y/n]`で作り直すか尋ねる（既定は作り直す） |
| マージ済み・クリーン・端末なし（`--prepare-only`等） | 警告して再利用。`--recreate`の案内を出す |
| マージ済みだが未コミットの変更・未pushのコミット・稼働中のセッションがある | 警告して再利用（消すと失われるため作り直さない） |

`--recreate`を付けると尋ねずに作り直し、`--no-recreate`を付けると尋ねずに再利用する。
`--recreate`を指定しても、消すと失われるものが残っている場合は作り直さずエラーで止まる。

作り直しはworktreeとローカルブランチを削除してから、通常の新規作成経路（最新の`develop`から
`git worktree add -b`）へ合流する。判定に使う「消してよいか」のロジックは
`scripts/lib/worktree-status.sh`に置き、掃除コマンドと共有している。**片方だけを緩めない。**

## 溜まったworktreeを掃除する

worktreeは1つあたり`node_modules`込みで1GB前後あり、`.next`（ビルド成果物）を加えると
最大1.7GBまで膨らむ。放置するとディスクを食い、`git worktree list`も読みにくくなる。

**サブPCではpollerが1時間ごとに`cleanup-worktrees.sh --all-repos --yes`を呼ぶ**（#1716・#2123。
間隔は`WORKTREE_CLEANUP_INTERVAL_MINUTES`・**0で無効**）。以前は実行の起点がどこにも無く、3日で
181本・38GBまで溜まってルートFSが77%に達した。起点を置いたあとも範囲がissue-deckだけだったため、
今度は他リポジトリのworktreeが166本中153本まで溜まってルートFSが91%に達した（#2123）。設計と
安全弁（準備中のworktreeを消さない`--min-age-minutes`、残すworktreeの`.next`削除、全リポジトリを
回す`--all-repos`）は[branching.md](branching.md)の「掃除を回す起点」を参照。

**掃除の対象はissue-deckだけではない**（#2123）。引数を付けなければ従来どおりissue-deckの
`~/apps/issue-deck-worktrees`だけを見る。他リポジトリは`--repo <owner/repo>`、全部まとめてなら
`--all-repos`。

手元で回すときは次のとおり。

```bash
bash ~/apps/issue-deck/scripts/cleanup-worktrees.sh --dry-run   # issue-deckの判定だけ見る
bash ~/apps/issue-deck/scripts/cleanup-worktrees.sh             # 一覧を出して確認してから削除
bash ~/apps/issue-deck/scripts/cleanup-worktrees.sh --all-repos --dry-run  # 全リポジトリの判定を見る
bash ~/apps/issue-deck/scripts/cleanup-worktrees.sh --repo guchi-apps/myroom  # 1リポジトリだけ掃除する
bash ~/apps/issue-deck/scripts/cleanup-worktrees.sh --dry-run --size  # ディスク使用量も測る（遅い）
bash ~/apps/issue-deck/scripts/cleanup-worktrees.sh --issue 123 --force  # 残ったものを1件だけ強制削除
bash ~/apps/issue-deck/scripts/cleanup-worktrees.sh --min-age-minutes 0  # 直前に作ったworktreeも対象にする
```

走査中は`走査中 N/M`が出る。169件で20秒ほどかかり、`--size`を付けるとさらに40秒ほど増える（#1680）。
`--all-repos`は19リポジトリ・166本で42秒（`--dry-run`の実測）。

PRがマージ・クローズから24時間経ったworktreeは、PRに含まれるコミット（squashマージの元コミット）と
lockfile・`.artifacts/`だけの変更が残っていても削除対象になる（#6392。条件は[branching.md](branching.md)
の「ブランチ・worktree運用」）。一覧には「PR #123 マージ済み・24時間経過（…を無視）」と出る。

「残すworktree」の各行には**どうすれば消せるか**が1行で出る（#1192）。未コミットの変更や未pushの
コミットが残っているものは`--issue <番号> --force`で消せる（何が失われるかを表示してから消す）。
セッションが動いているものは`--force`でも消さないので、先にセッションを終える。

対象・オプション・削除するものの範囲は[branching.md](branching.md)の「ブランチ・worktree運用」を参照。

## 未対応（このIssueの範囲外）

- 受け口スクリプトの**陳腐化の検知**（別Issue）。画面側は「登録コマンドをコピーした版」を控えて
  人が照合できるようにするところまでで、実際にインストールされている版はブラウザからは見えない。
