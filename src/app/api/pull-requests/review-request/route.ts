import { NextResponse, type NextRequest } from "next/server";

import { requireUserId } from "@/lib/auth-user";
import { db } from "@/lib/db";
import { parseDispatchAgent } from "@/lib/dispatch/dispatch-job";
import { describePrReviewGateState } from "@/lib/dispatch/pr-review";
import { requestPrReviewJob } from "@/lib/dispatch/pr-review-jobs";
import { fetchPullRequest } from "@/lib/github/actions-api";
import { withGithubApiFeature } from "@/lib/github/api-usage";
import { getInstallationToken } from "@/lib/github/app-auth";
import { GithubApiError } from "@/lib/github/issues-api";
import { isMainPrReviewTarget } from "@/lib/main-pr-review-target";
import { previewModeGuard } from "@/lib/preview-mode";

export function POST(request: NextRequest) {
  const guard = previewModeGuard();
  if (guard) return guard;
  return withGithubApiFeature("pull_request_review_request", () => handlePOST(request));
}

/**
 * mainへ直接マージするPRのAIレビューを、担当を選んで依頼する（#6704）。確認ダイアログ・PR詳細のボタン用。
 * 対象はPRを読み直して確かめる。同じHEAD・担当で実行中・判定済みなら新しくは積まない。
 */
async function handlePOST(request: NextRequest) {
  const userId = await requireUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const payload: { owner?: unknown; repo?: unknown; number?: unknown; agent?: unknown } = await request
    .json()
    .catch(() => ({}));
  const { owner, repo, number } = payload;
  const agent = parseDispatchAgent(payload.agent);
  if (
    typeof owner !== "string" ||
    !owner ||
    typeof repo !== "string" ||
    !repo ||
    typeof number !== "number" ||
    !Number.isInteger(number) ||
    number <= 0 ||
    !agent
  ) {
    return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  }
  const repositoryFullName = `${owner}/${repo}`;
  const repository = await db.repository.findFirst({
    where: { fullName: repositoryFullName, installation: { userInstallations: { some: { userId } } } },
    include: { installation: true },
  });
  if (!repository) return NextResponse.json({ error: "not_found" }, { status: 404 });

  try {
    const token = await getInstallationToken(repository.installation.installationId);
    const pullRequest = await fetchPullRequest(owner, repo, number, token);
    const head = pullRequest.head as { sha: string; ref?: string; repo?: { full_name: string } | null };
    if (
      pullRequest.state !== "open" ||
      !pullRequest.base ||
      head.repo?.full_name !== repositoryFullName ||
      !isMainPrReviewTarget({ baseRef: pullRequest.base.ref, headRef: head.ref ?? "" })
    ) {
      return NextResponse.json(
        { error: "not_target", message: "このPRはレビューを依頼できる対象ではありません。" },
        { status: 409 },
      );
    }
    const result = await requestPrReviewJob({
      target: { repositoryFullName, prNumber: number, headSha: head.sha, agent },
      baseSha: pullRequest.base.sha,
      workflowRunId: null,
    });
    if (!result.ok) {
      return NextResponse.json({ error: result.rejection, message: result.message }, { status: 409 });
    }
    return NextResponse.json({ created: result.created, message: describePrReviewGateState(result.gate) });
  } catch (error) {
    if (error instanceof GithubApiError && error.status === 404) {
      return NextResponse.json({ error: "not_found" }, { status: 404 });
    }
    console.error(`[POST /api/pull-requests/review-request] ${repositoryFullName}#${number}:`, error);
    return NextResponse.json(
      { error: "github_api_error", message: "レビューを依頼できませんでした。" },
      { status: 502 },
    );
  }
}
