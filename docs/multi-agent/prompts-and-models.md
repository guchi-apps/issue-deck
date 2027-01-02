> IssueのActions実装は#4680で廃止しました。旧無人実行についての記載は履歴です。現行方針は[廃止方針](../actions-implementation-retirement.md)を参照してください。

# プロンプトの配置・使用モデル・使用量の可視化

プロンプトをどこに置くか、どのステップでどのモデルを使うか、1 runあたりの使用量をどう見るか。

索引: [Issueごとの複数Claude Codeエージェント運用 設計](../multi-agent-workflow.md)

## プロンプトの配置と式テンプレート長上限（#901, #907）

`claude-issue-dispatch.yml`の5つのClaude Codeステップ（計画提示・計画レビュー・分割・質問応答・
実装）のプロンプト本文は、ワークフローYAMLではなく`.github/prompts/`配下のMarkdownに置いている。

| ファイル | 対応するステップ |
|---|---|
| `.github/prompts/plan.md` | Claude Code（計画提示） |
| `.github/prompts/plan-review.md` | Claude Code（計画レビュー。計画の関門G1。#1218） |
| `.github/prompts/split.md` | Claude Code（分割） |
| `.github/prompts/question.md` | Claude Code（質問応答） |
| `.github/prompts/implement.md` | Claude Code（実装・PR作成） |

各Claude Codeステップの直前に「〜プロンプトを組み立てる」ステップを置き、`envsubst`で動的な値を
埋めたうえで`$GITHUB_ENV`へヒアドキュメント形式で格納する。Claudeステップ側は
`prompt: ${{ env.PROMPT_IMPLEMENT }}`のような短い参照になる。

プレースホルダは以下の7つ。`envsubst`には置換対象をこのリストで明示指定しており、プロンプト本文の
他の`$`表記を巻き込まない。**どれが使えるかはステップごとに違う**（`envsubst`の変数リストがその
ステップで渡したものだけになっているため。検査するCIも同じリストから導出する）。

`${ISSUE_NUMBER}` `${BRANCH}` `${PR_URL}` `${MODE}` `${REPOSITORY}` `${RUN_URL}` `${PACKAGE_MANAGER}`

計画レビューだけは、これらに加えて`${FLEET_STATUS}`（`scripts/fleet-status.sh`の出力）を渡す。
走っているセッション同士の関係を見る実行体が他に無いため、**新しいLLM呼び出しを増やさずに俯瞰を
効かせる**ための差し込み（[gates.md](gates.md)「G1の実装」）。

プロンプトファイルが存在しない・空の場合は組み立てステップで明示的に失敗させる。空のプロンプトが
そのままclaude-code-actionへ渡ると、エージェントが何をすべきか分からないまま走り出すため。

**プロンプトを編集するときはワークフローYAMLではなく`.github/prompts/`配下を編集する。**

### なぜこの構成にしているか

GitHub Actionsは`${{ }}`を1つでも含む文字列を、**ブロック全体で1つの式テンプレート**として
コンパイルする。その長さには21,000バイト（UTF-8）の上限があり、超えると
`Invalid workflow file: (Line: N, Col: M): Exceeded max expression length 21000`となって
**ワークフローファイル自体が無効**になる。

無効化の影響が大きいのは、YAMLとしては妥当で、かつ気付きにくいためである。

- `issue_comment`・`issues`トリガーは**runすら作られない**。Actionsタブには何も現れず、Issueに
  `@claude`とコメントしても無反応になるだけで、失敗の痕跡が残らない
- 痕跡が残るのはpush時のみで、そのワークフローに`push`トリガーが無くても、pushのたびに
  「失敗した1件のrun」として記録される。これが唯一の手がかりになる
- 該当ファイルのジョブは全て止まるため、実装・計画・質問応答・サブIssue分割が同時に停止する

判定は展開後ではなく元テキストの長さで行われる。日本語は1文字3バイトのため、21,000バイトは
おおよそ日本語7,000文字にすぎない。プロンプトの加筆で容易に到達する（#901では
「共有知識」「知見の記録」の2セクション追加で19,582→24,127バイトとなり、丸半日、無人実装が
全面停止した）。

#901ではひとまず大きいセクションをステップの`env:`へ切り出して回避したが、加筆のたびに上限を
意識し続ける必要が残るため、#907でプロンプト本文そのものを外部ファイルへ移した。これにより
ワークフロー側の式は`${{ env.PROMPT_X }}`の数十バイトで済み、上限の問題は構造的に消えている
（`claude-issue-dispatch.yml`は168,705→124,417バイトになった。残りは設計コメントと検証・
フォールバック用のシェルステップで、ファイルサイズ削減自体は主目的ではない）。

`scripts/check-workflow-expression-length.mjs`（`pnpm check:workflows`）がCIで上限を検査する。
上限超過でCIを落とし、85%超過で警告する。他のワークフロー（`claude-review-develop.yml`等）の
プロンプトは今もYAML内に置いているため、加筆時はこの警告を確認する。

## `run:`の中にリテラルの`${{`を書かない（#2181）

**GitHub Actionsは`run:`の中身も式テンプレートとして解釈する。** シェルのコメントであっても、
ヒアドキュメントで書いたPythonの文字列リテラルであっても変わらない。式として読めない
`${{ ... }}`が1つでもあると、上の長さ超過とまったく同じ壊れ方——**ワークフローファイル自体が
無効**になる。

#2181では`reusable-version-tag-check.yml`の`deploy-config-check`（YAMLへ直接書いたPython）に

- `# GitHubの式 `${{ ... }}` は …` というコメント
- `if "${{" in command:` という判定

の2つを書いたことで、`8c6fe3dd`のpushから4時間半で**54件の失敗runが積み上がり、その全部が
失敗**した。同時に、main宛PRから呼ばれるこのワークフロー自体がstartup failureで起動しなく
なり、リリース前の検査が黙って無効になっていた。

気付きにくさの理由は長さ超過と同じで、**ジョブが1つも作られないためログが空**なこと。
Actionsの一覧にはワークフロー名の代わりに`.github/workflows/<ファイル名>`がそのまま並ぶ。
`gh run list`で`.github/workflows/`から始まる名前が並んでいたら、この壊れ方を疑う。

リテラルとして書きたい場合は次のどちらかにする。

- **文字列を連結する。** Pythonなら`EXPR_OPEN = "$" + "{{"`、シェルなら`'$''{{'`のように、
  `$`と`{{`が隣り合わないように書く
- **`run:`の外のYAMLコメントへ置く。** YAMLコメントはパーサに落とされるため式にならない
  （このリポジトリの解説コメントに出てくる`${{ }}`はこれ）

`scripts/check-workflow-expression-syntax.mjs`（`pnpm check:workflows`）がCIで検査する。
`.github/workflows/`配下の全`${{ ... }}`を式として解析し、読めないもの・閉じていないものを
落とす。**YAMLコメントは対象から外す**（解説の`${{ }}`で全PRが赤くなるため）。

## 出力言語をどこで効かせているか（#1395）

エージェントの出力を日本語に揃える指示は、**起動フラグとプロンプト本文の二層**で持っている。

| 層 | 正の所在 | 効く範囲 |
|---|---|---|
| 起動フラグ | [scripts/lib/agent-language.sh](../../scripts/lib/agent-language.sh) の`AGENT_LANGUAGE_SYSTEM_PROMPT`を`--append-system-prompt`で渡す | サブPCのローカルセッション（`run-issue-session.sh`・`start-reviewer.sh`・`start-remote-session.sh`から起こしたもの） |
| プロンプト本文 | 各プロンプトの「## 出力言語」（`.github/prompts/`・`scripts/prompts/`） | 無人実行を含む全経路 |

**`--append-system-prompt`は1本にまとめて渡す（#6215）。** 2回渡すと後勝ちで、先に渡した指示が
消える（claude 2.1.346で確認。実装セッションではPR作成の指示が出力言語の指示を消していた）。
指示を足すときは`CLAUDE_EXTRA_ARGS`へ直接足さず、`agent-language.sh`の`append_system_prompt_text`を通す。

**公開リポジトリへ書かない情報（#6215）も同じ二層。** 正は同ファイルの`AGENT_PRIVACY_SYSTEM_PROMPT`で、
各プロンプトの「## 公開リポジトリへ書かない情報」に同じ文面を置く。伏せたい語は書かず種類で示す。
Codexはキックオフ本文の先頭で受ける。**リモートセッションはプロンプト本文を持たないため起動フラグだけ**で、
コマンド長の上限を避けてtmux内のシェルがライブラリから組み立てる。本文をスクリプトやワークフロー内に
持つ自動修正・リリースノート生成には入れていない（会話を受け取らないため）。

**PR作成の明示指示（#3752）は言語指示と別枠。** 個人設定の「明示的な指示があるまでPRを作らない」が
プロンプトの「PRを作成する」に勝ってPR未作成のまま止まる事象への対策で、`AGENT_PR_SYSTEM_PROMPT`
（同ファイル。専用関数`append_pr_system_prompt`）を`run-issue-session.sh`が**実装セッションで、PRを
自動で作るリポジトリ（`pr_policy_is_manual`が偽）のときだけ**渡す。レビュー・統合エージェント・横断質問・
手作業・`guchi-apps/ideas`には付けない。自分のPRを直すための担当ブランチへの`origin/develop`取り込みも
決まった入口（`agent-own-branch.sh merge-develop`）経由に限り指示を待たずに実行できる旨をここで
あわせて渡す（#6893。`main`・`develop`への直接マージと`gh pr merge`は対象外のまま）。本文側は
`implementation-agent.md`の「責務」節（固定文）と、generic側の`generic-start-issue.sh`・
`src/lib/prompts/pr-policy.ts`のauto分岐（両方そろえる）。

