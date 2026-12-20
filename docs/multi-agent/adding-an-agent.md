# ローカルセッションのエージェント（CLI）を増やす（#5720）

**いつ読むか**: Claude Code・Codex CLIに続く3種類目のエージェントCLIを足すとき。エージェントの
種別で分岐するコードを書くとき。

索引: [Issueごとの複数Claude Codeエージェント運用 設計](../multi-agent-workflow.md)・
[Codex CLIでローカルセッションを起こす](codex.md)

## 種別の正は登録表

エージェントの種別は[`src/lib/agents/registry.ts`](../../src/lib/agents/registry.ts)の
`AGENT_IDS`・`AGENT_DEFINITIONS`だけで定義する。`DispatchAgent`・`IssueImplementationAgent`・
`DefaultDispatchAgent`・`ModelPickAgent`などの型と、`DISPATCH_AGENTS`・`SESSION_USAGE_AGENTS`・
`DISPATCH_AGENT_OPTIONS`の一覧は、どれもここから派生している。

以前は`"claude" | "codex"`の型が20か所ほどに別々に書かれ、`agent === "codex" ? … : …`のように
**「Codexでなければ Claude」と決め打ちした2択**が100か所近くあった。この形のまま種別を足すと、
型は通るのに新しい種別が黙ってClaudeとして扱われる。

## 分岐の書き方

種別ごとに違うものは、次のどれかで書く。**`else`へ黙って落ちる2択は書かない。**

| 違うもの | 書き方 | 例 |
| --- | --- | --- |
| 性質（表示名・CLI名・Remote Control／Plan modeの有無・5時間枠の有無） | 登録表の`AgentDefinition`に持たせ、`getAgentDefinition(agent)`・`agentLabel`・`agentToolLabel`で引く | `issue-session.ts`のRemote Control URL、`check-user-guidance.ts`の「端末から答える」案内 |
| 種別ごとの処理・設定列の読み分け | `switch (agent)`＋`default: return assertNeverAgent(agent)`、または`Record<AgentId, …>` | `dispatchJobAgentModel`・`hostSupportsAgent`（`dispatch-job.ts`）、`agentModelColumns`・`AGENT_LOCAL_MODEL_CATALOG`（`app-settings.ts`）、`execution-flow-settings.ts` |
| 「別のエージェント」 | `alternativeAgentId`・`otherAgentIds` | 計画レビューの反対側（`oppositeDispatchAgent`）、引き継ぎ先の初期値、枠切れ時の切り替え |
| **その種別にしか無い機能** | `agent === "codex"`のままでよい | Codexのスレッド再開・ペアリング・`codex queue`・週間枠の下限・`CodexLimitationsNotice` |

最後の行が許されるのは、3種類目が「その機能が無い側」へ倒れるだけで、Claudeとして扱われはしない
ため。逆向き（`agent !== "codex"`で「Claudeなら」を表す）は2択の決め打ちなので書かない。

## シェル側の分岐の書き方（#5728）

考え方は同じで、**扱いを書いていない種別はその場で止める**。

| 違うもの | 書き方 |
| --- | --- |
| 種別ごとの処理（起動引数・追加指示の送り方・転記の読み方・プロンプトの文面） | `case`で`claude`・`codex`を列挙し、`*)`は`agent_cli_unknown_kind`で止める（`agent-cli.sh`を読まないスクリプトは、同じ文面のエラーで止める）。Pythonは`elif`で列挙し`else: sys.exit(…)` |
| 語の検査（pollerのジョブの`agent`など） | `agent_cli_is_known`。一覧を書き写さない |
| その種別にしか無い機能 | `== codex`・`== claude`のままでよい。`!= claude`を「Codexなら」の意味で書かない |

セッションの記述子を読む`session_state_agent_kind`は、`agent`が無ければ`claude`（古い記述子）、
書かれていれば知らない語でもそのまま返す。読み替えないので、呼び出し側の`case`で止まる。

## 種別を足すときに触る場所

型エラーで出てくる場所（`switch`の網羅検査・`Record`の漏れ）は、エラーに従って足す。型では
出てこない場所は次のとおり。

1. **登録表**: `AGENT_IDS`へ語を足し、`AGENT_DEFINITIONS`へ性質を書く（`label`・`toolLabel`・
   `assigneeLabel`・`capabilities`）
2. **シェル側**: [`scripts/lib/agent-cli.sh`](../../scripts/lib/agent-cli.sh)の`AGENT_CLI_KINDS`・
   `agent_cli_command_name`・`agent_cli_display_name`。**語と表示名がTS側と一致することは
   `src/lib/agents/registry.test.ts`が確かめる**（片方だけに足すと、画面で選べるのに起動で断られる）。
   扱いを書き足す場所は、`claude)`・`codex)`の`case`を`scripts/`から引いて拾う
   （起動は`run-issue-session.sh`・`start-plan-review.sh`、起動前の検査は`start-local-session.sh`・
   `start-manual-step-session.sh`・`submit-plan.sh`・`submit-question.sh`、追加指示と引き継ぎは
   `subpc-dispatch-poller.sh`・`lib/session-handoff.sh`・`lib/session-transcript.sh`など）
