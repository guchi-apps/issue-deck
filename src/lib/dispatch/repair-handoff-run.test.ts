import { beforeEach, describe, expect, it, vi } from "vitest";

import { REPAIR_HANDOFF_INSTRUCTION, repairHandoffMarker } from "@/lib/dispatch/repair-handoff";

const fetchPullRequest = vi.fn();
const fetchIssueState = vi.fn();
const createComment = vi.fn();
const fetchAllComments = vi.fn();
const addCheckUserWithReason = vi.fn();
const enqueueSessionControlJob = vi.fn();
const enqueueDispatchJob = vi.fn();
const findDispatchSessionForIssue = vi.fn();
const jobFindFirst = vi.fn();
const jobUpdate = vi.fn();
const jobCount = vi.fn();
const jobFindMany = vi.fn();
const waitFindFirst = vi.fn();

vi.mock("@/lib/db", () => ({
  db: {
    dispatchJob: { findFirst: jobFindFirst, findMany: jobFindMany, update: jobUpdate, count: jobCount },
    sessionDependencyWait: { findFirst: waitFindFirst },
  },
}));
vi.mock("@/lib/github/pull-requests-api", () => ({ fetchPullRequest }));
vi.mock("@/lib/github/issues-api", () => ({ addIssueLabels: vi.fn().mockResolvedValue(undefined), createComment, fetchIssueStateOrThrow: fetchIssueState }));
vi.mock("@/lib/github/project-status-dispatch", () => ({ LOCAL_LABEL_NAME: "11.local" }));
vi.mock("@/lib/dispatch/review-fix-jobs", () => ({ fetchAllComments, trustedComment: () => true }));
vi.mock("@/lib/dispatch/review-fix-session-request", () => ({ pickLaunchHost: vi.fn().mockResolvedValue("subpc") }));
vi.mock("@/lib/dispatch/check-user-labels", () => ({ addCheckUserWithReason }));
vi.mock("@/lib/dispatch/installation-token", () => ({ resolveInstallationToken: vi.fn().mockResolvedValue("token") }));
vi.mock("@/lib/dispatch/jobs", () => ({ enqueueDispatchJob, enqueueSessionControlJob }));
vi.mock("@/lib/dispatch/sessions", () => ({ findDispatchSessionForIssue }));

const { handOffRepairFailure, reportRepairHandoffJobFailure, sweepRepairHandoffs } = await import("@/lib/dispatch/repair-handoff-run");

const sha = "a".repeat(40);
const input = {
  repositoryFullName: "o/r",
  pullRequestNumber: 2,
  headSha: sha,
  source: "ci-fix" as const,
  step: "test",
  output: "boom",
  runUrl: null,
};
const comments = (...bodies: string[]) => bodies.map((body) => ({ body, created_at: "" }));
const session = (overrides: Record<string, unknown> = {}) => ({
  host: "subpc",
  state: "ALIVE",
  reapReason: null,
  codexThreadKnown: null,
  ...overrides,
});
const noticed = () => createComment.mock.calls.filter((c) => String(c[4].body).includes("引き継げませんでした"));

beforeEach(() => {
  vi.clearAllMocks();
  fetchPullRequest.mockResolvedValue({ state: "open", merged: false, head: { ref: "issue-1", sha } });
  fetchIssueState.mockResolvedValue("open");
  fetchAllComments.mockResolvedValue([]);
  findDispatchSessionForIssue.mockResolvedValue(session());
  enqueueSessionControlJob.mockResolvedValue({ ok: true, job: { id: "j1" } });
  enqueueDispatchJob.mockResolvedValue({ ok: true, job: { id: "j2" } });
  jobFindFirst.mockResolvedValue(null);
  waitFindFirst.mockResolvedValue(null);
});

