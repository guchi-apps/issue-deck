import type { DevelopmentSummary, SummaryItem } from "@/lib/aide-development-summary";
import { CHECK_USER_REASON_TEXT, COMMAND_APPROVAL_REASON_TEXT, type CheckUserReason } from "@/lib/github/approval-labels";
import { isProductionReleasePullRequest, splitSnoozedPullRequests } from "@/lib/pull-request-list";
import { isPublicationWaitingForUser, publicationReasonHeadline } from "@/lib/pull-request-publication";
import type { SnoozeMap } from "@/lib/snooze";
import type { PullRequestSummary } from "@/types/pull-request";

/**
 * iOSホーム画面の「確認待ち」ウィジェット（#6151）が読む一覧。
 *
 * 何が人の番かの判定は`buildDevelopmentSummary`のもの（画面と同じ）を使い、ここでは
 * 「いま対応できるものだけを残す・同じ案件を1件にする・並べる」だけを行う。
 */

export type WidgetCheckUserKind = "release" | "merge" | "plan" | "input" | "blocked" | "answered" | "other";

export type WidgetCheckUserItem = {
  kind: WidgetCheckUserKind;
  /** 種類の表示名 */
  label: string;
  /** リポジトリ名（ownerは省く） */
  repository: string;
  number: number;
  title: string;
};

export type WidgetCheckUserResponse = {
  /** 対応を待っている件数（`items`は上位だけなので、件数はこちらを使う） */
  total: number;
  items: WidgetCheckUserItem[];
  /** PRを（一部でも）取得できなかったときはfalse。`total`は下限になる */
  pullRequestsAvailable: boolean;
  generatedAt: number;
};

/** 返す件数の上限。大サイズに出すのは最大8件（小・中は3件） */
export const WIDGET_CHECK_USER_ITEM_LIMIT = 8;

type Ranked = { item: WidgetCheckUserItem; group: 0 | 1 | 2; since: string };

function repositoryName(fullName: string): string {
  return fullName.slice(fullName.indexOf("/") + 1);
}

function isCheckUserReason(code: string): code is CheckUserReason {
  return code in CHECK_USER_REASON_TEXT;
}

function issueRank(item: SummaryItem): Ranked {
  const reason = isCheckUserReason(item.reasonCode) ? item.reasonCode : null;
  return {
    item: {
      kind: reason ?? "other",
      // コマンドの実行許可は理由コードが`input`のままなので、要約の文言を引き継ぐ（#6754）
      label:
        item.reason === COMMAND_APPROVAL_REASON_TEXT
          ? item.reason
          : reason
            ? CHECK_USER_REASON_TEXT[reason]
            : "確認待ち",
      repository: repositoryName(item.repositoryFullName),
      number: item.number ?? 0,
      title: item.title ?? "",
    },
    group: 2,
    since: item.updatedAt ?? "",
  };
}

function pullRequestRank(pr: PullRequestSummary): Ranked {
  const release = isProductionReleasePullRequest(pr);
  return {
    item: {
      kind: release ? "release" : "merge",
      label: release ? "本番公開" : "マージ待ち",
      repository: repositoryName(pr.repositoryFullName),
      number: pr.number,
      title: isPublicationWaitingForUser(pr) && pr.publication ? publicationReasonHeadline(pr.publication) : pr.title,
    },
    group: release ? 0 : 1,
    since: pr.createdAt,
  };
}

export function buildWidgetCheckUser(input: {
  summary: Pick<DevelopmentSummary, "items">;
  /** 取得できなかったときはnull */
  pullRequests: PullRequestSummary[] | null;
  failedPullRequestRepositories: readonly string[];
  /** PRの「いまは実施しない」（Issueぶんは`summary`の側で外れている） */
  pullRequestSnoozes: SnoozeMap;
  now: Date;
}): WidgetCheckUserResponse {
  const waitingPullRequestIds = new Set(
    input.summary.items.pullRequests.filter((item) => item.reasonCode === "merge-waiting").map((item) => item.id),
  );
  const waiting = (input.pullRequests ?? []).filter((pr) => waitingPullRequestIds.has(`pr:${pr.repositoryFullName}#${pr.number}`));
  const { listed } = splitSnoozedPullRequests(waiting, input.pullRequestSnoozes, input.now.getTime());

  // PRとして出す案件は、対応Issueの確認待ちを重ねて数えない
  const coveredIssues = new Set(
    listed.filter((pr) => pr.linkedIssueNumber !== null).map((pr) => `${pr.repositoryFullName}#${pr.linkedIssueNumber}`),
  );
  const issues = input.summary.items.checkUser.filter(
    (item) => item.reasonCode !== "agent-running" && !coveredIssues.has(`${item.repositoryFullName}#${item.number}`),
  );

  const ranked = [...listed.map(pullRequestRank), ...issues.map(issueRank)].sort(
    (a, b) => a.group - b.group || a.since.localeCompare(b.since),
  );

  return {
    total: ranked.length,
    items: ranked.slice(0, WIDGET_CHECK_USER_ITEM_LIMIT).map((entry) => entry.item),
    pullRequestsAvailable: input.pullRequests !== null && input.failedPullRequestRepositories.length === 0,
    generatedAt: input.now.getTime(),
  };
}
