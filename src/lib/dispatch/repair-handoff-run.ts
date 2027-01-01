/**
 * 自動修正の失敗を、Issueのセッションへ引き継ぐ（#6691）。
 *
 * 呼び出し元は3つ: DeskMiniのCodexレビュー修正（`/api/dispatch/report`・期限切れ）と、
 * GitHub ActionsのCI修正・レビュー修正（`/api/pull-requests/repair-handoff`）。
 *
 * - 動いているセッションには固定の1行を送る。終了していれば起こす
 * - **利用者が終了させたセッションは起こさない**（#6690と同じ区別）
 * - 引き継げないときだけ、同じHEADにつき1回知らせる
 */

import type { DispatchAgent } from "@/lib/dispatch/dispatch-job";
import { parseDispatchAgent, SESSION_LAUNCH_JOB_KINDS } from "@/lib/dispatch/dispatch-job";
import { parseCodexLocalModel, parseJobClaudeModel, parseGeminiModel, parseLaunchEffort } from "@/lib/app-settings";
import { addCheckUserWithReason } from "@/lib/dispatch/check-user-labels";
import { resolveInstallationToken } from "@/lib/dispatch/installation-token";
import { resolveIssueImplementationAgent } from "@/lib/dispatch/issue-session";
import { enqueueDispatchJob, enqueueSessionControlJob } from "@/lib/dispatch/jobs";
import {
  buildRepairHandoffComment,
  buildRepairHandoffNoticeComment,
  countHandedOffHeads,
  REPAIR_HANDOFF_ATTEMPT_WINDOW_MS,
  REPAIR_HANDOFF_INSTRUCTION,
  REPAIR_HANDOFF_MAX_ATTEMPTS,
  REPAIR_HANDOFF_MAX_PER_PULL_REQUEST,
  REPAIR_HANDOFF_RETRY_DELAY_MS,
  repairHandoffNoticeMarker,
  type RepairHandoffSource,
} from "@/lib/dispatch/repair-handoff";
import { fetchAllComments, trustedComment } from "@/lib/dispatch/review-fix-jobs";
import { pickLaunchHost } from "@/lib/dispatch/review-fix-session-request";
import type { DispatchSessionView } from "@/lib/dispatch/session-state";
import { findDispatchSessionForIssue } from "@/lib/dispatch/sessions";
import { db } from "@/lib/db";
import { addIssueLabels, createComment, fetchIssueStateOrThrow } from "@/lib/github/issues-api";
import { LOCAL_LABEL_NAME } from "@/lib/github/project-status-dispatch";
import { fetchPullRequest } from "@/lib/github/pull-requests-api";
import { parseRepositoryFullName } from "@/lib/local-session";

export type RepairHandoffInput = {
  repositoryFullName: string;
  pullRequestNumber: number;
  /** 失敗した時点のHEAD。進んでいれば引き継がない（新しいコミットのCI・レビューが改めて走る） */
  headSha: string;
  source: RepairHandoffSource;
  /** `buildRepairOutputExcerpt`・`normalizeRepairStep`を通した値 */
  step: string;
  output: string | null;
  runUrl: string | null;
};

/** `not-needed`はPR・Issueが閉じた等で、引き継ぎも通知も要らない */
export type RepairHandoffResult = "handed-off" | "notified" | "not-needed";

type Context = {
  owner: string;
  repo: string;
  token: string;
  issueNumber: number;
  comments: string[];
};

async function loadContext(input: RepairHandoffInput): Promise<Context | null> {
  const parsed = parseRepositoryFullName(input.repositoryFullName);
  if (!parsed) return null;
  const token = await resolveInstallationToken(input.repositoryFullName);
  if (!token) throw new Error(`${input.repositoryFullName}はIssueDeckに接続されていません`);
  const pr = await fetchPullRequest(parsed.owner, parsed.repo, input.pullRequestNumber, token);
  const branch = /^issue-(\d+)$/.exec(pr.head.ref);
  if (pr.state !== "open" || pr.merged || pr.head.sha !== input.headSha || !branch) return null;
  const issueNumber = Number(branch[1]);
  if ((await fetchIssueStateOrThrow(parsed.owner, parsed.repo, issueNumber, token)) !== "open") return null;
  const comments = await fetchAllComments(input.repositoryFullName, issueNumber, token);
  return { ...parsed, token, issueNumber, comments: comments.filter(trustedComment).map((c) => c.body) };
}

