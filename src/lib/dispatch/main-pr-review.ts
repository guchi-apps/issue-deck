import { db } from "@/lib/db";
import {
  DISPATCH_HOST_ONLINE_WINDOW_MS,
  parseDispatchHostRepositories,
  readDispatchAgent,
  type DispatchAgent,
} from "@/lib/dispatch/dispatch-job";
import { findLatestPrReviewJob, requestPrReviewJob } from "@/lib/dispatch/pr-review-jobs";
import { getInstallationToken } from "@/lib/github/app-auth";
import { fetchOpenPullRequestsForBase, type GithubApiPullRequest } from "@/lib/github/release-api";
import { isMainPrReviewTarget } from "@/lib/main-pr-review-target";

/**
 * mainへ直接マージするPRのAIレビュー（`PR_REVIEW`）を、人の操作なしで1回だけ依頼する（#6704）。
 * developを持たないリポジトリにはActionsの自動レビューが無いので、pollerの取得（`claim`）に相乗りして探す。
 *
 * **自動の依頼は、同じPR・HEAD・担当のジョブが状態を問わず1件も無いときだけ。** `requestPrReviewJob`は
 * 失敗・時間切れの後の依頼を新しいジョブにするため、巡回からそのまま呼ぶと失敗が延々と積み直される。
 */

const SWEEP_INTERVAL_MS = 2 * 60_000;
let lastSweepAt = 0;

type OpenPullRequest = GithubApiPullRequest & { head: { repo?: { full_name: string } | null } };

/** フォークからのPRは対象にしない（公開リポジトリで、第三者の差分をサブPCのAIに読ませない） */
export function isAutoReviewCandidate(pullRequest: OpenPullRequest, repositoryFullName: string): boolean {
  return (
    pullRequest.draft !== true &&
    pullRequest.head.repo?.full_name === repositoryFullName &&
    pullRequest.base !== undefined &&
    isMainPrReviewTarget({ baseRef: pullRequest.base.ref, headRef: pullRequest.head.ref })
  );
}

/** 実装担当に合わせる。`issue-<番号>`の起動ジョブが無い場合と、PRレビューを実行できないGeminiはClaude */
async function resolveImplementerAgent(repositoryFullName: string, headRef: string): Promise<DispatchAgent> {
  const issueNumber = Number(/^issue-([1-9]\d*)$/.exec(headRef)?.[1]);
  if (!issueNumber) return "claude";
  const launch = await db.dispatchJob.findFirst({
    where: { repositoryFullName, issueNumber, kind: "LAUNCH" },
    orderBy: { createdAt: "desc" },
    select: { agent: true },
  });
  const agent = launch ? readDispatchAgent(launch.agent) : "claude";
  return agent === "gemini" ? "claude" : agent;
}

/** レビューを実行できるオンラインのホストが持つリポジトリ。GitHubを読む対象をここに絞る */
async function reviewableRepositories(now: Date) {
  const hosts = await db.dispatchHost.findMany({
    where: {
      lastSeenAt: { gte: new Date(now.getTime() - DISPATCH_HOST_ONLINE_WINDOW_MS) },
      OR: [{ prReviewCapable: true }, { claudePrReviewCapable: true }],
    },
    select: { repositories: true },
  });
  const names = [...new Set(hosts.flatMap((host) => parseDispatchHostRepositories(host.repositories)))];
  if (names.length === 0) return [];
  return db.repository.findMany({
    where: { fullName: { in: names }, archived: false },
    include: { installation: true },
  });
}

/** 依頼した件数を返す。間隔が来ていなければ何もしない */
export async function sweepMainPrReviews(now: Date = new Date()): Promise<number> {
  if (now.getTime() - lastSweepAt < SWEEP_INTERVAL_MS) return 0;
  lastSweepAt = now.getTime();

  let requested = 0;
  for (const repository of await reviewableRepositories(now)) {
    try {
      const token = await getInstallationToken(repository.installation.installationId);
      const pullRequests: OpenPullRequest[] = await fetchOpenPullRequestsForBase(
        repository.ownerLogin,
        repository.name,
        "main",
        token,
      );
      for (const pullRequest of pullRequests) {
        if (!isAutoReviewCandidate(pullRequest, repository.fullName)) continue;
        const target = {
          repositoryFullName: repository.fullName,
          prNumber: pullRequest.number,
          headSha: pullRequest.head.sha,
          agent: await resolveImplementerAgent(repository.fullName, pullRequest.head.ref),
        };
        if (await findLatestPrReviewJob(target)) continue;
        // 実行できるホストが無ければ積まれない（次の巡回で試し直す）
        const result = await requestPrReviewJob({ target, baseSha: pullRequest.base!.sha, workflowRunId: null, now });
        if (result.ok && result.created) requested += 1;
      }
    } catch (error) {
      // 1リポジトリの失敗で残りを止めない
      console.error(`[main-pr-review] ${repository.fullName}:`, error);
    }
  }
  return requested;
}
