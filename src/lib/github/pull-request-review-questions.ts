import { fetchAllComments, trustedComment } from "@/lib/dispatch/review-fix-jobs";
import {
  collectReviewQuestions,
  hasReviewAnswer,
  hasReviewAnswersDone,
  selectReviewAnswerBodies,
  type ReviewQuestionSet,
} from "@/lib/review-questions";

/**
 * 現在のHEADの確認事項と、回答済みかを読む（#6636）。質問は信頼できる投稿者のレビューから、
 * 回答はApp botか書き込み権限者のIssueコメントから取る。
 */
export async function loadReviewQuestions(params: {
  repositoryFullName: string;
  pullRequestNumber: number;
  issueNumber: number;
  headSha: string;
  token: string;
}): Promise<(ReviewQuestionSet & { answered: boolean; recorded: boolean }) | null> {
  const reviews = await fetchAllComments(params.repositoryFullName, params.pullRequestNumber, params.token);
  const collected = collectReviewQuestions(reviews.filter(trustedComment), params.headSha);
  if (!collected) return null;
  const { askedAt, ...set } = collected;
  const issueComments = await fetchAllComments(params.repositoryFullName, params.issueNumber, params.token);
  // 同じコミットでも、後から出た確認事項には前の回答を当てない
  const since = issueComments.filter((comment) => comment.created_at >= askedAt);
  const answers = selectReviewAnswerBodies(since, process.env.NEXT_PUBLIC_GITHUB_APP_SLUG, params.pullRequestNumber, params.headSha);
  const slug = process.env.NEXT_PUBLIC_GITHUB_APP_SLUG;
  // 回答を記録しただけで後続処理に失敗した場合は、完了の印が無いので再度回答できる
  const recorded = hasReviewAnswer(answers, params.pullRequestNumber, params.headSha);
  const answered = recorded && hasReviewAnswersDone(since, slug, params.pullRequestNumber, params.headSha);
  return { ...set, answered, recorded };
}
