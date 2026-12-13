import { areAllRepositoriesPublic } from "@/lib/claude/deepseek";
import { db } from "@/lib/db";
import {
  readReviewDeepSeekSetting,
  reviewDeepSeekModelFor,
  type ReviewDeepSeekModel,
  type ReviewDeepSeekSetting,
  type ReviewDeepSeekTarget,
} from "@/lib/review-deepseek";

/**
 * このレビューのジョブをDeepSeekで回すなら、そのモデル。設定が対象外・対象リポジトリが公開と
 * 確かめられない（判定の失敗を含む）ときはnull（従来どおりのモデルで積む）。
 */
export async function resolveReviewDeepSeekModel(
  target: ReviewDeepSeekTarget,
  repositoryFullName: string,
  deps: {
    readSetting?: () => Promise<ReviewDeepSeekSetting>;
    isPublic?: (repositories: readonly string[]) => Promise<boolean>;
  } = {},
): Promise<ReviewDeepSeekModel | null> {
  const setting = await (deps.readSetting ?? loadReviewDeepSeekSetting)().catch(() => null);
  if (!setting) return null;
  const model = reviewDeepSeekModelFor(setting, target);
  if (!model) return null;
  const isPublic = await (deps.isPublic ?? areAllRepositoriesPublic)([repositoryFullName]);
  return isPublic ? model : null;
}

export async function loadReviewDeepSeekSetting(): Promise<ReviewDeepSeekSetting> {
  const row = await db.appSetting.findUnique({
    where: { id: 1 },
    select: { reviewDeepSeekModel: true, reviewDeepSeekTargets: true },
  });
  return readReviewDeepSeekSetting(row);
}