**文面は2か所に同じものを置いている。変えるときは両方を揃える。** 片方だけ変えると、起動経路に
よって指示が食い違う。

二層にしているのは、それぞれ穴が違うため。

- これまで応答本文を日本語にしていたのは個人設定（`~/.claude/CLAUDE.md`）の1行だけで、
  メインPC・サブPCで同期が遅れていると効かず（[personal-config-sync.md](personal-config-sync.md)）、
  無人実行では読まれない。リポジトリ側の規約として持ち直したのが今回の変更
- 起動フラグはサブPCのセッションに確実に効くが、GitHub Actionsの無人実行は
  `run-issue-session.sh`を通らないため届かない
- プロンプト本文は全経路に届くが、長い指示の一部として埋もれる

`--append-system-prompt` を解釈しない古いClaude Codeへ渡すと起動ごと失敗するため、`--name`・
`--remote-control` と同じく`claude --help`にフラグがあるときだけ付ける。無い場合は情報行を出して
素通りし、プロンプト本文側で受ける。

> **契約マーカー（`# issue-deck-local-session: vN`）を宣言するリポジトリを増やす場合は注意。**
> 宣言していないリポジトリはissue-deckの`run-issue-session.sh`を共有するのでそのまま効くが、
> 宣言したリポジトリは自前の起動スクリプトを使うため、同じ手当てをそちら側にも入れる必要がある
> （[generic-launcher.md](generic-launcher.md)）。現状の宣言はissue-deck自身のみ。

## 計画は要約から書き、30〜40行に収める（#1744・#1892）

`21.plan-required`のIssueでローカルセッションが出す計画は、**冒頭に`## 要約`を置いてから**
変更するファイルを挙げる。承認する人が最初に読むのは「何をするのか・何が変わるのか・
何が危ないのか・他に案は無いのか」であり、それが本文の中ほどに散っていると、承認の可否を決めるのに
全文を読むことになるため。要約に置くのは次の6つ。

| 順 | 項目 | 中身 |
|---|---|---|
| 1 | タイトル | 「何をするか」を1行 |
| 2 | 概要 | なぜやるか・どう解決するかを2〜3行 |
| 3 | 追加・変更・削除する機能 | 利用者から見た変化を「追加」「変更」「削除」に分けた箇条書き |
| 4 | 影響範囲 | 効く経路・画面（ローカルのみか、無人実行にも効くか等） |
| 5 | 懸念点 | 承認の判断に影響するリスク・副作用・不確かな前提 |
| 6 | 他の案 | 検討して採らなかった案とその理由（無ければ省略可） |

要約の後は`## 変更するファイル`を置き、触るファイルを1ファイル1行（目安10件まで）で挙げて
終わりにする。**計画全体は30〜40行が上限**で、手順の逐条説明・コード片・調査の経過・テストケースの
列挙は書かない（#1892）。上限を設けたのは、**承認する人がこれをClaude Codeアプリの承認画面で
読むから**で、要約先頭化（#1744）だけでは本文が100行を超えて画面に収まらなかった。アプリ内の
表示そのものはissue-deckからは変えられないため、短くできるのは計画本文の側しかない。収まらない
計画は書き足して収めるのではなく、Issueが大きすぎるサインとしてサブIssueへの分割を提案する。

Plan modeで`ExitPlanMode`へ渡した本文は、フックがそのままIssueコメントとして投稿する（#1342・
[session-notify.md](session-notify.md)）。**端末での提示とIssueに残る記録が同じ本文なので、
書式を決める場所はプロンプトだけでよい。** 投稿側（`src/lib/dispatch/session-plan.ts`）は
`<!-- plan-base: -->`とRemote Controlのリンクを足すだけで、本文の書式には関与しない。

文面の正は次の2つで、**変えるときは両方を揃える**（出力言語と同じ二重管理）。

**#3021以降、issue-deck版は規則（6項目・30〜40行・`## 変更するファイル`）だけを本文の`21.plan-required`区間に置き、
言い回しは汎用版より短い。** 揃える対象は規則の中身で、文面の一致ではない。汎用版も#3023で計画の節を`21.plan-required`区間へ入れたが、文面は従来の詳しい書式のまま。

| ファイル | 効く範囲 |
|---|---|
| [scripts/prompts/implementation-agent.md](../../scripts/prompts/implementation-agent.md) | issue-deck自身のローカルセッション（`scripts/start-issue.sh`） |
| [scripts/prompts/generic-implementation-agent.md](../../scripts/prompts/generic-implementation-agent.md) | 他リポジトリのローカルセッション（汎用ランチャー） |

後者は`src/lib/prompts/templates.generated.ts`へ生成物として写しているため、編集したら
`node scripts/generate-prompt-templates.mjs`を実行し直す（忘れると`src/lib/prompts/templates.test.ts`
が落ちる）。

計画の関門（G1）のプロンプト（`scripts/prompts/plan-review-agent.md`・
`generic-plan-review-agent.md`）には、**計画が短いこと自体を指摘しない**旨を書いてある。
書式で意図的に落とした手順・テスト計画を「不足」として指摘されると、上限を設けた意味が消えるため。

**GitHub Actionsの無人実行（`.github/prompts/plan.md`）は対象外**で、従来どおりの書式のまま。
#1744で対象をサブPCのローカル実行に限定したため。無人実行へ広げる場合は、`.github/prompts/`が
`prompts-ref`で他リポジトリにも配られる（[cross-repo-setup-guide.md](../cross-repo-setup-guide.md)）
ことを踏まえ、配布タグを切る判断とセットで行う。

## 繰り返す失敗を仕組みで防ぐ指示（#6739）

考え方の出典は`cursor/plugins`の`pstack`（MITライセンス。`correct`・`encode-lessons-in-structure`・
`principle-attack-the-premise`・`blast-radius`）。**文章は書き写さず、自分の言葉で数行にまとめた**ので、
プラグインの追加もライセンス本文の同梱もしていない。原文を引き写すときは出典とライセンス表示を添える。

| 指示 | 置き場所 |
| --- | --- |
| 同じ指摘・失敗が2回起きたら仕組みで防げないかを検討する／小さい変更も安全の根拠を1つ挙げる | `scripts/prompts/implementation-agent.md`・`generic-implementation-agent.md`の「繰り返す失敗と小さな変更」。**2つは同じ文面**で、ずれは`scripts/implementation-prompt.test.mjs`が落とす |
| 同じ前提の修正が2回失敗したら、前提を1文で書き出して確かめる | `src/lib/publish-flow/fix-decide.ts`の`PREMISE_INSTRUCTION`。2回直した後の自動修正と、行き詰まりの質問への回答で起こす修正に足す |

「人を待たずに進める」考え方は、今の確認・マージの決まりと合わないので取り入れていない。

## 調査は往復を減らす形で行う（#2351）

セッションのコストは**応答の回数**でほぼ決まる。1往復ごとに積み上がった文脈を丸ごと再送するため、
往復が増えるほど1回あたりの単価も上がり、コストは応答数に対して超線形に伸びる。1セッションあたりの
API換算（Opus 5）は、1〜50応答で約2ドル、51〜100で約7ドル、101〜200で約16ドル、201〜400で約39ドル
だった（起点は`guchi-apps/question#34`の調査）。文脈は単調に増えるだけで、直近21日の979セッションの
うちcompact境界の記録は2件しかない。

内訳を見ると、**払っているのは出力の中身ではなく往復そのもの**だった。直近10日の実装セッション603件で、
ツール呼び出し39,728回のうち`Bash`が39,686回を占め、中身は`sed -n`が5,925回・`grep -n`が3,424回・
`grep -rn`が2,019回。1回あたりの出力は平均3KB未満。またツールを呼んだ応答64,305件のうち、1応答で複数
ツールを同時に呼んだものは4,413件（6.9%）だけだった。

そこで実装エージェントのプロンプトへ、探索の作法として次の3点を置いた。**計画を30〜40行に収める指針
（上記#1744・#1892）と同じく、書式ではなく往復の量を抑えるための指針**。

| 指針 | 中身 |
|---|---|
| 読む・探すは`Read`・`Grep`・`Glob` | `Bash`の`sed -n`・`cat`・`head`・`grep -rn`・`find`で代用しない。`Bash`は`git`・`gh`・テスト実行など、これらで表現できない処理に使う |
| 依存の無い調査は1応答でまとめて呼ぶ | 前の結果を待つ必要がない呼び出しは1応答に並べて発行する。順に呼ぶのは、前の結果で次に読む場所が決まるときだけ |
| 文脈が伸びた状態で粘らない | 見通しが立たないまま往復が積み上がったらIssueが大きすぎるサイン。区切れる範囲をPRにし、残りは`70.needs-decision`付きの新規Issueへ切り出す |

**ローカルセッションはauto mode（`--permission-mode auto`、#1205）で起動する**（`scripts/run-issue-session.sh`）。
auto modeのハーネスは「Bashでできることは`cat`・`sed -n`・`grep`で行い、専用ツールは代替できないときだけ
使う」という案内をセッションへ差し込むため、**上の1点目はその案内と正面から衝突する**。実測の`Bash`偏重
（39,686/39,728）はこの案内で説明が付く。プロンプト側では「読む・探すことについてはプロンプトを優先する」と
明記して解いてある——`Read`・`Grep`・`Glob`はいずれも読み取り専用で承認を挟まず、auto modeでも往復は
増えないため。**ファイルの編集についてはauto modeの案内どおりで、こちらは触っていない。**

文面の正は3つ。前2つは計画の書式と同じ二重管理で、**変えるときは揃える**。

