import { NextResponse, type NextRequest } from "next/server";

import { getCurrentUser } from "@/lib/auth-user";
import { db } from "@/lib/db";
import { requestReviewFixSession } from "@/lib/dispatch/review-fix-session-request";
import { updatePullRequest } from "@/lib/github/actions-api";
import { withGithubApiFeature } from "@/lib/github/api-usage";
import { getInstallationToken } from "@/lib/github/app-auth";
import { createComment, GithubApiError } from "@/lib/github/issues-api";
import { githubApiErrorMessage } from "@/lib/github/network-error";
import { posterMarker } from "@/lib/github/project-status-dispatch";
import { startPullRequestRepair } from "@/lib/github/pull-request-repair-service";
import { loadReviewQuestions } from "@/lib/github/pull-request-review-questions";
import { needsReviewAttention, parsePullRequestReviewVerdict } from "@/lib/github/pull-request-review-verdict";
import { fetchPullRequest } from "@/lib/github/pull-requests-api";
import { extractLinkedIssueNumber, requiresUserMerge } from "@/lib/pull-request-list";
import { buildAckComment } from "@/lib/github/review-acknowledgement";
import { resolveReviewVerdictFreshness } from "@/lib/github/review-verdict-freshness";
import { previewModeGuard } from "@/lib/preview-mode";
import {
  answersNeedChange,
  buildReviewAnswersComment,
  buildReviewAnswersDoneComment,
  markReviewQuestionsAnswered,
  resolveReviewAnswers,
  type ReviewAnswerInput,
} from "@/lib/review-questions";
import type { ReviewAnswerOutcome } from "@/types/pull-request";

export function POST(request: NextRequest) {
  const guard = previewModeGuard();
  if (guard) return guard;
  return withGithubApiFeature("pull_request_review_answers", () => handlePOST(request));
}

const SESSION_NOTE = "レビューの確認事項への回答をこのIssueのコメントに記録しています。回答に従って直してください。";

/**
 * 自動レビューの確認事項に、選択肢で答える（#6636）。
 *
 * 回答はIssueのコメントに残し（修正役と次のレビューが読む）、直す点があれば画面の
 * 「PRを自動修正」と同じ入口から起動する。使えないPR・リポジトリと要確認の回答は
 * 「Issueのセッションで直す」へ送る。直す点が無ければ、指摘を対応済みとして記録する。
 */
