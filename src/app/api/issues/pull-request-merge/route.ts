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
import { isActivePublicationPullRequest } from "@/lib/publish-flow/flow-setting";
import {
  evaluateReleaseMergeGate,
  evaluateReleaseVerificationWait,
  isOnlyAiReviewBlocking,
  isReleasePullRequest,
} from "@/lib/release-merge-gate";
import { isAiReviewWaivedFor } from "@/lib/release-completion";
import { loadReleasePrerequisiteBlockers } from "@/lib/release-prerequisites-run";
import { rcSequenceOf } from "@/lib/release-branch";
import { loadFinalizationSnapshot } from "@/lib/release-finalize-run";
import { decideRcPublish } from "@/lib/release-rc-action";
import { hasActivePublishApproval } from "@/lib/release-publish-approval-run";
import { parseRcPhase } from "@/lib/release-rc";
import { listReleaseVerificationRecords } from "@/lib/release-verification";
import { getReleaseVerificationConfig } from "@/lib/release-verification-config";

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

  const body: { owner?: string; repo?: string; number?: number; acknowledgeVerification?: boolean; acknowledgeReviewSha?: string } = await request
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

    // リリースPR（base=main・head=release-main/v*）だけに、固定内容の検証ゲートを掛ける（#4212）。
    // **表示だけに頼らず、マージ直前にbase/headを取り直して記録のSHAと突き合わせる。**
    // develop向けPR・知見昇格PRなど他のPRは従来どおり。
    let expectedHeadSha: string | undefined;
    // 新方式の候補で、人が全体レビューの結果を承知で公開準備へ進めたか（#4807）
    let aiReviewWaived = false;
    const pr = await fetchPullRequest(owner, repo, Number(number), token);
    // 新方式の公開フロー（#5713）が進めているPRは、点検を飛ばして手動でマージさせない
    if (pr.base?.ref === "main" && (await isActivePublicationPullRequest(`${owner}/${repo}`, Number(number)))) {
      return NextResponse.json(
        { error: "publish_flow_managed", message: "「公開する」で進行中のPRです。公開の画面で進行状況を確認してください" },
        { status: 409 },
      );
    }
    if (pr.base && pr.head.ref && isReleasePullRequest({ baseRef: pr.base.ref, headRef: pr.head.ref })) {
      expectedHeadSha = pr.head.sha;
      // 新方式の候補（`release-rc/<番号>`）は、公開準備が済み（ドラフト解除・バンプ後のheadと一致）るまで公開させない（#4635）。
      // 旧方式（`release-main/*`）にはRC記録が無いので、この検査を掛けず従来のゲートだけで進める
      if (rcSequenceOf(pr.head.ref) !== null) {
        const snapshot = await loadFinalizationSnapshot(`${owner}/${repo}`, Number(number));
        const decision = decideRcPublish({
          phase: snapshot ? parseRcPhase(snapshot.phase) : null,
          draft: pr.draft,
          headMatchesFinalization: snapshot?.applied?.finalHeadSha === pr.head.sha,
          // 公開承認済みの候補は自動公開の系列だけがマージする（手動マージと並べて二重に進めない。#4666）
          publishApproved: snapshot ? await hasActivePublishApproval(snapshot.candidateId).catch(() => false) : false,
        });
        if (!decision.ok) {
          return NextResponse.json({ error: decision.error, next: decision.next, message: decision.message }, { status: 409 });
        }
        aiReviewWaived = isAiReviewWaivedFor(snapshot, pr.head.sha);
      }
      const records = await listReleaseVerificationRecords(`${owner}/${repo}`, Number(number));
      const gate = evaluateReleaseMergeGate({
        current: { baseSha: pr.base.sha, headSha: pr.head.sha },
        records,
        enforced: getReleaseVerificationConfig(`${owner}/${repo}`).enforced,
        // 公開前に終わっていない環境設定などの前提（#4523）。検証の強制とは独立に、手動マージも止める
        prerequisites: await loadReleasePrerequisiteBlockers(`${owner}/${repo}`, Number(number)),
        aiReviewWaived,
      });
      // 統合検証・全体レビューの判定が出るまで待たせる（#4354）。結果では止めず、`enforced`にも依らない。
      // 報告が来ず待ちのまま止まった場合に備え、明示確認（acknowledgeVerification）で上書きできる
      const pending = evaluateReleaseVerificationWait({
        current: { baseSha: pr.base.sha, headSha: pr.head.sha },
        records,
      });
      if (pending.length > 0) {
        if (body.acknowledgeVerification !== true) {
          return NextResponse.json({ error: "release_verification_pending", pending }, { status: 409 });
        }
        console.warn(
          `[POST /api/issues/pull-request-merge] ${owner}/${repo}#${number} 判定待ちの検証を明示確認のうえマージ: ${pending
            .map((b) => b.reason)
            .join(" / ")}`,
        );
      }
      // 統合検証の失敗・未実施・古い結果は確認済みにできない。要確認と、止めているのが全体レビューだけの場合
      // （#4807。全体レビューは公開の必須条件ではない）だけが明示確認（acknowledgeVerification）で通れる
      const aiReviewOnly = gate.prerequisites.length === 0 && isOnlyAiReviewBlocking(gate.views);
      const overridable =
        (gate.status === "needs_confirmation" || (gate.status === "blocked" && aiReviewOnly)) && body.acknowledgeVerification === true;
      if ((gate.status === "blocked" || gate.status === "needs_confirmation") && !overridable) {
        return NextResponse.json(
          { error: "release_verification_required", gate },
          { status: 409 },
        );
      }
      if (overridable) {
        console.warn(
          `[POST /api/issues/pull-request-merge] ${owner}/${repo}#${number} 要確認の検証を明示確認のうえマージ: ${gate.blockers
            .map((b) => b.reason)
            .join(" / ")}`,
        );
      }
    }

    // 要修正・要確認の判定が残るPRは、このHEADへの明示確認が無い限り通さない（#4377）。
    // リリース検証ゲートの後に評価し、`acknowledgeVerification`とは独立。画面を介さない要求でも効く。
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
