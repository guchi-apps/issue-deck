import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findMany: vi.fn(),
  findUnique: vi.fn(),
  job: vi.fn(),
  reservation: vi.fn(),
  cached: vi.fn(),
  fetchIssue: vi.fn(),
  updateIssue: vi.fn(),
  addLabels: vi.fn(),
  enqueue: vi.fn(),
  record: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  db: {
    publication: { findMany: mocks.findMany, findUnique: mocks.findUnique },
    dispatchJob: { findFirst: mocks.job },
    nightlyRunEntry: { findFirst: mocks.reservation },
    issue: { findFirst: mocks.cached },
  },
}));
vi.mock("@/lib/github/issues-api", () => ({
  fetchIssue: mocks.fetchIssue,
  updateIssue: mocks.updateIssue,
  addIssueLabels: mocks.addLabels,
}));
vi.mock("@/lib/github/project-status-dispatch", () => ({ LOCAL_LABEL_NAME: "11.local" }));
vi.mock("@/lib/publish-flow/fix", () => ({
  loadFixContext: async () => ({ owner: "o", repo: "r", token: "t" }),
  recordPublicationEvent: mocks.record,
}));
vi.mock("@/lib/publish-flow/tasks", () => ({ POST_RELEASE_TITLE_PREFIX: "公開後に対応すること" }));
vi.mock("@/lib/release-fix-dispatch", () => ({ enqueueFixImplementation: mocks.enqueue }));

import { launchPostReleaseTasks } from "./post-release-launch";

const task = (issueNumber: number, title = "公開後に対応すること（release/5）", kind = "post_release") => ({ issueNumber, title, kind });
const publication = (over: Record<string, unknown> = {}) => ({
  id: "p1",
  repositoryFullName: "o/r",
  startedByUserId: "u1",
  originPublicationId: null,
  tasks: [task(10)],
  ...over,
});
const run = () => launchPostReleaseTasks({ hostName: "subpc" });

beforeEach(() => {
  vi.resetAllMocks();
  mocks.findMany.mockResolvedValue([publication()]);
  mocks.job.mockResolvedValue(null);
  mocks.reservation.mockResolvedValue(null);
  mocks.cached.mockResolvedValue({ state: "OPEN", projectStatus: null, labels: [] });
  mocks.fetchIssue.mockResolvedValue({ state: "open", body: "本文", labels: [] });
  mocks.enqueue.mockResolvedValue({ ok: true });
  mocks.addLabels.mockResolvedValue(undefined);
});

describe("launchPostReleaseTasks", () => {
  it("未着手のIssueへ進め方を足してから起動し、11.localと履歴を付ける", async () => {
    expect(await run()).toBe(1);
    expect(mocks.updateIssue.mock.calls[0][4].body).toContain("issue-deck:post-release-guide");
    expect(mocks.updateIssue.mock.invocationCallOrder[0]).toBeLessThan(mocks.enqueue.mock.invocationCallOrder[0]);
    expect(mocks.enqueue).toHaveBeenCalledWith({ repositoryFullName: "o/r", issueNumber: 10, createdByUserId: "u1" }, "subpc");
    expect(mocks.addLabels).toHaveBeenCalledWith("o", "r", 10, "t", ["11.local"]);
    expect(mocks.record).toHaveBeenCalledWith("p1", "post_release_launched", expect.stringContaining("#10"));
  });

  it.each([
    ["起動ジョブがある", () => mocks.job.mockResolvedValue({ id: "j" })],
    ["予約がある", () => mocks.reservation.mockResolvedValue({ id: "n" })],
    ["未同期", () => mocks.cached.mockResolvedValue(null)],
    ["着手済み", () => mocks.cached.mockResolvedValue({ state: "OPEN", projectStatus: "Implementation", labels: [] })],
    ["closed", () => mocks.cached.mockResolvedValue({ state: "CLOSED", projectStatus: null, labels: [] })],
    ["手元で対応中", () => mocks.fetchIssue.mockResolvedValue({ state: "open", body: "", labels: [{ name: "11.local" }] })],
    ["確認待ち", () => mocks.cached.mockResolvedValue({ state: "OPEN", projectStatus: null, labels: [{ name: "00.check-user" }] })],
    ["別の題", () => mocks.findMany.mockResolvedValue([publication({ tasks: [task(10, "公開から外した変更を直す")] })])],
    ["手作業", () => mocks.findMany.mockResolvedValue([publication({ tasks: [task(10, "公開後に対応すること", "manual")] })])],
  ])("%sなら起動しない", async (_, arrange) => {
    arrange();
    expect(await run()).toBe(0);
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });

  it("引き継ぎ元の公開の分も起動する", async () => {
    mocks.findMany.mockResolvedValue([publication({ id: "p2", tasks: [], originPublicationId: "p1" })]);
    mocks.findUnique.mockResolvedValue(publication());
    expect(await run()).toBe(1);
    expect(mocks.record).toHaveBeenCalledWith("p2", "post_release_launched", expect.any(String));
  });

  it("積めなければラベルも履歴も付けない（次の巡回でやり直す）", async () => {
    mocks.enqueue.mockResolvedValue({ ok: false, rejection: "host_offline" });
    expect(await run()).toBe(0);
    expect(mocks.addLabels).not.toHaveBeenCalled();
    expect(mocks.record).not.toHaveBeenCalled();
  });

  it("進め方が入っている本文は書き換えない", async () => {
    mocks.fetchIssue.mockResolvedValue({ state: "open", body: "<!-- issue-deck:post-release-guide -->", labels: [] });
    expect(await run()).toBe(1);
    expect(mocks.updateIssue).not.toHaveBeenCalled();
  });
});
