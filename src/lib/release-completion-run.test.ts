import { beforeEach, describe, expect, it, vi } from "vitest";

import { runReleaseCompletionSweep, startReleaseCompletionRun, stopReleaseCompletionRun } from "@/lib/release-completion-run";
import { ensurePublishApprovalRun, revokePublishApproval } from "@/lib/release-publish-approval-run";

/**
 * リリース完了系列（#4480）の外部操作の確認。**重複させないこと**（起動・マージ）と、**記録と違う候補・
 * 停止後・未確認のまま先へ進まないこと**を厚く見る。判断そのものは`release-completion.test.ts`で見る。
 */

type Row = Record<string, unknown> & { id: string };
let runs: Row[] = [];
let fixSeries: Row[] = [];
let recoveries: Row[] = [];
let approvals: Row[] = [];
let candidates: Row[] = [];
let nextId = 1;
let afterUpdateMany: ((data: Record<string, unknown>) => Promise<void>) | null = null;

function matches(row: Row, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([key, value]) => {
    if (key === "OR") return (value as Record<string, unknown>[]).some((clause) => matches(row, clause));
    if (value && typeof value === "object" && !(value instanceof Date) && typeof value !== "bigint") {
      const condition = value as { not?: unknown; lt?: Date; in?: unknown[] };
      if ("in" in condition) return (condition.in ?? []).includes(row[key]);
      if ("not" in condition) return row[key] !== condition.not && !(condition.not !== null && row[key] === null);
      if ("lt" in condition) return row[key] instanceof Date && (row[key] as Date) < (condition.lt as Date);
      if ("gt" in condition) return row[key] instanceof Date && (row[key] as Date) > ((condition as { gt: Date }).gt as Date);
    }
    return row[key] === value;
  });
}

function table(store: () => Row[]) {
  return {
    findUnique: vi.fn(async ({ where }: { where: Record<string, unknown> }) => store().find((row) => matches(row, where)) ?? null),
    findFirst: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
      const found = store().filter((row) => matches(row, where));
      return found[found.length - 1] ?? null;
    }),
    findMany: vi.fn(async ({ where }: { where: Record<string, unknown> }) => store().filter((row) => matches(row, where)).map((row) => ({ ...row }))),
    count: vi.fn(async ({ where }: { where: Record<string, unknown> }) => store().filter((row) => matches(row, where)).length),
    update: vi.fn(async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
      const row = store().find((item) => matches(item, where));
      if (!row) throw new Error("row not found");
      Object.assign(row, data);
      return { ...row };
    }),
    updateMany: vi.fn(async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
      const targets = store().filter((row) => matches(row, where));
      for (const row of targets) Object.assign(row, data);
      await afterUpdateMany?.(data);
      return { count: targets.length };
    }),
  };
}

vi.mock("@/lib/release-production-verification-run", () => ({ isProductionVerifiedForMergeSha: vi.fn(async () => false) }));

vi.mock("@/lib/db", () => {
  const db = {
    releaseCompletionRun: {
      ...table(() => runs),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        if (runs.some((row) => data.activeKey && row.activeKey === data.activeKey)) {
          throw Object.assign(new Error("Unique constraint failed"), { code: "P2002" });
        }
        const now = new Date();
        const row: Row = {
          id: `r${nextId++}`,
          dispatchedSeriesId: null,
          dispatchedAt: null,
          costUsedUsd: 0,
          mergeSha: null,
          mergedByRun: false,
          releaseStartedAt: null,
          releaseRunId: null,
          releaseRunUrl: null,
          completedAt: null,
          deployRecoverySeriesId: null,
          note: null,
          stopReason: null,
          stopDetail: null,
          stoppedByUserId: null,
          stoppedAt: null,
          lastSweepAt: null,
          createdAt: now,
          updatedAt: now,
          ...data,
        };
        runs.push(row);
        return { ...row };
      }),
    },
    releaseFixSeries: table(() => fixSeries),
    deployRecoverySeries: table(() => recoveries),
    releasePublishApproval: table(() => approvals),
    releaseCandidate: table(() => candidates),
    releaseCandidateFinalization: { findMany: vi.fn(async () => []), findFirst: vi.fn(async () => null) },
    sessionUsage: { aggregate: vi.fn(async () => ({ _sum: { costUsd: 0 } })) },
    repository: { findFirst: vi.fn(async () => ({ installation: { installationId: 1 } })) },
    appSetting: { findUnique: vi.fn(async () => null) },
    dispatchJob: { count: (...args: unknown[]) => countDispatchJobs(...args) },
    releaseVerification: { findFirst: (...args: unknown[]) => findReviewRecord(...args) },
    $transaction: async (fn: (tx: unknown) => unknown): Promise<unknown> => fn(db),
  };
  return { db };
});
vi.mock("@/lib/github/app-auth", () => ({ getInstallationToken: vi.fn(async () => "token") }));