/** 引き継げないことを、同じHEADにつき1回だけ知らせる */
async function notify(input: RepairHandoffInput, context: Context, reason: string): Promise<void> {
  const marker = repairHandoffNoticeMarker(input.pullRequestNumber, input.headSha);
  if (context.comments.some((body) => body.includes(marker))) return;
  const { owner, repo, token, issueNumber } = context;
  await createComment(owner, repo, issueNumber, token, {
    body: buildRepairHandoffNoticeComment({ ...input, reason }),
  });
  await addCheckUserWithReason(owner, repo, issueNumber, token, "blocked");
}

async function findLastLaunch(repositoryFullName: string, issueNumber: number) {
  return db.dispatchJob.findFirst({
    where: { repositoryFullName, issueNumber, kind: { in: [...SESSION_LAUNCH_JOB_KINDS] } },
    orderBy: { createdAt: "desc" },
    select: { targetHost: true, agent: true, claudeModel: true, codexModel: true, geminiModel: true, effort: true, createdAt: true },
  });
}

/**
 * 利用者が終了させたセッションか（#6690）。画面の「セッション終了」か、仕組み（自動回収・依存待ちの
 * 一時停止）の記録が無いまま終わったもの（端末の`/exit`など）。**終了の記録が消えた後（24時間超）は
 * 区別できないので、画面からの終了の記録だけを見る。** 異常終了（`FAILED`）は利用者の操作ではない。
 */
async function isTerminatedByUser(
  repositoryFullName: string,
  issueNumber: number,
  session: DispatchSessionView | null,
  lastLaunchAt: Date | null,
): Promise<boolean> {
  const userKill = await db.dispatchJob.findFirst({
    where: {
      repositoryFullName,
      issueNumber,
      kind: "KILL",
      status: "SUCCEEDED",
      requestedByUserId: { not: null },
      ...(lastLaunchAt ? { createdAt: { gt: lastLaunchAt } } : {}),
    },
    select: { id: true },
  });
  if (userKill) return true;
  if (!session || session.state === "ALIVE" || session.state === "FAILED" || session.reapReason) return false;
  const suspended = await db.sessionDependencyWait.findFirst({
    where: { repositoryFullName, issueNumber, activeKey: { not: null }, suspendedAt: { not: null } },
    select: { id: true },
  });
  return !suspended;
}

/** 積んだジョブに目印を付ける。届かなかったときに、どの引き継ぎかを引けるようにする */
async function tagJob(jobId: string, input: RepairHandoffInput): Promise<void> {
  await db.dispatchJob.update({
    where: { id: jobId },
    data: {
      instruction: REPAIR_HANDOFF_INSTRUCTION,
      prNumber: input.pullRequestNumber,
      headSha: input.headSha,
    },
  });
}

/** 別の起動・指示がもう積まれている。そちらのセッションがコメントを読む */
const ALREADY_UNDERWAY: readonly string[] = ["already_queued", "launch_awaiting_session", "session_alive"];

