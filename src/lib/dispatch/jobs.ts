import { REPAIR_HANDOFF_INSTRUCTION } from "@/lib/dispatch/repair-handoff";
import { Prisma, type DispatchHost, type DispatchJob } from "@prisma/client";

import { sortDispatchHosts } from "@/lib/dispatch/host-label";
import {
  DISPATCH_CONCURRENCY_DEFAULT,
  parseJobClaudeModel,
  parseCodexLocalModel,
  type ClaudeLocalModel,
  type JobClaudeModel,
  type CodexLocalModel,
  parseGeminiModel,
  type GeminiModel,
  parseLaunchEffort,
  type LaunchEffort,
} from "@/lib/app-settings";
import type { ModelPickRecord } from "@/lib/claude/model-pick-record";
import { fetchClaudeUsage } from "@/lib/claude/usage";
import { buildIntegrationCommands, getReleaseVerificationConfig } from "@/lib/release-verification-config";
import { db } from "@/lib/db";
import { parseReviewDeepSeekModel, type ReviewDeepSeekModel } from "@/lib/review-deepseek";
import { resolveReviewDeepSeekModel } from "@/lib/review-deepseek-server";
import {
  buildCodexPairingActiveKey,
  CODEX_PAIRING_ISSUE_NUMBER,
  CODEX_PAIRING_REPOSITORY,
  describeCodexPairingRejection,
  isCodexPairingExpired,
  parseCodexPairingCode,
  resolveCodexPairingRejection,
  type CodexPairingRejection,
} from "@/lib/dispatch/codex-pairing";
import type { DispatchHostCheckout } from "@/lib/dispatch/host-checkout";
import {
  parseDispatchHostLaunchHold,
  type DispatchHostLaunchHold,
  type DispatchHostMetrics,
} from "@/lib/dispatch/host-metrics";
import {
  describeRebootRejection,
  resolveRebootRejection,
  type DispatchHostReboot,
  type RebootRejection,
} from "@/lib/dispatch/host-reboot";
import { notifyDispatchHostWake } from "@/lib/dispatch/wake-notify";
import { listSessionPlanRequests } from "@/lib/dispatch/plan-requests";
import {
  describePreviewRejection,
  resolvePreviewRejection,
  type DispatchHostPreview,
  type PreviewRejection,
} from "@/lib/dispatch/preview-server";
import { listSessionQuestionRequests } from "@/lib/dispatch/question-requests";
import type { SessionPlanRequestView } from "@/lib/dispatch/session-plan-request";
import type { SessionQuestionRequestView } from "@/lib/dispatch/session-question-request";
import { listDispatchSessions } from "@/lib/dispatch/sessions";
import {
  parseDispatchPlanReviewSessions,
  type DispatchPlanReviewSession,
} from "@/lib/dispatch/plan-review-session";
import type { DispatchSessionView } from "@/lib/dispatch/session-state";
import {
  ACTIVE_DISPATCH_JOB_STATUSES,
  buildDispatchActiveKey,
  buildPreviewActiveKey,
  buildRebootActiveKey,
  buildSelfUpdateActiveKey,
  describeDispatchControlTimeout,
  describeDispatchEnqueueRejection,
  LAUNCH_SESSION_REPORT_GRACE_MS,
  describeCodeReviewRejection,
  describeManualStepAbortRejection,
  describeManualStepSessionRejection,
  describeDispatchReportLost,
  describeDispatchTimeout,
  describeManualStepExecutionRejection,
  describePlanReviewRejection,
  describeSessionControlRejection,
  DEFAULT_DISPATCH_AGENT,
  parseAgentPauseReason,
  DISPATCH_CLAIM_TIMEOUT_MS,
  DISPATCH_CONTROL_QUEUE_TIMEOUT_MS,
  DISPATCH_HEARTBEAT_TIMEOUT_MS,
  DISPATCH_HOST_ONLINE_WINDOW_MS,
  isActiveDispatchJobStatus,
  isDispatchHostOnline,
  isSessionReportedJobKind,
  normalizeDispatchHostRepositories,
  OUT_OF_BAND_JOB_KIND_CAPABILITY,
  OUT_OF_BAND_JOB_KINDS,
  parseDispatchHostRepositories,
  parsePreviewAction,
  PREVIEW_ISSUE_NUMBER,
  parseDispatchAgent,
  readDispatchAgent,
  resolveCodeReviewRejection,
  resolveDefaultCodeReviewHost,
  resolveManualStepSessionRejection,
  resolveDispatchConcurrency,
  resolveDispatchAgentRejection,
  resolveManualStepAbortRejection,
  resolveManualStepExecutionRejection,
  resolvePlanReviewRejection,
  canTakeOverPlanReview,
  resolveSessionControlRejection,
  REBOOT_ISSUE_NUMBER,
  REBOOT_REPOSITORY,
  SELF_UPDATE_ISSUE_NUMBER,
  SELF_UPDATE_REPOSITORY,
  SESSION_CONTROL_JOB_KINDS,
  SESSION_LAUNCH_JOB_KINDS,
  type CodeReviewRejection,
  type ManualStepSessionRejection,
  type AgentPauseReason,
  type DispatchAgent,
  type DispatchAgentPauseState,
  type DispatchEnqueueRejection,
  type DispatchHostView,
  type DispatchJobKind,
  type DispatchJobStatus,
  type DispatchJobView,
  type DispatchReportStatus,
  type ManualStepAbortRejection,
  type ManualStepExecutionRejection,
  type PlanReviewRejection,
  type PreviewAction,
  type SessionControlJobKind,
  type SessionControlRejection,
} from "@/lib/dispatch/dispatch-job";
import { MANUAL_STEP_LABEL } from "@/lib/github/approval-labels";
import { HIGH_PRIORITY_LABEL } from "@/lib/branch-flow";
import { parseReleaseProgress } from "@/lib/release-verification-progress";
import {
  hasActiveReleaseVerify,
  releaseVerifyBusyHosts,
  selectControlCandidates,
  yieldIfNotFirstVerify,
} from "@/lib/dispatch/release-verify-serial";
import {
  extractRunnableManualStepCommands,
  fillManualStepPlaceholders,
  findInteractiveCommand,
  findPlaceholder,
  normalizeManualStepPlaceholderValues,
  parseManualStepRunTarget,
  resolveManualStepRunTarget,
  MANUAL_STEP_TIMEOUT_SECONDS,
} from "@/lib/manual-step-command";
import { parseManualStepGuide, resolveManualStepDevice } from "@/lib/manual-step-guide";

/**
 * ディスパッチのジョブキュー（#1179）のDB操作。
 *
 * 方式はpull型で、issue-deckはジョブを置くだけ。サブPCのpollerが
 * `POST /api/dispatch/claim`で取りに来る（VPSがtailnetに未参加で、Tailscale SSHに
 * forced commandが無いため。#1176）。
 *
 * **定期実行の仕組みを持たない。** タイムアウトはenqueue・claim・一覧取得のたびに
 * `expireStaleDispatchJobs`が掃く遅延評価にしている。VPS上にcronやワーカーを増やすと、
 * それ自体の死活監視が要るようになる。ポーリングが60秒間隔で来るぶん、掃く機会は十分にある。
 */

/** `launchHoldSessions`列（JSON配列）を読み戻す。壊れていれば空配列 */
function parseLaunchHoldSessions(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

// 画面へ返す形（`DispatchJobView`・`DispatchHostView`）の定義は`dispatch-job.ts`にある。
// このモジュールはPrismaクライアントを読み込むため、クライアントコンポーネント（#1180）から
// importできない。型だけを再輸出して、サーバー側の呼び出し元が経路を意識せずに使えるようにする。
export type { DispatchHostView, DispatchJobView };

/**
 * @param issueTitle Issueのタイトル（#1519）。**既定は`null`。**
 *   引けるのは一覧取得（`listDispatchState`）だけで、そこは1クエリでまとめて解決する。
 *   ジョブを積んだ直後の戻り値のためだけにenqueueごとへクエリを1本足すことはしない
 *   （画面は積んだジョブを楽観的に差し込むが、次の取得＝未完了がある間は5秒でタイトルが埋まる）。
 */
/**
 * DBの行を画面向けの形へ。
 *
 * **引き当てたIssue（`issue`）はオブジェクトで受け取る。** 位置引数で足すと、`jobs.map(toJobView)`と
 * 書いたときに`Array#map`の第2引数（index）がそのまま入る事故が起きる（`listDispatchState`の
 * コメント参照）。
 */
function toJobView(
  job: DispatchJob,
  issue: { id: string; title: string } | null = null,
): DispatchJobView {
  const manualStepValues = parseManualStepPlaceholderValues(job.placeholderValues);
  return {
    id: job.id,
    repositoryFullName: job.repositoryFullName,
    issueNumber: job.issueNumber,
    issueTitle: issue?.title ?? null,
    issueId: issue?.id ?? null,
    targetHost: job.targetHost,
    kind: job.kind,
    // DBの値も信用せず、既知の語だけを通す（#2505。`previewAction`と同じ作法で、列を手で
    // 書き換えられても`ISSUE_DECK_AGENT`へ届く語は変わらない）
    agent: readDispatchAgent(job.agent),
    // DBの値も信用せず、既知の語だけを通す（#2717。未知の語・null はどちらも
    // 「設定の既定に従う」= null になる。`agent`と同じ作法だが、既定へ落とすのではなく
    // **落とし先が「指定なし」**である点だけが違う）
    claudeModel: parseJobClaudeModel(job.claudeModel),
    // 同じ作法（#3192）。既知の語だけを通し、未知の語・nullは「設定の既定に従う」
    codexModel: parseCodexLocalModel(job.codexModel),
    geminiModel: parseGeminiModel(job.geminiModel),
    effort: parseLaunchEffort(job.effort),
    // 既知のDeepSeekモデルだけを通す（#6290。未知の語・nullはDeepSeekを使わない）
    deepSeekModel: parseReviewDeepSeekModel(job.deepSeekModel),
    // 既知の語だけを通す（#3496。未知の語・nullは通常の起動＝null）
    handoffFrom: parseDispatchAgent(job.handoffFrom),
    handoffTranscript: job.handoffTranscript === true,
    status: job.status,
    message: job.message,
    instruction: job.instruction,
    // 停滞からの復旧として送った追加指示か（#2886）。pollerが許可する状態イベントを
    // 広げる判断材料でもあり、`succeeded`の報告で確認待ちを外す条件でもある
    recovery: job.recovery,
    stashInput: job.stashInput,
    command: job.command,
    placeholderValues: manualStepValues,
    // **サーバー側で差し込んだ結果も渡す**（#2403）。pollerは自分でも差し込み直し、
    // ここと一致しなければ実行しない（照合を2回行うのと同じ形の2枚目の壁）
    resolvedCommand:
      job.command === null || manualStepValues === null
        ? job.command
        : fillManualStepPlaceholders(job.command, manualStepValues),
    manualStepLine: job.manualStepLine,
    // DBの値も信用せず、既知の2語だけを通す（#2901。`previewAction`と同じ作法）
    manualStepRunTarget: parseManualStepRunTarget(job.manualStepRunTarget),
    targetJobId: job.targetJobId,
    // DBの値も信用せず、既知の3語だけを通す（#2444。列を手で書き換えられても、
    // pollerへ届く操作の種類は変わらない）
    previewAction: parsePreviewAction(job.previewAction),
    exitCode: job.exitCode,
    commandOutput: job.commandOutput,
    // 発行したペアリングコード（#2524）。**期限を過ぎたら返さない。**
    // 列そのものは`expireStaleDispatchJobs`が空にするが、掃くのは次の巡（最大30秒後）なので、
    // 読む側でも切る——切れたコードを画面へ出すと、押した人は効かないコードを打ち込むことになる
    codexPairingCode: isCodexPairingExpired(job.codexPairingExpiresAt)
      ? null
      : parseCodexPairingCode(job.codexPairingCode),
    codexPairingExpiresAt: isCodexPairingExpired(job.codexPairingExpiresAt)
      ? null
      : (job.codexPairingExpiresAt?.toISOString() ?? null),
    tmuxSessionName: job.tmuxSessionName,
    // develop向けPRのAIレビュー（#3990）。他の種別では全部null
    prNumber: job.prNumber,
    baseSha: job.baseSha,
    headSha: job.headSha,
    // 統合検証（#4237）で実行するコマンド。**サーバーの設定を正にして、pollerへ渡す**
    // （チェックアウトの中身に実行内容を決めさせない）
    ...(job.kind === "RELEASE_VERIFY"
      ? {
          releaseVerify: {
            commands: buildIntegrationCommands(job.repositoryFullName),
            macBuildCheck: getReleaseVerificationConfig(job.repositoryFullName).macBuildCheck === true,
          },
        }
      : {}),
    reviewVerdict: job.reviewVerdict,
    queuePriority: job.queuePriority,
    createdAt: job.createdAt.toISOString(),
    claimedByHost: job.claimedByHost,
    claimedAt: job.claimedAt?.toISOString() ?? null,
    startedAt: job.startedAt?.toISOString() ?? null,
    finishedAt: job.finishedAt?.toISOString() ?? null,
    reviewPostedAt: job.reviewPostedAt?.toISOString() ?? null,
    planReviewDecidedAt: job.planReviewDecidedAt?.toISOString() ?? null,
  };
}

/**
 * `DispatchJob.placeholderValues`（JSON列）を、差し込みに使える形だけに絞って読む（#2403）。
 *
 * **DBに入っている値も信用しない。** 保存時にも`normalizeManualStepPlaceholderValues`を
 * 通しているが、読む側で絞り直しておけば、列を手で書き換えられても差し込める形は変わらない。
 */
function parseManualStepPlaceholderValues(value: unknown): Record<string, string> | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  return normalizeManualStepPlaceholderValues(value as Record<string, unknown>);
}

/** ISO文字列をそのままDBの日時列へ入れるための変換。渡されなければ`null`（列も`null`へ戻す） */
function toDate(iso: string | null | undefined): Date | null {
  return iso ? new Date(iso) : null;
}

function toHostView(host: DispatchHost, now: Date): DispatchHostView {
  return {
    name: host.name,
    repositories: parseDispatchHostRepositories(host.repositories),
    contractVersion: host.contractVersion,
    online: isDispatchHostOnline(host.lastSeenAt, now),
    lastSeenAt: host.lastSeenAt.toISOString(),
    sessionControlCapable: host.sessionControlCapable,
    instructionCapable: host.instructionCapable,
    stashInputCapable: host.stashInputCapable,
    manualStepCapable: host.manualStepCapable,
    manualStepAbortCapable: host.manualStepAbortCapable,
    manualStepValuesCapable: host.manualStepValuesCapable,
    manualStepVpsCapable: host.manualStepVpsCapable,
    planReviewCapable: host.planReviewCapable,
    planReviewAgentCapable: host.planReviewAgentCapable,
    codeReviewCapable: host.codeReviewCapable,
    codexCapable: host.codexCapable,
    geminiCapable: host.geminiCapable,
    codexRemoteControlCapable: host.codexRemoteControlCapable,
    manualStepSessionCapable: host.manualStepSessionCapable,
    manualStepApprovalCapable: host.manualStepApprovalCapable,
    priority: host.priority,
    reviewFixCapable: host.reviewFixCapable,
    prReviewCapable: host.prReviewCapable,
    claudePrReviewCapable: host.claudePrReviewCapable,
    releaseVerifyCapable: host.releaseVerifyCapable,
    releaseReviewCapable: host.releaseReviewCapable,
    releaseFixCapable: host.releaseFixCapable,
    chatCodexCapable: host.chatCodexCapable,
    remoteSessionCapable: host.remoteSessionCapable,
    iosWidgetSnapshotCapable: host.iosWidgetSnapshotCapable,
    secretProvisionCapable: host.secretProvisionCapable,
    selfUpdateCapable: host.selfUpdateCapable,
    maxSessions: host.maxSessions,
    liveSessions: host.liveSessions,
    // 5列は「まとめて入るかまとめてnullか」で保存されている（#1567）。読むときも同じ扱いにし、
    // 1つでも欠けていれば使用率そのものを出さない（欠けた項目が0＝空きに見えるのを避ける）。
    // **SWAPの2列はこの5列に含めない**（#1624。欠けていてもCPU・メモリ・ディスクは出す）
    metrics:
      host.cpuPercent === null ||
      host.memoryUsedMb === null ||
      host.memoryTotalMb === null ||
      host.diskUsedGb === null ||
      host.diskTotalGb === null
        ? null
        : {
            cpuPercent: host.cpuPercent,
            memoryUsedMb: host.memoryUsedMb,
            memoryTotalMb: host.memoryTotalMb,
            diskUsedGb: host.diskUsedGb,
            diskTotalGb: host.diskTotalGb,
            // SWAPの2列は上の5列と別扱い（#1624）。**片方だけ入っていれば対でnullへ倒す。**
            // 使用量だけが残った状態を「総量0のSWAPが埋まっている」と読ませない
            swapUsedMb: host.swapTotalMb === null ? null : host.swapUsedMb,
            swapTotalMb: host.swapUsedMb === null ? null : host.swapTotalMb,
          },
    // 起動の見送り（#2095）。**3列が揃っているときだけ見送り扱いにする**（使用率の5列と同じ向き。
    // 1つでも`null`なら`parseDispatchHostLaunchHold`が全体を落とす）。理由だけが残った状態を
    // 「0%で見送っている」と読ませない
    launchHold: parseDispatchHostLaunchHold({
      reason: host.launchHoldReason,
      percent: host.launchHoldPercent,
      thresholdPercent: host.launchHoldThresholdPercent,
      sessions: parseLaunchHoldSessions(host.launchHoldSessions),
    }),
    // チェックアウトの版（#1612）。**`commit`が無ければ申告そのものが無かった扱い**で、
    // 残りの4列は「取れなかった項目」として個別にnullになりうる（`parseDispatchHostCheckout`
    // と同じ向き。使用率の5列のように「まとめて入るかまとめてnullか」にはしない）
    checkout:
      host.checkoutCommit === null
        ? null
        : {
            commit: host.checkoutCommit,
            // 起動時のコミット（#2815）。`commit`と食い違っていれば、pollerは古いコードのまま
            // 走っている。申告していないpollerでは`null`
            startedCommit: host.checkoutStartedCommit,
            branch: host.checkoutBranch,
            committedAt: host.checkoutCommittedAt?.toISOString() ?? null,
            behindCount: host.checkoutBehind,
            fetchedAt: host.checkoutFetchedAt?.toISOString() ?? null,
          },
    previewCapable: host.previewCapable,
    rebootCapable: host.rebootCapable,
    // 再起動まわりの申告（#2496）。**`rebootRequired`が無ければ申告そのものが無かった扱い**で、
    // 残りの2列は「取れなかった項目」として個別にnullになりうる（チェックアウトと同じ向き）
    reboot:
      host.rebootRequired === null
        ? null
        : {
            required: host.rebootRequired,
            requiredSince: host.rebootRequiredSince?.toISOString() ?? null,
            bootedAt: host.bootedAt?.toISOString() ?? null,
          },
    // **申告が無ければ`null`**（絞り込めない）。空配列へ倒すと、対応していないpollerのホストで
    // 一覧が丸ごと消える。壊れたJSONも同じ扱いにする（`parseDispatchHostRepositories`は
    // 壊れていれば空配列を返すため、そこでは区別が付かない）
    previewRepositories:
      host.previewRepositories === null
        ? null
        : parseDispatchHostRepositories(host.previewRepositories),
    // 動いている確認環境（#2444）。**`repository`と`port`が揃っているときだけ動いている扱い**で、
    // 残りは「取れなかった項目」として個別にnullになりうる（チェックアウトの版と同じ向き）。
    // `tailscale serve`が使えないホストにURLは無く、`--no-update`で起こせばブランチが無い
    preview:
      host.previewRepository === null || host.previewPort === null
        ? null
        : {
            repository: host.previewRepository,
            port: host.previewPort,
            branch: host.previewBranch,
            url: host.previewUrl,
            commit: host.previewCommit,
            subject: host.previewSubject,
            startedAt: host.previewStartedAt?.toISOString() ?? null,
            idleMinutes: host.previewIdleMinutes,
            seed:
              host.previewSeedStatus === "seeded" ||
              host.previewSeedStatus === "skipped" ||
              host.previewSeedStatus === "failed"
                ? { status: host.previewSeedStatus, note: host.previewSeedNote }
                : null,
          },
    // Prismaの`String?`列にはJSON文字列として保存される。ホストから届いた配列を検証する
    // `parseDispatchPlanReviewSessions`へそのまま渡すと常に`null`になり、実行中の計画レビューが
    // 実行状況から消える。壊れた過去の値も画面全体を止めないよう、復元に失敗したら空配列にする。
    planReviewSessions: parseStoredPlanReviewSessions(host.planReviewSessions),
  };
}