3. **モデル**: `app-settings.ts`の`AgentLocalModelMapDefinition`・`AGENT_LOCAL_MODEL_CATALOG`
   （選択肢・既定・読み取り・表示名）と、料金表`ai-model-pricing.ts`・重さの色`agent-model-color.ts`
4. **DBの列とpoller**: 下の「まだ種別ごとに分かれているもの」

## まだ種別ごとに分かれているもの

次は#5720の整理の範囲外で、種別を足すときは列・申告を足す必要がある。

### 一般化しないと決めた理由（#5727）

**DBの列とホストの申告は、種別をキーにした形（エージェント別設定のテーブル・`agent`＋`model`の組・
対応エージェントの配列）へ一般化しない。** 3種類目を足すIssueが立った時点で、その種別の事情を見て
決め直す。

- **利点が出るのは種別を足すときだけで、その予定が無い。** 一般化しても今の画面・APIの挙動は
  変わらず、得られるのは「将来の1回の追加でマイグレーションが要らない」ことだけ
- **改修が大きい。** 列は下の一覧のとおり十数列あり、`codexModel`だけで参照が70ファイルを超える。
  ジョブの列はpollerが読み、ホストの申告はpollerが送るため、古いpollerとの互換（両方の形を
  読み書きする期間）まで要る
- **種別ごとに列の意味が揃っていない。** Codexには5時間枠が無く週間枠の下限だけを持つ
  （`nextWindowRunCodexWeeklyFloorPercent`）、ペアリングはCodexにしか無い
  （`codexRemoteControlCapable`）など、同じ形の行に揃えると「その種別には無い」値を表す
  約束事が別に要る。3種類目の性質が分かる前に形を決めると、結局作り直しになりうる
- **追加時の漏れは型で拾える。** 列の読み分けは`switch`＋`assertNeverAgent`・`Record<AgentId, …>`
  にしてあるため（上の「分岐の書き方」）、種別を足すと型エラーで触る場所が出る。残る手間は
  列を足すマイグレーションと申告の追加で、下の一覧がその作業リストになる

### 種別ごとの列・申告の一覧（ローカルセッションのエージェント）

種別を足すときは、各行に新しい種別の列を足す（既定値は既存行がそのまま動く値にする）。

| 置き場所 | 列 | 読み分けている場所 |
| --- | --- | --- |
| `AppSetting`（モデルの設定値） | `claudeLocalModel`・`codexModel` | `api/settings/claude-model/route.ts`（設定の読み書きだけ。起動には使わず、モデル指定の無いジョブは`api/dispatch/claim/route.ts`の固定の既定`CLAUDE_LOCAL_MODEL_DEFAULT`・`CODEX_MODEL_DEFAULT`で立つ） |
| `AppSetting`（計画レビュー） | `planReviewAgentForClaude`／`ForCodex`（開始元ごとの担当）・`planReviewClaudeModel`／`CodexModel` | `execution-flow-settings.ts` |
| `AppSetting`（本番レビュー） | `releaseReviewClaudeModel`／`CodexModel` | `release-review-assignee.ts` |
| `AppSetting`（予約実行の下限） | `nextWindowRunFiveHourFloorPercent`・`WeeklyFloorPercent`（Claude）・`nextWindowRunCodexWeeklyFloorPercent` | `next-window-run.ts` |
| `AppSetting`（新規実行の一時停止） | `claudeDispatchPauseReason`・`codexDispatchPauseReason` | `dispatch/jobs.ts`（理由の語は`dispatch-job.ts`の`AGENT_PAUSE_REASONS`） |
| `DispatchJob`・`NightlyRunEntry`（このIssueだけのモデル） | `claudeModel`・`codexModel` | 書き込みは`agentModelColumns`（`app-settings.ts`）、読み分けは`dispatchJobAgentModel`（`dispatch-job.ts`）。pollerはジョブの`codexModel`を読む |
| `DispatchHost`（ホストの申告） | `codexCapable`・`codexRemoteControlCapable`・`planReviewAgentCapable` | `hostSupportsAgent`（`dispatch-job.ts`）。pollerが`codex`・`codexRemoteControl`・`planReviewAgent`を送る |

**申告の形だけを配列にしない。** 列を一般化しないまま申告を`agents: [...]`にしても、受け口と列は
残るので足すものは減らず、古いissue-deck・pollerとの互換が1つ増える（#5728でも形を変えていない）。

`AppSetting`の`claudeModel`・`claudeModelAssist`・`githubActionsCodexModel`・`workflowClaudeModel`／
`workflowCodexModel`は**GitHub Actions・アプリ内AIの軸**で、ローカルセッションのエージェントを
足しても触らない。
- **利用枠の取得**: Claudeはレスポンスヘッダ（`src/lib/claude/usage.ts`）、Codexは`codex-usage`。
  取得の仕組みは種別ごとに違うため、`pickAgentUsage`（`start-implementation-dialog.tsx`）のような
  網羅分岐で選ぶ

**アプリ内AI（`src/lib/claude/request.ts`の`runtime`）は別の軸**で、ここで言う
ローカルセッションのエージェントとは独立している（`mode`・`runtime`の`"codex"`は、アプリ内AIを
サブPCのCodex CLIで動かすかどうか）。
