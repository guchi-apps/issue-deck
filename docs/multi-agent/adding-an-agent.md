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

## 種別を足すときに触る場所

型エラーで出てくる場所（`switch`の網羅検査・`Record`の漏れ）は、エラーに従って足す。型では
出てこない場所は次のとおり。

1. **登録表**: `AGENT_IDS`へ語を足し、`AGENT_DEFINITIONS`へ性質を書く（`label`・`toolLabel`・
   `assigneeLabel`・`capabilities`）
2. **シェル側**: [`scripts/lib/agent-cli.sh`](../../scripts/lib/agent-cli.sh)の`AGENT_CLI_KINDS`・
   `agent_cli_command_name`・`agent_cli_display_name`。**語と表示名がTS側と一致することは
   `src/lib/agents/registry.test.ts`が確かめる**（片方だけに足すと、画面で選べるのに起動で断られる）
3. **モデル**: `app-settings.ts`の`AgentLocalModelMapDefinition`・`AGENT_LOCAL_MODEL_CATALOG`
   （選択肢・既定・読み取り・表示名）と、料金表`ai-model-pricing.ts`・重さの色`agent-model-color.ts`
4. **DBの列とpoller**: 下の「まだ種別ごとに分かれているもの」

## まだ種別ごとに分かれているもの

次は今回の整理（#5720）の範囲外で、種別を足すときは列・申告を足す必要がある。一般化は
#5720のサブIssueで扱う。

- **設定・ジョブのモデル列**: `AppSetting.codexModel`・`planReviewCodexModel`・
  `planReviewAgentForClaude`／`ForCodex`、`DispatchJob.claudeModel`／`codexModel`など、種別名入りの列
- **ホストの申告**: `DispatchHost.codexCapable`（`hostSupportsAgent`が読む）
- **poller・シェルの分岐**: `scripts/subpc-dispatch-poller.sh`・`scripts/lib/session-*.sh`の
  `codex`／それ以外の分岐。Codex固有の転記の読み方（`session-codex-*.sh`）は、その種別にしか無い処理
- **利用枠の取得**: Claudeはレスポンスヘッダ（`src/lib/claude/usage.ts`）、Codexは`codex-usage`。
  取得の仕組みは種別ごとに違うため、`pickAgentUsage`（`start-implementation-dialog.tsx`）のような
  網羅分岐で選ぶ

**アプリ内AI（チャット・Slack・`src/lib/claude/request.ts`の`runtime`）は別の軸**で、ここで言う
ローカルセッションのエージェントとは独立している（`mode`・`runtime`の`"codex"`は、アプリ内AIを
サブPCのCodex CLIで動かすかどうか）。