function parseStoredPlanReviewSessions(value: string | null): DispatchPlanReviewSession[] {
  if (value === null) return [];
  try {
    return parseDispatchPlanReviewSessions(JSON.parse(value)) ?? [];
  } catch {
    return [];
  }
}

async function getDispatchConcurrency(): Promise<number> {
  const setting = await db.appSetting.findUnique({ where: { id: 1 } });
  return setting?.dispatchConcurrency ?? DISPATCH_CONCURRENCY_DEFAULT;
}

/**
 * エージェント別の新規実行の一時停止状態を読む（#2994）。行が無ければ両方`null`（稼働中）。
 *
 * **保存されているコードも読み直しで検証する**（`step`・`reapReason`と同じ理由。列は
 * `String?`なので古い版・知らない値が残っていることがある）。
 */
export async function readAgentDispatchPauseState(): Promise<DispatchAgentPauseState> {
  const setting = await db.appSetting.findUnique({
    where: { id: 1 },
    select: { claudeDispatchPauseReason: true, codexDispatchPauseReason: true, geminiDispatchPauseReason: true },
  });
  return {
    claude: parseAgentPauseReason(setting?.claudeDispatchPauseReason),
    gemini: parseAgentPauseReason(setting?.geminiDispatchPauseReason),
    codex: parseAgentPauseReason(setting?.codexDispatchPauseReason),
  };
}

async function writeAgentPauseReason(
  agent: DispatchAgent,
  reason: AgentPauseReason | null,
): Promise<DispatchAgentPauseState> {
  const data =
    agent === "gemini" ? { geminiDispatchPauseReason: reason } : agent === "claude" ? { claudeDispatchPauseReason: reason } : { codexDispatchPauseReason: reason };
  const updated = await db.appSetting.upsert({
    where: { id: 1 },
    create: { id: 1, ...data },
    update: data,
    select: { claudeDispatchPauseReason: true, codexDispatchPauseReason: true, geminiDispatchPauseReason: true },
  });
  return {
    claude: parseAgentPauseReason(updated.claudeDispatchPauseReason),
    gemini: parseAgentPauseReason(updated.geminiDispatchPauseReason),
    codex: parseAgentPauseReason(updated.codexDispatchPauseReason),
  };
}

/**
 * 人がトグルを操作したときの一時停止（#2994。`POST /api/dispatch/agent-pause`が呼ぶ）。
 *
 * **理由は常に`manual`。** ONにする（`paused: false`）ときは、自動検知（`usage_limit`）で
 * 止まっていた場合も含めて必ず解除する——人が押した以上、以後は稼働中として扱う。
 * OFFにする（`paused: true`）ときは理由を`manual`で上書きする。以後、枠が回復しても
 * `sweepAgentUsageLimitPause`は`manual`を触らず、人がもう一度ONにするまで止まったまま。
 */
export async function setAgentDispatchPause(params: {
  agent: DispatchAgent;
  paused: boolean;
}): Promise<DispatchAgentPauseState> {
  return writeAgentPauseReason(params.agent, params.paused ? "manual" : null);
}

/** サブスク枠の使用率を1件ぶんだけ取り出した形。テストで差し込みやすいよう最小限にしてある */
type CodexUsageSnapshotLite = { primaryUsedPercent: number; primaryResetsAt: Date };
type ClaudeUsageWindowLite = { key: string; status: string | null; remainingPercent: number };

/** Codexが「枠を使い切った」と見なす使用率のしきい値。100%（厳密一致）にしている */
const CODEX_USAGE_PAUSE_THRESHOLD_PERCENT = 100;

async function getLatestCodexUsageSnapshotLite(): Promise<CodexUsageSnapshotLite | null> {
  return db.codexUsageSnapshot.findFirst({
    orderBy: { observedAt: "desc" },
    select: { primaryUsedPercent: true, primaryResetsAt: true },
  });
}

/**
 * Claudeの5時間枠・週間枠の状態を、サブPCのローカルセッションと同じサブスク枠から読む
 * （#2994・#3013）。
 *
 * 新しいpoller側の検知は作らず、既存の`fetchClaudeUsage`（`src/lib/claude/usage.ts`）を
 * そのまま使う。**探りリクエストは`CLAUDE_CODE_OAUTH_TOKEN`で送っており、これはサブPCの
 * ローカルセッションが使うのと同じサブスク枠のトークン**（`src/lib/claude/request.ts`）。
 * 5分キャッシュが効くため、`claim`への相乗り（30秒間隔）で毎回呼んでも枠をほぼ消費しない。
 * トークン未設定・取得失敗のときは`null`（＝この巡は判定しない）。
 *
 * **5時間枠（`5h`）だけでなく週間枠（`7d`）も返す。** 週間枠を使い切った場合、5時間枠側は
 * `allowed`のままのことがあり、5時間枠だけを見ると自動一時停止が発火しない（#3013の
 * レビュー指摘）。
 */
async function getClaudeUsageWindowsLite(): Promise<ClaudeUsageWindowLite[] | null> {
  const token = process.env.CLAUDE_CODE_OAUTH_TOKEN;
  if (!token) return null;
  try {
    const usage = await fetchClaudeUsage(token);
    if (usage.windows.length === 0) return null;
    return usage.windows.map((window) => ({
      key: window.key,
      status: window.status,
      remainingPercent: window.remainingPercent,
    }));
  } catch {
    return null;
  }
}

/**
 * サブスク枠を使い切った／回復したことを検知し、一時停止を自動でON/OFFする（#2994）。
 *
 * **`POST /api/dispatch/claim`への相乗り**（夜間実行・確認待ちPushの巡回と同じ形）で呼ぶ。
 * 人が押した`manual`は一切触らない——このスイープが動かすのは`usage_limit`だけ。
 *
 * - **Codex**: `CodexUsageSnapshot`（pollerが定期報告）の`primaryUsedPercent`が
 *   {@link CODEX_USAGE_PAUSE_THRESHOLD_PERCENT}に達したら自動でON。**解除は`primaryResetsAt`の
 *   経過で判定する**（一時停止中は新しいCodexセッションが動かず`usedPercent`が更新されないため、
 *   使用率が下がるのを待つと永久に解除できない）。
 * - **Claude**: `fetchClaudeUsage`の5時間枠・週間枠の**いずれか**が`rejected`（または残り0%）に
 *   なったら自動でON、**両方**allowed側に戻ったら自動でOFF（Anthropic側のヘッダがリセットを
 *   反映するのを都度読むだけで、Codexと違って時刻を自前で持つ必要が無い）。
 */
export async function sweepAgentUsageLimitPause(params: {
  now?: Date;
  getCodexUsageSnapshot?: () => Promise<CodexUsageSnapshotLite | null>;
  getClaudeUsageWindows?: () => Promise<ClaudeUsageWindowLite[] | null>;
} = {}): Promise<void> {
  const now = params.now ?? new Date();
  const state = await readAgentDispatchPauseState();

  if (state.codex !== "manual") {
    const snapshot = await (params.getCodexUsageSnapshot ?? getLatestCodexUsageSnapshotLite)();
    if (snapshot) {
      if (state.codex === "usage_limit") {
        if (now.getTime() >= snapshot.primaryResetsAt.getTime()) {
          await writeAgentPauseReason("codex", null);
        }
      } else if (snapshot.primaryUsedPercent >= CODEX_USAGE_PAUSE_THRESHOLD_PERCENT) {
        await writeAgentPauseReason("codex", "usage_limit");
      }
    }
  }

  if (state.claude !== "manual") {
    const windows = await (params.getClaudeUsageWindows ?? getClaudeUsageWindowsLite)();
    if (windows) {
      const exhausted = windows.some(
        (window) => window.status === "rejected" || window.remainingPercent <= 0,
      );
      if (state.claude === "usage_limit") {
        if (!exhausted) await writeAgentPauseReason("claude", null);
      } else if (exhausted) {
        await writeAgentPauseReason("claude", "usage_limit");
      }
    }
  }
}

/**
 * 期限切れのジョブをTIMEOUTへ落とす。**呼ばれたときにだけ動く**（上のコメント参照）。
 *
 * `activeKey`をnullへ戻すのが要点で、これをしないと同じIssueに次のジョブを積めなくなる。
 * サブPCが落ちたまま復帰しない場合に、ジョブが滞留して以降の起動を封じるのを防ぐ。
 *
 * **起動ジョブは落とす前にセッションを見る**（#1620）。詳細は`rescueLaunchedJobs`。
 */
export async function expireStaleDispatchJobs(now: Date = new Date()): Promise<number> {
  const claimDeadline = new Date(now.getTime() - DISPATCH_CLAIM_TIMEOUT_MS);
  const heartbeatDeadline = new Date(now.getTime() - DISPATCH_HEARTBEAT_TIMEOUT_MS);
  const controlDeadline = new Date(now.getTime() - DISPATCH_CONTROL_QUEUE_TIMEOUT_MS);

  const stale = await db.dispatchJob.findMany({
    where: {
      OR: [
        { status: "CLAIMED", claimedAt: { lt: claimDeadline } },
        { status: "RUNNING", heartbeatAt: { lt: heartbeatDeadline } },
        // heartbeatが一度も届かないままRUNNINGになっている場合はstartedAtで測る
        { status: "RUNNING", heartbeatAt: null, startedAt: { lt: heartbeatDeadline } },
        // 取りに来られないまま古びた制御ジョブ（#1332）。**起動ジョブと違い、待たせるほど
        // 危険になる**（何時間も後に届いた`C-c`は、そのとき走っている別の作業を止める）。
        // **手作業の代行実行（#1828）も同じ扱い**——承認した時点のホストの状態に対する実行で、
        // 何時間も後に届いてよいものではない
        {
          status: "QUEUED",
          kind: { in: [...SESSION_CONTROL_JOB_KINDS, ...OUT_OF_BAND_JOB_KINDS] },
          createdAt: { lt: controlDeadline },
        },
        // 取りに来られないまま古びたPRレビュー（#3990）。**30分待たず、起動前の失敗として早く
        // 確定させる**——これがActionsの最大30分ポーリングを廃止できる前提。サブPCが
        // オフライン・pollerが対応していない場合、ここで`TIMEOUT`になり最終マージ判定が再開される
        { status: "QUEUED", kind: "PR_REVIEW", createdAt: { lt: controlDeadline } },
        // リリースの統合検証（#4237）も同じ。取りに来られないなら早く`TIMEOUT`にして画面へ出す
        { status: "QUEUED", kind: "RELEASE_VERIFY", createdAt: { lt: controlDeadline } },
        { status: "QUEUED", kind: "RELEASE_REVIEW", createdAt: { lt: controlDeadline } },
        { status: "QUEUED", kind: "RELEASE_FIX", createdAt: { lt: controlDeadline } },
        { status: "QUEUED", kind: "REVIEW_FIX", createdAt: { lt: new Date(now.getTime() - 30 * 60_000) } },
      ],
    },
    select: {
      id: true,
      status: true,
      kind: true,
      targetHost: true,
      repositoryFullName: true,
      issueNumber: true,
      tmuxSessionName: true,
      heartbeatAt: true,
      instruction: true,
      prNumber: true,
      headSha: true,
    },
  });

  const launchedSessions = await findSessionsForStaleLaunchJobs(stale, now);
  // 統合ビルドの順番待ち（#6252）は、同じホストで統合ビルドが動いている間・終わった直後は切らない
  const verifyBusyHosts = stale.some((job) => job.status === "QUEUED" && job.kind === "RELEASE_VERIFY")
    ? await releaseVerifyBusyHosts(controlDeadline)
    : new Set<string>();

  let expired = 0;
  for (const job of stale) {
    if (job.status !== "CLAIMED" && job.status !== "RUNNING" && job.status !== "QUEUED") continue;
    if (job.status === "QUEUED" && job.kind === "RELEASE_VERIFY" && job.targetHost && verifyBusyHosts.has(job.targetHost)) continue;
    const launched = launchedSessions.get(staleJobSessionKey(job));
    // 掃いている間にpollerが報告してくる可能性があるため、状態と生存時刻を条件に含めて更新する。
    // 0件で落ちるのは「先に報告が届いた」ということなので、そのまま無視してよい。
    const result = await db.dispatchJob.updateMany({
      where: { id: job.id, status: job.status, heartbeatAt: job.heartbeatAt },
      data: launched
        ? {
            status: "SUCCEEDED",
            activeKey: null,
            finishedAt: now,
            // 報告が届いていればここに入っていた値。実行ログ（`tmux attach`）の在り処なので補う
            tmuxSessionName: job.tmuxSessionName ?? launched,
            message: describeDispatchReportLost(launched),
            // **終わったら埋めた値を捨てる**（#2403。報告で終わる経路と同じ）
            placeholderValues: Prisma.DbNull,
            initialPrompt: null,
          }
        : {
            status: "TIMEOUT",
            activeKey: null,
            finishedAt: now,
            message:
              job.status === "QUEUED"
                ? describeDispatchControlTimeout()
                : describeDispatchTimeout(job.status),
            placeholderValues: Prisma.DbNull,
            initialPrompt: null,
          },
    });
    expired += result.count;
    if (result.count > 0 && job.kind === "REVIEW_FIX") {
      // 引き継ぎ側は`jobs.ts`を使うため、ここでは遅延で読み込む（循環参照を避ける）
      const { handOffReviewFixJob } = await import("@/lib/dispatch/review-fix-handoff");
      await handOffReviewFixJob(job, { step: "DeskMiniのレビュー修正が時間切れ", output: null });
    }
    if (result.count > 0 && !launched && job.instruction === REPAIR_HANDOFF_INSTRUCTION) {
      const { reportRepairHandoffJobFailure } = await import("@/lib/dispatch/repair-handoff-run");
      await reportRepairHandoffJobFailure(job, "timeout", "時間内に処理されませんでした");
    }
  }

  // **期限の切れたペアリングコードを列ごと空にする**（#2524）。ジョブの状態とは無関係に、
  // 値そのものに10分の寿命がある。読む側（`toJobView`）でも切っているが、そちらは画面に
  // 出さないだけで、行にはコードが残る——**資格情報を持ち続ける理由が無い**ので消す
  // （`placeholderValues`を終了時に捨てるのと同じ立場）。
  await db.dispatchJob.updateMany({
    where: { codexPairingExpiresAt: { lt: now } },
    data: { codexPairingCode: null, codexPairingExpiresAt: null },
  });

  return expired;
}

type StaleDispatchJob = {
  status: DispatchJobStatus;
  kind: DispatchJobKind;
  targetHost: string;
  repositoryFullName: string;
  issueNumber: number;
};

function staleJobSessionKey(job: StaleDispatchJob): string {
  return `${job.targetHost} ${job.repositoryFullName} ${job.issueNumber}`;
}

/**
 * 期限切れの起動ジョブのうち、**実際にはセッションが立っているもの**を拾う（#1620）。
 * 戻り値はジョブの`staleJobSessionKey`→ tmuxセッション名。
 *
 * pollerは`succeeded`の報告に失敗しても再送を諦める（`report_job`）。issue-deckが一時的に
 * 応答しなかっただけでも、tmuxセッションは立っているのにジョブは`RUNNING`のまま残り、
 * 10分後にここでタイムアウトになる。その結果、**同じIssueが実行キューの「実行中」
 * （セッション一覧）と「直近の失敗」に同時に出る**（#1620で実際に起きた。
 * `journalctl`に「ジョブ状態の報告に失敗しました（… → succeeded）」が残っていた）。
 *
 * **セッションの報告が新しいものだけを見る。** pollerごと落ちている場合、`ALIVE`の行は
 * そのまま古びて残る。判定材料が古いまま「起動できていた」と決めると、本当に落ちた起動を
 * 成功として隠すことになるため、ホストの生存判定（`DISPATCH_HOST_ONLINE_WINDOW_MS`）と
 * 同じ窓の内側で報告されているセッションに限る。
 */
