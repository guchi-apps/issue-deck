import { beforeEach, describe, expect, it, vi } from "vitest";

import { fetchAllComments } from "@/lib/dispatch/review-fix-jobs";
import { loadReviewQuestions } from "@/lib/github/pull-request-review-questions";

vi.mock("@/lib/dispatch/review-fix-jobs", () => ({ fetchAllComments: vi.fn(), trustedComment: () => true }));

const payload = JSON.stringify({
  questions: [{ id: "q1", question: "消しますか？", options: [{ key: "a", label: "消す" }, { key: "b", label: "残す" }] }],
});
const review = (at: string) => ({
  body: `<!-- issue-deck-review-questions sha=abc\n${payload}\n-->\n<!-- issue-deck-review-verdict:changes-requested sha=abc -->`,
  created_at: at,
});
const answered = ["answers", "answers-done"].map((kind) => ({
  body: `<!-- issue-deck-review-${kind} pr=3 sha=abc -->`,
  created_at: "2",
  writer: true,
}));

async function load(reviewedAt: string) {
  vi.mocked(fetchAllComments).mockImplementation(async (_repository, number) =>
    (number === 3 ? [review(reviewedAt)] : answered) as never,
  );
  return loadReviewQuestions({ repositoryFullName: "o/r", pullRequestNumber: 3, issueNumber: 4, headSha: "abc", token: "t" });
}

describe("loadReviewQuestions", () => {
  beforeEach(() => vi.clearAllMocks());

  it("質問より後の回答だけを回答済みにする", async () => {
    expect((await load("1"))?.answered).toBe(true);
    expect((await load("3"))?.answered).toBe(false);
  });
});
