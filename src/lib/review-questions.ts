/**
 * 自動レビューの「人の判断が要る点」を、選択肢付きの質問として扱う（#6636）。
 *
 * 書くのはレビュー側で、レビューコメントに次の形のHTMLコメントを1つ置く
 * （`.github/prompts/review-develop.md`・`scripts/prompts/codex-pr-review-agent.md`と対）。
 *
 * ```
 * <!-- issue-deck-review-questions sha=<head SHA>
 * {"hasOtherFindings":true,"questions":[{"id":"q1","question":"…","options":[…],"recommended":"a","reason":"…"}]}
 * -->
 * ```
 *
 * 答えは対応Issueのコメントに残し、修正役と次のレビューへは**信頼できる投稿者の回答だけ**を
 * 機械的に抜き出して渡す。PUBLICリポジトリでは第三者も同じ印を書けるため。
 */

export const REVIEW_QUESTIONS_MARKER = "<!-- issue-deck-review-questions ";
export const REVIEW_ANSWERS_MARKER = "<!-- issue-deck-review-answers ";
/** 回答の後続処理（修正の起動・対応済みの記録）まで終えた印。これが無い回答は再試行できる */
export const REVIEW_ANSWERS_DONE_MARKER = "<!-- issue-deck-review-answers-done ";

/** 自由記述の上限 */
export const REVIEW_ANSWER_TEXT_MAX_LENGTH = 1000;
const MAX_QUESTIONS = 8;
const MAX_OPTIONS = 5;

export type ReviewQuestionOption = {
  key: string;
  label: string;
  description: string | null;
  /** falseは「直さない」。省略はコードを直す扱い */
  change: boolean;
};

export type ReviewQuestion = {
  id: string;
  question: string;
  detail: string | null;
  options: ReviewQuestionOption[];
  recommended: string | null;
  reason: string | null;
};

export type ReviewQuestionSet = {
  /** 質問のほかに、判断の要らない指摘が残っているか */
  hasOtherFindings: boolean;
  questions: ReviewQuestion[];
};

export type ReviewAnswerInput = { questionId: string; choice: string | null; text: string | null };

function text(value: unknown): string | null {
  // HTMLコメントの終わりと同じ並びは、回答コメントの印を壊すため崩す
  return typeof value === "string" && value.trim() ? value.trim().replaceAll("-->", "→") : null;
}

function parseQuestion(value: unknown): ReviewQuestion | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  const id = text(raw.id);
  const question = text(raw.question);
  if (!id || !question || !Array.isArray(raw.options)) return null;
  const options = raw.options.slice(0, MAX_OPTIONS).flatMap((entry: unknown): ReviewQuestionOption[] => {
    const option = (entry ?? {}) as Record<string, unknown>;
    const key = text(option.key);
    const label = text(option.label);
    return key && label ? [{ key, label, description: text(option.description), change: option.change !== false }] : [];
  });
  if (options.length < 2) return null;
  const recommended = text(raw.recommended);
  return {
    id,
    question,
    detail: text(raw.detail),
    options,
    recommended: options.some((option) => option.key === recommended) ? recommended : null,
    reason: text(raw.reason),
  };
}

/** レビューコメント1件から、`sha`に対する質問を読む。無い・壊れているときはnull */
export function parseReviewQuestions(body: string, sha: string): ReviewQuestionSet | null {
  const opening = `${REVIEW_QUESTIONS_MARKER}sha=${sha}`;
  const start = body.indexOf(opening);
  if (start < 0) return null;
  const end = body.indexOf("-->", start + opening.length);
  if (end < 0) return null;
  try {
    const parsed = JSON.parse(body.slice(start + opening.length, end)) as Record<string, unknown>;
    if (!Array.isArray(parsed.questions)) return null;
    const questions = parsed.questions
      .slice(0, MAX_QUESTIONS)
      .map(parseQuestion)
      .filter((question): question is ReviewQuestion => question !== null);
    return questions.length > 0 ? { hasOtherFindings: parsed.hasOtherFindings !== false, questions } : null;
  } catch {
    return null;
  }
}