async function findSessionsForStaleLaunchJobs(
  stale: readonly StaleDispatchJob[],
  now: Date,
): Promise<Map<string, string>> {
  // 制御ジョブ（枠外で走り、tmuxを1回叩いて終わる）はセッションを立てないので対象外。
  //
  // **計画レビュー（#1855）・コードレビュー（#698）も外す。** セッションは立てるが、名前が
  // `-issue-`の規約から外れているためpollerは報告せず、`DispatchSession`の行にならない。
  // ここで拾おうとすると、代わりに**同じIssueの実装セッション**（計画の承認待ちなどで
  // 生きている）に一致し、届かなかったレビューを「そのセッションで起動できていた」ことに
  // してしまう。判定は`SESSION_REPORTED_JOB_KINDS`を正とする（#2443）。
  const launchJobs = stale.filter(
    (job) =>
      isSessionReportedJobKind(job.kind) && (job.status === "CLAIMED" || job.status === "RUNNING"),
  );
  if (launchJobs.length === 0) return new Map();

  const sessions = await db.dispatchSession.findMany({
    where: {
      state: "ALIVE",
      lastReportedAt: { gte: new Date(now.getTime() - DISPATCH_HOST_ONLINE_WINDOW_MS) },
      OR: launchJobs.map((job) => ({
        host: job.targetHost,
        repositoryFullName: job.repositoryFullName,
        issueNumber: job.issueNumber,
      })),
    },
    select: { host: true, repositoryFullName: true, issueNumber: true, tmuxSessionName: true },
  });

  return new Map(
    sessions.map((session) => [
      `${session.host} ${session.repositoryFullName} ${session.issueNumber}`,
      session.tmuxSessionName,
    ]),
  );
}

/**
 * 「おまかせ」の判定の記録（#4853）を`DispatchJob`・`NightlyRunEntry`の3列へ展開する。
 * 確率はJSON列なので、無いときは`null`ではなく`Prisma.DbNull`を書く。
 */
export function modelPickRecordColumns(record: ModelPickRecord | null | undefined) {
  return {
    modelPickSource: record?.source ?? null,
    modelPickModel: record?.model ?? null,
    modelPickProbabilities: record?.probabilities ?? Prisma.DbNull,
  };
}

type LaunchTargetHost = NonNullable<Awaited<ReturnType<typeof db.dispatchHost.findUnique>>>;

export type LaunchTargetCheck =
  | { ok: true; host: LaunchTargetHost }
  | { ok: false; rejection: DispatchEnqueueRejection; message: string };

/**
 * 起動ジョブをそのホストへ置いてよいかの判定（積む時と、順番待ちを別ホストへ移す時で共通。#5589）。
 *
 * **2か所に別々に書くと、文言や条件が将来ずれる**ため`enqueueDispatchJob`から切り出した。
 * `skipAliveSessionCheck`は引き継ぎ起動（`handoffFrom`）のように、生きているセッションを
 * 承知で積む場合に立てる。
 */
async function checkLaunchTarget(params: {
  hostName: string;
  repositoryFullName: string;
  issueNumber: number;
  agent: DispatchAgent;
  skipAliveSessionCheck: boolean;
  now: Date;
}): Promise<LaunchTargetCheck> {
  const { now, agent } = params;
  const host = await db.dispatchHost.findUnique({ where: { name: params.hostName } });
  // そのエージェントの新規実行が一時停止されていないか（#2994）。**先に読んでおき、
  // `reject`のメッセージ組み立てにも使う。** 画面の先出し判定（`resolveDispatchTargetRejection`）
  // と同じ位置（ホストの生存・エージェント対応の直後、未完了ジョブ・生きているセッションの
  // 判定より前）で弾く。一括投入は先出し判定を通してからオプションの
  // ラベルを書くため、ここで弾かないと一時停止中の一括投入でラベルだけが書かれてジョブが
  // 1件も積まれない
  const agentPauseState = await readAgentDispatchPauseState();
  const agentPauseReason = agentPauseState[agent];
  const reject = (
    rejection: DispatchEnqueueRejection,
    session?: Pick<DispatchSessionView, "host" | "tmuxSessionName">,
  ): LaunchTargetCheck => ({
    ok: false,
    rejection,
    message: describeDispatchEnqueueRejection(rejection, {
      hostName: params.hostName,
      repositoryFullName: params.repositoryFullName,
      session,
      agentPauseReason,
    }),
  });

  if (!host) return reject("host_unknown");
  if (!isDispatchHostOnline(host.lastSeenAt, now)) return reject("host_offline");
  if (!parseDispatchHostRepositories(host.repositories).includes(params.repositoryFullName)) {
    return reject("repository_not_runnable");
  }

  // 既定以外のエージェント（#2505）は、対応を申告しているホストにしか配らない。
  // **理由の文言は画面と同じ関数から取る**（`resolveDispatchAgentRejection`）。ここは
  // ホストの行を持っているので`toHostView`を通さず、判定に要る2つだけを渡す
  const agentRejection = resolveDispatchAgentRejection(
    { name: host.name, geminiCapable: host.geminiCapable, codexCapable: host.codexCapable } as DispatchHostView,
    agent,
  );
  if (agentRejection) {
    return { ok: false, rejection: "agent_not_capable", message: agentRejection };
  }

  if (agentPauseReason) return reject("agent_paused");

  // 既に動いているセッションがあれば積ませない（#1311）。**画面側の`findBlockingSession`と
  // 同じ判定をここでも行う。** 一括投入（`bulk-dispatch-bar.tsx`）は個々のIssueの判定を
  // API側へ委ねているため、画面だけに置くとそちらが素通りする。
  //
  // 判定の材料がDBの行かビューかの違いだけで、中身は`findBlockingSession`と揃えている
  // （`ALIVE`に限る・所属ホストが応答している場合だけ止める・ホストは問わない）。ホストの
  // 生存判定を`host.online`ではなく`isDispatchHostOnline`で行うのは、上のhost_offlineの
  // 判定と同じ理由（サーバー側は生の`lastSeenAt`を持っている）。
  const aliveSession = await db.dispatchSession.findFirst({
    where: {
      repositoryFullName: params.repositoryFullName,
      issueNumber: params.issueNumber,
      state: "ALIVE",
    },
    orderBy: { lastReportedAt: "desc" },
  });
  if (aliveSession && !params.skipAliveSessionCheck) {
    // 別ホストで動いている場合もあるため、積み先のホストではなくセッションの所属ホストを見る
    const sessionHost =
      aliveSession.host === host.name
        ? host
        : await db.dispatchHost.findUnique({ where: { name: aliveSession.host } });
    if (sessionHost && isDispatchHostOnline(sessionHost.lastSeenAt, now)) {
      return reject("session_alive", aliveSession);
    }
  }

  // 起動した直後で、そのセッションの報告がまだ届いていなければ積ませない（#5656）。
  // 起動ジョブは`SUCCEEDED`で終わり、セッションは次の報告まで`ALIVE`の行にならないため、
  // 上の判定をすり抜けて同じIssueを二重に起動できてしまう。判定は画面の
  // `isLaunchAwaitingSessionReport`と同じ（`lastReportedAt`が起動以降の行があれば報告済み）
  if (!params.skipAliveSessionCheck) {
    const recentLaunch = await db.dispatchJob.findFirst({
      where: {
        repositoryFullName: params.repositoryFullName,
        issueNumber: params.issueNumber,
        kind: "LAUNCH",
        status: "SUCCEEDED",
        finishedAt: { gt: new Date(now.getTime() - LAUNCH_SESSION_REPORT_GRACE_MS) },
      },
      orderBy: { finishedAt: "desc" },
    });
    if (recentLaunch?.finishedAt) {
      const reported = await db.dispatchSession.findFirst({
        where: {
          host: recentLaunch.targetHost,
          repositoryFullName: params.repositoryFullName,
          issueNumber: params.issueNumber,
          lastReportedAt: { gte: recentLaunch.finishedAt },
        },
        select: { id: true },
      });
      if (!reported) return reject("launch_awaiting_session");
    }
  }

  return { ok: true, host };
}

export type EnqueueDispatchJobResult =
  | { ok: true; job: DispatchJobView }
  | { ok: false; rejection: DispatchEnqueueRejection; message: string };

/**
 * ジョブを積む（画面から呼ぶ）。
 *
 * **実行できない組み合わせはここで弾き、理由を返す**（#1179のコメントの決定
 * 「ディスパッチ前に弾く」）。投げたのに何も起きない状態を作らないための要。
 */
export async function enqueueDispatchJob(params: {
  repositoryFullName: string;
  issueNumber: number;
  hostName: string;
  /**
   * 起こすエージェントCLI（#2505）。省略すると既定（`claude`）＝従来どおりの挙動。
   *
   * **既定以外を指定できるのは、対応を申告しているホストだけ**（`agent_not_capable`）。
   * 古いpollerはジョブの`agent`を読まないため、配るとCodexを選んだのにClaude Codeが
   * 黙って立つ。画面側でも選択欄を出さないが、**判定はここにも置く**（一括投入のように
   * 画面の判定を通らない経路があるため。`session_alive`と同じ理由）。
   */
  agent?: DispatchAgent;
  /**
   * このIssueだけに使うClaudeのモデル（#2717）。**省略・`null`は「設定の既定に従う」**で、
   * 従来どおりの挙動になる。
   *
   * **ホストの申告では塞がない**（`agent`と違う点）。`--model`はどのバージョンのClaude Codeでも
   * 受け付ける引数で、古いpollerに当たった場合はジョブの値が読まれず設定の既定で立つだけ
   * ——選んだのに別のCLIが立つ`agent`と違い、黙って壊れる方向が無い。
   */
  claudeModel?: JobClaudeModel | null;
  /**
   * このIssueだけに使うCodexのモデル（#3192。`agent`が`codex`のときだけ意味がある）。
   * `claudeModel`と同じく**省略・`null`は「設定の既定に従う」**で、ホストの申告では塞がない
   * （古いpollerに当たっても`-m`が付かず設定の既定で立つだけで、別のCLIが立つことは無い）。
   */
  codexModel?: CodexLocalModel | null;
  /** このIssueだけに使うGeminiのモデル（#6826）。省略・`null`はCLIの既定 */
  geminiModel?: GeminiModel | null;
  /** 推論の強さ（#6863）。省略・`null`はCLIの既定 */
  effort?: LaunchEffort | null;
  /**
   * 「おまかせ」の判定の記録（#4853）。**省略・`null`は記録しない**（全列null）。
   * 「実装を開始」ダイアログからの起動だけが渡し、検証は受け口が`parseModelPickRecord`で済ませておく。
   */
  modelPick?: ModelPickRecord | null;
  /**
   * 引き継ぎ元のエージェント（#3496）。**指定すると「別のAIで続ける」の起動になる。**
   *
   * 通常の起動と違うのは1点だけで、**動いているセッションがあっても弾かない**（`session_alive`）。
   * 引き継ぎは元セッションを止めて立て直すことが前提で、pollerが要約を書き出してから止める。
   * ホスト・リポジトリ・エージェントの対応と一時停止の判定は通常の起動と同じ（引き継ぎ先が
   * 一時停止中なら積まない）。**引き継ぎ元と同じエージェントも許す**（同じCLIで別のモデルへ
   * 切り替える用途）。
   */
  handoffFrom?: DispatchAgent | null;
  /** 引き継ぎ要約に元セッションの生の転記も添えるか（#3496。`handoffFrom`があるときだけ意味がある） */
  handoffTranscript?: boolean;
  requestedByUserId: string | null;
  now?: Date;
}): Promise<EnqueueDispatchJobResult> {
  const now = params.now ?? new Date();
  await expireStaleDispatchJobs(now);

  const agent = params.agent ?? DEFAULT_DISPATCH_AGENT;
  const target = await checkLaunchTarget({
    hostName: params.hostName,
    repositoryFullName: params.repositoryFullName,
    issueNumber: params.issueNumber,
    agent,
    skipAliveSessionCheck: Boolean(params.handoffFrom),
    now,
  });
  if (!target.ok) return target;

  // 高優先度ラベルが付いたIssueは、通常の順番待ち（既定値0）より先に流す。手動の
  // 「先頭へ上げる」は現在の最大値+1を入れるため、既に人が先頭へ上げたジョブを追い越さない。
  // ラベルは画面から受け取らず、Webhookで同期したIssueキャッシュから読む。
  const queuePriority = (await isHighPriorityDispatchIssue(
    params.repositoryFullName,
    params.issueNumber,
  ))
    ? 1
    : undefined;

  try {
    const job = await db.dispatchJob.create({
      data: {
        repositoryFullName: params.repositoryFullName,
        issueNumber: params.issueNumber,
        targetHost: params.hostName,
        agent,
        // 「設定に従う」はnullで持つ（#2717）。エイリアスの実体を書き込むと、
        // 後で設定を変えても積み置きのジョブだけ古い既定のまま立つ
        claudeModel: params.claudeModel ?? null,
        codexModel: params.codexModel ?? null,
        geminiModel: params.geminiModel ?? null,
        effort: params.effort ?? null,
        ...modelPickRecordColumns(params.modelPick),
        handoffFrom: params.handoffFrom ?? null,
        handoffTranscript: params.handoffFrom ? params.handoffTranscript === true : false,
        queuePriority,
        status: "QUEUED",
        activeKey: buildDispatchActiveKey(params.repositoryFullName, params.issueNumber),
        requestedByUserId: params.requestedByUserId,
      },
    });
    notifyDispatchHostWake(job.targetHost);
    return { ok: true, job: toJobView(job) };
  } catch {
    // activeKeyのunique制約違反＝同じIssueの未完了ジョブが既にある。二重クリックの競合を
    // 含めてここで確実に止まる（アプリ側の存在チェックだけでは競合をすり抜ける）
    return {
      ok: false,
      rejection: "already_queued",
      message: describeDispatchEnqueueRejection("already_queued", {
        hostName: params.hostName,
        repositoryFullName: params.repositoryFullName,
      }),
    };
  }
}

/** 高優先度ラベルは同期済みのIssueキャッシュを正として判定する。 */
async function isHighPriorityDispatchIssue(
  repositoryFullName: string,
  issueNumber: number,
): Promise<boolean> {
  // `Repository.fullName`はインストール違いで複数行あり得る。どの行でも同じGitHub Issueを
  // 同期しているため、従来の手作業Issue判定と同じく1行を読めば足りる。
  const repository = await db.repository.findFirst({
    where: { fullName: repositoryFullName },
    select: { id: true },
  });
  if (!repository) return false;

  const issue = await db.issue.findFirst({
    where: { repositoryId: repository.id, number: issueNumber },
    select: { labels: { where: { name: HIGH_PRIORITY_LABEL }, select: { id: true }, take: 1 } },
  });
  return issue?.labels.length === 1;
}

export type EnqueueManualStepSessionJobResult =
  | { ok: true; job: DispatchJobView }
  | { ok: false; rejection: ManualStepSessionRejection; message: string };

/**
 * 手作業Issueを実施するエージェントセッション（#2771）を積む。
 *
 * 起動ジョブ（`enqueueDispatchJob`）と同じ作法で、**動いているセッションがあれば弾く**
 * （同じIssueにセッションは1本）。対象が`71.manual-step`のIssueかどうかは**DBのIssueキャッシュの
 * ラベル**で確かめる——代行実行（`enqueueManualStepJob`）と同じ材料で、画面が送ってきた値は
 * 信用しない。`activeKey`は`manual_step_session:owner/repo#番号`で、代行実行（`manual_step:…`）
 * や完了確認の巡回とは名前空間を分ける（互いに弾き合わない）。
 */
export async function enqueueManualStepSessionJob(params: {
  repositoryFullName: string;
  issueNumber: number;
  hostName: string;
  /** 起こすエージェント。省略時は従来どおりClaude Code。 */
  agent?: DispatchAgent;
  /** この手作業セッションだけに指定するClaude Codeのモデル。省略時は設定の既定に従う。 */
  claudeModel?: ClaudeLocalModel | null;
  /** この手作業セッションだけに指定するCodexのモデル。省略時は設定の既定に従う。 */
  codexModel?: CodexLocalModel | null;
  /** この手作業セッションだけに指定するGeminiのモデル。省略時はCLIの既定。 */
  geminiModel?: GeminiModel | null;
  requestedByUserId: string | null;
  now?: Date;
}): Promise<EnqueueManualStepSessionJobResult> {
  const now = params.now ?? new Date();
  const agent = params.agent ?? DEFAULT_DISPATCH_AGENT;
  await expireStaleDispatchJobs(now);

  const reject = (rejection: ManualStepSessionRejection): EnqueueManualStepSessionJobResult => ({
    ok: false,
    rejection,
    message: describeManualStepSessionRejection(rejection, { hostName: params.hostName }),
  });

  const issue = await findIssueForManualStep(params.repositoryFullName, params.issueNumber);
  const host = await db.dispatchHost.findUnique({ where: { name: params.hostName } });

  const aliveSession = await db.dispatchSession.findFirst({
    where: {
      repositoryFullName: params.repositoryFullName,
      issueNumber: params.issueNumber,
      state: "ALIVE",
    },
    orderBy: { lastReportedAt: "desc" },
  });
  const sessionHost = aliveSession
    ? aliveSession.host === host?.name
      ? host
      : await db.dispatchHost.findUnique({ where: { name: aliveSession.host } })
    : null;
  const blockingSession =
    aliveSession && sessionHost && isDispatchHostOnline(sessionHost.lastSeenAt, now)
      ? aliveSession
      : null;

  const rejection = resolveManualStepSessionRejection({
    host: host
      ? {
          online: isDispatchHostOnline(host.lastSeenAt, now),
          manualStepSessionCapable: host.manualStepSessionCapable,
          manualStepApprovalCapable: host.manualStepApprovalCapable,
        }
      : null,
    isManualStepIssue: issue !== null && issue.labels.some((l) => l.name === "71.manual-step"),
    // 二重投入はactiveKeyのunique制約が確実に止める（下のcatch）
    hasActiveJob: false,
    blockingSession,
    agent,
  });
  if (rejection) return reject(rejection);

  try {
    const job = await db.dispatchJob.create({
      data: {
        repositoryFullName: params.repositoryFullName,
        issueNumber: params.issueNumber,
        targetHost: params.hostName,
        kind: "MANUAL_STEP_SESSION",
        agent,
        claudeModel: params.claudeModel ?? null,
        codexModel: params.codexModel ?? null,
        geminiModel: params.geminiModel ?? null,
        status: "QUEUED",
        activeKey: buildDispatchActiveKey(
          params.repositoryFullName,
          params.issueNumber,
          "MANUAL_STEP_SESSION",
        ),
        requestedByUserId: params.requestedByUserId,
      },
    });
    notifyDispatchHostWake(job.targetHost);
    return { ok: true, job: toJobView(job) };
  } catch {
    return reject("already_queued");
  }
}

export type EnqueuePlanReviewJobResult =
  | { ok: true; job: DispatchJobView }
  | { ok: false; rejection: PlanReviewRejection; message: string };

