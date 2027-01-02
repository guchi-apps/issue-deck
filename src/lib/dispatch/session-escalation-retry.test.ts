import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  createComment: vi.fn(),
  fetchCommentsForIssue: vi.fn(),
  addCheckUserWithReason: vi.fn(),
}));

vi.mock("@/lib/dispatch/installation-token", () => ({ resolveInstallationToken: async () => "token" }));
vi.mock("@/lib/dispatch/check-user-labels", () => ({
  addCheckUserWithReason: mocks.addCheckUserWithReason,
  removeCheckUserWithReason: vi.fn(),
}));
vi.mock("@/lib/github/issues-api", () => ({
  createComment: mocks.createComment,
  fetchCommentsForIssue: mocks.fetchCommentsForIssue,
}));
vi.mock("@/lib/github/pull-request-auto-merge-rerun-for-issue", () => ({ tryRerunAutoMergeForIssue: vi.fn() }));

const { escalateInterruptedSession, escalateNotStartedSession } = await import(
  "@/lib/dispatch/session-escalation"
);

const SINCE = new Date("2026-08-14T11:50:00.000Z");
const target = {
  repositoryFullName: "guchi-apps/issue-deck",
  issueNumber: 1,
  hostName: "subpc",
  tmuxSessionName: "issue-deck-issue-1",
};

/** 投稿したコメントを覚える */
const posted: { body: string; created_at: string; user: { type: string } }[] = [];

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  posted.length = 0;
  mocks.createComment.mockImplementation(async (_o, _r, _n, _t, { body }) => {
    posted.push({ body, created_at: SINCE.toISOString(), user: { type: "Bot" } });
  });
  mocks.fetchCommentsForIssue.mockImplementation(async () => [...posted]);
  mocks.addCheckUserWithReason.mockResolvedValue(undefined);
});

describe.each([
  ["起動確認", (retrySince?: Date) => escalateNotStartedSession({ ...target, retrySince })],
  [
    "中断",
    (retrySince?: Date) =>
      // やり直しでは`detail`が変わって本文が一致しないことがある
      escalateInterruptedSession({
        ...target,
        detail: retrySince ? null : "3回試しました",
        remoteControlUrl: null,
        retrySince,
      }),
  ],
])("%sの引き上げのやり直し（#6836）", (_name, escalate) => {
  it("ラベル付与に失敗した後のやり直しは、コメントを重ねずにラベルを付ける", async () => {
    mocks.addCheckUserWithReason.mockRejectedValueOnce(new Error("502"));

    expect(await escalate()).toBe(false);
    expect(await escalate(SINCE)).toBe(true);
    expect(mocks.createComment).toHaveBeenCalledTimes(1);
    expect(mocks.addCheckUserWithReason).toHaveBeenCalledTimes(2);
  });

  it("コメント投稿に失敗した後のやり直しは投稿する", async () => {
    mocks.createComment.mockRejectedValueOnce(new Error("502"));

    expect(await escalate()).toBe(false);
    expect(await escalate(SINCE)).toBe(true);
    expect(posted).toHaveLength(1);
  });

  it("やり直しでコメントを読めないときは投稿せず、次へ回す", async () => {
    mocks.fetchCommentsForIssue.mockRejectedValue(new Error("502"));

    expect(await escalate(SINCE)).toBe(false);
    expect(mocks.createComment).not.toHaveBeenCalled();
  });
});
