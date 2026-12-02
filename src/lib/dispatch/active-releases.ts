/**
 * 進行中の本番リリースの読み出し（#5830）。**DBだけで引き、GitHubは呼ばない**——実行状況は
 * 数秒〜20秒おきに取り直すため。表示の組み立ては`release-activity-rows.ts`（純関数）が持つ。
 */

import { db } from "@/lib/db";
import type {
  ActiveReleaseView,
  DispatchReleaseState,
  ReleaseFixJobInfo,
} from "@/lib/dispatch/release-activity-rows";
import {
  PUBLISH_CHECK_LABELS,
  type PublishCheckKind,
  type PublishStatus,
  type PublishStep,
} from "@/lib/publish-flow/types";
import { parseRcPhase, RC_STATUS_LABEL, type RcPhase } from "@/lib/release-rc";

const CHECK_STATE_TEXT: Readonly<Record<string, string>> = {
  passed: "合格",
  waiting: "確認中",
  failed: "失敗",
};

/** 旧RC方式は検証結果まで引かず、記録している段階だけを出す */
const CANDIDATE_PHASE_LABELS: Readonly<Record<RcPhase, string>> = {
  creating: RC_STATUS_LABEL.creating,
  review: "検証・修正中",
  preparing: RC_STATUS_LABEL.preparing,
  awaiting_approval: RC_STATUS_LABEL.awaiting_approval,
  deploying: RC_STATUS_LABEL.deploying,
  verifying_production: RC_STATUS_LABEL.verifying_production,
  completed: RC_STATUS_LABEL.completed,
  cancelled: RC_STATUS_LABEL.cancelled,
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
    orderBy: { createdAt: "asc" },
  });
  if (rows.length === 0) return [];
  // 新方式へ切り替えたリポジトリに残った古い候補は出さない
  const switched = new Set(
    (await db.publishFlowSetting.findMany({ where: { enabled: true } })).map(
      (setting) => setting.repositoryFullName,
    ),
  );
  return rows
    .filter((row) => !switched.has(row.repositoryFullName))
    .map((row) => {
      const phase = parseRcPhase(row.phase) ?? "review";
      const stopped = row.productionStopReason !== null;
      const yourTurn = stopped || phase === "awaiting_approval";
      return {
        id: row.id,
        repositoryFullName: row.repositoryFullName,
        label: `候補 #${row.sequence}（旧方式）`,
        source: "candidate",
        status: yourTurn ? "your_turn" : "running",
        statusLabel: stopped ? RC_STATUS_LABEL.production_stopped : CANDIDATE_PHASE_LABELS[phase],
        step: null,
        note: null,
        pullRequestNumber: null,
        checks: [],
      };
    });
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
