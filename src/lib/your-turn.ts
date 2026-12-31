/**
 * 「あなたの番」（#6679）。人が動く必要があるものを1か所にまとめて数える純関数。
 *
 * ホーム・左メニュー・順に処理する全画面・スマホのホームタブのバッジが同じ結果を読む。
 * 上の区分で数えたPR・Issueは下の区分で数えない。順は、公開 → マージ待ち → 確認待ち →
 * 作業待ち → 公開済み・残作業。
 */
import { checkFlowKey, type CheckFlowKey } from "@/lib/check-flow/queue";
import { buildPullRequestId } from "@/lib/github-reference";
import { isAutoMergingPullRequest } from "@/lib/merge-pending-attention";
import { isPublishPullRequest } from "@/lib/publish-flow/branch";
import {
  filterPullRequestsByView,
  isIssueAwaitingMerge,
  mergePendingIssueKeys,
  pullRequestsAwaitingUserMerge,
  sortOpenPullRequests,
  splitSnoozedPullRequests,
} from "@/lib/pull-request-list";
import { findActiveSnooze, type SnoozeMap } from "@/lib/snooze";
import type { PullRequestSummary } from "@/types/pull-request";

/** 公開の承認待ち・デプロイ失敗（`release-pending-merges`の`needsUser`）の1リポジトリ */
export type ReleaseNeed = {
  repositoryFullName: string;
  /** 承認待ちのPR番号。デプロイ失敗のようにPRが無ければnull */
  pullRequestNumber: number | null;
  /** 本番デプロイが失敗している。PRを保留しても、この失敗は数え続ける */
  deployFailed?: boolean;
};

type IssueRef = { id: string; repositoryFullName: string; number: number };

export type YourTurn = {
  publishRepositories: string[];
  mergePullRequestIds: string[];
  checkUserIssueIds: string[];
  manualStepIssueIds: string[];
  leftoverIssueIds: string[];
  total: number;
  /** 順に処理する全画面の対象。全画面で開けないもの（デプロイ失敗）は入らない */
  flowKeys: CheckFlowKey[];
};

export function computeYourTurn({
  publicationRepositories,
  releaseNeeds,
  pullRequests,
  snoozes,
  now,
  snoozedIssues,
  checkUserIssues,
  manualStepIssues,
  leftoverIssues,
}: {
  /** 「あなたの番」で止まっている公開のリポジトリ */
  publicationRepositories: readonly string[];
  releaseNeeds: readonly ReleaseNeed[];
  /** リポジトリ絞り込み前のopenなPR */
  pullRequests: PullRequestSummary[];
  snoozes: SnoozeMap;
  now: number;
  /** 保留中のIssue。対応するPRも数えない */
  snoozedIssues: readonly IssueRef[];
  /** 実行中・保留中を除いた確認待ち（古い順） */
  checkUserIssues: readonly IssueRef[];
  /** いま実行できる手作業（保留中を除く） */
  manualStepIssues: readonly IssueRef[];
  /** 公開済み・残作業（保留中を除く） */
  leftoverIssues: readonly IssueRef[];
}): YourTurn {
  const publicationSet = new Set(publicationRepositories);
  // 保留中のリリースPRは公開でも数えない（#6765）
  const isSnoozedNeed = (need: ReleaseNeed) =>
    need.pullRequestNumber !== null &&
    findActiveSnooze(
      snoozes,
      {
        kind: "pull-request",
        repositoryFullName: need.repositoryFullName,
        number: need.pullRequestNumber,
      },
      now,
    ) !== null;
  const publishRepositories = [
    ...new Set([
      ...publicationRepositories,
      ...releaseNeeds
        .filter((need) => need.deployFailed || !isSnoozedNeed(need))
        .map((need) => need.repositoryFullName),
    ]),
  ];
  const publishSet = new Set(publishRepositories);

  const issueKey = (repositoryFullName: string, number: number) => `${repositoryFullName}#${number}`;
  const snoozedKeys = new Set(snoozedIssues.map((i) => issueKey(i.repositoryFullName, i.number)));

  // 「マージ待ち」の一覧で人が動くまで進まないものと、手でマージするしかないもの（リリースPRを含む）
  const candidates = new Map<string, PullRequestSummary>();
  for (const pullRequest of [
    ...filterPullRequestsByView(pullRequests, "completed", now).filter(
      (pr) => !isAutoMergingPullRequest(pr),
    ),
    ...pullRequestsAwaitingUserMerge(pullRequests),
  ]) {
    candidates.set(pullRequest.id, pullRequest);
  }
  const counted = sortOpenPullRequests([...candidates.values()]).filter(
    (pr) =>
      // 自動修復中はエージェントが動いていて、人の番ではない
      pr.repairRun === null &&
      // 公開PRと、公開の区分で数えるリポジトリのリリースPRは重ねない
      !isPublishPullRequest(pr) &&
      !(pr.kind === "release" && publishSet.has(pr.repositoryFullName)) &&
      !(
        pr.linkedIssueNumber !== null &&
        snoozedKeys.has(issueKey(pr.repositoryFullName, pr.linkedIssueNumber))
      ),
  );
  const mergePullRequestIds = splitSnoozedPullRequests(counted, snoozes, now).listed.map((pr) => pr.id);

  const taken = new Set<string>();
  const take = (issues: readonly IssueRef[]) =>
    issues.filter((issue) => !taken.has(issue.id) && Boolean(taken.add(issue.id))).map((i) => i.id);

  const awaitingMerge = mergePendingIssueKeys(pullRequests);
  const checkUserIssueIds = take(
    checkUserIssues.filter((issue) => !isIssueAwaitingMerge(issue, awaitingMerge)),
  );
  const manualStepIssueIds = take(manualStepIssues);
  const leftoverIssueIds = take(leftoverIssues);

  const releasePullRequestKeys = releaseNeeds.flatMap((need) =>
    need.pullRequestNumber === null || publicationSet.has(need.repositoryFullName) || isSnoozedNeed(need)
      ? []
      : [checkFlowKey("pr", buildPullRequestId(need.repositoryFullName, need.pullRequestNumber))],
  );

  return {
    publishRepositories,
    mergePullRequestIds,
    checkUserIssueIds,
    manualStepIssueIds,
    leftoverIssueIds,
    total:
      publishRepositories.length +
      mergePullRequestIds.length +
      checkUserIssueIds.length +
      manualStepIssueIds.length +
      leftoverIssueIds.length,
    flowKeys: [
      ...publicationRepositories.map((repo) => checkFlowKey("publish", repo)),
      ...releasePullRequestKeys,
      ...mergePullRequestIds.map((id) => checkFlowKey("pr", id)),
      ...[...checkUserIssueIds, ...manualStepIssueIds, ...leftoverIssueIds].map((id) =>
        checkFlowKey("issue", id),
      ),
    ],
  };
}
