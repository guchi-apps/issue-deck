import { beforeEach, describe, expect, it, vi } from "vitest";

const jobFindUnique = vi.fn();
const jobCreate = vi.fn();
const hostFindMany = vi.fn();
const repositoryFindFirst = vi.fn();
const snapshotDeleteMany = vi.fn((args: unknown) => ({ op: "delete", args }));
const snapshotCreateMany = vi.fn((args: unknown) => ({ op: "create", args }));
const transaction = vi.fn(async (ops: unknown[]) => ops);
const fetchRepositoryTree = vi.fn();
const fetchBranchHeadSha = vi.fn();
const notifyDispatchHostWake = vi.fn();

vi.mock("@/lib/db", () => ({
  db: {
    dispatchJob: {
      get findUnique() {
        return jobFindUnique;
      },
      get create() {
        return jobCreate;
      },
    },
    dispatchHost: {
      get findMany() {
        return hostFindMany;
      },
    },
    repository: {
      get findFirst() {
        return repositoryFindFirst;
      },
    },
    iosWidgetSnapshot: {
      get deleteMany() {
        return snapshotDeleteMany;
      },
      get createMany() {
        return snapshotCreateMany;
      },
    },
    get $transaction() {
      return transaction;
    },
  },
}));

vi.mock("@/lib/github/app-auth", () => ({ getInstallationToken: vi.fn(async () => "token") }));
vi.mock("@/lib/dispatch/wake-notify", () => ({
  get notifyDispatchHostWake() {
    return notifyDispatchHostWake;
  },
}));
vi.mock("@/lib/ios-extension-sources", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ios-extension-sources")>()),
  get fetchRepositoryTree() {
    return fetchRepositoryTree;
  },
  get fetchBranchHeadSha() {
    return fetchBranchHeadSha;
  },
}));

const { enqueueIosWidgetSnapshot, saveIosWidgetSnapshotUpload } = await import("@/lib/ios-widget-snapshot-jobs");

const SHA = "a".repeat(40);
const WIDGET_PATH = "ios/UsageWidget/UsageWidget.swift";

function png(width: number, height: number): string {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return Buffer.from(bytes).toString("base64");
}

const manifest = {
  version: 1,
  snapshots: [
    { path: WIDGET_PATH, widget: "SubscriptionUsageWidget", surface: "systemSmall", file: "s.png", width: 474, height: 474 },
    { path: "ios/Missing/Gone.swift", widget: "GoneWidget", surface: "systemSmall", file: "g.png", width: 474, height: 474 },
  ],
};

beforeEach(() => {
  vi.clearAllMocks();
  jobFindUnique.mockResolvedValue({
    id: "job1abcdefgh",
    kind: "IOS_WIDGET_SNAPSHOT",
    status: "RUNNING",
    claimedByHost: "subpc",
    headSha: SHA,
    repositoryFullName: "guchi-apps/issue-deck",
  });
  repositoryFindFirst.mockResolvedValue({ id: "repo1", fullName: "guchi-apps/issue-deck", installation: { installationId: 1 } });
  fetchRepositoryTree.mockResolvedValue({
    tree: [
      { path: WIDGET_PATH, type: "blob", sha: "1" },
      { path: "ios/UsageWidget/UsageWidgetViews.swift", type: "blob", sha: "2" },
      { path: "ios/Missing/Gone.swift", type: "blob", sha: "3" },
    ],
  });
});

const upload = (overrides: Record<string, unknown> = {}) =>
  saveIosWidgetSnapshotUpload({
    jobId: "job1abcdefgh",
    host: "subpc",
    commitSha: SHA,
    manifest,
    images: { "s.png": png(474, 474), "g.png": "bm90IGEgcG5n" },
    ...overrides,
  });