/**
 * ClaudeとCodexの質問をまとめる。**渡すのは信頼できる投稿者のコメントだけ**にする（呼び出し側で絞る）。
 * それぞれ最新の1件を使い、`id`が重なれば片方へ接頭辞を付ける。`askedAt`は採った質問の最も新しい投稿時刻。
 */
export function collectReviewQuestions(
  comments: { body: string; created_at: string }[],
  sha: string,
): (ReviewQuestionSet & { askedAt: string }) | null {
  // レビュー本体（判定の印を持つコメント）と、質問だけを投稿したコメント（自動修正が判断の要る点を
  // 出したもの）は別に持つ。質問だけのコメントが、元のレビューの判定を置き換えてはいけない
  type Comment = { body: string; created_at: string };
  const reviews = new Map<string, Comment>();
  const questionOnly = new Map<string, Comment>();
  const reviewedHead = new Set<string>();
  for (const comment of [...comments].sort((a, b) => a.created_at.localeCompare(b.created_at))) {
    const agent = comment.body.includes("issue-deck-codex-review-verdict:") ? "codex" : "claude";
    if (comment.body.includes(`-review-verdict:`)) {
      reviews.set(agent, comment);
      if (!comment.body.includes(`sha=${sha} -->`)) continue;
      // このコミットの再レビューが来たら、それより前の質問だけのコメントは古い。自動修正の質問は
      // どちらのレビューを受けたものか分からないので、再レビューならすべて捨てる
      if (reviewedHead.has(agent)) questionOnly.clear();
      else questionOnly.delete(agent);
      reviewedHead.add(agent);
    } else if (comment.body.includes(REVIEW_QUESTIONS_MARKER)) {
      questionOnly.set(agent, comment);
    }
  }
  let hasOtherFindings = false;
  let askedAt = "";
  const questions: ReviewQuestion[] = [];
  for (const agent of new Set([...reviews.keys(), ...questionOnly.keys()])) {
    const review = reviews.get(agent)?.body;
    const extra = questionOnly.get(agent);
    const reviewSet = review ? parseReviewQuestions(review, sha) : null;
    const extraSet = extra ? parseReviewQuestions(extra.body, sha) : null;
    if (review && !reviewSet) {
      // 質問に載らない懸念が、レビューに残っている
      if (
        review.includes(`-review-verdict:changes-requested sha=${sha}`) ||
        review.includes(`-review-verdict:needs-check sha=${sha}`)
      ) {
        hasOtherFindings = true;
      }
    }
    if (reviewSet) hasOtherFindings ||= reviewSet.hasOtherFindings;
    if (extraSet) hasOtherFindings ||= extraSet.hasOtherFindings;
    // 質問だけのコメントのほうが新しい確認事項。無ければレビュー本体の質問を使う
    const set = extraSet ?? reviewSet;
    if (!set) continue;
    const postedAt = (extraSet ? extra : reviews.get(agent))?.created_at ?? "";
    if (postedAt > askedAt) askedAt = postedAt;
    for (const question of set.questions) {
      const duplicated = questions.some((existing) => existing.id === question.id);
      questions.push(duplicated ? { ...question, id: `${agent}-${question.id}` } : question);
    }
  }
  return questions.length > 0 ? { hasOtherFindings, questions, askedAt } : null;
}

export type ResolvedReviewAnswer = {
  question: ReviewQuestion;
  option: ReviewQuestionOption | null;
  text: string | null;
};

/** すべての質問に、選択肢か自由記述のどちらかで答えていればまとめる。足りなければnull */
export function resolveReviewAnswers(
  questions: ReviewQuestion[],
  inputs: ReviewAnswerInput[],
): ResolvedReviewAnswer[] | null {
  const resolved: ResolvedReviewAnswer[] = [];
  for (const question of questions) {
    const input = inputs.find((entry) => entry.questionId === question.id);
    const option = question.options.find((entry) => entry.key === input?.choice) ?? null;
    const freeText = text(input?.text)?.slice(0, REVIEW_ANSWER_TEXT_MAX_LENGTH) ?? null;
    if (!option && !freeText) return null;
    resolved.push({ question, option, text: freeText });
  }
  return resolved;
}

