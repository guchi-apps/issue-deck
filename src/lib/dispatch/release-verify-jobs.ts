import type { DispatchJob } from "@prisma/client";

import {
  pickReleaseReviewTargetHost,
  readReleaseReviewTarget,
  type ReleaseReviewHostPick,
} from "@/lib/release-review-execution";
import { sortDispatchHosts } from "@/lib/dispatch/host-label";
import { parseReleaseMacReport, recordReleaseMacResult } from "@/lib/release-mac-verification";
import { db } from "@/lib/db";
import {
  DISPATCH_HOST_ONLINE_WINDOW_MS,
  isDispatchHostOnline,
  parseDispatchHostRepositories,
} from "@/lib/dispatch/dispatch-job";
import { expireStaleDispatchJobs } from "@/lib/dispatch/jobs";
import { notifyDispatchHostWake } from "@/lib/dispatch/wake-notify";
import type { ReleaseVerificationKind } from "@/lib/release-merge-gate";
import {
  describeIntegrationNotApplicable,
  describeIntegrationSetupGap,
  getRequiredVerifyHosts,
} from "@/lib/release-verification-config";
import {
  recordReleaseVerificationResult,
  type ReleaseVerificationTarget,
} from "@/lib/release-verification";

/**
 * リリースPRの統合検証（`RELEASE_VERIFY`・#4237）のDB操作。実行はサブPCのpollerが取りに来る。
 * 結果（`ReleaseVerification`）はランナーが`POST /api/dispatch/report`の`releaseVerification`として届け、
 * ジョブの状態は`POST /api/dispatch/report`が持つ。**ジョブ側の`SUCCEEDED`は「検証を完走した」だけで、
 * 合格は`ReleaseVerification.state`が持つ。**
 */

export function buildReleaseVerifyActiveKey(
  target: ReleaseVerificationTarget,
  kind: ReleaseVerificationKind,
): string {
  return `release_verify:${target.repoFullName}#${target.prNumber}@${target.baseSha}:${target.headSha}:${kind}`;
}

export type RequestReleaseVerifyResult =
  | { ok: true; outcome: "queued" | "already_queued"; job: DispatchJob }
  /** このリポジトリは検証できない。ジョブは積まず、`not_applicable`として記録した */
  | { ok: true; outcome: "not_applicable"; reason: string }
  | { ok: false; rejection: "no_host" | "not_configured"; message: string };

async function pickReleaseVerifyHost(repositoryFullName: string, now: Date): Promise<ReleaseReviewHostPick> {
  const hosts = await db.dispatchHost.findMany({
    where: { lastSeenAt: { gte: new Date(now.getTime() - DISPATCH_HOST_ONLINE_WINDOW_MS) } },
    orderBy: { name: "asc" },
  });
  const requiredHosts = getRequiredVerifyHosts(repositoryFullName);
  const capable = sortDispatchHosts(hosts).filter(
    (host) =>
      (requiredHosts === null || requiredHosts.includes(host.name)) &&
      isDispatchHostOnline(host.lastSeenAt, now) &&
      host.releaseVerifyCapable === true &&
      parseDispatchHostRepositories(host.repositories).includes(repositoryFullName),
  );
  // 設定＞AI・モデル＞本番レビューの実行ホスト（#5721）。リポジトリ別の`requiredHosts`は上で先に効く
  const setting = await db.appSetting.findUnique({
    where: { id: 1 },
    select: { releaseReviewHost: true, releaseReviewHostFallback: true },
  });
  return pickReleaseReviewTargetHost({
    eligibleHosts: capable.map((host) => host.name),
    setting: readReleaseReviewTarget(setting),
  });
}

/**
 * 統合検証を積む（冪等）。同じ対象（PR・base・head）に未完了のジョブがあればそれを返す。
 * 新しいbase/headが積まれたら、同じPRの**古い対象の待機中ジョブは取り消す**（結果は「対象変更による
 * 無効」になり使われない）。根拠のある対象外は`not_applicable`、設定不足は`failed`を理由付きで記録して終える（設定不足を対象外にして通さない）。
 */
