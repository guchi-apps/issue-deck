import { beforeEach, describe, expect, it, vi } from "vitest";

const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const NOW = new Date("2026-12-01T00:00:00Z");

const candidateFindMany = vi.fn();
const candidateUpdateMany = vi.fn();
const createComment = vi.fn();
const verification = vi.fn();
const mainSha = vi.fn();

vi.mock("@/lib/db", () => ({
  db: {
    releaseCandidate: { findMany: candidateFindMany, updateMany: candidateUpdateMany },
    repository: { findFirst: vi.fn().mockResolvedValue({ ownerLogin: "o", name: "r", installation: { installationId: 1 } }) },
    releaseCompletionRun: {
      findUnique: vi.fn().mockResolvedValue(null),
      findMany: vi.fn().mockResolvedValue([{ candidatePrNumber: 12, status: "needs_attention", stopReason: "execution_failure" }]),
    },
    releasePublishApproval: { findFirst: vi.fn().mockResolvedValue(null) },
  },
}));
vi.mock("@/lib/github/app-auth", () => ({ getInstallationToken: vi.fn().mockResolvedValue("t") }));
vi.mock("@/lib/github/issues-api", () => ({ createComment }));
vi.mock("@/lib/github/pull-requests-api", () => ({
  fetchPullRequest: vi.fn().mockResolvedValue({ base: { sha: BASE }, head: { sha: HEAD }, labels: [] }),
}));
vi.mock("@/lib/github/release-api", () => ({ fetchMainHeadSha: mainSha }));
vi.mock("@/lib/notifications/release-completion-stop-push", () => ({ sendReleaseCompletionStopPush: vi.fn() }));
vi.mock("@/lib/release-completion-run", () => ({ startReleaseCompletionRun: vi.fn(), stopReleaseCompletionRun: vi.fn() }));
vi.mock("@/lib/release-finalize-run", () => ({ requestRcFinalize: vi.fn() }));
vi.mock("@/lib/release-publish-approval-run", () => ({ ensurePublishApprovalRun: vi.fn(), revokePublishApproval: vi.fn() }));
vi.mock("@/lib/release-rc-run", () => ({
  loadRcOverview: vi.fn().mockResolvedValue({ candidate: { id: "c1", prNumber: 12, phase: "review", revisions: [] } }),
}));
vi.mock("@/lib/release-review-decision-apply", () => ({ applyReleaseReviewDecision: vi.fn(), loadDecisionContext: vi.fn() }));
vi.mock("@/lib/release-review-recommendation-prefetch", () => ({ generateRecommendationsForTarget: vi.fn() }));
vi.mock("@/lib/release-verification-load", () => ({ loadReleaseVerificationSummary: verification }));

const { runReleaseAutopilotSweep } = await import("@/lib/release-autopilot-run");

const stoppedAt = new Date(NOW.getTime() - 60_000);
const row = {
  id: "c1",
  repositoryFullName: "o/r",
  phase: "review",
  createdAt: new Date(NOW.getTime() - 3_600_000),
  autoPublishUserId: "u1",
  autoPublishStartedAt: new Date(NOW.getTime() - 3_600_000),
  autoPublishResumedAt: null,
  autoPublishStoppedAt: stoppedAt,
  autoPublishStoppedHeadSha: HEAD,
  autoPublishStoppedBaseSha: BASE,
};

describe("実行先の問題で止まった候補の自動再開（#5784）", () => {
  // 候補ごとの試行間隔（プロセス内）を避けるため、テストごとに時刻を進める
  let tick = 0;
  const sweep = () => runReleaseAutopilotSweep(new Date(NOW.getTime() + ++tick * 120_000));

  beforeEach(() => {
    vi.clearAllMocks();
    candidateFindMany.mockResolvedValueOnce([]).mockResolvedValueOnce([row]);
    candidateUpdateMany.mockResolvedValue({ count: 1 });
    createComment.mockResolvedValue(undefined);
    mainSha.mockResolvedValue(BASE);
    verification.mockResolvedValue({ integration: { state: "passed" }, aiReview: { state: "passed", findings: [] } });
  });

  it("合格していれば、期限の起点を変えずに再開してPRへ知らせる", async () => {
    expect((await sweep()).actions).toMatchObject([{ action: "resumed" }]);
    const update = candidateUpdateMany.mock.calls[0][0];
    expect(update.where).toMatchObject({ autoPublishStoppedAt: stoppedAt, autoPublishStopCode: "integration_environment" });
    expect(update.data).toMatchObject({ autoPublishStoppedAt: null, autoPublishResumedAt: expect.any(Date) });
    expect(update.data).not.toHaveProperty("autoPublishStartedAt");
    expect(createComment).toHaveBeenCalledTimes(1);
  });

  it("mainが進んでいれば再開しない", async () => {
    mainSha.mockResolvedValue("c".repeat(40));
    expect((await sweep()).actions).toEqual([]);
    expect(candidateUpdateMany).not.toHaveBeenCalled();
  });
});
