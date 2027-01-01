import { isDispatchHostOnline, parseDispatchHostRepositories } from "@/lib/dispatch/dispatch-job";
import { db } from "@/lib/db";
import { enqueueDispatchJob, enqueueSessionControlJob } from "@/lib/dispatch/jobs";
import {
  buildReviewFixFailureComment,
  buildReviewFixRequestComment,
  buildReviewFixRequestText,
  resolveReviewFixSessionRoute,
  REVIEW_FIX_SESSION_INSTRUCTION,
  reviewFixSessionUnsupportedReason,
  type SendableReviewFixSessionRoute,
} from "@/lib/dispatch/review-fix-session";
import { findDispatchSessionForIssue } from "@/lib/dispatch/sessions";
import {
  addIssueLabels,
  createComment,
  fetchCommentsForIssue,
  fetchIssueState,
} from "@/lib/github/issues-api";
import { findCurrentFixRequest } from "@/lib/github/pull-request-fix-request-service";
import { REVIEW_COMMENT_VERDICT_LABEL, selectPullRequestReviewComment } from "@/lib/github/pull-request-review-comment";
import { needsReviewAttention, parsePullRequestReviewVerdict } from "@/lib/github/pull-request-review-verdict";
import { fetchPullRequest } from "@/lib/github/pull-requests-api";
import { LOCAL_LABEL_NAME, posterMarker } from "@/lib/github/project-status-dispatch";
import { resolveReviewVerdictFreshness } from "@/lib/github/review-verdict-freshness";
import { summarizeReviewConcerns } from "@/lib/pull-request-review-action";

const ISSUE_BRANCH_PATTERN = /^issue-(\d+)$/;

export type ReviewFixSessionRequestResult =
  | { ok: true; route: SendableReviewFixSessionRoute; issueNumber: number; commentUrl: string | null }
  | { ok: false; error: string; message: string; status: number };

/**
 * PRのレビュー指摘を元Issueのセッションへ渡す（#5493）。画面の「Issueのセッションで直す」と、
 * 確認事項の回答で自動修正を使えないとき（#6636）が同じ入口を通る。GitHubの失敗は例外で返す。
 */
