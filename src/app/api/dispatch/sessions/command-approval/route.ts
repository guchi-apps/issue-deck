import { NextResponse, type NextRequest } from "next/server";

import { COMMAND_APPROVAL_WAIT_SECONDS } from "@/lib/dispatch/command-approval";
import { consumeCommandPlanItem, createCommandApproval } from "@/lib/dispatch/command-approvals";
import { authorizeDispatch, boundDispatchHost, rejectForeignDispatchHost } from "@/lib/dispatch/dispatch-auth";
import { parseDispatchTarget } from "@/lib/dispatch/dispatch-job";
import { parseSessionHostName, requestSessionCheckUser } from "@/lib/dispatch/session-plan";
import { classifyManualStepToolCall, type ManualStepToolContext } from "@/lib/manual-step-approval";
import { COMMAND_PLAN_TOOL_NAME, parseCommandPlan } from "@/lib/manual-step-command-plan";

const NO_STORE = { headers: { "Cache-Control": "no-store" } };

/** 受け付ける大きさ。書き込みツールの中身を含むため、承認画面の上限より大きく取る */
const MAX_INPUT_LENGTH = 2_000_000;

const deny = (reason: string) => NextResponse.json({ decision: "deny", reason }, NO_STORE);

const absolutePath = (value: unknown): string | null =>
  typeof value === "string" && value.startsWith("/") ? value.replace(/(?<=.)\/+$/, "") : null;

/**
 * 手作業セッションのツール呼び出しを、実行の直前に判定する（#6678）。
 *
 * 叩くのは`scripts/manual-step-approval-hook.py`（`PreToolUse`フック）。返すのは次の3つだけで、
 * **フックは`pass`と、承認された`wait`以外をすべて拒否として扱う**（エラー・無応答も拒否）。
 *
 * - `pass` … 安全と確かめられた。通常の許可判定に任せる
 * - `deny` … 依頼もせず差し戻す。`reason`はエージェントへ渡る
 * - `wait` … 承認待ちを作った。`id`で`./decision`を引く。承認済みの一覧（#6760）に載っている実行では、
 *   作った時点で許可済みになっている
 *
 * 判定をここ（サーバー）に置くのは、ホストごとの更新のずれで線引きが割れないようにするため。
 * 認証は`/claim`などと同じ共有シークレット。
 */
export async function POST(request: NextRequest) {
  const authorization = request.headers.get("authorization");
  const auth = await authorizeDispatch(authorization);
  if (auth === "not_configured") return NextResponse.json({ error: "not_configured" }, { status: 503 });
  if (auth === "unauthorized") return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const payload = await request.json().catch(() => null);
  const target = parseDispatchTarget(payload?.repository, payload?.issue);
  const toolName = typeof payload?.tool === "string" ? payload.tool.slice(0, 180) : "";
  const input = payload?.input;
  const cwd = absolutePath(payload?.cwd);
  const home = absolutePath(payload?.home);
  if (!target || !toolName || !cwd || !home || typeof input !== "object" || input === null || Array.isArray(input)) {
    return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  }
  if (JSON.stringify(input).length > MAX_INPUT_LENGTH) {
    return NextResponse.json({ decision: "deny", reason: "内容が長すぎます。分けて実行してください。" }, NO_STORE);
  }

  const claimedHost = parseSessionHostName(payload?.hostName);
  const foreign = await rejectForeignDispatchHost(authorization, claimedHost);
  if (foreign) return foreign;

  const context: ManualStepToolContext = {
    cwd,
    home,
    sessionDir: absolutePath(payload?.sessionDir),
    tmpDir: absolutePath(payload?.tmpDir),
    vpsTarget: typeof payload?.vpsTarget === "string" && payload.vpsTarget ? payload.vpsTarget : null,
    repositoryFullName: target.repositoryFullName,
    issueNumber: target.issueNumber,
  };
  const sessionId =
    typeof payload?.sessionId === "string" && /^[\w-]{1,64}$/.test(payload.sessionId) ? payload.sessionId : null;
  const hostName = claimedHost ?? (await boundDispatchHost(authorization));
  const requested = payload?.waitSeconds;
  const waitSeconds =
    typeof requested === "number" && Number.isInteger(requested) && requested > 0
      ? Math.min(requested, COMMAND_APPROVAL_WAIT_SECONDS)
      : COMMAND_APPROVAL_WAIT_SECONDS;
  const common = { ...target, hostName, sessionId, cwd };

  let id: string;
  const plan = parseCommandPlan(toolName, input as Record<string, unknown>, context);
  if (plan.kind === "invalid") return deny(plan.reason);
  // 承認の要る操作が無い一覧は、表示するだけで進ませる
  if (plan.kind === "nothing") return NextResponse.json({ decision: "pass" }, NO_STORE);
  if (plan.kind === "plan") {
    // どのセッションの一覧か分からないと、承認を効かせる相手を決められない
    if (!sessionId) return deny("このセッションでは一覧での承認を使えません。操作を1つずつ実行してください。");
    id = await createCommandApproval({
      ...common,
      waitSeconds,
      toolName: COMMAND_PLAN_TOOL_NAME,
      command: plan.summary,
      description: null,
      target: plan.items[0].target,
      impact: [...new Set(plan.items.flatMap((item) => item.impact))],
      planItems: plan.items,
    });
  } else {
    const decision = classifyManualStepToolCall(toolName, input as Record<string, unknown>, context);
    if (decision.kind === "pass") return NextResponse.json({ decision: "pass" }, NO_STORE);
    if (decision.kind === "deny") return deny(decision.reason);

    const consumed = await consumeCommandPlanItem({ ...common, toolName, command: decision.command });
    if (consumed) return NextResponse.json({ decision: "wait", id: consumed }, NO_STORE);

    const description = (input as Record<string, unknown>).description;
    id = await createCommandApproval({
      ...common,
      waitSeconds,
      toolName,
      command: decision.command,
      description: typeof description === "string" ? description.slice(0, 1000) : null,
      target: decision.target,
      impact: decision.impact,
    });
  }
  // 通知の入口になるラベル。付けられなくても待ちは成立しているので続ける
  await requestSessionCheckUser(target);
  return NextResponse.json({ decision: "wait", id }, NO_STORE);
}
