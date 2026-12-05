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
  event: vi.fn(),
  comment: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  db: {
    publication: { findMany: mocks.findMany, findUnique: mocks.findUnique },
    dispatchJob: { findFirst: mocks.job },
    nightlyRunEntry: { findFirst: mocks.reservation },
    issue: { findFirst: mocks.cached },
    publicationEvent: { findFirst: mocks.event },
  },
}));
vi.mock("@/lib/github/issues-api", () => ({
  fetchIssue: mocks.fetchIssue,
  updateIssue: mocks.updateIssue,
  addIssueLabels: mocks.addLabels,
  createComment: mocks.comment,
}));
vi.mock("@/lib/github/project-status-dispatch", () => ({ LOCAL_LABEL_NAME: "11.local" }));
vi.mock("@/lib/publish-flow/fix", () => ({
  loadFixContext: async () => ({ owner: "o", repo: "r", token: "t" }),
  recordPublicationEvent: mocks.record,
  withPublicationLock: async (_: string, work: () => Promise<unknown>) => ({ value: await work() }),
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
  // 2回目の呼び出し（期限切れの分）は既定で空
  mocks.findMany.mockResolvedValue([]).mockResolvedValueOnce([publication()]);
  mocks.event.mockResolvedValue(null);
  mocks.job.mockResolvedValue(null);
  mocks.reservation.mockResolvedValue(null);
  mocks.cached.mockResolvedValue({ state: "OPEN", projectStatus: null, labels: [] });
  mocks.fetchIssue.mockResolvedValue({ state: "open", body: "本文", labels: [] });
  mocks.enqueue.mockResolvedValue({ ok: true });
  mocks.addLabels.mockResolvedValue(undefined);
  mocks.record.mockResolvedValue(undefined);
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
    ["別の題", () => mocks.findMany.mockReset().mockResolvedValue([]).mockResolvedValueOnce([publication({ tasks: [task(10, "公開から外した変更を直す")] })])],
    ["手作業", () => mocks.findMany.mockReset().mockResolvedValue([]).mockResolvedValueOnce([publication({ tasks: [task(10, "公開後に対応すること", "manual")] })])],
  ])("%sなら起動しない", async (_, arrange) => {
    arrange();
    expect(await run()).toBe(0);
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });

  it("引き継ぎ元の公開の分も起動する", async () => {
    mocks.findMany.mockReset().mockResolvedValue([]).mockResolvedValueOnce([publication({ id: "p2", tasks: [], originPublicationId: "p1" })]);
    mocks.findUnique.mockResolvedValue(publication());
    expect(await run()).toBe(1);
    expect(mocks.record).toHaveBeenCalledWith("p2", "post_release_launched", expect.any(String));
  });

  it("積めなければラベルを付けず、理由を履歴に残す（次の巡回でやり直す）", async () => {
    mocks.enqueue.mockResolvedValue({ ok: false, rejection: "host_offline", message: "応答していません" });
    expect(await run()).toBe(0);
    expect(mocks.addLabels).not.toHaveBeenCalled();
    expect(mocks.record).toHaveBeenCalledWith("p1", "post_release_launch_failed", expect.stringMatching(/^#10 .*応答していません$/));
  });

  it.each([
    ["同じ理由を記録済み", "host_offline", { id: "e" }],
    ["起動が進んでいる", "session_alive", null],
  ])("%sなら失敗を残さない", async (_, rejection, recorded) => {
    mocks.enqueue.mockResolvedValue({ ok: false, rejection, message: "x" });
    mocks.event.mockResolvedValue(recorded);
    expect(await run()).toBe(0);
    expect(mocks.record).not.toHaveBeenCalled();
  });

  it("11.localを付けられなければ、履歴にそう残す", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.addLabels.mockRejectedValue(new Error("boom"));
    expect(await run()).toBe(1);
    expect(mocks.record).toHaveBeenCalledWith("p1", "post_release_launched", expect.stringContaining("付けられませんでした"));
  });

  it("例外で起動できなければ、理由を履歴に残す", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.enqueue.mockRejectedValue(new Error("boom\n詳細"));
    expect(await run()).toBe(0);
    expect(mocks.record).toHaveBeenCalledWith("p1", "post_release_launch_failed", expect.stringMatching(/^#10 .*エラーが起きました（boom）$/));
    expect(mocks.event.mock.calls[0][0].where.message).toEqual({ startsWith: expect.not.stringContaining("boom") });
  });

  it("積んだ後の記録に失敗しても、起動の失敗にしない", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.record.mockRejectedValueOnce(new Error("db"));
    expect(await run()).toBe(1);
    expect(mocks.record).toHaveBeenCalledTimes(1);
  });

  const expiredOnly = () => mocks.findMany.mockReset().mockResolvedValueOnce([]).mockResolvedValueOnce([publication()]);

  it("失敗したまま期限が過ぎたら、コメントと履歴で知らせる", async () => {
    expiredOnly();
    mocks.event.mockImplementation(async ({ where }) =>
      where.type === "post_release_launch_failed" ? { message: "#10 失敗の理由" } : null,
    );
    expect(await run()).toBe(0);
    expect(mocks.enqueue).not.toHaveBeenCalled();
    expect(mocks.comment).toHaveBeenCalledWith("o", "r", 10, "t", { body: expect.stringContaining("失敗の理由") });
    expect(mocks.record).toHaveBeenCalledWith("p1", "post_release_launch_expired", expect.stringMatching(/^#10 /));
  });

  it("巡回が届かず失敗の記録が無くても、期限切れを知らせる", async () => {
    expiredOnly();
    await run();
    expect(mocks.comment).toHaveBeenCalledWith("o", "r", 10, "t", { body: expect.stringContaining("失敗の記録はありません") });
    expect(mocks.record).toHaveBeenCalledWith("p1", "post_release_launch_expired", expect.stringMatching(/^#10 /));
  });

  it.each([
    ["知らせ済み", () => mocks.event.mockResolvedValue({ message: "#10 x" })],
    [
      "その後に起動した",
      () => {
        mocks.event.mockImplementation(async ({ where }) => (where.type === "post_release_launch_failed" ? { message: "x" } : null));
        mocks.job.mockResolvedValue({ id: "j" });
      },
    ],
  ])("%sなら期限切れを知らせない", async (_, arrange) => {
    expiredOnly();
    arrange();
    await run();
    expect(mocks.comment).not.toHaveBeenCalled();
    expect(mocks.record).not.toHaveBeenCalled();
  });

  it("進め方が入っている本文は書き換えない", async () => {
    mocks.fetchIssue.mockResolvedValue({ state: "open", body: "<!-- issue-deck:post-release-guide -->", labels: [] });
    expect(await run()).toBe(1);
    expect(mocks.updateIssue).not.toHaveBeenCalled();
  });
});
