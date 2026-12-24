import { hasVersionCheck } from "@/lib/deploy-version-check";
import type { DeployRecoverySeries } from "@prisma/client";

import { resolveAiExecutionAgent } from "@/lib/app-settings";
import { sanitizeDeployLog, tailDeployLog } from "@/lib/claude/deploy-failure-analysis";
import {
  classifyDeployFailureLog,
  deployFailureKindLabel,
  isMigrationFailureKind,
  type DeployFailureClassification,
} from "@/lib/deploy-failure-kind";
import { db } from "@/lib/db";
import { addCheckUserWithReason } from "@/lib/dispatch/check-user-labels";
import { isRollbackDeployRunTitle } from "@/lib/deploy-rollback-run";
import { enqueueDispatchJob } from "@/lib/dispatch/jobs";
import { buildDeployRecoveryIssueSection, DEPLOY_FAILURE_FIX_TITLE_PREFIX } from "@/lib/deploy-failure";
import {
  decideDeployRecovery,
  decideDeployRecoveryRelease,
  decideMigrationResolver,
  deployFailureKey,
  deployRecoveryStage,
  DEPLOY_RECOVERY_CAUSE_MARKER_PREFIX,
  DEPLOY_RECOVERY_FIX_PR_MARKER_PREFIX,
  DEPLOY_RECOVERY_MIGRATION_RESOLVER_PATH,
  DEPLOY_RECOVERY_PREPARING_TIMEOUT_MS,
  DEPLOY_RECOVERY_SCOPE,
  DEPLOY_RECOVERY_TTL_MS,
  deployRecoveryRoundsUsed,
  deployRecoverySeriesMarker,
  deployRecoveryStatusLabel,
  deployRecoveryStopReasonLabel,
  isDeployRecoveryActive,
  parseDeployRecoveryCause,
  parseDeployRecoveryFixPullRequest,
  type DeployRecoveryCause,
  type DeployRecoveryDecision,
  type DeployRecoveryReleaseDecision,
  type DeployRecoveryStatus,
  type DeployRunObservation,
} from "@/lib/deploy-recovery-series";
import {
  allowsMainMerge,
  decideManualRecoveryRelease,
  decideRecoveryMainMerge,
  DEPLOY_RECOVERY_PULL_FILES_LIMIT,
  type DeployRecoveryScope,
  type RecoveryMergeObservation,
} from "@/lib/deploy-recovery-main-merge";
import { fetchWorkflowJobLogs, fetchWorkflowRunJobs } from "@/lib/github/actions-api";
import { mergePullRequest } from "@/lib/github/actions-api";
import { getInstallationToken } from "@/lib/github/app-auth";
import { createDeployRecoveryPullRequest, DeployRecoveryConflictError } from "@/lib/github/deploy-recovery-api";
import { GithubApiError } from "@/lib/github/github-api-error";
import {
  addIssueLabels,
  createComment,
  createIssue,
  fetchCommentsForIssue,
  fetchOpenIssuesForRepo,
} from "@/lib/github/issues-api";
import { LOCAL_LABEL_NAME } from "@/lib/github/project-status-dispatch";
import { enrollPullRequestAutoRepairLoop } from "@/lib/github/pull-request-auto-repair-start";
import {
  fetchLatestDeployWorkflowRun,
  fetchMainHeadSha,
  fetchPackageVersion,
  fetchPullRequestCiState,
} from "@/lib/github/release-api";
import { GITHUB_API, githubFetch } from "@/lib/github/request";
import { isTrustedGithubAuthor } from "@/lib/github/trusted-author";
import { isUniqueConstraintError } from "@/lib/prisma-error";
import { observeSuccessorProof } from "@/lib/release-production-stop-run";

/**
 * 本番デプロイ失敗からの復旧系列（#3998）の外部操作。判断は`deploy-recovery-series.ts`の純関数が持つ。
 *
 * **再起動しても続きから進められる形にする。** 進行はすべてDBの行（`DeployRecoverySeries`）に置き、
 * 外部操作の前後で記録する。記録に失敗して同じ操作をやり直しても重複しないよう、修正Issueは本文の
 * マーカーで探し直し、dispatchは`DispatchJob.activeKey`の二重起動防止に任せる。
 */

const DEPLOY_WORKFLOW_PATH = ".github/workflows/deploy.yml";
const SWEEP_INTERVAL_MS = 30 * 1000;
const LOG_EXCERPT_MAX_LENGTH = 3000;
const CHECK_USER_LABELS = ["00.check-user", "01.check-blocked"];
/** 修正がdevelopへマージされた後の状態。停止してもdevelopへの自動マージを止める対象が無い */
const DEVELOP_MERGED_STATUSES: readonly string[] = ["awaiting_main_merge", "awaiting_release", "releasing", "verifying"];

type SeriesRow = DeployRecoverySeries;

