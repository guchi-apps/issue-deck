"use client";

import { CiWorkflowProgress } from "@/components/dashboard/ci-workflow-progress";
import { PullRequestMergeChecks } from "@/components/dashboard/pull-request-merge-checks";
import {
  buildMergeChecks,
  cellsFromSummary,
  iosPrecheckCheck,
  type IosPrecheckInput,
} from "@/lib/pull-request-merge-checks";
import { NO_RELEASE_CELLS } from "@/lib/release-candidate-checks";
import type { PullRequestSummary } from "@/types/pull-request";

type StripProps = {
  pullRequest: PullRequestSummary;
  onOpenPullRequest?: (() => void) | null;
  pullRequestEvidenceLabel?: string;
  /**
   * このPRのiOS事前検証（#4882）。渡したときだけ4項目目の「iOS」を足す（PR詳細）。
   * 省略時（PR一覧・ブランチ画面）は従来どおり3項目。`"loading"`は詳細の取得前
   */
  iosPrecheck?: IosPrecheckInput;
  /** 「CI」の詳細にワークフロー別の内訳を足す（PR一覧。#6537） */
  showCiBreakdown?: boolean;
  openKey?: string | null;
  onOpenKeyChange?: (key: string | null) => void;
  className?: string;
};

/**
 * PR詳細・PR一覧・ブランチ画面で共通のチェック（#4366）。「このPR」の3項目（CI・コード・競合）だけを出し、
 * PR詳細だけは、このPRのiOS事前検証を4項目目として足す（#4882）。
 *
 * @param onOpenPullRequest 個別PRの詳細を開く。省略時は証跡の導線を出さない（既に詳細を開いている画面）
 */
export function PullRequestChecksStrip({
  pullRequest,
  onOpenPullRequest,
  pullRequestEvidenceLabel,
  iosPrecheck,
  showCiBreakdown = false,
  openKey,
  onOpenKeyChange,
  className,
}: StripProps) {
  const own = buildMergeChecks({ ...cellsFromSummary(pullRequest), release: NO_RELEASE_CELLS }).filter(
    (check) => !check.common,
  );
  const checks =
    iosPrecheck === undefined
      ? own
      : [...own, iosPrecheckCheck(iosPrecheck, { closed: pullRequest.merged || pullRequest.state === "closed" })];
  return (
    <PullRequestMergeChecks
      className={className}
      ownOnly
      pullRequestEvidenceLabel={pullRequestEvidenceLabel}
      checks={checks}
      openKey={openKey}
      onOpenKeyChange={onOpenKeyChange}
      ciDetail={
        // 内訳を作れないPR（未実行・取得不可・100件超）は、状態と理由の説明だけを出す
        showCiBreakdown && pullRequest.state === "open" && !pullRequest.draft && pullRequest.ciChecks.length > 0 ? (
          <CiWorkflowProgress repositoryFullName={pullRequest.repositoryFullName} checks={pullRequest.ciChecks} />
        ) : null
      }
      candidate={null}
      onOpenPullRequest={onOpenPullRequest ?? null}
      onOpenCandidate={null}
    />
  );
}
