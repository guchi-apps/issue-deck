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
}): Promise<(ReviewQuestionSet & { answered: boolean }) | null> {
  const reviews = await fetchAllComments(params.repositoryFullName, params.pullRequestNumber, params.token);
  const set = collectReviewQuestions(reviews.filter(trustedComment), params.headSha);
  if (!set) return null;
  const issueComments = await fetchAllComments(params.repositoryFullName, params.issueNumber, params.token);
  const answers = selectReviewAnswerBodies(issueComments, process.env.NEXT_PUBLIC_GITHUB_APP_SLUG, params.pullRequestNumber);
  const slug = process.env.NEXT_PUBLIC_GITHUB_APP_SLUG;
  // 回答を記録しただけで後続処理に失敗した場合は、完了の印が無いので再度回答できる
  const answered =
    hasReviewAnswer(answers, params.pullRequestNumber, params.headSha) &&
    hasReviewAnswersDone(issueComments, slug, params.pullRequestNumber, params.headSha);
  return { ...set, answered };
}
