import { after, NextResponse, type NextRequest } from "next/server";

import { requireUserId } from "@/lib/auth-user";
import { db } from "@/lib/db";
import { BULK_RESERVE_MODEL_DEFAULT, encodeBulkReserveModel, parseBulkReserveModelChoice } from "@/lib/app-settings";
import { withGithubApiFeature } from "@/lib/github/api-usage";
import { previewModeGuard } from "@/lib/preview-mode";
import {
  advancePublication,
  answerPublication,
  cancelPublication,
  confirmPublication,
  startHotfixFromDeployFailure,
  startPublication,
} from "@/lib/publish-flow/advance";
import { supportsPublishFlow } from "@/lib/publish-flow/branch";
import { loadPublishFlowView } from "@/lib/publish-flow/view";
import { isBumpKind } from "@/lib/semver-bump";

/**
 * 新方式の公開フロー（#5713）の画面用API。
 *
 * - `GET ?repo=owner/name`: 直近の公開
 * - `POST {repo, action: "start"|"hotfix"|"cancel"|"confirm"|"answer", publicationId?,
 *   questionId?, choice?, text?, bump?, reviewModel?}`。`bump`（`major`|`minor`|`patch`）は`start`の版の上げ方（#5715）。`reviewModel`（`<agent>:<model>`）はその公開の全体レビューのAI（#6788。省略は設定に従う）。`hotfix`は公開の外で起きたデプロイ失敗を、修正だけの公開として直す（#5715。`text`は直し方の指示）
 */
async function canAccess(userId: string, fullName: string): Promise<boolean> {
  const repository = await db.repository.findFirst({
    where: { fullName, installation: { userInstallations: { some: { userId } } } },
    select: { id: true },
  });
  return repository !== null;
}

export async function GET(request: NextRequest) {
  const userId = await requireUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const repo = request.nextUrl.searchParams.get("repo") ?? "";
  if (!(await canAccess(userId, repo))) return NextResponse.json({ error: "not_found" }, { status: 404 });
  return NextResponse.json(await loadPublishFlowView(repo), { headers: { "Cache-Control": "no-store" } });
}

export function POST(request: NextRequest) {
  const guard = previewModeGuard();
  if (guard) return guard;
  return withGithubApiFeature("publish_flow", () => handlePOST(request));
}

async function handlePOST(request: NextRequest) {
  const userId = await requireUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const payload = await request.json().catch(() => null);
  const repo = typeof payload?.repo === "string" ? payload.repo : "";
  const action = payload?.action;
  const publicationId = typeof payload?.publicationId === "string" ? payload.publicationId : "";
  if (!supportsPublishFlow(repo) || !(await canAccess(userId, repo))) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  try {
    // 中止・確認・回答は、このリポジトリの公開だけを対象にする
    if (action === "cancel" || action === "confirm" || action === "answer") {
      const owned = await db.publication.findFirst({ where: { id: publicationId, repositoryFullName: repo }, select: { id: true } });
      if (!owned) return NextResponse.json({ error: "not_found" }, { status: 404 });
    } else if (action !== "start" && action !== "hotfix") {
      return NextResponse.json({ error: "invalid_request" }, { status: 400 });
    }

    const reviewModel = parseBulkReserveModelChoice(payload.reviewModel ?? BULK_RESERVE_MODEL_DEFAULT);
    if (action === "start" && reviewModel === undefined) {
      return NextResponse.json({ error: "invalid_request", message: "全体レビューのAIの指定が不正です" }, { status: 400 });
    }

    const result =
      action === "start"
        ? await startPublication(repo, userId, isBumpKind(payload.bump) ? payload.bump : null, {
            reviewModel: reviewModel ? encodeBulkReserveModel(reviewModel) : null,
          })
        : action === "hotfix"
          ? await startHotfixFromDeployFailure(repo, userId, typeof payload.text === "string" && payload.text.trim() !== "" ? payload.text.trim().slice(0, 2000) : null)
        : action === "cancel"
          ? await cancelPublication(publicationId)
          : action === "answer"
            ? await answerPublication(publicationId, {
                questionId: typeof payload.questionId === "string" ? payload.questionId : "",
                choice: typeof payload.choice === "string" && payload.choice !== "" ? payload.choice : null,
                text: typeof payload.text === "string" && payload.text.trim() !== "" ? payload.text.trim().slice(0, 2000) : null,
                userId,
              })
            : await confirmPublication(publicationId, userId);
    if (!result.ok) return NextResponse.json({ error: "refused", message: result.message }, { status: result.status });
    // 人が「公開する」を押したら、以前の無効の記録を解いて自動公開の対象へ戻す（#6536）
    if (action === "start") {
      await db.publishFlowSetting.updateMany({ where: { repositoryFullName: repo, enabled: false }, data: { enabled: true } });
    }
    // ブランチ作成や点検の依頼は応答を返してから進める
    if (action !== "cancel") after(() => withGithubApiFeature("publish_flow", () => advancePublication(result.publicationId)));
    return NextResponse.json(await loadPublishFlowView(repo));
  } catch (error) {
    console.error("[POST /api/repositories/publish-flow]", repo, error);
    return NextResponse.json(
      { error: "github_api_error", message: error instanceof Error ? error.message : String(error) },
      { status: 502 },
    );
  }
}
