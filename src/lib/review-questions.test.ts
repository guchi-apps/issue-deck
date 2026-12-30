import { describe, expect, it } from "vitest";

import {
  answersNeedChange,
  buildReviewAnswersComment,
  collectReviewQuestions,
  buildReviewAnswersDoneComment,
  hasReviewAnswer,
  hasReviewAnswersDone,
  markReviewQuestionsAnswered,
  parseReviewQuestions,
  resolveReviewAnswers,
  selectReviewAnswerBodies,
} from "@/lib/review-questions";

const question = {
  id: "q1",
  question: "古い記録は消しますか？",
  options: [
    { key: "delete", label: "消す" },
    { key: "keep", label: "このままでよい", change: false },
  ],
  recommended: "delete",
};
const block = (payload: unknown, sha = "abc") => `<!-- issue-deck-review-questions sha=${sha}\n${JSON.stringify(payload)}\n-->`;
const review = (payload: unknown, verdict = "issue-deck-review-verdict") =>
  `指摘\n${block(payload)}\n<!-- ${verdict}:changes-requested sha=abc -->`;

describe("parseReviewQuestions", () => {
  it("現在のHEADの質問だけを読み、changeの省略は直す扱いにする", () => {
    const set = parseReviewQuestions(review({ hasOtherFindings: false, questions: [question] }), "abc");
    expect(set?.questions[0].options.map((option) => option.change)).toEqual([true, false]);
    expect(set?.hasOtherFindings).toBe(false);
    expect(parseReviewQuestions(review({ questions: [question] }), "def")).toBeNull();
  });

  it("壊れたJSON・選択肢が1つの質問は読まない", () => {
    expect(parseReviewQuestions("<!-- issue-deck-review-questions sha=abc\n{\n-->", "abc")).toBeNull();
    expect(parseReviewQuestions(block({ questions: [{ ...question, options: [question.options[0]] }] }), "abc")).toBeNull();
  });
});

describe("collectReviewQuestions", () => {
  it("ClaudeとCodexの質問をまとめ、重なるidは分ける。質問の無い要修正は残りの指摘になる", () => {
    const both = collectReviewQuestions(
      [
        { body: review({ hasOtherFindings: false, questions: [question] }), created_at: "1" },
        { body: review({ hasOtherFindings: false, questions: [question] }, "issue-deck-codex-review-verdict"), created_at: "2" },
      ],
      "abc",
    );
    expect(both?.questions.map((entry) => entry.id)).toEqual(["q1", "codex-q1"]);
    const one = collectReviewQuestions(
      [
        { body: review({ hasOtherFindings: false, questions: [question] }), created_at: "1" },
        { body: "<!-- issue-deck-codex-review-verdict:changes-requested sha=abc -->", created_at: "2" },
      ],
      "abc",
    );
    expect(one?.hasOtherFindings).toBe(true);
    const check = collectReviewQuestions(
      [
        { body: review({ hasOtherFindings: false, questions: [question] }), created_at: "1" },
        { body: "<!-- issue-deck-codex-review-verdict:needs-check sha=abc -->", created_at: "2" },
      ],
      "abc",
    );
    expect(check?.hasOtherFindings).toBe(true);
  });

  it("質問だけのコメントは、元のレビューの要修正判定を置き換えない", () => {
    const set = collectReviewQuestions(
      [
        { body: "指摘\n<!-- issue-deck-review-verdict:changes-requested sha=abc -->", created_at: "1" },
        { body: block({ hasOtherFindings: false, questions: [question] }), created_at: "2" },
      ],
      "abc",
    );
    expect(set?.questions.map((entry) => entry.id)).toEqual(["q1"]);
    expect(set?.hasOtherFindings).toBe(true);
  });

  it("同じHEADの再レビューより前の質問だけのコメントは使わない", () => {
    const rereviewed = { ...question, question: "新しい記録は残しますか？" };
    for (const marker of ["issue-deck-review-verdict", "issue-deck-codex-review-verdict"]) {
      const set = collectReviewQuestions(
        [
          { body: `<!-- ${marker}:changes-requested sha=abc -->`, created_at: "1" },
          { body: block({ questions: [question] }), created_at: "2" },
          { body: review({ questions: [rereviewed] }, marker), created_at: "3" },
        ],
        "abc",
      );
      expect(set?.questions.map((entry) => entry.question)).toEqual([rereviewed.question]);
      expect(set?.askedAt).toBe("3");
    }
  });
});

describe("回答の完了の印", () => {
  it("書き込み権限者かApp botの印だけを採る", () => {
    const body = buildReviewAnswersDoneComment({ pullRequestNumber: 3, headSha: "abc", posterMarker: "" });
    expect(hasReviewAnswersDone([{ body, user: { login: "issue-deck[bot]" } }], undefined, 3, "abc")).toBe(true);
    expect(hasReviewAnswersDone([{ body, user: { login: "stranger" } }], undefined, 3, "abc")).toBe(false);
    expect(hasReviewAnswersDone([{ body, writer: true }], undefined, 4, "abc")).toBe(false);
  });
});

describe("回答", () => {
  const set = parseReviewQuestions(review({ questions: [question] }), "abc")!;

  it("未回答があればnull", () => {
    expect(resolveReviewAnswers(set.questions, [{ questionId: "q1", choice: null, text: " " }])).toBeNull();
  });

  it("直さない選択だけなら修正不要、追記があれば修正へ回す", () => {
    const keep = resolveReviewAnswers(set.questions, [{ questionId: "q1", choice: "keep", text: null }])!;
    expect(answersNeedChange(keep)).toBe(false);
    const noted = resolveReviewAnswers(set.questions, [{ questionId: "q1", choice: "keep", text: "文言だけ直す" }])!;
    expect(answersNeedChange(noted)).toBe(true);
  });

  it("回答コメントはPRとHEADで引け、信頼できる投稿者のものだけを採る", () => {
    const answers = resolveReviewAnswers(set.questions, [{ questionId: "q1", choice: "delete", text: null }])!;
    const body = buildReviewAnswersComment({ pullRequestNumber: 3, headSha: "abc", answers, posterMarker: "" });
    const comment = (login: string, writer = false) => ({ body, created_at: "1", user: { login }, writer });
    expect(hasReviewAnswer(selectReviewAnswerBodies([comment("issue-deck[bot]")], undefined, 3, "abc"), 3, "abc")).toBe(true);
    expect(selectReviewAnswerBodies([comment("claude[bot]"), comment("stranger")], undefined, 3, "abc")).toEqual([]);
    expect(selectReviewAnswerBodies([comment("owner", true)], undefined, 3, "abc")).toHaveLength(1);
    // 同じIssueの別PRへの回答は採らない
    expect(selectReviewAnswerBodies([comment("owner", true)], undefined, 4, "abc")).toEqual([]);
    // 前のHEADの回答と、答え直す前の回答は採らない
    expect(selectReviewAnswerBodies([comment("owner", true)], undefined, 3, "def")).toEqual([]);
    const redone = { ...comment("owner", true), body: `訂正\n${body}` };
    expect(selectReviewAnswerBodies([comment("owner", true), redone], undefined, 3, "abc")).toEqual([redone.body]);
  });

  it("PR本文の未回答件数を0にする", () => {
    expect(markReviewQuestionsAnswered("<!-- issue-deck-verification:questions=2 -->")).toBe(
      "<!-- issue-deck-verification:questions=0 -->",
    );
    expect(markReviewQuestionsAnswered("本文")).toBeNull();
  });
});
