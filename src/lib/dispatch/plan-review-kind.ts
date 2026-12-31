import { db } from "@/lib/db";

/**
 * 計画レビュー（G1）の自動実施の回数と、Issueに残す記録（#3765・#6675）。
 *
 * 自動で走るのは**初回レビューの1回だけ**。出し直した計画（人の修正・自動反映のどちらでも）には
 * レビューのジョブを積まない。**実施済みかはジョブの列に持たず、このIssueの`PLAN_REVIEW`ジョブの
 * 履歴から決める**（スキーマ・pollerを変えない）。人は「計画をレビュー」からいつでも追加で依頼できる。
 */

/** 計画レビューを依頼したことの記録。`scripts/wait-plan-review.sh`がレビューを待つかの判定に読む */
export const PLAN_REVIEW_REQUESTED_MARKER = "<!-- issue-deck:plan-review-kind:initial -->";
/** 計画レビューを省略したことの記録 */
export const PLAN_REVIEW_SKIPPED_MARKER = "<!-- issue-deck:plan-review-skipped -->";

/** このIssueに計画レビューのジョブがあるか（積めて実行されたものだけ。拒否・失敗は数えない） */
export async function hasPlanReviewJob(target: {
  repositoryFullName: string;
  issueNumber: number;
}): Promise<boolean> {
  const count = await db.dispatchJob.count({
    where: { ...target, kind: "PLAN_REVIEW", status: { in: ["QUEUED", "CLAIMED", "RUNNING", "SUCCEEDED"] } },
  });
  return count > 0;
}

export function buildPlanReviewSkippedCommentBody(reason: string): string {
  return [
    `⏭️ **計画レビューを省略しました。** ${reason}`,
    "",
    "計画の承認は通常どおり人が行います。レビューが必要なら、Issue詳細の「計画をレビュー」から依頼できます。",
    "",
    PLAN_REVIEW_SKIPPED_MARKER,
  ].join("\n");
}

export function buildPlanReviewRequestedCommentBody(reason: string): string {
  return [`🔎 **計画レビューを依頼しました。** ${reason}`, "", PLAN_REVIEW_REQUESTED_MARKER].join("\n");
}