describe("handOffRepairFailure", () => {
  it("動いているセッションへ固定の1行を送り、通知しない", async () => {
    await expect(handOffRepairFailure(input)).resolves.toBe("handed-off");
    expect(enqueueSessionControlJob).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "INSTRUCTION", instruction: REPAIR_HANDOFF_INSTRUCTION }),
    );
    expect(createComment).toHaveBeenCalledTimes(1);
    expect(addCheckUserWithReason).not.toHaveBeenCalled();
  });

  it("自動回収で終了したセッションは起こす", async () => {
    findDispatchSessionForIssue.mockResolvedValue(session({ state: "GONE", reapReason: "PR_MERGED" }));
    await expect(handOffRepairFailure(input)).resolves.toBe("handed-off");
    expect(enqueueDispatchJob).toHaveBeenCalled();
  });

  it("終了の記録が残っていなければ起こす", async () => {
    findDispatchSessionForIssue.mockResolvedValue(null);
    await expect(handOffRepairFailure(input)).resolves.toBe("handed-off");
    expect(enqueueDispatchJob).toHaveBeenCalled();
  });

  it("Geminiを起こすときは、前回選んだモデルを引き継ぐ（#6826）", async () => {
    findDispatchSessionForIssue.mockResolvedValue(null);
    jobFindFirst.mockImplementation(async ({ where }: { where: { kind?: unknown } }) =>
      where.kind !== "KILL"
        ? { targetHost: "subpc", agent: "gemini", claudeModel: null, codexModel: null, geminiModel: "gemini-helium-medium", createdAt: new Date() }
        : null,
    );
    await handOffRepairFailure(input);
    expect(enqueueDispatchJob).toHaveBeenCalledWith(expect.objectContaining({ agent: "gemini", geminiModel: "gemini-helium-medium" }));
  });

  it("利用者が終了させたセッションは起こさず、1回だけ通知する", async () => {
    findDispatchSessionForIssue.mockResolvedValue(session({ state: "GONE" }));
    await expect(handOffRepairFailure(input)).resolves.toBe("notified");
    expect(enqueueDispatchJob).not.toHaveBeenCalled();
    expect(noticed()).toHaveLength(1);
    expect(addCheckUserWithReason).toHaveBeenCalledWith("o", "r", 1, "token", "blocked");
  });

  it("画面の「セッション終了」の記録があれば起こさない", async () => {
    findDispatchSessionForIssue.mockResolvedValue(null);
    jobFindFirst.mockImplementation(async ({ where }) => (where.kind === "KILL" ? { id: "k" } : null));
    await expect(handOffRepairFailure(input)).resolves.toBe("notified");
    expect(enqueueDispatchJob).not.toHaveBeenCalled();
  });

  it("同じHEADは2回引き継がない", async () => {
    fetchAllComments.mockResolvedValue(comments(repairHandoffMarker(2, sha)));
    await expect(handOffRepairFailure(input)).resolves.toBe("handed-off");
    expect(createComment).not.toHaveBeenCalled();
    expect(enqueueSessionControlJob).not.toHaveBeenCalled();
  });

  it("引き継ぎの上限を超えたら通知する", async () => {
    fetchAllComments.mockResolvedValue(comments(repairHandoffMarker(2, "b".repeat(40)), repairHandoffMarker(2, "c".repeat(40))));
    await expect(handOffRepairFailure(input)).resolves.toBe("notified");
    expect(enqueueSessionControlJob).not.toHaveBeenCalled();
    expect(noticed()).toHaveLength(1);
  });

  it("HEADが進んでいれば何もしない", async () => {
    fetchPullRequest.mockResolvedValue({ state: "open", merged: false, head: { ref: "issue-1", sha: "d".repeat(40) } });
    await expect(handOffRepairFailure(input)).resolves.toBe("not-needed");
    expect(createComment).not.toHaveBeenCalled();
  });
});

describe("reportRepairHandoffJobFailure", () => {
  const job = {
    repositoryFullName: "o/r",
    issueNumber: 1,
    kind: "INSTRUCTION",
    instruction: REPAIR_HANDOFF_INSTRUCTION,
    prNumber: 2,
    headSha: sha,
  };

  it("見送りは送り直しの回数が残っていれば知らせない", async () => {
    jobCount.mockResolvedValue(1);
    await reportRepairHandoffJobFailure(job, "skipped", "作業中");
    expect(createComment).not.toHaveBeenCalled();
  });

  it("回数を使い切ったら知らせる", async () => {
    jobCount.mockResolvedValue(4);
    await reportRepairHandoffJobFailure(job, "skipped", "作業中");
    expect(noticed()).toHaveLength(1);
  });

  it("ほかの指示のジョブは触らない", async () => {
    await reportRepairHandoffJobFailure({ ...job, instruction: "別の指示" }, "failed", null);
    expect(createComment).not.toHaveBeenCalled();
  });
});

describe("sweepRepairHandoffs", () => {
  const now = new Date("2027-01-01T00:00:00Z");
  const skipped = {
    id: "j0",
    repositoryFullName: "o/r",
    issueNumber: 1,
    kind: "INSTRUCTION",
    status: "SKIPPED",
    finishedAt: new Date(now.getTime() - 60 * 60 * 1000),
    instruction: REPAIR_HANDOFF_INSTRUCTION,
    prNumber: 2,
    headSha: sha,
  };
  const retired = { where: { id: "j0" }, data: { prNumber: null } };

  beforeEach(() => {
    jobFindMany.mockResolvedValue([skipped]);
    jobCount.mockResolvedValue(1);
  });

  it("HEADが進んで不要になった行は、次の巡回で確認し直さない", async () => {
    fetchPullRequest.mockResolvedValue({ state: "open", merged: false, head: { ref: "issue-1", sha: "d".repeat(40) } });
    await sweepRepairHandoffs(now);
    expect(jobUpdate).toHaveBeenCalledWith(retired);
    expect(enqueueSessionControlJob).not.toHaveBeenCalled();
  });

  it("送り直せず通知済みの行も、そこで打ち切る", async () => {
    findDispatchSessionForIssue.mockResolvedValue(session({ state: "GONE" }));
    await sweepRepairHandoffs(now);
    expect(jobUpdate).toHaveBeenCalledWith(retired);
  });

  it("取得に失敗した行は残して次の巡回で試す", async () => {
    vi.spyOn(console, "error").mockImplementationOnce(() => undefined);
    fetchIssueState.mockRejectedValueOnce(new Error("502"));
    await sweepRepairHandoffs(now);
    expect(jobUpdate).not.toHaveBeenCalled();
  });
});
