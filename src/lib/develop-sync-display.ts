import { needsReviewAttention } from "@/lib/github/pull-request-review-verdict";
import { isReviewNotRun } from "@/lib/github/review-verdict-freshness";
import { deriveMergeHold } from "@/lib/pull-request-merge-hold";
import { DEVELOP_SYNC_BRANCH_PREFIX } from "@/lib/release-develop-sync";
import type { PullRequestSummary } from "@/types/pull-request";

/** 作成からこれを超えて未マージの同期PRは、自動で進んでいるとみなさない（通常は数分〜15分でマージされる） */
export const DEVELOP_SYNC_QUIET_MS = 60 * 60_000;

export const DEVELOP_SYNC_STALE_REASON =
  "本番公開後のdevelop同期PRが、作成から60分を超えてもマージされていません。内容を確認し、問題なければマージコミットでマージします";

/**
 * 本番公開後のdevelop同期PR（`release-sync/*`）の見せ方（#5799）。同期PRでなければnull。
 *
 * - `progressing` … 自動で進んでいる。マージ待ち・実行中の一覧と件数・通知から外す
 * - `stale` … 止まった理由は読めないが、作成から60分を超えた。人の確認が要るものとして出す
 * - `attention` … 停止の判定・CI失敗・競合・確認ラベル・レビューの停止や失敗がある。その表示を出す
 *
 * 巡回の判定（`developSyncAutoMerge`）が無くても、60分以内は`progressing`にする（再起動直後など）。
 */
export function developSyncDisplayState(
  pullRequest: PullRequestSummary,
  now: number = Date.now(),
): "progressing" | "stale" | "attention" | null {
  if (pullRequest.state !== "open" || pullRequest.merged || pullRequest.draft) return null;
  if (pullRequest.baseRef !== "develop" || !pullRequest.headRef.startsWith(DEVELOP_SYNC_BRANCH_PREFIX)) return null;

  const { mergeJudgement, reviewVerdict } = pullRequest;
  const attention =
    pullRequest.developSyncAutoMerge?.status === "held" ||
    pullRequest.mergeable === false ||
    pullRequest.ciState === "failure" ||
    deriveMergeHold(pullRequest).status === "held" ||
    (reviewVerdict != null && needsReviewAttention(reviewVerdict.reviewKind)) ||
    (mergeJudgement.failedJobs ?? []).length > 0 ||
    (mergeJudgement.reviewStopped != null &&
      isReviewNotRun({
        reviewStopped: mergeJudgement.reviewStopped,
        reviewedSha: reviewVerdict?.reviewedSha,
        headSha: pullRequest.headSha,
      }));
  if (attention) return "attention";

  return now - Date.parse(pullRequest.createdAt) > DEVELOP_SYNC_QUIET_MS ? "stale" : "progressing";
}