/**
 * 計画の関門（G1・#1218）のセッションを積む（#1855）。
 *
 * 呼ぶのは2か所。**計画コメントの投稿（`postSessionPlan`）からの自動起動**と、画面の
 * 「計画をレビュー」ボタン。どちらも同じ判定を通す。
 *
 * **起動ジョブ（`enqueueDispatchJob`）と決定的に違うのは、動いているセッションで弾かないこと。**
 * 計画を出したセッションは承認待ちで生きているのが常態で、そこで弾くと自動起動が常に断られる
 * （この機能そのものが成立しない）。二重起動は`activeKey`（`plan_review:owner/repo#番号`）が
 * 止めるので、同じIssueに未処理の計画レビューは1件までになる。
 */
export async function enqueuePlanReviewJob(params: {
  repositoryFullName: string;
  issueNumber: number;
  hostName: string;
  /** 省略時は既存どおりClaude Codeでレビューする */
  agent?: DispatchAgent;
  /**
   * `agent`を立てられないホスト（`agent_not_capable`）のときに1回だけ使い直すエージェント（#5648）。
   * **既定（開始元の反対側）で導いたときだけ渡す。** 個別に固定した指定は従来どおり拒否し、
   * 黙って別のCLIにしない。
   */
  fallbackAgent?: DispatchAgent;
  /** 自動計画レビュー用のClaude Codeモデル。手動レビューは省略して通常設定に従う。 */
  claudeModel?: ClaudeLocalModel;
  /** 自動計画レビュー用のCodex CLIモデル。手動レビューは省略して通常設定に従う。 */
  codexModel?: CodexLocalModel;
  requestedByUserId: string | null;
  now?: Date;
  /** テスト用。省略時は設定と対象リポジトリの公開状態から決める（#6290） */
  resolveDeepSeekModel?: (repositoryFullName: string) => Promise<ReviewDeepSeekModel | null>;
}): Promise<EnqueuePlanReviewJobResult> {
  const now = params.now ?? new Date();
  await expireStaleDispatchJobs(now);
  // 公開リポジトリのレビューをDeepSeekで実行する設定（#6290）。DeepSeekはClaude Code CLIの接続先を
  // 替えて動かすので、担当はClaude Codeへ固定する（ホストの判定もClaude基準）。`claudeModel`は戻し先として残す
  const deepSeekModel = await (params.resolveDeepSeekModel ??
    ((repo: string) => resolveReviewDeepSeekModel("plan_review", repo)))(params.repositoryFullName);

  const reject = (rejection: PlanReviewRejection): EnqueuePlanReviewJobResult => ({
    ok: false,
    rejection,
    message: describePlanReviewRejection(rejection, {
      hostName: params.hostName,
      repositoryFullName: params.repositoryFullName,
    }),
  });

  const host = await db.dispatchHost.findUnique({ where: { name: params.hostName } });

  // 判定そのものは画面側と同じ関数を使う（片方だけで持つと、押せるのに拒否される状態が生まれる）
  const judge = (agent: DispatchAgent | undefined) =>
    resolvePlanReviewRejection({
      host: host
        ? {
            online: isDispatchHostOnline(host.lastSeenAt, now),
            planReviewCapable: host.planReviewCapable,
            planReviewAgentCapable: host.planReviewAgentCapable,
            codexCapable: host.codexCapable,
            repositories: parseDispatchHostRepositories(host.repositories),
          }
        : null,
      repositoryFullName: params.repositoryFullName,
      // 二重投入はactiveKeyのunique制約が確実に止める（下のcatch）。ここでは先読みしない
      hasActiveJob: false,
      agent,
    });
  let agent: DispatchAgent | undefined = deepSeekModel ? "claude" : params.agent;
  let rejection = judge(agent);
  if (
    !deepSeekModel &&
    rejection === "agent_not_capable" &&
    params.fallbackAgent &&
    params.fallbackAgent !== agent
  ) {
    agent = params.fallbackAgent;
    rejection = judge(agent);
  }
  if (rejection) return reject(rejection);

  try {
    const job = await db.dispatchJob.create({
      data: {
        repositoryFullName: params.repositoryFullName,
        issueNumber: params.issueNumber,
        targetHost: params.hostName,
        kind: "PLAN_REVIEW",
        agent: agent ?? DEFAULT_DISPATCH_AGENT,
        claudeModel: params.claudeModel ?? null,
        codexModel: deepSeekModel ? null : (params.codexModel ?? null),
        deepSeekModel,
        status: "QUEUED",
        activeKey: buildDispatchActiveKey(
          params.repositoryFullName,
          params.issueNumber,
          "PLAN_REVIEW",
        ),
        requestedByUserId: params.requestedByUserId,
      },
    });
    notifyDispatchHostWake(job.targetHost);
    return { ok: true, job: toJobView(job) };
  } catch {
    return reject("already_queued");
  }
}

export type EnqueueCodeReviewJobResult =
  | { ok: true; job: DispatchJobView }
  | { ok: false; rejection: CodeReviewRejection; message: string };

/**
 * リポジトリ全体のコードレビュー（#698）のセッションを積む。
 *
 * 呼ぶのは画面の「コードレビューを実行」だけ（自動で積む経路は無い）。**対象リポジトリが
 * そのホストにcloneされていることを見る**のは計画レビューと同じで、読むコードがそこにしか無いため。
 *
 * 二重投入は`activeKey`（`code_review:owner/repo#番号`）が止める。レビューは実行のたびに
 * 新しいIssueを作るので、実際にはここで衝突するのは同じレビューIssueへの押し直しだけ。
 */
export async function enqueueCodeReviewJob(params: {
  repositoryFullName: string;
  issueNumber: number;
  hostName: string;
  requestedByUserId: string | null;
  now?: Date;
  /** テスト用。省略時は設定と対象リポジトリの公開状態から決める（#6290） */
  resolveDeepSeekModel?: (repositoryFullName: string) => Promise<ReviewDeepSeekModel | null>;
}): Promise<EnqueueCodeReviewJobResult> {
  const now = params.now ?? new Date();
  await expireStaleDispatchJobs(now);
  // 公開リポジトリのレビューをDeepSeekで実行する設定（#6290）。コードレビューは常にClaude Codeで動く
  const deepSeekModel = await (params.resolveDeepSeekModel ??
    ((repo: string) => resolveReviewDeepSeekModel("code_review", repo)))(params.repositoryFullName);

  const reject = (rejection: CodeReviewRejection): EnqueueCodeReviewJobResult => ({
    ok: false,
    rejection,
    message: describeCodeReviewRejection(rejection, {
      hostName: params.hostName,
      repositoryFullName: params.repositoryFullName,
    }),
  });

  const host = await db.dispatchHost.findUnique({ where: { name: params.hostName } });

  // 判定そのものは画面側と同じ関数を使う（片方だけで持つと、押せるのに拒否される状態が生まれる）
  const rejection = resolveCodeReviewRejection({
    host: host
      ? {
          online: isDispatchHostOnline(host.lastSeenAt, now),
          codeReviewCapable: host.codeReviewCapable,
          repositories: parseDispatchHostRepositories(host.repositories),
        }
      : null,
    repositoryFullName: params.repositoryFullName,
    // 二重投入はactiveKeyのunique制約が確実に止める（下のcatch）。ここでは先読みしない
    hasActiveJob: false,
  });
  if (rejection) return reject(rejection);

  try {
    const job = await db.dispatchJob.create({
      data: {
        repositoryFullName: params.repositoryFullName,
        issueNumber: params.issueNumber,
        targetHost: params.hostName,
        kind: "CODE_REVIEW",
        deepSeekModel,
        status: "QUEUED",
        activeKey: buildDispatchActiveKey(
          params.repositoryFullName,
          params.issueNumber,
          "CODE_REVIEW",
        ),
        requestedByUserId: params.requestedByUserId,
      },
    });
    notifyDispatchHostWake(job.targetHost);
    return { ok: true, job: toJobView(job) };
  } catch {
    return reject("already_queued");
  }
}

export type EnqueueCodeReviewRerunResult =
  | EnqueueCodeReviewJobResult
  | { ok: false; rejection: "no_host"; message: string };

/**
 * 結果を返さずに終わったコードレビュー（失敗・時間切れ・見送り・状態不明）を、**同じレビューIssueの
 * まま**積み直す（#4116）。
 *
 * 実行先は画面の既定と同じ関数（`resolveDefaultCodeReviewHost`）でサーバー側が選ぶ。二重起動は
 * `enqueueCodeReviewJob`の`activeKey`（未完了の実行が残っていれば積めない）と、poller側の
 * 同名セッションの確認の2段で止める。前の実行が遅れて結果を返しても、新しい実行の状態は
 * ジョブIDで分かれているので上書きされない（`resolveCodeReviewRunStatus`）。
 */
export async function enqueueCodeReviewRerun(params: {
  repositoryFullName: string;
  issueNumber: number;
  requestedByUserId: string | null;
  now?: Date;
}): Promise<EnqueueCodeReviewRerunResult> {
  const now = params.now ?? new Date();
  const hosts = sortDispatchHosts(await db.dispatchHost.findMany({ orderBy: { name: "asc" } }));
  const hostName = resolveDefaultCodeReviewHost(
    hosts.map((host) => toHostView(host, now)),
    params.repositoryFullName,
  );
  if (!hostName) {
    return {
      ok: false,
      rejection: "no_host",
      message: `${params.repositoryFullName} のコードレビューを実行できるホストがありません（サブPCが応答していない・チェックアウトが無い）。`,
    };
  }
  return enqueueCodeReviewJob({
    repositoryFullName: params.repositoryFullName,
    issueNumber: params.issueNumber,
    hostName,
    requestedByUserId: params.requestedByUserId,
    now,
  });
}

export type EnqueueSessionControlJobResult =
  | { ok: true; job: DispatchJobView }
  | { ok: false; rejection: SessionControlRejection; message: string };

/**
 * 走っているセッションへの操作（停止・終了・追加指示）を積む（#1332・#1012）。
 *
 * **起動ジョブと同じキューに載せる。** 受信経路・認証・状態報告・タイムアウトの一式が
 * そのまま使えるため、pollerにもissue-deckにも新しい経路を作らずに済む。
 *
 * **対象は`DispatchSession`にある（＝pollerが報告してきた）セッションだけ。** 画面が知らない
 * セッション名を受け取ってtmuxへ渡す経路は作らない。実行するpoller側でも、ジョブの
 * リポジトリとIssue番号からセッション名を組み立て直して突き合わせる（多層防御）。
 */
export async function enqueueSessionControlJob(params: {
  repositoryFullName: string;
  issueNumber: number;
  hostName: string;
  /** **`INTERRUPT`・`KILL`・`INSTRUCTION`に限る。** 質問ジョブ（#1294）はこの経路に載らない */
  kind: SessionControlJobKind;
  /**
   * 追加指示の本文（#1012）。**`kind`が`INSTRUCTION`のときは必須**で、呼び出し元が
   * `parseSessionInstruction`を通した値を渡す（検証はpoller側でも重ねて行う）。
   */
  instruction?: string | null;
  /**
   * その追加指示が**届いたことを確かめてから確認待ちを外す**ものか（#2886。`kind`が
   * `INSTRUCTION`のときだけ意味がある）。立てられるのは画面が用意した固定文面を送る2つの
   * 受け口だけで、どちらも**本文がその固定文面であること**と**送ってよい状態であること**を
   * サーバー側で確かめてから渡す。
   *
   * - `POST /api/dispatch/session-recovery`（#2886）: 停滞からの復旧。セッションが今も
   *   停滞していることを確かめる
   * - `POST /api/pull-requests/review-fix-session`（#5493）: PRのレビュー指摘の修正依頼を
   *   Issueのセッションへ知らせる。PRのいまのHEADに指摘があり、セッションが生きていることを確かめる
   */
  recovery?: boolean;
  /**
   * 入力欄の未送信入力を、確認付きで退避してから送るか（#4383。`kind`が`INSTRUCTION`のときだけ
   * 意味がある）。**人が確認ダイアログで押したときだけ**立てる。
   */
  stashInput?: boolean;
  requestedByUserId: string | null;
  now?: Date;
}): Promise<EnqueueSessionControlJobResult> {
  const now = params.now ?? new Date();
  await expireStaleDispatchJobs(now);

  const reject = (rejection: SessionControlRejection): EnqueueSessionControlJobResult => ({
    ok: false,
    rejection,
    message: describeSessionControlRejection(rejection, {
      hostName: params.hostName,
      kind: params.kind,
    }),
  });

  const host = await db.dispatchHost.findUnique({ where: { name: params.hostName } });
  const session = await db.dispatchSession.findFirst({
    where: {
      host: params.hostName,
      repositoryFullName: params.repositoryFullName,
      issueNumber: params.issueNumber,
    },
    orderBy: { lastReportedAt: "desc" },
  });

  // 判定そのものは画面側と同じ関数を使う（片方だけで持つと、押せるのに拒否される状態が生まれる）。
  // ホストの生存判定だけはサーバー側が生の`lastSeenAt`を持っているため、ここで解決してから渡す
  const rejection = resolveSessionControlRejection({
    host: host
      ? {
          online: isDispatchHostOnline(host.lastSeenAt, now),
          sessionControlCapable: host.sessionControlCapable,
          instructionCapable: host.instructionCapable,
          stashInputCapable: host.stashInputCapable,
        }
      : null,
    session,
    kind: params.kind,
    stashInput: params.stashInput,
    // 二重投入はactiveKeyのunique制約が確実に止める（下のcatch）。ここでは先読みしない
    hasActiveControlJob: false,
  });
  if (rejection) return reject(rejection);

  try {
    const job = await db.dispatchJob.create({
      data: {
        repositoryFullName: params.repositoryFullName,
        issueNumber: params.issueNumber,
        targetHost: params.hostName,
        kind: params.kind,
        status: "QUEUED",
        activeKey: buildDispatchActiveKey(
          params.repositoryFullName,
          params.issueNumber,
          params.kind,
        ),
        requestedByUserId: params.requestedByUserId,
        // 追加指示の本文（#1012）。それ以外の種別ではnullのまま
        instruction: params.kind === "INSTRUCTION" ? (params.instruction ?? null) : null,
        // 停滞からの復旧（#2886）。それ以外の種別ではfalseのまま
        recovery: params.kind === "INSTRUCTION" ? (params.recovery ?? false) : false,
        // 未送信入力の退避（#4383）。それ以外の種別ではfalseのまま
        stashInput: params.kind === "INSTRUCTION" ? (params.stashInput ?? false) : false,
        // どのセッションを指した操作かを残す。**pollerはこの名前をそのまま使わず突き合わせる**
        tmuxSessionName: session?.tmuxSessionName ?? null,
      },
    });
    notifyDispatchHostWake(job.targetHost);
    return { ok: true, job: toJobView(job) };
  } catch {
    // activeKeyのunique制約違反＝同じ種別の未処理の操作が既にある。スマホでの連打が
    // そのぶんの`C-c`になるのをここで止める
    return reject("already_queued");
  }
}

export type EnqueueManualStepJobResult =
  | { ok: true; job: DispatchJobView }
  | { ok: false; rejection: ManualStepExecutionRejection; message: string };

/**
 * 手作業アシスタントの手順を、サブPCで代行実行するジョブを積む（#1828）。
 *
 * **画面から届いた文字列を実行しない。** 受け取るのは「どのIssueのどの手順か」（`stepLine`）と
 * 「人が承認したコマンド」（`approvedCommand`）で、実際にジョブへ載せるのは**この関数が
 * Issue本文から抽出し直したもの**。承認した文字列は「人が見て押したのはこれか」の照合にしか
 * 使わない。ここが、この機能を「画面から任意のコマンドを流せる口」にしないための一次の歯止め
 * （二次の歯止めはサブPC側で、pollerがGitHubの本文を読み直して同じ照合をもう一度行う）。
 *
 * 本文はDBのIssueキャッシュから読む。**画面が見ているのと同じ本文**で、人が承認したのは
 * その表示なので、照合の相手としてはGitHubの最新よりこちらが正しい（GitHub側との突き合わせは
 * pollerが実行の直前に行う）。
 */