async function handlePOST(request: NextRequest) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const payload: { owner?: unknown; repo?: unknown; number?: unknown; headSha?: unknown; answers?: unknown } =
    await request.json().catch(() => ({}));
  const { owner, repo, number, headSha } = payload;
  const answers = parseAnswers(payload.answers);
  if (
    typeof owner !== "string" ||
    !owner ||
    typeof repo !== "string" ||
    !repo ||
    typeof number !== "number" ||
    !Number.isInteger(number) ||
    number <= 0 ||
    typeof headSha !== "string" ||
    !headSha ||
    !answers
  ) {
    return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  }
  const repositoryFullName = `${owner}/${repo}`;
  const repository = await db.repository.findFirst({
    where: { fullName: repositoryFullName, installation: { userInstallations: { some: { userId: user.id } } } },
    include: { installation: true },
  });
  if (!repository) return NextResponse.json({ error: "not_found" }, { status: 404 });

  try {
    const token = await getInstallationToken(repository.installation.installationId);
    const pullRequest = await fetchPullRequest(owner, repo, number, token);
    // 回答欄を出すPR詳細と同じ方法で対応Issueを決める
    const issueNumber = extractLinkedIssueNumber({
      headRef: pullRequest.head.ref,
      title: pullRequest.title,
      body: pullRequest.body,
    });
    const verdict = parsePullRequestReviewVerdict(pullRequest.body);
    if (
      pullRequest.state !== "open" ||
      pullRequest.merged ||
      pullRequest.draft ||
      !issueNumber ||
      pullRequest.head.sha !== headSha ||
      !verdict ||
      !needsReviewAttention(verdict.reviewKind) ||
      resolveReviewVerdictFreshness({ reviewedSha: verdict.reviewedSha, headSha }) === "stale"
    ) {
      return reject("PRの状態が変わったため、回答を受け付けられません。画面を更新してください。");
    }

    const set = await loadReviewQuestions({ repositoryFullName, pullRequestNumber: number, issueNumber, headSha, token });
    if (!set) return reject("このコミットの確認事項が見つかりません。画面を更新してください。");
    if (set.answered) return reject("このコミットの確認事項には回答済みです。");
    const resolved = resolveReviewAnswers(set.questions, answers);
    if (!resolved) return reject("すべての質問に答えてください。");

    await createComment(owner, repo, issueNumber, token, {
      body: buildReviewAnswersComment({
        pullRequestNumber: number,
        headSha,
        answers: resolved,
        posterMarker: posterMarker(user.githubLogin),
      }),
    });
    // 一覧の「回答待ち」はPR本文だけで決まる。新しいコミットが無い場合も消えるように、後続の処理が
    // 成功してから書き換える（途中で失敗したときは未回答のまま残し、同じ回答欄から再試行できる）
    const markAnswered = async () => {
      // PR本文を先に書き換え、成功してから完了の印を残す。本文の更新に失敗したら例外のまま
      // 502を返し、印が無いので同じ回答欄から再試行できる（本文は並行更新を上書きしないよう取り直す）
      const latest = await fetchPullRequest(owner, repo, number, token);
      const nextBody = markReviewQuestionsAnswered(latest.body ?? "");
      if (nextBody !== null) {
        await updatePullRequest(owner, repo, number, { title: latest.title, body: nextBody }, token);
      }
      await createComment(owner, repo, issueNumber, token, {
        body: buildReviewAnswersDoneComment({ pullRequestNumber: number, headSha, posterMarker: posterMarker(user.githubLogin) }),
      });
    };

    const needsChange = answersNeedChange(resolved) || set.hasOtherFindings;
    if (!needsChange) {
      await createComment(owner, repo, number, token, {
        body: buildAckComment({
          sha: headSha,
          recordedBy: user.githubLogin,
          verdict: verdict.reviewKind as "changes-requested" | "needs-check",
          reason: "確認事項に回答し、このままでよいと判断しました",
        }),
      });
      await markAnswered();
      return respond({ outcome: "acknowledged" });
    }

    let repairFailure: string | null = null;
    if (verdict.reviewKind === "changes-requested") {
      // 競合やCI失敗が先にあると別の修復が起動するので、レビュー指摘を直せるときだけ起動する
      const repair = await startPullRequestRepair(repository, owner, repo, number, { only: "review" });
      // 回答を記録済み＝再試行。前回の起動が残っていれば、完了の記録だけを済ませる
      if (repair.ok || (set.recorded && repair.error === "repair_in_progress")) {
        await markAnswered();
        return respond({ outcome: "repair" });
      }
      repairFailure = repair.message ?? null;
    }
    const session = await requestReviewFixSession({ owner, repo, number, note: SESSION_NOTE, token, user });
    if (session.ok || (set.recorded && session.error === "already_requested")) {
      await markAnswered();
      return respond({ outcome: "session" });
    }
    return respond({
      outcome: "recorded",
      message: `回答は記録しましたが、修正を始められませんでした。${[repairFailure, session.message].filter(Boolean).join(" ")}`,
    });
  } catch (error) {
    if (error instanceof GithubApiError && error.status === 404) {
      return NextResponse.json({ error: "not_found" }, { status: 404 });
    }
    console.error(`[POST /api/pull-requests/review-answers] ${repositoryFullName}#${number}:`, error);
    return NextResponse.json({ error: "github_api_error", message: githubApiErrorMessage(error) }, { status: 502 });
  }
}

function parseAnswers(value: unknown): ReviewAnswerInput[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > 20) return null;
  const parsed: ReviewAnswerInput[] = [];
  for (const entry of value) {
    const { questionId, choice, text } = (entry ?? {}) as Record<string, unknown>;
    if (typeof questionId !== "string") return null;
    parsed.push({
      questionId,
      choice: typeof choice === "string" ? choice : null,
      text: typeof text === "string" ? text : null,
    });
  }
  return parsed;
}

function reject(message: string) {
  return NextResponse.json({ error: "conflict", message }, { status: 409, headers: { "Cache-Control": "no-store" } });
}

function respond(outcome: ReviewAnswerOutcome) {
  return NextResponse.json(outcome, { headers: { "Cache-Control": "no-store" } });
}