/** 動いているセッションへ送るか、起こす。引き継げない理由を返す（`null`は引き継げた） */
async function deliver(input: RepairHandoffInput, context: Context): Promise<string | null> {
  const { repositoryFullName } = input;
  const { owner, repo, token, issueNumber } = context;
  const session = await findDispatchSessionForIssue({ repositoryFullName, issueNumber });

  if (session?.state === "ALIVE") {
    const result = await enqueueSessionControlJob({
      repositoryFullName,
      issueNumber,
      hostName: session.host,
      kind: "INSTRUCTION",
      instruction: REPAIR_HANDOFF_INSTRUCTION,
      // 届いたことを確かめてから、先に付いた確認待ちを外す（#2886と同じ扱い）
      recovery: true,
      requestedByUserId: null,
    });
    if (result.ok) await tagJob(result.job.id, input);
    else if (!ALREADY_UNDERWAY.includes(result.rejection)) return result.message;
    return null;
  }

  const lastLaunch = await findLastLaunch(repositoryFullName, issueNumber);
  if (await isTerminatedByUser(repositoryFullName, issueNumber, session, lastLaunch?.createdAt ?? null)) {
    return "実装セッションは利用者が終了させたため、起こしませんでした";
  }
  const hostName = session?.host ?? lastLaunch?.targetHost ?? (await pickLaunchHost(repositoryFullName));
  if (!hostName) return "セッションの起動先ホストを1台に決められませんでした";
  const agent: DispatchAgent | undefined = session
    ? resolveIssueImplementationAgent(session)
    : (parseDispatchAgent(lastLaunch?.agent) ?? undefined);
  const result = await enqueueDispatchJob({
    repositoryFullName,
    issueNumber,
    hostName,
    agent,
    claudeModel: parseJobClaudeModel(lastLaunch?.claudeModel),
    codexModel: agent === "codex" ? parseCodexLocalModel(lastLaunch?.codexModel) : null,
    geminiModel: agent === "gemini" ? parseGeminiModel(lastLaunch?.geminiModel) : null,
    effort: parseLaunchEffort(lastLaunch?.effort),
    requestedByUserId: null,
  });
  if (!result.ok) return ALREADY_UNDERWAY.includes(result.rejection) ? null : result.message;
  await tagJob(result.job.id, input);
  await addIssueLabels(owner, repo, issueNumber, token, [LOCAL_LABEL_NAME]).catch((error) =>
    console.error(`[repair-handoff] ${LOCAL_LABEL_NAME}を付けられませんでした ${repositoryFullName}#${issueNumber}:`, error),
  );
  return null;
}

export async function handOffRepairFailure(input: RepairHandoffInput): Promise<RepairHandoffResult> {
  const context = await loadContext(input);
  if (!context) return "not-needed";
  const heads = countHandedOffHeads(context.comments, input.pullRequestNumber);
  // 同じコミットの失敗は、引き継いだセッションがもう持っている
  if (heads.has(input.headSha)) return "handed-off";
  if (context.comments.some((b) => b.includes(repairHandoffNoticeMarker(input.pullRequestNumber, input.headSha)))) {
    return "notified";
  }
  if (heads.size >= REPAIR_HANDOFF_MAX_PER_PULL_REQUEST) {
    await notify(input, context, `このPRでは${heads.size}回引き継ぎましたが、まだ失敗しています`);
    return "notified";
  }
  // セッションが読むコメントを先に置く
  const { owner, repo, token, issueNumber } = context;
  await createComment(owner, repo, issueNumber, token, { body: buildRepairHandoffComment(input) });
  // 引き継ぎ済みの印は置いたので、送れなかったときはここで必ず知らせる
  const reason = await deliver(input, context).catch((error) => {
    console.error(`[repair-handoff] 送れませんでした ${input.repositoryFullName}#${issueNumber}:`, error);
    return "セッションへの送信処理が失敗しました";
  });
  if (reason === null) return "handed-off";
  await notify(input, context, reason);
  return "notified";
}

type HandoffJob = {
  repositoryFullName: string;
  issueNumber: number;
  kind: string;
  instruction: string | null;
  prNumber?: number | null;
  headSha?: string | null;
};