const fetchPullRequest = vi.fn();
const mergePullRequest = vi.fn();
vi.mock("@/lib/github/actions-api", () => ({
  fetchPullRequest: (...args: unknown[]) => fetchPullRequest(...args),
  mergePullRequest: (...args: unknown[]) => mergePullRequest(...args),
  fetchWorkflowRunJobs: vi.fn(async () => [{ name: "deploy", conclusion: "failure" }]),
}));
vi.mock("@/lib/github/pull-requests-api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/github/pull-requests-api")>()),
  fetchPullRequest: (...args: unknown[]) => fetchPullRequest(...args),
}));
const fetchMainHeadSha = vi.fn();
const fetchPullRequestCiState = vi.fn();
vi.mock("@/lib/github/release-api", () => ({
  fetchMainHeadSha: (...args: unknown[]) => fetchMainHeadSha(...args),
  fetchPullRequestCiState: (...args: unknown[]) => fetchPullRequestCiState(...args),
}));
const recordDeployLaunchWatch = vi.fn(async () => true);
vi.mock("@/lib/github/deploy-launch-watch", () => ({ recordDeployLaunchWatch: (...args: unknown[]) => recordDeployLaunchWatch(...(args as [])) }));
const createComment = vi.fn(async () => ({}));
const addIssueLabels = vi.fn(async () => []);
const removeIssueLabel = vi.fn(async () => []);
vi.mock("@/lib/github/issues-api", () => ({
  createComment: (...args: unknown[]) => createComment(...(args as [])),
  addIssueLabels: (...args: unknown[]) => addIssueLabels(...(args as [])),
  removeIssueLabel: (...args: unknown[]) => removeIssueLabel(...(args as [])),
}));
const sendReleaseCompletionStopPush = vi.fn(async () => undefined);
vi.mock("@/lib/notifications/release-completion-stop-push", () => ({
  sendReleaseCompletionStopPush: (...args: unknown[]) => sendReleaseCompletionStopPush(...(args as [])),
}));
const countDispatchJobs = vi.fn();
const findReviewRecord = vi.fn();
const rerunReleaseReviewJob = vi.fn();
vi.mock("@/lib/dispatch/release-review-jobs", () => ({ rerunReleaseReviewJob: (...args: unknown[]) => rerunReleaseReviewJob(...args) }));
const enqueueDispatchJob = vi.fn();
vi.mock("@/lib/dispatch/jobs", () => ({ enqueueDispatchJob: (...args: unknown[]) => enqueueDispatchJob(...args) }));

const loadReleaseVerificationSummary = vi.fn();
vi.mock("@/lib/release-verification-load", () => ({
  loadReleaseVerificationSummary: (...args: unknown[]) => loadReleaseVerificationSummary(...args),
}));
const listReleaseVerificationRecords = vi.fn();
vi.mock("@/lib/release-prerequisites-run", () => ({ loadReleasePrerequisiteBlockers: async () => [] }));
vi.mock("@/lib/release-verification", () => ({
  listReleaseVerificationRecords: (...args: unknown[]) => listReleaseVerificationRecords(...args),
}));
const createReleaseFixSeries = vi.fn();
vi.mock("@/lib/release-fix-series-run", () => ({
  createReleaseFixSeries: (...args: unknown[]) => createReleaseFixSeries(...args),
  readReleaseFixStartState: vi.fn(async () => "none"),
}));
const fetchDeployRunsForSha = vi.fn();
const hasVersionVerification = vi.fn();
const startDeployRecoverySeries = vi.fn();
const stopDeployRecoverySeries = vi.fn(async () => null);
vi.mock("@/lib/deploy-recovery-series-run", () => ({
  fetchDeployRunsForSha: (...args: unknown[]) => fetchDeployRunsForSha(...args),
  hasVersionVerification: (...args: unknown[]) => hasVersionVerification(...args),
  startDeployRecoverySeries: (...args: unknown[]) => startDeployRecoverySeries(...args),
  stopDeployRecoverySeries: (...args: unknown[]) => stopDeployRecoverySeries(...(args as [])),
  toDeployRecoverySeriesView: (row: Row) => ({ id: row.id, status: row.status, statusLabel: String(row.status), issueNumber: null, stopMessage: null }),
}));

function section(state: string, findings: unknown[] = []) {
  return { state, reason: null, summary: null, findings };
}
function summary(ai: string, integration: string, findings: unknown[] = []) {
  return { aiReview: section(ai, findings), integration: section(integration), mac: { state: "not_applicable" } };
}
function pull(overrides: Record<string, unknown> = {}) {
  return {
    number: 10,
    state: "open",
    merged: false,
    merge_commit_sha: null,
    mergeable: true,
    labels: [],
    head: { ref: "release-main/v1.2.3", sha: "head1" },
    base: { ref: "main", sha: "base1" },
    ...overrides,
  };
}
const passedRecords = [
  { kind: "integration", state: "passed", baseSha: "base1", headSha: "head1" },
  { kind: "ai_review", state: "passed", baseSha: "base1", headSha: "head1" },
];

const now = new Date("2026-10-12T12:00:00Z");
const later = (minutes: number) => new Date(now.getTime() + minutes * 60 * 1000);

async function start(scope: "until_ready" | "until_production" = "until_production") {
  return startReleaseCompletionRun({ owner: "o", repo: "r", token: "t", userId: "u1", pullRequestNumber: 10, scope, now });
}

