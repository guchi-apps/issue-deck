import { describe, expect, it, vi } from "vitest";

const createComment = vi.fn();
vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@/lib/dispatch/jobs", () => ({ enqueueDispatchJob: vi.fn(), enqueueSessionControlJob: vi.fn() }));
vi.mock("@/lib/dispatch/sessions", () => ({ findDispatchSessionForIssue: vi.fn() }));
vi.mock("@/lib/github/issues-api", () => ({
  addIssueLabels: vi.fn(),
  createComment,
  fetchCommentsForIssue: vi.fn().mockResolvedValue([]),
  fetchIssueState: vi.fn(),
}));
vi.mock("@/lib/github/pull-requests-api", () => ({
  fetchPullRequest: vi.fn().mockResolvedValue({
    state: "open",
    merged: false,
    draft: false,
    head: { ref: "feature/example", sha: "abc" },
    title: "example",
    body: "対応Issue: #4",
  }),
}));

const { requestReviewFixSession } = await import("@/lib/dispatch/review-fix-session-request");

describe("requestReviewFixSession", () => {
  it("issue-<番号>以外のブランチは、本文にIssue番号があっても依頼を出さない（#6646）", async () => {
    const result = await requestReviewFixSession({
      owner: "example",
      repo: "app",
      number: 3,
      note: "",
      token: "t",
      user: { id: "u1", githubLogin: "someone" },
    });
    expect(result).toMatchObject({ ok: false, error: "no_linked_issue", status: 409 });
    expect(createComment).not.toHaveBeenCalled();
  });
});
