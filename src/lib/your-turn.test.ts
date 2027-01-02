import { describe, expect, it } from "vitest";

import { buildSnoozeMap } from "@/lib/snooze";
import { computeYourTurn } from "@/lib/your-turn";
import type { PullRequestSummary } from "@/types/pull-request";

const issue = (id: string, number: number, label?: string) => ({
  id,
  repositoryFullName: "owner/app",
  number,
  labels: label ? [{ name: "00.check-user" }, { name: label }] : [],
});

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

  it("未確認項目のあるリリースチェックリストは、項目数にかかわらずリリース単位で1件数える（#6815）", () => {
    const result = compute({
      pendingChecklists: [
        { publicationId: "pub-1", repositoryFullName: "owner/app", pendingCount: 3 },
        { publicationId: "pub-2", repositoryFullName: "owner/web", pendingCount: 0 },
        { publicationId: "pub-1", repositoryFullName: "owner/app", pendingCount: 2 },
      ],
      manualStepIssues: [issue("m1", 10)],
    });
    expect(result.postReleaseChecklistIds).toEqual(["pub-1"]);
    expect(result.total).toBe(2);
  });

  it("承認待ちのPRはモーダルで開けるが、デプロイ失敗は件数だけに入る", () => {
    const result = compute({
      releaseNeeds: [
        { repositoryFullName: "owner/app", pullRequestNumber: 20 },
        { repositoryFullName: "owner/other", pullRequestNumber: null },
      ],
    });
    expect(result.total).toBe(2);
  });

  it("返事が要るIssueはIssueの行を、それ以外はPRの行を残す（#6789）", () => {
    // レビュー要確認のPRは対応Issueを確認待ちから外す対象にならないが、1行にまとめる
    const needsCheck = pullRequest({
      linkedIssueCheckReason: null,
      reviewVerdict: { reviewKind: "needs-check" } as PullRequestSummary["reviewVerdict"],
    });
    const blocked = compute({
      pullRequests: [needsCheck],
      checkUserIssues: [issue("a", 1, "01.check-blocked")],
    });
    expect([blocked.mergePullRequestIds.length, blocked.checkUserIssueIds]).toEqual([1, []]);

    const asked = compute({
      pullRequests: [needsCheck],
      checkUserIssues: [issue("a", 1, "01.check-input")],
    });
    expect([asked.mergePullRequestIds, asked.checkUserIssueIds]).toEqual([[], ["a"]]);
  });

  it("公開の行の開き先を分ける（#6789）", () => {
    const result = compute({
      publicationRepositories: ["owner/a"],
      releaseNeeds: [
        { repositoryFullName: "owner/b", pullRequestNumber: 20 },
        { repositoryFullName: "owner/c", pullRequestNumber: null, deployFailed: true },
      ],
    });
    expect(result.publishEntries.map((entry) => entry.target)).toEqual([
      "publication",
      "pull-request",
      "screen",
    ]);
  });
});
