import type { ReleaseMergePendingCounts } from "@/lib/release-merge-pending";

export type AppBadgeCountInput = {
  /** 確認待ち件数（確認待ちIssue＋Issueに紐づかないマージ待ちPR） */
  checkUserCount: number;
  /** 上の件数へ足したPRのid（`<owner>/<repo>#<番号>`）。`pullRequestsCountedAsCheckUser`の結果 */
  checkUserPullRequestIds: readonly string[];
  /** 「ブランチ」タブの反映待ち。未取得はnull */
  mergePending: ReleaseMergePendingCounts | null;
  /** 「リリース」タブの未確認件数。未取得はnull */
  releaseUncheckedCount: number | null;
  /** リリース未確認を数えるか（端末ごとの設定・#5961） */
  includeReleaseUnchecked: boolean;
};

/**
 * PWAのアプリアイコンのバッジに出す件数（#3433）。確認待ち、「ブランチ」の反映待ち、「リリース」の
 * 未確認の合計。設定で外した場合は「リリース」を足さない（#5961）。「ホーム」タブの件数
 * （`computeYourTurn`の「あなたの番」）とは一致しない（#6679で意図的に変えていない）。
 *
 * リリースPR（develop→main）は確認待ちにも「ブランチ」のマージ待ちにも入るので、
 * 両方に現れるPRは1件として数える（ブランチ側から引く）。
 */
export function computeAppBadgeCount({
  checkUserCount,
  checkUserPullRequestIds,
  mergePending,
  releaseUncheckedCount,
  includeReleaseUnchecked,
}: AppBadgeCountInput): number {
  const homePullRequestIds = new Set(checkUserPullRequestIds);
  const branchOnly = (mergePending?.pullRequestIds ?? []).filter((id) => !homePullRequestIds.has(id));

  const releaseCount = includeReleaseUnchecked ? (releaseUncheckedCount ?? 0) : 0;

  return checkUserCount + branchOnly.length + releaseCount;
}