**#3021以降、issue-deck版は4つの規則だけを本文の「進め方」に置き、実測値と経緯（この節の内容）は
[implementation-agent-reference.md](implementation-agent-reference.md)へ移した。** 無人実行版も#3024で同じ形にし、
実測値は`unattended-implementation-reference.md`（#4680で廃止）へ移している。
汎用版も#3023で同じ形にし、実測値は[generic-implementation-agent-reference.md](../../scripts/prompts/generic-implementation-agent-reference.md)へ移している。
揃える対象は規則の中身で、文面の一致ではない。

| ファイル | 効く範囲 |
|---|---|
| [scripts/prompts/implementation-agent.md](../../scripts/prompts/implementation-agent.md) | issue-deck自身のローカルセッション |
| [scripts/prompts/generic-implementation-agent.md](../../scripts/prompts/generic-implementation-agent.md) | 他リポジトリのローカルセッション（汎用ランチャー） |
| [.github/prompts/implement.md](../../.github/prompts/implement.md) | 無人実行の実装ステップ |

無人実行版だけ2点違う。auto modeの断りは入れていない（無人実行は許可リスト方式でauto modeを使わない）ことと、
区切れないときの止まり方が`AskUserQuestion`ではなく`00.check-user`＋`01.check-blocked`を付けての停止で
あること。`.github/prompts/`は`prompts-ref`で他リポジトリへも配られるため、**配布先へ届くのは次の
`workflows/vN`タグを切ってからになる**（[cross-repo-setup-guide.md](../cross-repo-setup-guide.md)）。

## issue-deckのローカル実装プロンプトは毎回使う指示だけを載せる（#3021）

`scripts/prompts/implementation-agent.md`（`scripts/start-issue.sh`が描画する）は、一時は約26,000字
（55KB）まで膨らみ、どのIssueでも全節が載っていた。最大の節は手作業Issueの起票手順（雛形込み約8,200字）
で、使うのはごく一部のセッションだけだった。そこで節を次の3つに分けている。

| 置き場所 | 載せるもの |
|---|---|
| ひな形の本文（毎回載る） | 出力言語・対応Issue・最初にやること・対応不要なら止まる・進め方・責務とIssueに残す記録・開発環境・PR直前の確認・禁止事項・「必要になったら読むもの」の索引 |
| ひな形の`<!-- if:plan-required -->`〜`<!-- endif:plan-required -->`（`21.plan-required`のときだけ載る） | 計画の書式・計画をIssueに残す・計画レビューへの応答・PR直前の`wait-plan-review.sh` |
| [implementation-agent-reference.md](implementation-agent-reference.md)（必要になったら読む） | 手作業Issueの起票（雛形の差し込み先）・ユーザーにコマンドを実行してもらう・知見の記録・共有知識の読み方・「往復を減らす」の実測値 |

- **条件付きの区間はひな形に残し、Python側は印を消すか区間ごと消すかだけを決める。** 文面を
  Python側へ移すと、指示の本文が2か所に分かれて読みにくくなるため
- **参照文書へ移した節は、規則を外したのではなく読む時点を遅らせただけ。** 索引には「どの状況に
  なったら読むか」を書く。手作業Issue・ユーザーへのコマンド依頼は`CLAUDE.md`（毎回読み込まれる）
  にも要点があるので、読み落としても方針は外れにくい
- 見た目のアーティファクトの節は、汎用ランチャー・画面の「実装プロンプトをコピー」と同じ文面を
  保つ規約があるため縮めていない
- 汎用ランチャー（`generic-implementation-agent.md`）は#3023で、無人実行（`.github/prompts/implement.md`）は#3024で、
  同じ整理をした（次の2節）
- 「出力言語」の節は各プロンプトに置く決まり（[CLAUDE.md](../../CLAUDE.md)「出力言語」）なので本文に残している

## 無人実行の実装プロンプトは毎回使う指示だけを載せる（#3024）

`.github/prompts/implement.md`（無人実行の実装ステップ）も、一時は約52KBあり、どの実行でも全節が載っていた。
#3021のローカル実装プロンプトと同じ整理で、毎回載る本文（約26KB）と、必要になったときに読む参照文書
`unattended-implementation-reference.md`（#4680で廃止）（約30KB）に分けた。

| 置き場所 | 載せるもの |
|---|---|
| `implement.md`の本文（毎回載る） | モードごとの手順・出力言語・実行できるコマンド・進め方・最初にやること・計画コメントがあるとき・画像・トークンとマーカー・対応不要なら止まる・責務・画面確認・行き詰まったとき・「必要になったら読むもの」の索引・禁止事項 |
| 参照文書（必要になったら読む） | 手作業Issueの起票（雛形の差し込み先）・ユーザーにコマンドを実行してもらう・知見の記録・共有知識（`.shared-context/`）の読み方・「往復を減らす」の実測値 |

ローカル版と違う点。

- **無人実行にはひな形の条件区間（`<!-- if:plan-required -->`）を消す前処理が無い**（`envsubst`でプレースホルダを
  埋めるだけ）。そのため計画に関する2節（「調査済みの事実」と計画レビューの指摘）は、「計画コメントがあるとき」の
  1節へ縮めて本文に残した。ラベルで切り分けるには`reusable-issue-dispatch.yml`側に処理を足す必要があり、
  すべての配布先の`uses:`タグを上げないと効かないため、この整理では見送った
- **参照文書は`envsubst`を通らない。** 文中は`<Issue番号>`・`<owner/repo>`と書き、本文の索引が「読み替える」と
  案内する。`${...}`を残さないことは`src/lib/workflows/prompt-placeholders.test.ts`が検査する
- **参照文書の置き場所は、配布先のチェックアウトから読めるところ。** 他リポジトリの無人実行は`prompts-ref`で
  issue-deckを丸ごと`.shared-prompts/`へチェックアウトする（sparseではない）ため、`docs/`も
  `.shared-prompts/docs/multi-agent/`として読める。**新しい環境変数（`PROMPTS_DIR`のような）は足していない**——
  ワークフローを変えると`uses:`のタグを上げるまで届かないうえ、`uses:`と`prompts-ref`のずれで
  リテラルの`${…}`が残る事故になり得るため、本文の索引に置き場所を2つとも書いている
  （`.shared-prompts/`があればそちら、無ければ`docs/`）。`.shared-context/`（共有知識）は使わない——
  あちらは`guchi-apps/docs`の別リポジトリで、この文書の正はissue-deck側にある
- **手作業Issueの雛形の差し込み先**（`MANUAL_STEP_BODY_TEMPLATE_TARGETS`）は、`implement.md`から
  参照文書へ付け替えた。`node scripts/generate-prompt-templates.mjs --check`が同期を検査する
- **配布先へ届くのは次の`workflows/vN`タグを切って配ってから**（`uses:`と`prompts-ref`を同じタグへ上げる）。
  それまでの他リポジトリの無人実行は従来の全節版のまま動く

## 汎用ランチャーの実装プロンプトも毎回使う指示だけを載せる（#3023）

他リポジトリ向けの`scripts/prompts/generic-implementation-agent.md`（`scripts/generic-start-issue.sh`が
描画し、画面の「実装プロンプトをコピー」も同じ文面を`src/lib/prompts/templates.generated.ts`経由で使う）
にも同じ整理を行った。ひな形は約21,000字から、`21.plan-required`が無いとき約8,000字（描画後は約9,500字）、
あるとき約10,000字（描画後は約12,000字）になる。分け方は上の表と同じ3つで、参照文書は
[`scripts/prompts/generic-implementation-agent-reference.md`](../../scripts/prompts/generic-implementation-agent-reference.md)。
中身は手作業Issueの起票（雛形の差し込み先）・ユーザーにコマンドを実行してもらう・知見の記録・「往復を
減らす」の実測値。issue-deck自身の版と違い、**共有知識の読み方は本文に残した**（`{{SHARED_CONTEXT_INSTRUCTIONS}}`が
セッションごとの値〈共有知識の置き場・実装対象が共有知識リポジトリ自身か〉で文面ごと変わり、
描画されない参照文書へは移せないため）。

**参照文書の置き場所は`docs/`ではなく`scripts/prompts/`。** 汎用ランチャーのセッションのcwdは他
リポジトリのworktreeで、相対パスでは届かない。ランチャーが走らせる同期コピー
（`~/.cache/issue-deck/launcher-scripts/<SHA>/scripts/`）は`git archive ... scripts`で取り出すため
`scripts/`の中にしか無く、`docs/`は本体の作業ツリーが古い・未コミットの変更があるときに
プロンプトのひな形と食い違う。`scripts/prompts/`なら、ひな形と同じ版が`{{ISSUE_DECK_SCRIPTS_DIR}}`の
絶対パスで読める。

- **画面の「実装プロンプトをコピー」はサブPC以外（メインPC）へ貼られることがある。** 貼り付け先に
  `~/apps/issue-deck`が無い・古いことがあるので、索引に`gh api -H "Accept: application/vnd.github.raw"
  "repos/guchi-apps/issue-deck/contents/scripts/prompts/generic-implementation-agent-reference.md?ref=develop"`
  でも読めると書いてある（issue-deckはpublicで、ユーザー本人の`gh`で読める）。ひな形へ静的に書いてあるので、
  ランチャー経路にも同じ1行が出る
- **参照文書はプロンプトのように描画されない。** `{{REPOSITORY}}`などは使えず、`<リポジトリ>`・
  `<Issue番号>`・`<ベースブランチ>`と書き、プロンプトの「対応Issue」「作業環境」の値へ読み替えさせる
  （`scripts/implementation-prompt.test.mjs`が`{{...}}`の残存を検出する）