export async function enqueueManualStepJob(params: {
  repositoryFullName: string;
  issueNumber: number;
  hostName: string;
  /** 実行する手順の`- [ ]`の行番号 */
  stepLine: number;
  /** 画面に出ていて、人が承認したコマンド。**照合専用** */
  approvedCommand: string;
  /**
   * 人が埋めたプレースホルダの値（#2403。`<控えたkey>`の表記 → 値）。
   *
   * **受け取るのは値だけで、コマンドの文字列は受け取らない。** 形は`approvedCommand`と同じく
   * 本文から取り直したものを使い、値はその穴へ引用付きで差し込む。したがって画面から届いた
   * 値は**リテラルの1語**にしかならず、コマンドの構造を変えられない。
   */
  placeholderValues?: Record<string, string> | null;
  requestedByUserId: string | null;
  now?: Date;
}): Promise<EnqueueManualStepJobResult> {
  const now = params.now ?? new Date();
  await expireStaleDispatchJobs(now);

  const reject = (
    rejection: ManualStepExecutionRejection,
    context: {
      interactiveCommand?: string | null;
      placeholder?: string | null;
      /** 拒否の対象になった項目のデバイス（#2052。理由文に出す） */
      device?: string | null;
    } = {},
  ): EnqueueManualStepJobResult => ({
    ok: false,
    rejection,
    message: describeManualStepExecutionRejection(rejection, {
      hostName: params.hostName,
      ...context,
    }),
  });

  const issue = await findIssueForManualStep(params.repositoryFullName, params.issueNumber);
  // Issueを引けない＝同期前・GitHub Appを外したリポジトリ。**本文が読めないなら代行しない**
  if (!issue) return reject("not_manual_step");
  if (!issue.labels.some((label) => label.name === MANUAL_STEP_LABEL)) {
    return reject("not_manual_step");
  }

  const guide = parseManualStepGuide(issue.body);
  // **デバイスは手順ごとに見る**（#2052）。`stepLine`が手順を指していればその手順のデバイス、
  // 完了の確認（節に手順が無い）なら手作業の既定値。判定の順は画面
  // （`resolveManualStepExecutionRejection`）と同じで、コマンドの有無より先に見る
  const targetStep = guide.steps.find((step) => step.line === params.stepLine) ?? null;
  const device = resolveManualStepDevice(guide.where, targetStep);
  // どこで走らせるか（サブPC／VPS）。**VPSもサブPCのpollerが実行する**——SSHで最後の1歩だけを
  // 向こうへ渡すので、ジョブの配り先は従来どおりサブPCのまま（#2901）
  const runTarget = resolveManualStepRunTarget(device);
  if (runTarget === null) return reject("device_not_runnable", { device });

  // 手順（`## やること`）と完了の確認（`## 完了の確認方法`）の両方が対象（#1869）。
  // **画面と同じ関数で取り出す**ので、押せるのにAPIが拒否する組み合わせが生まれない
  const extracted = extractRunnableManualStepCommands(issue.body, guide).find(
    (entry) => entry.stepLine === params.stepLine,
  );
  if (!extracted) return reject("no_command");
  // **一致しなければ実行しない。** 承認した後に本文が書き換わった場合で、押した人が見たものと
  // これから実行するものが違う（画面を更新して、変わった内容を見てから押し直してもらう）
  if (extracted.command !== params.approvedCommand) return reject("body_changed");

  // **対話が要るコマンドは積まない**（#2025）。積んでも代行実行のシェルには標準入力が無く、
  // 失敗か打ち切りで終わる。画面（`buildManualStepRunPlan`）と同じ関数で判定するので、
  // 押せるのにここで拒否される組み合わせは生まれない
  // **実行先も渡す**（#2901）。VPSにはNOPASSWDの設定が無く、`sudo`を含む手順はSSH越しの
  // 代行実行では必ず落ちる。押す前に「あなたが実行」として並べる
  const interactiveCommand = findInteractiveCommand(extracted.command, runTarget);
  // **人が埋めた値を先に差し込んでから、穴の有無を見る**（#2403）。差し込むのは名前の付く
  // `<…>`だけで、値はシェルの引用で包まれる（`fillManualStepPlaceholders`）。
  //
  // **判定に使うのは差し込んだ後の文字列で、「埋めた個数」では判定しない**（#2403の計画
  // レビューG1・指摘1）。`findPlaceholder`が見るのは4種（`<…>`・`***`・`…`・`xxx`）で、
  // 山括弧だけを数えて「全部埋まった」と見なすと、残り3種の穴が空いたまま素通りする。
  const received = normalizeManualStepPlaceholderValues(params.placeholderValues);
  const filledCommand =
    received === null
      ? extracted.command
      : fillManualStepPlaceholders(extracted.command, received);
  // **差し込みが実際に起きたときだけ「値付きの実行」として扱う。** 画面は開いているIssueぶんの
  // 値をまとめて持っているので、この手順に合う穴が無ければ何も変わらない。その場合まで
  // pollerの申告を要求すると、値と無関係な手順まで押せなくなる（修正案の適用後の実行など）
  const placeholderValues = filledCommand === extracted.command ? null : received;
  // **穴が空いたコマンドは積まない**（#2051）。値が埋まっていないコマンドは失敗するだけでなく、
  // `KEY=<値>`のようにシェルのリダイレクトとして解釈されて意図しない失敗の仕方をする
  const placeholder = findPlaceholder(filledCommand);

  const host = await db.dispatchHost.findUnique({ where: { name: params.hostName } });
  const rejection = resolveManualStepExecutionRejection({
    host: host
      ? {
          online: isDispatchHostOnline(host.lastSeenAt, now),
          manualStepCapable: host.manualStepCapable,
          manualStepValuesCapable: host.manualStepValuesCapable,
          manualStepVpsCapable: host.manualStepVpsCapable,
        }
      : null,
    isManualStepIssue: true,
    runTarget,
    hasCommand: true,
    interactiveCommand,
    placeholder,
    // 値を差し込む実行は、pollerの申告が真のホストにしか配らない（#2403）。古いpollerは
    // `placeholderValues`を黙って無視し、穴が空いたままの`command`を実行してしまう
    usesPlaceholderValues: placeholderValues !== null,
    // 二重投入はactiveKeyのunique制約が止める（下のcatch）。ここでは先読みしない
    hasActiveJob: false,
  });
  if (rejection) return reject(rejection, { interactiveCommand, placeholder });

  try {
    const job = await db.dispatchJob.create({
      data: {
        repositoryFullName: params.repositoryFullName,
        issueNumber: params.issueNumber,
        targetHost: params.hostName,
        kind: "MANUAL_STEP",
        status: "QUEUED",
        // **Issue単位で1件まで**（手順単位にしない）。同じ手作業の2つの手順が同時に走ると、
        // 順番に実行する前提の手順（`git pull`→`systemctl restart`）が入れ替わりうる
        activeKey: buildDispatchActiveKey(
          params.repositoryFullName,
          params.issueNumber,
          "MANUAL_STEP",
        ),
        requestedByUserId: params.requestedByUserId,
        // **保存するのはテンプレート（`<…>`が入ったまま）**。本文との照合はサーバーとpollerが
        // これで2回行い、値を差し込むのは照合を通したあと（#2403）
        command: extracted.command,
        placeholderValues: placeholderValues ?? undefined,
        manualStepLine: params.stepLine,
        // **実行先はサーバーが本文から解決したものだけを載せる**（`command`と同じ立場。#2901）。
        // 画面からは受け取らない
        manualStepRunTarget: runTarget,
      },
    });
    notifyDispatchHostWake(job.targetHost);
    return { ok: true, job: toJobView(job) };
  } catch {
    return reject("already_queued");
  }
}

export type EnqueueManualStepAbortJobResult =
  | { ok: true; job: DispatchJobView }
  | {
      ok: false;
      rejection: ManualStepAbortRejection | "already_queued" | "not_running";
      message: string;
    };

/**
 * 走っている代行実行を止めるジョブを積む（#1882）。
 *
 * **止める対象はジョブのidで指し、コマンドは渡さない。** pollerが
 * `issue-deck-manual-step-<id>`というユニット名を組み立て直して止めるので、ここが
 * 任意の`systemctl stop`を流す口にはならない（`INTERRUPT`・`KILL`がセッション名を
 * 組み立て直すのと同じ作法）。
 *
 * **止められるのは走り出した後（`RUNNING`）だけ。** まだ払い出していないジョブは
 * 取り消し（`cancelDispatchJob`）の担当で、そちらの方が確実に止まる。
 */
export async function enqueueManualStepAbortJob(params: {
  repositoryFullName: string;
  issueNumber: number;
  hostName: string;
  /** 止める対象の`MANUAL_STEP`ジョブのid */
  targetJobId: string;
  requestedByUserId: string | null;
  now?: Date;
}): Promise<EnqueueManualStepAbortJobResult> {
  const now = params.now ?? new Date();

  const target = await db.dispatchJob.findUnique({ where: { id: params.targetJobId } });
  if (!target || target.kind !== "MANUAL_STEP" || target.status !== "RUNNING") {
    return {
      ok: false,
      rejection: "not_running",
      message: "走っている代行実行が見つかりませんでした（既に終わっている可能性があります）。",
    };
  }

  const host = await db.dispatchHost.findUnique({ where: { name: params.hostName } });
  const rejection = resolveManualStepAbortRejection(
    host
      ? {
          online: isDispatchHostOnline(host.lastSeenAt, now),
          manualStepAbortCapable: host.manualStepAbortCapable,
        }
      : null,
  );
  if (rejection !== null) {
    return {
      ok: false,
      rejection,
      message: describeManualStepAbortRejection(rejection, {
        hostName: params.hostName,
        timeoutMinutes: MANUAL_STEP_TIMEOUT_SECONDS / 60,
      }),
    };
  }

  try {
    const job = await db.dispatchJob.create({
      data: {
        repositoryFullName: params.repositoryFullName,
        issueNumber: params.issueNumber,
        targetHost: params.hostName,
        kind: "MANUAL_STEP_ABORT",
        status: "QUEUED",
        // 種別ごとに名前空間を分ける（#1332と同じ）。**未処理の中断は1件まで**で、
        // 連打しても同じ停止が積み上がらない
        activeKey: buildDispatchActiveKey(
          params.repositoryFullName,
          params.issueNumber,
          "MANUAL_STEP_ABORT",
        ),
        requestedByUserId: params.requestedByUserId,
        targetJobId: params.targetJobId,
      },
    });
    notifyDispatchHostWake(job.targetHost);
    return { ok: true, job: toJobView(job) };
  } catch {
    return {
      ok: false,
      rejection: "already_queued",
      message: "この手作業には未処理の中断があります（届くまで最大30秒かかります）。",
    };
  }
}

export type SelfUpdateRejection = "host_not_found" | "not_capable" | "already_queued";

export type EnqueueSelfUpdateJobResult =
  | { ok: true; job: DispatchJobView }
  | { ok: false; rejection: SelfUpdateRejection; message: string };

/**
 * サブPCのチェックアウトを最新へ追随させ、pollerを再起動する（#1875）。
 *
 * **pollerは自分から`git pull`しない**——レビューを経ていないコードが無人で走り出す形にせず、
 * 取り込むかどうかは人が決める、という設計のため（`scripts/subpc-dispatch-poller.sh`）。
 * この経路は**人が画面で押したときだけ**動くので、その設計を崩さずに、`ssh`して
 * `git pull && systemctl restart`する手作業（#1858・#1867）をなくせる。
 *
 * **遅れが無くても弾かない。** pollerは`--ff-only`で引くため、既に最新なら何も起きずに
 * 再起動だけが走る。押せるかどうかの判断は画面側に任せ、ここでは受け付ける。
 */
export async function enqueueSelfUpdateJob(params: {
  hostName: string;
  requestedByUserId: string | null;
  now?: Date;
}): Promise<EnqueueSelfUpdateJobResult> {
  const now = params.now ?? new Date();
  await expireStaleDispatchJobs(now);

  const host = await db.dispatchHost.findUnique({ where: { name: params.hostName } });
  if (!host) {
    return {
      ok: false,
      rejection: "host_not_found",
      message: `${params.hostName} はまだ申告していません。常駐プログラムが動いているか確認してください。`,
    };
  }
  // **申告していないpollerへ配らない。** 未知の種別として`failed`で返ってくるだけで、
  // 押した更新が失われる（`claimDispatchJobs`の分岐と対になっている）
  if (host.selfUpdateCapable !== true) {
    return {
      ok: false,
      rejection: "not_capable",
      message: `${params.hostName} の常駐プログラムはチェックアウトの更新に対応していません。先に手元で更新してください。`,
    };
  }

  try {
    const job = await db.dispatchJob.create({
      data: {
        repositoryFullName: SELF_UPDATE_REPOSITORY,
        issueNumber: SELF_UPDATE_ISSUE_NUMBER,
        targetHost: params.hostName,
        kind: "SELF_UPDATE",
        status: "QUEUED",
        activeKey: buildSelfUpdateActiveKey(params.hostName),
        requestedByUserId: params.requestedByUserId,
      },
    });
    notifyDispatchHostWake(job.targetHost);
    return { ok: true, job: toJobView(job) };
  } catch {
    // activeKeyのunique制約。二重クリックや、前の更新がまだ終わっていない場合
    return {
      ok: false,
      rejection: "already_queued",
      message: `${params.hostName} の更新は既に積まれています。`,
    };
  }
}

export type EnqueueRebootJobResult =
  | { ok: true; job: DispatchJobView }
  | { ok: false; rejection: RebootRejection; message: string };

/**
 * ホストごと再起動する（#2496）。
 *
 * **`SELF_UPDATE`（#1875）とは別のジョブにしてある。** あちらが畳むのはpollerのプロセスだけで、
 * `exec`で入れ替わるため走っている実装セッションは残る（#1927）。こちらはOSごと落ちるので、
 * tmuxのセッションは全部消えて会話も戻らない。同じ経路に相乗りさせると、pollerが
 * 「更新のつもりで再起動する」ことになる。
 *
 * **判定は`resolveRebootRejection`に寄せて、画面と同じ関数を使う**（`enqueuePreviewJob`と同じ形）。
 * 画面が押せると判断した操作だけが届く前提にはせず、ここでもやり直す。
 *
 * **ただし最後の砦はpoller側。** ここが見ているセッション本数は最大30秒古い申告で、押してから
 * 届くまでの間に新しいセッションが立ちうる。pollerは受け取った時点で`tmux ls`を数え直し、
 * 0本でなければ実行せずに失敗として返す（同じ判定を独立に2回行う、`MANUAL_STEP`と同じ作法）。
 */
export async function enqueueRebootJob(params: {
  hostName: string;
  requestedByUserId: string | null;
  now?: Date;
}): Promise<EnqueueRebootJobResult> {
  const now = params.now ?? new Date();
  await expireStaleDispatchJobs(now);

  const host = await db.dispatchHost.findUnique({ where: { name: params.hostName } });
  const rejection = resolveRebootRejection({
    host: host ? toHostView(host, now) : null,
    // 未処理があるかはactiveKeyのunique制約が最終的に弾くので、ここでは見ない
    // （見るなら追加のクエリが要るうえ、競合はどのみち制約でしか閉じられない）
    hasQueuedJob: false,
  });
  if (rejection) {
    return { ok: false, rejection, message: describeRebootRejection(rejection, params.hostName) };
  }

  try {
    const job = await db.dispatchJob.create({
      data: {
        repositoryFullName: REBOOT_REPOSITORY,
        issueNumber: REBOOT_ISSUE_NUMBER,
        targetHost: params.hostName,
        kind: "REBOOT",
        status: "QUEUED",
        activeKey: buildRebootActiveKey(params.hostName),
        requestedByUserId: params.requestedByUserId,
      },
    });
    notifyDispatchHostWake(job.targetHost);
    return { ok: true, job: toJobView(job) };
  } catch {
    // activeKeyのunique制約。二重クリックや、前の再起動がまだ終わっていない場合
    return {
      ok: false,
      rejection: "already_queued",
      message: describeRebootRejection("already_queued", params.hostName),
    };
  }
}

export type EnqueueCodexPairingJobResult =
  | { ok: true; job: DispatchJobView }
  | { ok: false; rejection: CodexPairingRejection; message: string };

/**
 * CodexのRemote Control相当（#2524）。ペアリングコードを1枚発行する。
 *
 * **判定は`resolveCodexPairingRejection`に寄せて、画面と同じ関数を使う**（`enqueueRebootJob`と
 * 同じ形）。画面が押せると判断した操作だけが届く前提にはしない。
 *
 * **未処理は1件まで（ホスト単位）。** 連打しても増えるのは短命のコードだけで、押した人が
 * 見るのは最後の1枚になる（`buildCodexPairingActiveKey`）。
 */
export async function enqueueCodexPairingJob(params: {
  hostName: string;
  requestedByUserId: string | null;
  now?: Date;
}): Promise<EnqueueCodexPairingJobResult> {
  const now = params.now ?? new Date();
  await expireStaleDispatchJobs(now);

  const host = await db.dispatchHost.findUnique({ where: { name: params.hostName } });
  const rejection = resolveCodexPairingRejection({
    host: host ? toHostView(host, now) : null,
    // 未処理があるかはactiveKeyのunique制約が最終的に弾く（`enqueueRebootJob`と同じ）
    hasQueuedJob: false,
  });
  if (rejection) {
    return {
      ok: false,
      rejection,
      message: describeCodexPairingRejection(rejection, params.hostName),
    };
  }

  try {
    const job = await db.dispatchJob.create({
      data: {
        repositoryFullName: CODEX_PAIRING_REPOSITORY,
        issueNumber: CODEX_PAIRING_ISSUE_NUMBER,
        targetHost: params.hostName,
        kind: "CODEX_PAIRING",
        status: "QUEUED",
        activeKey: buildCodexPairingActiveKey(params.hostName),
        requestedByUserId: params.requestedByUserId,
      },
    });
    notifyDispatchHostWake(job.targetHost);
    return { ok: true, job: toJobView(job) };
  } catch {
    return {
      ok: false,
      rejection: "already_queued",
      message: describeCodexPairingRejection("already_queued", params.hostName),
    };
  }
}

export type EnqueuePreviewJobResult =
  | { ok: true; job: DispatchJobView }
  | { ok: false; rejection: PreviewRejection; message: string };

/**
 * 確認環境（#2444）を起こす・最新へ入れ替える・止める。
 *
 * **判定は`resolvePreviewRejection`に寄せて、画面と同じ関数を使う**（`resolveManualStepExecutionRejection`
 * と同じ形）。画面が押せると判断した操作だけが届く前提にはせず、ここでも同じ判定をやり直す。
 *
 * **未処理は1件まで（ホスト単位）。** 同時に動かせる確認環境は1つなので、「issue-deckを起こす」と
 * 「dayspanを起こす」が同時に積まれると、後から届いた方が前を止めて上書きする。押した人から
 * 見れば「押したのに別のものが立った」ようにしか見えない（`buildPreviewActiveKey`）。
 */
export async function enqueuePreviewJob(params: {
  hostName: string;
  repositoryFullName: string;
  action: PreviewAction;
  requestedByUserId: string | null;
  now?: Date;
}): Promise<EnqueuePreviewJobResult> {
  const now = params.now ?? new Date();
  await expireStaleDispatchJobs(now);

  const host = await db.dispatchHost.findUnique({ where: { name: params.hostName } });
  const rejection = resolvePreviewRejection({
    host: host ? toHostView(host, now) : null,
    repositoryFullName: params.repositoryFullName,
    action: params.action,
    // 未処理があるかはactiveKeyのunique制約が最終的に弾くので、ここでは見ない
    // （見るなら追加のクエリが要るうえ、競合はどのみち制約でしか閉じられない）
    hasQueuedJob: false,
  });
  if (rejection) {
    return { ok: false, rejection, message: describePreviewRejection(rejection) };
  }

  try {
    const job = await db.dispatchJob.create({
      data: {
        repositoryFullName: params.repositoryFullName,
        issueNumber: PREVIEW_ISSUE_NUMBER,
        targetHost: params.hostName,
        kind: "PREVIEW",
        status: "QUEUED",
        activeKey: buildPreviewActiveKey(params.hostName),
        previewAction: params.action,
        requestedByUserId: params.requestedByUserId,
      },
    });
    notifyDispatchHostWake(job.targetHost);
    return { ok: true, job: toJobView(job) };
  } catch {
    // activeKeyのunique制約。二重クリックや、前の操作がまだ終わっていない場合
    return {
      ok: false,
      rejection: "already_queued",
      message: describePreviewRejection("already_queued"),
    };
  }
}

/** 代行実行の判定に要る本文とラベルを、DBのIssueキャッシュから引く（#1828） */
async function findIssueForManualStep(
  repositoryFullName: string,
  issueNumber: number,
): Promise<{ body: string | null; labels: { name: string }[] } | null> {
  // `Repository.fullName`はインストール違いで複数行あり得るので`findFirst`で受ける
  // （同じIssueなので本文もラベルも同じ。`resolveDispatchIssues`と同じ扱い）
  const repository = await db.repository.findFirst({
    where: { fullName: repositoryFullName },
    select: { id: true },
  });
  if (!repository) return null;

  return db.issue.findFirst({
    where: { repositoryId: repository.id, number: issueNumber },
    select: { body: true, labels: { select: { name: true } } },
  });
}

