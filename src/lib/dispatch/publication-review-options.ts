import { CLAUDE_LOCAL_MODEL_DEFAULT, CODEX_MODEL_DEFAULT } from "@/lib/app-settings";
import { db } from "@/lib/db";
import { publicationReviewAssignee } from "@/lib/dispatch/publication-review-model";
import { pickReleaseReviewHost, withDeepSeekReviewer } from "@/lib/dispatch/release-review-jobs";
import { resolveReviewDeepSeekModel } from "@/lib/review-deepseek-server";
import {
  describeReleaseReviewAssignee,
  resolveReleaseReviewAssignee,
  type ReleaseReviewAssignee,
} from "@/lib/release-review-assignee";
import { readReleaseReviewTarget } from "@/lib/release-review-execution";

export type PublicationReviewOptions = {
  /** 「設定のまま」のときの担当 */
  settingLabel: string;
  /** 選び方ごとの、全体レビューを実行できるホストが無いリポジトリ */
  unavailable: { default: string[]; claude: string[]; codex: string[] };
};

/**
 * 公開の確認に出す内容（#6788）。「実行できるホストが無い」は、ジョブを積むときと同じ選び方
 * （`pickReleaseReviewHost`）でリポジトリごとに判定する
 */
export async function loadPublicationReviewOptions(
  repositoryFullNames: string[],
  now: Date = new Date(),
): Promise<PublicationReviewOptions> {
  const setting = await db.appSetting.findUnique({ where: { id: 1 } });
  const target = readReleaseReviewTarget(setting);
  const inherited = resolveReleaseReviewAssignee(setting);
  const unavailable: PublicationReviewOptions["unavailable"] = { default: [], claude: [], codex: [] };
  let deepSeek = false;
  for (const repo of repositoryFullNames) {
    const deepSeekModel = await resolveReviewDeepSeekModel("release_review", repo);
    if (deepSeekModel) deepSeek = true;
    const assignees: Record<keyof typeof unavailable, ReleaseReviewAssignee> = {
      default: withDeepSeekReviewer(inherited, deepSeekModel),
      claude: publicationReviewAssignee({ agent: "claude", model: CLAUDE_LOCAL_MODEL_DEFAULT }, setting),
      codex: publicationReviewAssignee({ agent: "codex", model: CODEX_MODEL_DEFAULT }, setting),
    };
    for (const key of ["default", "claude", "codex"] as const) {
      const picked = await pickReleaseReviewHost(repo, assignees[key], now, undefined, undefined, target);
      if (picked.host === null) unavailable[key].push(repo);
    }
  }
  const label = describeReleaseReviewAssignee(inherited);
  return { settingLabel: deepSeek ? `${label}・公開リポジトリはDeepSeek` : label, unavailable };
}
