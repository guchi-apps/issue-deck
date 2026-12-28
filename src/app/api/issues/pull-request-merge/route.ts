import { NextResponse, type NextRequest } from "next/server";

import { requireUserId } from "@/lib/auth-user";
import { db } from "@/lib/db";
import { fetchPullRequest, mergePullRequest } from "@/lib/github/actions-api";
import { withGithubApiFeature } from "@/lib/github/api-usage";
import { getInstallationToken } from "@/lib/github/app-auth";
import { evaluateReviewMergeGuard } from "@/lib/github/review-merge-guard";
import { recordDeployLaunchWatch } from "@/lib/github/deploy-launch-watch";
import { GithubApiError } from "@/lib/github/issues-api";
import { describeMergeFailure, MERGE_REJECTION_STATUSES, requiredCheckNameOf } from "@/lib/github/merge-failure";
import { fetchMergeFailureCheck } from "@/lib/github/merge-failure-check";
import { previewModeGuard } from "@/lib/preview-mode";
import { supportsPublishFlow } from "@/lib/publish-flow/branch";
import { isActivePublicationPullRequest } from "@/lib/publish-flow/flow-setting";
import { isRcReleaseCandidateHeadRef } from "@/lib/release-branch";
import { RELEASE_BRANCH_PREFIX } from "@/lib/pull-request-list";

async function findRepository(userId: string, owner: string, repo: string) {
  return db.repository.findFirst({
    where: {
      fullName: `${owner}/${repo}`,
      installation: { userInstallations: { some: { userId } } },
    },
    include: { installation: true },
  });
}

export function POST(request: NextRequest) {
  const guard = previewModeGuard();
  if (guard) return guard;
  return withGithubApiFeature("pull_request_merge", () => handlePOST(request));
}

async function handlePOST(request: NextRequest) {
  const userId = await requireUserId();
  if (!userId) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const body: { owner?: string; repo?: string; number?: number; acknowledgeReviewSha?: string } = await request
    .json()
    .catch(() => ({}));
  const { owner, repo, number } = body;

  if (!owner || !repo || !number || Number.isNaN(Number(number))) {
    return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  }

  const repository = await findRepository(userId, owner, repo);
  if (!repository) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  try {
    const token = await getInstallationToken(repository.installation.installationId);

    let expectedHeadSha: string | undefined;
    const pr = await fetchPullRequest(owner, repo, Number(number), token);
    // 新方式の公開フロー（#5713）が進めているPRは、点検を飛ばして手動でマージさせない
    if (pr.base?.ref === "main" && (await isActivePublicationPullRequest(`${owner}/${repo}`, Number(number)))) {
      return NextResponse.json(
        { error: "publish_flow_managed", message: "「公開する」で進行中のPRです。公開の画面で進行状況を確認してください" },
        { status: 409 },
      );
    }
    // 旧方式のリリースPR（`release-rc/*`・`release-main/v*`）は、検証ゲートを持つ旧経路が無くなったため
    // 通常のPRとして手動マージさせない。公開は画面の「公開する」から新しく始める（#6536）
    if (
      pr.base?.ref === "main" &&
      supportsPublishFlow(`${owner}/${repo}`) &&
      (isRcReleaseCandidateHeadRef(pr.head.ref ?? "") || (pr.head.ref ?? "").startsWith(RELEASE_BRANCH_PREFIX))
    ) {
      return NextResponse.json(
        { error: "legacy_release_pr", message: "旧方式のリリースPRはマージできません。PRを閉じて、公開の画面の「公開する」から公開してください" },
        { status: 409 },
      );
    }
    // 要修正・要確認の判定が残るPRは、このHEADへの明示確認が無い限り通さない（#4377）。
    // 画面を介さない要求でも効く。
    const reviewGuard = evaluateReviewMergeGuard({
      body: pr.body,
      headSha: pr.head.sha,
      acknowledgeReviewSha: body.acknowledgeReviewSha,
    });
    if (reviewGuard.status !== "ok") {
      return NextResponse.json({ error: reviewGuard.status, ...reviewGuard }, { status: 409 });
    }
    if (body.acknowledgeReviewSha) {
      console.warn(
        `[POST /api/issues/pull-request-merge] ${owner}/${repo}#${number} 要修正の判定を明示確認のうえマージ (head=${pr.head.sha})`,
      );
    }

    // 明示確認したときは、HEADが確認時から動いていないことをGitHubにも保証させる（追いコミットを巻き込まない）
    if (body.acknowledgeReviewSha) expectedHeadSha ??= pr.head.sha;
    let merged: Awaited<ReturnType<typeof mergePullRequest>>;
    try {
      merged = await mergePullRequest(owner, repo, Number(number), token, expectedHeadSha);
    } catch (error) {
      // GitHubがマージを拒んだときは、生の応答ではなく理由と次の操作を返す（#4878）。
      // 401・5xxなどは従来の`github_api_error`のまま（再ログイン案内などを崩さない）
      if (!(error instanceof GithubApiError) || !MERGE_REJECTION_STATUSES.has(error.status)) throw error;
      console.warn(`[POST /api/issues/pull-request-merge] ${owner}/${repo}#${number} GitHubがマージを拒否:`, error.message);
      const checkName = requiredCheckNameOf(error.responseBody);
      const check = checkName ? await fetchMergeFailureCheck(owner, repo, pr.head.sha, checkName, token) : null;
      const failure = describeMergeFailure({
        status: error.status,
        body: error.responseBody,
        pullRequest: {
          state: pr.state,
          merged: pr.merged,
          draft: pr.draft,
          autoMerge: pr.auto_merge != null,
          baseRef: pr.base?.ref,
        },
        check,
      });
      return NextResponse.json({ error: "merge_rejected", message: failure.title, failure }, { status: 409 });
    }

    // mainへのマージなら、本番デプロイが本当に起動したかを見張る行を1つ置く（#2703）。
    // **GitHubはマージのイベントを配送し損ねることがあり**、そのときはワークフローの定義が
    // 正しくても`deploy.yml`の実行が1件も作られない（myroom#315。mainへのマージ55件中1件）。
    // 実際の見張りはpollerが叩く巡回（`/api/repositories/deploy-launch-sweep`）が行う。
    //
    // **ここで失敗してもマージは成功として返す。** 見張りが立たないだけで、マージそのものは
    // 済んでおり、押し直させると二重マージを試みることになる。
    let deployLaunchWatched = false;
    try {
      deployLaunchWatched = await recordDeployLaunchWatch({
        owner,
        repo,
        pullRequestNumber: Number(number),
        mergeCommitSha: merged.sha,
        token,
      });
    } catch (error) {
      console.error(
        `[POST /api/issues/pull-request-merge] 見張りの記録に失敗しました ${owner}/${repo}#${number}:`,
        error,
      );
    }

    return NextResponse.json({ ok: true, deployLaunchWatched });
  } catch (error) {
    if (error instanceof GithubApiError && error.status === 404) {
      return NextResponse.json({ error: "not_found" }, { status: 404 });
    }
    console.error(`[POST /api/issues/pull-request-merge] ${owner}/${repo}#${number}:`, error);
    return NextResponse.json(
      { error: "github_api_error", message: error instanceof Error ? error.message : String(error) },
      { status: 502 },
    );
  }
}