describe("saveIosWidgetSnapshotUpload", () => {
  it("PNGとして読めた画像だけを、リポジトリぶん丸ごと置き換えて保存する", async () => {
    const result = await upload();
    expect(result).toEqual({ ok: true, saved: 1, skipped: 1 });
    expect(snapshotDeleteMany).toHaveBeenCalledWith({ where: { repositoryId: "repo1" } });
    const rows = (snapshotCreateMany.mock.calls[0][0] as { data: Record<string, unknown>[] }).data;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ repositoryId: "repo1", surface: "systemSmall", width: 474, height: 474, commitSha: SHA, jobId: "job1abcdefgh" });
    expect(rows[0].featureHash).toMatch(/^[0-9a-f]{64}$/);
    expect(rows[0].sourceHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("ジョブを取ったホスト以外・終わったジョブ・指定と違うコミットからの送信は受け付けない", async () => {
    expect(await upload({ host: "other" })).toMatchObject({ ok: false, error: "job_not_active" });
    expect(await upload({ commitSha: "b".repeat(40) })).toMatchObject({ ok: false, error: "commit_mismatch" });
    jobFindUnique.mockResolvedValueOnce({ id: "x", kind: "IOS_WIDGET_SNAPSHOT", status: "SUCCEEDED", claimedByHost: "subpc", headSha: SHA });
    expect(await upload()).toMatchObject({ ok: false, error: "job_not_active" });
    jobFindUnique.mockResolvedValueOnce({ id: "x", kind: "LAUNCH" });
    expect(await upload()).toMatchObject({ ok: false, error: "not_found" });
    expect(transaction).not.toHaveBeenCalled();
  });

  it("ツリーに無いパスの画像は保存せず、1枚も残らなければ置き換えない", async () => {
    fetchRepositoryTree.mockResolvedValueOnce({ tree: [] });
    expect(await upload()).toMatchObject({ ok: false, error: "no_images" });
    expect(transaction).not.toHaveBeenCalled();
  });
});

describe("enqueueIosWidgetSnapshot", () => {
  const repository = { id: "repo1", fullName: "guchi-apps/issue-deck", defaultBranch: "develop", installation: { installationId: 1 } };
  const now = new Date("2026-12-06T10:00:00Z");

  it("対応ホストへ、既定ブランチの先頭コミットを固定して積む", async () => {
    hostFindMany.mockResolvedValue([
      { name: "old", iosWidgetSnapshotCapable: true, lastSeenAt: new Date(now.getTime() - 60 * 60_000), priority: 0 },
      { name: "macmini", iosWidgetSnapshotCapable: true, lastSeenAt: now, priority: 1 },
      { name: "subpc", iosWidgetSnapshotCapable: null, lastSeenAt: now, priority: 0 },
    ]);
    fetchBranchHeadSha.mockResolvedValue(SHA);
    const result = await enqueueIosWidgetSnapshot({ repository, requestedByUserId: "u1", now });
    expect(result).toEqual({ ok: true, run: { status: "queued", message: null, finishedAt: null } });
    expect(jobCreate.mock.calls[0][0].data).toMatchObject({
      kind: "IOS_WIDGET_SNAPSHOT",
      targetHost: "macmini",
      headSha: SHA,
      issueNumber: 0,
      activeKey: "ios_widget_snapshot:guchi-apps/issue-deck",
    });
    expect(notifyDispatchHostWake).toHaveBeenCalledWith("macmini");
  });

  it("対応ホストがオンラインでなければ積まない", async () => {
    hostFindMany.mockResolvedValue([{ name: "subpc", iosWidgetSnapshotCapable: false, lastSeenAt: now, priority: 0 }]);
    expect(await enqueueIosWidgetSnapshot({ repository, requestedByUserId: "u1", now })).toMatchObject({ ok: false, error: "host_unavailable" });
    expect(jobCreate).not.toHaveBeenCalled();
  });

  it("実行中のものがあれば重ねて積まない", async () => {
    hostFindMany.mockResolvedValue([{ name: "subpc", iosWidgetSnapshotCapable: true, lastSeenAt: now, priority: 0 }]);
    fetchBranchHeadSha.mockResolvedValue(SHA);
    jobCreate.mockRejectedValueOnce(Object.assign(new Error("dup"), { code: "P2002" }));
    expect(await enqueueIosWidgetSnapshot({ repository, requestedByUserId: "u1", now })).toMatchObject({ ok: false, error: "already_queued" });
  });
});
