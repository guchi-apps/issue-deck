import { BULK_RESERVE_MODEL_DEFAULT, parseBulkReserveModelChoice } from "@/lib/app-settings";
import { db } from "@/lib/db";
import { resolveReleaseReviewAssignee, type ReleaseReviewAssignee } from "@/lib/release-review-assignee";

/**
 * 「公開する」で選んだ全体レビューのAI（`Publication.reviewModel`・#6788）。
 * 全体レビュー・結果の引き継ぎ・自動修正のジョブを積む側が、設定より優先して読む
 */
export async function loadPublicationReviewModel(repositoryFullName: string, prNumber: number) {
  const publication = await db.publication.findFirst({
    where: { repositoryFullName, pullRequestNumber: prNumber },
    orderBy: { sequence: "desc" },
    select: { reviewModel: true },
  });
  return parseBulkReserveModelChoice(publication?.reviewModel ?? BULK_RESERVE_MODEL_DEFAULT) ?? null;
}

/** 選んだAIを担当の形へ直す。`setting`はアプリ内AIのモデル（`appModel`）を埋めるために使う */
export function publicationReviewAssignee(
  choice: NonNullable<Awaited<ReturnType<typeof loadPublicationReviewModel>>>,
  setting: Parameters<typeof resolveReleaseReviewAssignee>[0],
): ReleaseReviewAssignee {
  const { appModel } = resolveReleaseReviewAssignee(setting);
  return choice.agent === "claude"
    ? { agent: "claude", appModel, claudeModel: choice.model, codexModel: null }
    : { agent: "codex", appModel, claudeModel: null, codexModel: choice.model };
}