- **他リポジトリの`CLAUDE.md`には、手作業Issue・ユーザーへのコマンド依頼の規則が書かれていない。**
  issue-deck自身の版は`CLAUDE.md`（毎回読み込まれる）が読み落としの補強になるが、汎用版には
  それが無い。そのため索引の各項目に「該当したら何をするか」の核（`71.manual-step`の単独Issueとして
  起票する・`00.check-user`＋`01.check-input`を付ける）を残し、「該当したのに読まずに進めない」と
  書いてある。**索引を削るときはこの核を落とさない**
- 手作業Issueの雛形の差し込み先（`scripts/generate-prompt-templates.mjs`の
  `MANUAL_STEP_BODY_TEMPLATE_TARGETS`）は、プロンプト本文からこの参照文書へ付け替えた
- **`{{...}}`を増やしていないので、サブPC本体の更新を待つ窓は無い**（[generic-launcher.md](generic-launcher.md)
  「プロンプトのひな形へプレースホルダを増やすと…」）。区間を処理するコードが無い古い本体で新しいひな形を
  描画しても、`<!-- if:plan-required -->`の印がHTMLコメントとして残り、計画の節が常に載る（従来と同じ）だけで
  済む。ただし`{{PLAN_COMMENT_NOTE}}`の先頭の`  - `は古い本体だと残る（見た目の乱れだけ）

## 使用するモデルの設定（#622）

`claude-issue-dispatch.yml`の各モード（計画提示・分割・質問応答・実装/追加対応）の
`claude-code-action`起動時、`claude_args`に含める`--model`の値は、自動リトライ上限
（`autoRetryLimit`）と同じ`AppSetting`シングルトンテーブルで管理する全リポジトリ共通の設定
（`claudeModel`。既定値は`"auto"`）から決める。アプリ設定ダイアログ（歯車アイコン）で
「自動」「Opus」「Sonnet」「Haiku」のいずれかを選択でき、値は`GET /api/settings/claude-model`
（読み取り専用、認証不要）経由でワークフローから参照する。

- ジョブの先頭付近（実行者・状態判定ステップの直後）に専用ステップを設け、`APP_BASE_URL`未設定
  時やAPI疎通失敗時、または許可された値（`opus`/`sonnet`/`haiku`）以外が返った場合は安全側で
  `"auto"`扱いにフォールバックする（autoRetryLimitの取得ステップと同じ方針）。
- `claudeModel`が`"auto"`の場合は`--model`を一切付与せず、`claude-code-action`側のデフォルト
  モデルに委ねる。それ以外の場合は`--model <値>`を各`claude_args`に追記する。
- モデル値はスナップショット日付を含む具体的なモデルIDではなく、Claude Code CLIが解決する
  エイリアス（`opus`/`sonnet`/`haiku`）のみを許可する。特定のスナップショットに固定すると、
  将来Anthropic側でデフォルトモデルが更新されても自動的に恩恵を受けられなくなるため。

### 実装用と補助用の2系統に分ける（#905）

すべてのステップを同じモデルで動かすと、実装ほどの精度を必要としない処理まで上位モデルのコストを
払うことになる。そのため`AppSetting`に`claudeModelAssist`を追加し、2系統で管理する。

| 設定 | 適用されるステップ |
|---|---|
| `claudeModel`（実装・計画） | 計画提示、計画レビュー、実装・PR作成 |
| `claudeModelAssist`（補助処理） | サブIssue分割、質問応答 |

**計画レビュー（#1218）を補助系に寄せていないのは、見落としの損失が大きいため。** 計画段階で
潰せなかった設計ミスは「実装30分＋実装run 1本（$1.70〜3.18）の作り直し」になり、レビュー1本を
安いモデルにして浮く額と釣り合わない。

`claude_model`ステップは`model_flag`と`assist_model_flag`の2つを出力し、各`claude_args`が
どちらかを埋め込む。フォールバックの考え方は両者で同じ（不正値・取得失敗時は`"auto"`扱い）。
`claudeModelAssist`は後から追加した項目のため、レスポンスに項目自体が無い場合も`"auto"`へ倒れる。

**develop向けPRの自動レビュー（`claude-review-develop.yml`）は対象外とし、`--model`を指定しない
既定のままにしている。** レビュー品質の低下は自動マージ不可判定の見落としに直結し、コスト削減と
釣り合わないため。`claude-ci-fix.yml`・`claude-conflict-resolve.yml`・`claude-pr-repair.yml`・
`release-flow-version.yml`も同様に`--model`を指定していない
（そもそもこの設定を参照していない）。

### サブPCのClaude Codeモデル

設定の「サブPC（Claude）：計画・実装」は、サブPCで新しく起動するClaude Codeセッションだけに
適用する。既定はSonnet。1つのローカルセッションが計画から実装・PR作成まで続けて行うため、
GitHub Actionsのように計画用と補助用には分けない。

払い出しAPIが`claudeLocalModel`をジョブへ付け、pollerが`ISSUE_DECK_CLAUDE_MODEL`として
ランチャーへ渡し、`run-issue-session.sh`が`claude --model <値>`へ反映する。

**共用の候補にHaiku・`auto`（CLIの既定）は無い**（#2756・#2776・#6315）。Haikuは
「実装を開始」と予約で明示指定したときだけ使える（後掲「Haikuは起動専用のモデルとして選べる」）。
`auto`（`--model`を付けずClaude Code側の設定・アカウントの既定に委ねる方式）は、
「どのモデルで動くか分からないまま起動できる方式」自体が不要というIssueの要求により外した。
候補の一覧は`CLAUDE_MODEL_OPTIONS`から`haiku`・`auto`を除いた`CLAUDE_LOCAL_MODEL_OPTIONS`
（`src/lib/app-settings.ts`）で、設定画面の「サブPC（Claude）：計画・実装」（先頭に「おまかせ」を
足した`CLAUDE_LOCAL_MODEL_SETTING_OPTIONS`。#3106）と、「おまかせ」の判定候補
（`MODEL_PICK_CANDIDATES`）が参照する。**「実装を開始」ダイアログのモデル欄（次項）は
`start-implementation-dialog.tsx`の`MODEL_ENTRIES`に直書きしている**。両者は`haiku`・`auto`を
含まない、という制約を共有し、ダイアログはHaikuだけを後ろへ足す。値の検証も`parseClaudeLocalModel`に分け、設定の値が
Haiku・`auto`のままでも既定（Sonnet）へフォールバックする。**GitHub Actions向け
（`claudeModel`・`claudeModelAssist`）は許可リスト方式でauto modeを使わないため対象外**——
引き続きHaiku・`auto`を選べる（前掲「使用するモデルの設定」）。

#### Haikuは起動専用のモデルとして選べる（#6315）

直し方が決まっている軽い作業（文言・文書・設定の修正）をHaiku 5.5に任せ、Claudeの利用枠を
長持ちさせる。**認証・認可やDBに関わる作業には使わない。** サブスクの同じ枠を使うので、枠を使い切った
後の代替にはならない。

- **選べるのは「実装を開始」と予約の明示指定だけ**（`LAUNCH_ONLY_CLAUDE_MODEL`・`parseLaunchClaudeModel`）。
  既定モデル・計画レビュー・全体レビュー・手作業セッション・復旧／引き継ぎのメニューには出ない。
  **「おまかせ」は#6360から、文言変更・配置変更などの簡単な作業に限ってHaikuも選ぶ**（判定プロンプト・Jevの基準が
  「迷ったらSonnet」を守らせ、AIを呼べないときのルール`pickModelByRule`はHaikuへ倒さない。判定記録は
  `model-pick-record.ts`だけがHaikuを読み、共有カタログは広げない）。
  Haikuのセッションを「作業を再開」で起こし直すと、設定の既定モデルになる
- **用途を絞る理由**: 過去の3件を同じ指示で直させた比較（各1回）で、Sonnet 5.5は3件とも合格か
  おおむね良好だったが、Haiku 5.5は1件が不合格（不要な列とマイグレーションを足し、発行済みの
  トークンがすべて使えなくなる変更。当時のテストは通る）、1件が難ありだった
- **auto modeに対応した。** 以前は`--permission-mode auto`で書き込みが拒否され、候補から外していた
  （#2756・#3248）。Haiku 5.5は[公式の仕様](https://code.claude.com/docs/en/permission-modes)で対応し、
  Claude Code 2.1.346で`--model haiku`が`claude-haiku-5-5`に解決されて、書き込みが拒否なしで通ることを
  確認した。**古いCLIのホストでは拒否されうる**