export type DeployRecoverySeriesView = {
  id: string;
  repositoryFullName: string;
  status: string;
  statusLabel: string;
  /** 6段階の現在位置（0〜5）。止まっている（要対応・停止）ときは-1 */
  stageIndex: number;
  stageLabel: string;
  active: boolean;
  failedRunId: number;
  failedRunAttempt: number;
  failedRunUrl: string;
  failedSha: string;
  scope: string;
  recoveryPullRequestNumber: number | null;
  expiresAt: string;
  issueNumber: number | null;
  pullRequestNumber: number | null;
  cause: string | null;
  repairRoundsUsed: number;
  stopReason: string | null;
  stopMessage: string | null;
  releaseSha: string | null;
  releaseRunUrl: string | null;
  releaseAttempts: number;
  recoveredAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export function toDeployRecoverySeriesView(row: SeriesRow): DeployRecoverySeriesView {
  return {
    id: row.id,
    repositoryFullName: row.repositoryFullName,
    status: row.status,
    statusLabel: deployRecoveryStatusLabel(row.status),
    stageIndex: deployRecoveryStage(row.status).index,
    stageLabel: deployRecoveryStage(row.status).label,
    active: isDeployRecoveryActive(row.status),
    failedRunId: Number(row.failedRunId),
    failedRunAttempt: row.failedRunAttempt,
    failedRunUrl: row.failedRunUrl,
    failedSha: row.failedSha,
    scope: row.scope,
    recoveryPullRequestNumber: row.recoveryPullRequestNumber,
    expiresAt: row.expiresAt.toISOString(),
    issueNumber: row.issueNumber,
    pullRequestNumber: row.pullRequestNumber,
    cause: row.cause,
    repairRoundsUsed: row.repairRoundsUsed,
    stopReason: row.stopReason,
    stopMessage: deployRecoveryStopReasonLabel(row.stopReason, row.stopDetail),
    releaseSha: row.releaseSha,
    releaseRunUrl: row.releaseRunUrl,
    releaseAttempts: row.releaseAttempts,
    recoveredAt: row.recoveredAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * いまの世代（調査→修正の1周）の始まり。本番反映後の失敗で調査へ戻したときは、前の世代でマージ済みの
 * 修正PRを「今回の修正」と読み違えないよう、再起動した時刻（`dispatchedAt`）より前のPRは数えない。
 */
function generationStart(series: Pick<SeriesRow, "dispatchedAt" | "createdAt">): Date {
  return series.dispatchedAt ?? series.createdAt;
}

function splitFullName(fullName: string): [string, string] {
  const [owner, repo] = fullName.split("/");
  return [owner ?? "", repo ?? ""];
}

async function requestJson<T>(url: string, token: string): Promise<T> {
  const response = await githubFetch(url, token);
  if (!response.ok) {
    throw new GithubApiError(response.status, `GitHub API request failed: ${response.status} ${url}`);
  }
  return response.json();
}

type GithubWorkflowRun = {
  id: number;
  path?: string;
  status: string;
  conclusion: string | null;
  html_url: string;
  head_sha: string;
  head_branch: string | null;
  run_attempt?: number;
  display_title?: string;
};

export type StartDeployRecoveryResult =
  | { ok: true; series: DeployRecoverySeriesView; created: boolean }
  | { ok: false; error: "deploy_not_failed" | "not_latest_failure" | "series_active"; series?: DeployRecoverySeriesView };

/**
 * 「AIに修正を依頼」の開始（#3998）。**対象の失敗はサーバーがGitHubから読み直す。** 画面が送るのは
 * run idだけで、それが`deploy.yml`の最新の実行であり、失敗していることをここで確かめる。
 *
 * 同じ失敗（run・attempt）で押し直しても同じ系列を返す。同じリポジトリで別の系列が進行中なら
 * 新しく始めない（`activeKey`の一意制約で原子的に弾く）。修正Issueの作成と実装の起動は、
 * 次のpollerの巡回（`runDeployRecoverySweep`）が行う。
 */
export async function startDeployRecoverySeries(params: {
  repositoryFullName: string;
  runId: number;
  userId: string;
  token: string;
  /** 開始者が許可する範囲。省略時はdevelopまで（mainへの自動マージは開始者が選んだときだけ） */
  scope?: DeployRecoveryScope;
  now?: Date;
}): Promise<StartDeployRecoveryResult> {
  const now = params.now ?? new Date();
  const [owner, repo] = splitFullName(params.repositoryFullName);
  const run = await requestJson<GithubWorkflowRun>(
    `${GITHUB_API}/repos/${owner}/${repo}/actions/runs/${params.runId}`,
    params.token,
  );
  if (
    run.path?.split("@")[0] !== DEPLOY_WORKFLOW_PATH ||
    run.status !== "completed" ||
    (run.conclusion !== "failure" && run.conclusion !== "timed_out")
  ) {
    return { ok: false, error: "deploy_not_failed" };
  }
  // 古い失敗から始めない。すでに後続の実行が成功・進行していれば、その失敗は直す対象ではない。
  const latest = await fetchLatestDeployWorkflowRun(owner, repo, params.token);
  if (latest?.id !== run.id) return { ok: false, error: "not_latest_failure" };

  const failureKey = {
    repositoryFullName: params.repositoryFullName,
    environment: "production",
    failedRunId: BigInt(run.id),
    failedRunAttempt: run.run_attempt ?? 1,
  };
  const existing = await db.deployRecoverySeries.findUnique({
    where: { repositoryFullName_environment_failedRunId_failedRunAttempt: failureKey },
  });
  if (existing) return { ok: true, series: toDeployRecoverySeriesView(existing), created: false };

  const failedVersion = await fetchPackageVersion(owner, repo, run.head_sha, params.token).catch(() => null);
  try {
    const created = await db.deployRecoverySeries.create({
      data: {
        ...failureKey,
        failedSha: run.head_sha,
        failedRunUrl: run.html_url,
        failedVersion,
        status: "starting",
        activeKey: params.repositoryFullName,
        startedByUserId: params.userId,
        scope: params.scope ?? DEPLOY_RECOVERY_SCOPE,
        expiresAt: new Date(now.getTime() + DEPLOY_RECOVERY_TTL_MS),
      },
    });
    return { ok: true, series: toDeployRecoverySeriesView(created), created: true };
  } catch (error) {
    if (!isUniqueConstraintError(error)) throw error;
    // 同時押しで同じ失敗の行が先にできた場合と、別の失敗の系列が進行中の場合の2通り。
    const same = await db.deployRecoverySeries.findUnique({ where: { repositoryFullName_environment_failedRunId_failedRunAttempt: failureKey } });
    if (same) return { ok: true, series: toDeployRecoverySeriesView(same), created: false };
    const active = await db.deployRecoverySeries.findUnique({ where: { activeKey: params.repositoryFullName } });
    return { ok: false, error: "series_active", series: active ? toDeployRecoverySeriesView(active) : undefined };
  }
}

/** リポジトリの直近の系列（画面表示用）。 */
export async function findLatestDeployRecoverySeries(repositoryFullName: string): Promise<DeployRecoverySeriesView | null> {
  const row = await db.deployRecoverySeries.findFirst({
    where: { repositoryFullName },
    orderBy: { createdAt: "desc" },
  });
  return row ? toDeployRecoverySeriesView(row) : null;
}

/**
 * 本番（main）へ出したマージSHAを記録し、再デプロイの追跡を始める（#4007）。
 * 呼ぶのは限定したmain反映（#4005）で、`awaiting_release`の系列だけが対象。
 *
 * 同じSHAでの呼び直しは何もしない（冪等）。**別の系列が同じリポジトリで進行中なら始めない**
 * （`activeKey`の一意制約で原子的に弾く）。deployの起動そのものは行わない
 * （起動漏れは`deploy-launch`、失敗の再実行は`deploy-retry`が持つ）。
 */
export async function beginDeployRecoveryRelease(params: {
  seriesId: string;
  mergeSha: string;
  now?: Date;
}): Promise<{ ok: boolean; reason?: "not_found" | "not_awaiting_release" | "series_active" }> {
  const now = params.now ?? new Date();
  const row = await db.deployRecoverySeries.findUnique({ where: { id: params.seriesId } });
  if (!row) return { ok: false, reason: "not_found" };
  if (row.releaseSha === params.mergeSha && (row.status === "releasing" || row.status === "verifying" || row.status === "recovered")) {
    return { ok: true };
  }
  if (row.status !== "awaiting_release") return { ok: false, reason: "not_awaiting_release" };
  try {
    const updated = await db.deployRecoverySeries.updateMany({
      where: { id: row.id, status: "awaiting_release" },
      data: {
        status: "releasing",
        activeKey: row.repositoryFullName,
        releaseSha: params.mergeSha,
        releaseStartedAt: now,
        releaseRunId: null,
        releaseRunUrl: null,
        lastSweepAt: null,
      },
    });
    return updated.count === 1 ? { ok: true } : { ok: false, reason: "not_awaiting_release" };
  } catch (error) {
    if (isUniqueConstraintError(error)) return { ok: false, reason: "series_active" };
    throw error;
  }
}

/**
 * 停止（#3998）。**以後この系列から新しい修復・マージ・デプロイを始めない。**
 *
 * 動いている実装セッションやworkflowは取り消せないので、画面にはその旨を出す。修正PRがdevelopへ
 * 自動マージされないよう修正Issueへ`00.check-user`を付け、PRの自動修復系列も止める。
 * 理由は`01.check-merge`にする。`01.check-blocked`はセッションが外せるため、動いている修正
 * セッションが質問して回答を受けると`00.check-user`ごと外れる（#6405）。PRがまだ無くても付ける
 * （あとからできる。画面の文言は`check-user-guidance.ts`が出し分ける）。修正がdevelopへ
 * マージされた後は止める対象が無いので`01.check-blocked`にする（#6414）。
 */
export async function stopDeployRecoverySeries(params: {
  repositoryFullName: string;
  seriesId: string;
  userId: string;
  token: string;
  now?: Date;
}): Promise<DeployRecoverySeriesView | null> {
  const now = params.now ?? new Date();
  const row = await db.deployRecoverySeries.findFirst({
    where: { id: params.seriesId, repositoryFullName: params.repositoryFullName },
  });
  if (!row) return null;
  if (!isDeployRecoveryActive(row.status)) return toDeployRecoverySeriesView(row);
  const reason = DEVELOP_MERGED_STATUSES.includes(row.status) ? "blocked" : "merge";
  await db.deployRecoverySeries.updateMany({
    where: { id: row.id, status: row.status },
    data: {
      status: "stopped",
      activeKey: null,
      stopReason: "stopped_by_user",
      stoppedByUserId: params.userId,
      stoppedAt: now,
    },
  });
  if (row.pullRequestNumber !== null) {
    await db.pullRequestAutoRepairLoop.updateMany({
      where: {
        repositoryFullName: row.repositoryFullName,
        pullRequestNumber: row.pullRequestNumber,
        status: "running",
      },
      data: { status: "stopped", currentKind: null, stopReason: "stopped_by_user" },
    });
  }
  if (row.issueNumber !== null) {
    const [owner, repo] = splitFullName(row.repositoryFullName);
    await addCheckUserWithReason(owner, repo, row.issueNumber, params.token, reason).catch((error: unknown) => {
      console.error("[stopDeployRecoverySeries] 確認待ちラベルを付けられませんでした", row.id, error);
    });
  }
  const updated = await db.deployRecoverySeries.findUnique({ where: { id: row.id } });
  return updated ? toDeployRecoverySeriesView(updated) : null;
}

export type DeployRecoverySweepAction = {
  seriesId: string;
  repositoryFullName: string;
  action: string;
  detail?: string;
};

/**
 * pollerから呼ぶ1巡（#3998）。進行中の系列ごとに、実行権を取ってから観測→判断→適用する。
 * `hostName`は呼んだpollerのホストで、修正の実装はそこで起動する。
 */
export async function runDeployRecoverySweep(params: {
  hostName: string;
  now?: Date;
}): Promise<{ scanned: number; actions: DeployRecoverySweepAction[] }> {
  const now = params.now ?? new Date();
  // 準備中に落ちた系列は準備からやり直す。修正Issueはマーカーで探し直し、dispatchは
  // `activeKey`が二重起動を弾くため、やり直しても重複しない。
  await db.deployRecoverySeries.updateMany({
    where: { status: "preparing", updatedAt: { lt: new Date(now.getTime() - DEPLOY_RECOVERY_PREPARING_TIMEOUT_MS) } },
    data: { status: "starting" },
  });
  // 開始者がdevelopまでしか許可しなかった系列でも、人が復旧PRをマージしたら本番反映の追跡へつなぐ（#4451）。
  const rows = await db.deployRecoverySeries.findMany({
    where: {
      OR: [
        { activeKey: { not: null } },
        { status: "awaiting_release", recoveryPullRequestNumber: { not: null }, stoppedAt: null, expiresAt: { gt: now } },
      ],
    },
  });
  const actions: DeployRecoverySweepAction[] = [];

  for (const stored of rows) {
    // 準備中の行には触れない（触ると`updatedAt`が進み、上の「準備中に落ちた」判定が効かなくなる）。
    if (stored.status === "preparing") continue;
    try {
      // 複数のpollerが同時に来ても1本だけが進める。GitHub APIの消費も系列ごとに30秒に1回へ抑える。
      const claim = await db.deployRecoverySeries.updateMany({
        where: {
          id: stored.id,
          status: stored.status,
          OR: [{ lastSweepAt: null }, { lastSweepAt: { lt: new Date(now.getTime() - SWEEP_INTERVAL_MS) } }],
        },
        data: { lastSweepAt: now },
      });
      if (claim.count !== 1) continue;
      const action = await advanceSeries(stored, params.hostName, now);
      if (action) actions.push({ seriesId: stored.id, repositoryFullName: stored.repositoryFullName, ...action });
    } catch (error) {
      // 1本の障害で他の系列を止めない。次の巡回で再評価する。
      console.error("[runDeployRecoverySweep]", stored.repositoryFullName, stored.id, error);
    }
  }
  return { scanned: rows.length, actions };
}

async function advanceSeries(
  series: SeriesRow,
  hostName: string,
  now: Date,
): Promise<{ action: string; detail?: string } | null> {
  const repository = await db.repository.findFirst({
    where: { fullName: series.repositoryFullName },
    include: { installation: true },
  });
  if (!repository) return null;
  const token = await getInstallationToken(repository.installation.installationId);

  if (series.status === "starting" && now < series.expiresAt) {
    const claimed = await db.deployRecoverySeries.updateMany({
      where: { id: series.id, status: "starting" },
      data: { status: "preparing" },
    });
    if (claimed.count !== 1) return null;
    return prepareSeries(series, token, hostName, now);
  }

  // 系列の外（人が出した別PRなど）で、失敗したコミットを含む版が本番で稼働していれば閉じる（#5633）
  const closed = await closeIfRecoveredElsewhere(series, token);
  if (closed) return closed;

  if (series.status === "awaiting_release") return advanceManualRecovery(series, token, now);
  if (series.status === "awaiting_main_merge") return advanceMainMerge(series, token, now);
  if (series.status === "releasing" || series.status === "verifying") {
    return advanceRelease(series, token, now);
  }

  const observation = await observeSeries(series, token);
  const decision = decideDeployRecovery(
    {
      status: series.status as DeployRecoveryStatus,
      scope: series.scope,
      expiresAt: series.expiresAt,
      dispatchedAt: series.dispatchedAt,
      cause: series.cause as DeployRecoveryCause | null,
      pullRequestNumber: series.pullRequestNumber,
      repairRoundsBase: series.repairRoundsBase,
    },
    { now, ...observation },
  );
  const roundsUsed = deployRecoveryRoundsUsed(series, observation.repairLoop);
  if (roundsUsed !== series.repairRoundsUsed) {
    await db.deployRecoverySeries.update({ where: { id: series.id }, data: { repairRoundsUsed: roundsUsed } });
  }
  return applyDecision(series, decision, token, observation.pullRequest?.headSha ?? null, observation.pullRequest?.mergeCommitSha ?? null);
}

/**
 * 系列の外で本番が復旧したとき、止まった系列を「復旧済み」で閉じる（#5633）。
 *
 * 根拠は、mainの最新のデプロイが成功し、稼働版の照合を含むジョブが通り、失敗したコミットを祖先に持つこと
 * （RCの稼働確認と同じ`observeSuccessorProof`）。系列自身が追っている本番反映のコミット・復旧PRのマージコミットは
 * 本来の復旧として`advanceRelease`が扱うので除く。読めなかったときは閉じない。
 */
async function closeIfRecoveredElsewhere(series: SeriesRow, token: string): Promise<{ action: string; detail?: string } | null> {
  const [owner, repo] = splitFullName(series.repositoryFullName);
  const proof = await observeSuccessorProof(
    { owner, repo, token },
    series.failedSha,
    { excludeShas: [series.releaseSha, series.recoveryMergedSha] },
  ).catch(() => ({ ok: false as const }));
  if (!proof.ok) return null;
  const now = new Date();
  const updated = await db.deployRecoverySeries.updateMany({
    where: { id: series.id, status: series.status },
    data: {
      status: "recovered",
      activeKey: null,
      recoveredAt: now,
      releaseRunUrl: proof.evidence.deployRunUrl,
      stopReason: "recovered_elsewhere",
      stopDetail: proof.evidence.deployRunUrl,
    },
  });
  if (updated.count !== 1) return null;
  if (series.issueNumber !== null) {
    await createComment(owner, repo, series.issueNumber, token, {
      body: [
        "この自動対応の外で本番が復旧したことを確認したため、自動対応を閉じました。再デプロイは不要です。",
        "",
        `- 稼働を確認した版: \`${proof.evidence.successorSha.slice(0, 7)}\`（失敗したコミット \`${series.failedSha.slice(0, 7)}\` を含みます）`,
        `- デプロイ: ${proof.evidence.deployRunUrl}`,
        `- 失敗した実行: ${series.failedRunUrl}`,
        ...(series.recoveryPullRequestNumber !== null ? [`- 復旧PR #${series.recoveryPullRequestNumber} は不要になった可能性があります。確かめて閉じてください`] : []),
        "",
        "<!-- issue-deck-agent:guide -->",
      ].join("\n"),
    }).catch((error: unknown) => console.error("[deploy-recovery] 別経路の復旧コメントに失敗しました", series.id, error));
  }
  return { action: "recovered_elsewhere", detail: proof.evidence.deployRunUrl };
}

/** 本番へ出したあとの追跡（#4007）。判断は`decideDeployRecoveryRelease`、ここは観測と記録だけ。 */
async function advanceRelease(
  series: SeriesRow,
  token: string,
  now: Date,
): Promise<{ action: string; detail?: string } | null> {
  if (!series.releaseSha || !series.releaseStartedAt) {
    // 記録が欠けた系列は復旧済みにできない。人へ渡す。
    return applyReleaseDecision(series, { action: "stop", reason: "release_timed_out" }, token, now);
  }
  const [owner, repo] = splitFullName(series.repositoryFullName);
  const runs = await fetchDeployRunsForSha(owner, repo, series.releaseSha, token);
  const latest = [...runs].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id - a.id)[0];
  // 成功したrunだけ、稼働SHAの一致を確かめた証拠を取りに行く（それ以外ではAPIを消費しない）。
  const versionVerified =
    latest?.status === "completed" && latest.conclusion === "success"
      ? await hasVersionVerification(owner, repo, latest, token)
      : false;
  // 失敗の署名は、失敗が確定する巡回（再実行も失敗した後）だけジョブを読んで作る。
  let failureKey: string | null = null;
  if (latest?.status === "completed" && latest.conclusion !== "success" && latest.conclusion !== "cancelled") {
    const jobs = await fetchWorkflowRunJobs(owner, repo, latest.id, token).catch(() => []);
    failureKey = deployFailureKey(
      latest.conclusion,
      jobs.filter((job) => job.conclusion === "failure").map((job) => job.name ?? "不明"),
    );
  }
  const decision = decideDeployRecoveryRelease(
    {
      releaseSha: series.releaseSha,
      releaseStartedAt: series.releaseStartedAt,
      releaseAttempts: series.releaseAttempts,
      lastFailureKey: series.lastFailureKey,
    },
    { now, runs, versionVerified, failureKey },
  );
  return applyReleaseDecision(series, decision, token, now);
}

export async function fetchDeployRunsForSha(
  owner: string,
  repo: string,
  sha: string,
  token: string,
): Promise<DeployRunObservation[]> {
  // 前の版へ戻すデプロイは、このSHAの版の本番反映ではない（#5748）
  return (await fetchWorkflowRunsForSha(owner, repo, "deploy.yml", sha, token)).filter((run) => !isRollbackDeployRunTitle(run.title));
}

/** 指定したworkflowファイルの、そのコミットのrun（#4713でソース配布の`release-artifacts.yml`にも使う） */
export async function fetchWorkflowRunsForSha(
  owner: string,
  repo: string,
  workflowFile: string,
  sha: string,
  token: string,
): Promise<DeployRunObservation[]> {
  let data: { workflow_runs?: Array<GithubWorkflowRun & { created_at?: string }> };
  try {
    data = await requestJson(
      `${GITHUB_API}/repos/${owner}/${repo}/actions/workflows/${encodeURIComponent(workflowFile)}/runs?head_sha=${encodeURIComponent(sha)}&per_page=20`,
      token,
    );
  } catch (error) {
    // workflowファイルが無いrepo（deploy.ymlを持たないrepoなど）は404になる。例外にせず「runが無い」として返し、
    // 判定側が待機→期限切れの`needs_attention`で人へ渡せるようにする（#4728）
    if (error instanceof GithubApiError && error.status === 404) return [];
    throw error;
  }
  return (data.workflow_runs ?? []).map((run) => ({
    id: run.id,
    htmlUrl: run.html_url,
    createdAt: run.created_at ?? "",
    headSha: run.head_sha,
    status: run.status,
    conclusion: run.conclusion,
    attempt: run.run_attempt ?? 1,
    title: run.display_title,
  }));
}

/**
 * 稼働SHAの一致を確かめた証拠があるか。次の2つが揃うときだけtrue。
 * - そのrunの`deploy`ジョブが成功している
 * - そのコミットの`deploy.yml`が、`/api/app-version`のSHAと突き合わせるヘルスチェックを持つ
 *   （コメントを除いた実行行で、deploy.yml自身の照合かgateへの委譲かを判定する。`deploy-version-check.ts`。無い版のdeployは旧版がHTTP 200を返すだけでも成功になるため証拠にしない）
 */
export async function hasVersionVerification(owner: string, repo: string, run: DeployRunObservation, token: string): Promise<boolean> {
  try {
    const jobs = await fetchWorkflowRunJobs(owner, repo, run.id, token);
    const deployJob = jobs.find((job) => job.name === "deploy");
    if (deployJob?.conclusion !== "success") return false;
    const response = await githubFetch(
      `${GITHUB_API}/repos/${owner}/${repo}/contents/${DEPLOY_WORKFLOW_PATH}?ref=${encodeURIComponent(run.headSha)}`,
      token,
    );
    if (!response.ok) return false;
    const file: { content?: string; encoding?: string } = await response.json();
    const text = Buffer.from(file.content ?? "", file.encoding === "base64" ? "base64" : "utf-8").toString("utf-8");
    return hasVersionCheck(text);
  } catch (error) {
    // 読めなかったことは「確かめられた」ではない。次の巡回でやり直す（上限で人へ渡る）。
    console.error("[deploy-recovery] 稼働版の確認材料を読めませんでした", run.id, error);
    return false;
  }
}

async function applyReleaseDecision(
  series: SeriesRow,
  decision: DeployRecoveryReleaseDecision,
  token: string,
  now: Date,
): Promise<{ action: string; detail?: string } | null> {
  if (decision.action === "wait") return null;

  if (decision.action === "track") {
    const runId = BigInt(decision.run.id);
    if (series.status === decision.status && series.releaseRunId === runId) return null;
    await db.deployRecoverySeries.updateMany({
      where: { id: series.id, status: series.status },
      data: { status: decision.status, releaseRunId: runId, releaseRunUrl: decision.run.htmlUrl },
    });
    return { action: `transition:${decision.status}`, detail: decision.run.htmlUrl };
  }

  if (decision.action === "recovered") {
    const updated = await db.deployRecoverySeries.updateMany({
      where: { id: series.id, status: series.status },
      data: {
        status: "recovered",
        activeKey: null,
        recoveredAt: now,
        releaseRunId: BigInt(decision.run.id),
        releaseRunUrl: decision.run.htmlUrl,
      },
    });
    if (updated.count === 1 && series.issueNumber !== null) {
      const [owner, repo] = splitFullName(series.repositoryFullName);
      await createComment(owner, repo, series.issueNumber, token, {
        body: [
          `本番の復旧を確認しました。稼働中の版が \`${series.releaseSha?.slice(0, 7)}\` と一致しています。`,
          "",
          `- デプロイ: ${decision.run.htmlUrl}`,
          `- 失敗した実行: ${series.failedRunUrl}`,
          "",
          "<!-- issue-deck-agent:guide -->",
        ].join("\n"),
      }).catch((error: unknown) => console.error("[deploy-recovery] 復旧完了のコメントに失敗しました", series.id, error));
    }
    return updated.count === 1 ? { action: "recovered", detail: decision.run.htmlUrl } : null;
  }

  if (decision.action === "requeue") return requeueAfterDeployFailure(series, decision.run, decision.failureKey, token);

  const updated = await db.deployRecoverySeries.updateMany({
    where: { id: series.id, status: series.status },
    data: { status: "needs_attention", activeKey: null, stopReason: decision.reason, stopDetail: decision.detail ?? null },
  });
  if (updated.count === 1) {
    await notifyHandOff(
      series,
      token,
      `本番復旧の確認を止めました。${deployRecoveryStopReasonLabel(decision.reason, decision.detail ?? null) ?? ""}`,
    );
  }
  return { action: `stop:${decision.reason}`, detail: decision.detail };
}

/**
 * 本番反映後のdeployが再実行も失敗したとき、同じ系列を調査へ戻す（#4451）。
 *
 * **新しい系列は作らない。** 修正Issueは同じものを使い、前の世代の記録（修正PR・復旧PR・原因の区分）を消して
 * `starting`へ戻す。次の巡回が同じ`prepareSeries`で実装を起動し直す。状態を先に条件付きで更新して実行権を取るので、
 * 巡回が重なっても二重には戻らない。前の世代の修復回数は`repairRoundsBase`へ繰り入れ、系列全体の上限を守る。
 */
async function requeueAfterDeployFailure(
  series: SeriesRow,
  run: DeployRunObservation,
  failureKey: string,
  token: string,
): Promise<{ action: string; detail?: string } | null> {
  const updated = await db.deployRecoverySeries.updateMany({
    where: { id: series.id, status: series.status, releaseAttempts: series.releaseAttempts },
    data: {
      status: "starting",
      releaseAttempts: series.releaseAttempts + 1,
      lastFailureKey: failureKey,
      cause: null,
      pullRequestNumber: null,
      repairRoundsBase: series.repairRoundsUsed,
      fixMergeCommitSha: null,
      recoveryPullRequestNumber: null,
      recoveryHeadRef: null,
      recoveryHeadSha: null,
      recoveryBaseSha: null,
      recoveryFiles: null,
      recoveryMergedSha: null,
      releaseSha: null,
      releaseStartedAt: null,
      releaseRunId: null,
      releaseRunUrl: null,
      lastSweepAt: null,
    },
  });
  if (updated.count !== 1) return null;
  if (series.issueNumber !== null) {
    const [owner, repo] = splitFullName(series.repositoryFullName);
    // 戻りの原因が前回と違う種類になることがある（SQLの失敗を直して出したら、失敗の記録が残っていて
    // P3009で止まった。asset-manager#1632）。種類の手掛かりをコメントへ添える（#5632）。
    const kind = await fetchFailedJobLog(owner, repo, run.id, token)
      .then((log) => (log.raw === null ? null : classifyDeployFailureLog(sanitizeDeployLog(log.raw))))
      .catch(() => null);
    await createComment(owner, repo, series.issueNumber, token, {
      body: [
        `本番へ反映したデプロイが再実行も失敗しました。同じ復旧の自動対応で、原因を調べ直します（${series.releaseAttempts + 1}回目の戻り）。`,
        "",
        `- 失敗したデプロイ: ${run.htmlUrl}`,
        `- 失敗の署名: \`${failureKey}\``,
        ...(kind && kind.kind !== "unknown"
          ? [
              `- ログからの判別: ${deployFailureKindLabel(kind.kind)}${kind.migrationName ? `（\`${kind.migrationName}\`）` : ""}`,
            ]
          : []),
        "",
        ...(kind && isMigrationFailureKind(kind.kind)
          ? [
              "マイグレーションの失敗です。本文の「マイグレーションの失敗の扱い」（本文に無ければissue-deckの`docs/deploy-recovery-runbook.md`）に従い、区分を`migration`か`migration_unsafe`で報告してください。`migration`なら、失敗の記録を解消する`deploy/pre-migrate.sh`を修正と同じPRに入れます。",
              "",
            ]
          : []),
        "前の修正で直らなかった原因を、このデプロイの実行ログから改めて調べ、区分を報告してください。",
        "すでにdevelopに修正が入っているだけでコードを変える必要が無い場合は、区分を`already_fixed`として修正済みのPR番号を添えてください。",
        "",
        `${deployRecoverySeriesMarker(series.id)}`,
        "<!-- issue-deck-agent:guide -->",
      ].join("\n"),
    }).catch((error: unknown) => console.error("[deploy-recovery] 再調査のコメントに失敗しました", series.id, error));
  }
  return { action: "requeue", detail: run.htmlUrl };
}

async function observeSeries(series: SeriesRow, token: string) {
  const [owner, repo] = splitFullName(series.repositoryFullName);
  let reportedCause: DeployRecoveryCause | null = null;
  let reportedFixPullRequest: number | null = null;
  if (series.status === "investigating" && series.issueNumber !== null) {
    const since = generationStart(series);
    const comments = await fetchCommentsForIssue(owner, repo, series.issueNumber, token);
    // 公開リポジトリでは誰でもコメントできるため、マーカーを読むのは信頼できる投稿者だけにする。
    const bodies = comments
      .filter((comment) => new Date(comment.created_at) >= since)
      // 指示文（区分のマーカーを例として全部含む）を報告と読み違えない。
      .filter((comment) => !comment.body?.includes("issue-deck-deploy-recovery-series:"))
      .filter((comment) =>
        isTrustedGithubAuthor({ login: comment.user?.login ?? "", association: comment.author_association ?? null }),
      )
      .map((comment) => comment.body);
    reportedCause = parseDeployRecoveryCause(bodies);
    reportedFixPullRequest = parseDeployRecoveryFixPullRequest(bodies);
  }

  let pullRequest: { number: number; state: "open" | "closed"; merged: boolean; headSha: string; mergeCommitSha: string | null } | null = null;
  if (reportedCause === "already_fixed" && reportedFixPullRequest !== null) {
    // 「修正済み」は報告を鵜呑みにせず、そのPRが本当にdevelopへマージ済みかをGitHubで確かめる。
    const fixed = await requestJson<{
      number: number;
      state: string;
      merged_at: string | null;
      merge_commit_sha?: string | null;
      base: { ref: string };
      head: { sha: string };
    }>(`${GITHUB_API}/repos/${owner}/${repo}/pulls/${reportedFixPullRequest}`, token).catch(() => null);
    if (fixed) {
      pullRequest = {
        number: fixed.number,
        state: fixed.state === "closed" ? "closed" : "open",
        merged: fixed.merged_at !== null && fixed.base.ref === "develop",
        headSha: fixed.head.sha,
        mergeCommitSha: fixed.merge_commit_sha ?? null,
      };
    }
  }
  let repairLoop: { status: string; round: number; stopReason: string | null } | null = null;
  if ((series.status === "fixing" || series.status === "awaiting_checks") && series.issueNumber !== null) {
    const pulls = await requestJson<
      Array<{ number: number; state: string; merged_at: string | null; merge_commit_sha?: string | null; head: { sha: string }; created_at: string }>
    >(
      `${GITHUB_API}/repos/${owner}/${repo}/pulls?state=all&base=develop&head=${encodeURIComponent(`${owner}:issue-${series.issueNumber}`)}&sort=created&direction=desc&per_page=10`,
      token,
    );
    // 系列より前に閉じられたPR（同じIssueの過去の修正）は数えない。
    const candidate =
      (series.pullRequestNumber !== null ? pulls.find((pull) => pull.number === series.pullRequestNumber) : undefined) ??
      pulls.find((pull) => new Date(pull.created_at) >= generationStart(series));
    if (candidate) {
      pullRequest = {
        number: candidate.number,
        state: candidate.state === "closed" ? "closed" : "open",
        merged: candidate.merged_at !== null,
        headSha: candidate.head.sha,
        mergeCommitSha: candidate.merge_commit_sha ?? null,
      };
      const loop = await db.pullRequestAutoRepairLoop.findUnique({
        where: {
          repositoryFullName_pullRequestNumber: {
            repositoryFullName: series.repositoryFullName,
            pullRequestNumber: candidate.number,
          },
        },
      });
      // 系列の開始より前に終わっていた修復系列は、この系列の修復ではない。
      repairLoop = loop && loop.updatedAt >= generationStart(series) ? { status: loop.status, round: loop.round, stopReason: loop.stopReason } : null;
    }
  }
  return { reportedCause, pullRequest, repairLoop };
}

async function applyDecision(
  series: SeriesRow,
  decision: DeployRecoveryDecision,
  token: string,
  pullRequestHeadSha: string | null,
  pullRequestMergeCommitSha: string | null = null,
): Promise<{ action: string; detail?: string } | null> {
  if (decision.action === "wait") return null;

  if (decision.action === "enroll_repair") {
    if (pullRequestHeadSha === null) return null;
    await enrollPullRequestAutoRepairLoop({
      repositoryFullName: series.repositoryFullName,
      pullRequestNumber: decision.pullRequestNumber,
      headSha: pullRequestHeadSha,
      maxRounds: decision.maxRounds,
    });
    return { action: "enroll_repair", detail: `#${decision.pullRequestNumber}` };
  }

  if (decision.action === "transition") {
    const terminal = !isDeployRecoveryActive(decision.status);
    const updated = await db.deployRecoverySeries.updateMany({
      where: { id: series.id, status: series.status },
      data: {
        status: decision.status,
        ...(decision.cause ? { cause: decision.cause } : {}),
        ...(decision.pullRequestNumber !== undefined ? { pullRequestNumber: decision.pullRequestNumber } : {}),
        ...(decision.status === "awaiting_main_merge" && pullRequestMergeCommitSha ? { fixMergeCommitSha: pullRequestMergeCommitSha } : {}),
        ...(terminal ? { activeKey: null } : {}),
      },
    });
    if (updated.count === 1 && decision.status === "awaiting_release") {
      await notifyHandOff(
        series,
        token,
        [
          `修正PR #${series.pullRequestNumber ?? "?"} がdevelopへマージされました。**本番（main）へはまだ出ていません。**`,
          "",
          "この自動対応はmainへの自動反映を許可されていません（開始時の範囲: developまで）。",
          "デプロイ失敗の帯の「既存の修正PRを選んで復旧」でこのPRだけをmainへ出すか、通常のリリースで反映してください。",
          ...(series.cause === "migration"
            ? [
                "",
                `マイグレーションの失敗記録の解消が要る区分です。復旧PRはmainを起点に選んだPRの差分だけを取り込むため、\`${DEPLOY_RECOVERY_MIGRATION_RESOLVER_PATH}\`がmainに無ければ、それを入れたPRも一緒に選んでください（docs/deploy-recovery-runbook.md）。`,
              ]
            : []),
        ].join("\n"),
      );
    }
    return { action: `transition:${decision.status}` };
  }

  // stop
  const updated = await db.deployRecoverySeries.updateMany({
    where: { id: series.id, status: series.status },
    data: { status: "needs_attention", activeKey: null, stopReason: decision.reason, stopDetail: decision.detail ?? null },
  });
  if (updated.count === 1) {
    if (series.pullRequestNumber !== null) {
      await db.pullRequestAutoRepairLoop.updateMany({
        where: { repositoryFullName: series.repositoryFullName, pullRequestNumber: series.pullRequestNumber, status: "running" },
        data: { status: "stopped", currentKind: null, stopReason: "stopped_by_user" },
      });
    }
    await notifyHandOff(
      series,
      token,
      `本番復旧の自動化を止めました。${deployRecoveryStopReasonLabel(decision.reason, decision.detail ?? null) ?? ""}`,
    );
  }
  return { action: `stop:${decision.reason}`, detail: decision.detail };
}

function parseRecoveryFiles(value: string | null): string[] {
  try {
    const parsed: unknown = JSON.parse(value ?? "[]");
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

async function fetchPullFiles(prefix: string, number: number, token: string): Promise<{ names: string[]; truncated: boolean }> {
  const names: string[] = [];
  for (let page = 1; page <= 3; page += 1) {
    const files = await requestJson<Array<{ filename: string; previous_filename?: string }>>(
      `${prefix}/pulls/${number}/files?per_page=100&page=${page}`,
      token,
    );
    for (const file of files) {
      names.push(file.filename);
      if (file.previous_filename) names.push(file.previous_filename);
    }
    if (files.length < 100) return { names, truncated: false };
  }
  return { names, truncated: names.length >= DEPLOY_RECOVERY_PULL_FILES_LIMIT };
}

/** mainにファイルがあるか。404ならfalse、読めなければnull（判断しない）。 */
async function hasFileOnMain(prefix: string, path: string, token: string): Promise<boolean | null> {
  const response = await githubFetch(`${prefix}/contents/${path}?ref=main`, token).catch(() => null);
  if (response === null) return null;
  if (response.status === 404) return false;
  return response.ok ? true : null;
}

/** 修正のマージコミットがすでにmainの履歴にあるか。 */
async function isFixInMain(prefix: string, sha: string | null, token: string): Promise<boolean> {
  if (!sha) return false;
  const response = await githubFetch(`${prefix}/compare/${sha}...main`, token);
  if (!response.ok) return false;
  const data: { status?: string } = await response.json().catch(() => ({}));
  return data.status === "ahead" || data.status === "identical";
}

/**
 * 開始者が「mainへの反映まで」を許可した系列の、復旧PRの作成とマージ（#4006）。
 *
 * **マージ権限の根拠は系列の記録だけ**（開始者・範囲・期限・停止・復旧PRの番号とHEAD）。判定は純関数
 * `decideRecoveryMainMerge`が行い、マージの直前にもPRのHEADとCIを観測し直してから呼ぶ。
 * マージは状態を先に`releasing`へ進める条件付き更新で実行権を取るため、停止と競合しても二重には動かない。
 */
async function advanceMainMerge(
  series: SeriesRow,
  token: string,
  now: Date,
): Promise<{ action: string; detail?: string } | null> {
  const [owner, repo] = splitFullName(series.repositoryFullName);
  const prefix = `${GITHUB_API}/repos/${owner}/${repo}`;

  if (series.recoveryPullRequestNumber === null) {
    if (!allowsMainMerge(series.scope) || series.pullRequestNumber === null) {
      return stopMainMerge(series, token, "scope_not_allowed", null);
    }
    if (now >= series.expiresAt) return stopMainMerge(series, token, "timed_out", null);
    if (await isFixInMain(prefix, series.fixMergeCommitSha, token)) {
      return stopMainMerge(series, token, "superseded_by_release", null);
    }
    if (series.cause === "migration") {
      // マイグレーションの失敗は、失敗記録の解消手段が本番へ出ないと直らない（#5632）。
      // 読めないときは決めずに次の巡回へ回す（期限は上で見ている）。
      const [fixFiles, mainHasResolver] = await Promise.all([
        fetchPullFiles(prefix, series.pullRequestNumber, token).catch(() => null),
        hasFileOnMain(prefix, DEPLOY_RECOVERY_MIGRATION_RESOLVER_PATH, token),
      ]);
      if (fixFiles === null || mainHasResolver === null) return null;
      const resolver = decideMigrationResolver({ cause: series.cause, fixPullRequestFiles: fixFiles.names, mainHasResolver });
      if (!resolver.ok) return stopMainMerge(series, token, resolver.reason, `#${series.pullRequestNumber}`);
    }
    // 作成前のmainを基点として記録する。作成中にmainが進んだ場合は後の判定で止まる（安全側）。
    const baseSha = await fetchMainHeadSha(owner, repo, token);
    if (baseSha === null) return null;
    let created: { url: string };
    try {
      created = await createDeployRecoveryPullRequest(owner, repo, token, [series.pullRequestNumber]);
    } catch (error) {
      // 競合は「差分が範囲外」ではなく、修正の取り込み方（履歴だけの差かどうか）を人が確かめる状況。区別して知らせる。
      if (error instanceof DeployRecoveryConflictError) {
        return stopMainMerge(series, token, "recovery_conflict", error.detail || null);
      }
      const detail = error instanceof Error ? error.message : String(error);
      return stopMainMerge(series, token, "diff_out_of_scope", detail);
    }
    const number = Number(/\/pull\/(\d+)/.exec(created.url)?.[1]);
    if (!Number.isInteger(number)) return stopMainMerge(series, token, "recovery_pull_request_mismatch", null);
    const pull = await requestJson<{ head: { ref: string; sha: string } }>(`${prefix}/pulls/${number}`, token);
    const files = await fetchPullFiles(prefix, number, token);
    await db.deployRecoverySeries.updateMany({
      where: { id: series.id, status: "awaiting_main_merge", recoveryPullRequestNumber: null },
      data: {
        recoveryPullRequestNumber: number,
        recoveryHeadRef: pull.head.ref,
        recoveryHeadSha: pull.head.sha,
        recoveryBaseSha: baseSha,
        recoveryFiles: JSON.stringify([...new Set(files.names)]),
      },
    });
    return { action: "recovery_pull_request_created", detail: `#${number}` };
  }

  const observation = await observeMainMerge(series, prefix, owner, repo, token, now);
  const decision = decideRecoveryMainMerge(
    {
      status: series.status,
      scope: series.scope,
      expiresAt: series.expiresAt,
      stoppedAt: series.stoppedAt,
      startedByUserId: series.startedByUserId,
      fixMergeCommitSha: series.fixMergeCommitSha,
      recoveryPullRequestNumber: series.recoveryPullRequestNumber,
      recoveryHeadRef: series.recoveryHeadRef,
      recoveryHeadSha: series.recoveryHeadSha,
      recoveryBaseSha: series.recoveryBaseSha,
      recoveryFiles: parseRecoveryFiles(series.recoveryFiles),
    },
    observation,
  );
  if (decision.action === "wait") return null;
  if (decision.action === "stop") return stopMainMerge(series, token, decision.reason, decision.detail ?? null);

  // 実行権: 停止・期限切れと競合しないよう、状態を先に進める条件付き更新で取る。
  const claimed = await db.deployRecoverySeries.updateMany({
    where: { id: series.id, status: "awaiting_main_merge", stoppedAt: null, expiresAt: { gt: now } },
    data: { status: "releasing" },
  });
  if (claimed.count !== 1) return null;
  try {
    // 実行権を取った直後にもう一度、停止されていないことを確かめる（停止は`releasing`でも効くため、
    // 取った後に押された停止を見落としてマージしない）。
    const current = await db.deployRecoverySeries.findUnique({ where: { id: series.id }, select: { status: true, stoppedAt: true } });
    if (current?.status !== "releasing" || current.stoppedAt !== null) return { action: "stopped_before_merge" };
    const merged = await mergePullRequest(owner, repo, series.recoveryPullRequestNumber, token, series.recoveryHeadSha ?? undefined);
    await db.deployRecoverySeries.update({
      where: { id: series.id },
      data: {
        recoveryMergedSha: merged.sha,
        releaseSha: merged.sha,
        releaseStartedAt: now,
        releaseRunId: null,
        releaseRunUrl: null,
      },
    });
    return { action: "merged", detail: `#${series.recoveryPullRequestNumber}` };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    await db.deployRecoverySeries.updateMany({
      where: { id: series.id, status: "releasing" },
      data: { status: "needs_attention", activeKey: null, stopReason: "merge_failed", stopDetail: detail },
    });
    await notifyHandOff(series, token, `本番復旧の自動化を止めました。${deployRecoveryStopReasonLabel("merge_failed", detail)}`);
    return { action: "stop:merge_failed", detail };
  }
}

/**
 * 開始者がdevelopまでしか許可しなかった系列で、人が手動の復旧PRをマージしたあとの接続（#4451）。
 * 自動マージの権限は使わず、**記録した復旧PR1本のHEADと差分が変わっていない**ことだけを確かめて、
 * 本番反映の追跡（`releasing`）へ進める。確かめられないものは紐付けを外し、人の対応のままにする。
 */
async function advanceManualRecovery(
  series: SeriesRow,
  token: string,
  now: Date,
): Promise<{ action: string; detail?: string } | null> {
  if (series.recoveryPullRequestNumber === null) return null;
  const [owner, repo] = splitFullName(series.repositoryFullName);
  const prefix = `${GITHUB_API}/repos/${owner}/${repo}`;
  const number = series.recoveryPullRequestNumber;
  const [pull, files] = await Promise.all([
    requestJson<{ number: number; state: string; merged: boolean; merge_commit_sha?: string | null; base: { ref: string }; head: { sha: string } }>(
      `${prefix}/pulls/${number}`,
      token,
    ).catch(() => null),
    fetchPullFiles(prefix, number, token).catch(() => null),
  ]);
  const decision = decideManualRecoveryRelease(
    {
      status: series.status,
      expiresAt: series.expiresAt,
      stoppedAt: series.stoppedAt,
      recoveryPullRequestNumber: series.recoveryPullRequestNumber,
      recoveryHeadSha: series.recoveryHeadSha,
      recoveryFiles: parseRecoveryFiles(series.recoveryFiles),
    },
    {
      now,
      pullRequest: pull
        ? {
            number: pull.number,
            state: pull.state === "closed" ? "closed" : "open",
            merged: pull.merged,
            baseRef: pull.base.ref,
            headSha: pull.head.sha,
            mergeCommitSha: pull.merge_commit_sha ?? null,
          }
        : null,
      files,
    },
  );
  if (decision.action === "wait") return null;
  if (decision.action === "unlink") {
    await db.deployRecoverySeries.updateMany({
      where: { id: series.id, status: "awaiting_release", recoveryPullRequestNumber: number },
      data: { recoveryPullRequestNumber: null, recoveryHeadRef: null, recoveryHeadSha: null, recoveryBaseSha: null, recoveryFiles: null },
    });
    return { action: `unlink:${decision.reason}`, detail: `#${number}` };
  }
  const begun = await beginDeployRecoveryRelease({ seriesId: series.id, mergeSha: decision.mergeSha, now });
  if (!begun.ok) return begun.reason === "series_active" ? null : { action: `release_not_started:${begun.reason}` };
  await db.deployRecoverySeries.update({ where: { id: series.id }, data: { recoveryMergedSha: decision.mergeSha } });
  return { action: "released", detail: `#${number}` };
}

/**
 * 手動の復旧PR（「既存の修正PRを選んで復旧」）を、進行中でなくなった系列へ紐付ける（#4451）。
 * 対象は、このリポジトリの`awaiting_release`の系列のうち、取り込む修正PRが**その系列の修正PRと一致する**もの。
 * 紐付けは記録だけで、マージ・権限は与えない（マージは人が行い、巡回が`advanceManualRecovery`で確かめる）。
 */
export async function linkManualRecoveryPullRequest(params: {
  repositoryFullName: string;
  selectedNumbers: readonly number[];
  recoveryPullRequestUrl: string;
  token: string;
}): Promise<{ linked: boolean }> {
  const number = Number(/\/pull\/(\d+)/.exec(params.recoveryPullRequestUrl)?.[1]);
  if (!Number.isInteger(number)) return { linked: false };
  const series = await db.deployRecoverySeries.findFirst({
    where: { repositoryFullName: params.repositoryFullName, status: "awaiting_release", recoveryPullRequestNumber: null },
    orderBy: { createdAt: "desc" },
  });
  if (!series || series.pullRequestNumber === null || !params.selectedNumbers.includes(series.pullRequestNumber)) {
    return { linked: false };
  }
  const [owner, repo] = splitFullName(params.repositoryFullName);
  const prefix = `${GITHUB_API}/repos/${owner}/${repo}`;
  const pull = await requestJson<{ head: { ref: string; sha: string } }>(`${prefix}/pulls/${number}`, params.token);
  const files = await fetchPullFiles(prefix, number, params.token);
  const baseSha = await fetchMainHeadSha(owner, repo, params.token);
  const updated = await db.deployRecoverySeries.updateMany({
    where: { id: series.id, status: "awaiting_release", recoveryPullRequestNumber: null },
    data: {
      recoveryPullRequestNumber: number,
      recoveryHeadRef: pull.head.ref,
      recoveryHeadSha: pull.head.sha,
      recoveryBaseSha: baseSha,
      recoveryFiles: JSON.stringify([...new Set(files.names)]),
    },
  });
  return { linked: updated.count === 1 };
}

async function observeMainMerge(
  series: SeriesRow,
  prefix: string,
  owner: string,
  repo: string,
  token: string,
  now: Date,
): Promise<RecoveryMergeObservation> {
  const number = series.recoveryPullRequestNumber as number;
  const [pull, mainSha, fixAlreadyInMain, files, ci] = await Promise.all([
    requestJson<{
      number: number;
      state: string;
      merged: boolean;
      mergeable: boolean | null;
      base: { ref: string };
      head: { ref: string; sha: string };
      labels?: Array<{ name: string }>;
    }>(`${prefix}/pulls/${number}`, token),
    fetchMainHeadSha(owner, repo, token),
    isFixInMain(prefix, series.fixMergeCommitSha, token),
    fetchPullFiles(prefix, number, token),
    // CIは復旧PRの現在のHEADのもの。developで通ったCIは使わない。
    fetchPullRequestCiState(owner, repo, number, token),
  ]);
  return {
    now,
    pullRequest: {
      number: pull.number,
      state: pull.state === "closed" ? "closed" : "open",
      merged: pull.merged,
      baseRef: pull.base.ref,
      headRef: pull.head.ref,
      headSha: pull.head.sha,
      mergeable: pull.mergeable,
      labels: (pull.labels ?? []).map((label) => label.name),
    },
    mainSha,
    fixAlreadyInMain,
    ciState: ci.ciState,
    files,
  };
}

async function stopMainMerge(
  series: SeriesRow,
  token: string,
  reason: string,
  detail: string | null,
): Promise<{ action: string; detail?: string } | null> {
  const updated = await db.deployRecoverySeries.updateMany({
    where: { id: series.id, status: "awaiting_main_merge" },
    data: { status: "needs_attention", activeKey: null, stopReason: reason, stopDetail: detail },
  });
  if (updated.count === 1) {
    await notifyHandOff(series, token, `本番復旧の自動化を止めました。${deployRecoveryStopReasonLabel(reason, detail) ?? ""}`);
  }
  return { action: `stop:${reason}`, detail: detail ?? undefined };
}

/**
 * 人へ渡すときの通知。修正Issueへコメントし、`00.check-user`＋理由ラベルでPush通知を鳴らす。
 * 状態が変わったとき（`updateMany`で1件だけ更新できたとき）にだけ呼ぶので重複しない。
 */
async function notifyHandOff(series: SeriesRow, token: string, message: string): Promise<void> {
  if (series.issueNumber === null) return;
  const [owner, repo] = splitFullName(series.repositoryFullName);
  try {
    await createComment(owner, repo, series.issueNumber, token, {
      body: `${message}\n\n- 失敗した実行: ${series.failedRunUrl}\n\n<!-- issue-deck-agent:guide -->`,
    });
    await addIssueLabels(owner, repo, series.issueNumber, token, CHECK_USER_LABELS);
  } catch (error) {
    console.error("[deploy-recovery] 引き継ぎの通知に失敗しました", series.id, error);
  }
}

/** 修正Issueを用意し（探す→再利用→作成）、実装を起動する。 */
async function prepareSeries(
  series: SeriesRow,
  token: string,
  hostName: string,
  now: Date,
): Promise<{ action: string; detail?: string }> {
  const [owner, repo] = splitFullName(series.repositoryFullName);
  const marker = deployRecoverySeriesMarker(series.id);

  let issueNumber = series.issueNumber;
  if (issueNumber === null) {
    const section = await buildIssueSection(series, token, marker);
    const openIssues = await fetchOpenIssuesForRepo(owner, repo, token);
    // 記録に失敗してやり直した場合は、自分のマーカー入りのIssueがあるはず。
    const own = openIssues.find((issue) => issue.body?.includes(marker));
    // 人が帯の「修正Issueを作成」で先に立てたものがあれば増やさずに使う（他の系列が使っていないもの）。
    const reusable =
      own ??
      [...openIssues]
        .reverse()
        .find(
          (issue) =>
            issue.title.startsWith(DEPLOY_FAILURE_FIX_TITLE_PREFIX) &&
            !issue.body?.includes("issue-deck-deploy-recovery-series:"),
        );
    if (own) {
      issueNumber = own.number;
    } else if (reusable) {
      issueNumber = reusable.number;
      await createComment(owner, repo, reusable.number, token, { body: section });
    } else {
      const versionPart = series.failedVersion ? `v${series.failedVersion}の` : "";
      const created = await createIssue(owner, repo, token, {
        title: `${DEPLOY_FAILURE_FIX_TITLE_PREFIX} ${versionPart}本番デプロイが失敗する原因を直す`,
        body: section,
      });
      issueNumber = created.number;
    }
    await db.deployRecoverySeries.update({ where: { id: series.id }, data: { issueNumber } });
  }

  const setting = await db.appSetting.findUnique({
    where: { id: 1 },
    select: { defaultDispatchAgent: true, aiExecutionProvider: true, claudeLocalModel: true, codexModel: true },
  });
  const enqueued = await enqueueDispatchJob({
    repositoryFullName: series.repositoryFullName,
    issueNumber,
    hostName,
    agent: resolveAiExecutionAgent(setting?.defaultDispatchAgent, setting?.aiExecutionProvider),
    claudeModel: null,
    codexModel: null,
    requestedByUserId: series.startedByUserId,
    now,
  });
  // 起動済み（記録に失敗したやり直しでは自分の起動が残っている）は成功として進める。
  const alreadyRunning = !enqueued.ok && (enqueued.rejection === "already_queued" || enqueued.rejection === "session_alive");
  if (!enqueued.ok && !alreadyRunning) {
    if (enqueued.rejection === "agent_paused" || enqueued.rejection === "host_offline") {
      // 一時的な理由は次の巡回でやり直す（期限を過ぎれば止まる）。
      await db.deployRecoverySeries.updateMany({ where: { id: series.id, status: "preparing" }, data: { status: "starting" } });
      return { action: "deferred", detail: enqueued.message };
    }
    await db.deployRecoverySeries.updateMany({
      where: { id: series.id, status: "preparing" },
      data: { status: "needs_attention", activeKey: null, stopReason: "dispatch_failed", stopDetail: enqueued.message },
    });
    await notifyHandOff({ ...series, issueNumber }, token, `本番復旧の自動化を止めました。実装を起動できませんでした（${enqueued.message}）。`);
    return { action: "stop:dispatch_failed", detail: enqueued.message };
  }
  await db.deployRecoverySeries.updateMany({
    where: { id: series.id, status: "preparing" },
    data: {
      status: "investigating",
      dispatchedAt: now,
      ...(enqueued.ok ? { dispatchJobId: enqueued.job.id } : {}),
    },
  });
  await addIssueLabels(owner, repo, issueNumber, token, [LOCAL_LABEL_NAME]).catch((error: unknown) => {
    console.error("[deploy-recovery] 11.localを付けられませんでした", series.id, error);
  });
  return { action: "dispatched", detail: `#${issueNumber}` };
}

/** 失敗したジョブの名前と、先頭の失敗ジョブのログ（伏せ字前）。 */
async function fetchFailedJobLog(
  owner: string,
  repo: string,
  runId: number,
  token: string,
): Promise<{ failedJobs: string[]; raw: string | null }> {
  const jobs = await fetchWorkflowRunJobs(owner, repo, runId, token);
  const failed = jobs.filter((job) => job.conclusion === "failure" && typeof job.id === "number");
  const raw = failed[0] ? await fetchWorkflowJobLogs(owner, repo, failed[0].id as number, token) : null;
  return { failedJobs: failed.map((job) => job.name ?? "不明"), raw };
}

/** 修正Issueに書く引き継ぎ情報。ログ・失敗工程・直近の成功版はここで読み直す（失敗しても本文は作る）。 */
async function buildIssueSection(series: SeriesRow, token: string, marker: string): Promise<string> {
  const [owner, repo] = splitFullName(series.repositoryFullName);
  const runId = Number(series.failedRunId);
  let failedJobs: string[] = [];
  let logExcerpt: string | null = null;
  let failureKind: DeployFailureClassification | null = null;
  try {
    const log = await fetchFailedJobLog(owner, repo, runId, token);
    failedJobs = log.failedJobs;
    const raw = log.raw;
    if (raw !== null) {
      // 種類の判別は末尾だけでなく全文で行う（Prismaのエラーより後ろに後片付けのログが長く続く）。
      // 根拠の1行もIssueに載るため、伏せ字済みのログから取る。
      failureKind = classifyDeployFailureLog(sanitizeDeployLog(raw));
      // ログは公開リポジトリのIssueに載るため、秘密値になりうる文字列を伏せてから載せる。
      logExcerpt = tailDeployLog(raw, LOG_EXCERPT_MAX_LENGTH);
    }
  } catch (error) {
    console.error("[deploy-recovery] 失敗したジョブのログを読めませんでした", series.id, error);
  }
  let runningSha: string | null = null;
  try {
    const success = await requestJson<{ workflow_runs?: Array<{ head_sha: string }> }>(
      `${GITHUB_API}/repos/${owner}/${repo}/actions/workflows/deploy.yml/runs?status=success&per_page=1`,
      token,
    );
    runningSha = success.workflow_runs?.[0]?.head_sha ?? null;
  } catch (error) {
    console.error("[deploy-recovery] 直近の成功したデプロイを読めませんでした", series.id, error);
  }
  return buildDeployRecoveryIssueSection({
    seriesMarker: marker,
    failedSha: series.failedSha,
    failedRunUrl: series.failedRunUrl,
    failedRunAttempt: series.failedRunAttempt,
    failedJobs,
    runningSha,
    logExcerpt,
    failureKind,
    causeMarkerPrefix: DEPLOY_RECOVERY_CAUSE_MARKER_PREFIX,
    fixPrMarkerPrefix: DEPLOY_RECOVERY_FIX_PR_MARKER_PREFIX,
    throughMain: allowsMainMerge(series.scope),
  });
}
