/**
 * 「あなたの番」（#6679・#6789）。人が動く必要があるものを1か所にまとめて数える純関数。
 *
 * ホーム・左メニュー・承認待ち／作業待ちの一覧・スマホのホームタブのバッジが同じ結果を読む。
 * 区分は2つ。**承認待ち**（返事をすれば進む）＝公開 → マージ待ち → 確認待ち、**作業待ち**
 * （コマンドや画面の操作が要る）＝手作業 → 公開済み・残作業。
 * 上の区分で数えたPR・Issueは下の区分で数えない。
 */
import { checkFlowKey, type CheckFlowKey } from "@/lib/check-flow/queue";
import { buildPullRequestId } from "@/lib/github-reference";
import { checkUserReason } from "@/lib/github/approval-labels";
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

type IssueRef = {
  id: string;
  repositoryFullName: string;
  number: number;
  /** 理由ラベル（`01.check-*`）を読む。重複をどちらの行に寄せるかの判定に使う（#6789） */
  labels?: readonly { name: string }[];
};

/**
 * 公開の行を押したときの開き先。進行中の公開の問い（`publication`）・承認待ちのリリースPR
 * （`pull-request`）・デプロイ失敗などPRも問いも無いもの（`screen`＝公開画面）。
 */
export type PublishEntry = { repositoryFullName: string } & (
  | { target: "publication" }
  | { target: "pull-request"; pullRequestId: string }
  | { target: "screen" }
);

/** 返事（計画の承認・回答・回答の確認）がIssueの側で要る理由 */
const REPLY_REASONS: ReadonlySet<string> = new Set(["plan", "input", "answered"]);

export type YourTurn = {
  publishRepositories: string[];
  publishEntries: PublishEntry[];
  mergePullRequestIds: string[];
  checkUserIssueIds: string[];
  manualStepIssueIds: string[];
  leftoverIssueIds: string[];
  total: number;
  /** モーダルで処理できる対象。モーダルで開けないもの（デプロイ失敗）は入らない */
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
  const listedPullRequests = splitSnoozedPullRequests(counted, snoozes, now).listed;

  // 同じ案件は1行だけ（#6789）。Issueで返事が要るならIssueの行、それ以外はPRの行を残す
  const needsReply = (issue: IssueRef) =>
    REPLY_REASONS.has(checkUserReason(issue.labels ?? []) ?? "");
  const replyKeys = new Set(
    checkUserIssues.filter(needsReply).map((i) => issueKey(i.repositoryFullName, i.number)),
  );
  const linkedKey = (pr: PullRequestSummary) =>
    pr.linkedIssueNumber === null ? null : issueKey(pr.repositoryFullName, pr.linkedIssueNumber);
  const mergePullRequests = listedPullRequests.filter((pr) => !replyKeys.has(linkedKey(pr) ?? ""));
  const mergePullRequestIds = mergePullRequests.map((pr) => pr.id);
  const pullRequestKeys = new Set(mergePullRequests.map(linkedKey));

  const taken = new Set<string>();
  const take = (issues: readonly IssueRef[]) =>
    issues.filter((issue) => !taken.has(issue.id) && Boolean(taken.add(issue.id))).map((i) => i.id);

  const awaitingMerge = mergePendingIssueKeys(pullRequests);
  const checkUserIssueIds = take(
    checkUserIssues.filter((issue) => {
      if (needsReply(issue)) return true;
      return (
        !isIssueAwaitingMerge(issue, awaitingMerge) &&
        !pullRequestKeys.has(issueKey(issue.repositoryFullName, issue.number))
      );
    }),
  );
  const manualStepIssueIds = take(manualStepIssues);
  const leftoverIssueIds = take(leftoverIssues);

  const releasePullRequestKeys = releaseNeeds.flatMap((need) =>
    need.pullRequestNumber === null || publicationSet.has(need.repositoryFullName) || isSnoozedNeed(need)
      ? []
      : [checkFlowKey("pr", buildPullRequestId(need.repositoryFullName, need.pullRequestNumber))],
  );

  const publishEntries = publishRepositories.map((repositoryFullName): PublishEntry => {
    if (publicationSet.has(repositoryFullName)) {
      return { repositoryFullName, target: "publication" };
    }
    const needs = releaseNeeds.filter((need) => need.repositoryFullName === repositoryFullName);
    if (needs.some((need) => need.deployFailed)) return { repositoryFullName, target: "screen" };
    const pending = needs.find((need) => need.pullRequestNumber !== null && !isSnoozedNeed(need));
    return pending?.pullRequestNumber != null
      ? {
          repositoryFullName,
          target: "pull-request",
          pullRequestId: buildPullRequestId(repositoryFullName, pending.pullRequestNumber),
        }
      : { repositoryFullName, target: "screen" };
  });

  return {
    publishRepositories,
    publishEntries,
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

/** 承認待ちの一覧のPRの行に出す「やること」と主ボタンの文言 */
export function describePullRequestTodo(pullRequest: PullRequestSummary): {
  text: string;
  button: string;
} {
  if (pullRequest.ciState === "failure" || pullRequest.mergeable === false) {
    return { text: "失敗の原因を確かめる", button: "PRを確認" };
  }
  if (pullRequest.kind === "release") {
    return { text: "内容を確かめて、公開するかを決める", button: "PRを確認" };
  }
  return { text: "自動マージされなかった理由を確かめて、マージする", button: "PRを確認" };
}
