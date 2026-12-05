import { db } from "@/lib/db";
import { isPublishPullRequest } from "@/lib/publish-flow/branch";
import { publicationKey } from "@/lib/pull-request-publication";
import type { PullRequestPublicationState } from "@/types/pull-request";

/**
 * 公開PRに、進行中・あなたの番の公開の記録を引く（#5900）。GitHub APIは使わず、DBを1クエリ引くだけ。
 * 公開PRが1本も無ければDBも引かない。
 */
export async function fetchPullRequestPublications(
  pullRequests: readonly { repositoryFullName: string; number: number; baseRef: string; headRef: string; state: string }[],
): Promise<Map<string, PullRequestPublicationState>> {
  const result = new Map<string, PullRequestPublicationState>();
  const targets = pullRequests.filter((pullRequest) => pullRequest.state === "open" && isPublishPullRequest(pullRequest));
  if (targets.length === 0) return result;
  const rows = await db.publication.findMany({
    where: {
      status: { in: ["running", "your_turn"] },
      OR: targets.map((pullRequest) => ({
        repositoryFullName: pullRequest.repositoryFullName,
        pullRequestNumber: pullRequest.number,
      })),
    },
    select: { repositoryFullName: true, pullRequestNumber: true, status: true, reason: true, reasonKind: true },
  });
  for (const row of rows) {
    if (row.pullRequestNumber === null) continue;
    if (row.status !== "running" && row.status !== "your_turn") continue;
    result.set(publicationKey(row.repositoryFullName, row.pullRequestNumber), {
      status: row.status,
      reason: row.reason,
      reasonKind: row.reasonKind,
    });
  }
  return result;
}