export async function requestReleaseVerifyJob(
  target: ReleaseVerificationTarget,
  now: Date = new Date(),
): Promise<RequestReleaseVerifyResult> {
  const notApplicable = describeIntegrationNotApplicable(target.repoFullName);
  if (notApplicable !== null) {
    await recordReleaseVerificationResult(target, {
      kind: "integration",
      state: "not_applicable",
      message: notApplicable,
    });
    return { ok: true, outcome: "not_applicable", reason: notApplicable };
  }

  // 設定不足は対象外にしない（`not_applicable`は合格扱いになる）。失敗として理由を残し、ゲートを通さない（#4365）
  const setupGap = describeIntegrationSetupGap(target.repoFullName);
  if (setupGap !== null) {
    await recordReleaseVerificationResult(target, { kind: "integration", state: "failed", message: setupGap });
    return { ok: false, rejection: "not_configured", message: setupGap };
  }

  await expireStaleDispatchJobs(now);
  const activeKey = buildReleaseVerifyActiveKey(target, "integration");
  const existing = await db.dispatchJob.findFirst({ where: { activeKey } });
  if (existing) return { ok: true, outcome: "already_queued", job: existing };

  const picked = await pickReleaseVerifyHost(target.repoFullName, now);
  const hostName = picked.host;
  if (hostName === null) {
    const required = getRequiredVerifyHosts(target.repoFullName);
    const message = picked.reason
      ? `${target.repoFullName}の統合検証: ${picked.reason}`
      : required
      ? `${target.repoFullName}の統合検証は${required.join("・")}でしか実行できません（MySQLなどの前提が要るため）が、そのホストがオフライン・常駐プログラムが未対応・リポジトリ未登録のいずれかです。`
      : `${target.repoFullName}の統合検証を実行できるDeskMiniがありません（オフライン・常駐プログラムが未対応・リポジトリ未登録のいずれか）。`;
    await recordReleaseVerificationResult(target, { kind: "integration", state: "failed", message });
    return { ok: false, rejection: "no_host", message };
  }

  await db.dispatchJob.updateMany({
    where: {
      kind: "RELEASE_VERIFY",
      repositoryFullName: target.repoFullName,
      prNumber: target.prNumber,
      status: "QUEUED",
      OR: [{ headSha: { not: target.headSha } }, { baseSha: { not: target.baseSha } }],
    },
    data: {
      status: "CANCELED",
      activeKey: null,
      finishedAt: now,
      message: `新しい対象（${target.headSha.slice(0, 7)}）が積まれたため取り消しました。`,
    },
  });

  try {
    const job = await db.dispatchJob.create({
      data: {
        repositoryFullName: target.repoFullName,
        // 必須列。PR番号を埋め草として入れる（`PR_REVIEW`と同じ）
        issueNumber: target.prNumber,
        targetHost: hostName,
        kind: "RELEASE_VERIFY",
        agent: "claude",
        status: "QUEUED",
        activeKey,
        prNumber: target.prNumber,
        baseSha: target.baseSha,
        headSha: target.headSha,
      },
    });
    notifyDispatchHostWake(job.targetHost);
    return { ok: true, outcome: "queued", job };
  } catch {
    const raced = await db.dispatchJob.findFirst({ where: { activeKey } });
    if (raced) return { ok: true, outcome: "already_queued", job: raced };
    throw new Error("統合検証のジョブを積めませんでした");
  }
}

type ReleaseVerifyReportStatus = "succeeded" | "failed" | "skipped";

