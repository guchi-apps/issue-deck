# ローカルセッションの起動（クイックスタート）

対象リポジトリのworktreeを作り、開発サーバーを立て、Claude Codeセッションを起こすまでの仕組み
（#1049）。**起動元はサブPC（`subpc-dispatch-poller.sh`）と、手元のターミナルの2つ。**

索引: [Issueごとの複数Claude Codeエージェント運用 設計](../multi-agent-workflow.md)

> **画面の「このPC」（`issuedeck://`によるワンクリック起動）は#1263で廃止した。** 手元で作業する
> ときはVS Codeを自分で開いているので、必要なのはセッションを丸ごと立てることではなく、開いて
> いるセッションへ貼れる文面だった。現在の出口は「実装を開始」ダイアログの実行先に並ぶ
> **「実装プロンプトをコピー」**と**「起動コマンドをコピー」**。詳細は後述の
> [「このPC」を廃止した経緯](#このpcを廃止した経緯1263)。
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

## 手元で作業するときの出口

「実装を開始」ダイアログの実行先に2つ並ぶ（`src/components/dashboard/start-implementation-dialog.tsx`）。

| 選択肢 | 渡すもの | 貼る先 |
|---|---|---|
| **実装プロンプトをコピー** | サブPCのランチャーが渡すのと同じ文面（Issue本文・コメント・ラベルに応じた指示） | 既に開いているClaude Codeセッション |
| **起動コマンドをコピー** | `~/apps/issue-deck/scripts/start-local-session.sh <owner> <repo> <番号>` | ターミナル（worktree作成から起動まで行う） |

**プロンプトのコピーでは、画面側が`11.local`の付与と進捗（Project Status）の報告を行う。**
貼り付け先のセッションを起こすのは人間でランチャーを通らないため、ここでやらないと無人実行と
二重に走りうるうえ盤面も動かない。**起動コマンドのコピーでは行わない**（そちらは
`start-local-session.sh`が同じことをする）。

文面の正は`scripts/prompts/generic-implementation-agent.md`で、
`scripts/generate-prompt-templates.mjs`がTSへ書き出したものを画面が読む。デプロイの成果物に
`scripts/prompts/`が入っていないため生成物をコミットして運び、ずれていないことは
`src/lib/prompts/templates.test.ts`が検証する。**文面を2か所に分けると必ず片方が古くなる。**
`scripts/prompts/generic-implementation-agent.md`を編集したら、コミット前に
`node scripts/generate-prompt-templates.mjs`を実行して生成物も一緒にコミットする
（忘れると`pnpm test:unit`がこのテストで落ちる）。

**貼った文面は毎回使う指示だけで、手作業Issueの起票手順などは別ファイル**
（`scripts/prompts/generic-implementation-agent-reference.md`。#3023）にある。文面の
「必要になったら読むもの」に、サブPCの`~/apps/issue-deck/scripts/prompts/`の絶対パスと、
そのファイルが無いPC（メインPCなど）で読む`gh api`のコマンドが書いてある。

起動コマンドのコピーは、**対象リポジトリがローカル起動プロトコルに適合しているときだけ**出す
（貼った先で受け口が止まるだけの選択肢を並べないため）。スマホの画面では出さない（貼る先が無い）。

## 対象リポジトリを増やす

`scripts/start-local-session.sh`が`owner/repo`→ローカルのチェックアウト先を解決する。
既定で解決できるのは`guchi-apps/issue-deck`のみ。他リポジトリは対応表に追記する。

```text
# ~/.config/issue-deck/local-repos.conf
guchi-apps/shopping-list  /home/guchi/apps/shopping-list
```

最初の空白までをリポジトリ名、残りをパスとして扱うので、**パスに空白を含んでもよい**。
行末のCRLFと余分な空白も落とす（Windows側のエディタで編集されうるため）。
ローカルのフォルダ名はリポジトリ名と一致していなくてよい。サンプルは
[scripts/local-repos.conf.example](../../scripts/local-repos.conf.example)。

**「起動コマンドをコピー」経由の起動は、対応表に書いただけでは動かない。** 対象リポジトリが
後述の「ローカル起動プロトコル」に適合している必要がある。

**サブPCからの起動には適合が要らない**（#1224）。マーカー行を持たないリポジトリは、issue-deck側の
汎用ランチャー（`scripts/generic-start-issue.sh`）が起こす。対象リポジトリを増やす手順は
[generic-launcher.md](generic-launcher.md)「対象リポジトリを増やす」を参照。

## ローカル起動プロトコル v2

受け口（`scripts/start-local-session.sh`）は、対象リポジトリの`scripts/start-issue.sh`を呼ぶ形で
成り立っている。実体がリポジトリごとにあるため、**ファイルがあっても約束を守っているとは限らない**。

実際に踏んだ例: shopping-listは`scripts/start-issue.sh`を持っているが`ISSUE_DECK_SKIP_LAN_SETUP`を
解釈しないため、起動すると待ちから戻らず**無言で固まる**。「ファイルの存在」だけを条件にすると、
この最悪ケースを通してしまう。

そこで各リポジトリの`scripts/start-issue.sh`の冒頭に**マーカー行**を宣言させ、これを対応可否の
**単一の真実**として扱う（#1073）。

```bash
#!/usr/bin/env bash
# issue-deck-local-session: v2
```

受け口（`scripts/start-local-session.sh`）・画面・検査スクリプトの3か所がこの行を見る。
ワークフロー側が`uses: ...@workflows/v6`という参照そのものをバージョン記録にしているのと同じ発想で、
bashには`uses:`が無いため実体はコピーせざるを得ないが、**どの契約に従っているかの宣言だけは
機械可読にできる**。

### 約束の内容

| # | 約束 | 版 | 機械検査 |
| --- | --- | --- | --- |
| 1 | `bash scripts/start-issue.sh <番号>`の1引数で、**そのターミナルのフォアグラウンドで**セッションを開始する（新しいタブ・ウィンドウを開かない。tmuxセッションを作ってその場でアタッチするのは可） | v1 | できない |
| 2 | `ISSUE_DECK_SKIP_LAN_SETUP`が`0`以外なら、UACを伴う処理（`setup-lan-access.sh`）を行わない | v1 | できる |
| 3 | worktreeが既にあり`issue-<番号>`ブランチなら、作り直さず再利用する | v1 | できない |
| 4 | `ISSUE_DECK_DEV_PORT_BASE`が渡されたら開発サーバーのポートのベース値に使う | v1 | できる |
| 5 | 上記を満たしたうえでマーカー行を宣言する | v1 | できる |
| 6 | tmuxがあれば**tmuxの新しいセッション**を出口にする（セッション名は`<リポジトリ名>-issue-<番号>`。Windows Terminalのタブを開く出口は持たない） | v2 | 部分的（`tmux`の使用有無まで） |
| 7 | `ISSUE_DECK_DEV_PORT_BASE`が渡されない経路でも、**自リポジトリのポート帯を既定値として使う** | v2 | できない |

**約束しないこと**: 依存インストール・開発サーバー起動・スクリーンショット対応の有無。これらは
技術スタックの違いで、リポジトリごとに要否が変わる（shopping-listは依存パッケージを持たない）。

約束1が要るのは、受け口が`exec`で自分自身を置き換えるため。ここで新しいタブを開くと元のタブが
即座に閉じる。約束4は、どのリポジトリがどのポート帯を使うかが**定義上どのリポジトリ単独でも
決められない**ため。実際、issue-deckとshopping-listが同じ`4000 + Issue番号`のまま衝突していた。
ベース値の表は受け口が持つ（後述の[開発サーバーのポート帯](#開発サーバーのポート帯はリポジトリごとに固定する)）。

v2で足した約束6・7は、Windows Terminalが無いマシン（サブPCのUbuntu Server・SSH越しの実行）でも
起動できるようにするためのもの（#1178）。詳細は後述の
[ヘッドレス（tmux）で起動する](#ヘッドレスtmuxで起動する)。

**版を上げてもv1のリポジトリは切り捨てない。** 受け口・画面は「宣言された版数が自分の扱える版数
以下か」だけを見る（`isSupportedLocalSessionContract`）。v1のままのリポジトリは、これまでどおり
そのリポジトリ自身が持つ出口で動く。

### 適合を確かめる

```bash
scripts/check-local-session-contract.sh          # issue-deck自身（CIでも同じものが動く）
scripts/check-local-session-contract.sh --all    # 対応表の全リポジトリ
```

`--all`はローカルのチェックアウトを読むため、手元にクローンしていないリポジトリは見られない。
検査できるのは「宣言があるか」「約束が要求する環境変数を解釈しているか」「v2以上を宣言した
リポジトリが`tmux`を使っているか」までで、実際の挙動（約束1・3・7）までは見ない。

**マーカー行が無いことは違反ではない**（#1224）。宣言していないリポジトリは`○`（汎用ランチャーで
起動する）と表示される。検査しているのは「宣言した以上は約束を守っているか」であって、
「宣言しているか」ではない。CIで検査するissue-deck自身だけは、自前の`start-issue.sh`で起動し
続けるため宣言を必須としている。

v2の検査は**v2以上を宣言しているリポジトリにだけ課す**。v1のままのリポジトリを違反扱いにすると、
受け口が受け入れる範囲と検査結果がずれる。

適合していないリポジトリでボタンを押すと、**受け口の段階で停止して足すべき1行を表示する**。
起動してから固まるより安全という判断。

### 他リポジトリへ移植するとき

> **原則として移植しない**（#1224）。サブPCからの起動は汎用ランチャーで足りる
> （[generic-launcher.md](generic-launcher.md)）。ここに残しているのは、そのリポジトリ自前の
> 起動処理をどうしても持たせたい場合の手順。**対象を1つ増やすたびに700行を複製して6箇所を
> 書き換える運用が割に合わない**というのが#1224の出発点だった。

`scripts/start-issue.sh`は骨格が共通で、書き換えが要るのは実質6点。

| # | 書き換える箇所 | 例 |
| --- | --- | --- |
| 1 | worktreeベースの環境変数名と既定ディレクトリ | `DAYSPAN_WORKTREE_BASE:-$HOME/apps/dayspan-worktrees` |
| 2 | 共有知識ディレクトリの環境変数名 | `DAYSPAN_SHARED_CONTEXT_DIR` |
| 3 | `gh issue view --repo <owner/repo>` | |
| 4 | 環境変数ファイルの名前と供給方法 | `.env.local`のコピー／`.env`のコピーor`op inject` |
| 5 | 依存インストールの有無と開発サーバーの起動方式 | `pnpm install`＋`run-issue-session.sh`／どちらも無し |
| 6 | プロンプト内のリポジトリ名と技術前提 | テスト・ビルドの有無、認証、スクリーンショット可否 |

ポートのベース値は約束4により受け口が渡すが、**既定値（受け口を通らない経路で使う値）だけは
移植時に自リポジトリの帯へ直す**（約束7。後述の
[開発サーバーのポート帯](#開発サーバーのポート帯はリポジトリごとに固定する)）。

そのままコピーで済むのは、事前バリデーション・worktreeの作成と再利用・sslip.ioの設定・
python3によるプロンプト生成ブロック全体・tmux出口（出口の判定・セッション名の組み立て・
`bash -lc`・`remain-on-exit`）・`claude --permission-mode "$PERMISSION_MODE"`の起動フラグ
（既定値の決め方は後述の[権限モードは環境変数で切り替える](#権限モードは環境変数で切り替える)）。

## ヘッドレス（tmux）で起動する

`start-issue.sh`の出口は元々Windows依存だった（複数Issue指定時の`wt.exe -w 0 new-tab`、タブ名の
書き換え、`setup-lan-access.sh`のUAC）。Windows Terminalが無いマシン（サブPCのUbuntu Server）
では、この出口が使えない。**出口をtmuxの新しいセッションに置き換え、`wt.exe`でタブを開く出口は
削除した**（#1178）。

これにより、外出先の端末からTailscale SSHでサブPCに入り、`start-issue.sh`を叩いて実装を始める
という使い方が成立する（#1176 Phase 1）。

**WSLでも同じtmux経路を使う。** Windows Terminalのタブを開く出口を残すと、同じことをする経路が
2つになり、片方でしか直らない不具合が生まれる。tmuxで代替できるうえ、ターミナル（タブ）を
閉じてもセッションが残るという利点もあるため、Windows依存のない側へ寄せた。

### 出口の決まり方

出口は**tmuxがあるかどうかだけ**で決まる。実行環境（WSLかLinuxか）は見ない。

```bash
scripts/start-issue.sh 1178             # tmuxがあればtmuxセッション
scripts/start-issue.sh --no-tmux 1178   # このターミナルで動かす（逃げ道）
```

| | 単一Issue | 複数Issue |
| --- | --- | --- |
| tmuxがある | 新しいtmuxセッション → そのままアタッチ | Issueごとに新しいtmuxセッション（アタッチはしない） |
| tmuxが無い（`--no-tmux`を含む） | このターミナルのフォアグラウンド | 準備だけ行い、手動実行コマンドを案内 |

`--no-tmux`はこのターミナルで動かしたいときの逃げ道。tmuxが無い環境では警告を出して自動的に
こちらへ落ちる。

tmuxの中から実行した場合は入れ子でアタッチできないため、作るところまでで止めて
`tmux switch-client -t <セッション名>`を案内する。

**ワンクリック起動（画面の「ローカルで開始」）もこの出口を通る。** Windows側のハンドラが
`wt.exe`でタブを開くところは変わらないが、そのタブの中では`start-issue.sh`がtmuxセッションを
作ってアタッチする。タブを閉じてもセッションは残る。

### セッション名

`<リポジトリ名>-issue-<番号>`（例: `issue-deck-issue-1178`）。端末のタイトル
（`<リポジトリ名> #<番号>`）と同じ内容だが、tmuxで使える文字だけに直している。`.`・`:`は`session:window.pane`の区切りとして
解釈されるためセッション名に使えず、空白と`#`は指定のたびにクォートが要る。

**リポジトリ名を含めるのが要点。** サブPCはissue-deck専用機ではなく、他リポジトリの作業セッションも
同じ`tmux ls`に並ぶ。ops-dashboardの各ホストのセクションにtmuxセッション一覧が出る
（guchi-apps/ops-dashboard#38）ため、**ここで付けた名前がそのまま画面に並ぶ**。
リポジトリ名が無いと、どのアプリの作業セッションかがダッシュボード側で判別できない。

セッションの中では、これまでどおり`claude --name "<リポジトリ名> #<番号>"`がウィンドウ名と
端末のタイトルを引き継ぐ。

### tmuxはログインシェルを経由しない（PATHが落ちる）

**実際に踏んだ**（#1177）。`tmux new-session -d -s <名前> <スクリプト>`で起動すると、`claude`が
見つからずセッションが即死する。tmuxはコマンドを既定シェルで直接実行し、ログインシェルとしては
起動しないため、`~/.profile`系が読まれず`~/.local/bin`がPATHに乗らない
（Ubuntu既定の`~/.bashrc`は非対話シェルを冒頭で`return`するので、そちらに書いても読まれない）。

そのため`bash -lc '<コマンド>'`を明示して起動する。起動スクリプトの先頭で
`export PATH="$HOME/.local/bin:$PATH"`を足す方法もあるが、`node`／`pnpm`／`claude`／`gh`／
`OP_SERVICE_ACCOUNT_TOKEN`がすべてログインシェル側で解決するため、個別にPATHを足すと将来
増えた変数を取りこぼす。

あわせて、`ISSUE_DECK_*`のうち起動時に効くものは`export`をコマンド文字列に埋めて渡している
（`build_env_prefix`）。tmuxのセッションはtmuxサーバー側の環境を引き継ぐため、呼び出し元の
`export`がそのまま届くとは限らない。同じ理由で`wt.exe`の経路（別の`wsl.exe`を起こす）にも効く。

### 失敗したペインを残す

tmuxは既定でコマンドの終了と同時にセッションを破棄するため、**エラーメッセージが一切残らない**
（#1177で原因究明にかなり手間取った）。起動後に`remain-on-exit`を設定して、異常終了時にペインを
残す。

```bash
tmux set-option -t "<セッション名>:" -w remain-on-exit failed
```

- `failed`はtmux 3.2以降。異常終了のときだけ残る。古いtmuxでは`unknown value`で失敗するので、
  常に残す`on`へ落とす
- これは**ウィンドウのオプション**なので、対象は`<セッション名>:`（そのセッションの現在の
  ウィンドウ）で指す。セッション指定で使う`=`接頭辞（`-t "=<名前>"`）は付かない。付けると
  `no such window`になる

**メインPCのWSLはtmux 3.0a**で、`on`へ落ちる側を通る。この環境では**正常終了でもセッションが
残る**（`tmux ls`に終了済みのものが並ぶ）。次に同じIssueで起動したときに後述の分岐が畳んで
作り直すため起動できなくなることはないが、気になる場合は`tmux kill-session -t <名前>`で消す。

### 同名セッションが既にあるときは作らない

worktreeの再利用（前述の「2回目以降は再開になる」）と同じ考え方で、同名のtmuxセッションが
動いていれば新しくは起動せず、アタッチの案内だけを出す。同じIssueのセッションが二重に立つと、
どちらのdevサーバーが生きているのか分からなくなる。

**ただし`remain-on-exit`で残った「死んだペインだけのセッション」は例外。** これは動いている
セッションではなく前回の終了の痕跡なので、最後の出力を15行だけ表示してから畳み、作り直す。
残したままにすると、再実行しても「既に動いています」で止まって**二度と起動できなくなる**。

| セッションの状態 | 挙動 |
| --- | --- |
| 無い | 新規作成 |
| 生きているペインがある | 作らずアタッチの案内だけ出す |
| 全ペインが死んでいる（前回の終了の痕跡） | 最後の出力を表示 → 畳んで作り直す |

「異常終了した」と断定せず「終了したまま残っていました」と表示するのは、tmux 3.2未満では
正常終了でも残るため。終了コードは表示する最後の出力（`Pane is dead (status N)`）から読める。

### 並行本数の目安

**Ryzen 5 PRO 4650G（6C/12T）での実測**（guchi-apps/subpc#19・#1812）は**常用3本・上限3本**。
3本並行の同時ビルドでピーク8.36GiB・swap 0、`next build`は1本あたり39.0秒（1本だけなら21.2秒）。
4本目はピーク10.61GiBでswapへ3.0GiB落ち、85.6秒（2.2倍）まで伸びる。

**律速はCPUではなくメモリ（13Gi）に入れ替わった。** CPUの合計使用率は3本でも753%で、12スレッド
（1200%）に対してまだ余裕がある。載せ替え前（Athlon 200GE 2C/4T）は上限3本・常用2本で、
`next build`が35.7秒→88秒（2.5倍）に伸びるCPU律速がその理由だった（#1177）。載せ替え後は3本でも
39.0秒に収まるため、常用を2本に落とす理由が無くなった。

> **`pnpm dev`常駐と同時ビルドだけを測った値。** Claude Codeのセッションぶん（1本あたり
> 0.28〜0.60GiB）は別に乗る。上の3本の計測時は他に7〜10本のセッションが動いた状態でswap 0だった。

`start-issue.sh`自体は本数を制限しない（手で叩く分には数えられる）。上限の設定値としての実装は、
画面からディスパッチする側（#1179・#1176 Phase 2）が持つ。

## 開発サーバーのポート帯はリポジトリごとに固定する

開発サーバーのポートは`ベース値 + Issue番号`を**帯の中で折り返した値**（#2478）。ベース値と帯の幅は
リポジトリごとに固定する。

一覧は[scripts/local-repo-ports.conf](../../scripts/local-repo-ports.conf)が持つ。どのリポジトリが
どの帯を使うかは**定義上どのリポジトリ単独では決められない**ため、全リポジトリを知る唯一の場所
（issue-deck側）に置いている（#1073）。元は受け口（`scripts/start-local-session.sh`）の`case`文
だったが、対象リポジトリが増えたので設定ファイルへ移した（#1224）。

読み込み順は「環境変数`ISSUE_DECK_LOCAL_REPO_PORTS_CONFIG` → 受け口と同じディレクトリ →
`~/.config/issue-deck/local-repo-ports.conf`」。**複製先（`~/.local/share/issue-deck/`）へは
登録スクリプトが配る。** 配られていなくても各リポジトリの既定値（約束7）に落ちるだけなので、
起動自体は妨げない。

`issue-deck`は#1224の時点で4000帯（1000ぶん）に収まらなくなっていたため、4000〜5999の2000ぶんを
占める。対応表の3列目（帯の幅・#2478）がその宣言で、省略した行は原則の1000になる。5000帯にいた
`shopping-list`は、この重なりを解消するため7000へ移した（#1224）。

受け口は対応表から引いたベース値を`ISSUE_DECK_DEV_PORT_BASE`で、帯の幅を`ISSUE_DECK_DEV_PORT_WIDTH`で
渡す。幅は3列目がある行だけ渡り、渡らなければ原則の1000に落ちる（契約の約束4はベース値のままで、
版数は上げていない。幅を解釈しないリポジトリでも原則の幅で動く）。

**契約適合のリポジトリでは、`start-issue.sh`側の既定値も同じ値に揃える**（約束7。#1178）。
ターミナル直叩き・tmux経路は受け口を通らずベース値が渡ってこないため、既定値が帯とずれていると
**同じIssueでも起動経路によって別のポートになる**。複数リポジトリのセッションが常駐するサブPCでは、
そのずれがそのまま他リポジトリの帯との衝突になる。

汎用ランチャー（#1224）で起動するリポジトリでは、そもそも`start-issue.sh`を通らないため
**対応表の値が唯一の帯**になる。

### 帯の幅を超えたIssue番号は帯の中で折り返す（#2478）

**Issue番号は単調増加するので、素朴に足すと必ずいつか帯の幅を超え、隣のリポジトリの帯へ食い込む。**
実際にissue-deckの`4000 + 2470 = 6470`が`dayspan`の6000帯へ入り、`dayspan #470`と同じポートに
なっていた。両方のセッションを同時に起こすと後から起こしたほうが`EADDRINUSE`になる。以前は
「帯の幅を超えたら帯を割り直す」運用だったが、**超えたことを検知する仕組みが無かった**ため気付かれ
ないまま食い込んでいた。

そこで採番を帯の中で折り返す。

```
オフセット = (Issue番号 - 1) mod (帯の幅 - 1) + 1     ポート = ベース値 + オフセット
```

- **`- 1`が入るのは`ベース値 + 0`を確認環境が使うから**（後述の「developの状態を確認環境で見る」）。
  オフセットは1〜(幅 - 1)を巡回する
- **帯の幅より小さいIssue番号ではこれまでと同じ**（`ベース値 + Issue番号`に一致する）。issue-deckの
  #1999までと、他リポジトリの現在のIssueはポートが変わらない
- **折り返した先は同じ帯の古いIssueのポートと重なる**（issue-deckなら1999番違い。1日あたり約48件の
  ペースなので約42日ぶん離れたIssue）。重なった2つが同時に起動していなければ実害は無く、同時に
  起きた場合は`dev_server_wait_for_port`（#2464）が検出して`dev_server_port_owner_worktrees`
  （#2470）が相手のworktreeを名指しする
- **帯の割り直しは要らなくなった。** 代わりに守るべきは「対応表の帯が重なっていないこと」だけで、
  `local-port-bands.test.ts`が実物の対応表に対して`findOverlappingLocalPortBands`で確かめ、
  あわせて各帯のポートが帯からはみ出さないことをシェルの`dev_server_port_for_issue`で確かめる
- 起動時に折り返しが起きたIssueには、`dev_server_port_note`が理由を1行で出す
  （「Issue番号 2478 は帯の幅（2000）を超えるため、帯（4000〜5999）の中で折り返して 4479 を使います」）

### エフェメラルポート範囲（32768〜60999）へは帯を払い出さない（#2478・#2487）

サブPCの`net.ipv4.ip_local_port_range`は`32768 60999`。**この範囲は外向きの接続が一時的に使う
（エフェメラルポート）ので、開発サーバーのような長時間の待ち受けを置くと、たまたま同じ番号が
使われていたときだけ`EADDRINUSE`になる。** 再現しづらい形で表面化するため、帯はこの範囲に
1ポートも掛けない。

```bash
cat /proc/sys/net/ipv4/ip_local_port_range   # 32768	60999
```

払い出し（[`lib/new-app/local-port-bands.ts`](../../src/lib/new-app/local-port-bands.ts)の
`chooseNextLocalPortBase`）はこの範囲に掛かるベース値を飛ばす。**空きは「32768未満」と
「61000〜64999」の飛び地になる。**

- **帯は幅のぶん後ろへ伸びるので、ベース値が32768未満でも掛かる。** 32000は帯としては
  32000〜32999で、32768以降がエフェメラル。判定は`overlapsEphemeralPortRange`が帯の終わりで行う
- `MAX_LOCAL_PORT_BASE`は**64000**（帯の終わりが16bitのポート番号65535に収まる最大のベース値）。
  #2478でIssue番号を帯の中で折り返すようにしたため、「ベース値 + Issue番号」が帯からはみ出す
  ことはなく、60000に抑えておく理由が無くなった
- 現在の帯は4000〜31999と61000〜63999。**残っているのは1枠**（64000）。
  立ち上げウィザードの下見に「残りの帯は N 枠」として出る（`POST /api/new-app/preflight`）
- **手で行を足すときも同じ範囲を避ける。** 払い出しを通らないため、
  `local-port-bands.test.ts`が`findEphemeralRangeLocalPortBands`で実物の対応表を突き合わせる
- #2478でissue-deckの帯を空き番号へ移さず**帯の中で折り返す**ことにしたのは、これも理由の1つ
  （移すと1リポジトリで数千ポートを占め、飛び地の空きを使い切る）
- **枠を増やすなら`ip_local_port_range`の下限をIANAの動的ポート（49152）へ上げる**と
  32768〜49151が使えるようになる。ただしサブPCの実機設定なので`guchi-apps/subpc`の変更で、
  issue-deck側からは行わない（[CLAUDE.md](../../CLAUDE.md)「VPS・サブPCの設定ファイルの変更は、
  管理リポジトリのIssueへ切り出す」）

### ブラウザがブロックするポートは払い出さない（#2466）

ブラウザ（Chrome・Firefox・Safari）は、他プロトコルの既定ポートへHTTPで繋ぐことを既定で拒否する
（Chromeなら`ERR_UNSAFE_PORT`）。**開発サーバーがそのポートで正しく待ち受けていても画面は開けず、
ホスト名が`localhost`でもtailnetのMagicDNS名でも同じ**なので、繋ぐ側では直せない。

実際に当たったのは`dayspan`の確認環境。帯が`6000`で、確認環境は「ベース値 + 0」を使うため
ちょうど6000（X11用）になり、画面が案内するURLをブラウザが開けない状態だった。

- 一覧は`scripts/lib/dev-server.sh`の`DEV_SERVER_BROWSER_BLOCKED_PORTS`と、
  [`lib/new-app/local-port-bands.ts`](../../src/lib/new-app/local-port-bands.ts)の
  `BROWSER_BLOCKED_PORTS`に**二重に持っている**（帯を払い出すのは画面側、実際に起こすのはシェル側）。
  ずれると「払い出せた帯なのに確認環境が開けない」形で表面化するため、
  `local-port-bands.test.ts`が両者を突き合わせる。**変えるときは両方を揃える**
- 載せるのは1000以上のものだけ。ベース値は1000以上で、実際のポートは「ベース値 + Issue番号」か
  「ベース値 + 0」なので1000未満は出てこない
- 開けるポートが見つかるまで**1ずつ繰り上げる**（6000なら6001）。下げると隣の帯
  （前のリポジトリのIssue #999）へはみ出す。Issueごとのセッションでは**帯の端まで来たら
  `ベース値 + 1`へ折り返す**（`dev_server_band_safe_port`。#2478。繰り上げで隣の帯へ出ないため）
- 新しい帯の払い出し（`chooseNextLocalPortBase`）もブロック対象のベース値を飛ばす
- **Issueごとのセッション（ベース値 + Issue番号）も同じ繰り上げを通す**（#2470）。ブロック対象は
  6000だけではないため、`6566`（dayspan #566）・`6665`〜`6669`（dayspan #665〜#669。IRC）・
  `10080`（clip-hive #80）のように当たりうる

#### 繰り上げの計算は`dev_server_port_for_issue`だけに置く（#2470）

**片側にだけ繰り上げを入れると、起こしたセッションを止められなくなる。** 止める側が繰り上げ前の
ポートを探しに行くため。採番も停止も
[`scripts/lib/dev-server.sh`](../../scripts/lib/dev-server.sh)の`dev_server_port_for_issue`を
呼び、自前で`ベース値 + Issue番号`を計算しない（`local-port-bands.test.ts`が呼び出し側も見る）。

| 呼ぶ場所 | 用途 |
| --- | --- |
| `scripts/start-issue.sh` | issue-deck自身のセッションの採番と、`--recreate`でworktreeを作り直す前の停止 |
| `scripts/generic-start-issue.sh` | 汎用ランチャー（#1224）の採番 |
| `scripts/cleanup-worktrees.sh` | worktreeを消す前の停止（#1524） |

**繰り上げた先は同じ帯の別Issueのポートと重なる**（`6566`→`6567`は#567、`6665`〜`6669`はまとめて
`6670`で#670とも重なる）。これは避けようがない——帯の中のどのオフセットも別のIssue番号でありうる
ため、`ベース値 + Issue番号`を保ったまま衝突しない写像は作れない（ブロック対象より後ろを全部
1つずつずらせば衝突しなくなるが、今まで動いていたIssueのポートまで動く）。**重なった2つが同時に
起動していなければ実害は無い**ので、次の2つで受ける。

- 起動側: ポートを掴めなかったことは`dev_server_wait_for_port`（#2464）が検出して警告する。
  そのポートを別のworktreeが掴んでいれば`dev_server_port_owner_worktrees`が相手のworktreeを
  警告へ添えるので、「`PORT`が渡っていない」（#2464）と見分けられる
- 停止側: `dev_server_stop_by_port`はcwdで対象worktreeに絞るため、同じポートで待ち受けている
  別Issueの開発サーバーを巻き込むことはない

### 運用を終了したリポジトリの帯は、行を消さずコメント化して予約する

**削除すると帯が空きに見える**（#2435）。運用終了した`shopping-list`の7000帯がこれで、行ごと
消すと「載っていないリポジトリ」扱いになり、次に7000を使う何かが現れたときに手元へ残っている
`~/apps/shopping-list-worktrees/`の開発サーバーと衝突する。**行の先頭に`#`を付け、由来（運用終了・
起点Issue）を上の行にコメントで残す。**

払い出し側（[`lib/new-app/local-port-bands.ts`](../../src/lib/new-app/local-port-bands.ts)の
`chooseNextLocalPortBase`）は「現状の最大 + 1000」で決めるため空きを詰めない。コメント化は
その経路ではなく、**人が表を読んで「7000は空いている」と判断するのを止めるためのもの**。

### 採番したポートは環境変数`PORT`で渡す（envファイル任せにしない）

**envファイルはポートの受け渡し経路にならない**（#2464）。worktreeの`.env.local` / `.env`へ
`PORT=<採番したポート>`を書く処理は昔からあるが、書くのは**そのファイルが既にあるとき**だけで、
用意するのは`supply_env_files`（[scripts/lib/env-file-sync.sh](../../scripts/lib/env-file-sync.sh)）。
そちらは**本体チェックアウトに`.env.local`も`.env`も無ければ何もしない**（envファイルを使わない
リポジトリがあるため、意図した挙動）。結果、envファイルを持たないリポジトリではPORTがどこにも
書かれず、リポジトリ側の既定（`PORT=${PORT:-3000}`）に落ちる。

そのため**ポートの正は環境変数`PORT`**で、起動するスクリプトが必ずexportする。

| 経路 | exportする場所 |
| --- | --- |
| Issueごとのセッション（issue-deck・汎用ランチャーの両方） | `scripts/run-issue-session.sh` |
| 確認環境 | `scripts/start-preview-dev.sh` |

envファイルへの書き込みは残してある（手で`pnpm dev`を叩き直す経路のため）。envファイルを持つ
リポジトリではそちらが勝つ（`scripts/dev.sh`が`set -a; source .env.local`で読む）が、書く値は
同じポートなので結果は変わらない。**issue-deck自身の`scripts/dev.sh`は、明示的に渡された`PORT`が
envファイルより優先されるように退避・復元する**（`next`のdotenvと同じ向き）。

セッションのプロセスからexportしているので、**エージェントが画面確認のために手で起こし直す
`pnpm dev`にも効く。** 案内している起こし直しのコマンド（`cd <worktree> && pnpm dev`）に
ポートの指定が無いのはこのため。**別の端末で開いた新しいシェルには届かない**ので、そこから
起こすときは`PORT=<ポート> pnpm dev`と明示する。

### 起動後に「そのポートを掴んだか」を確かめる

**プロセスが生きていることは、案内したURLで開けることを意味しない**（#2464）。対象リポジトリの
`dev`スクリプトが`PORT`を見ていなければ、起動は成功したまま待ち受けだけが別のポート（多くは
既定の3000）になる。このとき状態ファイル・issue-deckの画面・tailnetのURLはそろって採番した
ポートを指し続けるため、**利用者からは「開かない」以上のことが何も分からない。**
guchi-apps/dayspanの確認環境が実際にこうなった。

起動側は`dev_server_wait_for_port`（[scripts/lib/dev-server.sh](../../scripts/lib/dev-server.sh)）で
待ち受けを確かめてから先へ進む。掴めなかったときの扱いは経路で分ける。

- **確認環境**: 起動を取り消す（停止して状態ファイルも消す）。実際の待ち受けポートを添えて
  エラーにする。**黙って実際のポートへ合わせない**——そのポートは他リポジトリの帯と衝突しうるし、
  対象リポジトリ側の直すべき不備が見えなくなる
- **Issueごとのセッション**: 警告をログと画面へ出し、`tailscale serve`は張らずに続行する
  （セッション自体はコードを書くために要る）。転送先に誰も居ない公開を張ると、#1403の孤児serveと
  同じ形になるだけ

判定は「そのworktreeをcwdに持つプロセスが待ち受けているポート」で行う（`ss`が無い環境では
判定せず、静かな側＝続行に倒す）。`tailscale serve`自身の待ち受けはcwdが`/`なので混ざらない。

### ランチャーを手で試すときは、既存のtmuxセッションの中で叩かない

`scripts/run-issue-session.sh`を検証のために手で叩くと、**そのtmuxセッションが終了したと
issue-deckへ報告される**（#2464で実際に起きた）。終了報告が使うセッション名は
`tmux display-message -p '#S'`で**今いるセッションから読む**ため、Issue番号を別の値で渡しても
関係なく、走っている実装セッションの名前がそのまま載る。issue-deck側は「セッションが終わったのに
Issueへ記録が無い」というコメントを投稿する（#1119）。

**報告先を`ISSUE_DECK_DISPATCH_ENV`で差し替えても止まらない。** `dispatch_env_value`は
**環境変数を先に見る**ので、pollerが`set -a`でsourceして起動したセッションの中では
`APP_BASE_URL`・`DISPATCH_SECRET`が既に環境に載っており、そちらが勝つ。止めるなら
`APP_BASE_URL= DISPATCH_SECRET= bash scripts/run-issue-session.sh ...`のように空で上書きするか、
`tmux`の外（別のSSHセッション）で叩く。

## 開発サーバーは終了時に止め、残った分は回収する

サブPCは**常用3本・上限3本**（前述の目安）で、`pnpm dev`一式は使用中で0.45〜1.13GiB、アイドルでも
1本あたり77MiBとポート1つを掴む（#1177・#1223の実測）。終わったセッションの開発サーバーが
残ると、新しい実装を起こせなくなる。止め方は5段構えになっている。

| 段 | 何をするか | 実装 |
| --- | --- | --- |
| 1 | セッションの終了時に止める | `scripts/run-issue-session.sh`の`trap cleanup EXIT HUP TERM` |
| 2 | worktreeを消す・作り直す前に止める | `scripts/cleanup-worktrees.sh`・`scripts/start-issue.sh`の`remove_worktree`（#1524） |
| 3 | 止まらなかった分（孤児）を回収する | `scripts/reap-dev-servers.sh`（pollerが1巡ごとに呼ぶ） |
| 4 | 作業が終わってアイドルなものを止める（**セッションは残す**） | 同上 |
| 5 | 1〜4の在庫に載っていない分を`/proc`の走査で見つけて止める | 同上（#1525） |

worktreeそのものの掃除も同じpollerの1巡に相乗りしており、2の`cleanup-worktrees.sh`を1時間ごとに
`--all-repos`付きで呼ぶ（#1716・#2123。後述の[溜まったworktreeを掃除する](#溜まったworktreeを掃除する)）。

5は1〜4の重複ではなく**在庫の取り方が違う**。1・2の入口は「ポートを手掛かりに引く」
（`dev_server_stop_by_port`・#1524）で、対象は「セッション終了時」「worktree削除時」という
イベントが起きたときに限られる。3・4が見るのは`.dev-servers/issue-<番号>.pid`だけで、
**PIDファイルに載らない開発サーバーは存在自体が見えない**。5は`/proc`を走査して、動いている
プロセスそのものから入る。

**周期を足したのではなく在庫を足した。** 呼ぶのは5もpollerの1巡で、systemd timerは新設して
いない（同じ役を2つ作らないため。[関門と計器](gates.md)「計器」）。

4で**セッション本体は畳まない**。メモリの大半は開発サーバー側にあり、PRがマージされた後に
追加指示が来て同じセッションを再利用した実例（#1178）があるため、文脈を捨てる価値が無い。
セッションそのものを畳む段は#1219（`Stop`フック）待ちで、まだ入っていない。

### PIDファイルだけを手掛かりにすると取りこぼす（#1524）

1〜4のうち1・3・4は長らく`.dev-servers/issue-<番号>.pid`だけを見ていた。**このPIDファイルを
持つのは`run-issue-session.sh`が起こした1本だけ**で、実装エージェントが画面確認のために
`cd <worktree> && pnpm dev`で起こし直した分（プロンプトでそうしてよいと案内している）は
どこにも載らない。載らない以上、セッションを畳んでも1が止めず、3も見つけられない。

2026-08-15にサブPCでOOM Killerが発動したとき、稼働中の`next-server` 11本のうち**9本は対応する
tmuxセッションが無く**、最古のものは15時間以上・合計5〜6GiBを占めていた（#1523）。実効RAMが
13GiBのホストで4割強を誰も見ていない開発サーバーが握っていた計算になる。

**手掛かりをポートに移すことで、起動経路によらず引けるようになる。** ポートは
`ベース値 + Issue番号`で一意に決まる（[開発サーバーのポート帯](#開発サーバーのポート帯はリポジトリごとに固定する)）。
`scripts/lib/dev-server.sh`の`dev_server_stop_by_port`が次の順で止める。

1. `ss -tlnpH "sport = :<ポート>"`で待ち受けているPIDを引く
2. `/proc/<pid>/cwd`が対象のworktreeでないものを捨てる（`tailscale serve`はcwdが`/`なのでここで外れる）
3. 親を遡って開発サーバーの木の頂点を決める（`dev_server_tree_root`）
4. 頂点とその子孫をまとめてTERM→KILLする（`dev_server_stop_tree`）

3で気をつける点が2つある。**一番下だけ止めても足りない**（`ss`が返すのは`next-server`で、
親の`next dev`が生き残って次を起こす）一方、**親子の鎖の途中には開発サーバーに見えないものが
挟まる**。issue-deckの実際の並びはこうなっている。

```
node /…/bin/pnpm dev              ← プロセスグループリーダー
  sh -c bash scripts/dev.sh       ← pnpmがスクリプトを起こすシェル
    bash scripts/dev.sh
      node /…/bin/next dev -p …
        next-server (v16.2.12)    ← ss が返すのはこれ
```

コマンドラインが`pnpm`/`npm`/`yarn`/`next`/`next-server`/`vite`に当たる親だけを遡ると
`bash scripts/dev.sh`で止まってしまうため、**最後にプロセスグループのリーダーまで広げる**。
`set -m`で起こした開発サーバーは一式が1つのプロセスグループになるので、リーダーが開発サーバーに
見えるならそれが頂点でよい。

**プロセスグループごとkillしないのは、エージェントが手で起こした場合にリーダーが`claude`に
なるため。** グループごと撃つとセッション本体を巻き込む。だから木でたどって子孫だけを止め、
グループへ広げるのはリーダーが開発サーバーに見えるときに限る。`claude`はコマンドラインの
判定に当たらないため、cwdが同じworktreeでも遡りが止まる。

**リーダーだけが先に死ぬことがある。** `pnpm dev`が落ちて`next dev`と`next-server`（実測843MB）が
残る形で、#1523の調査中に実際に踏んでいる。この状態では`dev_server_pid_matches`が
「リーダーが生きていること」を要求するため判定できず、安全側に倒れて何も止まらない。
ポートから引く経路はここを拾える。リーダーのPIDはもう`/proc`に無いので上のグループ拡張が
効かず、**遡りが止まった`next dev`が木の頂点になる**（実地で確認済み）。残った
`sh -c`・`bash scripts/dev.sh`は子が終われば自分も終わる。

### プロセスの特定に`ps`・`pgrep`の部分一致を使わない（#1524）

**`claude`はプロンプト全文をコマンドラインに持つ。** Issue本文に`next-server`と書いてあれば
`ps | grep next-server`はその`claude`自身に当たる（#1523の調査で実際にヒットした）。
`worktree_session_running`が`pgrep -f "run-issue-session\.sh $n "`と末尾の空白まで含めて
絞っているのも同じ理由（#1224）。

止める相手を決めるときは次の2つだけを見る。どちらも部分一致ではない。

- `ss -tlnpH "sport = :<ポート>"`が返すソケットの持ち主（そのポートで待ち受けている当人）
- `/proc/<pid>/cmdline`をNUL区切りで読んだargv[0]・argv[1]（`dev_server_process_looks_like_dev`）

**止めきれなかったPIDのPIDファイルは消さない**（#1524）。`reap-dev-servers.sh`はPIDファイルを
走査するため、消してしまうと以降その孤児は誰の目にも留まらなくなる。

### `trap`は発火していた。cleanupが途中で打ち切られていた（#1223）

孤児が生まれる原因は長らく「`claude`が対話プロセスなので`trap`に到達しない」と推定されていたが、
**実測すると`trap`は正しく発火していた**。

- tmuxの`kill-session`はペインのプロセスグループへSIGHUPを送る。`set -m`により`pnpm dev`も
  `claude`も別のプロセスグループなので、このSIGHUPは届かない。カーネルによるptyハングアップの
  SIGHUPもセッションリーダーにしか行かない
- `claude`はptyが壊れたことに気づいて自分で終了する。よって`cleanup`は呼ばれる
- しかし`cleanup`の最初の`echo`は**破棄済みのptyへの書き込みでEIOにより失敗**し、
  `set -euo pipefail`のerrexitが`cleanup`をそこで打ち切っていた。`kill`にも
  `rm -f "$DEV_PID_FILE"`にも到達しない

裏付けは`.dev-servers/issue-<番号>.pid`が消えずに残っていたこと。`rm -f`すら走っていない。

**教訓は`cleanup`の先頭で`set +e`すること。** 端末が消えた後に走る後始末では、出力の失敗で
本体の処理が飛ぶ。記録もstdoutではなく`.dev-servers/issue-<番号>.log`（実ファイル）へ残す。
無人実行では「なぜ開発サーバーが落ちているのか」がこのログにしか残らない。

### 停止理由のログは、開発サーバーもO_APPENDで開いて初めて残る（#1679）

`.dev-servers/issue-<番号>.log`には**開き方の違う2者が同時に書く**。停止理由を書く
`dev_server_log_event`は`>>`（O_APPEND）で常に末尾へ書き、開発サーバー本体はバックグラウンド
起動時のリダイレクトで開かれる。ここを`>`にすると、そのfdは自分のオフセットを持つ。

1. 回収側が停止理由を**末尾に**追記する
2. その後、死にゆく開発サーバーが最後の出力（`ELIFECYCLE`・`[?25h`）を**自分のオフセット位置**
   ＝理由の行より手前へ書き、理由の行を上から潰す

`.dev-servers/issue-1523.log`では実際に行頭の`[2026-08-15 23:XX:XX] ...`が消え、マルチバイト文字の
途中から壊れた行だけが残った。**起動側も`>>`に揃える**（`scripts/run-issue-session.sh`・
`scripts/start-preview-dev.sh`）。両方がO_APPENDなら書き込みのたびに末尾へ位置づけられる。

**起動時にログを切り詰めない。** 切り詰めると、セッション再開時の停止処理が直前に書いた
「前回の開発サーバーを停止します」が消える。消えて困るのがその理由の行なので、伸びるのを
受け入れて残す側に倒している（1セッションあたり数百バイト〜数KBで、実測でも数KB台）。

### 同じcleanupからissue-deckへ終了を知らせる（#1321）

`trap`が確かに発火することが分かっているので、**セッションが畳まれたことの報告もここに乗せる**。
`POST /api/dispatch/sessions/ended`へ1件送り、issue-deck側の`DispatchSession`を`ALIVE`から降ろす。
pollerの巡回（最大75秒）を待つと、#1311の起動抑止が解けるまで「畳んだのにまだ押せない」時間になる。

**呼ぶのは`cleanup`の最後。** ネットワークが死んでいるホストでは`curl`が最大5秒待つため、先に置くと
その間に強制終了された場合に開発サーバーが孤児として残る（上と同じ結果になる）。**失敗しても何も
出力しない**のも同じ理由で、ここでのstdout/stderrは破棄済みのptyを指していて誰にも届かない。

### 回収の判定（`scripts/reap-dev-servers.sh`）

`.dev-servers/issue-<番号>.pid`を走査し、1件ずつ次を判定する。**判断を挟まない計器**であり、
LLMも人への問い合わせも通らない（[関門と計器](gates.md)の「計器」）。

| 判定 | 条件 | 動作 |
| --- | --- | --- |
| 死んでいる | プロセスが居ない | PIDファイルだけ削除 |
| 別人 | プロセスグループリーダーでない、または`/proc/<pid>/cwd`が対象worktreeでない | **止めない。**PIDファイルだけ削除 |
| 孤児 | `PPID == 1`（親の`run-issue-session.sh`が消えてinitに引き取られた） | 停止＋ログ |
| アイドル | `.dev-servers/issue-<番号>.log`のmtimeが閾値（既定60分）より古い | 停止＋ログ |

- **孤児判定にtmuxのセッション名を使わない。** リポジトリ名からセッション名を復元する対応表は、
  Issue番号がリポジトリごとに振られるぶん壊れやすい（#1224）。`PPID`はプロセス単位で確定する
  事実で、対応表を増やさずに済む。
- **アイドル判定の材料は開発サーバーのログのmtimeだけ。** `next dev`はリクエストと再コンパイルの
  たびに書くため、「誰もその画面を見ていない」時間の代理になる。**`capture-pane`の内容は
  読まない**（画面の文字列からの推定は実地で誤判定した実績がある。[関門と計器](gates.md)）。
- **プロセスグループごとkillする以上、確信が持てない相手には触らない。** PIDファイルは残りうる
  ため、書かれたPIDが再利用されている可能性を常に疑う。判定はどちらも
  [scripts/lib/dev-server.sh](../../scripts/lib/dev-server.sh)が持ち、`run-issue-session.sh`と共有する。
- **worktreeが消えている場合は「別人」ではない**（#1525）。`readlink /proc/<pid>/cwd`は消えた
  ディレクトリに` (deleted)`を付けて返すため、そのまま比較すると必ず不一致になり、
  **PIDファイルだけ消してプロセスを永久に残していた**。印を落としてから比較する。

閾値は`~/.config/issue-deck/dispatch.env`の`DEV_SERVER_IDLE_MINUTES`（既定20・**0でアイドル回収を
無効**）。孤児の回収はこの値と無関係に常に行う。手元で確かめるときは
`scripts/reap-dev-servers.sh --dry-run`。

**この走査はPIDファイルを持つものしか見つけられない**（#1524）。手で起こし直した開発サーバーは
1・2の段（セッション終了時・worktree削除時のポート走査）で止まる前提で、ここには載らない。
そのどちらも通らずに残った分は、次の`/proc`の走査が拾う（#1525）。

### PIDファイルに載らない孤児を`/proc`の走査で拾う（#1525）

上の回収の**在庫は`.dev-servers/issue-<番号>.pid`だけ**で、これを書くのは
`scripts/run-issue-session.sh`しかない。一方、実装エージェントへ渡すプロンプトは「一定時間
アクセスが無いと自動停止されるので`cd <worktree> && pnpm dev`で起こしてよい」と案内している。
**エージェントが案内どおり起こし直した2本目は、PIDファイルにもログにも載らない。**

つまり「アイドルで回収 → エージェントが起こし直す → セッション終了 → 永久に残る」というループに
なっており、**回収の仕組みがあること自体が孤児の供給源**になっていた。2026-08-15の実測では
#1510が3時間30分（518MB）・#1539が1時間04分（1180MB）、PIDファイル無しで残っていた（#1523）。

そこで`reap-dev-servers.sh`に**在庫の取り方をもう1つ**足した。`/proc`を走査し、次を**すべて**
満たすものだけを止める。1つでも欠ければ止めない。

| # | 材料 | 条件 |
| --- | --- | --- |
| 1 | `/proc/<pid>/cmdline` | **argvの位置**で開発サーバーの起動コマンドだと確定できる |
| 2 | `/proc/<pid>/cwd` | `<repo>-worktrees/issue-<番号>`である（**worktreeごと消えていても拾う**） |
| 3 | 止める範囲 | `dev_server_tree_root`で遡れる（cwdが同じで開発サーバーに見える親まで） |
| 4 | tmuxセッション | `<repo>-issue-<番号>`が**存在しない** |
| 5 | 起動からの経過 | `DEV_SERVER_ORPHAN_GRACE_MINUTES`（既定30分・**0で無効**）以上 |

- **入口の判定は`dev_server_is_dev_command`で、`dev_server_process_looks_like_dev`より厳しい。**
  部分一致を使わない理由は前述（[プロセスの特定に`ps`・`pgrep`の部分一致を使わない](#プロセスの特定にpspgrepの部分一致を使わない1524)）と同じだが、
  あちらが「親を遡るのをどこでやめるか」を決める緩い判定なのに対し、こちらは`/proc`全体を走査する
  **入口**なので`dev`という引数まで求める（`next build`のような別用途のプロセスを候補にしない）。
- **プロセスグループごとには撃たない。** 手で起こし直した`pnpm dev`は`claude`と同じプロセス
  グループに居ることがあり、グループごと撃つとセッション本体を巻き込む。#1524の
  `dev_server_tree_root`・`dev_server_stop_tree`で木としてたどる（リーダーだけが先に死んでいる
  形もこれで止まる）。
- **ポート番号からIssue番号を逆算しない。** 実際のポートは「リポジトリごとのベース値 +
  Issue番号」（前述の帯）で、issue-deckが4000〜5999の2000ぶんを占めるなど幅も一定でないため、
  ポートからでは複数のリポジトリに当てはまりうる（6500はdayspanの#500ともissue-deckの#2500とも
  読める）。`cwd`なら対応表を増やさずにリポジトリ名とIssue番号の両方が確定する。
- **この経路だけPPIDを使わない。** PPID==1が孤児の証拠になるのは、PIDファイルに載る開発サーバーが
  必ず`run-issue-session.sh`の子で、セッションが生きている間は親も生きているからである。
  **この経路が拾うのは手で起こし直された2本目**で、起こした側のシェルが先に抜けるとセッションが
  生きていてもPPIDは1になる。PPIDで判定すると作業中のセッションの開発サーバーを撃つ。
  4のセッション名は**cwdのパスから導く**（`<repo>-worktrees` → `<repo>-issue-<番号>`）ので、
  #1224で壊れた「リポジトリ名→セッション名の対応表」は増えない。
- **tmuxのセッション一覧は1度だけ取り、取れなければこの経路を丸ごと行わない。** `has-session`を
  1件ずつ叩くと、tmuxサーバーが一時的に応答しない間の失敗が「セッションが無い（＝孤児）」に見え、
  生きているセッションの開発サーバーを軒並み撃つ。「サーバーが動いていない」だけはセッションが
  1つも無いことの確定した表明なので、その場合に限り空の一覧として扱う。
- **猶予（既定30分）が唯一の誤爆の防波堤。** 開発サーバーとtmuxセッションのどちらが先に立つかは
  起動経路によって前後する。
- **worktreeごと消えている場合も拾う**（`readlink /proc/<pid>/cwd`が付ける` (deleted)`の印を
  落として比較する）。worktreeを消しても`pnpm dev`はポートとメモリを掴んだまま動き続けるため、
  孤児のうちでも最も回収したい形になる。**これは既存の回収の不具合の修正でもあり**、印を
  落とさないと`dev_server_pid_matches`が常に偽になって「別人」と見なされ、PIDファイルだけ消えて
  プロセスが永久に残っていた。
- developの常駐開発サーバー（`<置き場>/develop`・#1289）は、**パスが当たらず自動的に対象外**になる。
- 判定材料はセッションの有無だけなので、**tmuxセッションの外で手で起こした開発サーバーも、
  対応するセッションが無ければ猶予の後に止まる**。止めた理由と起こし方はログの末尾に残る。

手元で確かめるときは`scripts/reap-dev-servers.sh --dry-run`（この経路だけ切るなら
`--orphan-grace-minutes 0`）。

### 止められた開発サーバーの起こし方

`cd ~/apps/issue-deck-worktrees/issue-<番号> && pnpm dev`。止めた理由と、この手順は
`.dev-servers/issue-<番号>.log`の末尾に残る。実装エージェントへ渡すプロンプトにも
「一定時間アクセスが無いと自動で停止される」ことを書いてあるため、画面確認で繋がらないことを
事故と受け取って調査に入ることはない。

### 手で起こし直したときは、PIDファイルへ**プロセスグループリーダーのPID**を書く（#2811）

止めて`pnpm dev`で起こし直すと、`.dev-servers/issue-<番号>.pid`は前の（もう居ない）PIDを
指したままになる。回収スクリプトはそれを「別人」と見なして**PIDファイルだけ消す**ので、
起こし直した2本目はどこからも追えない孤児になる（上の#1524と同じループ）。書き戻して
おけばセッション終了時の後始末にも定期回収にも載る。

**書くのは`$!`ではない。** `setsid nohup pnpm dev &`の`$!`は`setsid`自身のPIDで、実際に
走るのはその子（別のPID）なので、そのまま書くと死んだPIDを指す。`dev_server_pid_matches`が
求めるのは**`pgid == pid`（プロセスグループリーダー）かつcwdがworktree**の2つなので、
起動後に実物から引く。

```bash
# 起こし直し（新しいプロセスグループにする）
PORT=<採番したポート> setsid nohup pnpm dev >> ~/apps/issue-deck-worktrees/.dev-servers/issue-<番号>.log 2>&1 < /dev/null &

# 待ち受けているnext-serverからPGID（＝リーダーのPID）を引いて書き戻す
PID="$(ss -ltnp 2>/dev/null | awk -F'pid=' '/:<採番したポート> /{split($2, a, ","); print a[1]; exit}')"
ps -o pgid= -p "$PID" | tr -d ' ' > ~/apps/issue-deck-worktrees/.dev-servers/issue-<番号>.pid
```

ログは**必ず`>>`（追記）で開く**——`>`で開くと停止理由の行を上書きして壊す（#1679）。

### 走っている開発サーバーへ`.env.local`の追加は効かない（#2190）

`pnpm db:seed:dev`が`CI_LOGIN_BYPASS_SECRET`を生成しても、**すでに走っている開発サーバーでは
`POST /api/dev/login`が404のまま**になる。ログには`Reload env: .env.local`が出るが、
Route Handlerが読む`process.env`はその値を拾わない。**起こし直すまで開発用ログインは使えない。**

**別ポートで2本目を起こす逃げ道は無い。** `next dev`は同じディレクトリで既に走っている
インスタンスを見つけると`Another next dev server is already running.`で即終了する
（ポートを変えても同じ）。

したがって手順は「止める → `pnpm dev`」しかない。**エージェントの`kill <PID>`はauto modeの
クラシファイアにブロックされることがある**ので、その場合は自分で回避せず、
[labels.md](labels.md)「ユーザーにコマンドを実行してもらうときは、Issueコメントにも書く」に
従って人へ渡す。急がないなら、既定20分のアイドル回収（`reap-dev-servers.sh`）に任せて
`pnpm dev`で起こし直してもよい。

## developの状態を確認環境で見る（#1289・#2444）

Issueごとの開発サーバーが映すのは**実装中のブランチ**だけで、マージ済みの変更が積み上がった
`develop`そのものを開く場所が無かった。本体チェックアウト（`~/apps/issue-deck`）で`pnpm dev`を
叩く手は、そのときのブランチ・未コミットの変更・ポートのどれもが手元の作業次第で変わるうえ、
PIDファイル・ログにも載らないため、`develop`を見る用途には使えない。

**#2444でissue-deckの画面から押せるようにし、全リポジトリへ広げた。** サイドメニューの
「確認環境」（スマホはホームのメニュー）から起こせるようにしたが、#3647で入口を非表示にした。
**#5495で入口を復活**し（`lib/nav-views.ts`の`PREVIEW_NAV_VISIBLE`）、ブランチ画面のリポジトリの
流れ図に「developを確認環境で起動」ボタンを足した（`dashboard/preview-open-button.tsx`。PC・スマホ共通）。
押すと`kind: preview`を積み、準備中の表示を経て、同じ場所が tailnetのURLへの「developを開く」
（`<a href>`）に変わる。**起動は非同期なので`window.open`で自動では開かない**（スマホは
ユーザー操作から外れたポップアップをブロックする）。同じリポジトリが既に動いていれば起動し直さず
「開く」だけを出す。CLI（`scripts/start-preview-dev.sh`）も同じ実体を直接叩く。

```bash
scripts/start-preview-dev.sh                          # issue-deckのdevelopで（再）起動する
scripts/start-preview-dev.sh guchi-apps/dayspan       # 別のリポジトリへ切り替える
scripts/start-preview-dev.sh --status                 # 起動しているか・どのコミットかとURLを表示する
scripts/start-preview-dev.sh --status --json          # 同じ内容をJSONで（pollerが申告に使う）
scripts/start-preview-dev.sh --stop                   # 停止する
scripts/start-preview-dev.sh --no-update              # 今チェックアウトされている内容のまま再起動する
scripts/start-preview-dev.sh --no-migrate             # マイグレーションの適用を行わない
scripts/start-preview-dev.sh --no-seed                # ダミーデータの自動投入を行わない
scripts/start-preview-dev.sh --foreground             # この端末で動かす（Ctrl-Cで停止）
```

`pnpm dev:preview`でも同じ（リポジトリのどこから叩いても本体チェックアウトを基準に動く）。

| 項目 | 値 | 理由 |
| --- | --- | --- |
| worktree | `~/apps/<repo>-worktrees/preview`（detached HEAD） | 本体がベースブランチを開いているため同じブランチは2か所で開けない。detachedなら誤ってコミットしてもブランチは動かない |
| ブランチ | `origin/HEAD`（develop / main） | リポジトリによって既定ブランチが違うため、名前から決め打ちしない（汎用ランチャーと同じ判定） |
| ポート | 帯のベース値+0（issue-deckは`4000`）。ブラウザがブロックするポートなら繰り上げる（#2466） | Issue番号は1以上なので、ベース値そのものはどのIssueのworktreeとも衝突しない。帯は`scripts/local-repo-ports.conf` |
| ログ | `~/apps/<repo>-worktrees/.dev-servers/preview.log` | Issueごとの開発サーバーと同じ置き場 |
| 状態 | `~/.local/state/issue-deck/preview.env` | **どのリポジトリが動いているかはホストで1つ**。pollerの申告（`--status --json`）もここを見る |
| 対象になるリポジトリ | `--repos-json`（`local-repo-ports.conf`のうち`dev`スクリプトがあるもの） | 起こせるかの判定を持つのは`resolve_target`ひとつ。pollerの中に同じ条件を書くと申告と実際がずれる |
| 停止 | `--stop`・画面の「停止」・**60分アクセスが無ければ自動停止** | Issueごとの開発サーバー（20分）より長く置く。あちらは実装エージェントが起こし直せるが、こちらは人がスマホで見ている最中に消えると画面を開き直すところからやり直しになる |
| tailnetへの公開 | `tailscale serve --http=<ポート> localhost:<ポート>`（#1526） | 公開範囲をTailscaleのACLが保証し、「意図した公開」と「閉じ忘れ」が見分けられる |

### 確かめられるのは読み取りの画面まで（#2444）

**確認環境が動かすのは「まだ本番へ出していないコード」**で、そこから実データのGitHub
リポジトリ・外部サービスへ書けてしまうと、確かめるつもりの操作がそのまま本番の変更になる。
そのため起動時にenvへ`PREVIEW_MODE=true`を**立て直し**（本体の`.env.local`からコピーされる値に
任せない）、書き込み系のAPI（POST/PATCH/DELETE）を403で塞ぐ（`src/lib/preview-mode.ts`）。

- 画面にも「開けるのは見るための画面まで」と出す。**開く前に言わないと、押しても反応しない
  画面を不具合として追うことになる**
- DBは本体・各Issueのworktreeと共有している**開発用DB**。実データの一覧が出るわけではなく、
  ダミーデータで埋まらない範囲（PR一覧・ブランチ・サブIssue）は空のまま
  （「開発サーバーにデータが出ないとき」を参照）
- **塞ぎを外す運用は用意しない。** 外したい場面は「本番相当の書き込みを確かめたい」ときだが、
  それは確認環境の役割ではなく、developへマージしてからmainへ出す前のリリースPRで見る話になる

### ダミーデータは起動時に自動で入る（#5495）

`start-preview-dev.sh`は`migrate deploy`の直後・開発サーバーを起こす**前**に、リポジトリの
`package.json`に`db:seed:dev`があれば呼ぶ（issue-deckは`scripts/seed-dev-db.sh`）。起こす前なのは、
シードがログイン用の`CI_LOGIN_BYPASS_SECRET`を確認環境worktreeの`.env.local`へ書き足すことがあり、
起動後だと開発サーバーの再起動が要るため（本体の`.env.local`は触らない）。

- **実データのDBへは流さない。** 呼ぶ前に、worktreeの`.env.local` / `.env`の`DATABASE_URL`の
  接続先がlocalhost・127.0.0.1・::1であることを必ず確かめ、違えば投入しない（`seed-dev-db.sh`自身の
  検査とは別に、他リポジトリの実装に依存しないよう起動側でも持つ）
- `db:seed:dev`が無いリポジトリは、ダミーデータ無しで起動し、その旨を画面に出す。失敗しても起動は止めない
- 結果（seeded / skipped / failed と1行の説明）は状態ファイル→`--status --json`→申告
  （`DispatchHost.previewSeedStatus`・`previewSeedNote`）で運び、確認環境の画面に出す
- **開発DBは本体・各Issueのworktree・確認環境で共有のまま。** シードは冪等だが、`SEED_PROFILE=dev`の
  後処理は投入済みのダミー行を初期値へ書き換える。確認環境を起こすたびに、実装中のIssueのworktreeが
  見ているダミーデータも初期値へ戻る。また`migrate deploy`でdevelopの最新マイグレーションが共有DBへ
  当たる。専用DB（`issue_deck_preview`など）への分離は見送った
- 確認環境の自動停止（`PREVIEW_IDLE_MINUTES`・既定60分）は`scripts/reap-dev-servers.sh`が実際に停止する

### 同時に動かせるのは1つ（#2444）

サブPCの実効RAMは13Giしかなく、#1523ではIssueごとの開発サーバーの孤児9本でOOM Killerが発動して
いる。リポジトリ数ぶんの確認環境を常駐させる前提は置けないため、**別のリポジトリを指定して
起動すると、いま動いている確認環境を先に止める**。画面の一覧の見出しにも同じことを書いてある。

`package.json`を持たないリポジトリ（vps・subpc・docs・claude-config・ideas）はポート帯だけ
確保してあるが起こすものが無いため、スクリプトが理由を出して落ちる。

### 画面から押す経路（#2444）

issue-deckの画面 →`POST /api/dispatch`（`kind: preview`）→ `DispatchJob`（`PREVIEW`）→
サブPCのpollerが`POST /api/dispatch/claim`で取りに来る、という**既存のディスパッチ経路をそのまま
使う**（新しい受信経路も認証も増やさない）。pollerがこのスクリプトを叩き、`--status --json`の
結果を30秒ごとの申告（`POST /api/dispatch/hosts`の`previewState`）に載せて返す。

- pollerへ渡すのは**操作の3語（`start`/`refresh`/`stop`）とリポジトリ名だけ**。ポートも起動
  コマンドもworktreeの場所もスクリプト側が決める（`INTERRUPT`・`KILL`がセッション名を組み立て
  直すのと同じ作法で、この経路を「画面から任意のコマンドを流せる口」にしない）
- **対応を申告していないpollerへは配らない**（`previewCapable`）。古いpollerは未知の種別として
  `failed`を返すため、押しても何も起きなかったようにしか見えない。画面は申告を見て、
  「更新して再起動」を押すよう押す前に案内する。**そのボタンは確認環境の画面には無く**、
  実行キュー（PCはトップバー右のアイコン／スマホはヘッダーの「実行状況」）を開いた先の
  サブPCのカードにしか出ないため、**案内には押す場所まで書く**（#2455）
- **どのリポジトリを起こせるかも申告する**（`previewRepositories`＝`--repos-json`の出力）。
  セッションを起こせるリポジトリ（`repositories`）との差は「開発サーバーがあるか」で、
  vps・subpc・docs・claude-config・ideas はポート帯だけ確保してあるが`package.json`が無い。
  画面ではこれらの行を**消さずに「開発サーバーがありません」と添えて押せなくする**——消すと
  「vpsはなぜ無いのか」が分からず、確認環境で見られないこととサブPCに無いことの区別も付かない

**既定はバックグラウンド起動で、`nohup`によりSSHを切っても残る。** Tailscale SSHでサブPCに入って
叩き、そのまま外出先やスマホから画面を開く使い方（#1176 Phase 1と同じ狙い）を前提にしている。

### 起動のたびに入れ替える

既に動いていれば必ず止めてから起動し直す。ベースブランチの更新には依存関係の追加やマイグレーションが
混ざり、それらは起動中のプロセスへHMRでは反映されないため、**HMRに任せない**。

worktreeにブランチが乗っている・未コミットの変更があるときは**黙って捨てずにエラーで止める**。
ここは`develop`を映すための場所で、作業場所ではない。

### tailnetへは`tailscale serve`で出す（#1526）

**待ち受けは`127.0.0.1`に閉じ、外から開けるのは`tailscale serve`のFQDN1本だけ**
（`http://<ホスト名>.<tailnet>.ts.net:4000`）。起動時と`--status`はこのURLを表示する。

以前は`next dev`の既定（全インターフェース）のまま出しており、tailnet IPとMagicDNSの名前を
両方表示していた。ただしそれだと**同一LANの生IPからも見え、「意図して公開したもの」と
「閉じ忘れ」が区別できない**。#1526で`scripts/dev.sh`の既定を`127.0.0.1`にしたのに合わせ、
Issueごとのセッションと同じserve方式へ寄せた。

- **生のtailnet IPでは開けない。** serveはHostヘッダーで振り分けるため404になる。そもそも
  `next.config.mjs`の`allowedDevOrigins`（`**.ts.net`）にも当たらず、画面のHTMLが出ても
  `/_next/*`が403になっていた（#1289で実測）。開けないURLを並べないよう、**表示もFQDNだけにした**。
- `--stop`と起動し直しのたびにserveを撤去する。**撤去し忘れると繋がらないURLが残るだけでなく、
  そのポートで`next dev`を起こせなくなる**（#1403）。`--foreground`も同じで、Ctrl-Cで撤去される
  （そのため`exec`していない）。
- `tailscale serve`が使えないホストでは公開せず、`http://localhost:<ポート>`だけを表示する
  （画面にも「このホストからは公開できていません」と出て、スマホからは開けない）。

### マイグレーションは既定で適用する。失敗したら必ず直す

開発用DB（`.env.local`の`DATABASE_URL`）は本体・全worktreeで共有しているため、developへマージ済みの
マイグレーションが未適用だと画面がDBエラーになる。そのため起動前に`prisma migrate deploy`を実行する
（適用済みのものは何もしない）。適用したくないときだけ`--no-migrate`。

**失敗した場合、その記録が`_prisma_migrations`に残り、解消するまで以降のマイグレーションが一切
当たらなくなる。** 共有DBなので、放置すると他のセッションの画面確認まで巻き込む。典型的な原因は、
Issueのworktreeで`prisma migrate dev`を叩いて先に列を足しており、developへマージされた側の
マイグレーション名と食い違うこと。#1289の初回起動で実際に起きた（`DispatchSession.remoteControlUrl`
が既にあり、`20260814020000_add_dispatch_session_activity`が`Duplicate column name`で失敗した）。

復旧は、足りない分だけ手で当ててから「適用済み」として記録する。

```bash
cd ~/apps/issue-deck-worktrees/preview
pnpm exec prisma migrate status                     # どのマイグレーションが失敗したかを見る
# 失敗したマイグレーションのSQLのうち、まだ当たっていない部分だけを実行する
printf 'ALTER TABLE `X` ADD COLUMN ...;\n' | pnpm exec prisma db execute --stdin --schema prisma/schema.prisma
pnpm exec prisma migrate resolve --applied <失敗したマイグレーション名>
pnpm exec prisma migrate status                     # "Database schema is up to date!" になる
```

### worktreeでは`prisma migrate dev`が通らない。リセットを受け入れない（#2703）

上と同じ理由（DBの共有）で、**worktreeで`prisma migrate dev`を叩くとほぼ必ず
「We need to reset the MySQL database」と言われる。** ローカルの`prisma/migrations/`に無い
マイグレーションがDBに当たっている（他worktreeが先に足した）ことと、既にマージ済みの
マイグレーションファイルが後から編集されていることの両方が、Prismaからは「履歴がずれている」に
見えるため。

**`prisma migrate reset`を実行してはいけない。** 開発用DBは本体・全worktree共有で、
他のセッションが画面確認に使っているデータごと消える。代わりに、マイグレーションを手で作る。

```bash
mkdir -p prisma/migrations/<タイムスタンプ>_<名前>
# migration.sql を手で書く（既存のマイグレーションの書き方に合わせる）
pnpm exec prisma migrate resolve --applied <タイムスタンプ>_<名前>   # 履歴へ「適用済み」として記録
printf '%s' "$(cat prisma/migrations/<タイムスタンプ>_<名前>/migration.sql)" |
  pnpm exec prisma db execute --stdin --schema prisma/schema.prisma  # 実物を当てる
pnpm exec prisma generate
pnpm exec prisma migrate status                                       # "Database schema is up to date!"
```

**`migrate resolve`は履歴に印を付けるだけで、SQLを実行しない。** 印だけ付けて実物を当て忘れると、
型は通るのに実行時だけ`Table doesn't exist`で落ちる（本番では`deploy.yml`の`migrate`が
ファイルを実行するので、そちらは正しく当たる）。**必ず両方**行う。

**worktreeで`prisma migrate deploy`を叩く前に、`prisma migrate status`で未適用の件数を見る**（#5495・#5713）。
開発DBの`_prisma_migrations`に数件しか記録が無いと、`deploy`は先頭の`init`から当てようとして
`Table 'User' already exists`で失敗し、失敗記録が残って全worktreeの`deploy`を塞ぐ。その状態では`deploy`も
`resolve`も使わず、`prisma db execute --schema prisma/schema.prisma --file <migration.sql>`で実物だけを当てる。

本番でも失敗記録が残ると、SQLファイルを直しただけでは`P3009`が続き、後続の移行を適用できない。
`20261003090000_add_codex_weekly_floor`では、MySQL用のSQLに二重引用符を使ったため失敗した。
この移行に限り、デプロイ時に失敗記録が1件だけあり、対象列がまだ無いことを確かめてから
`migrate resolve --rolled-back`を実行し、修正済みのSQLを`migrate deploy`で再試行する。
対象列が既にあるなど状態が想定と違う場合は、自動修復せずデプロイを止めてDBの状態を調べる。

`20261003130000_add_dispatch_session_codex_thread_id`も同じ引用符で失敗した（#3908）。
この移行も専用スクリプトで`DispatchSession.codexThreadId`がまだ存在しないことを確かめ、
失敗記録だけをロールバック扱いにしてから再試行する。MySQLの移行 SQL で識別子を引用する際は
バッククォートを使う。`prisma validate`はスキーマを検査するが、手書きの`migration.sql`が
MySQLで実行できるかは検査しない。CIは`check-migration-sql-quoting.mjs`で二重引用符を
検出するが、SQL全体の実行可否までは保証しない。

**新規テーブルの追加など、既存のマイグレーションと競合しない変更なら`prisma migrate deploy`
1回で済むことがある**（#2760で実測）。`migrate dev`がリセットを要求するのは差分検出に
shadow DBを使う（履歴のずれをそこで検出する）ためで、`migrate deploy`はローカルの
`prisma/migrations/`にあってDBの`_prisma_migrations`に無いものを適用するだけでこの比較を
行わない。手で`migration.sql`を書いた後、`resolve --applied`＋`db execute --stdin`の代わりに
`pnpm exec prisma migrate deploy`を試し、`Database schema is up to date!`まで進まなければ
上の2段階（`resolve`＋`db execute`）へ切り替える。

### 新しいマイグレーションのタイムスタンプは、他worktreeと衝突する（#2524）

DBを共有しているということは、**並行して走っている他Issueのセッションが作ったマイグレーションが
先に適用されている**ということでもある。`prisma migrate status`は、それを
「ローカルに無いマイグレーションがDBにある」として出す（異常ではない）。

**問題は、同じ日に複数のセッションがマイグレーションを足すとディレクトリ名が衝突すること。**
2026-08-30には#2519と#2524が両方`20260830160000_...`を作り、片方が先にdevelopへマージされていた。
ディレクトリ名が違えばPrismaは別物として扱うが、**適用の順序が不定になる**。

作る前に次の2つを見て、どちらとも重ならない時刻を選ぶ（同日なら数時間後ろへ倒す）。

```bash
pnpm exec prisma migrate status                                  # DBに適用済みでローカルに無いもの
git ls-tree origin/develop --name-only prisma/migrations/ | tail -5   # develop側の最後の数件
```

## 作業が終わったセッションは自動で畳む（#1256）

開発サーバーを止めてもセッション本体は残る。`claude`は対話プロセスで、作業が終わっても
プロンプト待ちに戻るだけで**終了しない**ためで、`tmux new-session`に渡したコマンドが終わらない以上
セッションは残り続ける。同時実行数の上限は**ジョブの払い出しにしか効かない**（tmuxが立った時点で
ジョブは`succeeded`）ので、生きているセッションの本数には上限が無く、放置すると際限なく積み上がる
（2026-08-14の実測で10本・うち5本は対応IssueがCLOSED済み）。

pollerが1巡ごとに`scripts/reap-sessions.sh`を呼び、条件を**すべて**満たすセッションだけを
`tmux kill-session`で畳む。閾値は`~/.config/issue-deck/dispatch.env`の`SESSION_IDLE_MINUTES`
（既定5・**0で無効**。#1649で60から下げた）。手元で確かめるときは`scripts/reap-sessions.sh --dry-run`。

**手作業セッション（`kind=manual-step`・#2771）は条件5〜7を見ない**（worktreeもPRも持たないため、
当てるとどれにも当たらず永久に残る）。代わりに条件4と手作業Issueの状態だけで決め、猶予も専用の
`MANUAL_STEP_SESSION_IDLE_MINUTES`（既定720・**0なら放置では畳まず手作業IssueのCLOSEDまで残す**）を使う。
詳細は後述の[手作業セッションはOPENのままでも放置で畳む](#手作業セッションはopenのままでも放置で畳む16484973)。

### 判定の材料は状態ファイルとgit・GitHubの事実だけ

`Stop`フック（#1219）は外へ報告するだけで、**いつ応答が終わったかをホストに残していなかった**。
そこで`scripts/lib/session-state.sh`を足し、tmuxのセッション名をキーに次の2つを残す。
置き場は`~/.local/state/issue-deck/sessions/`（`ISSUE_DECK_SESSION_STATE_DIR`で変更可能）。

| ファイル | 書く人 | 中身 |
| --- | --- | --- |
| `<セッション名>.session` | `run-issue-session.sh`（起動時） | worktreeの場所・対応Issue・`reapable` |
| `<セッション名>.event` | `session-notify.sh`（フック） | `<epoch> <Stop\|permission_prompt\|working>` |
| `<セッション名>.reap` | `reap-sessions.sh`（猶予待ちと判定したとき。#1817） | `<畳む予定のepoch> <理由コード>` |

**キーをtmuxのセッション名にする。** 回収側がtmuxから得られる唯一の識別子で、worktreeの置き場は
リポジトリごとに違い（`~/apps/<リポジトリ名>-worktrees`）、Issue番号はリポジトリごとに振られる。
状態の記録は**webhookの設定より前**に行うため、通知を設定していないホストでも回収は効く。

| # | 条件 | 満たさないときに残す理由 |
| --- | --- | --- |
| 1 | 記述子があり`reapable=1` | ジョブとして起動したセッションだけを対象にする。手元のターミナルから直接起動した分・他リポジトリの作業用セッションは記述子が無い |
| 2 | ペインが生きている | 死んだペインは`remain-on-exit failed`が残した異常終了の証拠。最後の出力を読めるうちは消さない |
| 3 | 最後のイベントが`Stop` | `permission_prompt`が後なら承認プロンプト・`AskUserQuestion`の表示中＝人の入力待ち。`working`が後ならそれに答えて作業へ戻ったところ（#1357） |
| 4 | その`Stop`から猶予以上（条件6のどの経路で畳むかで見る値が違う。手作業セッションは`MANUAL_STEP_SESSION_IDLE_MINUTES`以上）。**この条件だけは最後に見る**（#1817） | **`Stop`＝作業完了ではない。** レビュー結果待ち・追加指示での再開も`Stop`を出す |
| 5 | Issueに`11.local`が付いていない。**見るのは条件6の引き渡し済みの経路だけ**（#2474）。**付いていても、最終PRがopenで`SESSION_LOCAL_PR_IDLE_MINUTES`以上経っていれば畳み、`11.local`も外す**（#4880） | 実装エージェントが引き渡し時に自分で外すラベル。付いている間はローカルで作業中。**CLOSED・マージ済みの経路では見ない** |
| 6 | IssueがCLOSEDか`issue-<番号>`のPRがマージ済みで`SESSION_IDLE_MINUTES`以上経った、または`SESSION_HANDOFF_IDLE_MINUTES`以上経ったうえで**PRがopenで存在する**（#1541）か**このセッションのコミットが1つも残っていない**（#1600） | 成果物が手元に残ったまま、どこにも出ていない |
| 7 | worktreeがcleanで、コミットがすべて`origin`にある。**worktreeそのものが無い場合は逆に畳む**（#2422） | 畳むと取り返せない。ただしworktreeが消えていれば取り返せるものが定義上無い |

- **`gh`・`git`が失敗したときは必ず「畳まない」側へ倒す。** 判定できない＝残す。
- **条件7の例外は「worktreeそのものが無い」場合**（#2422）。未コミットの変更も未pushのコミットも
  置き場ごと消えているので、畳んで失われるのは会話の文脈だけ。ここを`hold`（期限もリトライも
  無い）にしていたため、Issueを他リポジトリへ移送してから自分のworktreeを消して終えた
  セッションが**永久に残っていた**（動いているセッションは自分自身をkillできないので、消した
  本人も畳めない）。この経路だけは**条件5・6（GitHub側の状態）を見ずに決める**——worktreeが
  無ければもう実装は続けられず、移送されたIssueは`gh issue view`が解決できないため、先へ
  進めても「Issueの状態を取得できない」という別の期限の無い`hold`に落ちるだけになる。
  猶予は共通の`SESSION_IDLE_MINUTES`（後始末の続きをしている可能性を見る）。
- **条件5を見るのは引き渡し済みの経路だけ**（#2474）。以前は条件6より手前に置いていたため、
  引き渡し時に`11.local`を外し忘れたセッションは**PRがマージされても永久に残った**。しかも
  期限もリトライも無い`hold`なので畳む経路も猶予も決まらず、`.reap`が書かれないぶん
  **画面に自動終了の残り時間すら出なかった**（実例: `guchi-apps/dayspan#467`。IssueはOPEN・
  `70.needs-decision`と`11.local`付きのまま、ブランチ`issue-467`のPRはマージ済みだった）。
  成果物が本流へ入っている以上、そのworktreeでローカル作業を続ける理由は無い。人が触っている
  最中に消える心配は他の条件が受け持ち（条件3の`Stop`＝承認待ち・作業中は畳まない、条件7の
  cleanでpush済み）、畳んでもworktreeは残るので画面から起動し直せば会話の続きから再開する。
  **引き渡し済みの経路（条件6の3つ目・4つ目）だけは従来どおり見る**——あちらの判定は
  「`11.local`を外した＝もう作業しない」という宣言を前提に組んであり、無視すると
  「PRを出しただけでまだローカルで続けている」セッションが猶予5分で畳まれてしまう。
  引き換えに、`11.local`付きでIssueがOPENのセッションでは毎巡`gh pr list`（マージ済み）を
  1回余計に叩く。
- **`11.local`を外し忘れたまま最終PRを作り終えたセッションも畳む**（#4880・理由コード
  `LOCAL_PR_OPEN`）。起動プロンプトは「PRを作ったら`11.local`を外す」と指示しているが、外し忘れると
  引き渡し済みの経路に乗らずPRがマージされるまで残る。その間、同じPRのセッションの稼働を待つ
  iOS事前検証の自動修復（`scripts/ios-precheck-sweep.mjs`の`busy`）が`issue-deck/ios-precheck`を
  「iOS修復待ち: 同じPRのセッション … が稼働中です」で保留し続け、auto-mergeまで有効なPRが
  止まった（実例: `guchi-apps/yoteiflow#1284`）。外す宣言が無いぶん、次の条件で絞る。
  - **`issue-<番号>`のPRがopenで、本文に途中PRの印（`issue-deck-pr-role:interim`）が無い。**
    PRがまだ無い・途中PRなら、従来どおり`11.local`で残す
  - **Issueに`00.check-user`が付いていない**（人の返事を待っている）。ただし理由が`01.check-merge`
    （マージ確認）なら、待っているのはセッションではないので畳む
  - **猶予は別建て**（`SESSION_LOCAL_PR_IDLE_MINUTES`・既定15・**0でこの経路だけ無効**）で、
    引き渡し済み（既定5）より長い。PR作成のあとにRemote Controlで追加の指示を送る余地を残すため。
    指示が来れば最後のイベントが`working`になって条件3で残り、次の`Stop`から数え直される
  - **畳めたら`11.local`も外す**（外せなくても畳んだ判断は変えない）。セッションが無いのに
    「ローカルで対応中」と読まれ続けないように、エージェントの代わりに終了を宣言する
  - 未コミットの変更が無いこと・push済みであることは条件7がそのまま受け持つ。開発サーバーは
    セッションを畳めば`run-issue-session.sh`の`trap cleanup`（漏れても`reap-dev-servers.sh`の
    孤児回収）が止めるので、畳む前の条件にはしない
- **条件6の3つ目は「レビューへ引き渡し済み」**（#1541）。PRを作り、`11.local`も外した（条件5）
  状態で、実装エージェント自身が「このセッションでもう作業しない」と宣言したことにあたる。
  マージまで残すと、人の確認待ちのPRを抱えたセッションが本数の上限（#1361）を埋めて、
  後続のジョブが流れなくなる。猶予は別建て（`SESSION_HANDOFF_IDLE_MINUTES`・既定5・**0でこの
  経路だけ無効**）で、**`SESSION_IDLE_MINUTES`とは独立**（#1649。この経路では
  `SESSION_HANDOFF_IDLE_MINUTES`だけを見る）。
- **経路ごとに独立させたのは、以前が`max`だったため**（#1649）。引き渡し済みの経路は共通猶予を
  通過したうえでさらに別建ての猶予を見るAND判定で、実効が
  `max(SESSION_IDLE_MINUTES, SESSION_HANDOFF_IDLE_MINUTES)`になっていた。既定の60/30では30が
  一度も効かず（実効60分）、「CI失敗の指摘が返る余地があるのでCLOSED・マージ済みより長めに取る」
  という段差も成立していなかった。段差そのものも、サブPCでの実測（1.7日・134件の回収で
  **畳んだ後に呼び戻したケースが0件**）を根拠に取り下げ、既定を60/30から5/5へ下げている。
- **条件6の4つ目は「PRを作らずに終わった」**（#1600）。子Issueへの分割・調査だけ・「対応不要」の
  結論で終わったセッションは、`issue-<番号>`のPRが最後まで作られない。3つ目までは
  どれもPRかIssueのcloseを見ているため、この形は**どの経路にも当たらず永久に残る**
  （#1523のセッションが実際に残った）。判定に使うのは**手元に残った成果物**で、
  `git branch -r --contains HEAD`から自分のトピックブランチ（`origin/issue-<番号>`）を除いて
  1つでも残れば、このセッションのコミットは手元に無い＝畳んでも失うものが無い。
  **独自のコミットが残っているときは残す**（PRを作り忘れた可能性があり、そちらは人が見た方がよい）。
  猶予は3つ目と共有するので、`SESSION_HANDOFF_IDLE_MINUTES=0`はこの経路も止める。
- **PRを人の指示で作るリポジトリは、条件6の3つ目・4つ目を通さない**（#2499）。一覧は
  [scripts/local-repo-pr-policy.conf](../../scripts/local-repo-pr-policy.conf)（今は
  `guchi-apps/ideas`だけ）で、判定は`scripts/lib/pr-policy.sh`が持つ。載っているリポジトリでは
  「PRが無い＝もう作業しない」が成り立たない——構想は一度で仕上がらず、同じセッションで何度も
  練り直す。**`issue-<番号>`のPRができるまでは期限もリトライも無い`hold`で残す**（`.reap`も
  書かないので、画面に終了予告も出ない。指示を出せばまだ続けられるセッションが「まもなく終了」と
  見えるのを避ける）。PRができた後は3つ目の経路でこれまでどおり畳まれ、IssueのcloseとPRの
  マージも従来どおり効く。畳みたくなったら画面の「終了」を押す。
  **主たる仕組みは起動プロンプト側（`{{PR_POLICY_INSTRUCTIONS}}`）の「PRを作るまで`11.local`を
  外さない」**で、条件5のholdが先に効くため、この分岐まで来るのは**その指示どおりに
  ならなかったとき**だけ。それでも置くのは、求められているのが「PRができるまで続く」という
  条件そのもので、指示の遵守に賭けると直そうとした事象（会話が5分で消える）がそのまま残るため。
  引き換えに、PRを作らずに終える構想のセッションは自分では畳まれない。
- **`22.merge-confirm-required`の特別扱いは持たない。** ラベルを見る箇所を増やさない
  （人がマージするまでPRはopenのままで、上の引き渡し済みの経路で猶予を過ぎたら畳まれる）。
- **push済みの判定にベースブランチ名を使わない。** 対象リポジトリによって`develop`と`main`が
  混在する（#1224）ため、`git branch -r --contains HEAD`で「HEADを含むリモート追跡ブランチが
  1つでもあるか」を見る。
- **畳んだ事実は必ずjournaldに残す。** 無人実行では「なぜセッションが消えたのか」がここにしか
  残らない。残した理由も出すが、**前回と同じ理由のときは出さない**（60秒ごとに呼ばれるため、
  同じ行でログが埋まると本来見たい回収の記録が読めなくなる）。

### 自動終了までの残り時間を画面へ出す（#1817）

条件がすべて揃ってから畳まれるまでの数分間、画面（Issue詳細のセッション表示）には
「サブPC・応答を終えています」としか出ておらず、**このまま消えるのか残るのかが読み取れなかった。**

出せるのは`reap-sessions.sh`だけで、判定材料のうちworktreeがcleanか・push済みかは
サブPCのファイルシステムにしか無い。**画面側で同じ判定を組み立て直すと必ずずれ、終わらない
セッションに終了予告が出る。** そこで判定はここに1つだけ置いたまま、結論だけを運ぶ。

1. `reap-sessions.sh`が「条件は揃った・猶予待ち」と判定したセッションに`<セッション名>.reap`
   （`<畳む予定のepoch> <理由コード>`）を書く。**書くのは`hold_until_reap`の1か所だけ**で、
   条件を満たさなくなったセッションでは`reap_one`の入口で消える（作業が再開したセッションに
   終了予告が残らない）
2. pollerが`report_sessions`でそれを読み、`reapAt`・`reapReason`として報告する（判定はしない）
3. issue-deckが`DispatchSession`へ保存し、`describeSessionReap`が「あと3分」（残り1分未満なら
   「まもなく」）と理由の1行に直す（`src/lib/dispatch/issue-session.ts`）

- **猶予（条件4）を条件の最後に移した。** 以前は`Stop`からの経過時間で先に足切りしており、
  猶予が過ぎるまで「畳む条件を満たしているのか」が分からなかった。増えるのは猶予待ちの
  セッション1本あたり毎巡1〜2回の`gh`で、猶予を過ぎた後は従来も毎巡叩いていた。
- **理由は文言ではなくコードで運ぶ**（`ISSUE_CLOSED`・`PR_MERGED`・`HANDOFF_PR_OPEN`・
  `HANDOFF_NO_PR`・`LOCAL_PR_OPEN`・`QUESTION_CLOSED`・`QUESTION_IDLE`・`WORKTREE_GONE`）。画面の文言をスクリプト側に持たせると、
  同じ状態がログと画面で2通りの言い方になる。**知らないコードは画面側で落とす**（報告ごと弾くと、
  そのホストのセッションが全部「消えた」と判定される）。
- **ピルは残り時間だけを言う**（#2473）。「あと3分で自動終了」ではなく「あと3分」で、残り1分を
  切ったときも「まもなく」とだけ出す。なぜ終わるのか・畳まれた後どうなるかは同じ関数の`detail`が
  「このまま操作が無ければ自動で終了します。」まで含めて持っており、短い方で繰り返すと同じことを
  2度言うことになる。**片方だけ「自動終了」を残さない**（同じピルが残り時間によって長さの違う
  言い方になる）。
- **期限を2分以上過ぎた予定は画面に出さない。** 回収を止めている（`SESSION_IDLE_MINUTES=0`）・
  pollerが古い・落ちている場合、畳まれないまま予定だけが残る。出し続けると、いつまでも
  終わらない終了予告になる。
- **`--dry-run`は`.reap`を書かない**（何も変えない道具という性質を保つ）。代わりに
  `残します: …（あと約3分・PR_MERGED）`のように残り分数を表示に出すので、手元で確かめられる。

### 手作業セッションはOPENのままでも放置で畳む（#1648・#4973）

手作業セッションには「終わった」と分かる事実（PR・マージ）が無いため、条件6・7の代わりに
**手作業Issueの状態**で決める（この経路はもともと横断質問セッション〈#1454・#5051で撤去〉のために
作ったもので、`kind=manual-step`だけが通る。実装セッションの条件は変えていない）。

| 状態 | どうなるか |
| --- | --- |
| 手作業IssueがCLOSED | 畳む（猶予は`MANUAL_STEP_SESSION_IDLE_MINUTES`） |
| OPEN・`MANUAL_STEP_SESSION_IDLE_MINUTES`（既定720）以上放置 | **畳む**（#4973） |
| OPEN・`MANUAL_STEP_SESSION_IDLE_MINUTES=0` | 残す（この経路を無効にする指定） |

画面へ出す理由コードは`QUESTION_CLOSED`・`QUESTION_IDLE`のまま（横断質問の名残。pollerとの互換のため
名前を変えていない）。

- **畳んでも失うのは会話の文脈だけ。** worktreeもコミットも持たず、進み具合は本文のチェックに残っている。
- **共通ゲート（条件3・`Stop`以外は畳まない）はそのまま。** 承認プロンプト待ち・作業中の
  セッションは残るので、作業の途中で畳まれることはない。
- **すぐ畳みたいときは画面の「終了」。** Issue詳細のセッション表示の「終了」がIssueをopenのまま
  セッションだけ畳む操作にあたる。
- **畳まれた手作業セッションは`--continue`ではなく`--resume <sessionId>`で戻る**（#4231。仕組みは
  #3033）。cwdがIssue間で共有されているため、`--continue`は別の会話を拾いうる。代わりに
  `SessionStart`フックがIssueごと（tmuxセッション名）に控えたsessionId
  （`.claude-session`）だけを渡す。控えが無い・履歴が消えているときは新しい会話で始まる。
  画面の入口は終了した行の「セッションを復旧」。

### 畳んだ後に追加指示が来たら

**畳まれた後は、画面から起動し直せば前回の会話の続きから再開する**（Claude Codeは#1541、
Codexは#2520。**手作業セッションだけは`--continue`でなく控えたsessionIdの`--resume`**。上記のとおり）。
Claude Codeはworktreeのcwdを`--continue`で拾い、session idを持たない。Codexは
`SessionStart`フックがホスト内へ残したIssueごとのUUIDを`codex resume`へ渡す。

`--recreate`でworktreeを作り直した場合と、`ISSUE_DECK_CLAUDE_RESUME=0`を渡した場合は、
**従来どおり新しい会話で始まる**（作り直したのに古い前提が戻ると、そちらの方が事故になる）。

再開の目印は起動時の出力で、Claude Codeは`前回の会話を引き継ぎます（--continue）`
（質問セッションは`（--resume）`）、Codexは
`前回の会話を引き継ぎます（codex resume）`の行が出る。

猶予（条件4）と`11.local`（条件5）で「まだ触る可能性がある間」を残す設計は変えていない
（`11.local`が効くのは引き渡し済みの経路だけになった。#2474）。#1178 ではPRのマージ後に追加指示が
来て同じセッションを再利用した実績があるが、これは畳まれた後でも起動し直しで同じことができる。

**生きている間の追加指示は画面から送れる**（#1012）。Issue詳細のセッション表示の「追加指示」で、
人が書いた1行を3段階プロトコルで入力欄へ流す。承認プロンプト・選択フォームの表示中や、入力欄に
打ちかけがあるときは送らずに見送り、理由が画面に出る
（[subpc-dispatch.md](subpc-dispatch.md#走っているセッションへ追加指示を送る1012)）。
**Codexで起こしたセッションへは`codex queue`で積む**（#2519）。走っているターンは止まらず次の
ターンの頭に届き、起動直後のディレクトリの信頼確認に答えるまでは押せない（[codex.md](codex.md)）。

**`11.local`を外さないまま止まったセッションは、引き渡し済みの経路では畳まれない。**
`00.check-user`で人へ引き上げて止まっているセッションが該当する。これは意図した挙動で、
人が見るまで残す。**ただしIssueがCLOSEDになった・`issue-<番号>`のPRがマージされた場合は、
`11.local`が付いたままでも畳む**（#2474）。

## Tailscale経由でスマホから画面を見る

WSLで必要だったLANアクセス設定（`setup-lan-access.sh`）は、WSL2の内部NATを越えるための
**Windows側**のポートフォワーディングとファイアウォール規則で、素のLinuxには対応物が無い。
`start-issue.sh`は`powershell.exe`が無い環境を検出してスキップする（`ISSUE_DECK_SKIP_LAN_SETUP`を
渡す必要はない。渡した場合も従来どおりスキップする）。

### 待ち受けは`127.0.0.1`に閉じる（#1526）

**開発サーバーの待ち受けアドレスの既定は`127.0.0.1`で、外から開くのは`tailscale serve`のURL経由に
一本化してある**（`scripts/dev.sh`）。`next dev`自体の既定は全インターフェース（`::`）で、tailnetにも
同一LANにもそのまま出てしまう。

以前（#1178）はその既定を「Tailscale経由でスマホから見るための既定」として受け入れ、閉じるほうを
例外にしていた。**しかし閉じる側が条件付きだったため、条件を満たさない起動が意図せず外へ出ていた。**

| 以前の「閉じる」条件 | 満たさない例 |
| --- | --- |
| `run-issue-session.sh`が`ISSUE_DECK_DEV_HOST=127.0.0.1`をexport（`tailscale serve`が使えるホストのみ） | 手で`pnpm dev`を叩き直した起動 |
| `dev.sh`が`tailscale_serve_published <ポート>`を見て閉じる（#1329） | serveを張っていないポート（`23.preview-required`でないセッション）・#1329より前に作られたworktree |

#1526で実際に見つかったのは、issue-1309のdevサーバーだけが`*:5309`で待ち受け、**tailnet上の他端末から
到達できていた**という状態だった。そのworktreeの`scripts/dev.sh`は#1329より前の版で、閉じる判定を
そもそも持っていない。

そこで**既定と例外の向きを反転させた**。未指定なら閉じ、開けたいときだけ`ISSUE_DECK_DEV_HOST`で
明示する。

```bash
ISSUE_DECK_DEV_HOST=:: pnpm dev   # 従来どおり全インターフェースに出す
```

- **`0.0.0.0`は全インターフェースではない。** IPv4だけに絞られ、tailnetのIPv6アドレスからは
  見えなくなる。全部に出したいなら`::`を渡す。
- 閉じている間は`setup-lan-access.sh`（WSLのポートフォワーディング）も**行わない**。転送先が
  `<WSLのIP>:<ポート>`なので、閉じたまま設定しても繋がらず、繋がらない理由がどこにも出ない。
  LAN内から直に叩きたいときは`ISSUE_DECK_DEV_HOST=0.0.0.0`を指定する（案内は起動ログに出る）。

#### 古いworktreeには遡って効かない

**worktreeは分岐した時点の`scripts/dev.sh`を持ち続ける。** #1526の時点で、閉じる判定を持たない
worktreeが125件中65件あった。セッション経由の起動は`run-issue-session.sh`が
`ISSUE_DECK_DEV_HOST`を無条件にexportするので塞がる（この変数は#1178から解釈されるため、
古い`dev.sh`にも効く）が、**そのworktreeで手で`pnpm dev`を叩く経路は塞げない。**

そこで`scripts/reap-dev-servers.sh`の`warn_wildcard_listening`（pollerが1巡ごとに呼ぶ・#1526）が、
待ち受けを見てワイルドカード（`*` / `0.0.0.0` / `[::]`）なら警告を出す。判定は
`dev_server_wildcard_listening`（`scripts/lib/dev-server.sh`）が持ち、**具体的なtailnetアドレス
（`100.x` / `[fd7a:...]`）は`tailscale serve`自身の待ち受けなので拾わない。**

- **`/proc`の走査（#1525）とは別に、`ss -tlnp`から入る。** `/proc`の走査はargvの位置から
  入るためポート番号を持たず、`dev_server_wildcard_listening`にそのまま渡せない。ここは
  `ss -tlnp`から入るため、**実際にポートを掴んでいるものは必ず通る**（PIDファイルの有無にも
  `/proc`走査の猶予・tmuxセッション判定にも依らない）。
- **止めはしない。** 判断材料はtmuxセッションの有無と猶予だけに保つ（画面確認中のものを
  誤って撃たない）。孤児かどうかとは独立に、確認したすべての開発サーバーについて見る。
- **worktreeのログには書かない。** ログのmtimeは`reap-dev-servers.sh`のアイドル判定の材料なので、
  ここで書くとアイドルでの回収が永久に成立しなくなる。警告はpollerの実行ログに残る。
- 警告が出たら、そのworktreeで`git merge origin/develop`して`dev.sh`を新しくするか、worktreeを
  作り直す。

### それでも`tailscale serve`を通す（#1265）

**「全インターフェースを待ち受ける」のはNext.jsの挙動で、全リポジトリの前提にはできない。**
汎用ランチャー（#1224）が起こすのはリポジトリごとに違う開発サーバーで、Viteのように既定が
localhostのみのものがある。そこで`23.preview-required`のセッションでは
`scripts/lib/tailscale-serve.sh`が一律に`tailscale serve`を通し、**待ち受けが何であっても同じ
形のURLになる**ようにしている。

```bash
sudo -n tailscale serve --bg --http=<ポート> localhost:<ポート>
```

実測して分かっていること（#1261・#1265）。

| 項目 | 結果 |
|---|---|
| 全インターフェースを待ち受けている状態でserveを足す | **競合しない。** エラーも出ず、FQDNでのアクセスは通る |
| 逆順（serveが残っている状態で開発サーバーを起こす） | **`EADDRINUSE`で起動できない**（#1350で遭遇）。待ち受けを`127.0.0.1`へ倒して避けている（#1329）。詳細は下記 |
| 生IPでのアクセス | **404になる。** serveがtailnet IPのそのポートを取り、Hostヘッダーで振り分けるため |
| HTTPS | `CertDomains: None`（未有効）のため`--https`は使えず**`--http`一択** |
| 権限 | `OperatorUser: None`のためsudoが要る。`/etc/sudoers.d/tailscale-serve`で`serve`だけNOPASSWDにしてある |

**生IPが404になるのは実害が無い。** 出すURLは常にFQDN（`http://<ホスト名>.<tailnet>.ts.net:<ポート>`）で、
Supabaseのリダイレクト許可リストもホスト名の形でしか通らない（生IPは元から使えない）。

撤去は`run-issue-session.sh`のcleanupが行い、trapを通れずに残った分は
`scripts/reap-dev-servers.sh`が**転送先（`localhost:<ポート>`）に待ち受けの無いserveを孤児として**掃く。

**順番が逆になると起動しない。** serveだけが残っているポート（掃かれる前や、前のセッションの
残骸）で`pnpm dev`を起こすと、`listen EADDRINUSE :::<ポート>`で落ちる。serveはtailnet IPを
**具体的なアドレスとして**掴んでいる（`ss -ltnp`に`100.x.x.x:<ポート>`と`[fd7a:...]:<ポート>`が並ぶ）
のに対し、`next dev`は既定で`::`＝全アドレスを要求するため、IPv6側でぶつかる。逆順（serveを
後から足す）が競合しないのは、serveの側が「使われていない特定アドレス」を取りに行くだけだから。

#### serveが出ているポートでは待ち受けを`127.0.0.1`へ倒す（#1329）

上の順序依存は、**初回だけ成功して起こし直せない**という形で表に出た。セッションは
「devサーバー→serve」の順で始まるので初回は通るが、devサーバーだけがアイドルで回収される
（#1223）と、次に`pnpm dev`を叩いたときはserveが残っている側の順序になる。tailnetへ公開して
いるworktreeでは、案内どおりのコマンドがそのまま失敗していた（`23.preview-required`の画面を
出せなくなる）。

そこで**serveが出ているポートでは待ち受けを`127.0.0.1`に閉じる**ことにした。競合しなくなり、
順序に依存しなくなる。

**この条件付きの判定は#1526で不要になった**（待ち受けの既定そのものが`127.0.0.1`になったため）。
`scripts/dev.sh`はもう`tailscale_serve_published`を見ておらず、より広い既定が同じ効果を持つ。
ここは経緯として残す。今の担当は次のとおり。

| 場所 | 何をするか |
|---|---|
| `scripts/dev.sh` | `ISSUE_DECK_DEV_HOST`が未設定なら`-H 127.0.0.1`を渡す（#1526）。あわせて`tailscale serve`も張り直す（#1363・後述）。**手で`pnpm dev`を叩き直す経路**はここだけで完結する |
| `scripts/run-issue-session.sh` | 開発サーバーを起こす前に`ISSUE_DECK_DEV_HOST=127.0.0.1`をexportする（#1526で無条件にした）。セッション開始時点から閉じるので、そもそもぶつかる状態を作らない。**#1329より前に作られたworktreeにも効く**唯一の経路 |

- **serveは`localhost:<ポート>`へproxyするので、閉じてもtailnetのURLからは従来どおり見える**
  （#1350で実測）。`pnpm dev`で起こし直せば、tailnetのURLもそのまま復帰する（張り直しは
  `scripts/dev.sh`が行う・#1363）。
- **serveを張る順番は変えていない。** 先に張ると、`ISSUE_DECK_DEV_HOST`を見ない他リポジトリの
  開発サーバー（汎用ランチャー・#1224）が起動できなくなる。あちらは従来どおり
  「devサーバー→serve」の順で、待ち受けもそのリポジトリの既定のまま。
- `tailscale serve`が使えないホスト（メインPCのWSL等）でも、**待ち受けは閉じる**（#1526で
  ホストによる分岐をやめた）。そのぶんtailnetから直接は見えなくなるので、外から見るなら
  `ISSUE_DECK_DEV_HOST=::`を明示する。
- 閉じている間は、**tailnet以外（同一LANの生IP・sslip.io）からは見えない**。サブPCで別端末から
  見る経路はserveのFQDNなので実害は無いが、LAN内から直に叩きたいときは
  `ISSUE_DECK_DEV_HOST`を明示するか、serveを外す。

#### 孤児の判定は「転送先に待ち受けが居るか」で行う（#1403）

**「そのポートに待ち受けが居るか」では判定できない。** `tailscale serve`自身がtailnetの
アドレスでそのポートを待ち受けるため、serveが残っている限り`ss`には必ず行が出る。当初の実装は
行の有無で現役と判定しており、**孤児を一件も撤去できていなかった**。2026-08-14に16件が滞留し、
上記のとおり、そのポートを使うworktreeでは`pnpm dev`が`EADDRINUSE`で起動できなくなっていた。
**ポートはworktreeごとに固定（ベース値＋Issue番号）なので、詰まったポートは再利用のたびに
詰まり続ける。**

判定は`dev_server_loopback_listening`（`scripts/lib/dev-server.sh`）が持ち、`ss -tlnH`の
**Local Address列（4番目のフィールド）だけ**を見て、ループバック（`127.x` / `[::1]`）か
ワイルドカード（`*` / `0.0.0.0` / `[::]`）に張られたものだけを転送先と数える。

```
# serveだけが残っているポート（＝孤児）
LISTEN 0 4096               100.81.154.79:5403 0.0.0.0:*
LISTEN 0 4096 [fd7a:115c:a1e0::7701:9acb]:5403    [::]:*

# next devが上がっているポート（＝現役）。ワイルドカードなので `*:5403` に見える
LISTEN 0  511                           *:5403     *:*
```

**行全体をgrepしてはいけない。** IPv4の行はPeer Address列が`0.0.0.0:*`なので、`0.0.0.0:`を
含む正規表現はserve自身の行にも当たり、やはり全件が現役判定になる。

**撤去は2回連続で孤児と判定したときだけ行う。** `run-issue-session.sh`は開発サーバーを起こした
直後にserveを張るが、`next dev`が実際にbindするまでには数秒かかる。pollerの1巡（既定60秒）が
その隙間に当たると、起動中のセッションのserveを外してしまう。そこで1回目は
`~/apps/issue-deck-worktrees/.dev-servers/orphan-serve-strikes`へ記録するだけにしている
（手で流して即座に片付けたいときは2回続けて実行する。`--dry-run`はこの記録を書き換えない）。

#### 起こし直しでは`tailscale serve`を張り直す（#1363）

**「開発サーバーだけが止まる」と、公開のほうも巻き添えで消える。** アイドルで回収された（#1223）
ポートは転送先（`localhost:<ポート>`）に待ち受けが無くなるので、上の孤児判定（#1403）が
2巡（pollerの既定で約2分）でserveを撤去する。セッション自体は生きていても撤去される
（**ポートからIssue・セッションを逆算しない**という判定の建て付け上、区別できない）。

ところが**serveを張るのはセッションの起動経路だけ**（`run-issue-session.sh`・
`start-preview-dev.sh`）で、プロンプトが案内する起こし直し（`cd <worktree> && pnpm dev`）には
その一手が無かった。結果として次のようになっていた。

1. アイドルで開発サーバーが停止する（#1223）
2. 約2分後、`reap-dev-servers.sh`がそのポートのserveを孤児として撤去する（#1403）
3. 案内どおり`pnpm dev`で起こし直すと、localhostでは見えるが**tailnetのURLは死んだまま**
4. issue-deckの画面にはセッション開始時に報告されたtailnetのURLが出たままなので、
   `23.preview-required`で別端末（スマホ）から開く導線が、気づかないうちに切れている

そこで**`scripts/dev.sh`が起動時に`tailscale serve`を張り直す**。serveの公開は同じ内容なら
何度張っても同じなので、セッションの起動経路から呼ばれて二重に張っても害は無い。

- **待ち受けを開けているとき（`ISSUE_DECK_DEV_HOST`が非ループバック）は張らない。** serveは
  tailnetアドレスを具体的に掴むため、`::`を要求する`next dev`より先に張ると`EADDRINUSE`になる
  （上の順序の話がそのまま当てはまる）。開けているならtailnetからは直接届く
- `tailscale serve`が使えないホスト（メインPCのWSL等）では黙って何もしない。公開そのものを
  止めたいときは`ISSUE_DECK_TAILNET_PUBLISH=0`を渡す
- 出す行の文面は`run-issue-session.sh`と同じ（`開発サーバーをtailnetへ公開しました: <URL>`）。
  プロンプトが「起動ログのこの行を見る」と案内している（`scripts/start-issue.sh`）ため揃える
- **issue-deckへの報告（`report_preview_url_to_issue_deck`）はしない。** ホスト名もポートも
  変わらないのでURLは同じで、画面に出ている値は元から正しい。死んでいたのは実体のほうだけ

`EADDRINUSE`そのもの（#1363の起票時の現象）は#1526で待ち受けを`127.0.0.1`に閉じたときに解消済み。
実測でも、serveを先に張ってから`127.0.0.1`にbindしても衝突せず、serveの転送先（`localhost`）は
IPv4のループバック待ち受けに解決される。

### allowedDevOriginsに載せる必要がある

localhost以外のホスト名で開くと、開発サーバーの内部リソース（`/_next/*`とHMRのWebSocket）が
**403で弾かれる**。`next.config.mjs`の`allowedDevOrigins`に載っているホストだけが通る。

```ts
allowedDevOrigins: ["localhost", "127.0.0.1", "**.sslip.io", "**.ts.net", ...extraDevOrigins]
```

**ワイルドカードは末尾の`**`だけが複数ラベルに一致する**（`*`は1ラベルのみ）。Next.jsの実装
（`server/app-render/csrf-protection.ts`）がドット区切りで後ろから突き合わせるためで、
`*.sslip.io`では`172.20.5.3.sslip.io`に一致しない（`*`が`3`に当たった時点で`172.20.5`が余る）。
既存の`*.sslip.io`もこの理由で効いていなかったため、あわせて`**.sslip.io`に直した。

MagicDNSの短い名前（`subpc`）や生のtailnet IP（`100.x.x.x`）で開く場合はワイルドカードに当たらない。
`.env.local`の`ISSUE_DECK_DEV_ALLOWED_ORIGINS`にカンマ区切りで足す（開発サーバーにしか効かない）。

### 開発サーバーでログインできないとき（#1419）

ログインボタンを押すと`https://ci-placeholder.supabase.co/auth/v1/authorize?...`へ飛んで画面が
真っ白になっていた。**サブPCの本体チェックアウトの`.env.local`に、CIワークフローが使うダミー値
（`https://ci-placeholder.supabase.co` / `ci-placeholder`）がそのまま入っていた**のが原因。

ログインに要るのは次の3つで、**どれが欠けても最後まで通らない**。

| 設定 | 場所 | 欠けたときに起きること |
|---|---|---|
| `NEXT_PUBLIC_SUPABASE_URL`・`NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` | `.env.local` | `signInWithOAuth()`が存在しないホストへ飛ばし、画面が真っ白になる |
| ログイン許可（StatusHub管理画面） | StatusHub（`ACCESS_API_URL`、共有トークン`ISSUE_DECK_ACCESS_APP_TOKEN`） | 認証は通るが判定APIが許可せず、全員拒否になる。旧`ALLOWED_EMAILS`は参照されない（#4022） |
| リダイレクト先の許可 | issue-deckの設定画面（フリート運用 > Supabase Redirect URLs。#3568）またはSupabaseダッシュボード（Redirect URLs） | Supabase側で弾かれ、コールバックまで戻ってこない。**worktreeごとにポートが違う**ため`http://<ホスト名>.<tailnet>.ts.net:*/auth/callback`のようにポートをワイルドカードで登録する |

気づけるようにしてあるのは2箇所（#1419）。判定の実体は`src/lib/supabase/config.ts`。

- **ログイン画面**: 未設定ならボタンを押せなくし、どのキーが足りないかをカード内に出す。
- **開発サーバーの起動ログ**: `scripts/dev.sh`が起動時に警告を1行出す（`.dev-servers/issue-<番号>.log`の
  先頭付近に残るので、画面を開く前に気づける）。起動自体は止めない。

**直す場所は本体チェックアウト（`~/apps/issue-deck/.env.local`）。** worktreeの`.env.local`は
そこからのコピーなので、本体がダミー値だと以降作るworktreeすべてが同じ状態になる。既存worktreeへは
`scripts/lib/env-file-sync.sh`がセッションの再開時に追従させる。**通常は既存キーの値に触らないが、
CI用プレースホルダ（`ci-placeholder`）が入っている値だけは本体の実値で置き換える**（誰も意図して
入れない値のため）。反映にはそのworktreeのセッションを起こし直す（＝開発サーバーの再起動）が要る。

### 開発サーバーにデータが出ないとき（#1473）

ログインまで通っても、**開発DBは既定で空なので画面には何も出ない。** これは異常ではなく既定の状態で、
`23.preview-required`で画面を見ようとすると空の一覧を見ることになる。

原因は「開発環境ではデータを取れない」ではなく設定漏れ。**`.env.local`のGitHub App設定がCI用の
ダミー値（`GITHUB_APP_ID="123456"` / `NEXT_PUBLIC_GITHUB_APP_SLUG="ci-placeholder"`。`ci.yml`と同じ値）の
まま**で、GitHub Appのインストール導線が成立せず`GithubInstallation`を1件も作れない。
`POST /api/sync/issues`は`db.repository`を走査する作りなので、再同期しても永久に0件のままになる。
`PROJECT_V2_OWNER`/`NUMBER`も未設定で、仮にIssueがあっても進捗は全件「未着手」になる。
**#1419で直したのはSupabase側だけ**で、GitHub App側は残っていた。

**worktreeごとにDBは分かれていない。** 全worktreeの`DATABASE_URL`が同じ`app_issue_deck_dev`を指すため、
一度入れれば全worktreeの開発サーバーから見える。

**裏返しとして、他のworktreeが流したマイグレーションで自分の画面が落ちることがある**（#1772）。
テーブルを落とすマイグレーションを持つブランチで`pnpm db:migrate:dev`が走ると、まだそのブランチを
取り込んでいないworktreeでは`PrismaClientKnownRequestError` `P2021`（table does not exist）になり、
ページが500やエラー画面になる。**`prisma migrate status`は「up to date」と答える**——自分のブランチの
マイグレーションはすべて適用済みで、他ブランチのぶんは知らないため、これでは気づけない。
開発サーバーのログに出る`P2021`と`meta.table`を見て、自分のブランチが持つ該当マイグレーションを
流し直せば直る（例: `npx prisma db execute --file prisma/migrations/<名前>/migration.sql --schema prisma/schema.prisma`）。
最終的にはdevelopを取り込めば揃うので、**画面確認の前にdevelopとの差分を見ておくと早い。**

見た目・操作の確認だけならダミーデータで足りる。

```bash
pnpm db:seed:dev
```

- CIが使っているダミーデータ（`scripts/ci-seed-user.mjs`・`scripts/seed-ci-db.mjs`）をローカルから
  投入する薄いラッパー（`scripts/seed-dev-db.sh`）。リポジトリ5件・Issue 56件が入り、進捗はカンバンの
  全列へ散る（`SEED_PROFILE=dev`のときだけ効く後処理。**未設定時の挙動はCIと同じで変わらない**）。
  末尾5件のうち4件は手作業Issue（`71.manual-step`）のサンプルで、`## 前提条件`が進捗の違うIssueを指している。
  **前提待ちのものと、いま実行できるものが1件ずつ**入るので（#1763）、Issue詳細の「前提条件の状況」
  （#1705）だけでなく、左メニューの件数（いま実行できる数）・一覧のヘッダーの内訳・行のアイコンの
  出し分けも実物で確かめられる。**3件目はサブPCで実行する手作業**（#1828）で、手作業アシスタントの
  代行実行（「承認して実行」）が出る唯一のサンプル。**2つ目の手順にはコマンドを置いていない**ので、
  代行できない手順の見え方も同じ本文で確かめられる。**残り2件は実施順序（#2003）の組**で、
  一般のIssue（`51.improvement`・Implementation）が手作業Issueを`## 前提条件`で待っている。
  上の3件とは向きが逆なので、これが無いとIssue詳細の「実施順序」セクションも「このIssueの完了を
  待っているIssue」も出ない。手作業側の`## 関連`には起点として一般Issueが書いてあり、
  **起点から補った前提が取り消される**（＝手作業は「いま実行できる」側になる）ところまで確かめられる。
- `CI_LOGIN_BYPASS_SECRET`が空なら生成して`.env.local`へ書き込む。**書き込まれた場合は開発サーバーを
  起こし直す**（`next dev`は起動時にしか`.env.local`を読まない）。
- 起こし直すと、ログイン画面に「開発用ダミーユーザーでログイン」ボタンが出る。Supabase Authを経由せず、
  ダミーデータに紐づくバイパス用ユーザー（`ci-screenshot-bot`。無人実行のCIログインバイパス用に
  導入された名残の識別子で、スクリーンショット撮影機能自体は廃止済み・#2883）で入る。仕組みは
  CIの無人実行と同じCookie（`src/lib/ci-auth-bypass.ts`）で、**`NODE_ENV=production`では常に無効**。
- 接続先がローカル（`localhost`/`127.0.0.1`）でなければ投入せず中止する。既存行を書き換える処理を含むため。

**Pull Request一覧・PR詳細だけは、シードしてもローカルでは実物を出せない**（#2942）。Issueと違い
PRはDBキャッシュを持たず、`GET /api/pull-requests`が**リポジトリごとにGitHubへ都度問い合わせる**
（`docs/code-map.md`「PR一覧（`/api/pull-requests`）はキャッシュせず都度GitHub APIから取得する」）。
シードが入れるのは実在しない`ci-dummy-org/sample-repo-1`〜`5`なので、応答は必ずこうなる。

```json
{"pullRequests":[],"fetchedAt":"...","failedRepositories":["ci-dummy-org/sample-repo-1", ...]}
```

画面には「取得できなかったリポジトリがあります」と空の一覧が出るだけで、**行が1つも描かれない**。
`.env.local`のGitHub App設定を実物にしても、そのAppがインストールされたリポジトリが要る。
したがって**PRの行の見た目を変えたときは、開発サーバーではなくjsdomのレンダリングテスト
（`pull-request-list.test.tsx`など）で確かめる**。開発サーバーで確かめられるのは
「`/dashboard?pane=pull-requests`が200で返り、ペインとヘッダーが描画される」ところまで。

**自動実行（#1869・#1882）の見た目はシードだけでは出ない**（#2119）。`db:seed:dev`が入れるのは
手作業Issueの本文までで、`ManualStepRun`の行は作らない。「ユーザーの作業待ち」の帯に出る自動実行の
バッジと一覧（`manual-step-run-badge.tsx`）を実物で見たい場合は、シードのあとに`ManualStepRun`を
直接入れる（`repositoryFullName`＋`issueNumber`が一意キー。`doneLines`は流し終えた行番号のJSON配列）。
**`status: "RUNNING"`で入れても、画面が読んだ時点で`PAUSED`／`pausedReason: "USER"`へ倒れる**
——`listManualStepRunViews`が読むついでに`syncManualStepRun`を通し、対応する代行実行ジョブが
無い実行は「人が実行する手順で待っている」と解釈するため。走っている見た目まで作りたいなら
`DispatchJob`も併せて要る。確かめ終えたら入れた行は消す（開発DBは全worktreeで共通）。

**Issueコメントから組み立てる表示も、シードでは出ない**（#2855）。ダミーリポジトリ
（`githubRepositoryId: 900000001`）には実インストールが無くGitHubからコメントを取れないため、
レビュー結果のバッジ（`GET /api/issues/code-review-reports`）のような**コメント由来の表示は
開発サーバーでは空のまま**になる（取得口自体は200と空配列を返すので、エラーとしては現れない）。
一覧に並ぶかどうか・件数表記・レイアウトはダミーのIssue行を入れれば確かめられるので、
**「並び」と「中身」を分けて確かめる**とよい。

- 並び・件数: 開発DBへ該当するタイトルのIssue行を直接入れ、`curl`で取った画面を`grep`する
  （確かめ終えたら消す。開発DBは全worktreeで共通）
- 中身: **実データを`gh api`で取って純粋関数へ流す。**
  `gh api repos/<owner>/<repo>/issues/<番号>/comments --jq '[.[]|{body}]' > /tmp/comments.json`で
  保存し、一時的なvitestから読み込んで結果をファイルへ書く（テスト中の`console.log`は
  `vitest run`の出力に出ない。`docs/code-map.md`）。画面を経由せずに、実物の書式で
  読めているかを確かめられる

**アーティファクト（#2154・#2210）もシードだけでは出ない**（#2210）。`db:seed:dev`は
`SessionArtifact`の行を作らず、受け口の`POST /api/dispatch/sessions/artifact`は`DISPATCH_SECRET`で
認証するが、**worktreeの`.env.local`にはこの値が無い**（本体チェックアウトからコピーされない）ので
ローカルからは叩けない。「アーティファクト」カード・重ね表示・単独ページ（`/artifacts/<id>`）を
実物で見たい場合は、**HTMLファイルとDBの行を手で用意する**——`uploads/artifacts/`へ中身の
SHA-256（`<64桁>.html`）の名前で書き、同じ名前を`storedFilename`に入れて`SessionArtifact`を1行作る
（`repositoryFullName`＋`issueNumber`＋`sourceKey`が一意キー。`sourceKey`は`sourcePath`のSHA-256の
先頭32桁）。**ファイル名を中身のハッシュにしないと配信が404になる**（`STORED_FILENAME_PATTERN`で
弾かれる）。確かめ終えたら入れた行は消す（開発DBは全worktreeで共通）。

**ダミーで埋まらない範囲がある。** 次はGitHub APIと実インストールが要るので、ダミーデータでは空のまま。

| 埋まる | 埋まらない |
| --- | --- |
| Issue一覧・Issue詳細・カンバン・検索 | PR一覧（`/api/pull-requests`）・ブランチ |
| ラベル・進捗（DBキャッシュの値） | サブIssue（`/api/issues/sub-issues`） |
| コメント（ダミーリポジトリ向けの短絡が`/api/issues/comments`にある） | 再同期（`POST /api/sync/issues`）・Webhook・Projectsへの進捗書き込み |

ここまで含めて実データで見たい場合は、開発用GitHub Appの設定が要る（`PREVIEW_MODE=true`を併用して
書き込み系APIを塞ぐこと。`src/lib/preview-mode.ts`）。実物が無くても見た目だけ確認したい場合は
`25.artifact-required`（[labels.md](labels.md)「見た目のアーティファクト要否をIssueラベルでトグルする」）。

#### 書き込み系APIを`curl`で確かめるときは`PREVIEW_MODE`を一時的に外す（#1828）

**worktreeの`.env.local`には`PREVIEW_MODE=true`が入っている**（本体チェックアウトからコピーされる）。
このとき`POST`・`PATCH`・`DELETE`のAPIは中身を実行せず`{"error":"preview_mode_forbidden"}`（403）を
返すため、**書き込み系の経路は「認証は通ったのに何も起きない」形で確かめ損なう。**

- 外すときは`.env.local`を書き換えて開発サーバーを起こし直す。**`PREVIEW_MODE=false pnpm dev`のように
  プロセス環境変数で上書きしても効かない**（`next dev`は`.env.local`を読み直して上書きする）
- **確かめ終えたら必ず戻す。** 開発サーバーは実データのGitHubトークンを持ちうるため、
  塞いだままにしておく方が既定として安全
- ダミーデータ（`pnpm db:seed:dev`）だけを相手にしている間は、外しても書き込み先は開発DBに閉じる
- **外さずに済ませる手もある**（#2444）。確かめたいのが「積む処理の分岐」（拒否理由・`activeKey`の
  unique制約など）だけなら、受け口ではなく**ライブラリの関数を直接呼ぶ**。`src/`配下に一時的な
  テストを置いて`vitest`で流せば、開発用DBに対して実際の分岐まで通せる。`.env.local`を触らないので
  戻し忘れが起こらない。**`vitest`はNext.jsと違って`.env.local`を読まない**ため、`DATABASE_URL`は
  自分で渡す（確かめ終えたら一時ファイルは消す）

  ```bash
  DATABASE_URL="$(grep -m1 '^DATABASE_URL=' .env.local | cut -d= -f2- | tr -d '\"')" \
    npx vitest run src/lib/<領域>/<一時ファイル>.check.test.ts
  ```

### 認証の背後にある画面をコマンドだけで確かめる（#1656）

**subpcにGUIは無く、SupabaseのOAuth（GitHub/Google）は外部サイトでの同意を必ず経由する。**
エージェントはログインを完了できないので、画面検証は上の「開発用ダミーユーザーでログイン」から
入る。ブラウザを開かなくても、Cookieを持ち回れば`curl`だけでログイン後の画面まで取得できる。

```bash
# 未ログインの挙動（保護ページはログイン画面へ戻る）
curl -s -o /dev/null -w '%{http_code} -> %{redirect_url}\n' http://localhost:<ポート>/dashboard

# 開発用ログイン（303 -> /dashboard なら成功。404ならシークレットが空）
curl -s -c /tmp/cookies.txt -o /dev/null -w '%{http_code} -> %{redirect_url}\n' \
  -X POST http://localhost:<ポート>/api/dev/login

# ログイン後の画面・API（Cookie無しだとAPIは401）
curl -s -b /tmp/cookies.txt -o /tmp/page.html -w '%{http_code}\n' http://localhost:<ポート>/dashboard
curl -s -b /tmp/cookies.txt -o /dev/null -w '%{http_code}\n' 'http://localhost:<ポート>/api/issues?view=all'
```

**`/api/dev/login`が404を返す・ログイン画面にボタンが出ないときは、そのworktreeの`.env.local`の
`CI_LOGIN_BYPASS_SECRET`が空。** `.env.local.example`はキーだけを空値で持っており、本体
チェックアウト側が空ならコピー元も空なので、**新しく作ったworktreeでは空から始まる**のが既定。
`pnpm db:seed:dev`が生成して書き込むので、上の手順どおり流してから開発サーバーを起こし直す。

全アプリ共通の手順（他アプリで導線が無いときの実装の形・守ること）は個人skill`auth-dev-login`に
まとめてある。**skillはローカルセッションにしか渡らない**ため、無人実行でも要る内容はここに書く。

## セキュリティ上の前提

プロトコルを登録すると、この起動経路は**任意のWebページから叩ける**ようになる。悪意ある
ページが`issuedeck://...`を仕込めば、ハンドラは呼ばれる。そのため次を守っている。

- URLは**全体一致の正規表現で検証**し、`owner`・`repo`は`[A-Za-z0-9._-]`、Issue番号は正の整数
  のみを通す。空白・引用符・`;`（Windows Terminalのサブコマンド区切り）・シェルのメタ文字は
  この時点で落ちる。
- `.`を許可文字に含めている都合で`.`・`..`自体は正規表現を通るため、別途弾く（パス走査の防止）。
- 同じ検証をWSL側の`start-local-session.sh`でも行う（多層防御）。
  **片側だけを緩めない。** 緩めた側が単独で穴になる。
- 検証を通った値以外は、コマンドラインへ一切埋め込まない。

起動されうる操作の上限は「issue-deckのworktreeを作り、devサーバーとClaude Codeセッションを
立ち上げる」ところまでで、任意コマンドの実行には至らない。ただしClaude Codeセッション自体は
起動してしまうため、**心当たりのないタブが開いたら閉じる**。

## 起動時のラベル付与（`11.local`・進捗ラベル）

ローカルセッションを起こした時点で、Issue側にも「ローカルで対応中である」「着手した」ことが
残るようにラベルを付ける。付ける場所は2箇所ある。

| 付ける場所 | 付けるもの | 目的 |
| --- | --- | --- |
| 画面のボタン（`src/components/dashboard/start-local-session-button.tsx`） | `11.local` | **起動前**に立てる。プロトコルハンドラを経てWSLに到達するまでの間も無防備にしないため |
| `scripts/start-issue.sh`（`prepare_issue`） | `11.local` ＋ 進捗ラベル | どの起動経路（ターミナル直叩き・ボタン・`/issue`）もここを通るため、付け忘れが起きない（#1096・#1097） |

スクリプト側の判定は、Issue取得時のJSONに入っているラベルから行う（判定のための追加のAPI
呼び出しはしない）。

- `11.local` — 付いていなければ付ける。無人実行（`claude-issue-dispatch.yml`）との二重起動を
  防ぐ停止フラグ（[branching.md](branching.md)）
- 進捗（Project Status） — `21.plan-required`が付いていれば`Planning`、無ければ`Implementation`を
  issue-deckの進捗報告API（`POST /api/progress`）へ報告する。
  **既に進捗が始まっている（`Ready`以外）場合は触らない。** 再開（後述）で2回目以降に起動した
  ときに、`Develop PR`まで進んだIssueを`Implementation`へ巻き戻さないため。現在の進捗は
  `GET /api/progress`で確認してから報告する

進捗ラベルは#991 Phase 5（#1010）で廃止したため、ローカルからも`gh issue edit`では進捗を
進められない。報告先と鍵（`APP_BASE_URL`・`PROGRESS_REPORT_SECRET`）は
**環境変数 → 本体の`.env.local` → `~/.config/issue-deck/dispatch.env`** の順に探す（#1236。
[scripts/lib/progress-report.sh](../../scripts/lib/progress-report.sh)）。**サブPCのチェックアウトは
アプリを動かすためのものではないため`.env.local`のキーが空のことがあり**、その場合は
サブPC側の設定ファイルが唯一の置き場になる（[subpc-dispatch.md](subpc-dispatch.md)）。
**どこにも無ければ報告せず案内だけ出す**（issue-deckの画面のボタン・カンバンから進める運用も
成立するため、起動を止める理由にしない）。

ラベル付与・進捗の報告に失敗しても起動自体は妨げない（起動できないより、記録が遅れる方が軽いという判断）。
ボタン経由では`11.local`の付与がスクリプト側と重複するが、二重に付けても害はない。

## 2回目以降は再開になる

同じIssueでもう一度ボタンを押すと、worktreeを作り直さずに**既存のworktreeでセッションを
開き直す**（#1076）。一度タブを閉じても戻れる。未コミットの変更が残っていれば件数を表示する。

作り直さないため、`git worktree add`と`.env.local`のコピーは行わない。`.env.local`は
ローカルで書き換えている場合があるので、既にあるものを尊重する（無いときだけ本体からコピー）。
ただし本体に後から足した環境変数が古いworktreeへ届かないままになるため、**本体の`.env.local`に
あってworktree側に無いキーだけは値ごと追記する**（#1099。既存キーの値は書き換えない）。
`pnpm install`とプロンプトの再生成は毎回行う（前者は数秒で終わり、後者はIssueに付いた
新しいコメントを取り込むため）。

想定外の状態のときは再利用せずに止める。

| 状態 | 挙動 |
| --- | --- |
| worktreeが存在しない | 新規作成 |
| `issue-<番号>`ブランチのworktreeがある | **再利用**（PRがマージ済みなら警告。後述） |
| gitの作業ツリーでないディレクトリがある | エラー終了（中身を確認して手動で削除する） |
| 別ブランチを開いている | エラー終了 |

前回のセッションがタブの強制終了などで開発サーバーを残していた場合は、再開時に停止してから
起動し直す。残ったままだとポートを掴んでいて`pnpm dev`が起動できないため。ただしこれは
**同じIssueを起こし直したときにしか効かない**対症療法で、残った分の回収は
[開発サーバーは終了時に止め、残った分は回収する](#開発サーバーは終了時に止め残った分は回収する)が担う。

## タブ名で「どのリポジトリのどのIssueか」を示す

タブ名は`<リポジトリ名> #<Issue番号>`（例: `issue-deck #1105`）にする（#1105）。Issueごとに
タブを開いて並行作業するため、タブを切り替えなくても中身が分かる必要がある。

設定箇所は起動の段階ごとに3つあり、後の段階が前の段階を上書きしていく。

| 段階 | 設定するもの | 実装 |
| --- | --- | --- |
| タブ（tmuxセッション）を開く | Windows Terminalのタブ名／tmuxのセッション名 | `--title "<repo> #<番号>"`（`issuedeck-protocol.ps1`・`start-issue.ps1`）／`<repo>-issue-<番号>`（`start-issue.sh`の`tmux_session_name`） |
| worktree準備中（`gh`取得・`pnpm install`） | 端末のタイトル（OSC 0） | `set_terminal_title`（`start-issue.sh`） |
| セッション実行中 | セッション名（＝端末のタイトル） | `claude --name "<repo> #<番号>"`（`run-issue-session.sh`） |

**最後の`--name`が要点。** Claude Codeは会話の内容からセッション名を自動生成し、それを端末の
タイトル（OSC 0）へ継続的に書き込む。`--name`で明示しない限り、前段で付けたタブ名は
セッション開始後に自動命名で上書きされ、タブからIssueを特定できなくなる。`--name`で渡した名前は
プロンプトボックスと`/resume`の一覧にも出る。

`--name`を解釈しない古いClaude Codeへ渡すと起動自体が失敗するため、`claude --help`に`--name`が
あるときだけ付ける（無い場合はタイトルを諦めて起動する）。

ownerは入れずリポジトリ名だけにしている。タブの横幅が限られており、同名リポジトリを別ownerで
同時に扱う場面が今のところ無いため。

## 起動プロンプトに差し込む「今の状況」（#1267）

Issue本文とコメント全件は元から展開している。そこに落ちていた4つのうち3つを足した。

| 足したもの | 集め方 | 置き場所 |
|---|---|---|
| 親子Issue | `gh api graphql`（`parent`・`subIssues`） | `{{ISSUE_RELATIONS}}` |
| 並行状況（`origin/develop`の先端・未マージPR・同じホストの他セッション） | git・`gh pr list`・`tmux list-sessions` | `{{CONCURRENT_WORK}}` |
| 画像の読み方 | データ不要（テンプレートの固定文） | 本文中 |

集める処理は[scripts/lib/prompt-context.sh](../../scripts/lib/prompt-context.sh)が持ち、
`start-issue.sh`と`generic-start-issue.sh`が共有する。**どれも失敗しても起動を止めない**
（集まらなければその旨を書いて先へ進む）。

**判断はしない。事実だけを集める。** [gates.md](gates.md)の「計器」の側で、tmuxはメタデータしか
読まない（画面の文字列からの推定は実地で誤判定した実績がある）。

### 親子Issueは`gh issue view --json`ではなく`gh api graphql`で取る（#1753）

`gh issue view --json parent,subIssues`は**新しめの`gh`にしか無いフィールド**で、Ubuntuのapt版
（2.45.0）では`Unknown JSON field: "parent"`で落ちる。当初はこれを`2>/dev/null || true`で
握り潰していたため、親子のあるIssueでも常に「（取得できませんでした）」になり、
**エラーは画面にも出ないので誰も気づけなかった**（#1267の狙い＝子Issueで親の背景が落ちるのを
防ぐ、が達成できていなかった）。GraphQLのAPI自体は同じ`gh`でも通るため、issue-deck本体の
[src/lib/github/sub-issues-api.ts](../../src/lib/github/sub-issues-api.ts)と同じクエリを
`gh api graphql`で直接叩く。`gh`のバージョンに依存しない。

あわせて次の2点も直した。

- **リポジトリ名も取る**（#1722）。サブIssueはリポジトリをまたげるため、`#123`とだけ書くと
  受け取ったエージェントの側では自分のリポジトリの無関係なIssueに解決する。担当Issueと別の
  リポジトリのものだけ`owner/repo#123`と書く（画面から起動する経路
  [build-implementation-prompt.ts](../../src/lib/prompts/build-implementation-prompt.ts)の
  `formatRelations`と同じ書式）
- **失敗の理由を書く。** 「取得できませんでした」だけでは、親子が無いのか壊れているのかを
  見分けられない。`gh`のエラーメッセージの1行目を添える

### 画面からコピーしたプロンプトでは並行状況が空になる

ブラウザからはgitも`gh`も叩けないため、「実装プロンプトをコピー」（#1263）では
**取得していないことを明示し、自分で確認するコマンドを添える**。黙って空にすると
「並行しているものは無い」と読まれる。親子Issueは画面が持っているのでそのまま載る。

### 長いIssueの要約は入れていない

コメント全件を連結するとプロンプトが大きくなるが、**実際に困った観測がまだ無い**。
要約を渡すにはissue-deck側に認証付きの要約APIが要り、先に作ると使われないまま残りうる。
実運用で困ってから入れる。

## セッションに渡す最初のプロンプト

`run-issue-session.sh`が`claude`へ渡すのは、プロンプトファイル（`.prompts/issue-<番号>.md`）の
中身そのものではなく、次の1文と**そのセッションの状況を表す3行**だけにする（#1105・#1559）。

```text
Issue #<番号>「<Issueのタイトル>」の実装を開始してください。あなたへの指示は <プロンプトファイルのパス> にあります。まずこのファイルを読み、確認を待たずにそのまま指示に従って着手してください。

このIssueの作業そのもの（指示ファイルを読む・計画する・実装する）を Agent ツールのサブエージェントや fork へ委任せず、このセッションで行ってください（調査を Explore へ委ねるのは構いません）。

- 概要: <Issue本文の先頭150文字までの抜粋>…
- オプション: 計画を立案 / 開発環境を起動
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