/**
 * サブPCがジョブを取る。
 *
 * **`updateMany`の更新件数で確定させる楽観的な取り方**にしている。`where`に
 * `status: QUEUED`を含めるため、取り合いが起きても片方が0件で落ちるだけで、
 * トランザクションもロックも要らない。
 *
 * 制御ジョブ（#1332）は**起動ジョブより先に・同時実行数の枠外で**払い出す。tmuxを1回叩くだけで
 * 重くないうえ、起動待ちの後ろに並ばせると**止めたいときほど待たされる**（1巡で取る本数は
 * 既定1本なので、待っている起動ジョブの数だけポーリング間隔が積み上がる）。
 */
/** 1巡で払い出す制御ジョブの上限。溜まっていても1巡で捌ける範囲に留める */
const MAX_CONTROL_JOBS_PER_CLAIM = 10;

export async function claimDispatchJobs(params: {
  hostName: string;
  maxJobs: number;
  /**
   * 計画レビュー（`PLAN_REVIEW`）の空き本数（#3772）。指定したpollerには、計画レビューを
   * 起動枠（`maxJobs`・同時実行数）の外でこの本数まで配る。未指定（古いpoller）は従来どおり
   * 起動枠で配る
   */
  planReviewMaxJobs?: number;
  now?: Date;
}): Promise<DispatchJobView[]> {
  const now = params.now ?? new Date();
  await expireStaleDispatchJobs(now);

  const host = await db.dispatchHost.findUnique({ where: { name: params.hostName } });
  const limit = resolveDispatchConcurrency(
    await getDispatchConcurrency(),
    host?.maxConcurrency ?? null,
  );

  const claimed: DispatchJobView[] = [];

  // **セッションの操作に対応していないpollerには制御ジョブを配らない**（#1332）。
  // 古いpollerは`kind`を読まないため、受け取ると起動ジョブとして解釈して
  // セッションを立ててしまう（「閉じる」を押して起動する）。
  //
  // **申告は種別で分けて見る**（#1012）。停止・終了（固定の`C-c`と`kill-session`）に対応した
  // pollerでも、内容のある文字列を送る3段階プロトコルは別の実装で、そちらは
  // `instructionCapable`を申告したホストにだけ配る（申告していないpollerは未知の種別として
  // `failed`で返すため、配ると追加指示が必ず失敗として残る）。
  const controlKinds: DispatchJobKind[] = [];
  if (host?.sessionControlCapable === true) controlKinds.push("INTERRUPT", "KILL");
  if (host?.instructionCapable === true) controlKinds.push("INSTRUCTION");
  // **枠外のジョブ（#1828）も、制御ジョブと一緒にここで先に配る。** セッションを立てないので
  // 枠を消費せず、5分で失効する以上、起動待ちの後ろに並ばせると届く前に失効しうる。
  //
  // **申告は種別ごとに見る。** 手作業の代行に対応した既存のpollerはチェックアウトの更新
  // （#1875）を知らないため、`OUT_OF_BAND_JOB_KINDS`をまとめて配ると未知の種別として
  // `failed`になり、押した操作が失われる。どの申告を見るかは
  // `OUT_OF_BAND_JOB_KIND_CAPABILITY`が持つ——**種別ごとに`if`を書き足す形にしていたせいで、
  // `CODEX_PAIRING`（#2524）だけがここに書かれず、ペアリングのジョブが誰にも配られないまま
  // 5分で`TIMEOUT`になっていた**（#3211）。表に寄せたので、種別を足せば型が埋めさせる
  for (const kind of OUT_OF_BAND_JOB_KINDS) {
    if (host?.[OUT_OF_BAND_JOB_KIND_CAPABILITY[kind]] === true) controlKinds.push(kind);
  }
  // develop向けPRのAIレビュー（#3990）は申告したpollerにだけ、枠外で配る。**セッション枠を消費しない**
  // （Codex CLIを1回走らせて終わる。5分で失効するため、起動待ちの後ろに並ばせない）
  if (host?.prReviewCapable === true || host?.claudePrReviewCapable === true) controlKinds.push("PR_REVIEW");
  // リリースの統合検証（#4237）も申告したpollerにだけ枠外で配る
  if (host?.releaseVerifyCapable === true) controlKinds.push("RELEASE_VERIFY");
  // リリース全体のAIレビュー（#4238）も申告したpollerにだけ枠外で配る
  if (host?.releaseReviewCapable === true) controlKinds.push("RELEASE_REVIEW");
  // 新方式の公開の自動修正（#5714）も同じ
  if (host?.releaseFixCapable === true) controlKinds.push("RELEASE_FIX");
  if (controlKinds.length > 0) {
    const controls = await db.dispatchJob.findMany({
      where: {
        targetHost: params.hostName,
        status: "QUEUED",
        kind: { in: controlKinds },
        ...(host?.stashInputCapable === true ? {} : { stashInput: false }),
      },
      orderBy: { createdAt: "asc" },
      take: MAX_CONTROL_JOBS_PER_CLAIM,
    });
    // 統合ビルドは1ホスト1本ずつ（#6252）。実行中があれば払い出さず、無ければ1件だけ
    const verifyRunning = controls.some((job) => job.kind === "RELEASE_VERIFY") && (await hasActiveReleaseVerify(params.hostName));
    const picked = await claimCandidates(selectControlCandidates(controls, verifyRunning), params.hostName, now);
    for (const job of picked) {
      if (job.kind === "RELEASE_VERIFY" && (await yieldIfNotFirstVerify(job.id, params.hostName))) continue;
      claimed.push(job);
    }
  }

  // **tmuxセッションを立てるジョブは起動ジョブと同じ枠で扱う。** 制御ジョブのように枠外へ出すと
  // セッション本数の見積もりが崩れる。対応を申告していないpollerには配らない（古いpollerは
  // 未知の種別として`failed`で返すため、押した起動が失われる）
  const launchKinds: DispatchJobKind[] = ["LAUNCH"];
  if (host?.reviewFixCapable === true && host.codexCapable === true) launchKinds.push("REVIEW_FIX");
  // **計画レビュー（G1・#1855）も同じ枠。** tmuxセッションを立てる点は起動ジョブと同じで、
  // 対応を申告していないpollerに配ると、計画を出すたびに`failed`のジョブが並ぶ。
  // **空き本数を申告したpollerには、下で枠外として配る**（#3772）
  const planReviewSeparate = params.planReviewMaxJobs !== undefined;
  if (host?.planReviewCapable === true && !planReviewSeparate) launchKinds.push("PLAN_REVIEW");
  // **コードレビュー（#698）も同じ枠。** レビュー1本で終わるが、走っている間はtmuxセッションを
  // 1本占めるため、枠外へ出すと本数の見積もりが崩れる（計画レビューと同じ扱い）
  if (host?.codeReviewCapable === true) launchKinds.push("CODE_REVIEW");
  // **手作業セッション（#2771）も同じ枠。** tmuxセッションを1本立てる点は起動ジョブと同じで、
  // 対応を申告していないpollerに配ると未知の種別として`failed`になり、押した起動が失われる
  if (host?.manualStepSessionCapable === true) launchKinds.push("MANUAL_STEP_SESSION");

  const running = await db.dispatchJob.count({
    where: {
      targetHost: params.hostName,
      status: { in: ["CLAIMED", "RUNNING"] },
      // 制御ジョブは枠を消費しない（上のコメント）。**画面（`summarizeDispatchQueue`）も
      // 同じ集合を数える**（#1544）
      kind: { in: [...SESSION_LAUNCH_JOB_KINDS] },
      // **走り出したコードレビューは数えない**（#4116）。完了まで`RUNNING`のまま残るように
      // したため、数えると最長45分、実装セッションの起動枠を1つ塞ぐ。本数はpoller側の
      // `DISPATCH_MAX_CODE_REVIEWS`が絞っている（計画レビューと同じ立場）
      NOT: { kind: "CODE_REVIEW", status: "RUNNING" },
    },
  });
  const available = Math.min(limit - running, params.maxJobs);
  const planReviewAvailable =
    host?.planReviewCapable === true && planReviewSeparate ? (params.planReviewMaxJobs ?? 0) : 0;
  if (available <= 0 && planReviewAvailable <= 0) return claimed;

  // **再起動が積まれている間は起動ジョブを配らない**（#2496）。落とす前に入口を閉じないと、
  // 押してから届くまでの数十秒に新しいセッションが立ち、pollerの側の「0本か」の確かめ直しに
  // 引っかかって再起動そのものが失敗する（押した人からは「押したのに落ちない」に見える）。
  //
  // **止めるのは起動ジョブだけで、制御ジョブは上で既に配ってある。** 走っているセッションを
  // 止める`C-c`や畳む操作は、むしろ再起動へ近づける操作なので塞ぐ理由が無い。
  //
  // 再起動が済んだ後は、pull型なのでホストが落ちている間に配られることは無い（誰も取りに
  // 来ないだけ）。溜まった起動ジョブは戻ってきた最初の巡から順に流れる。
  const pendingReboot = await db.dispatchJob.count({
    where: {
      targetHost: params.hostName,
      kind: "REBOOT",
      status: { in: ["QUEUED", "CLAIMED", "RUNNING"] },
    },
  });
  if (pendingReboot > 0) return claimed;

  // **計画レビュー（#3772）は実装セッションの本数上限・同時実行数の外で配る。** 計画レビューは
  // セッション名を`-issue-`の規約から外してあって`DISPATCH_MAX_SESSIONS`に数えず、本数は
  // poller側の`DISPATCH_MAX_PLAN_REVIEWS`で別に絞っている。起動枠に混ぜていた頃は、実装
  // セッションが12/12で`maxJobs: 0`になるたびに計画レビューも取られず、計画の承認を待つ
  // セッションが枠を埋めたまま、そのレビューが5時間超`QUEUED`で待たされていた（#3767で実測）
  if (planReviewAvailable > 0) {
    const planReviews = await db.dispatchJob.findMany({
      where: { targetHost: params.hostName, status: "QUEUED", kind: "PLAN_REVIEW" },
      orderBy: [{ queuePriority: "desc" }, { createdAt: "asc" }],
      take: planReviewAvailable,
    });
    const own = await claimCandidates(planReviews, params.hostName, now);
    claimed.push(...own);
    // **残った枠で、他のホスト宛てに詰まっている計画レビューを引き取る**（#5722）。宛先が起動を
    // 見送っている（CPU・メモリ・SWAPの逼迫）・応答していない・2分以上取りに来ないものに限る。
    // 自ホスト宛てを先に取るのは、引き取りで自分の宛先分を後回しにしないため
    const remaining = planReviewAvailable - own.length;
    if (remaining > 0 && host) {
      claimed.push(
        ...(await claimStrandedPlanReviews({ taker: host, limit: remaining, now })),
      );
    }
  }
  if (available <= 0) return claimed;

  // **並びは`queuePriority`降順 →`createdAt`昇順**（#1541）。既定は全件0なので、既存の
  // 「積んだ順」がそのまま残る。画面（`summarizeDispatchQueue`）も同じ並びで出すので、
  // 見えている順番と実際に走る順番が一致する。
  const candidates = await db.dispatchJob.findMany({
    where: { targetHost: params.hostName, status: "QUEUED", kind: { in: launchKinds } },
    orderBy: [{ queuePriority: "desc" }, { createdAt: "asc" }],
    take: available,
  });
  claimed.push(...(await claimCandidates(candidates, params.hostName, now)));
  return claimed;
}

/**
 * 他のホスト宛てで動き出していない計画レビューを、`taker`が引き取る（#5722）。
 *
 * **`targetHost`は書き換えず、`claimedByHost`だけを引き取ったホストにする。** 状態の報告は
 * `claimedByHost`で照合する（`reportDispatchJob`）ので、そのまま引き取った側が報告できる。
 * 元の宛先が残るので、実行状況には「◯◯から移動」と出せる。取り合いは`claimCandidates`の
 * `QUEUED`条件で落ちるだけなので、元の宛先が同時に取りに来ても二重起動はしない。
 */
async function claimStrandedPlanReviews(params: {
  taker: DispatchHost;
  limit: number;
  now: Date;
}): Promise<DispatchJobView[]> {
  const { taker, limit, now } = params;
  const queued = await db.dispatchJob.findMany({
    where: { targetHost: { not: taker.name }, status: "QUEUED", kind: "PLAN_REVIEW" },
    orderBy: [{ queuePriority: "desc" }, { createdAt: "asc" }],
  });
  if (queued.length === 0) return [];

  const hostNames = [...new Set(queued.map((job) => job.targetHost))];
  const targets = new Map(
    (await db.dispatchHost.findMany({ where: { name: { in: hostNames } } })).map((h) => [
      h.name,
      toHostView(h, now),
    ]),
  );
  const takerView = toHostView(taker, now);
  const candidates = queued
    .filter((job) =>
      canTakeOverPlanReview({
        job: {
          targetHost: job.targetHost,
          repositoryFullName: job.repositoryFullName,
          agent: readDispatchAgent(job.agent),
          createdAt: job.createdAt,
        },
        targetHost: targets.get(job.targetHost) ?? null,
        taker: takerView,
        now,
      }),
    )
    .slice(0, limit);
  return claimCandidates(candidates, taker.name, now);
}

/** 候補を1件ずつ`QUEUED`を条件に更新して確定させる（取り合いは0件で落ちるだけ） */
async function claimCandidates(
  candidates: DispatchJob[],
  hostName: string,
  now: Date,
): Promise<DispatchJobView[]> {
  const claimed: DispatchJobView[] = [];
  for (const candidate of candidates) {
    const result = await db.dispatchJob.updateMany({
      where: { id: candidate.id, status: "QUEUED" },
      data: { status: "CLAIMED", claimedByHost: hostName, claimedAt: now },
    });
    if (result.count === 0) continue;
    claimed.push(
      toJobView({
        ...candidate,
        status: "CLAIMED",
        claimedByHost: hostName,
        claimedAt: now,
      }),
    );
  }
  return claimed;
}

export type ReportDispatchJobResult =
  | { ok: true; job: DispatchJobView }
  | { ok: false; reason: "not_found" | "wrong_host" | "already_finished" };

/**
 * pollerからの状態報告を受ける。
 *
 * **`succeeded`が意味するのは「tmuxセッションが立ち上がった」まで**で、実装の完了ではない
 * （以降の進捗はProject Statusが持つ唯一の正）。ここで実装完了まで追おうとすると、
 * セッションの終了検知という別の仕組みが要るうえ、Project Statusと情報が重複する。
 */
/** 報告の値と、DBへ入れる終了状態の対応。`running`だけは扱いが違うので含めない */
const REPORT_STATUS_TO_JOB_STATUS = {
  succeeded: "SUCCEEDED",
  failed: "FAILED",
  skipped: "SKIPPED",
} as const satisfies Record<Exclude<DispatchReportStatus, "running">, DispatchJobStatus>;