/**
 * 統合検証ジョブの終了報告を、**ジョブを終了扱いにする前に**保存する（#5778）。保存に失敗したら例外を
 * そのまま投げ、受け口が500を返してランナーに再送させる（ジョブは未終了のまま残る）。対象外の種別・
 * 担当ホスト以外・終了済み（時間切れなど）のジョブでは何もしない。
 */
export async function saveReleaseVerifyReport(
  jobId: string,
  hostName: string,
  status: ReleaseVerifyReportStatus,
  message: string | null,
  body: unknown,
): Promise<void> {
  const job = await db.dispatchJob.findUnique({ where: { id: jobId } });
  if (job?.kind !== "RELEASE_VERIFY" || job.claimedByHost !== hostName) return;
  if (job.status !== "CLAIMED" && job.status !== "RUNNING") return;
  await applyReleaseVerifyReport(job, status, message, body);
}

const REPORTABLE_STATES = ["passed", "failed", "needs_check", "not_applicable"] as const;

/**
 * 統合検証ジョブの終了報告を`ReleaseVerification`へ反映する（#4237）。**記録先はジョブ自身の対象
 * （PR・base・head）で、報告の本文からは決めない**——ランナーが別の対象へ書けないようにする。
 * 完走（`succeeded`）でも結果が無ければ`failed`にし、「結果の無い成功」でゲートを通さない。
 * `skipped`（pollerが同じ対象のtmuxセッションを見て起動を見送った）は、記録が`waiting`のままなら`failed`にする
 * （#5809）。このジョブが対象の`activeKey`を持つので、結果を記録する別のジョブは無く、放置すると待ち続ける。
 */
export async function applyReleaseVerifyReport(
  job: {
    repositoryFullName: string;
    prNumber?: number | null;
    baseSha?: string | null;
    headSha?: string | null;
  },
  status: "succeeded" | "failed" | "skipped",
  message: string | null,
  body: unknown,
): Promise<boolean> {
  if (job.prNumber == null || !job.baseSha || !job.headSha) return false;
  const target: ReleaseVerificationTarget = {
    repoFullName: job.repositoryFullName,
    prNumber: job.prNumber,
    baseSha: job.baseSha,
    headSha: job.headSha,
  };
  if (status === "skipped") {
    // 結果の出ている記録は上書きしない
    const updated = await db.releaseVerification.updateMany({
      where: { ...target, kind: "integration", state: { in: ["waiting", "running"] } },
      data: {
        state: "failed",
        message: `統合検証を起動できず見送られました（tmuxセッションの残り: ${message ?? "DeskMiniが起動を見送りました"}）。統合検証を再開してください。`,
      },
    });
    return updated.count > 0;
  }
  const raw = (body ?? {}) as Record<string, unknown>;
  const str = (v: unknown, max: number) => (typeof v === "string" && v !== "" ? v.slice(0, max) : null);
  const reported = (REPORTABLE_STATES as readonly unknown[]).includes(raw.state)
    ? (raw.state as (typeof REPORTABLE_STATES)[number])
    : null;
  if (status === "succeeded" && reported) {
    // iOS検証は統合検証とは別の記録にする（#4366）。ランナーが`mac`を送らない旧版・統合検証が
    // 先に失敗した場合は記録しない（記録なし＝未実施であり、成功や対象外には置き換えない）
    const mac = parseReleaseMacReport(raw.mac);
    if (mac) await recordReleaseMacResult(target, mac);
    return recordReleaseVerificationResult(target, {
      kind: "integration",
      state: reported,
      summary: str(raw.summary, 20000),
      findings: raw.findings,
      unverifiedScope: str(raw.unverifiedScope, 5000),
      evidenceUrl: str(raw.evidenceUrl, 500),
      message: str(raw.message, 5000) ?? message,
    });
  }
  return recordReleaseVerificationResult(target, {
    kind: "integration",
    state: "failed",
    message:
      status === "failed"
        ? (message ?? "統合検証が失敗しました")
        : "統合検証は終了しましたが、結果が報告されませんでした",
  });
}
