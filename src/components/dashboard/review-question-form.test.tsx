// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { PullRequestReviewResponse } from "@/components/dashboard/pull-request-review-response";
import { ReviewQuestionForm } from "@/components/dashboard/review-question-form";
import { AI_REVIEW_NONE } from "@/lib/github/check-rollup";
import { deriveReviewAction } from "@/lib/pull-request-review-action";
import type { PullRequestSummary } from "@/types/pull-request";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const questions = {
  hasOtherFindings: false,
  questions: [
    {
      id: "q1",
      question: "古い記録は消しますか？",
      detail: null,
      options: [
        { key: "delete", label: "消す", description: null, change: true },
        { key: "keep", label: "このままでよい", description: null, change: false },
      ],
      recommended: "delete",
      reason: "画面の説明と合わせるためです",
    },
  ],
};
const pullRequest = { repositoryFullName: "example/app", number: 3, headSha: "abc" } as PullRequestSummary;

describe("ReviewQuestionForm", () => {
  it("すべて答えるまで送れず、選んだ内容を送る", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ outcome: "repair" })));
    vi.stubGlobal("fetch", fetchMock);
    render(<ReviewQuestionForm questions={questions} pullRequest={pullRequest} onAnswered={() => {}} />);
    const submit = screen.getByRole("button", { name: "回答する" }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    fireEvent.click(screen.getByRole("radio", { name: /このままでよい/ }));
    fireEvent.click(submit);
    expect(await screen.findByText(/自動修正を始めました/)).toBeTruthy();
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).answers).toEqual([{ questionId: "q1", choice: "keep", text: null }]);
  });
});

describe("確認事項の回答欄（issue-<番号>以外のブランチ）", () => {
  const summary = (headRef: string) =>
    ({
      repositoryFullName: "example/app",
      number: 3,
      htmlUrl: "https://github.com/example/app/pull/3",
      state: "open",
      draft: false,
      merged: false,
      baseRef: "develop",
      headRef,
      headSha: "abc",
      linkedIssueNumber: 4,
      ciState: "success",
      mergeable: true,
      mergeJudgement: { state: "settled", step: null, runUrl: null, aiReview: AI_REVIEW_NONE },
      repairWorkflowAvailability: {},
      repairRun: null,
      reviewVerdict: { reviewKind: "needs-check", reviewedSha: "abc", reviewLabel: "" },
    }) as unknown as PullRequestSummary;

  const renderPanel = (headRef: string) => {
    const target = summary(headRef);
    const action = deriveReviewAction({
      pullRequest: target,
      review: null,
      context: {
        issueNumber: 4,
        linkedIssueLocal: false,
        currentFixRequest: null,
        fetchFailed: false,
        reviewFixRoute: { kind: "launch" },
      },
    });
    render(
      <PullRequestReviewResponse
        action={action}
        questions={{ ...questions, answered: false }}
        pullRequest={target}
        reviewUrl={null}
        onRefresh={() => {}}
        onMerged={() => {}}
      />,
    );
  };

  it("修正を始められないことを、答える前に伝える", () => {
    renderPanel("feature/example");
    expect(screen.getByText(/直す回答をしても修正が自動では始まりません/).textContent).toContain("feature/example");
    expect(screen.getByRole("button", { name: "回答する" })).toBeTruthy();
  });

  it("issue-<番号>ブランチでは出さない", () => {
    renderPanel("issue-4");
    expect(screen.queryByText(/直す回答をしても修正が自動では始まりません/)).toBeNull();
  });
});
