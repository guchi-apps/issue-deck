/**
 * 進行中の本番リリースの読み出し（#5830）。**DBだけで引き、GitHubは呼ばない**——実行状況は
 * 数秒〜20秒おきに取り直すため。表示の組み立ては`release-activity-rows.ts`（純関数）が持つ。
 */

import { db } from "@/lib/db";
import {
  describeCandidateActivity,
  type ActiveReleaseView,
  DispatchReleaseState,
  ReleaseFixJobInfo,
} from "@/lib/dispatch/release-activity-rows";
import {
  PUBLISH_CHECK_LABELS,
  type PublishCheckKind,
  type PublishStatus,
  type PublishStep,
} from "@/lib/publish-flow/types";
import type { PublishApprovalStatus } from "@/lib/release-publish-approval";
import { parseRcPhase } from "@/lib/release-rc";
import { findCandidateStalledFix } from "@/lib/release-stalled-fix";

const CHECK_STATE_TEXT: Readonly<Record<string, string>> = {
  passed: "合格",
  waiting: "確認中",
  failed: "失敗",
};

function publicationLabel(publication: { version: string | null; sequence: number }): string {
  return publication.version
    ? `v${publication.version.replace(/^v/, "")}`
    : `公開 #${publication.sequence}`;
}

/** 要求者が連携しているリポジトリ（`listActiveRemoteSessionViews`と同じ範囲。#5840） */
async function listOwnRepositoryNames(userId: string): Promise<string[]> {
  const rows = await db.repository.findMany({
    where: { installation: { userInstallations: { some: { userId } } } },
    select: { fullName: true },
  });
  return rows.map((row) => row.fullName);
}

async function loadPublications(repositoryNames: string[]): Promise<ActiveReleaseView[]> {
  const rows = await db.publication.findMany({
    where: {
      repositoryFullName: { in: repositoryNames },
      status: { in: ["running", "your_turn"] },
    },
    include: {
      checks: true,
      questions: { where: { answeredAt: null }, select: { id: true }, take: 1 },
    },
    orderBy: { createdAt: "asc" },
  });
  return rows.map((row) => {
    const status = row.status as PublishStatus;
    const checks =
      row.step === "check"
        ? row.checks
            .filter((check) => check.headSha === row.headSha && check.baseSha === row.baseSha)
            .map(
              (check) =>
                `${PUBLISH_CHECK_LABELS[check.kind as PublishCheckKind] ?? check.kind} ${CHECK_STATE_TEXT[check.state] ?? check.state}`,
            )
        : [];
    return {
      id: row.id,
      repositoryFullName: row.repositoryFullName,
      label: publicationLabel(row),
      source: "publication",
      status,
      statusLabel: status === "your_turn" ? "あなたの番" : "進行中",
      step: row.step as PublishStep,
      note:
        status === "your_turn"
          ? row.questions.length > 0
            ? "質問への回答を待っています"
            : (row.reason ?? "確認を待っています")
          : null,
      pullRequestNumber: row.pullRequestNumber,
      checks,
    };
  });
}

async function loadCandidates(repositoryNames: string[]): Promise<ActiveReleaseView[]> {
  const rows = await db.releaseCandidate.findMany({
    where: {
      repositoryFullName: { in: repositoryNames },
      phase: { notIn: ["completed", "cancelled"] },
    },
    include: {
      revisions: { where: { status: "applied" }, select: { prNumber: true } },
      // 有効な承認（`activeKey`がある＝`active`・`merging`）だけ。候補ごとに高々1本
      publishApprovals: { where: { activeKey: { not: null } } },
    },
    orderBy: { createdAt: "asc" },
  });
  if (rows.length === 0) return [];
  // 新方式へ切り替えたリポジトリに残った古い候補は出さない
  const switched = new Set(
    (await db.publishFlowSetting.findMany({ where: { enabled: true } })).map(
      (setting) => setting.repositoryFullName,
    ),
  );
  const shown = rows.filter((row) => !switched.has(row.repositoryFullName));
  const runIds = shown.flatMap((row) => row.publishApprovals[0]?.completionRunId ?? []);
  const runs =
    runIds.length > 0
      ? await db.releaseCompletionRun.findMany({
          where: { id: { in: runIds } },
          select: { id: true, status: true },
        })
      : [];
  return Promise.all(
    shown.map(async (row) => {
      const approval = row.publishApprovals[0] ?? null;
      // 修正の停滞は、全自動が動いている候補だけが人の番になる
      const stalledFix =
        row.autoPublishUserId !== null && row.autoPublishStoppedAt === null
          ? await findCandidateStalledFix(row.repositoryFullName, [
              ...new Set(row.revisions.flatMap((revision) => revision.prNumber ?? [])),
            ])
          : null;
      const activity = describeCandidateActivity({
        phase: parseRcPhase(row.phase) ?? "review",
        productionStopped: row.productionStopReason !== null,
        autoPublish:
          row.autoPublishUserId !== null
            ? { stoppedAt: row.autoPublishStoppedAt, stopReason: row.autoPublishStopReason }
            : null,
        stalledFix,
        approval: approval
          ? {
              status: approval.status as PublishApprovalStatus,
              approvedAt: approval.approvedAt,
              runStatus: runs.find((run) => run.id === approval.completionRunId)?.status ?? null,
            }
          : null,
      });
      return {
        id: row.id,
        repositoryFullName: row.repositoryFullName,
        label: `候補 #${row.sequence}（旧方式）`,
        source: "candidate" as const,
        ...activity,
        step: null,
        pullRequestNumber: null,
        checks: [],
      };
    }),
  );
}

async function loadFixJobs(
  jobIds: readonly string[],
  repositoryNames: string[],
): Promise<Record<string, ReleaseFixJobInfo>> {
  if (jobIds.length === 0) return {};
  const fixes = await db.publicationFix.findMany({
    where: {
      jobId: { in: [...jobIds] },
      publication: { repositoryFullName: { in: repositoryNames } },
    },
    select: {
      jobId: true,
      mode: true,
      publication: { select: { version: true, sequence: true } },
    },
  });
  return Object.fromEntries(
    fixes.flatMap((fix) =>
      fix.jobId
        ? [[fix.jobId, { mode: fix.mode, releaseLabel: publicationLabel(fix.publication) }]]
        : [],
    ),
  );
}

/**
 * `releaseFixJobIds`は実行状況に載せる`RELEASE_FIX`ジョブのID。
 * 公開の状態と停止理由は、`userId`が連携しているリポジトリのぶんだけ返す。
 */
export async function loadDispatchReleaseState(
  userId: string,
  releaseFixJobIds: readonly string[],
): Promise<DispatchReleaseState> {
  const repositoryNames = await listOwnRepositoryNames(userId);
  const [publications, candidates, fixJobs] = await Promise.all([
    loadPublications(repositoryNames),
    loadCandidates(repositoryNames),
    loadFixJobs(releaseFixJobIds, repositoryNames),
  ]);
  return { active: [...publications, ...candidates], fixJobs };
}
