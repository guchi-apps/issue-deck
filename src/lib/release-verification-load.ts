import { sortDispatchHosts } from "@/lib/dispatch/host-label";
import { db } from "@/lib/db";
import { isDispatchHostOnline, parseDispatchHostRepositories } from "@/lib/dispatch/dispatch-job";
import { compareBranches } from "@/lib/github/branches-api";
import { POLLER_REPOSITORY, type ReleaseOpsContext, type ReleaseOpsHostFact } from "@/lib/release-review-ops-evidence";

/** compareは最大300ファイルまでしか返さない。上限に達したら一覧は不完全なので使わない */
const COMPARE_FILE_LIMIT = 300;

/** 運用状態の照合に使う稼働情報。pollerの更新後の自動再評価（#5111）の巡回が使う */
export async function loadReleaseOpsContext(
  repoFullName: string,
  current: { baseSha: string; headSha: string },
  token: string | undefined,
  now = new Date(),
): Promise<ReleaseOpsContext> {
  const rows = await db.dispatchHost.findMany({
    select: {
      name: true,
      lastSeenAt: true,
      repositories: true,
      checkoutCommit: true,
      checkoutStartedCommit: true,
      releaseVerifyCapable: true,
      releaseReviewCapable: true,
    },
  });
  const declared = rows.filter((row) => parseDispatchHostRepositories(row.repositories).includes(repoFullName));
  const updates = declared.length
    ? await db.dispatchJob.findMany({
        where: { kind: "SELF_UPDATE", status: "SUCCEEDED", targetHost: { in: declared.map((row) => row.name) } },
        orderBy: { finishedAt: "desc" },
        select: { targetHost: true, finishedAt: true },
      })
    : [];
  const lastUpdate = new Map<string, string>();
  for (const job of updates) {
    if (job.finishedAt && !lastUpdate.has(job.targetHost)) lastUpdate.set(job.targetHost, job.finishedAt.toISOString());
  }

  const [owner, repo] = repoFullName.split("/");
  const isPollerRepo = repoFullName === POLLER_REPOSITORY;
  let changedFiles: string[] | null = null;
  if (isPollerRepo && token) {
    const compare = await compareBranches(owner, repo, current.baseSha, current.headSha, token);
    if (compare?.files && compare.files.length < COMPARE_FILE_LIMIT) changedFiles = compare.files.map((file) => file.filename);
  }

  const hosts: ReleaseOpsHostFact[] = [];
  for (const row of sortDispatchHosts(declared)) {
    const online = isDispatchHostOnline(row.lastSeenAt, now);
    let includesCandidate: boolean | null = null;
    // 起動時コミット（いま走っているコード）が候補headを含むか。headから見て進んでいるか同じなら含む
    if (isPollerRepo && token && online && row.checkoutStartedCommit) {
      const compare = await compareBranches(owner, repo, current.headSha, row.checkoutStartedCommit, token);
      if (compare) includesCandidate = compare.behindBy === 0;
    }
    hosts.push({
      name: row.name,
      online,
      startedCommit: row.checkoutStartedCommit,
      commit: row.checkoutCommit,
      releaseVerifyCapable: row.releaseVerifyCapable === true,
      releaseReviewCapable: row.releaseReviewCapable === true,
      lastSelfUpdateAt: lastUpdate.get(row.name) ?? null,
      includesCandidate,
    });
  }
  return { repositoryFullName: repoFullName, changedFiles, hosts };
}
