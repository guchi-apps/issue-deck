import { isSystemBranch } from "@/lib/system-branch";

/**
 * mainへ直接マージするPRのうち、サブPCのAIレビューを掛ける対象（#6704）。画面とサーバーで共通の純関数。
 *
 * developからのリリースPRと公開用のシステムブランチ（`release/*`など）は、個別PRのレビューと全体レビューで
 * 判定済みなので外す。`dependabot/*`は人の書いた変更ではないが本番へ出るので対象にする。
 */
export function isMainPrReviewTarget(pullRequest: { baseRef: string; headRef: string }): boolean {
  if (pullRequest.baseRef !== "main" || pullRequest.headRef === "develop") return false;
  return pullRequest.headRef.startsWith("dependabot/") || !isSystemBranch(pullRequest.headRef);
}
