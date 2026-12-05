/**
 * 公開画面（#5715）の「未公開の変更」。ブランチ画面と同じ材料（`BranchFlowRepository`）から、
 * developへ入ってまだmainへ届いていない作業PRを拾う。追加のGitHub APIは使わない。
 */
import { MERGED_TO_MAIN_GROUP_KEY } from "@/lib/branch-flow";
import { isReleaseHeadRef } from "@/lib/publish-flow/branch";
import type { BranchFlowRepository } from "@/types/branch-flow";

export type PublishPendingChange = { number: number; title: string };

/** 版上げ・リリースのPRは「変更」として数えない */
function isWorkPullRequest(pullRequest: { baseRef: string; headRef: string }): boolean {
  return pullRequest.baseRef === "develop" && !isReleaseHeadRef(pullRequest.headRef);
}

export function publishPendingChanges(
  repository: Pick<BranchFlowRepository, "releaseGroups">,
): PublishPendingChange[] {
  const seen = new Set<number>();
  const changes: PublishPendingChange[] = [];
  for (const group of repository.releaseGroups) {
    if (group.mergedAt !== null || group.key === MERGED_TO_MAIN_GROUP_KEY) continue;
    for (const lane of group.lanes) {
      for (const pullRequest of lane.pullRequests) {
        if (!pullRequest.merged || !isWorkPullRequest(pullRequest) || seen.has(pullRequest.number)) continue;
        seen.add(pullRequest.number);
        changes.push({ number: pullRequest.number, title: pullRequest.title });
      }
    }
  }
  return changes.sort((a, b) => b.number - a.number);
}

/** PR番号からタイトルを引く（完了画面の「公開した内容」。取得範囲に無ければnull） */
export function pullRequestTitleLookup(
  repository: Pick<BranchFlowRepository, "releaseGroups" | "activeLanes">,
): (number: number) => string | null {
  const titles = new Map<number, string>();
  const lanes = [...repository.activeLanes, ...repository.releaseGroups.flatMap((group) => group.lanes)];
  for (const lane of lanes) for (const pullRequest of lane.pullRequests) titles.set(pullRequest.number, pullRequest.title);
  return (number) => titles.get(number) ?? null;
}
