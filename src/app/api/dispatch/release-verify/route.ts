import { NextResponse, type NextRequest } from "next/server";

import { requestReleaseReviewAfterIntegration } from "@/lib/dispatch/release-review-start";
import { requestReleaseVerifyJob } from "@/lib/dispatch/release-verify-jobs";
import { parsePrReviewSha } from "@/lib/dispatch/pr-review";
import { authorizeProgressReport } from "@/lib/progress-report-auth";
import { evaluateReleaseMergeGate } from "@/lib/release-merge-gate";
import { listReleaseVerificationRecords, registerReleaseVerification } from "@/lib/release-verification";
import { getReleaseVerificationConfig } from "@/lib/release-verification-config";

/**
 * 固定リリースの検証記録（#4212）の依頼・結果の記録・状態の取得。
 *
 * 認証は`POST /api/progress`と同じ共有シークレット。
 * - `request` … 対象（リポジトリ・PR・base/head SHA）の行を作り、統合検証（#4237）のジョブを積む。全体AIレビュー（#4238）は
 *   統合検証の完了後に開始する（#4763。検証中は`aiReview: "deferred"`）。冪等で、同じ対象は重複しない
 * - 結果の書き込み口は無い（#6017）。`PROGRESS_REPORT_SECRET`は全リポジトリのワークフローから読めるため、ここで`passed`を
 *   書かせると統合検証・全体レビューの合格を偽装でき、mainへの自動マージ判定に効く。結果は`POST /api/dispatch/report`
 *   （`DISPATCH_SECRET`＋ジョブIDと担当ホストの照合）だけが記録する。`report`は404を返す
 * - `status` … 現在のSHAに対する検証区分のゲート判定を返す
 *
 * リクエスト: `{ "action": "request|status", "repository": "owner/name", "pullRequest": 123,
 * "baseSha": "…", "headSha": "…" }`
 */
export async function POST(request: NextRequest) {
  const auth = authorizeProgressReport(request.headers.get("authorization"));
  if (auth === "not_configured") return NextResponse.json({ error: "not_configured" }, { status: 503 });
  if (auth === "unauthorized") return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const payload = await request.json().catch(() => null);
  if (payload?.action === "report") return NextResponse.json({ error: "gone" }, { status: 404 });
  const action = ["request", "status"].includes(payload?.action) ? (payload.action as string) : null;
  const repoFullName =
    typeof payload?.repository === "string" && /^[A-Za-z0-9][\w.-]*\/(?!\.{1,2}$)[\w.-]+$/.test(payload.repository)
      ? payload.repository
      : null;
  const prNumber =
    Number.isInteger(payload?.pullRequest) && payload.pullRequest > 0 ? (payload.pullRequest as number) : null;
  const baseSha = parsePrReviewSha(payload?.baseSha);
  const headSha = parsePrReviewSha(payload?.headSha);
  if (!action || !repoFullName || prNumber === null || !baseSha || !headSha) {
    return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  }
  const target = { repoFullName, prNumber, baseSha, headSha };
  const noStore = { headers: { "Cache-Control": "no-store" } };

  if (action === "request") {
    const { created } = await registerReleaseVerification(target);
    // 実行を依頼する（#4237）。積めなくても記録の行は残し、`integration`は失敗として記録される
    const queued = await requestReleaseVerifyJob(target);
    // 全体AIレビュー（#4238）は統合検証の完了後に開始する（#4763）。検証中なら`deferred`で待たせ、完了報告・巡回が積む。
    // 積めない理由は`ai_review`の失敗として記録される
    const reviewed = await requestReleaseReviewAfterIntegration(target);
    return NextResponse.json(
      {
        ok: true,
        created,
        integration: queued.ok ? queued.outcome : queued.rejection,
        aiReview: reviewed.ok ? reviewed.outcome : reviewed.rejection,
        ...(queued.ok && queued.outcome === "queued" ? { jobId: queued.job.id } : {}),
        ...(reviewed.ok && reviewed.outcome === "queued" ? { reviewJobId: reviewed.job.id } : {}),
        ...(queued.ok ? {} : { message: queued.message }),
        ...(reviewed.ok ? {} : { reviewMessage: reviewed.message }),
      },
      noStore,
    );
  }

  const records = await listReleaseVerificationRecords(repoFullName, prNumber);
  const gate = evaluateReleaseMergeGate({
    current: { baseSha, headSha },
    records,
    enforced: getReleaseVerificationConfig(repoFullName).enforced,
  });
  return NextResponse.json(gate, noStore);
}