- **料金は入力の長さで2段階。** キャッシュ読み書きを含む入力が10万トークンを超えるリクエストは、
  全項目が5倍になる（[料金表](https://platform.claude.com/docs/en/about-claude/pricing)）。
  `scripts/lib/session-usage.sh`は応答ごとに、アプリ内AIは呼び出しごと（`pricingModelName`が
  `claude-haiku-5-5-long-prompt`へ振り分ける）に数える
- サブエージェント（Explore等）は他のモデルと同じく既定のSonnetのまま

削減効果と品質の両方を見ながら割り当てを調整できるよう、実際のコストは#903のJob Summaryで確認する。
品質は自動では測れないため、倒すステップは保守的に選び、問題があれば個別に戻す。

### 公開リポジトリのIssueはDeepSeekでも起動できる（#6289）

「実装を開始」とその予約のモデル欄には、**公開リポジトリのIssueのときだけ**「DeepSeek V4 Pro」
「DeepSeek Flash」も出る。選ぶと、Claude Codeの接続先を`https://api.deepseek.com/anthropic`へ
切り替えて起動する。`bwrap`の隔離内で動かすこと（#6783）、残る抜け道、検証の仕方は
[docs/deepseek.md](../deepseek.md)「ローカルの実装セッション」を参照。

**共用の許可リスト（`CLAUDE_LOCAL_MODEL_VALUES`）には入れていない。** 既定モデル・計画レビュー・全体レビュー・
一括予約・手作業セッションも同じリストを読むため、足すとそこでもDeepSeekを選べてしまう。起動と予約の
明示指定だけを`parseLaunchClaudeModel`で受け、「おまかせ」の候補にも入れない。

### 重いIssueだけモデルを上げる（#2717）

**モデルはIssueごとに、起動のたびに選べる。**「実装を開始」ダイアログの「モデル」欄で、
そのIssueだけFableやOpusへ上げられる。**選択肢はおまかせ・Fable・Opus・Sonnetの4つで、
最初に選ばれているのは設定（設定 ＞ 実行）の値**（#3106。それまでは「設定に従う」が既定で、
選んでも実際のモデルが分からなかったため削除した）。選んだ値は`DispatchJob.claudeModel`に入り、
払い出しAPIが`claudeLocalModel`として載せ直す——**pollerとランチャーは従来どおり
`claudeLocalModel`しか読まない**ので、この経路にpoller側の変更は要らない。

欄の中身は#2723で作り直した（下の「モデル欄には金額を出さない」「おまかせ」を参照）。
`claudeLocalModel`設定には「おまかせ」を表す`pick`（`MODEL_PICK_SETTING`）も入る（#3106）。
**検証は2つに分かれる**——設定の読み書きは`parseClaudeLocalModelSetting`（`pick`を通す）、
ジョブ・APIの`model`・払い出しは`parseClaudeLocalModel`（`pick`を弾く）。`pick`は
ダイアログが判定して**具体的なモデル名へ解決してから**積むので、pollerへは届かない。

**選択欄が出るのはサブPCを選んだときだけ**（Claude Code・Codexのどちらでも。#3192）。
GitHub Actionsは`reusable-issue-dispatch.yml`が設定を全体で読む別経路で、ジョブに積んだ値は
届かない（Issueごとに変えるならラベルの新設と全リポジトリへの配布が要る）。Codexを選ぶと欄の
中身がおまかせ・Astra・Sol・Terra・Lunaへ切り替わり、選んだ値は`DispatchJob.codexModel`に入る
（設計は[codex.md](codex.md)「モデルは起動ごとに選べる」）。

**全体の既定ではなく起動ごとの選択にしたのは、割高さが対話の長さで変わるから。**
`SessionUsage`の実測（直近90日・実装セッション619件・すべてOpus 5）では、1件あたりの
平均トークンは入力164・キャッシュ書き込み23.5万・**キャッシュ読み出し1,358万**・出力5.6万で、
Opus 5では**費用の64%がキャッシュ読み出し**になる。

| モデル | 入力 / 出力 / キャッシュ読み出し（$/MTok） | 実装セッション1件の目安 |
|---|---|---|
| Claude Haiku 4.5 | 1.00 / 5.00 / 0.10 | $2.11 |
| Claude Sonnet 5.5 | 2.00 / 10.00 / 0.20 | $4.22 |
| Claude Opus 5 | 5.00 / 25.00 / 0.50 | $10.55（実測の平均と一致） |
| Claude Fable 5.1 | 10.00 / 50.00 / **0.25** | $10.92（Opus 5比1.03倍） |

Fable 5.1は入力・出力がOpus 5の2倍だが、**キャッシュ読み出しだけは$0.25/MTokと半額**で、
長い対話ではこれが値上がりをほぼ相殺する。逆に数往復で終わるIssueや、キャッシュが効かない
アプリ内AIの単発呼び出しでは相殺が働かず、素の単価差がそのまま出る（Sonnet 5.5の5倍）。
**「Fableは一律に高い」ではなく「短い用途でだけ高い」**というのが実測の結論で、
だから既定を上げるのではなく重いIssueで選ぶ形にしている。

単価表は2か所にある。`scripts/lib/session-usage.sh`の`PRICES`（転記から金額を割る側）と
[`src/lib/ai-model-pricing.ts`](../../src/lib/ai-model-pricing.ts)（画面が実績の金額を出す側）で、
**料金が変わったら両方を直す**。どちらも**キャッシュ読み出しを倍率ではなく単価で持つ**
——一律0.1倍で数えると、Fable 5.1のセッションが実際の$10.92ではなく$21.11として記録される。

### モデル欄には金額を出さない（#2723）

上の表の「1件あたりの目安」を、起動ダイアログのチップの右端に出していたが**やめた**。

- **何の金額か画面から決まらない。** 1回ぶんなのか月額なのか、実費なのかAPI換算なのかが
  読み取れず、断り書きを足すほど欄が重くなる
- **差が判断に効かない。** 費用の6割強がキャッシュ読み出しのため、$10.92（Fable）と
  $10.55（Opus）はほぼ並ぶ。数字を見比べても選べない
- **実績は「AI使用量」の画面にある**（`session-usage-panel.tsx`）。モデル別・Issue別に、
  実測のトークンから割った額が出る。起動前の欄が目安を持つ必要はない

代わりにチップの2行目へ**向いている作業**を出す（`CLAUDE_MODEL_FIT_LABELS`、
`src/lib/app-settings.ts`）。選んだあとに下へ出していた説明文（`CLAUDE_MODEL_FIT_DESCRIPTIONS`）は
#3119で削除した（ダイアログを1画面に収めるため。チップの2行目と重複していた）。
見積りを出していた`estimateSessionCostUsd`と、その元の平均トークン数の定数は消した。

### 「おまかせ」はissue-deckが選ぶ（#2723・#2776）

**旧「おまかせ」は「CLIの既定」へ改名し、#2776で選択肢自体を削除した。** 実体は`--model`を
付けないことで、どのモデルで立つかはClaude Code側の設定・アカウントの既定で決まる——
**作業の内容に応じて選ばれるわけではない**のに、「おまかせ」は賢く選ぶように読める。まず
受付コメント（`lib/dispatch/session-start.ts`）が先に使っていた呼び方（「CLIの既定」）へ
揃え（#2723）、その後「どのモデルで動くか分からないまま起動できる方式」自体が不要という
Issueの要求により、ダイアログの選択肢（`MODEL_ENTRIES`）・設定画面の選択肢
（`CLAUDE_LOCAL_MODEL_OPTIONS`）の両方から`auto`を外した（#2776。前項）。

新しい「おまかせ」（全幅のチップ）は、**Issueの内容からissue-deckがモデルを選ぶ**。

- 押したときだけ`POST /api/issues/model-pick`を呼ぶ（開いただけでは呼ばない）。**例外は設定の
  値が「おまかせ」のとき**（#3106）で、モデル欄が出た時点（サブPCでClaude Codeを起こす実行先に
  なったとき）に**1回だけ自動で**呼ぶ。きっかけを「開いたとき」にしないのは、実行先のホスト
  一覧が開いた後に届くため。開くたびに記録をリセットし、失敗しても繰り返さない（やり直すときは
  「おまかせ」を押し直す）。実行先がActions・Codexのあいだは呼ばない
- 材料は**DBのIssue**（タイトル・本文・ラベル・コメント数）と、画面が既に持っていれば
  承認済みの計画コメント。**GitHubへは取りに行かない**
- 判定はアプリ内AI（既定はHaiku。`lib/claude/model-pick.ts`）。**呼べなかった・応答を読めなかった
  ときはルールへ倒す**（`pickModelByRule`）。ルールは本文に未解決の判断（原因の切り分け・複数案の
  比較）が書かれているときはOpus、それ以外はSonnet（既定。#4946でOpusから反転し、文書だけの短い更新を
  Sonnetへ振る特例は既定に吸収した）。**ラベル・本文の長さ・コメント数では昇格しない**（#4106）。
  ルールでは最上位（Fable）を選ばない——AIが落ちている間ずっと重いモデルで走ることになるため
- **選ぶ基準は「未解決の判断とリスク」で、新規画面・設計・調査という名称ではない**（#4106。#4101の
  「新しい画面の設計は`opus`」を置き換えた）。**Claudeは#4812でOpus既定に改めた**——Opusがコスパの基準で、
  通常の実装（仕様が決まった新規画面、既存パターンの機能追加、修正方法が分かっている不具合、未確定のUI/UX比較・
  相互依存する状態の整合・原因の切り分けを含む）はOpus、Sonnetは文言・色・余白・設定値の修正や
  1ファイル数行に収まる決まった手順のような本当に簡単な作業だけ、Opusでも不足する広範なアーキテクチャ判断は
  Fable。**#4831でSonnetの範囲を広げた**——ロジックに関わらないデザイン・見た目の変更（複数ファイルでも可）と、
  承認済みの計画などに変更点が具体的に書かれていて読めばそのまま手を動かせる作業もSonnetにする。ただし画面全体の
  見た目・デザインシステム・全体のレイアウトに関わる大きなデザイン変更は従来どおりOpus。
  **#4946でSonnet既定へ反転した**——Sonnetの方がコスパが良いとして、仕様が決まった新規画面・既存パターンの機能追加・
  修正方法が分かっている不具合を含む通常の実装はSonnet、Opusは**複雑な計画や設計**が要る作業（未確定のUI/UXや
  アーキテクチャの比較判断、相互依存する状態の整合、原因の切り分け、影響の大きい変更、大きなデザイン変更）に限る。
  Fableの条件は変えていない。**反転は計器の結果ではなく方針判断**（下の「判定の当たり外れを測る」）。
  Codexは従来どおり「最小のモデル」を選ぶ（Terra既定）。承認済みの計画があれば解決済みの
  設計課題を加算しない。文面の正は`model-pick.ts`の`CLAUDE_PICK_POLICY`（Claude）と`PICK_POLICY`（Codex）で、それぞれJev・アプリ内AIで共有する
- 本文・計画は上限（1200/1500文字）を超えると、先頭＋決定事項などの節（見出しに決定・方針・仕様等を含む）
  ＋末尾を渡す（`excerptForPick`）。それでも抜粋なので、判断材料が欠けるときは難しさと混同せず軽量にする
- **選んだ理由を必ず画面に出す。** 当たり外れのある判定なので、納得できなければその場で別の
  チップを押せることが前提。判定が終わるまで「実装を開始する」は押させない
- 積むのは**決まった具体的なモデル名**で、`auto`ではない。実行キューの印にも受付コメントにも
  そのモデルが出る（APIへ送る値の集合は#2717から変えていない）

### 「おまかせ」の判定はJevへ切り替えられる（#3189）

（#3245でこの設定はIssue作成のラベル付与にも効くようになった。末尾の「Issue作成のラベル付与にも同じ設定が効く」を参照）

**選ぶ側のAIだけを差し替える。** 選ばれるのは今までどおり`MODEL_PICK_CANDIDATES`
（sonnet・opus・fable）で、積み方も画面の見た目も変わらない。設定 ▸ 実行の
「おまかせの判定に使うAI」（`AppSetting.modelPickEngine`）で選ぶ。

- **Jev（TypeSafeのSystem Oneモデル）は文章を書かない。** 渡した選択肢から1つと確率だけを返す
  （`POST https://api.typesafe.ai/v1/systemone`・`src/lib/typesafe/system-one.ts`）。
  **候補外の答えが構造上返らない**ので、アプリ内AIに「JSONだけを出力してください」と頼んで
  読み取る経路（`parseModelPick`）で起きていた「応答を読めずルールへ倒れる」が無くなる
- **Jevのときは理由の文章も確信度も出さない**（#3255。聞くのも`choice`の1問だけ）。#3189では
  モデルの選択（`choice`）と一緒に難しさ（`score`）と「調査から始まるか」（`noul`）を聞き、
  `formatJevReason`が「難しさ 0.1/3・原因の調査から始まる見込み 9%と判定したためです」の
  1文を組み立てていた。**この2つはモデルの選択には使っておらず**、選ぶのは`choice`の答え
  だけだったため、**同じ入力から別々に出た答えが理由として並んでいる**形になっていた
  （難しさ 2.7/3 でも`sonnet`が選ばれうる）。読む人が判定の根拠と取り違えるので、表示・質問
  ともにやめた。画面に残るのは候補ごとの確率と、おまかせが選んだカードの印だけになる
- **候補ごとの確率は画面へ出す**（Jevのときだけ）。88%対10%ならそのまま押せばよく、
  45%対42%なら自分で選び直す材料になる——**Jevで判定したことも、確率が出ているかで分かる**
  （#3255でバッジをやめたため）
- **判定の材料は既存の経路と同じ**（Issueのタイトル・本文・ラベル・承認済みの計画）だが、
  **送信先が1社増える。** privateリポジトリ（`guchi-apps/vps`・`docs`・`subpc`）のIssue本文も
  対象になるため、**切り替える設定の説明文にその旨を出している**（既定はアプリ内AIのままで、
  選ばない限り送信先は変わらない）。アプリ内AIの送信先（Anthropic／OpenAI）は下の
  「アプリ内AIのモデルとプロバイダー」を参照
- **候補はエージェントごとに変わる**（#3192と同じ`CANDIDATES_BY_AGENT`）。Codexを選んでいる
  ときはCodexのモデル名を候補として渡し、Claudeのモデルが混じった確率は捨てる
- **`TYPESAFE_API_KEY`が未設定・呼び出しに失敗したときは、黙ってアプリ内AI→ルールへ倒す。**
  設定を戻さないと起動できない状態を作らない。キーはGitHub secret経由で本番の`.env`へ入る
  （`.github/secrets-manifest.tsv`・`deploy.yml`）
- **実装エージェントとしては選べない。** コードを書けないモデルなので、`MODEL_ENTRIES`にも
  `DispatchAgent`にも足さない
- 単価は入力$0.042/1Mトークン・**出力は無料**（返すのが文章ではないため）。消費量は他の
  アプリ内AI機能と同じ`model_pick`として計上する（`src/lib/ai-model-pricing.ts`の`jev`）

#### Issue作成のラベル付与にも同じ設定が効く（#3245）

Issue作成画面の「タイトル自動」（`POST /api/issues/suggest`）が付けるラベルの判定は、
`modelPickEngine`が`jev`のときJevが行う。**タイトルと種別（issue／question）はアプリ内AIのまま**
（Jevは文章を書けず、Issue本文どおりタイトル付与はJevへ移していない）。設定の列は共用で、
UIの名称だけ「判定に使うAI（おまかせ・ラベル付与）」にした（別カラムにするとマイグレーションが要るため）。

- **ラベルは複数付けられるので、1ラベルにつき1つの`noul`（付ける確率）で聞く。** しきい値は
  0.5（`JEV_LABEL_THRESHOLD`）。**どれも届かないときは確率が最大の1つを付ける**（AI経路の
  「種別を必ず1つ」を保つため）
- **優先度（`80.`〜`89.`）だけは`choice`。** 同時に2つ付くと意味が食い違うため。選択肢に
  「付けない」を入れ、本文に緊急性が書かれていなければそれが選ばれる。質問のキーは
  `label_<連番>`と`priority`で、ラベル名（`.`・`:`・空白を含む）をnoulのキーにしない
- 対象のラベルはAI経路と同じ`isAutoAssignableLabelName`の集合（30〜89番台。71・41・72〜75を除く）
- Jevが使えない（キー未設定・失敗・答えが読めない・対象ラベルなし）ときは、AIのプロンプトに
  ラベルの節を戻して従来どおりAIに選ばせる。Jevが判定したときはプロンプトからラベルの節を外す
- Issue編集ダイアログの「付け直す」はタイトルしか使わないので`labels: []`で呼ぶ（Jevを呼ばない）
- 消費量は`issue_suggest`として計上する（`askSystemOne`の`feature`）

### 判定の当たり外れを測る（#4852）

**Sonnet 5.6とOpus 5.6の単価差は2倍にとどまる**（入力$2/$4・出力$10/$20）。Sonnetでやり直しが
1回起きれば節約分は消えるため、Sonnetへ振る範囲は勘ではなく、やり直し率と費用で決める。
判定の経路・判定が出したモデル・Jevの確率は起動ジョブに残る（#4853。`DispatchJob.modelPickSource`
ほか）。それを使い道（やり直し・費用）と結ぶ計器が`scripts/model-pick-outcomes.sh`
（受け口`GET /api/dispatch/model-pick-outcomes`、集計は`src/lib/model-pick-outcomes.ts`）。

- **単位はIssue。** 期間内に最初に積まれたClaudeの起動ジョブを判定の記録とし、同じIssueの後続の
  起動ジョブ（取り消し・見送りを除く）を「再起動」として数える
- **モデルの軸は実際に走ったモデル。** `DispatchJob.claudeModel`は`auto`のこともあるため使わず、
  実装セッション（`SessionUsage`の`source=local`・`kind=implementation`）の主モデルを採る。無ければ
  判定が出したモデル。判定と違えば「上書き」として数える
- **修復は`SessionUsage`のGitHub Actions行で数える。** `workflowName`は`GITHUB_WORKFLOW`（callerの
  `name:`）なので、`Claude CI Fix`・`Claude Conflict Resolve`・`Claude PR Repair`・`Claude Review Fix`
  を表示名の部分一致で判定する。**callerの名前を別の語へ変えた配布先は数えない。** PR番号しか持たない
  行は、同じPRでIssue番号も持つ行からIssueを引く。`PullRequestRepairRun`はPR×種別で1行に上書き
  され回数が残らないため使わない
- **Claude自動レビューの「要修正」は数えていない。** DBに残らず、PRコメントのマーカー
  （`issue-deck-review-verdict:changes-requested`）にしか無いため。review-fixの実行で近似する
- 費用はIssueに紐づく`SessionUsage`の合計（実装・修復・レビューを含む）なので、**やり直しの費用は
  平均費用に入っている。** 保持期間は180日（`SESSION_USAGE_RETENTION_DAYS`）で、それより長くは測れない

**見直しの判断基準。** 各群（モデル×経路×確率帯）が**20件に届くまでは結論を出さない。**

- Sonnet群の平均費用が、同じ経路のOpus群の**0.8倍以上**なら、やり直しで節約が消えている。その経路で
  Sonnetへ振る範囲を狭める（ルールなら`pickModelByRule`の条件、Jevならしきい値を上げる）
- Sonnet群のやり直し率がOpus群より**15ポイント以上高い**ときも同じく狭める
- Jevの確率帯`high`（P(sonnet) ≥ 0.7）でやり直し率がOpus群と変わらず、平均費用が0.6倍以下なら、
  しきい値を下げる余地がある。`low`帯で人がSonnetのまま起動したIssueの結果も材料にする
- **Sonnet群のやり直し率が低くても「Sonnetで足りる」とは読まない。** 簡単なIssueほどSonnetへ振られる
  ため、Opus群との差には難しさの差が混ざる。比べるのは同じ経路・同じ確率帯の中に限る

**#4946のSonnet既定への反転は、この基準の外で行った方針判断である。** 上の基準はSonnetへ振る範囲を
**狭める**ための条件で、当たらないことは範囲を**広げる**根拠にならない。反転の時点（直近90日）で経路×確率帯が
20件に届いた群は無く（Jevは`low` 50件・`high` 6件、他は記録前の`unrecorded`）、全体平均の
Sonnet $2.98／Opus $11.17・やり直し率10%／7%は難しさの偏りを含む参考値にとどまる。**反転後は同じ基準で
見直す**——反転後の起動で各群が20件に届いたら、Sonnet群が費用0.8倍以上・やり直し率15ポイント以上の
どちらかに当たる経路でSonnetの範囲を狭める（Opusへ戻す）。

自動修復の2回目以降でモデルを上げる案は別に調べている（#4854）。

### 「設定に従う」は削除し、設定の値を最初の選択にする（#3106）

#2776で「設定に従う」チップに実際のモデル名を出したが、そもそも**どのモデルで立つのかを
チップの外（設定）まで見に行かないと分からない**選択肢だった。#3106でチップごと削除し、
アプリ設定「サブPC（Claude）：計画・実装」の現在値（`claudeLocalModel`）を、**ダイアログを開いた
ときに最初から選ばれているモデル**にした。設定が「おまかせ」なら判定を自動で走らせる（前項）。

値は`issue-deck-shell.tsx`がトップレベルで保持しているものをそのまま渡す
（`StartImplementationDialog`は自分では取りに行かない）。**取得口をダイアログ側に増やすと
既存の判断（`dispatch`propと同じ理由。#1262）と食い違うため**、呼び出し元（`issue-detail.tsx`・
`mobile-issue-detail.tsx`・`create-issue-dialog.tsx`）を経由してバケツリレーする形にした。
`/issues/new`（別ウィンドウ）は`issue-deck-shell.tsx`を経由しないため、`dashboard/page.tsx`と
同じくページ側でDBから直接読む。

**「おまかせ」の判定が効くのは「実装を開始」ダイアログだけ。** モデルを付けずにジョブを積む
経路——「ローカルで開始」（`use-local-session-launch.ts`）・
PR修正依頼でのセッションの呼び戻し・一括停止からの「再開」（`agent-resume-run.ts`）——は、
払い出し（`claim`）の`job.claudeModel ?? claudeLocalModel`へ流れ込み、`claudeLocalModel`が
`pick`だと`parseClaudeLocalModel`が弾いて**既定のSonnetで起動する**（判定はしない。積む処理に
AI呼び出しと待ち時間を入れないため）。設定の説明文にもこの旨を書いてある。

### 判定の経路・確率・上書きを起動ジョブに残す（#4853）

判定の当たり外れを後から測るため、「実装を開始」ダイアログから積んだ起動ジョブに
`DispatchJob.modelPickSource`（`jev` / `ai` / `rule` / `manual`）・`modelPickModel`（判定が出した
モデル）・`modelPickProbabilities`（候補ごとの確率。Jevのときだけ）を残す。次の5時間枠は
`NightlyRunEntry`の同名の列へ控え、起動時にジョブへ写す。

- **開いている間に判定が出ていれば、別のチップへ切り替えて積んでも判定の記録は残す。**
  `modelPickModel`と積んだモデル（`claudeModel`、Codexなら`codexModel`）の食い違いが「人が判定を
  上書きした」記録になる。判定を一度も走らせずに選んだ起動は`manual`（判定のモデル・確率はnull）
- **判定がJev→アプリ内AI→ルールと倒れたときは、最後に答えた経路が残る**（判定APIの`source`のまま）
- **既存行・ダイアログ以外の経路（ローカルで開始・再開・計画レビュー等）はnull**（再計算しない）。
  モデルを付けずに積んだ起動も記録しない
- 受け口は記録を`parseModelPickRecord`（`src/lib/claude/model-pick-record.ts`）で既知の語に絞り、
  **形が違っても起動は断らず記録しないだけ**（測るための付帯情報で、起動の入口を塞がない）
- 「判定と実際のモデルが違った割合」は、`modelPickSource IN ('jev','ai','rule')`の行のうち
  `modelPickModel <> COALESCE(claudeModel, codexModel)`の割合で出せる（集計画面は未作成。#4852）

### 実際に動いているモデルをセッションに出す（#2723）

Issue詳細のセッション表示（`issue-session-status.tsx`）に「モデル Opus」の印が出る。
**起動時に指定した値ではなく、転記の集計（`SessionUsage.models`）から引いた実物。**
「おまかせ」で立てたときに実際どのモデルになるかはダイアログの判定結果（前々項）でも
分かるが、**そのセッションで実際に動いたモデル**が知りたいときはこちらを見る
（設定の変更前に積まれたジョブでは両者がずれることがある）。

**出どころが転記の集計しか無いため、遅れがある。** pollerが5分ごとに報告するので、
**最初の応答が集計されるまで印は出ない**（そのときは欄ごと出さない）。突き合わせは
ホスト・リポジトリ名・Issue番号で行い（`SessionUsage`はtmuxのセッション名を持たない）、
**同じIssueの前回のセッションを拾わないよう`endedAt`がそのセッションの`firstSeenAt`以降の行
だけを見る**（`lib/dispatch/sessions.ts`の`resolveSessionModels`）。Claude Codeが小さな処理で
別のモデルを使うと2つ以上並ぶので、「AI使用量」の画面と同じく全部を「・」で並べる。

### サブエージェントは既定でSonnetにする（#3118）

**サブPCのローカルセッションが`Agent`ツールで起こすサブエージェント（Explore・Plan・
general-purpose）は、メインのモデルに関わらずSonnetで動かす。** `run-issue-session.sh`が
起動時に`CLAUDE_CODE_SUBAGENT_MODEL=sonnet`と`CLAUDE_CODE_SUBAGENT_MODEL_FORCE=1`を渡す。
`ISSUE_DECK_CLAUDE_SUBAGENT_MODEL`で別のモデルに変えられ、`inherit`なら従来どおり親を引き継ぐ。

それまでは設定も基準も無く、Claude Codeの既定どおり**親のモデルを引き継いでいた**。直近30日の
転記（issue-deckのworktree、サブエージェント127件）を割ると、サブエージェントの費用は約$119で
全体（約$1,150）の約1割、**そのうち$73がOpusで動いたExplore**だった。読むだけの調査に
メインと同じモデルは要らないため、ここだけを下げる。見込める削減は月$40前後と小さく、
**費用の大半はメインセッションのキャッシュ読み出し**（前掲の表）なので、効く手段は引き続き
「実装を開始」のモデル欄（重いIssueだけ上げる）の方にある。

- **`CLAUDE_CODE_SUBAGENT_MODEL`だけでは効かない。** Claude Code 2.1.278のモデル解決は
  「Agent呼び出しの`model`指定 → エージェント定義（frontmatter）の`model` → 環境変数 → 親を継承」
  の順で、組み込みのExplore・Planは定義側で`model: inherit`を明示している。実機でも、
  環境変数だけではExploreがOpusのまま、`_FORCE`を足すとSonnetになった。`_FORCE`は定義と
  呼び出しの`model`指定を無視させる（呼び出しで`inherit`を指定した場合だけは親を引き継ぐ）
- **forkは対象外。** forkは常に親のモデルで動く（Claude Codeの仕様）ため、作業を丸ごと委ねる
  用途の品質は変わらない（そもそも実装そのものを委ねることは禁じている。#2896）
- **既定をHaikuにしない**（#3121）。**Haikuでも動く**。Claude Code 2.1.278で`--permission-mode auto`・メインSonnet・
  `CLAUDE_CODE_SUBAGENT_MODEL=haiku`＋`_FORCE`としてExploreを起こすと、当時の`haiku`だった
  `claude-haiku-4-5`でBash・Read・Grepが通り、権限モードも`auto`のままだった（#3118の時点では
  ここを誤って書いていた）。確かめたのは読み取り専用のExploreだけで、general-purposeが書き込み系の
  ツールを使うときの挙動は未確認。現在の`haiku`は`claude-haiku-5-5`に解決される（前掲「Haikuは
  起動専用のモデルとして選べる」）が、サブエージェントとしては測り直していない
- それでも既定にしないのは、**探索の品質を測っていない**から。単価はSonnet 5.5が$2/$10、Haiku 5.5が
  $0.1/$0.5（入力が10万トークンを超える呼び出しは$0.5/$2.5）で、上の30日の実測から概算すると
  Sonnet比の上乗せ削減は月$20〜50程度（実測ではなく単価からの計算）。一方で探索の取りこぼしや
  誤った要約はメインのセッション（費用の大半を占めるキャッシュ読み出し）の往復を増やす方向に効き、
  差額を食い潰しうる。試すときは`ISSUE_DECK_CLAUDE_SUBAGENT_MODEL=haiku`で起動し、転記の費用と
  メイン側の往復数をSonnetと比べてから既定を見直す
- **ExploreだけHaikuにする、のような種類ごとの割り当てはしない。** `_FORCE`は定義を無視して
  全サブエージェントに1つのモデルを当てる。分けるには組み込みExploreの定義を`.claude/agents/`で
  上書きするしかなく、Claude Code側の定義の更新に追従できなくなる
- **無人実行（GitHub Actions）は対象外。** 計画ステップは`Agent`を封じており（#780）、
  使うモデルは`claudeModel`・`claudeModelAssist`で全体に決めている

**Codexの計画承認時には「同じモデルで継続」と「軽いモデルへ引き継ぎ」を比較して選べる。** 既定は前者。
実測では費用の64%が実装中の長い対話のキャッシュ読み出しで、切替はキャッシュを作り直し、会話の
全履歴も失うためである。後者を選ぶと、既存の引き継ぎ機構が承認済み計画・直近の会話の抜粋・
ブランチ状態を新規セッションへ渡す。仕様が固まり実装が短い場合だけ、軽いモデルを選ぶ。
Claude Codeは承認フックが元の会話を直ちに再開するため、競合を避けて同一会話を継続する。
CLI固有の`opusplan`には依存しない。

## Claude使用量の可視化（#903）

各Claude Codeステップの直後に、`.github/scripts/summarize-claude-usage.sh`を呼ぶステップを置いている。
`claude-code-action`の`execution_file`出力から、そのステップのコスト・ターン数・所要時間・
トークン内訳・権限拒否を抽出し、GitHub ActionsのJob Summaryへ表として出力する。

対象は`claude-issue-dispatch.yml`の5ステップ（計画提示・計画レビュー・分割・質問応答・実装）に加え、
`claude-review-develop.yml`・`claude-ci-fix.yml`・`claude-conflict-resolve.yml`・
`claude-pr-repair.yml`・`release-flow-version.yml`の各1ステップ。

**このスクリプトはジョブを失敗させない。** 計測は補助情報であり、`execution_file`が無い・
`claude-code-action`側のJSONスキーマが変わった・`jq`が失敗した場合でも、本来の処理（実装・
レビュー等）の成否に影響を与えてはならない。そのため`set -e`を使わず、抽出できなかった項目は
`-`と表示して常に`exit 0`する。

見るべき点は主に2つ。

- **キャッシュ読み出しトークンが極端に大きいステップ** — 大きいファイルを文脈に載せたまま何ターンも
  回している疑いがある。#901の調査時の実測では、`.github/workflows/claude-issue-dispatch.yml`
  （当時161KB）を丸ごと1回Readしたrunで、平均文脈が10.8万トークンに達していた
- **権限拒否（`permission_denials`）** — プロンプトが指示している操作が`--allowedTools`に
  無いという設定漏れの可能性が高い。拒否1回はそのまま1往復であり、その時点の文脈をまるごと
  再送するため、放置するとコストに効く

トークン使用量の削減施策全体は#910で管理している。効果測定なしに削ると、安くなったのか単に
手を抜くようになったのかを区別できないため、この可視化を先に入れている。

## アプリ内AIのモデルとプロバイダー（#2562・#2568）

issue-deck自身が外部AI APIを呼ぶ機能は、必要な判断力に合わせて2系統のモデル設定へ分ける。

| 設定画面の表記 | 対象機能 | 既定モデル |
|---|---|---|
| アプリ内AI：要約・検索・文章整理 | Issue・コメント要約、類似Issue検索、本文整理、並び替え、Issue作成補助 | Claude Haiku 5.5（高速） |
| アプリ内AI：原因診断・新規アプリ相談 | 手作業失敗の原因診断、新規アプリの構成相談 | Claude Sonnet 5.6（標準） |

**Haiku 5.5は思考を切って呼ぶ**（#5668）。思考が既定で有効で、思考ぶんも`max_tokens`を消費するため、
短い答えに合わせた上限だと本文が出ないまま打ち切られる。`request.ts`が一括で付ける。

**原因診断・新規アプリ相談など推論側の呼び出しは`output_config.effort: "high"`を明示する**（#6457）。
Opus・Sonnet 5.6は`effort`の既定が`medium`で、思考も切れないため。`request.ts`が一括で付ける。

**思考を切れないモデル（Sonnet・Opus・Fable）で呼ぶときは、機能の区分に関係なく**、各機能が指定する
`max_tokens`（答えの長さに合わせた値）へ思考ぶんの余裕（`THINKING_HEADROOM`）を`request.ts`が足す
（#6466・#6468）。推論側の機能はモデルに関わらず足す。利用枠の探り（`plan_usage`）には足さない。
機能側で思考ぶんを見込まない。

定型的な抽出・整形に上位モデルを使わず、誤った判断の影響が大きい診断・相談にはSonnetを使う。
`src/lib/claude/request.ts`が機能名から設定を選ぶ唯一の送信口で、`claude-`モデルはAnthropic
Messages API、`gpt-`モデルはOpenAI Responses APIへ送る。

Claudeモデルは`CLAUDE_CODE_OAUTH_TOKEN`、GPTモデルは`OPENAI_API_KEY`を使用する。選択中のモデルに
対応する認証情報が無い場合だけ、各APIは`not_configured`を返す。OpenAIの応答は共通送信口で既存の
テキスト・usage形式へ正規化するため、各AI機能はプロバイダーごとの分岐を持たない。モデル別の実測
トークン数は、どちらのプロバイダーも同じ機能別集計として記録する（**画面での表示は#3062で
削除した**。計上だけが残っている）。API換算の目安金額の単価は
[`src/lib/ai-model-pricing.ts`](../../src/lib/ai-model-pricing.ts)から引き、**単価を知らない
モデルが1つでも混じっている機能には金額を出さない**——足りない分を0として足すと実際より安く見える。

**Claudeへ送る`system`の先頭には、送信口が必ずClaude Codeの名乗りブロックを差し込む**（#5006）。
`CLAUDE_CODE_OAUTH_TOKEN`（サブスク枠のOAuth）は、`system`の**独立した最初のブロック**が
`You are Claude Code, Anthropic's official CLI for Claude.`でないと、Sonnet・Opusを
`429 rate_limit_error`（message `"Error"`）で拒否する。Haikuは名乗りが無くても通る。利用枠の
ヘッダ（`anthropic-ratelimit-unified-*-status`）は`allowed`のままなので、**枠の上限ではない**。
名乗りを機能の`system`文字列へ連結しても通らないため、機能ごとの指示は後続のブロックに置く。
この入口を通らずにOAuthトークンでSonnet・Opusを呼ぶ処理を足すと、同じ429になる。

**Claude Fable 5.2も候補に入っている**（#2717）が、ここでの呼び出しは1往復で終わり
キャッシュがほとんど効かないため、単価差（Sonnet 5.6の4倍）がそのまま金額に出る。上の
「重いIssueだけモデルを上げる」で書いたセッションの話とは逆向きになる点に注意する。

## 自動投稿コメントへの実行ログリンク付与

`claude-issue-dispatch.yml`・`issue-labels.yml`がGitHub Actions上で`gh issue comment`を使って
自動投稿するコメント（着手通知・計画提示・計画提示失敗時のフォールバック・画面確認待ちの通知・
develop向けPR作成完了・developマージ完了）には、末尾に`実行ログ: <ワークフロー実行のURL>`を
追記している（issue #106）。URLは`${{ github.server_url }}/${{ github.repository }}/actions/runs/${{ github.run_id }}`
で組み立てられ、そのコメントを投稿した1回のワークフロー実行を指す。人間がコメントから該当する
Actionsの実行ログへワンクリックで辿れるようにし、無人実行時のトラブルシュートを追跡しやすくする
のが狙い。計画提示ステップの計画コメント自体はClaude Codeエージェントが投稿するため、シェル
スクリプト側でURLを組み立てて渡すのではなく、プロンプトの指示に組み込んでエージェントに
追記させている。

## `anthropics/claude-code-action`を一時的にSHAへ固定していた（#2936・#2937）

再利用ワークフローの`claude-code-action`ステップは**動くタグ`@v1`を参照する**。2026-09-08〜
（#2936）は一時的にコミットSHA（`9c5ddab2e6d17b83ea679153b31f1d5f023cf636` = `v1.0.217` =
Claude Code 2.1.263）へ固定し、上流の`@v1`がClaude Code 2.1.278を入れるようになったのを
確かめてから`@v1`へ戻した（#2937）。

`@v1`が指した`v1.0.218`は`base-action/action.yml`の`CLAUDE_CODE_VERSION`を2.1.265へ上げた。
**このバージョンのネイティブインストーラは、GitHubホストランナー上で`~/.local/bin/claude`の
launcherを作らないまま成功を報告し**、直後のSDK実行がENOENTで落ちた。

```
✔ Claude Code successfully installed!
  Location: ~/.local/bin/claude
⚠ Setup notes:
  ● claude command at /home/runner/.local/bin/claude missing or broken (/home/runner/.local/bin does not exist)
...
ReferenceError: Claude Code native binary not found at /home/runner/.local/bin/claude.
```

- **インストーラが0で終わるため、actionの3回リトライも効かない**
- **ランナー固有で、手元では再現しない。** サブPC上の隔離した`$HOME`で同じ`install.sh 2.1.265`を
  流すとlauncherは正常に作られた。確かめられるのはActions上の実行だけ
- **止まるのはレビューだけではない。** 同じactionを使う実装・計画・分割・質問応答・CI修正・
  コンフリクト解消・リリースPR作成の全経路が同時に止まる（フリート全リポジトリ）
- 上流Issue: [anthropics/claude-code-action#1817](https://github.com/anthropics/claude-code-action/issues/1817)

### 再発したとき

同じ症状（`native binary not found`）が出たら、直前の正常版のコミットSHAへ固定する。
`uses: anthropics/claude-code-action@v1`は再利用ワークフロー6ファイルの10か所にある。

```bash
grep -rn "anthropics/claude-code-action@" .github/workflows/
```

固定したままにするとClaude Codeのバージョンが凍結し、actionの新機能とずれていく
（`path_to_claude_code_executable`の説明にあるとおり、古いバージョンの使用は上流も推奨していない）。
戻す前に、`@v1`が入れるバージョンが壊れた版より後になっているかを次で確かめる。

```bash
gh api repos/anthropics/claude-code-action/contents/base-action/action.yml --jq .content \
  | base64 -d | grep CLAUDE_CODE_VERSION=
```

### 配布先へ届くまで

各リポジトリのcallerは`@workflows/vN`でタグ固定しているため、**固定も解除もフリートへ効くのは
`develop`→`main`のリリースを通し、画面（設定＞フリート運用）の「新しいタグを切って配る」を
押した後**。issue-deck自身のcallerはローカルパス参照なので`develop`へ入った時点で効く。
