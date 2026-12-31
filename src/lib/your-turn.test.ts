import { describe, expect, it } from "vitest";

import { buildSnoozeMap } from "@/lib/snooze";
import { computeYourTurn } from "@/lib/your-turn";
import type { PullRequestSummary } from "@/types/pull-request";

const issue = (id: string, number: number) => ({ id, repositoryFullName: "owner/app", number });

function pullRequest(overrides: Partial<PullRequestSummary> = {}): PullRequestSummary {
  return {
    id: "owner/app#10",
    repositoryFullName: "owner/app",
    number: 10,
    title: "サンプル",
    state: "open",
    merged: false,
    draft: false,
    autoMergeEnabled: false,
    baseRef: "develop",
    headRef: "issue-1",
    kind: "issue",
    ciState: "success",
    mergeable: true,
    repairRun: null,
    linkedIssueNumber: 1,
    linkedIssueCheckUser: true,
    linkedIssueCheckReason: "merge",
    createdAt: "2026-01-01T00:00:00Z",
    ...overrides,
  } as PullRequestSummary;
}

function compute(overrides: Partial<Parameters<typeof computeYourTurn>[0]> = {}) {
  return computeYourTurn({
    publicationRepositories: [],
    releaseNeeds: [],
    pullRequests: [],
    snoozes: new Map(),
    now: Date.parse("2026-01-02T00:00:00Z"),
    snoozedIssues: [],
    checkUserIssues: [],
    manualStepIssues: [],
    leftoverIssues: [],
    ...overrides,
  });
}

describe("computeYourTurn（#6679）", () => {
  it("同じIssueは上の区分で1回だけ数え、公開→PR→Issueの順に並べる", () => {
    const result = compute({
      publicationRepositories: ["owner/app"],
      releaseNeeds: [{ repositoryFullName: "owner/app", pullRequestNumber: null }],
      pullRequests: [pullRequest()],
      // #1はマージ待ちPRの対応Issueなので確認待ちには数えない
      checkUserIssues: [issue("a", 1), issue("b", 2)],
      manualStepIssues: [issue("b", 2), issue("c", 3)],
      leftoverIssues: [issue("c", 3), issue("d", 4)],
    });

    expect(result.publishRepositories).toEqual(["owner/app"]);
    expect(result.total).toBe(5);
    expect(result.flowKeys).toEqual([
      "publish:owner/app",
      "pr:owner/app#10",
      "issue:b",
      "issue:c",
      "issue:d",
    ]);
  });

  it("保留中のリリースPRは公開にも数えない。デプロイ失敗は残す（#6765）", () => {
    const snoozes = buildSnoozeMap([
      { kind: "pull-request", repositoryFullName: "owner/app", number: 20, until: null },
      { kind: "pull-request", repositoryFullName: "owner/web", number: 30, until: null },
    ]);
    const result = compute({
      snoozes,
      releaseNeeds: [
        { repositoryFullName: "owner/app", pullRequestNumber: 20 },
        { repositoryFullName: "owner/web", pullRequestNumber: 30, deployFailed: true },
      ],
    });

    expect(result.publishRepositories).toEqual(["owner/web"]);
    expect(result.flowKeys).toEqual([]);
  });

  it("自動で進むPRは数えない", () => {
    const result = compute({
      pullRequests: [
        pullRequest({ autoMergeEnabled: true }),
        pullRequest({ id: "owner/app#11", number: 11, repairRun: {} as PullRequestSummary["repairRun"] }),
      ],
    });
    expect(result.mergePullRequestIds).toEqual([]);
    expect(result.total).toBe(0);
  });

  it("対応Issueが保留中のPRは数えない", () => {
    const result = compute({ pullRequests: [pullRequest()], snoozedIssues: [issue("a", 1)] });
    expect(result.total).toBe(0);
  });

  it("承認待ちのPRは全画面で開けるが、デプロイ失敗は件数だけに入る", () => {
    const result = compute({
      releaseNeeds: [
        { repositoryFullName: "owner/app", pullRequestNumber: 20 },
        { repositoryFullName: "owner/other", pullRequestNumber: null },
      ],
    });
    expect(result.total).toBe(2);
    expect(result.flowKeys).toEqual(["pr:owner/app#20"]);
  });
});
