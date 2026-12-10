/**
 * 公開画面（#5715）の「未公開の変更」。ブランチ画面と同じ材料（`BranchFlowRepository`）から、
 * developへ入ってまだmainへ届いていない作業PRを拾う。追加のGitHub APIは使わない。
 */
import { MERGED_TO_MAIN_GROUP_KEY } from "@/lib/branch-flow";
import { isReleaseHeadRef } from "@/lib/publish-flow/branch";
import type { PublicationView } from "@/lib/publish-flow/types";
import type { BranchFlowReleaseGroup, BranchFlowRepository } from "@/types/branch-flow";

export type PublishPendingChange = { number: number; title: string; mergedAt: string | null };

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
        changes.push({ number: pullRequest.number, title: pullRequest.title, mergedAt: pullRequest.mergedAt });
      }
    }
  }
  return changes.sort((a, b) => b.number - a.number);
}

/**
 * 公開待ちのPR（#6160）。公開作業中に、developにあって今回の公開には入らないもの。公開作業中でなければ
 * 空（未公開の変更として公開画面に出る）。
 *
 * - 修正だけの公開はmainから作るので、未公開の変更は全部が公開待ち
 * - それ以外は「公開の開始後にマージされ、対象（`contents`）に無い」か「公開から外した」もの
 */
export function publishWaitingChanges(
  pending: readonly PublishPendingChange[],
  publication: Pick<PublicationView, "status" | "kind" | "startedAt" | "contents" | "droppedPullRequests"> | null,
): PublishPendingChange[] {
  if (publication?.status !== "running" && publication?.status !== "your_turn") return [];
  if (publication.kind === "hotfix") return [...pending];
  const included = new Set(publication.contents.pullRequests);
  const dropped = new Set(publication.droppedPullRequests);
  const startedAt = Date.parse(publication.startedAt);
  return pending.filter(
    (change) =>
      dropped.has(change.number) ||
      (!included.has(change.number) && change.mergedAt !== null && Date.parse(change.mergedAt) > startedAt),
  );
}

/**
 * 本番へ出た版の束を「公開中のバージョン」と「過去のバージョン」に分ける（#6160）。
 *
 * 修正だけの公開と作業PRの無い版は束を作らないため、いちばん新しい束の版が本番の版と違うことがある。
 * そのときは`live`を持たず（`noWork`）、束はすべて過去へ回す
 */
export function splitLiveReleaseGroups(
  releaseGroups: readonly BranchFlowReleaseGroup[],
  latestVersion: string | null,
): { live: BranchFlowReleaseGroup | null; noWork: boolean; past: BranchFlowReleaseGroup[] } {
  const released = releaseGroups.filter((group) => group.mergedAt !== null);
  const latest = released.find((group) => group.pullRequest?.merged) ?? null;
  const noWork = !!latestVersion && !!latest?.version && latest.version !== latestVersion;
  const live = noWork ? null : latest;
  return { live, noWork, past: released.filter((group) => group !== live) };
}

/**
 * 「公開中のバージョン」の見出し。本番に出ていると言えないとき（デプロイ失敗・前の版へ戻した）は
 * 「最新のバージョン」にして理由を添える。反映の確認中は「公開中」のまま注記する
 */
export function describeLiveVersion(input: {
  version: string | null;
  publication: Pick<PublicationView, "status" | "merged" | "version" | "rollbackTag"> | null;
  deployFailed: boolean;
}): { title: string; note: string | null; failed: boolean } {
  const { publication, version } = input;
  const own = !!publication && (publication.version === null || publication.version === version);
  if (own && publication.rollbackTag) {
    return { title: "最新のバージョン", note: `前の版（${publication.rollbackTag}）へ戻しています`, failed: true };
  }
  if (input.deployFailed) return { title: "最新のバージョン", note: "本番デプロイが失敗しています", failed: true };
  const confirming = own && publication.merged && (publication.status === "running" || publication.status === "your_turn");
  return { title: "公開中のバージョン", note: confirming ? "本番反映を確認中" : null, failed: false };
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
