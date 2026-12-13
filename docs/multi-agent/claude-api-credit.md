# 月次APIクレジットを先に使う（#5932）

> いつ読むか: アプリ内AI・`claude -p`の課金先を触るとき、キーを登録・外すとき。

## 公式の仕様（2026-12時点）

サブスクに付く月次APIクレジットはMax $100・Ultra $200・Team（席ごと）。**Pro・Free・Enterpriseは対象外**で、
未使用分は繰り越されない。出典:
[Monthly API credits](https://support.claude.com/en/articles/17154008-monthly-api-credits-for-max-ultra-and-team-plans)

| 使える | 使えない |
| --- | --- |
| Claude API・Agent SDK・自分で実行する`claude -p`（紐付けた組織のAPIキー） | 対話型のClaude Code（端末・IDE・Web）・利用上限の超過分・GitHub Action |

尽きた後は、その組織に購入クレジットか自動チャージがあれば**そこから課金が続く**。無ければ失敗する。

## issue-deckでの使い方

キーがあれば**普段からクレジットで実行し（使いどころは画面で切り替えられる。後述）、残高切れ・キー不備のときはサブスク枠へ戻す**。キーが無ければ従来どおり。

| 経路 | キーの置き場 | 実装 |
| --- | --- | --- |
| アプリ内AI | 共有トークン画面の`CLAUDE_CREDIT_API_KEY` | `src/lib/claude/credit.ts` |
| サブPC・Mac miniの`claude -p`（コードレビュー・全体レビュー・計画レビュー・公開の自動修正・iOS事前確認の修正） | `~/.config/issue-deck/claude-credit.env`（chmod 600）の`CLAUDE_CREDIT_API_KEY=...` | `scripts/claude-credit-run.sh` |

- 利用枠の取得（`plan_usage`）は常にサブスク。実装・手作業セッションとGitHub Actionsは変えない
- **キーを`dispatch.env`や環境変数に置かない。** pollerが展開し、対話型のセッションにも渡る
- **新しい非対話の呼び出しを足すときは`claude`ではなくラッパーを呼ぶ。** 副作用がある処理は
  `CLAUDE_CREDIT_BEFORE_RETRY`で再実行の可否（結果が投稿済みでないか・作業ツリーを戻せるか）を渡す
- 残高切れの判定は出力をヒアストリングで`grep -q`へ渡す。パイプにすると`grep -q`が先に終了して
  後ろの`tail`がSIGPIPEで落ち、`pipefail`で「一致しない」になる（#6293）
- `CLAUDE_CREDIT_BEFORE_RETRY`は子の`bash -c`で走り、`pipefail`は引き継がれない。照会の失敗は
  パイプに頼らず戻り値で返す（失敗を「未投稿」と読むと二重に実行する）
- やり直しの標準出力は2回目のものだけ。1回目が費用（`total_cost_usd`）を返していれば
  `--max-budget-usd`は残りに減らし、`CLAUDE_CREDIT_SPENT_FILE`へ1回目の費用を書く（再開では書かない）
- **途中まで進んだ`claude -p`は最初からやり直さず、同じセッションをサブスク枠で続ける**（#6277）。
  後述の「途中で尽きたときの再開」
- 失敗後の1時間はクレジットを試さない（アプリ内AIはプロセス内、`claude -p`は
  `~/.local/state/issue-deck/claude-credit/unavailable-until`。消せばすぐ試す）
- クレジットで実行した分は使用量のモデル名に`api-credit/`が付き、Issue別の「5時間枠の何%」の換算から除く
- 残高を取得する手段は無いので、画面に残高は出ない。Consoleで確認する

## 途中で尽きたときの再開（#6277）

`claude -p`は1回の実行で何度もAPIを呼ぶので、クレジットが途中で尽きると調査・編集が途中まで進んだ状態で
止まる。ラッパーはその作業を捨てず、同じセッションIDを`claude -p --resume <id>`でサブスク枠のまま続ける。
渡すのは「中断した時点から続け、最初の指示が求める形式で最終出力を返す」という固定の1文で、
元の引数（`--model`・`--allowedTools`・`--output-format`など）はそのまま付ける。

- 再開するのは、**プロンプトを標準入力で受けていて、転記（`~/.claude/projects/*/<id>.jsonl`）に応答が1つでも
  残っているときだけ**。APIエラーの行（`isApiErrorMessage`）は応答に数えない。最初の呼び出しで尽きた
  （進捗が無い）・転記が無いときは従来どおり最初からやり直す
- 再開の前の確認は`CLAUDE_CREDIT_BEFORE_RESUME`で渡す。**`CLAUDE_CREDIT_BEFORE_RETRY`は呼ばない**
  （修正系はそこで作業ツリーを戻しており、再開では途中の編集を残したいため）。コードレビュー・計画レビューは
  「結果が未投稿か」を両方へ渡している
- `--fork-session`は付けない。別IDへ分けると、写された履歴がサブスク側の転記として二重に数えられる
- 切り替えた時刻を`sessions`へ`<id> <epoch秒>`の行で残し、`scripts/lib/session-usage.sh`はそれより後の応答に
  `api-credit/`を付けない。1行に両方が混ざるので、クレジット分の金額と応答数を
  `apiCreditCostUsd`・`apiCreditResponses`で別に送り、5時間枠の換算はそれを引いた額、
  クレジット使用額はその額だけを数える（#6286。列が無い行はモデル名に`api-credit/`があれば全額）
- 予算（`--max-budget-usd`）はやり直しと同じく1回目の費用を引いた残りにする。CLI 2.1.346の実測で、
  `--resume`の予算はその回に使う分だけに掛かり、出力の`total_cost_usd`は再開前を含む累計だった。
  そのため再開では`CLAUDE_CREDIT_SPENT_FILE`を書かない（呼び出し元が足すと二重になる）
- アプリ内AIは1リクエストごとに切り替わるので、引き継ぐものが無い

## 使いどころの切替（#6011）

実行状況の「Claude Code」カードを押すと開く詳細ダイアログで、キーがあるときにクレジットを**いつ**使うかを選ぶ
（`AppSetting.claudeCreditMode`）。アプリ内AIと`claude -p`のラッパーの両方が従う。

| モード | 動き |
| --- | --- |
| 常に使う（`always`・既定） | キーがあれば常にクレジット。#5932の従来の動き |
| 枠の進みで判断（`auto`） | 5時間枠・週間枠のどちらかで使用率が時間の経過率を超えるか、残りが5時間枠で20%以下・週間枠で10%以下ならクレジット（#6121）。両方余裕があればサブスク枠 |
| 使わない（`never`） | キーを消さずにクレジットを止める |

- 判定の正は純関数`decideApiCreditUse`（`src/lib/claude/credit-policy.ts`）の1か所。画面・アプリ内AI
  （`fetchWithApiCredit`）・ラッパー用の`GET /api/dispatch/api-credit`（`DISPATCH_SECRET`認証）が同じものを使う
- 枠の値は`peekClaudeUsage`のキャッシュを読むだけで、**判定のために探りは送らない**（送信が5時間枠を開始する）。
  値は`sweepAgentUsageLimitPause`がpollerの巡回ごとに取り直している。30分より古い・取れていないときは`always`扱い
- **リセット時刻を過ぎた枠は「リセット済み＝使用0」として扱う。** `peekClaudeUsage`はリセット後も前の枠の値を返すため、
  そのまま比べると前の枠の使用率で切り替えてしまう。リセット時刻の無い枠は判定から外す
- ラッパーは実行のたびに問い合わせ（`dispatch.env`の`APP_BASE_URL`・`DISPATCH_SECRET`、5秒）、応答の`mode`を
  `~/.local/state/issue-deck/claude-credit/mode`へ残す。届かないときはそれに従い、`never`ならキーを使わない
  （記録が無ければ従来どおりクレジット）。ラッパーは呼ばれるたびに読み直されるので、pollerの再起動は要らない
- 残りの閾値（5時間枠20%・週間枠10%）は定数。画面からは変えられない。時間の超過には余裕幅を持たせないため、枠の開始直後はわずかな使用でも切り替わる

## `GET /api/ai-usage`の行の統合と利用側の集計（#6330）

応答は`api-credit/`と`-long-prompt`を外し、機能ごとに同じモデルの行を合算して返す。

**行の統合は、利用側のops-dashboardの表示に影響しない。このAPIを読んでいないため**（#6337でops-dashboardの
`main`を確認）。連携先の一覧`src/lib/ai-app-usage/sources.json`にissue-deckは無く、「アプリ別のAI利用」の
issue-deckの行は`/api/typesafe/usage`から補ったJevだけ。

連携先に足す場合に確かめること。

- 回数の合計は変わらない。`callsByModel`が`canonicalModelId`ごとに`calls`を足し、`summarizeApps`が
  `features`を合計する（`src/lib/ai-app-usage/summarize.ts`。どちらも加算）
- `claude-haiku-5-5`はops-dashboardの単価表（`src/lib/ai-app-usage/models.ts`）の組み込み一覧に無く、
  画面から足していなければ名前がIDのままになり、金額は「不明」になる

## 使った概算額のAPI（#5953）

`GET /api/api-credit/usage?since=<ISO 8601>`は、`since`以降にクレジットで使った概算額を返す。
StatusHubが残高の推定に使う。認証は`/api/ai-usage`と同じ`OPS_API_TOKEN`のBearer。
**StatusHubは形が違うと応答全体を捨てるので、項目名・型を変えない**（型は`src/lib/api-credit-usage.ts`）。

- 材料はアプリ内AIの`ClaudeApiUsageBucket`と`claude -p`の`SessionUsage`の、`api-credit/`付きの行
- バケットは7日で消すが、クレジットの行だけ62日残す。`recordedSince`は残っている最古の記録で、
  62日より前にはしない
- `since`をまたぐセッションは全額を数える
- `claude -p`がサブエージェントを使った分の転記は集計していないため、その分は少なく出る

## 設定

1. claude.aiの Settings > Billing の「API credits」でConsoleの組織を紐付ける（対象プランに入って7日以降）
2. その組織で**自動チャージをOFF**にする。専用ワークスペースを作り、支出上限を設定する
3. そのワークスペースでAPIキーを発行する
4. issue-deckの共有トークン画面へ`CLAUDE_CREDIT_API_KEY`の名前で登録する
5. サブPC・Mac miniの**両方で、先にチェックアウトを更新してpollerを再起動する**（画面の「更新して再起動」）。
   pollerは起動時に`scripts/lib/session-usage.sh`を読み込むため、再起動するまで旧い集計のまま
   `api-credit/`が付かない。レビューなどのランチャーは新しいファイルを使うので、先にキーを置くと
   クレジットの実行がサブスク枠の換算へ混ざる
6. 各ホストの`~/.config/issue-deck/claude-credit.env`へ書き、`chmod 600`する

外すときは共有トークンとファイルを消す（再起動は要らない。アプリ内AIは最大1分で反映）。

## 注意

- `claude -p`のレビューはツールを使えるため、実行中のキーを読み得る。支出上限で被害を抑える
- 残高切れの文言は実キーで確かめていない（ラッパーの`FAILURE_PATTERN`・`classifyCreditFailure`）。
  最初に尽きたときにログを確かめる
