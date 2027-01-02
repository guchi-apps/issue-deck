import { agentModelColor, AGENT_BASE_COLORS, pickPrimaryModel } from "@/lib/agent-model-color";
import { agentLabel } from "@/lib/agents/registry";
import { formatDispatchHostName } from "@/lib/dispatch/host-label";
import {
  resolveIssueImplementationAgent,
  type IssueImplementationAgent,
} from "@/lib/dispatch/issue-session";
import { describeSessionModelLabel } from "@/lib/dispatch/release-activity-rows";
import type { DispatchSessionView } from "@/lib/dispatch/session-state";

/**
 * Issue一覧の行の右端に出す「●モデル名・実行ホスト」（#5581・#6864）。
 *
 * 「Claude」「Codex」の文字バッジの代わりに、●の色でエージェントを、濃淡でモデルの重さを示す
 * （実行状況の●と同じ`agentModelColor`）。実モデルが転記から分かるまでは中抜きの●のまま、
 * 判明している起動時モデルまたはエージェント名を先に出す（使用量集計に未対応のGeminiは
 * 終わらない「確認中」を付けない）。
 */
export function IssueSessionRuntime({
  session,
}: {
  session: Pick<
    DispatchSessionView,
    "models" | "host" | "codexThreadKnown" | "agent" | "requestedModel"
  >;
}) {
  const agent: IssueImplementationAgent = resolveIssueImplementationAgent(session);
  const primary = pickPrimaryModel(session.models) ?? session.models[0] ?? null;
  const requested =
    primary || !session.requestedModel || session.requestedModel === "auto"
      ? null
      : session.requestedModel;
  const color = agentModelColor(agent, primary);
  const label = primary
    ? describeSessionModelLabel(primary)
    : requested
      ? `${describeSessionModelLabel(requested)}${agent === "gemini" ? "" : "（確認中）"}`
      : agent === "gemini"
        ? agentLabel(agent)
        : `${agentLabel(agent)}（モデル確認中）`;
  const host = formatDispatchHostName(session.host);
  return (
    <span
      data-session-runtime
      className="inline-flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground"
    >
      <span
        aria-hidden
        className="size-2.5 shrink-0 rounded-full border-2"
        style={
          color
            ? { backgroundColor: color, borderColor: color }
            : { borderColor: AGENT_BASE_COLORS[agent] }
        }
      />
      <span className="shrink-0 font-semibold text-foreground">{label}</span>
      <span className="ml-2 truncate">{host}</span>
    </span>
  );
}
