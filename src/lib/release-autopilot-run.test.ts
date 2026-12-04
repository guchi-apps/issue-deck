import { beforeEach, describe, expect, it, vi } from "vitest";

const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const NOW = new Date("2026-12-01T00:00:00Z");

const candidateFindMany = vi.fn();
const candidateUpdateMany = vi.fn();
const createComment = vi.fn();
const verification = vi.fn();
const mainSha = vi.fn();
const approvalFindFirst = vi.fn();
const runFindMany = vi.fn();
const requestRcFinalize = vi.fn();
const activeRun = vi.fn();
const rcOverview = vi.fn();

vi.mock("@/lib/db", () => ({
  db: {
    releaseCandidate: { findMany: candidateFindMany, updateMany: candidateUpdateMany },
    repository: { findFirst: vi.fn().mockResolvedValue({ ownerLogin: "o", name: "r", installation: { installationId: 1 } }) },
    releaseCompletionRun: {
      findUnique: activeRun,
      findMany: runFindMany,
    },
    releasePublishApproval: { findFirst: approvalFindFirst },
  },
}));
vi.mock("@/lib/dispatch/release-verify-jobs", () => ({ recoverLostIntegrationRetries: vi.fn().mockResolvedValue([]) }));
vi.mock("@/lib/github/app-auth", () => ({ getInstallationToken: vi.fn().mockResolvedValue("t") }));
vi.mock("@/lib/github/issues-api", () => ({ createComment }));
vi.mock("@/lib/github/pull-requests-api", () => ({
  fetchPullRequest: vi.fn().mockResolvedValue({ base: { sha: BASE }, head: { sha: HEAD }, labels: [] }),
}));
vi.mock("@/lib/github/release-api", () => ({ fetchMainHeadSha: mainSha }));
vi.mock("@/lib/notifications/release-completion-stop-push", () => ({ sendReleaseCompletionStopPush: vi.fn() }));
vi.mock("@/lib/release-completion-run", () => ({ startReleaseCompletionRun: vi.fn(), stopReleaseCompletionRun: vi.fn() }));
vi.mock("@/lib/release-finalize-run", () => ({ requestRcFinalize }));
vi.mock("@/lib/release-publish-approval-run", () => ({ ensurePublishApprovalRun: vi.fn(), revokePublishApproval: vi.fn() }));
vi.mock("@/lib/release-rc-run", () => ({
  loadRcOverview: rcOverview,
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
    activeRun.mockResolvedValue(null);
    rcOverview.mockResolvedValue({
      candidate: { id: "c1", prNumber: 12, phase: "review", revisions: [], finalizeContract: { headSha: HEAD, requiresAiReviewWaiver: false } },
    });
    createComment.mockResolvedValue(undefined);
    mainSha.mockResolvedValue(BASE);
    approvalFindFirst.mockResolvedValue(null);
    runFindMany.mockResolvedValue([{ candidatePrNumber: 12, status: "needs_attention", stopReason: "execution_failure" }]);
    requestRcFinalize.mockResolvedValue({ ok: true });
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

  it("再開より前に作った承認を取り消していれば、取消時刻で読んで再開しない（#5809）", async () => {
    approvalFindFirst.mockResolvedValue({ status: "revoked", createdAt: new Date(NOW.getTime() - 7_200_000) });
    expect((await sweep()).actions).toEqual([]);
    const since = row.autoPublishStartedAt;
    expect(approvalFindFirst.mock.calls[0][0].where.OR).toContainEqual({ revokedAt: { gte: since } });
    expect(approvalFindFirst.mock.calls[0][0].where.OR).toContainEqual({ status: { in: ["active", "merging"] } });
  });

  const advance = async (approval: { status: string; createdAt: Date }) => {
    candidateFindMany.mockReset();
    const resumedAt = new Date(NOW.getTime() - 30_000);
    candidateFindMany
      .mockResolvedValueOnce([{ ...row, autoPublishStoppedAt: null, autoPublishResumedAt: resumedAt }])
      .mockResolvedValueOnce([]);
    runFindMany.mockResolvedValue([]);
    approvalFindFirst.mockResolvedValue(approval);
    return (await sweep()).actions;
  };

  it("再開後に取り消した承認は出し直さず止める（#5809）", async () => {
    expect(await advance({ status: "revoked", createdAt: new Date(NOW.getTime() - 7_200_000) })).toMatchObject([{ action: "stop:approval_ended" }]);
    expect(requestRcFinalize).not.toHaveBeenCalled();
  });

  it("検証へ戻った候補に前回の有効な承認が残っていても、承認を出し直して進める", async () => {
    expect(await advance({ status: "active", createdAt: new Date(NOW.getTime() - 7_200_000) })).toMatchObject([{ action: "approved" }]);
  });

  it("再開より前に作った系列が再開後に人へ渡して止まれば、巡回が読んで止まる（#5812）", async () => {
    candidateFindMany.mockReset();
    const resumedAt = new Date(NOW.getTime() - 30_000);
    candidateFindMany.mockResolvedValueOnce([{ ...row, autoPublishStoppedAt: null, autoPublishResumedAt: resumedAt }]).mockResolvedValueOnce([]);
    runFindMany.mockResolvedValue([{ candidatePrNumber: 12, status: "needs_attention", stopReason: "fix_failed", stopDetail: null }]);
    expect((await sweep()).actions).toMatchObject([{ action: "stop:run_stopped" }]);
    expect(runFindMany.mock.calls[0][0].where.OR).toContainEqual({ status: "needs_attention", updatedAt: { gte: resumedAt } });
    expect(requestRcFinalize).not.toHaveBeenCalled();
  });

  it("再開より前に作った系列が公開承認待ちで残り、全件見送りなら止める（#5838）", async () => {
    activeRun.mockResolvedValue({ status: "awaiting_approval", candidatePrNumber: 12 });
    rcOverview.mockResolvedValue({
      candidate: { id: "c1", prNumber: 12, phase: "review", revisions: [], finalizeContract: { headSha: HEAD, requiresAiReviewWaiver: true } },
    });
    verification.mockResolvedValue({
      integration: { state: "passed" },
      aiReview: { state: "needs_check", findings: [{ id: "R-1" }], decisions: { cleared: true, counts: { undecidedBlocking: 0, fixNow: 0 } } },
    });
    expect(await advance({ status: "active", createdAt: new Date(NOW.getTime() - 7_200_000) })).toMatchObject([{ action: "stop:review_waiver_required" }]);
    expect(requestRcFinalize).not.toHaveBeenCalled();
  });

  it("mainが進んでいれば再開しない", async () => {
    mainSha.mockResolvedValue("c".repeat(40));
    expect((await sweep()).actions).toEqual([]);
    expect(candidateUpdateMany).not.toHaveBeenCalled();
  });

  const stopCodeOf = () => candidateUpdateMany.mock.calls.at(-1)![0].data.autoPublishStopCode;

  it("系列が候補の更新で止まったら、mainの前進ではなく候補の更新として記録する（#5866）", async () => {
    candidateFindMany.mockReset();
    candidateFindMany.mockResolvedValueOnce([{ ...row, autoPublishStoppedAt: null, autoPublishResumedAt: new Date(NOW.getTime() - 30_000) }]).mockResolvedValueOnce([]);
    runFindMany.mockResolvedValue([{ candidatePrNumber: 12, status: "needs_attention", stopReason: "candidate_changed", stopDetail: "abe8321" }]);
    expect((await sweep()).actions).toMatchObject([{ action: "stop:candidate_changed" }]);
    expect(stopCodeOf()).toBe("candidate_changed");
  });

  it("系列がmainの前進で止まったら`main_advanced`として記録する（#5866）", async () => {
    candidateFindMany.mockReset();
    candidateFindMany.mockResolvedValueOnce([{ ...row, autoPublishStoppedAt: null, autoPublishResumedAt: new Date(NOW.getTime() - 30_000) }]).mockResolvedValueOnce([]);
    runFindMany.mockResolvedValue([{ candidatePrNumber: 12, status: "needs_attention", stopReason: "base_changed", stopDetail: "6dcc5d9 → 8911e8b" }]);
    expect((await sweep()).actions).toMatchObject([{ action: "stop:main_advanced" }]);
    expect(candidateUpdateMany.mock.calls.at(-1)![0].data.autoPublishStopReason).toContain("6dcc5d9 → 8911e8b");
  });

  it("公開承認の後にmainが進んだ失効（`approval_invalidated`）も`main_advanced`として記録する（#5866）", async () => {
    candidateFindMany.mockReset();
    candidateFindMany.mockResolvedValueOnce([{ ...row, autoPublishStoppedAt: null, autoPublishResumedAt: new Date(NOW.getTime() - 30_000) }]).mockResolvedValueOnce([]);
    approvalFindFirst.mockResolvedValue({ status: "invalidated", createdAt: new Date(NOW.getTime() - 20_000), invalidReason: "main_advanced" });
    runFindMany.mockResolvedValue([{ candidatePrNumber: 12, status: "needs_attention", stopReason: "approval_invalidated", stopDetail: null }]);
    expect((await sweep()).actions).toMatchObject([{ action: "stop:main_advanced" }]);
  });
});
