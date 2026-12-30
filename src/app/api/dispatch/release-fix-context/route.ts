import { NextResponse, type NextRequest } from "next/server";

import { db } from "@/lib/db";
import { authorizeDispatch, rejectForeignDispatchRecord } from "@/lib/dispatch/dispatch-auth";
import { formatKnownManualTasks, listKnownManualTasks } from "@/lib/publish-flow/tasks";

/**
 * 自動修正のランナーへ、直す内容・対象のブランチ・費用の上限を返す（#5714）。
 * 認証はpollerの共有シークレット。対象はジョブ（`RELEASE_FIX`）の記録から決め、クエリでは受け取らない。
 *
 * 修正（`fix`）には、既にある手作業Issueの一覧を直す内容の後ろへ足す（#6205）。足さないと、点検をやり直すたびに
 * 同じ手作業を言い換えて報告し、別のIssueとして起票し直していた。
 *
 * `GET /api/dispatch/release-fix-context?jobId=<ジョブID>`
 */
export async function GET(request: NextRequest) {
  const auth = await authorizeDispatch(request.headers.get("authorization"));
  if (auth === "not_configured") return NextResponse.json({ error: "not_configured" }, { status: 503 });
  if (auth === "unauthorized") return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const jobId = request.nextUrl.searchParams.get("jobId");
  if (!jobId) return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  const fix = await db.publicationFix.findFirst({
    where: { jobId, status: "queued" },
    include: { publication: { select: { id: true, branch: true, status: true, repositoryFullName: true } } },
  });
  // 中止・完了した公開の修正は始めない。developへ戻すもの（中止後の拾い上げ・外した変更の戻し）は除く
  const active = fix?.publication.status === "running" || fix?.publication.status === "your_turn";
  if (!fix || (!active && fix.mode !== "salvage" && fix.mode !== "reapply")) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  const foreign = await rejectForeignDispatchRecord(
    request.headers.get("authorization"),
    async () => (await db.dispatchJob.findUnique({ where: { id: jobId }, select: { claimedByHost: true } }))?.claimedByHost,
  );
  if (foreign) return foreign;
  const known =
    fix.mode === "fix" ? formatKnownManualTasks(await listKnownManualTasks(fix.publication.repositoryFullName, fix.publication.id)) : "";
  return NextResponse.json(
    {
      mode: fix.mode,
      commits: fix.commits ?? "",
      branch: fix.publication.branch,
      headSha: fix.headSha,
      pushBranch: fix.pushBranch,
      budgetUsd: fix.budgetUsd,
      instruction: known ? `${fix.instruction}\n\n${known}` : fix.instruction,
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
