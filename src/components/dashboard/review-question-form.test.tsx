// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ReviewQuestionForm } from "@/components/dashboard/review-question-form";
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