export async function requestReviewFixSession(params: {
  owner: string;
  repo: string;
  number: number;
  note: string;
  token: string;
  user: { id: string; githubLogin: string };
}): Promise<ReviewFixSessionRequestResult> {
  const { owner, repo, number, note, token, user } = params;
  const repositoryFullName = `${owner}/${repo}`;
  const [pullRequest, prComments] = await Promise.all([
    fetchPullRequest(owner, repo, number, token),
    fetchCommentsForIssue(owner, repo, number, token),
  ]);

  if (pullRequest.state !== "open" || pullRequest.merged || pullRequest.draft) {
    return reject("not_open", "このPRはopenではないため、修正を依頼できません。", 409);
  }
  // タイトル・本文の`#番号`は単なる言及も混ざるため、依頼先はブランチ名でだけ決める（#6646）。
  // 依頼できないPRは、画面の回答欄と対応パネルが押す前に伝える
  const branch = ISSUE_BRANCH_PATTERN.exec(pullRequest.head.ref);
  if (!branch) {
    return reject("no_linked_issue", `${pullRequest.head.ref} は issue-<番号> ブランチではないため、Issueのセッションへ修正を依頼できません。`, 409);
  }
  const issueNumber = Number(branch[1]);
  const headSha = pullRequest.head.sha;

  // **いまのHEADに対する要修正・要確認があるときだけ受ける。** 古い判定や判定なしで押されたら、
  // 何を直すのかが決まらない（画面の言い分をそのまま信じない）
  const verdict = parsePullRequestReviewVerdict(pullRequest.body);
  if (
    !verdict ||
    !needsReviewAttention(verdict.reviewKind) ||
    resolveReviewVerdictFreshness({ reviewedSha: verdict.reviewedSha, headSha }) === "stale"
  ) {
    return reject("no_current_findings", "いまのコミットに対する要修正・要確認の判定がありません。画面を更新してください。", 409);
  }

  if ((await fetchIssueState(owner, repo, issueNumber, token)) !== "open") {
    return reject("issue_not_open", `Issue #${issueNumber} がopenではないため、依頼できません。`, 409);
  }

  const issueComments = await fetchCommentsForIssue(owner, repo, issueNumber, token);
  if (findCurrentFixRequest(issueComments, headSha)) {
    return reject("already_requested", "このコミットへの修正依頼は既に出ています。pushと再レビューを待ってください。", 409);
  }

  const session = await findDispatchSessionForIssue({ repositoryFullName, issueNumber });
  const route = resolveReviewFixSessionRoute(session);
  // 送れない送り先なら、依頼コメントを投稿する前に断る
  if (route.kind === "unsupported") {
    return reject("instruction_unsupported", reviewFixSessionUnsupportedReason(issueNumber), 409);
  }
  // 記録が無いときの起動先は、ここで1台に決まる場合だけにする（複数あると選べない）。
  // **コメントを投稿する前に確かめる**——決まらないのに依頼だけ残すと、届かない依頼が積もる
  let launchHost: string | null = null;
  if (route.kind === "launch") {
    launchHost = await pickLaunchHost(repositoryFullName);
    if (!launchHost) {
      return reject(
        "no_launch_host",
        "このIssueのセッションの記録が無く、起動先のホストを1台に決められません。Issue詳細の「実装を開始」から起動してください。",
        409,
      );
    }
  }

  const review = selectPullRequestReviewComment(
    prComments.map((comment) => ({ body: comment.body, createdAt: comment.created_at, htmlUrl: comment.html_url ?? null })),
    headSha,
  );
  const currentReview = review && !review.isStale ? review : null;
  const text = buildReviewFixRequestText({
    pullRequestNumber: number,
    headSha,
    headRef: pullRequest.head.ref,
    verdictLabel: REVIEW_COMMENT_VERDICT_LABEL[verdict.reviewKind],
    reviewUrl: currentReview?.htmlUrl ?? pullRequest.html_url,
    concerns: currentReview ? summarizeReviewConcerns(currentReview.body) : [],
    note,
  });
  const requestComment = await createComment(owner, repo, issueNumber, token, {
    body: buildReviewFixRequestComment({
      text,
      headSha,
      key: Date.now().toString(16),
      posterMarker: posterMarker(user.githubLogin),
    }),
  });

  const enqueued = await enqueueForRoute({
    route,
    launchHost,
    repositoryFullName,
    issueNumber,
    userId: user.id,
  });
  if (!enqueued.ok) {
    // 依頼は残っているので、届かなかったことを同じ依頼に結び付けて残す（PR詳細が「中断」にする）
    await createComment(owner, repo, issueNumber, token, {
      body: buildReviewFixFailureComment({
        requestCommentId: requestComment.id,
        reason: enqueued.rejection,
        message: enqueued.message,
      }),
    }).catch((error) => console.error(`[review-fix-session] 失敗の記録を残せませんでした ${repositoryFullName}#${issueNumber}:`, error));
    return reject(enqueued.rejection, enqueued.message, enqueued.rejection === "already_queued" ? 409 : 400);
  }

  // 起動・再開は「作業を再開」と同じく`11.local`を付ける（無人実行との二重起動を防ぐ）。
  // **失敗しても起動自体は妨げない**（`useLocalSessionLaunch`と同じ扱い）
  if (route.kind !== "session") {
    await addIssueLabels(owner, repo, issueNumber, token, [LOCAL_LABEL_NAME]).catch((error) =>
      console.error(`[review-fix-session] ${LOCAL_LABEL_NAME}を付けられませんでした ${repositoryFullName}#${issueNumber}:`, error),
    );
  }

  return { ok: true, route, issueNumber, commentUrl: requestComment.html_url ?? null };
}

function reject(error: string, message: string, status: number): ReviewFixSessionRequestResult {
  return { ok: false, error, message, status };
}

async function enqueueForRoute(params: {
  route: SendableReviewFixSessionRoute;
  launchHost: string | null;
  repositoryFullName: string;
  issueNumber: number;
  userId: string;
}): Promise<{ ok: true } | { ok: false; rejection: string; message: string }> {
  const { route } = params;
  if (route.kind === "session") {
    const result = await enqueueSessionControlJob({
      repositoryFullName: params.repositoryFullName,
      issueNumber: params.issueNumber,
      hostName: route.host,
      kind: "INSTRUCTION",
      instruction: REVIEW_FIX_SESSION_INSTRUCTION,
      // 届いたこと（`succeeded`）を確かめてから確認待ちを外す（#2886と同じ扱い）
      recovery: true,
      requestedByUserId: params.userId,
    });
    return result.ok ? { ok: true } : { ok: false, rejection: result.rejection, message: result.message };
  }
  const result = await enqueueDispatchJob({
    repositoryFullName: params.repositoryFullName,
    issueNumber: params.issueNumber,
    hostName: route.kind === "resume" ? route.host : (params.launchHost ?? ""),
    // 再開は前回と同じエージェントで立てる。新規起動は既定（設定に従う）
    agent: route.kind === "resume" ? route.agent : undefined,
    requestedByUserId: params.userId,
  });
  return result.ok ? { ok: true } : { ok: false, rejection: result.rejection, message: result.message };
}

/** そのリポジトリを実行できるオンラインのホストが1台だけなら、その名前を返す */
export async function pickLaunchHost(repositoryFullName: string): Promise<string | null> {
  const now = new Date();
  const hosts = await db.dispatchHost.findMany({ select: { name: true, lastSeenAt: true, repositories: true } });
  const candidates = hosts.filter(
    (host) =>
      isDispatchHostOnline(host.lastSeenAt, now) &&
      parseDispatchHostRepositories(host.repositories).includes(repositoryFullName),
  );
  return candidates.length === 1 ? candidates[0].name : null;
}
