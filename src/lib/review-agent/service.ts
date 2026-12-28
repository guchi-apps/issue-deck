import {
  recordReviewAgentAudit,
  type ReviewAgentPrincipal,
  type ReviewAgentScope,
} from "@/lib/review-agent/auth";

/**
 * 外部エージェント向けのツール（#4588）。REST（`/api/review-agent/tools/*`）とMCP（`/api/mcp/review-agent`）は
 * **この1つのツール定義と`callReviewAgentTool`だけ**を呼ぶので、認可・応答が食い違わない。
 *
 * 旧方式のリリース候補を読むツールと修正系列のツールは、旧方式と一緒に削除した（#6536・#6550）。いま公開しているツールは無い。
 */

export type ToolFailure = {
  ok: false;
  status: number;
  error: string;
  message: string;
  /** 状態を取り直す・検証し直す必要がある（旧SHA・旧担当・競合など） */
  refetchRequired?: boolean;
  details?: Record<string, unknown>;
};
export type ToolSuccess = { ok: true; data: unknown; replayed?: boolean };
export type ToolResult = ToolSuccess | ToolFailure;

type Args = Record<string, unknown>;
type ToolContext = { principal: ReviewAgentPrincipal };
type ToolDefinition = {
  name: string;
  description: string;
  scope: ReviewAgentScope;
  inputSchema: Record<string, unknown>;
  run: (ctx: ToolContext, args: Args) => Promise<ToolResult>;
};

const REPOSITORY_PATTERN = /^[A-Za-z0-9][\w.-]*\/(?!\.{1,2}$)[\w.-]+$/;

const fail = (status: number, error: string, message: string, extra: Partial<ToolFailure> = {}): ToolFailure => ({ ok: false, status, error, message, ...extra });

const TOOLS: ToolDefinition[] = [];

export function listReviewAgentTools() {
  return TOOLS.map((t) => ({ name: t.name, description: t.description, scope: t.scope, inputSchema: t.inputSchema }));
}

/** ツール呼び出しの入口（RESTとMCPが共有）。操作範囲を確かめ、更新と拒否を監査へ残す */
export async function callReviewAgentTool(principal: ReviewAgentPrincipal, name: string, rawArgs: unknown): Promise<ToolResult> {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) return fail(404, "unknown_tool", `ツール ${name} はありません`);
  const args: Args = typeof rawArgs === "object" && rawArgs !== null && !Array.isArray(rawArgs) ? (rawArgs as Args) : {};
  const repositoryFullName = typeof args.repository === "string" && REPOSITORY_PATTERN.test(args.repository) ? args.repository : null;
  const issueNumber = Number.isInteger(args.issue) ? (args.issue as number) : null;
  const audit = (outcome: "ok" | "rejected" | "denied", errorCode: string | null) => recordReviewAgentAudit({ principal, tool: name, repositoryFullName, issueNumber, outcome, errorCode });

  if (!principal.scopes.includes(tool.scope)) {
    await audit("denied", "scope_not_allowed");
    return fail(403, "scope_not_allowed", `このトークンには ${tool.scope} の操作範囲がありません`);
  }
  const result = await tool.run({ principal }, args);
  if (result.ok) {
    if (tool.scope !== "read") await audit("ok", null);
  } else {
    await audit(result.status === 403 ? "denied" : "rejected", result.error);
  }
  return result;
}
