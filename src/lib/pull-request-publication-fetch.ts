import { fetchFileTextAtRef } from "@/lib/github/release-api";
import { isPublishPullRequest, parsePublishVersionSettings, PUBLISH_VERSION_WORKFLOW } from "@/lib/publish-flow/branch";
import { readVersionFromText } from "@/lib/release-version-files";
import { db } from "@/lib/db";
import { publicationKey } from "@/lib/pull-request-publication";
import type { PullRequestPublicationState } from "@/types/pull-request";

/**
 * 公開PRに進行中・あなたの番の公開記録を引き、対象HEADの版とmainの版を比較する。
 * 公開PRが1本も無ければDBも引かない。
 */
export async function fetchPullRequestPublications(
  pullRequests: readonly { repositoryFullName: string; number: number; baseRef: string; headRef: string; headSha: string; state: string }[],
  tokenFor: (repositoryFullName: string) => Promise<string | null>,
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
    select: { repositoryFullName: true, pullRequestNumber: true, status: true, reason: true, reasonKind: true, step: true, headSha: true, baseSha: true },
  });
  await Promise.all(rows.map(async (row) => {
    if (row.pullRequestNumber === null) return;
    if (row.status !== "running" && row.status !== "your_turn") return;
    const target = targets.find((pr) => pr.repositoryFullName === row.repositoryFullName && pr.number === row.pullRequestNumber);
    let beforeVersionBump = false;
    if (target && row.baseSha && row.headSha === target.headSha && (row.step === "check" || row.step === "version")) {
      try {
        const token = await tokenFor(row.repositoryFullName);
        if (token) {
          const [owner, repo] = row.repositoryFullName.split("/");
          const caller = await fetchFileTextAtRef(owner, repo, `.github/workflows/${PUBLISH_VERSION_WORKFLOW}`, "develop", token);
          if (caller === null) throw new Error("版設定を取得できません");
          const settings = parsePublishVersionSettings(caller);
          const [headText, baseText] = await Promise.all([
            fetchFileTextAtRef(owner, repo, settings.versionFile, target.headSha, token),
            fetchFileTextAtRef(owner, repo, settings.versionFile, row.baseSha, token),
          ]);
          const headVersion = readVersionFromText(headText, settings.versionQuery);
          const baseVersion = readVersionFromText(baseText, settings.versionQuery);
          beforeVersionBump = headVersion !== null && baseVersion !== null && headVersion === baseVersion;
        }
      } catch {
        // 版を確認できなければ失敗を隠さない。
      }
    }
    result.set(publicationKey(row.repositoryFullName, row.pullRequestNumber), {
      status: row.status,
      reason: row.reason,
      reasonKind: row.reasonKind,
      beforeVersionBump,
    });
  }));
  return result;
}
