import { NextResponse, type NextRequest } from "next/server";
import { parseDispatchAgent } from "@/lib/dispatch/dispatch-job";
import { recordImplementationRun, resolveImplementationProvider } from "@/lib/dispatch/implementation-provider";
import { actionsAuthStatusCode, authorizeActionsCall } from "@/lib/actions-auth";

/** 実装直前のActions記録と、PRレビューからの読取。既存の進捗報告と同じ認証。 */
export async function POST(request: NextRequest) {
  const auth = await authorizeActionsCall(request.headers.get("authorization"), "implementation-provider.resolve");
  if (auth.status !== "ok") {
    return NextResponse.json({ error: auth.status }, { status: actionsAuthStatusCode(auth.status) });
  }
  const payload = await request.json().catch(() => null);
  const repositoryFullName = payload?.repository;
  const issueNumber = payload?.issueNumber;
  if (typeof repositoryFullName !== "string" || repositoryFullName.length > 191 || !/^[A-Za-z0-9][\w.-]*\/(?!\.{1,2}$)[\w.-]+$/.test(repositoryFullName)
      || !Number.isSafeInteger(issueNumber) || issueNumber <= 0) {
    return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  }
  // 実装の記録を書く口は、共有ワークフローからは呼ばない（短期の値では読み取りだけ）
  if (!auth.permits(repositoryFullName) || (auth.shortLived && payload.action === "record")) {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }
  if (payload.action === "record") {
    const agent = parseDispatchAgent(payload.agent);
    const runId = payload.runId;
    const attempt = payload.attempt;
    if (!agent || typeof runId !== "string" || !/^[0-9]{1,32}$/.test(runId) || !Number.isSafeInteger(attempt) || attempt < 1) {
      return NextResponse.json({ error: "invalid_request" }, { status: 400 });
    }
    try {
      await recordImplementationRun({ repositoryFullName, issueNumber, agent, source: "actions",
        runKey: `actions:${runId}:${attempt}`, startedAt: new Date() });
    } catch (error) {
      if (error instanceof Error && error.message === "implementation_run_conflict") {
        return NextResponse.json({ error: error.message }, { status: 409 });
      }
      throw error;
    }
    return NextResponse.json({ ok: true });
  }
  if (payload.action !== "resolve") return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  const implementation = await resolveImplementationProvider(repositoryFullName, issueNumber);
  // resolveが返すのはレビュー・修正の担当で、claudeかcodexだけ（配布済みの共有ワークフローもこの2つしか受けない）。
  // Geminiはレビューを実行しないため、Geminiで実装したPRはClaudeがレビュー・修正する
  const provider = implementation === "gemini" ? "claude" : implementation;
  return NextResponse.json(provider ? { provider, source: "implementation" } : { error: "implementation_provider_unknown" },
    { status: provider ? 200 : 409, headers: { "Cache-Control": "no-store" } });
}