export async function reportDispatchJob(params: {
  jobId: string;
  hostName: string;
  status: DispatchReportStatus;
  message?: string | null;
  tmuxSessionName?: string | null;
  /** 代行実行（#1828）の終了コード。`0`のときだけ画面が手順のチェックを付ける */
  exitCode?: number | null;
  /** 代行実行の出力。**受け口で長さを切ってから渡す**（`MANUAL_STEP_OUTPUT_MAX_LENGTH`） */
  output?: string | null;
  /**
   * 発行したCodexのペアリングコード（#2524）と、その期限。
   *
   * **受け口で形（`XXXX-XXXX`）と期限の範囲を通してから渡す**（`output`と同じ立場）。
   * 期限が読めなければコードごと捨てる——切れているかどうかを判定できない資格情報は残さない。
   */
  codexPairingCode?: string | null;
  codexPairingExpiresAt?: Date | null;
  /**
   * develop向けPRのAIレビューの判定（#3990。`lgtm` / `needs-check` / `changes-requested`）。
   * **受け口で既知の語だけを通してから渡す。** `succeeded`なのに判定が無いPRレビューは
   * 「不正出力」として`FAILED`に倒す（判定の無い成功で自動マージを通さない）
   */
  reviewVerdict?: string | null;
  /**
   * コードレビュー（#4116）のランナーが「実行上限で打ち切った」と報告したか。`failed`と組で
   * 届いたときだけ`TIMEOUT`として記録する（他の種別では読まない）
   */
  timedOut?: boolean;
  /**
   * リリースの統合検証・全体レビュー（#4277）の現在の工程。**受け口ではそのまま渡し、ここで
   * ジョブの種別に合う工程だけを通す**（種別はジョブを読むまで分からないため）
   */
  progress?: unknown;
  now?: Date;
}): Promise<ReportDispatchJobResult> {
  const now = params.now ?? new Date();
  const job = await db.dispatchJob.findUnique({ where: { id: params.jobId } });
  if (!job) return { ok: false, reason: "not_found" };
  // claimしたホスト以外からの報告は受け付けない。ジョブIDを知っていても、別ホストが
  // 他人のジョブの状態を書き換えられないようにする
  if (job.claimedByHost !== params.hostName) return { ok: false, reason: "wrong_host" };

  const data: Parameters<typeof db.dispatchJob.update>[0]["data"] = {
    message: params.message ?? job.message,
    tmuxSessionName: params.tmuxSessionName ?? job.tmuxSessionName,
    // 代行実行の結果（#1828）。**送られてこなければ触らない**（`running`の報告で終了コードを
    // nullへ戻さないため）。実行したのがコマンドではないジョブには最初から入らない
    exitCode: params.exitCode ?? job.exitCode,
    commandOutput: params.output ?? job.commandOutput,
  };

  // リリース検証の工程（#4277）。届かなければ触らない（最後の工程を終了後も残す）
  const releaseKind =
    job.kind === "RELEASE_VERIFY" ? "integration" : job.kind === "RELEASE_REVIEW" ? "ai_review" : null;
  const progress = releaseKind ? parseReleaseProgress(releaseKind, params.progress) : null;
  if (progress) data.progress = progress;

  // ペアリングコード（#2524）。**コードと期限は必ず組で入れる。** 片方だけを更新すると、
  // 期限の分からないコードか、コードの無い期限が残る（どちらも掃除の条件から外れる）
  if (params.codexPairingCode && params.codexPairingExpiresAt) {
    data.codexPairingCode = params.codexPairingCode;
    data.codexPairingExpiresAt = params.codexPairingExpiresAt;
  }

  // PRレビューは判定が無いまま成功にしない（#3990）。レビューのスクリプトが判定を読めなかった
  // 場合は`failed`で報告してくるが、受け口の側でも守る（古いスクリプト・手で叩かれた報告対策）
  let reportStatus = params.status;
  if (job.kind === "PR_REVIEW" && reportStatus === "succeeded") {
    if (params.reviewVerdict) {
      data.reviewVerdict = params.reviewVerdict;
    } else {
      reportStatus = "failed";
      data.message = "レビューは終了しましたが、有効な判定が報告されませんでした（不正な出力）。";
    }
  }

  if (job.kind === "CODE_REVIEW" && reportStatus === "failed" && params.timedOut) {
    data.status = "TIMEOUT";
    data.finishedAt = now;
    data.activeKey = null;
    data.placeholderValues = Prisma.DbNull;
    data.initialPrompt = null;
  } else if (reportStatus === "running") {
    data.status = "RUNNING";
    data.startedAt = job.startedAt ?? now;
    data.heartbeatAt = now;
  } else {
    // `skipped`（#1229）も終了として扱う。**起動しなかっただけで、そのジョブは終わっている。**
    // ここを未完了のままにすると、activeKeyが残って次のジョブを積めなくなる
    data.status = REPORT_STATUS_TO_JOB_STATUS[reportStatus as Exclude<DispatchReportStatus, "running">];
    data.finishedAt = now;
    // 終了したら次のジョブを積めるようにする
    data.activeKey = null;
    // **埋めた値は終わった時点で捨てる**（#2403）。トークン・キーが入りうるうえ、出力
    // （`commandOutput`）と違って後から原因を追う手掛かりにならないので、残す理由が無い
    data.placeholderValues = Prisma.DbNull;
    data.initialPrompt = null;
  }

  // タイムアウトで既に終了扱いになったジョブへ遅れて報告が届くことがある。**上書きしない。**
  // 上書きすると、終了済みのジョブのactiveKeyが復活して次を積めなくなる場合がある
  //
  // **例外はコードレビューのランナーの終了報告**（#4116）。生存報告が通信断で途絶えて`TIMEOUT`に
  // された後や、旧版のpollerが起動時点で`SUCCEEDED`にした後に、ランナーが実際の結末（結果の到達・
  // 失敗の理由）を届けることがある。ランナーの終了報告は必ず`exitCode`を持ち、それまでの報告は
  // 持たない（`exitCode`が空の行だけを上書きする）ので、1つのジョブを2回確定させることはない。
  // 終了報告なので`activeKey`は`null`のまま——再実行の新しいジョブの状態には触れない
  const lateCodeReviewOutcome =
    job.kind === "CODE_REVIEW" &&
    reportStatus !== "running" &&
    reportStatus !== "skipped" &&
    params.exitCode !== null &&
    params.exitCode !== undefined;
  // **もう1つの例外は計画レビューの異常終了**（#6293）。ジョブはセッションが立った時点で
  // `SUCCEEDED`になるため、直後に落ちたレビューは画面で「作成中」のままになる。指摘が届いて
  // いないジョブに限り、セッションからの失敗報告（`exitCode`付き）で上書きする
  const latePlanReviewFailure =
    job.kind === "PLAN_REVIEW" &&
    reportStatus === "failed" &&
    params.exitCode !== null &&
    params.exitCode !== undefined;
  const result = await db.dispatchJob.updateMany({
    where: lateCodeReviewOutcome
      ? {
          id: job.id,
          OR: [
            { status: { in: ["CLAIMED", "RUNNING"] } },
            { status: { in: ["TIMEOUT", "SUCCEEDED"] }, exitCode: null },
          ],
        }
      : latePlanReviewFailure
        ? {
            id: job.id,
            OR: [
              { status: { in: ["CLAIMED", "RUNNING"] } },
              { status: "SUCCEEDED", reviewPostedAt: null },
            ],
          }
        : { id: job.id, status: { in: ["CLAIMED", "RUNNING"] } },
    data,
  });
  if (result.count === 0) return { ok: false, reason: "already_finished" };

  const updated = await db.dispatchJob.findUnique({ where: { id: job.id } });
  return updated ? { ok: true, job: toJobView(updated) } : { ok: false, reason: "not_found" };
}

export type CancelDispatchJobResult =
  | { ok: true; job: DispatchJobView }
  | { ok: false; reason: "not_found" | "not_cancelable"; message?: string };

/**
 * 画面からジョブを取り消す。
 *
 * **取り消せるのは`queued`と`claimed`まで。** `running`はworktreeの作成や依存インストールの
 * 最中で、途中で止めると中途半端なworktreeとブランチが残る（後始末は
 * `scripts/cleanup-worktrees.sh`の仕事になる）。止めたい場合はサブPC側でtmuxセッションを
 * 落とす必要があるため、その旨を理由として返す。
 */
export async function cancelDispatchJob(params: {
  jobId: string;
  now?: Date;
}): Promise<CancelDispatchJobResult> {
  const now = params.now ?? new Date();
  const job = await db.dispatchJob.findUnique({ where: { id: params.jobId } });
  if (!job) return { ok: false, reason: "not_found" };

  if (job.status === "RUNNING") {
    return {
      ok: false,
      reason: "not_cancelable",
      message:
        "起動処理中のジョブは取り消せません。止める場合は起動先で tmux セッションを終了してください。",
    };
  }
  if (job.status !== "QUEUED" && job.status !== "CLAIMED") {
    return { ok: false, reason: "not_cancelable", message: "このジョブは既に終了しています。" };
  }

  const result = await db.dispatchJob.updateMany({
    where: { id: job.id, status: job.status },
    data: {
      status: "CANCELED",
      activeKey: null,
      finishedAt: now,
      message: "画面から取り消されました。",
      // **終わったら埋めた値を捨てる**（#2403。報告・失効と同じ）
      placeholderValues: Prisma.DbNull,
      initialPrompt: null,
    },
  });
  if (result.count === 0) {
    return { ok: false, reason: "not_cancelable", message: "このジョブは既に終了しています。" };
  }

  const updated = await db.dispatchJob.findUnique({ where: { id: job.id } });
  return updated ? { ok: true, job: toJobView(updated) } : { ok: false, reason: "not_found" };
}

export type PrioritizeDispatchJobResult =
  | { ok: true; job: DispatchJobView }
  | { ok: false; reason: "not_found" | "not_prioritizable"; message?: string };

/** 「先頭へ上げる」を受け付ける種別。セッションを立てるジョブ＝順番の概念があるものだけ */
const PRIORITIZABLE_JOB_KINDS: readonly DispatchJobKind[] = SESSION_LAUNCH_JOB_KINDS;

/**
 * 順番待ちのジョブを先頭へ上げる（#1541）。
 *
 * 夜にまとめて積んだあと「これを次に流したい」が出てくるが、キューは`createdAt`の昇順で
 * 固定されていて、取り消して積み直すと最後尾へ回るだけだった。
 *
 * **任意の並べ替えは持たない。** 主な用途が外出先のスマホで、ドラッグでの並べ替えは操作が
 * 難しいうえ、実際の要求は「これを次に流したい」の1点に尽きる。1ボタンなら押した結果が
 * 「1番になる」で明確になる。
 *
 * **同じホストの`QUEUED`の最大値+1を入れる（単調増加）。** 連打しても順位が入れ替わるだけで、
 * 値が飽和しない範囲で素直に働く。全件を採番し直す形にすると、押すたびに順番待ちの行数ぶんの
 * 更新が走るうえ、その最中に届いたclaimが中途半端な並びを読む。
 *
 * **制御ジョブ（`INTERRUPT`・`KILL`・`INSTRUCTION`）は受け付けない。** あちらは同時実行数の
 * 枠外で起動ジョブより先に配られる（`claimDispatchJob`）ので、順番という概念がそもそも無い。
 */
export async function prioritizeDispatchJob(params: {
  jobId: string;
}): Promise<PrioritizeDispatchJobResult> {
  const job = await db.dispatchJob.findUnique({ where: { id: params.jobId } });
  if (!job) return { ok: false, reason: "not_found" };

  if (job.status !== "QUEUED") {
    return {
      ok: false,
      reason: "not_prioritizable",
      message: "順番待ちのジョブだけを先頭へ上げられます。",
    };
  }
  if (!PRIORITIZABLE_JOB_KINDS.includes(job.kind)) {
    return {
      ok: false,
      reason: "not_prioritizable",
      message: "このジョブには順番がありません（停止・終了・追加指示は先に届きます）。",
    };
  }

  // 同じホストの順番待ちだけを見る。ホストごとに独立したキューなので、他ホストの値に
  // 引きずられて無駄に大きな値が入るのを避ける。
  const top = await db.dispatchJob.findFirst({
    where: {
      targetHost: job.targetHost,
      status: "QUEUED",
      kind: { in: [...PRIORITIZABLE_JOB_KINDS] },
    },
    orderBy: { queuePriority: "desc" },
    select: { queuePriority: true },
  });

  // **`QUEUED`のままであることを条件に更新する。** 押した瞬間にpollerが持っていった場合は
  // 0件で落ち、走り始めたジョブの並びを書き換えずに済む。
  const result = await db.dispatchJob.updateMany({
    where: { id: job.id, status: "QUEUED" },
    data: { queuePriority: (top?.queuePriority ?? 0) + 1 },
  });
  if (result.count === 0) {
    return {
      ok: false,
      reason: "not_prioritizable",
      message: "このジョブは既に実行が始まっています。",
    };
  }

  const updated = await db.dispatchJob.findUnique({ where: { id: job.id } });
  return updated ? { ok: true, job: toJobView(updated) } : { ok: false, reason: "not_found" };
}

export type ReassignDispatchJobResult =
  | { ok: true; job: DispatchJobView }
  | {
      ok: false;
      reason: "not_found" | "not_reassignable" | "target_rejected";
      message: string;
    };

/**
 * 順番待ちの起動ジョブを、別のホストへ移す（#5589）。
 *
 * **人が押す1回の操作で、自動では移さない。** 片方のホストが逼迫・停止していて順番待ちが
 * 進まないときに、もう一方のホストで実行できるようにするためのもの。払い出し
 * （`claimDispatchJobs`）は`targetHost`が自分のジョブだけを取るので、`targetHost`を書き換える
 * だけで移せる。
 *
 * **移せるのは`LAUNCH`（`handoffFrom`なし）の`QUEUED`だけ。** コードレビュー・手作業・レビュー
 * 修正は移し先の申告（`*Capable`）が別に要り、引き継ぎ起動は元セッションのあるホストの
 * tmuxから要約を書き出す作りで、別ホストでは元セッションが見つからない。
 * 移し先の可否は積む時と同じ判定（`checkLaunchTarget`）で確かめる。
 */
export async function reassignDispatchJob(params: {
  jobId: string;
  /** 操作している利用者。ジョブのリポジトリが利用者のinstallationに属さなければ`not_found`で返す（認可の境界） */
  userId: string;
  toHostName: string;
  now?: Date;
}): Promise<ReassignDispatchJobResult> {
  const now = params.now ?? new Date();
  const job = await db.dispatchJob.findUnique({ where: { id: params.jobId } });
  if (!job) return { ok: false, reason: "not_found", message: "ジョブが見つかりません。" };

  // 他の利用者のリポジトリのジョブは、存在も明かさず`not_found`で返す
  const authorized = await db.repository.findFirst({
    where: {
      fullName: job.repositoryFullName,
      installation: { userInstallations: { some: { userId: params.userId } } },
    },
    select: { id: true },
  });
  if (!authorized) return { ok: false, reason: "not_found", message: "ジョブが見つかりません。" };

  if (job.status !== "QUEUED") {
    return {
      ok: false,
      reason: "not_reassignable",
      message: "順番待ちのジョブだけを移せます。",
    };
  }
  if (job.kind !== "LAUNCH") {
    return {
      ok: false,
      reason: "not_reassignable",
      message: "この種別のジョブは別のホストへ移せません。",
    };
  }
  if (job.handoffFrom) {
    return {
      ok: false,
      reason: "not_reassignable",
      message: "別のAIへの引き継ぎ起動は、元のセッションがあるホストでしか実行できません。",
    };
  }
  if (job.targetHost === params.toHostName) {
    return { ok: false, reason: "not_reassignable", message: "すでにそのホストの順番待ちです。" };
  }

  const check = await checkLaunchTarget({
    hostName: params.toHostName,
    repositoryFullName: job.repositoryFullName,
    issueNumber: job.issueNumber,
    agent: readDispatchAgent(job.agent),
    // 移すジョブ自身は積み済みで、生きているセッションの有無は積んだ時に確かめている
    skipAliveSessionCheck: true,
    now,
  });
  if (!check.ok) {
    return { ok: false, reason: "target_rejected", message: check.message };
  }

  // `QUEUED`のままであることと元のホストを条件にして競合（払い出し・取り消し）を避ける。
  // 順番は移し先の末尾（優先度は引き継がず既定へ戻す）にする
  const result = await db.dispatchJob.updateMany({
    where: { id: job.id, status: "QUEUED", targetHost: job.targetHost },
    data: { targetHost: params.toHostName, queuePriority: 0 },
  });
  if (result.count === 0) {
    return {
      ok: false,
      reason: "not_reassignable",
      message: "このジョブはすでに実行が始まったか、取り消されています。",
    };
  }

  const updated = await db.dispatchJob.findUnique({ where: { id: job.id } });
  if (!updated) return { ok: false, reason: "not_found", message: "ジョブが見つかりません。" };
  notifyDispatchHostWake(updated.targetHost);
  return { ok: true, job: toJobView(updated) };
}

export type DismissDispatchJobResult =
  | { ok: true; job: DispatchJobView }
  | { ok: false; reason: "not_found" | "not_dismissable"; message?: string };

/**
 * 終了したジョブの表示を画面から消す（#1479）。
 *
 * 終了したジョブは24時間表示され続ける（`FINISHED_JOB_RETENTION_MS`）。実行キューの
 * 「直近の失敗」には取り消しに当たる操作が無く、**原因を把握して対処したあとも丸1日消えない**
 * のがこの関数の理由。
 *
 * **行は消さず`dismissedAt`を入れるだけ。** 失敗理由（`message`）は後から原因を追うときの
 * 唯一の手掛かりで、表示を片付けたいだけの操作で履歴まで失わせない。
 *
 * **未完了のジョブは消せない。** 走っているものを表示だけ消せると、動いている実体が画面の
 * どこにも出ないまま残る。止めたいなら`cancelDispatchJob`の方を使う。
 */
export async function dismissDispatchJob(params: {
  jobId: string;
  now?: Date;
}): Promise<DismissDispatchJobResult> {
  const now = params.now ?? new Date();
  const job = await db.dispatchJob.findUnique({ where: { id: params.jobId } });
  if (!job) return { ok: false, reason: "not_found" };

  if (isActiveDispatchJobStatus(job.status)) {
    return {
      ok: false,
      reason: "not_dismissable",
      message: "まだ終わっていないジョブの表示は消せません。止める場合は取り消してください。",
    };
  }

  // **既に消してあっても成功として返す。** 連打やポーリングの行き違いで2回目が届くのは
  // 想定内で、そこで失敗を出しても押した側にできることが無い
  if (job.dismissedAt === null) {
    await db.dispatchJob.updateMany({
      where: { id: job.id, dismissedAt: null },
      data: { dismissedAt: now },
    });
  }

  const updated = await db.dispatchJob.findUnique({ where: { id: job.id } });
  return updated ? { ok: true, job: toJobView(updated) } : { ok: false, reason: "not_found" };
}

/** 終了したジョブを画面に残す期間。押した結果がすぐ消えると、失敗に気づけない */
const FINISHED_JOB_RETENTION_MS = 24 * 60 * 60 * 1000;

/** 引き当てに使うキー。`DispatchJob`側はリポジトリのidを持たないのでfullNameで組む */
function issueTitleKey(repositoryFullName: string, issueNumber: number): string {
  return `${repositoryFullName}#${issueNumber}`;
}

/**
 * ジョブ・セッションが指すIssueを、**DBのキャッシュからまとめて引く**（#1519）。
 *
 * 実行キューの行に番号しか出ないと、何のジョブが積まれているのかがGitHubを開くまで分からない。
 * **idも一緒に返す**のは、行のタイトルをissue-deckのIssue詳細への導線にするため（#1625）。
 * 詳細を開く口は`?issue=<id>`でidを取るので、番号だけでは飛べない。
 *
 * **返すidは`Issue.githubIssueId`を文字列にしたもので、DBの行id（cuid）ではない**（#1671）。
 * 画面が持つ`Issue.id`は`dbIssueToDisplayIssue`が`String(row.githubIssueId)`で作っており、
 * `?issue=`・`?missue=`もその識別子で引く。行idを渡すと一覧のどのIssueにも一致せず、
 * PCは詳細ペインが閉じ、スマホはホーム画面へ落ちる（`use-mobile-screen.ts`）。
 *
 * - **ジョブ1件ごとに引かない。** ここは`GET /api/dispatch`＝ポーリング先（未完了ジョブがある間は
 *   5秒間隔）で、最大100件ぶんのクエリを毎回投げるわけにはいかない。リポジトリを1回、
 *   Issueを`(repositoryId, number)`のunique indexで1回の計2本に抑える
 * - **引けなかったものは黙って落とす**（呼び出し側で`null`になる）。同期前のIssueや、
 *   GitHub Appを外したリポジトリのジョブがこれにあたる。タイトルが引けないだけで
 *   キュー全体が見えなくなる方が害が大きい
 */
async function resolveDispatchIssues(
  targets: readonly { repositoryFullName: string; issueNumber: number }[],
): Promise<Map<string, { id: string; title: string }>> {
  const titles = new Map<string, { id: string; title: string }>();
  if (targets.length === 0) return titles;

  const numbersByRepository = new Map<string, Set<number>>();
  for (const target of targets) {
    const numbers = numbersByRepository.get(target.repositoryFullName) ?? new Set<number>();
    numbers.add(target.issueNumber);
    numbersByRepository.set(target.repositoryFullName, numbers);
  }

  // `Repository.fullName`は`@@unique([installationId, fullName])`の一部なので、同じfullNameの行が
  // インストール違いで複数あり得る。**全部を対象にして構わない**（同じIssueなのでタイトルも同じ）。
  // 返すidも`githubIssueId`＝GitHub側の識別子なので、どの行を引き当ててもぶれない（#1671）
  const repositories = await db.repository.findMany({
    where: { fullName: { in: [...numbersByRepository.keys()] } },
    select: { id: true, fullName: true },
  });
  if (repositories.length === 0) return titles;

  const issues = await db.issue.findMany({
    where: {
      OR: repositories.map((repository) => ({
        repositoryId: repository.id,
        number: { in: [...(numbersByRepository.get(repository.fullName) ?? [])] },
      })),
    },
    select: { githubIssueId: true, number: true, title: true, repositoryId: true },
  });

  const fullNameById = new Map(repositories.map((repository) => [repository.id, repository.fullName]));
  for (const issue of issues) {
    const fullName = fullNameById.get(issue.repositoryId);
    if (!fullName) continue;
    // `githubIssueId`はBigIntなので文字列にしてから渡す（そのままではJSONにも載らない）
    titles.set(issueTitleKey(fullName, issue.number), {
      id: String(issue.githubIssueId),
      title: issue.title,
    });
  }
  return titles;
}

