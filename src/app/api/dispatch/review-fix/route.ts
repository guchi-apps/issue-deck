import { NextResponse, type NextRequest } from "next/server";
import { actionsAuthStatusCode, authorizeActionsCall } from "@/lib/actions-auth";
import { db } from "@/lib/db";
import { authorizeDispatch, rejectForeignDispatchHost } from "@/lib/dispatch/dispatch-auth";
import { recordReviewFixHandoffStarted } from "@/lib/github/pull-request-auto-repair-start";
import { fileManualSteps, parseManualStepRequests, restartReviewAtSameHead } from "@/lib/dispatch/manual-step-filing";
import { requestReviewFixJob, validateReviewFixTarget } from "@/lib/dispatch/review-fix-jobs";

export async function POST(request: NextRequest) {
  const p = await request.json().catch(() => null);
  // `validate`・`file-manual-steps`はサブPC（DISPATCH_SECRET）、それ以外はワークフローが呼ぶ
  let permits: (repository: string) => boolean = () => true;
  if (["validate", "file-manual-steps"].includes(p?.action)) {
    const auth = await authorizeDispatch(request.headers.get("authorization"));
    if (auth !== "ok") return NextResponse.json({ error: auth }, { status: actionsAuthStatusCode(auth) });
  } else {
    const auth = await authorizeActionsCall(request.headers.get("authorization"), "review-fix");
    if (auth.status !== "ok") return NextResponse.json({ error: auth.status }, { status: actionsAuthStatusCode(auth.status) });
    permits = auth.permits;
  }
  const foreign = await rejectForeignDispatchHost(request.headers.get("authorization"), typeof p?.host === "string" && ["validate", "file-manual-steps"].includes(p.action) ? p.host : null);
  if (foreign) return foreign;
  if (p?.action === "validate" || p?.action === "file-manual-steps") {
    const job = typeof p.jobId === "string" ? await db.dispatchJob.findUnique({ where: { id: p.jobId } }) : null;
    if (!job || job.kind !== "REVIEW_FIX" || !["CLAIMED", "RUNNING"].includes(job.status) || job.claimedByHost !== p.host) return NextResponse.json({ error: "invalid_job" }, { status: 409 });
    p.repository = job.repositoryFullName; p.issueNumber = job.issueNumber; p.pullRequest = job.prNumber; p.headSha = job.headSha; p.manual = job.instruction === "manual";
  }
  if (!p || !["request", "validate", "file-manual-steps", "file-manual-steps-ci"].includes(p.action) || typeof p.repository !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(p.repository) || !Number.isSafeInteger(p.issueNumber) || p.issueNumber < 1 || !Number.isSafeInteger(p.pullRequest) || p.pullRequest < 1 || !/^[a-f0-9]{40,64}$/.test(p.headSha ?? "") || typeof p.manual !== "boolean") return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  if (p.action === "request" && (typeof p.runId !== "string" || !/^[0-9]{1,32}$/.test(p.runId))) return NextResponse.json({ error: "invalid_run" }, { status: 400 });
  if (!permits(p.repository)) return NextResponse.json({ error: "forbidden" }, { status: 403 });
  const target = { repository: p.repository, issueNumber: p.issueNumber, pullRequest: p.pullRequest, headSha: p.headSha, manual: p.manual, runId: p.runId };
  try {
    if (p.action === "file-manual-steps" || p.action === "file-manual-steps-ci") {
      // 起票依頼は呼出元（CodexのサブPC／Claudeのワークフロー）から構造化されて届く。対象PR・HEAD・レビューを検証してから起票する。
      const claude = p.action === "file-manual-steps-ci";
      const parsed = parseManualStepRequests(p.requests);
      if (parsed.error) return NextResponse.json({ error: parsed.error }, { status: 400 });
      await validateReviewFixTarget(target, { agent: claude ? "claude" : "codex" });
      const results = await fileManualSteps(parsed.requests, { repository: p.repository, issueNumber: p.issueNumber, pullRequest: p.pullRequest });
      // 同じHEADで再レビューを起動する。起票しただけで成功とはしない（再レビューの結果で判断する）。
      // コードも直してpushする場合は、そのpushが再レビューを起動するため、ここでは起動しない（restartReview: false）。
      const restart = p.restartReview !== false;
      if (restart) await restartReviewAtSameHead(p.repository, p.pullRequest, p.headSha);
      return NextResponse.json({ results, reviewRestarted: restart }, { headers: { "Cache-Control": "no-store" } });
    }
    if (p.action === "validate") return NextResponse.json({ review: await validateReviewFixTarget(target) }, { headers: { "Cache-Control": "no-store" } });
    const job = await requestReviewFixJob(target);
    // Codexへ渡したレビュー修正も自動修復系列に載せる（#4318）。失敗しても依頼自体は成功として返す。
    await recordReviewFixHandoffStarted({ repositoryFullName: p.repository, pullRequestNumber: p.pullRequest }).catch((error: unknown) => {
      console.error("[POST /api/dispatch/review-fix] 系列への登録に失敗:", error);
    });
    return NextResponse.json({ jobId: job.id, status: job.status }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "レビュー修正を依頼できませんでした" }, { status: 409 });
  }
}
