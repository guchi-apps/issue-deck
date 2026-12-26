import { describe, expect, it } from "vitest";

import type { SummaryItem } from "@/lib/aide-development-summary";
import { buildSnoozeMap } from "@/lib/snooze";
import { buildWidgetCheckUser } from "@/lib/widget-check-user";
import type { PullRequestSummary } from "@/types/pull-request";

const NOW = new Date("2026-10-05T03:00:00.000Z");

function issue(number: number, reasonCode: string, updatedAt = "2026-10-02T00:00:00.000Z"): SummaryItem {
  return {
    kind: "issue",
    id: `issue:o/a#${number}`,
    category: "checkUser",
    repositoryFullName: "o/a",
    owner: "o",
    repo: "a",
    number,
    title: `Issue ${number}`,
    url: null,
    reasonCode,
    reason: "",
    updatedAt,
  };
}

function pr(number: number, overrides: Partial<PullRequestSummary> = {}): PullRequestSummary {
  return {
    repositoryFullName: "o/a",
    number,
    title: `PR ${number}`,
    baseRef: "develop",
    headRef: `issue-${number}`,
    kind: "issue",
    linkedIssueNumber: null,
    createdAt: "2026-10-03T00:00:00.000Z",
    ...overrides,
  } as PullRequestSummary;
}

function build(options: {
  issues?: SummaryItem[];
  pullRequests?: PullRequestSummary[] | null;
  snoozed?: number[];
  failed?: string[];
}) {
  const pullRequests = options.pullRequests === undefined ? [] : options.pullRequests;
  return buildWidgetCheckUser({
    summary: {
      items: {
        checkUser: options.issues ?? [],
        pullRequests: (pullRequests ?? []).map((p) => ({
          ...issue(p.number, "merge-waiting"),
          id: `pr:o/a#${p.number}`,
        })),
      } as never,
    },
    pullRequests,
    failedPullRequestRepositories: options.failed ?? [],
    pullRequestSnoozes: buildSnoozeMap(
      (options.snoozed ?? []).map((number) => ({ kind: "pull-request", repositoryFullName: "o/a", number, until: null })),
    ),
    now: NOW,
  });
}

describe("buildWidgetCheckUser", () => {
  it("本番公開→マージ待ち→Issueの順で、Issueは待っている時間が長い順に並べる", () => {
    const result = build({
      issues: [issue(2, "input", "2026-10-04T00:00:00.000Z"), issue(1, "plan", "2026-10-01T00:00:00.000Z")],
      pullRequests: [pr(10), pr(11, { kind: "release", baseRef: "main", headRef: "develop" })],
    });
    expect(result.total).toBe(4);
    expect(result.items.map((i) => [i.label, i.number])).toEqual([
      ["本番公開", 11],
      ["マージ待ち", 10],
      ["計画の承認", 1],
      ["質問への回答", 2],
    ]);
    expect(result.items[0].repository).toBe("a");
  });

  it("一覧は大サイズの8件まで返し、件数は全体を数える", () => {
    const result = build({ issues: Array.from({ length: 10 }, (_, i) => issue(i + 1, "plan")) });
    expect(result.total).toBe(10);
    expect(result.items).toHaveLength(8);
  });

  it("エージェント稼働中のIssueと、PRとして出す案件の対応Issueは数えない", () => {
    const result = build({
      issues: [issue(1, "agent-running"), issue(2, "merge"), issue(3, "unspecified")],
      pullRequests: [pr(10, { linkedIssueNumber: 2 })],
    });
    expect(result.total).toBe(2);
    expect(result.items.map((i) => i.kind)).toEqual(["merge", "other"]);
  });

  it("保留したPRは出さず、対応Issueの確認待ちは残す", () => {
    const result = build({
      issues: [issue(2, "merge")],
      pullRequests: [pr(10, { linkedIssueNumber: 2 })],
      snoozed: [10],
    });
    expect(result.items.map((i) => i.number)).toEqual([2]);
  });

  it("PRを取得できない・一部失敗したときはpullRequestsAvailableをfalseにする", () => {
    expect(build({ pullRequests: null }).pullRequestsAvailable).toBe(false);
    expect(build({ failed: ["o/b"] }).pullRequestsAvailable).toBe(false);
    expect(build({}).pullRequestsAvailable).toBe(true);
  });
});