function inputFromJob(job: HandoffJob, step: string): RepairHandoffInput | null {
  if (job.instruction !== REPAIR_HANDOFF_INSTRUCTION || job.prNumber == null || !job.headSha) return null;
  return {
    repositoryFullName: job.repositoryFullName,
    pullRequestNumber: job.prNumber,
    headSha: job.headSha,
    // 通知の文面にだけ使う。ジョブは工程を持たない
    source: "review-fix",
    step,
    output: null,
    runUrl: null,
  };
}

async function countAttempts(job: HandoffJob, now: Date): Promise<number> {
  return db.dispatchJob.count({
    where: {
      repositoryFullName: job.repositoryFullName,
      issueNumber: job.issueNumber,
      instruction: REPAIR_HANDOFF_INSTRUCTION,
      headSha: job.headSha,
      createdAt: { gte: new Date(now.getTime() - REPAIR_HANDOFF_ATTEMPT_WINDOW_MS) },
    },
  });
}

/**
 * 引き継ぎのジョブが届かずに終わったときの後始末。見送り（作業中など）は巡回が送り直すので、
 * 回数を使い切るまで知らせない。
 */
export async function reportRepairHandoffJobFailure(
  job: HandoffJob,
  outcome: "failed" | "skipped" | "timeout",
  message: string | null,
  now: Date = new Date(),
): Promise<void> {
  const input = inputFromJob(job, "Issueのセッションへの引き継ぎ");
  if (!input) return;
  // 起動の見送りは、同じIssueのセッションがもう動いている場合
  if (job.kind !== "INSTRUCTION" && outcome === "skipped") return;
  try {
    if (outcome === "skipped" && (await countAttempts(job, now)) < REPAIR_HANDOFF_MAX_ATTEMPTS) return;
    const context = await loadContext(input);
    if (!context) return;
    await notify(input, context, `セッションへ渡せませんでした（${message ?? outcome}）`);
  } catch (error) {
    console.error(`[repair-handoff] 失敗を知らせられませんでした ${job.repositoryFullName}#${job.issueNumber}:`, error);
  }
}

/** これ以上送り直さない引き継ぎ。PR番号を外すと`inputFromJob`が拾わなくなる（回数の集計には残る） */
async function retireJob(jobId: string): Promise<void> {
  await db.dispatchJob.update({ where: { id: jobId }, data: { prNumber: null } });
}

/** 見送られた引き継ぎの指示を、間隔を空けて送り直す。pollerの巡回から呼ぶ */
export async function sweepRepairHandoffs(now: Date = new Date()): Promise<void> {
  const rows = await db.dispatchJob.findMany({
    where: {
      instruction: REPAIR_HANDOFF_INSTRUCTION,
      createdAt: { gte: new Date(now.getTime() - REPAIR_HANDOFF_ATTEMPT_WINDOW_MS) },
    },
    orderBy: { createdAt: "desc" },
  });
  const seen = new Set<string>();
  for (const job of rows) {
    const key = `${job.repositoryFullName}#${job.issueNumber}`;
    if (seen.has(key)) continue;
    seen.add(key);
    // Issueごとの最新が、見送られて一定時間経った指示のときだけ
    if (job.status !== "SKIPPED" || job.kind !== "INSTRUCTION" || !job.finishedAt) continue;
    if (now.getTime() - job.finishedAt.getTime() < REPAIR_HANDOFF_RETRY_DELAY_MS) continue;
    const input = inputFromJob(job, "Issueのセッションへの引き継ぎ");
    if (!input) continue;
    try {
      if ((await countAttempts(job, now)) >= REPAIR_HANDOFF_MAX_ATTEMPTS) continue;
      const context = await loadContext(input);
      // 引き継ぎが要らなくなった・人へ知らせて終わりにする行は、次の巡回で確認し直さない
      if (!context) {
        await retireJob(job.id);
        continue;
      }
      const reason = await deliver(input, context);
      if (reason !== null) {
        await notify(input, context, reason);
        await retireJob(job.id);
      }
    } catch (error) {
      console.error(`[repair-handoff] 送り直せませんでした ${key}:`, error);
    }
  }
}