/**
 * 画面が必要とするディスパッチの状態一式（#1180の起動先選択・状態表示が使う）。
 * ホストの申告と未完了ジョブ、直近に終わったジョブをまとめて返す。
 */
export async function listDispatchState(
  now: Date = new Date(),
  // `false`なら停滞ジョブのTIMEOUT確定・期限切れ要求の掃除（DB更新）を行わない。
  // 読み取り専用の呼び出し元（AIDE向け集計API #3999）が使う
  options: { sweepExpired?: boolean } = {},
): Promise<{
  hosts: DispatchHostView[];
  jobs: DispatchJobView[];
  sessions: DispatchSessionView[];
  planRequests: SessionPlanRequestView[];
  questionRequests: SessionQuestionRequestView[];
  concurrency: number;
  /** エージェット別の新規実行の一時停止状態（#2994） */
  agentPause: DispatchAgentPauseState;
}> {
  const sweepExpired = options.sweepExpired !== false;
  if (sweepExpired) await expireStaleDispatchJobs(now);

  // セッション（#1217）を専用のエンドポイントではなくここへ足しているのは、画面側が
  // `GET /api/dispatch`と`use-dispatch-state.ts`の1本で状態を読んでいるため。取得口を
  // 増やすと、同じ画面のためにポーリングが2本走ることになる。エージェント別の一時停止
  // （#2994）も同じ理由でここへ足す
  const [hosts, jobs, sessions, planRequests, questionRequests, concurrency, agentPause] =
    await Promise.all([
      db.dispatchHost.findMany({ orderBy: { name: "asc" } }).then(sortDispatchHosts),
      db.dispatchJob.findMany({
        where: {
          // 画面から消した失敗（#1479）は返さない。**未完了のジョブには入らない**ので、
          // ここで落ちるのは終了済みのものだけ（`dismissDispatchJob`）
          dismissedAt: null,
          // アプリ内AIのCodex実行（`CHAT_TURN`）は実行状況・Issueのジョブ表示に出さない。
          // 画面の操作のたびに積まれ、状態は待ち手（`AppAiCodexRun`）が持つ。リモートセッション（#4743）も
          // Issueに紐づかず、状態は`RemoteSession`とその画面が持つため同じく出さない。iOSウィジェットの
          // 実描画（#6025）もIssueに紐づかず、状態はiOS拡張の画面に出す
          kind: { notIn: ["CHAT_TURN", "REMOTE_SESSION", "REMOTE_SESSION_KILL", "IOS_WIDGET_SNAPSHOT"] },
          OR: [
            { status: { in: [...ACTIVE_DISPATCH_JOB_STATUSES] } },
            { finishedAt: { gte: new Date(now.getTime() - FINISHED_JOB_RETENTION_MS) } },
          ],
        },
        orderBy: { createdAt: "desc" },
        take: 100,
      }),
      listDispatchSessions(now),
      // 計画への返事待ち（#2061）も同じ応答に載せる。**取得口を増やさない**（セッションと
      // 同じ理由で、分けると同じ画面のためにポーリングが2本走る）
      listSessionPlanRequests(now, { sweepExpired }),
      // 質問への回答待ち（#2189）も同じ応答に載せる。計画の返事待ちと同じ理由
      listSessionQuestionRequests(now, { sweepExpired }),
      getDispatchConcurrency(),
      readAgentDispatchPauseState(),
    ]);

  // Issueの引き当て（#1519・#1625）は**ジョブとセッションが確定してから**。上の`Promise.all`へ
  // 入れられない（どのIssueを引くかが一覧に依存する）。0件ならクエリも投げない。
  //
  // **ジョブとセッションを1回にまとめる**（#1567）。セッションの行にもタイトルを出すが、
  // 別々に引くと同じリポジトリ・同じIssueを2度読むことになる（同じIssueを指すことが多い）
  const hostViews = hosts.map((host) => toHostView(host, now));
  const planReviewSessions = hostViews.flatMap((host) => host.planReviewSessions ?? []);
  const resolvedIssues = await resolveDispatchIssues([...jobs, ...sessions, ...planReviewSessions]);

  return {
    hosts: hostViews.map((host) => ({
      ...host,
      planReviewSessions: (host.planReviewSessions ?? []).map((session) => {
        const issue =
          resolvedIssues.get(issueTitleKey(session.repositoryFullName, session.issueNumber)) ?? null;
        return { ...session, issueTitle: issue?.title ?? null, issueId: issue?.id ?? null };
      }),
    })),
    // **`jobs.map(toJobView)`と書かない。** `Array#map`は第2引数にindexを渡すため、
    // それがそのまま引き当て済みのIssueとして渡ってしまう
    // **埋めた値は画面へ返さない**（#2403）。送ったのは画面自身だが、値はシークレットで
    // ありうるうえ、画面が読む理由が無い（入力中の値はそのタブが持っている）。
    // 値を必要とするのは`POST /api/dispatch/claim`で取りに来るpollerだけ
    jobs: jobs.map((job) => ({
      ...toJobView(
        job,
        resolvedIssues.get(issueTitleKey(job.repositoryFullName, job.issueNumber)) ?? null,
      ),
      placeholderValues: null,
      resolvedCommand: null,
    })),
    sessions: sessions.map((session) => {
      const issue =
        resolvedIssues.get(issueTitleKey(session.repositoryFullName, session.issueNumber)) ?? null;
      return { ...session, issueTitle: issue?.title ?? null, issueId: issue?.id ?? null };
    }),
    planRequests,
    questionRequests,
    concurrency,
    agentPause,
  };
}

/**
 * ホストからの申告を保存する（実行可能リポジトリ＋生存報告）。
 *
 * 申告する内容はサブPC側が`~/.config/issue-deck/local-repos.conf`を走査し、
 * `scripts/start-local-session.sh`と同じ検証を通ったものだけ
 * （`scripts/lib/local-repo-resolve.sh`で共有）。issue-deck側はここで検証をやり直さず、
 * 受け取った一覧をそのまま「割り当ててよい対象」として使う。
 *
 * **`Repository.hasLocalStartScript`（GitHub上のマーカー行）とは無関係**（#1224）。マーカー行を
 * 持たないリポジトリもサブPC側の汎用ランチャーで起動できるため、そちらで絞り込むと
 * 「実際には起動できるのに割り当てられない」ことになる。実際にcloneされ起動できるかを
 * 知っているのは申告する側だけ。
 */
export async function announceDispatchHost(params: {
  hostName: string;
  repositories: unknown;
  contractVersion: number | null;
  maxConcurrency: number | null;
  agentVersion: string | null;
  /** 走っているセッションを操作できるか（#1332）。申告していない古いpollerでは`null`＝非対応 */
  sessionControlCapable: boolean | null;
  /** 追加指示を送れるか（#1012）。申告していないpollerでは`null`＝非対応 */
  instructionCapable: boolean | null;
  stashInputCapable?: boolean | null;
  /** 手作業の代行実行を実行できるか（#1828）。申告していないpollerでは`null`＝非対応 */
  manualStepCapable: boolean | null;
  /** 走っている代行実行を止められるか（#1882）。申告していないpollerでは`null`＝非対応 */
  manualStepAbortCapable: boolean | null;
  /** 埋めた値を差し込んで代行実行できるか（#2403）。申告していないpollerでは`null`＝非対応 */
  manualStepValuesCapable: boolean | null;
  /** VPSの手順を代行実行できるか（#2901）。申告していないpollerでは`null`＝非対応 */
  manualStepVpsCapable: boolean | null;
  /** 計画レビュー（G1）のセッションを起こせるか（#1855）。申告していないpollerでは`null`＝非対応 */
  planReviewCapable: boolean | null;
  /** 計画レビューでジョブのagentを読めるか（#3186）。申告していないpollerでは`null`＝非対応 */
  planReviewAgentCapable: boolean | null;
  /** リポジトリ全体のコードレビューを起こせるか（#698）。申告していないpollerでは`null`＝非対応 */
  codeReviewCapable: boolean | null;
  /** Codex CLIでセッションを起こせるか（#2505）。申告していないpollerでは`null`＝非対応 */
  codexCapable: boolean | null;
  /** Antigravity CLIを起動できるか。未申告は非対応。 */
  geminiCapable?: boolean | null;
  /**
   * Codexのペアリングコードを発行できるか（#2524）。申告していないpollerでは`null`＝非対応。
   * **`codexCapable`とは別**（`remote-control`はstandalone installのCodexでしか動かない。#2521）
   */
  codexRemoteControlCapable: boolean | null;
  /** 手作業セッション（#2771）を起こせるか。申告していないpollerでは`null`＝非対応 */
  manualStepSessionCapable: boolean | null;
  manualStepApprovalCapable?: boolean | null;
  /** 手作業の担当ホストの優先順（#5568）。未申告は`null`／未定義 */
  priority?: number | null;
  /** develop向けPRのAIレビュー（#3990）を実行できるか。申告していないpollerでは未定義＝非対応 */
  reviewFixCapable?: boolean | null;
  prReviewCapable?: boolean | null;
  claudePrReviewCapable?: boolean | null;
  releaseVerifyCapable?: boolean | null;
  releaseReviewCapable?: boolean | null;
  releaseFixCapable?: boolean | null;
  chatCodexCapable?: boolean | null;
  remoteSessionCapable?: boolean | null;
  iosWidgetSnapshotCapable?: boolean | null;
  secretProvisionCapable?: boolean | null;
  selfUpdateCapable: boolean | null;
  /**
   * セッション本数の上限と、申告した時点で生きていた本数（#1394）。**画面へ出すための写しで、
   * 割り当ての判定には使わない**（判定はpoller側。サブPCのtmuxを見られるのはあちらだけ）。
   * 申告していない古いpollerでは`null`。
   */
  maxSessions: number | null;
  liveSessions: number | null;
  /**
   * 申告した時点のリソース使用率（#1567）。**画面へ出すための写しで、割り当ての判定には
   * 使わない**（`maxSessions`と同じ立場）。申告していない・取得に失敗した巡では`null`で、
   * その場合は7列すべてを`null`へ戻す（前回の値を残すと、古い数字が現在の値として出る）。
   */
  metrics: DispatchHostMetrics | null;
  /**
   * メモリ・SWAPの逼迫でpollerが起動ジョブを見送っているか（#2095）。**判定はpoller側**で、
   * ここは受け取った結果を持つだけ。見送っていない巡・申告しない古いpollerでは`null`で、
   * その場合は3列すべてを`null`へ戻す（前回の値を残すと、余力が戻った後も見送り中と出る）。
   */
  launchHold: DispatchHostLaunchHold | null;
  /**
   * pollerが動かしているチェックアウトの版（#1612）。**画面へ出すための写しで、割り当ての
   * 判定には使わない**（`metrics`と同じ立場）。申告していない・読めなかった巡では`null`で、
   * その場合は5列すべてを`null`へ戻す（前回の値を残すと、取り込む前の版が現在の版として出る）。
   */
  checkout: DispatchHostCheckout | null;
  /** 確認環境を起こせるか（#2444）。申告していないpollerでは`null`＝非対応 */
  previewCapable: boolean | null;
  /** ホストごと再起動できるか（#2496）。申告していないpollerでは`null`＝非対応 */
  rebootCapable: boolean | null;
  /**
   * 再起動が要るか・いつから起動しているか（#2496）。**画面へ出すための写しで、割り当ての
   * 判定には使わない**（`checkout`と同じ立場）。申告していない巡では`null`で、その場合は
   * 3列すべてを`null`へ戻す（前回の値を残すと、再起動済みでも「適用待ち」が出続ける）。
   */
  reboot: DispatchHostReboot | null;
  /**
   * 確認環境を起こせるリポジトリ（#2444）。`repositories`の部分集合。
   * **申告していないpollerでは`null`＝「絞り込めない」**（`repositories`をそのまま使う）。
   */
  previewRepositories: string[] | null;
  /**
   * いま動いている確認環境（#2444）。**画面へ出すための写しで、割り当ての判定には使わない**
   * （`checkout`と同じ立場）。動いていない・申告していない巡では`null`で、その場合は8列すべてを
   * `null`へ戻す（前回の値を残すと、止まっているものが動いているように出続ける）。
   */
  preview: DispatchHostPreview | null;
  /** 現在稼働中の計画レビュー。古いpollerでは`null`＝未申告。 */
  planReviewSessions: DispatchPlanReviewSession[] | null;
  now?: Date;
}): Promise<DispatchHostView> {
  const now = params.now ?? new Date();
  const repositories = JSON.stringify(normalizeDispatchHostRepositories(params.repositories));
  const values = {
    repositories,
    contractVersion: params.contractVersion,
    maxConcurrency: params.maxConcurrency,
    agentVersion: params.agentVersion,
    sessionControlCapable: params.sessionControlCapable,
    instructionCapable: params.instructionCapable,
    stashInputCapable: params.stashInputCapable ?? null,
    manualStepCapable: params.manualStepCapable,
    manualStepAbortCapable: params.manualStepAbortCapable,
    manualStepValuesCapable: params.manualStepValuesCapable,
    manualStepVpsCapable: params.manualStepVpsCapable,
    planReviewCapable: params.planReviewCapable,
    planReviewAgentCapable: params.planReviewAgentCapable,
    codeReviewCapable: params.codeReviewCapable,
    codexCapable: params.codexCapable,
    geminiCapable: params.geminiCapable ?? null,
    codexRemoteControlCapable: params.codexRemoteControlCapable,
    manualStepSessionCapable: params.manualStepSessionCapable,
    manualStepApprovalCapable: params.manualStepApprovalCapable ?? null,
    priority: params.priority ?? null,
    reviewFixCapable: params.reviewFixCapable ?? null,
    prReviewCapable: params.prReviewCapable ?? null,
    claudePrReviewCapable: params.claudePrReviewCapable ?? null,
    releaseVerifyCapable: params.releaseVerifyCapable ?? null,
    releaseReviewCapable: params.releaseReviewCapable ?? null,
    releaseFixCapable: params.releaseFixCapable ?? null,
    chatCodexCapable: params.chatCodexCapable ?? null,
    remoteSessionCapable: params.remoteSessionCapable ?? null,
    iosWidgetSnapshotCapable: params.iosWidgetSnapshotCapable ?? null,
    secretProvisionCapable: params.secretProvisionCapable ?? null,
    selfUpdateCapable: params.selfUpdateCapable,
    maxSessions: params.maxSessions,
    liveSessions: params.liveSessions,
    // 申告が無ければ5列とも`null`へ戻す（#1567）。**前回の値を残さない。**
    // 残すと、metricsを送らなくなったpollerの古い数字が現在の値として出続ける
    cpuPercent: params.metrics?.cpuPercent ?? null,
    memoryUsedMb: params.metrics?.memoryUsedMb ?? null,
    memoryTotalMb: params.metrics?.memoryTotalMb ?? null,
    diskUsedGb: params.metrics?.diskUsedGb ?? null,
    diskTotalGb: params.metrics?.diskTotalGb ?? null,
    // SWAPも同じく毎回上書きする（#1624）。**SWAPを申告しないpollerへ戻ったときにnullへ戻す**
    // 必要があるため、`??`で前回値を残さない
    swapUsedMb: params.metrics?.swapUsedMb ?? null,
    swapTotalMb: params.metrics?.swapTotalMb ?? null,
    // 起動の見送りも毎回上書きする（#2095）。**前回の値を残さない。** 残すと、余力が戻って
    // 起動を再開した後も「見送っています」が出続け、順番待ちが進まない理由を取り違える
    launchHoldReason: params.launchHold?.reason ?? null,
    launchHoldPercent: params.launchHold?.percent ?? null,
    launchHoldThresholdPercent: params.launchHold?.thresholdPercent ?? null,
    launchHoldSessions: params.launchHold?.sessions?.length
      ? JSON.stringify(params.launchHold.sessions)
      : null,
    // チェックアウトの版も毎回上書きする（#1612）。**前回の値を残さない。**
    // 残すと、取り込む前の版が現在の版として出続ける（この仕組みが防ぎたいことそのもの）
    checkoutCommit: params.checkout?.commit ?? null,
    checkoutStartedCommit: params.checkout?.startedCommit ?? null,
    checkoutBranch: params.checkout?.branch ?? null,
    checkoutCommittedAt: toDate(params.checkout?.committedAt),
    checkoutBehind: params.checkout?.behindCount ?? null,
    checkoutFetchedAt: toDate(params.checkout?.fetchedAt),
    previewCapable: params.previewCapable,
    rebootCapable: params.rebootCapable,
    // 再起動まわりも毎回上書きする（#2496）。**前回の値を残さない。** 残すと、再起動して
    // 適用が済んだ後も「カーネル更新の適用待ち」が出続ける
    rebootRequired: params.reboot?.required ?? null,
    rebootRequiredSince: toDate(params.reboot?.requiredSince),
    bootedAt: toDate(params.reboot?.bootedAt),
    previewRepositories:
      params.previewRepositories === null ? null : JSON.stringify(params.previewRepositories),
    // 確認環境も毎回上書きする（#2444）。**前回の値を残さない。** 残すと、止まった確認環境が
    // 動いているものとして画面に出続け、押しても開けないURLだけが残る
    previewRepository: params.preview?.repository ?? null,
    previewBranch: params.preview?.branch ?? null,
    previewPort: params.preview?.port ?? null,
    previewUrl: params.preview?.url ?? null,
    previewCommit: params.preview?.commit ?? null,
    previewSubject: params.preview?.subject ?? null,
    previewStartedAt: toDate(params.preview?.startedAt),
    previewIdleMinutes: params.preview?.idleMinutes ?? null,
    previewSeedStatus: params.preview?.seed?.status ?? null,
    previewSeedNote: params.preview?.seed?.note ?? null,
    // 計画レビューの実体は tmux にあり、ここは毎巡の表示用の写し。前回値を残すと終了後も
    // 「計画レビュー中」が出続けるため、未申告・空配列とも毎回置き換える。
    planReviewSessions:
      params.planReviewSessions === null ? null : JSON.stringify(params.planReviewSessions),
    lastSeenAt: now,
  };

  const host = await db.dispatchHost.upsert({
    where: { name: params.hostName },
    create: { name: params.hostName, ...values },
    update: values,
  });
  return toHostView(host, now);
}