beforeEach(() => {
  runs = [];
  fixSeries = [];
  recoveries = [];
  approvals = [];
  candidates = [];
  nextId = 1;
  afterUpdateMany = null;
  vi.clearAllMocks();
  fetchPullRequest.mockResolvedValue(pull());
  loadReleaseVerificationSummary.mockResolvedValue(summary("failed", "passed", [{ title: "認可漏れ" }]));
  listReleaseVerificationRecords.mockResolvedValue(passedRecords);
  fetchMainHeadSha.mockResolvedValue("base1");
  fetchPullRequestCiState.mockResolvedValue({ ciState: "success", mergeable: true });
  enqueueDispatchJob.mockResolvedValue({ ok: true, job: { id: "j1" } });
  mergePullRequest.mockResolvedValue({ sha: "merge1" });
  countDispatchJobs.mockResolvedValue(1);
  findReviewRecord.mockResolvedValue({ findings: null });
  rerunReleaseReviewJob.mockResolvedValue({ ok: true, outcome: "queued", job: { id: "rj" } });
});

describe("startReleaseCompletionRun", () => {
  it("問題の無い候補からは始めない（通常のリリースは人がマージする）", async () => {
    loadReleaseVerificationSummary.mockResolvedValue(summary("passed", "passed"));
    expect(await start()).toEqual({ ok: false, error: "nothing_to_recover" });
    expect(runs).toHaveLength(0);
  });

  it("問題がある候補で開始し、同じリポジトリで2本目は始めない", async () => {
    const first = await start();
    expect(first).toMatchObject({ ok: true, created: true });
    expect(runs[0]).toMatchObject({ scope: "until_production", startedByUserId: "u1", activeKey: "o/r", candidateHeadSha: "head1" });
    // 同じ候補の押し直しは同じ系列を返す
    expect(await start()).toMatchObject({ ok: true, created: false });
    fetchPullRequest.mockResolvedValue(pull({ number: 12 }));
    const other = await startReleaseCompletionRun({ owner: "o", repo: "r", token: "t", userId: "u1", pullRequestNumber: 12, scope: "until_ready", now });
    expect(other).toMatchObject({ ok: false, error: "run_active" });
  });

  it("同じ候補で前の系列が止まっていれば、押し直した時点で修正Issueの確認待ちを外す（#5138）", async () => {
    fixSeries.push({ id: "s1", repositoryFullName: "o/r", releasePrNumber: 10, successorPrNumber: null, status: "issue_created", issueNumber: 100, createdAt: now });
    runs.push({ id: "old", repositoryFullName: "o/r", candidatePrNumber: 10, candidatePrNumbers: [10], status: "needs_attention", activeKey: null, stopReason: "fix_stopped" });
    expect(await start("until_ready")).toMatchObject({ ok: true, created: true });
    expect(removeIssueLabel).toHaveBeenCalledWith("o", "r", 100, "t", "00.check-user");
    expect(removeIssueLabel).toHaveBeenCalledWith("o", "r", 100, "t", "01.check-blocked");
  });

  it("前の系列が止まっていなければ、開始時にラベルへ触れない", async () => {
    fixSeries.push({ id: "s1", repositoryFullName: "o/r", releasePrNumber: 10, successorPrNumber: null, status: "issue_created", issueNumber: 100, createdAt: now });
    await start("until_ready");
    expect(removeIssueLabel).not.toHaveBeenCalled();
  });

  it("画面で見ていたSHAと今の候補が違えば始めない", async () => {
    const result = await startReleaseCompletionRun({
      owner: "o",
      repo: "r",
      token: "t",
      userId: "u1",
      pullRequestNumber: 10,
      headSha: "old",
      scope: "until_production",
      now,
    });
    expect(result).toEqual({ ok: false, error: "release_pr_changed" });
  });
});

describe("全自動の停止との競合（#5687）", () => {
  const startedAt = new Date("2026-10-12T11:00:00Z");
  const guard = { candidateId: "c1", userId: "u1", startedAt };
  const candidate = (over: Record<string, unknown> = {}) => ({ id: "c1", autoPublishUserId: "u1", autoPublishStartedAt: startedAt, autoPublishStoppedAt: null, ...over });
  const startByAutopilot = () => startReleaseCompletionRun({ owner: "o", repo: "r", token: "t", userId: "u1", pullRequestNumber: 10, scope: "until_ready", now, autopilot: guard });

  it("自動公開が続いていれば、巡回は完了系列を作る", async () => {
    candidates.push(candidate());
    expect(await startByAutopilot()).toMatchObject({ ok: true, created: true });
  });

  it("判断の後に停止されていれば、完了系列を作らない", async () => {
    candidates.push(candidate({ autoPublishStoppedAt: now }));
    expect(await startByAutopilot()).toEqual({ ok: false, error: "autopilot_stopped" });
    expect(runs).toHaveLength(0);
  });

  it("停止して再開された後は、停止前の判断で系列を作らない", async () => {
    candidates.push(candidate({ autoPublishStartedAt: now }));
    expect(await startByAutopilot()).toEqual({ ok: false, error: "autopilot_stopped" });
    expect(runs).toHaveLength(0);
  });

  const activeApproval = () => ({
    id: "pa1",
    repositoryFullName: "o/r",
    candidateId: "c1",
    prNumber: 10,
    baseSha: "base1",
    headSha: "head1",
    status: "active",
    activeKey: "c1",
    approvedByUserId: "u1",
    expiresAt: later(60),
    completionRunId: null,
  });

  it("系列を作る前の観測の間に承認が取り消されたら、公開の系列を作らない", async () => {
    approvals.push(activeApproval());
    candidates.push(candidate({ phase: "preparing" }));
    fetchMainHeadSha.mockImplementation(async () => {
      await revokePublishApproval({ repositoryFullName: "o/r", candidateId: "c1", userId: "u1", now });
      return "base1";
    });
    expect(await ensurePublishApprovalRun({ owner: "o", repo: "r", token: "t" }, "pa1", now)).toMatchObject({ ok: false, error: "approval_not_active" });
    expect(runs).toHaveLength(0);
  });

  it("取消が承認を読んだ後に紐付いた系列も止める", async () => {
    approvals.push(activeApproval());
    runs.push({ id: "late", repositoryFullName: "o/r", candidatePrNumber: 10, status: "checking", activeKey: "o/r", mergeSha: null });
    afterUpdateMany = async (data) => {
      if (data.status !== "revoked") return;
      afterUpdateMany = null;
      approvals[0].completionRunId = "late";
    };
    expect(await revokePublishApproval({ repositoryFullName: "o/r", candidateId: "c1", userId: "u1", now })).toEqual({ ok: true });
    expect(runs[0]).toMatchObject({ status: "stopped", activeKey: null, stopReason: "approval_revoked" });
  });
});