/** 回答のうち、コードの修正が要るものがあるか。自由記述は指示かもしれないので直す側へ倒す */
export function answersNeedChange(answers: ResolvedReviewAnswer[]): boolean {
  return answers.some((answer) => answer.text !== null || answer.option?.change !== false);
}

export function buildReviewAnswersComment(params: {
  pullRequestNumber: number;
  headSha: string;
  answers: ResolvedReviewAnswer[];
  posterMarker: string;
}): string {
  const lines = params.answers.map((answer) => {
    const chosen = answer.option
      ? `${answer.option.label}${answer.option.description ? `（${answer.option.description}）` : ""}${answer.option.change ? "" : "［直さない］"}`
      : "（自由記述）";
    const note = answer.text ? `\n  - 追記: ${answer.text.replaceAll("\n", "\n    ")}` : "";
    return `- **${answer.question.question}**\n  - 回答: ${chosen}${note}`;
  });
  return [
    `### レビューの確認事項への回答（PR #${params.pullRequestNumber}・${params.headSha.slice(0, 7)}）`,
    "",
    ...lines,
    "",
    `${REVIEW_ANSWERS_MARKER}pr=${params.pullRequestNumber} sha=${params.headSha} -->`,
    params.posterMarker,
  ].join("\n");
}

export function buildReviewAnswersDoneComment(params: {
  pullRequestNumber: number;
  headSha: string;
  posterMarker: string;
}): string {
  return [
    `レビューの確認事項への回答（PR #${params.pullRequestNumber}・${params.headSha.slice(0, 7)}）の後続処理を完了しました。`,
    "",
    `${REVIEW_ANSWERS_DONE_MARKER}pr=${params.pullRequestNumber} sha=${params.headSha} -->`,
    params.posterMarker,
  ].join("\n");
}

/** 後続処理まで終えた印を、App botか書き込み権限者のコメントから探す */
export function hasReviewAnswersDone(
  comments: { body: string; user?: { login: string }; writer?: boolean }[],
  appSlug: string | undefined,
  pullRequestNumber: number,
  headSha: string,
): boolean {
  const appBot = `${appSlug || "issue-deck"}[bot]`;
  const marker = `${REVIEW_ANSWERS_DONE_MARKER}pr=${pullRequestNumber} sha=${headSha} -->`;
  return comments.some((c) => (c.writer === true || c.user?.login === appBot) && c.body?.includes(marker));
}

export function hasReviewAnswer(bodies: string[], pullRequestNumber: number, headSha: string): boolean {
  const marker = `${REVIEW_ANSWERS_MARKER}pr=${pullRequestNumber} sha=${headSha} -->`;
  return bodies.some((body) => body.includes(marker));
}

/**
 * 確認事項への回答コメントを選ぶ。**IssueDeckのApp botか、書き込み権限者の投稿だけ**を採る。
 * ほかのbot（claude・github-actions）は、引用で印を含みうるので採らない。
 * 返すのは今のHEADへの最新の1件だけ。前のHEADの回答や答え直す前の回答は、指摘より優先させない。
 */
export function selectReviewAnswerBodies(
  comments: { body: string; user?: { login: string }; writer?: boolean }[],
  appSlug: string | undefined,
  pullRequestNumber: number,
  headSha: string,
): string[] {
  const appBot = `${appSlug || "issue-deck"}[bot]`;
  // 同じIssueの別PRへの回答は混ぜない
  const marker = `${REVIEW_ANSWERS_MARKER}pr=${pullRequestNumber} sha=${headSha} -->`;
  // GitHubはコメントを古い順に返す
  return comments
    .filter((c) => (c.writer === true || c.user?.login === appBot) && c.body?.includes(marker))
    .map((c) => c.body)
    .slice(-1);
}

/** PR本文の`## 検証結果`にある未回答の件数を0にする。印が無ければnull */
export function markReviewQuestionsAnswered(body: string): string | null {
  const pattern = /<!--\s*issue-deck-verification:questions=[1-9]\d*\s*-->/;
  return pattern.test(body) ? body.replace(pattern, "<!-- issue-deck-verification:questions=0 -->") : null;
}
