import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
  const many = () => vi.fn(async (): Promise<unknown[]> => []);
  return {
    db: {
      appSetting: {
        updateMany: vi.fn(async () => ({ count: 1 })),
        upsert: vi.fn(async () => ({})),
        findUnique: vi.fn(async () => ({ manualStepAutoStartEnabled: true })),
      },
      dispatchHost: { findMany: many() },
      issue: { findMany: many() },
      manualStepAutoStart: {
        findMany: many(),
        updateMany: vi.fn(async () => ({ count: 1 })),
        upsert: vi.fn(async (args: { create: object }) => ({ id: "r1", attempts: 0, status: "PENDING", ...args.create })),
        delete: vi.fn(async () => ({})),
      },
      dispatchSession: { findMany: many(), findFirst: vi.fn(async () => null) },
      manualStepCommandApproval: { findMany: many() },
      sessionQuestionRequest: { findMany: many() },
      sessionPlanRequest: { findMany: many() },
      sessionDependencyWait: { findMany: many() },
      dispatchJob: {
        findMany: many(),
        findFirst: vi.fn(async (): Promise<unknown> => null),
        findUnique: vi.fn(async (): Promise<unknown> => null),
      },
      snoozedItem: { findMany: many() },
      manualStepRun: { findFirst: vi.fn(async () => null) },
    },
    enqueue: vi.fn(async () => ({ ok: true, job: { id: "job-1" } })),
    pause: vi.fn(async (): Promise<unknown> => ({ claude: null, codex: null })),
  };
});
vi.mock("@/lib/db", () => ({ db: h.db }));
vi.mock("@/lib/dispatch/jobs", () => ({
  enqueueManualStepSessionJob: h.enqueue,
  readAgentDispatchPauseState: h.pause,
}));

import { sweepManualStepAutoStart } from "@/lib/manual-step-auto-start-run";

const NOW = new Date("2026-12-31T12:00:00.000Z");
const row = (number: number, overrides: object = {}) => ({
  githubIssueId: BigInt(number),
  number,
  title: "[手作業] 見本",
  body: "",
  state: "OPEN",
  authorLogin: "sample",
  authorAssociation: "OWNER",
  commentCount: 0,
  htmlUrl: "https://example.com",
  githubCreatedAt: new Date(NOW.getTime() - (100 - number) * 60_000),
  githubUpdatedAt: NOW,
  labels: [{ name: "71.manual-step", color: "", description: null }],
  repository: { fullName: "example/sample", private: false, archived: false },
  ...overrides,
});
const record = (overrides: object = {}) => ({
  id: "r1",
  repositoryFullName: "example/sample",
  issueNumber: 10,
  status: "STARTING",
  attempts: 0,
  jobId: "job-1",
  updatedAt: new Date(NOW.getTime() - 3_600_000),
  ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  h.db.appSetting.updateMany.mockResolvedValue({ count: 1 });
  h.db.dispatchHost.findMany.mockResolvedValue([{ name: "samplehost", lastSeenAt: NOW, priority: 1 }]);
  h.db.issue.findMany.mockResolvedValue([row(11), row(10)]);
  h.db.manualStepAutoStart.findMany.mockResolvedValue([]);
  h.db.dispatchSession.findMany.mockResolvedValue([]);
  h.db.dispatchJob.findFirst.mockResolvedValue(null);
  h.db.dispatchJob.findUnique.mockResolvedValue(null);
  h.pause.mockResolvedValue({ claude: null, codex: null });
});

describe("sweepManualStepAutoStart（#6678）", () => {
  it("古いものから1件だけ、Claude Codeで起動する", async () => {
    expect((await sweepManualStepAutoStart(NOW)).started).toBe("example/sample#10");
    expect(h.enqueue).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ issueNumber: 10, hostName: "samplehost", requestedByUserId: null }),
    );
  });

  it("OFF・間隔の途中・対応ホスト無しなら起動しない", async () => {
    h.db.appSetting.updateMany.mockResolvedValueOnce({ count: 0 });
    await sweepManualStepAutoStart(NOW);
    h.db.dispatchHost.findMany.mockResolvedValueOnce([]);
    await sweepManualStepAutoStart(NOW);
    expect(h.enqueue).not.toHaveBeenCalled();
    expect(h.db.dispatchHost.findMany).toHaveBeenCalledWith({
      where: { manualStepSessionCapable: true, manualStepApprovalCapable: true },
    });
  });

  it("信頼できない起票者のものは起動しない", async () => {
    h.db.issue.findMany.mockResolvedValue([row(10, { authorLogin: "stranger", authorAssociation: "NONE" })]);
    expect((await sweepManualStepAutoStart(NOW)).started).toBeNull();
    expect(h.enqueue).not.toHaveBeenCalled();
  });

  it("一括停止・利用枠切れの間は起動せず、失敗にも数えない", async () => {
    h.pause.mockResolvedValue({ claude: "usage_limit", codex: null });
    expect((await sweepManualStepAutoStart(NOW)).started).toBeNull();
    expect(h.enqueue).not.toHaveBeenCalled();
    expect(h.db.manualStepAutoStart.upsert).not.toHaveBeenCalledWith(
      expect.objectContaining({ update: expect.objectContaining({ attempts: expect.anything() }) }),
    );
  });

  it("別の手作業を進めている間は起動しない", async () => {
    h.db.dispatchSession.findMany.mockResolvedValue([
      { repositoryFullName: "example/sample", issueNumber: 11, activity: "WORKING", lastReportedAt: NOW },
    ]);
    expect((await sweepManualStepAutoStart(NOW)).reason).toBe("別の手作業を進めている");
  });

  it("一度起動したことのあるものは、起こし直さない", async () => {
    h.db.issue.findMany.mockResolvedValue([row(10)]);
    h.db.dispatchJob.findFirst.mockResolvedValue({ id: "old" });
    expect((await sweepManualStepAutoStart(NOW)).started).toBeNull();
    expect(h.db.manualStepAutoStart.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ update: expect.objectContaining({ status: "STARTED" }) }),
    );
  });

  it.each([
    ["失敗", { status: "FAILED", claimedAt: NOW, message: "x" }, 0, { status: "PENDING", attempts: 1 }],
    ["3回目の失敗", { status: "FAILED", claimedAt: NOW, message: "x" }, 2, { status: "GAVE_UP", attempts: 3 }],
    ["受け取られないままの期限切れ", { status: "TIMEOUT", claimedAt: null }, 2, { status: "PENDING" }],
    ["取り消し", { status: "CANCELED", claimedAt: null }, 0, { status: "GAVE_UP" }],
    ["成功", { status: "SUCCEEDED", claimedAt: NOW }, 0, { status: "STARTED" }],
  ])("起動ジョブの結果（%s）を記録へ反映する", async (_name, job, attempts, expected) => {
    h.db.issue.findMany.mockResolvedValue([]);
    h.db.manualStepAutoStart.findMany.mockResolvedValue([record({ attempts })]);
    h.db.dispatchJob.findUnique.mockResolvedValue({ activeKey: null, ...job });
    await sweepManualStepAutoStart(NOW);
    expect(h.db.manualStepAutoStart.updateMany).toHaveBeenCalledWith({
      where: { id: "r1", status: "STARTING" },
      data: expect.objectContaining(expected),
    });
  });
});