describe("runReleaseCompletionSweep", () => {
  it("指摘から修正を起案し、修正Issueを1回だけ起動する", async () => {
    await start();
    createReleaseFixSeries.mockImplementation(async () => {
      fixSeries.push({ id: "s1", repositoryFullName: "o/r", releasePrNumber: 10, successorPrNumber: null, status: "issue_created", issueNumber: 100, createdAt: now });
      return { outcome: "created", series: { issueNumber: 100 } };
    });
    await runReleaseCompletionSweep({ hostName: "subpc", now });
    expect(createReleaseFixSeries).toHaveBeenCalledWith(expect.objectContaining({ sourceKind: "review_finding", findingIndexes: [0], userId: "u1" }));
    await runReleaseCompletionSweep({ hostName: "subpc", now: later(1) });
    await runReleaseCompletionSweep({ hostName: "subpc", now: later(2) });
    expect(enqueueDispatchJob).toHaveBeenCalledTimes(1);
    expect(enqueueDispatchJob).toHaveBeenCalledWith(expect.objectContaining({ issueNumber: 100, hostName: "subpc", requestedByUserId: "u1" }));
    expect(runs[0]).toMatchObject({ status: "fixing", dispatchedSeriesId: "s1" });
  });

  it("修正系列が作り直した後継へ追従し、合格すれば記録したHEADで本番へマージして追跡を始める", async () => {
    await start();
    fixSeries.push({
      id: "s1",
      repositoryFullName: "o/r",
      releasePrNumber: 10,
      successorPrNumber: 11,
      successorHeadSha: "head2",
      successorBaseSha: "base1",
      status: "reverifying",
      issueNumber: 100,
      createdAt: now,
    });
    await runReleaseCompletionSweep({ hostName: "subpc", now });
    expect(runs[0]).toMatchObject({ candidatePrNumber: 11, candidateHeadSha: "head2", status: "checking", candidatePrNumbers: [10, 11] });

    fixSeries[0].status = "ready";
    fetchPullRequest.mockResolvedValue(pull({ number: 11, head: { ref: "release-main/v1.2.3", sha: "head2" } }));
    loadReleaseVerificationSummary.mockResolvedValue(summary("passed", "passed"));
    listReleaseVerificationRecords.mockResolvedValue(passedRecords.map((r) => ({ ...r, headSha: "head2" })));
    await runReleaseCompletionSweep({ hostName: "subpc", now: later(1) });
    expect(mergePullRequest).toHaveBeenCalledTimes(1);
    expect(mergePullRequest).toHaveBeenCalledWith("o", "r", 11, "token", "head2");
    expect(runs[0]).toMatchObject({ status: "releasing", mergeSha: "merge1", mergedByRun: true });
  });

  it("マージ応答にSHAが無くても次の巡回で確定したSHAの起動監視を登録する", async () => {
    await start();
    loadReleaseVerificationSummary.mockResolvedValue(summary("passed", "passed"));
    mergePullRequest.mockResolvedValue({ sha: null });
    await runReleaseCompletionSweep({ hostName: "subpc", now });
    expect(runs[0]).toMatchObject({ status: "merging", mergeSha: null, mergedByRun: true });
    recordDeployLaunchWatch.mockClear();
    fetchPullRequest.mockResolvedValue(pull({ state: "closed", merged: true, merge_commit_sha: "recovered-sha" }));
    await runReleaseCompletionSweep({ hostName: "subpc", now: later(1) });
    expect(runs[0]).toMatchObject({ status: "releasing", mergeSha: "recovered-sha", mergedByRun: true });
    expect(recordDeployLaunchWatch).toHaveBeenCalledWith({ owner: "o", repo: "r", pullRequestNumber: 10, mergeCommitSha: "recovered-sha", token: "token" });
    expect(mergePullRequest).toHaveBeenCalledTimes(1);
  });

  it("本番マージの条件待ちでは待ち理由を記録し、同じ理由の間は待ち始めを動かさない（#4725）", async () => {
    await start();
    loadReleaseVerificationSummary.mockResolvedValue(summary("passed", "passed"));
    fetchPullRequestCiState.mockResolvedValue({ ciState: "pending", mergeable: true });
    await runReleaseCompletionSweep({ hostName: "subpc", now });
    expect(runs[0]).toMatchObject({ status: "merging", waitReason: "ci_pending", waitSince: now });

    await runReleaseCompletionSweep({ hostName: "subpc", now: later(20) });
    expect(runs[0]).toMatchObject({ waitReason: "ci_pending", waitSince: now });
    expect(mergePullRequest).not.toHaveBeenCalled();

    fetchPullRequestCiState.mockResolvedValue({ ciState: "success", mergeable: null });
    fetchPullRequest.mockResolvedValue(pull({ mergeable: null }));
    await runReleaseCompletionSweep({ hostName: "subpc", now: later(21) });
    expect(runs[0]).toMatchObject({ waitReason: "mergeable_unknown", waitSince: later(21) });
  });

  it("チェック通過までの系列は本番へマージせず、人がマージしたら稼働確認まで追跡する", async () => {
    await start("until_ready");
    loadReleaseVerificationSummary.mockResolvedValue(summary("passed", "passed"));
    await runReleaseCompletionSweep({ hostName: "subpc", now });
    expect(runs[0].status).toBe("awaiting_approval");
    expect(mergePullRequest).not.toHaveBeenCalled();

    fetchPullRequest.mockResolvedValue(pull({ state: "closed", merged: true, merge_commit_sha: "merge9" }));
    await runReleaseCompletionSweep({ hostName: "subpc", now: later(1) });
    expect(runs[0]).toMatchObject({ status: "releasing", mergeSha: "merge9", mergedByRun: false });
  });

  it("mainが進んでいたらマージせず、理由を付けて人へ渡す", async () => {
    await start();
    loadReleaseVerificationSummary.mockResolvedValue(summary("passed", "passed"));
    fetchMainHeadSha.mockResolvedValue("base2");
    await runReleaseCompletionSweep({ hostName: "subpc", now });
    expect(mergePullRequest).not.toHaveBeenCalled();
    expect(runs[0]).toMatchObject({ status: "needs_attention", stopReason: "base_changed", activeKey: null });
    expect(createComment).toHaveBeenCalled();
  });

  it("停止した系列は巡回の対象にならず、マージもしない", async () => {
    await start();
    await stopReleaseCompletionRun({ repositoryFullName: "o/r", runId: runs[0].id, userId: "u1", token: "t", now });
    loadReleaseVerificationSummary.mockResolvedValue(summary("passed", "passed"));
    const result = await runReleaseCompletionSweep({ hostName: "subpc", now: later(1) });
    expect(result.scanned).toBe(0);
    expect(mergePullRequest).not.toHaveBeenCalled();
    expect(runs[0]).toMatchObject({ status: "stopped", stoppedByUserId: "u1" });
  });

  it("マージ実行権を取得した直後の停止でも本番マージを行わない", async () => {
    await start();
    loadReleaseVerificationSummary.mockResolvedValue(summary("passed", "passed"));
    afterUpdateMany = async (data) => {
      if (data.status !== "merging") return;
      afterUpdateMany = null;
      await stopReleaseCompletionRun({ repositoryFullName: "o/r", runId: runs[0].id, userId: "u1", token: "t", now });
    };
    await runReleaseCompletionSweep({ hostName: "subpc", now });
    expect(mergePullRequest).not.toHaveBeenCalled();
    expect(runs[0]).toMatchObject({ status: "stopped", activeKey: null });
  });

  it("停止の読み取りの後に巡回が段階を進めても、系列を止める（#5688）", async () => {
    await start("until_ready");
    const { db } = await import("@/lib/db");
    vi.mocked(db.releaseCompletionRun.findFirst).mockImplementationOnce((async () => {
      const read = { ...runs[0] };
      runs[0].status = "fixing";
      return read;
    }) as never);
    const view = await stopReleaseCompletionRun({ repositoryFullName: "o/r", runId: runs[0].id, userId: "u1", token: "t", now });
    expect(view).toMatchObject({ status: "stopped", active: false });
    expect(runs[0]).toMatchObject({ status: "stopped", activeKey: null });
  });

  it("観測の間に止められた系列からは修正Issueを起案しない（#5688）", async () => {
    await start();
    loadReleaseVerificationSummary.mockImplementation(async () => {
      await stopReleaseCompletionRun({ repositoryFullName: "o/r", runId: runs[0].id, userId: "u1", token: "t", now });
      return summary("failed", "passed", [{ title: "認可漏れ" }]);
    });
    await runReleaseCompletionSweep({ hostName: "subpc", now });
    expect(createReleaseFixSeries).not.toHaveBeenCalled();
    expect(runs[0]).toMatchObject({ status: "stopped", activeKey: null });
  });

  describe("指摘0件の全体レビュー未確認で止まったとき（#5130）", () => {
    const unverified = () => ({
      aiReview: { ...section("needs_check"), stage: { kind: "needs_check", items: [] }, unverifiedScope: "本番環境の設定と疎通" },
      integration: section("passed"),
      mac: { state: "not_applicable" },
    });
    const targets = () => createComment.mock.calls.map((call) => (call as unknown[])[2]);

    beforeEach(() => {
      // 修正PRは取り込み済み（系列は後継候補で合格扱いにならず止まった）
      fixSeries.push({ id: "s1", repositoryFullName: "o/r", releasePrNumber: 10, successorPrNumber: null, status: "ready", issueNumber: 100, createdAt: now });
    });

    it("修正Issueに確認待ちを付けず、理由をリリース候補のPRへ残す。合格扱いにはしない", async () => {
      await start();
      loadReleaseVerificationSummary.mockResolvedValue(unverified());
      await runReleaseCompletionSweep({ hostName: "subpc", now });
      expect(runs[0]).toMatchObject({ status: "needs_attention", stopReason: "review_unverified", activeKey: null });
      expect(String(runs[0].stopDetail)).toContain("本番環境の設定と疎通");
      expect(mergePullRequest).not.toHaveBeenCalled();
      expect(createReleaseFixSeries).not.toHaveBeenCalled();
      expect(addIssueLabels).not.toHaveBeenCalled();
      expect(targets()).toEqual([10]);
      expect(sendReleaseCompletionStopPush).toHaveBeenCalledTimes(1);
      // 止まった系列は巡回の対象外。2回目で札もコメントも重ねない
      await runReleaseCompletionSweep({ hostName: "subpc", now: later(1) });
      expect(addIssueLabels).not.toHaveBeenCalled();
      expect(targets()).toEqual([10]);
    });

    it("別理由の停止（mainが進んだ）も、修正Issueへ確認待ちを付けず候補のPRへ残してPushを鳴らす（#5325）", async () => {
      await start();
      loadReleaseVerificationSummary.mockResolvedValue(summary("passed", "passed"));
      fetchMainHeadSha.mockResolvedValue("base2");
      await runReleaseCompletionSweep({ hostName: "subpc", now });
      expect(runs[0]).toMatchObject({ stopReason: "base_changed" });
      expect(addIssueLabels).not.toHaveBeenCalled();
      expect(targets()).toEqual([10]);
      expect(((createComment.mock.calls[0] as unknown[])[4] as { body: string }).body).toContain("直近の修正Issue: #100");
      expect(sendReleaseCompletionStopPush).toHaveBeenCalledTimes(1);
      expect((sendReleaseCompletionStopPush.mock.calls[0] as unknown[])[0]).toMatchObject({ repositoryFullName: "o/r", pullRequestNumber: 10, publish: false });
      // 止まった系列は巡回の対象外。2回目で鳴らし直さない
      await runReleaseCompletionSweep({ hostName: "subpc", now: later(1) });
      expect(sendReleaseCompletionStopPush).toHaveBeenCalledTimes(1);
    });
  });

  it("全体レビューの実行障害は同じ対象で1回だけ自動で再実行し、2回目も失敗したら止める（#5311）", async () => {
    await start();
    loadReleaseVerificationSummary.mockResolvedValue(summary("failed", "passed"));
    await runReleaseCompletionSweep({ hostName: "subpc", now });
    expect(rerunReleaseReviewJob).toHaveBeenCalledWith(
      { repoFullName: "o/r", prNumber: 10, baseSha: "base1", headSha: "head1" },
      expect.any(Date),
      { recordNoHost: false, autoRerun: { requestedAt: expect.any(String) } },
    );
    expect(createReleaseFixSeries).not.toHaveBeenCalled();
    expect(runs[0]).toMatchObject({ status: "checking", activeKey: "o/r" });

    // 再実行の印が記録に残った後も失敗なら、従来どおり実行障害として人へ渡す
    countDispatchJobs.mockResolvedValue(2);
    findReviewRecord.mockResolvedValue({ findings: { autoRerun: { requestedAt: now.toISOString() } } });
    rerunReleaseReviewJob.mockClear();
    await runReleaseCompletionSweep({ hostName: "subpc", now: later(1) });
    expect(rerunReleaseReviewJob).not.toHaveBeenCalled();
    expect(runs[0]).toMatchObject({ status: "needs_attention", stopReason: "execution_failure", activeKey: null });
  });

  it("残りバッチの続き（#5702）で同じ対象のジョブが増えていても、自動再実行は1回使える（#5707）", async () => {
    await start();
    loadReleaseVerificationSummary.mockResolvedValue(summary("failed", "passed"));
    // 最初の実行と続き3回。続きの印はあるが、自動再実行の印は無い
    countDispatchJobs.mockResolvedValue(4);
    findReviewRecord.mockResolvedValue({
      findings: { continuation: { count: 3, pendingBatches: 2, host: "subpc", requestedAt: now.toISOString() } },
    });
    await runReleaseCompletionSweep({ hostName: "subpc", now });
    expect(rerunReleaseReviewJob).toHaveBeenCalledTimes(1);
    expect(runs[0]).toMatchObject({ status: "checking" });
  });

  it("印が失われても、同じ対象のジョブが安全上限を超えたら自動再実行しない（#5707）", async () => {
    await start();
    loadReleaseVerificationSummary.mockResolvedValue(summary("failed", "passed"));
    countDispatchJobs.mockResolvedValue(13);
    await runReleaseCompletionSweep({ hostName: "subpc", now });
    expect(rerunReleaseReviewJob).not.toHaveBeenCalled();
    expect(runs[0]).toMatchObject({ status: "needs_attention", stopReason: "execution_failure" });
  });

  it("全体レビューの再実行を積めなければ、実行障害として止める（#5311）", async () => {
    await start();
    loadReleaseVerificationSummary.mockResolvedValue(summary("failed", "passed"));
    rerunReleaseReviewJob.mockResolvedValue({ ok: false, rejection: "no_host", message: "x" });
    await runReleaseCompletionSweep({ hostName: "subpc", now });
    expect(runs[0]).toMatchObject({ status: "needs_attention", stopReason: "execution_failure" });
  });

  it("未導入リポジトリの統合検証失敗は設定不足として止め、修正を起案しない", async () => {
    await start();
    loadReleaseVerificationSummary.mockResolvedValue(summary("passed", "failed"));
    await runReleaseCompletionSweep({ hostName: "subpc", now });
    expect(createReleaseFixSeries).not.toHaveBeenCalled();
    expect(enqueueDispatchJob).not.toHaveBeenCalled();
    expect(runs[0]).toMatchObject({ status: "needs_attention", stopReason: "setup_missing", activeKey: null });
  });

  it("deployの成功と稼働版の一致で完了。成功でも稼働版を確かめられなければ完了にしない", async () => {
    await start();
    Object.assign(runs[0], { status: "releasing", mergeSha: "merge1", releaseStartedAt: now });
    const success = { id: 5, htmlUrl: "u5", createdAt: now.toISOString(), headSha: "merge1", status: "completed", conclusion: "success", attempt: 1 };
    fetchDeployRunsForSha.mockResolvedValue([success]);
    hasVersionVerification.mockResolvedValue(false);
    await runReleaseCompletionSweep({ hostName: "subpc", now: later(1) });
    expect(runs[0].status).toBe("verifying");
    hasVersionVerification.mockResolvedValue(true);
    await runReleaseCompletionSweep({ hostName: "subpc", now: later(2) });
    expect(runs[0]).toMatchObject({ status: "completed", activeKey: null });
  });

  describe("完了時の確認待ちラベルの除去（#4747）", () => {
    const success = { id: 5, htmlUrl: "u5", createdAt: now.toISOString(), headSha: "merge1", status: "completed", conclusion: "success", attempt: 1 };
    function seedReleasing() {
      fixSeries.push({ id: "s1", repositoryFullName: "o/r", releasePrNumber: 10, successorPrNumber: null, status: "issue_created", issueNumber: 100, createdAt: now });
      Object.assign(runs[0], { status: "releasing", mergeSha: "merge1", releaseStartedAt: now });
      fetchDeployRunsForSha.mockResolvedValue([success]);
      hasVersionVerification.mockResolvedValue(true);
    }

    it("同じ候補で以前に止まった系列があれば、完了時に修正Issueから2つのラベルを外す", async () => {
      await start();
      seedReleasing();
      runs.push({ ...runs[0], id: "old", status: "needs_attention", activeKey: null, stopReason: "approval_invalidated" });
      await runReleaseCompletionSweep({ hostName: "subpc", now: later(1) });
      expect(runs[0].status).toBe("completed");
      expect(removeIssueLabel).toHaveBeenCalledTimes(2);
      expect(removeIssueLabel).toHaveBeenCalledWith("o", "r", 100, "token", "00.check-user");
      expect(removeIssueLabel).toHaveBeenCalledWith("o", "r", 100, "token", "01.check-blocked");
    });

    it("止まらずに完了した系列はラベルに触れない", async () => {
      await start();
      seedReleasing();
      await runReleaseCompletionSweep({ hostName: "subpc", now: later(1) });
      expect(runs[0].status).toBe("completed");
      expect(removeIssueLabel).not.toHaveBeenCalled();
    });
  });

  it("deployが再実行も失敗したら、同じ系列のまま本番復旧へ引き継ぎ、その復旧で完了する", async () => {
    await start();
    Object.assign(runs[0], { status: "releasing", mergeSha: "merge1", releaseStartedAt: now });
    fetchDeployRunsForSha.mockResolvedValue([
      { id: 6, htmlUrl: "u6", createdAt: now.toISOString(), headSha: "merge1", status: "completed", conclusion: "failure", attempt: 2 },
    ]);
    startDeployRecoverySeries.mockImplementation(async () => {
      recoveries.push({ id: "d1", status: "starting" });
      return { ok: true, created: true, series: { id: "d1" } };
    });
    await runReleaseCompletionSweep({ hostName: "subpc", now: later(1) });
    expect(startDeployRecoverySeries).toHaveBeenCalledWith(expect.objectContaining({ runId: 6, userId: "u1", scope: "fix_until_main" }));
    expect(runs[0]).toMatchObject({ status: "deploy_recovery", deployRecoverySeriesId: "d1" });

    Object.assign(recoveries[0], { status: "recovered", recoveredAt: later(30), releaseRunUrl: "u7" });
    await runReleaseCompletionSweep({ hostName: "subpc", now: later(31) });
    expect(runs[0]).toMatchObject({ status: "completed", activeKey: null });
  });
});

