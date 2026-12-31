import { handOffRepairFailure } from "@/lib/dispatch/repair-handoff-run";

/**
 * DeskMiniのレビュー修正（`REVIEW_FIX`）の失敗を、Issueのセッションへ引き継ぐ（#6691）。
 * 引き継ぎに失敗しても、ジョブの状態報告は取り消さない。
 */
export async function handOffReviewFixJob(
  job: { repositoryFullName: string; prNumber?: number | null; headSha?: string | null },
  failure: { step: string; output: string | null },
): Promise<void> {
  if (job.prNumber == null || !job.headSha) return;
  try {
    await handOffRepairFailure({
      repositoryFullName: job.repositoryFullName,
      pullRequestNumber: job.prNumber,
      headSha: job.headSha,
      source: "codex-review-fix",
      runUrl: null,
      ...failure,
    });
  } catch (error) {
    console.error("[review-fix] 失敗の引き継ぎに失敗しました", error);
  }
}
