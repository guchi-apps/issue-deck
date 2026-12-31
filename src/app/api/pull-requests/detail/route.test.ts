import type { NextRequest } from "next/server";
import { describe, expect, it, vi } from "vitest";

import { buildMergePrecheck } from "@/lib/pull-request-merge-precheck";

const mocks = vi.hoisted(() => ({
  findJobs: vi.fn(),
}));

vi.mock("@/lib/auth-user", () => ({ requireUserId: async () => "user" }));
vi.mock("@/lib/db", () => ({
  db: {
    repository: {
      findFirst: async () => ({ id: "repo", fullName: "o/r", private: false, installation: { installationId: 1 } }),
    },
    dispatchJob: { findMany: mocks.findJobs },
  },
}));
vi.mock("@/lib/github/api-usage", () => ({ withGithubApiFeature: (_: string, run: () => unknown) => run() }));
vi.mock("@/lib/github/app-auth", () => ({ getInstallationToken: async () => "token" }));
vi.mock("@/lib/github/issues-api", () => ({
  fetchCommentsForIssue: async () => [],
  fetchIssueTimeline: async () => [],
}));
vi.mock("@/lib/github/pull-requests-api", () => ({
  fetchPullRequest: async () => ({
    number: 5,
    title: "修正",
    body: "",
    html_url: "https://github.com/o/r/pull/5",
    user: { login: "someone" },
    state: "open",
    merged: false,
    merged_at: null,
    draft: false,
    base: { ref: "main" },
    head: { ref: "issue-1", sha: "aaa" },
    auto_merge: null,
    mergeable: true,
    mergeable_state: "clean",
    additions: 1,
    deletions: 0,
    changed_files: 1,
    commits: 1,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
  }),
  fetchPullRequestReviews: async () => [],
  fetchPullRequestReviewComments: async () => [],
  settlePullRequestMergeable: async (first: unknown) => first,
}));
vi.mock("@/lib/github/release-api", () => ({
  fetchRefCheckState: async () => ({ ciState: "success", mergeJudgement: {} }),
}));
vi.mock("@/lib/github/check-rollup", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/github/check-rollup")>()),
  fetchPullRequestRollups: async () => new Map(),
}));
vi.mock("@/lib/pull-request-check-user", () => ({
  checkUserIssueKey: () => "",
  fetchCheckUserIssueReasons: async () => new Map(),
}));
vi.mock("@/lib/github/repair-workflow-cache", () => ({ fetchRepairWorkflowAvailability: async () => ({}) }));
vi.mock("@/lib/github/pull-request-repair-run", () => ({
  fetchActivePullRequestRepairRun: async () => null,
  visibleRepairRun: () => null,
}));

import { GET } from "./route";

describe("GET /api/pull-requests/detail", { timeout: 10_000 }, () => {
  it("現在のHEADのAIレビューをsummaryへ載せ、mainへのマージ確認にレビュー行が出る", async () => {
    mocks.findJobs.mockResolvedValue([
      {
        repositoryFullName: "o/r",
        prNumber: 5,
        agent: "codex",
        status: "SUCCEEDED",
        reviewVerdict: "lgtm",
        message: null,
        claimedByHost: null,
        targetHost: "host",
        createdAt: new Date("2026-01-01T00:00:00Z"),
      },
    ]);

    const response = await GET({
      url: "http://localhost/api/pull-requests/detail?owner=o&repo=r&number=5",
    } as unknown as NextRequest);
    const { summary } = await response.json();

    expect(mocks.findJobs).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { kind: "PR_REVIEW", OR: [{ repositoryFullName: "o/r", prNumber: 5, headSha: "aaa" }] },
      }),
    );
    expect(summary.agentReviews).toEqual([{ agent: "codex", state: "lgtm" }]);
    const review = buildMergePrecheck(summary, { status: "loading" }).rows.find((row) => row.id === "review");
    expect(review).toMatchObject({ level: "ok" });
  });
});