describe("公開承認（#4666）から始めた系列", () => {
  function seedApprovalRun(approvalOverrides: Record<string, unknown> = {}) {
    candidates.push({ id: "c1", phase: "awaiting_approval" });
    approvals.push({
      id: "pa1",
      candidateId: "c1",
      repositoryFullName: "o/r",
      status: "active",
      activeKey: "c1",
      baseSha: "base1",
      headSha: "head1",
      expiresAt: later(600),
      completionRunId: "r1",
      ...approvalOverrides,
    });
    runs.push({
      id: "r1",
      repositoryFullName: "o/r",
      originPrNumber: 10,
      originHeadSha: "head1",
      scope: "until_production",
      startedByUserId: "u1",
      expiresAt: later(600),
      status: "checking",
      activeKey: "o/r",
      candidatePrNumber: 10,
      candidateHeadSha: "head1",
      candidateBaseSha: "base1",
      candidatePrNumbers: [10],
      dispatchedSeriesId: null,
      dispatchedAt: null,
      costLimitUsd: 30,
      costUsedUsd: 0,
      mergeSha: null,
      mergedByRun: false,
      releaseStartedAt: null,
      releaseRunId: null,
      releaseRunUrl: null,
      deployRecoverySeriesId: null,
      publishApprovalId: "pa1",
      note: null,
      stopReason: null,
      stopDetail: null,
      stoppedAt: null,
      lastSweepAt: null,
      completedAt: null,
      createdAt: now,
      updatedAt: now,
    });
    loadReleaseVerificationSummary.mockResolvedValue(summary("passed", "passed"));
  }

  it("最終検証に合格したら、追加の承認なしで1回だけマージし、承認を消費済みにする", async () => {
    seedApprovalRun();
    await runReleaseCompletionSweep({ hostName: "subpc", now });
    expect(mergePullRequest).toHaveBeenCalledWith("o", "r", 10, "token", "head1");
    expect(approvals[0]).toMatchObject({ status: "consumed", activeKey: null, mergeSha: "merge1" });
    expect(runs[0]).toMatchObject({ status: "releasing", mergeSha: "merge1", mergedByRun: true });
    // 次の巡回は本番反映の追跡だけで、マージを重ねない
    await runReleaseCompletionSweep({ hostName: "subpc", now: later(1) });
    expect(mergePullRequest).toHaveBeenCalledTimes(1);
    // 修正Issueの起案はしない
    expect(createReleaseFixSeries).not.toHaveBeenCalled();
  });

  it("取り消した承認からは、遅れて届いた巡回でもマージしない", async () => {
    seedApprovalRun({ status: "revoked", activeKey: null });
    await runReleaseCompletionSweep({ hostName: "subpc", now });
    expect(mergePullRequest).not.toHaveBeenCalled();
    expect(runs[0]).toMatchObject({ status: "needs_attention", stopReason: "approval_revoked", activeKey: null });
  });

  it("マージの直前に取消と競合したら（承認を確保できなければ）マージしない", async () => {
    seedApprovalRun();
    // 系列が`merging`を確保した直後に、利用者が取り消した
    afterUpdateMany = async (data) => {
      if (data.status === "merging" && !("mergeSha" in data)) {
        const approval = approvals[0];
        if (approval.status === "active") Object.assign(approval, { status: "revoked", activeKey: null });
      }
    };
    await runReleaseCompletionSweep({ hostName: "subpc", now });
    expect(mergePullRequest).not.toHaveBeenCalled();
    expect(runs[0]).toMatchObject({ status: "needs_attention", stopReason: "approval_invalidated" });
  });

  it("承認した後にmainが進んだら、失効理由を残して止め、マージしない", async () => {
    seedApprovalRun();
    fetchMainHeadSha.mockResolvedValue("base2");
    await runReleaseCompletionSweep({ hostName: "subpc", now });
    expect(mergePullRequest).not.toHaveBeenCalled();
    expect(approvals[0]).toMatchObject({ status: "invalidated", invalidReason: "main_advanced", activeKey: null });
    expect(runs[0]).toMatchObject({ status: "needs_attention", stopReason: "approval_invalidated" });
    expect(String(runs[0].stopDetail)).toContain("mainが進みました");
  });

  it("マージに失敗しても承認は保ち（同じ承認で再開できる）、二重にマージしない", async () => {
    seedApprovalRun();
    mergePullRequest.mockRejectedValueOnce(new Error("Required status check is expected"));
    await runReleaseCompletionSweep({ hostName: "subpc", now });
    expect(approvals[0]).toMatchObject({ status: "active" });
    expect(runs[0]).toMatchObject({ status: "needs_attention", stopReason: "merge_failed" });
    await runReleaseCompletionSweep({ hostName: "subpc", now: later(1) });
    expect(mergePullRequest).toHaveBeenCalledTimes(1);
  });

  it("系列を止めたら、紐づく承認も取り消す", async () => {
    seedApprovalRun();
    await stopReleaseCompletionRun({ repositoryFullName: "o/r", runId: "r1", userId: "u1", token: "t", now });
    expect(approvals[0]).toMatchObject({ status: "revoked", activeKey: null });
  });
});
