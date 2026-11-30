"use client";

import { ReleaseAutoPublishCard } from "@/components/dashboard/release-auto-publish-card";
import { ReleaseRcFinalizePanel } from "@/components/dashboard/release-rc-finalize";
import { useReleaseRc } from "@/hooks/use-release-rc";
import { isRcReleaseCandidateHeadRef } from "@/lib/release-branch";
import type { PullRequestSummary } from "@/types/pull-request";

/** mainへマージ済みの新方式の本番PRか（#5765） */
export function isMergedReleaseCandidate(pullRequest: PullRequestSummary): boolean {
  return pullRequest.kind === "release" && pullRequest.merged && isRcReleaseCandidateHeadRef(pullRequest.headRef);
}

/**
 * マージ後の本番PR詳細の上部。本番公開の全自動の候補だけ、進捗カード（本番反映・稼働確認の内訳）と
 * 稼働版の確認・やり直しを持つ公開準備の欄を出す。マージ前の検証・マージの操作は出さない。
 */
export function ReleaseProductionProgress({ pullRequest }: { pullRequest: PullRequestSummary }) {
  const { repositoryFullName, number } = pullRequest;
  const rc = useReleaseRc(repositoryFullName, number, true);
  const candidate = rc.overview?.candidate ?? null;
  if (!candidate?.autoPublish || candidate.phase === "cancelled") return null;
  const finalization = rc.overview?.finalization ?? null;
  return (
    <div className="-mx-4 flex flex-col gap-3 border-b px-4 py-4 text-xs" data-testid="release-production-progress">
      <ReleaseAutoPublishCard
        candidate={candidate}
        repositoryFullName={repositoryFullName}
        verification={null}
        finalization={finalization}
        onChanged={rc.reload}
      />
      {finalization && (
        <ReleaseRcFinalizePanel candidate={candidate} finalization={finalization} repositoryFullName={repositoryFullName} onChanged={rc.reload} />
      )}
    </div>
  );
}
