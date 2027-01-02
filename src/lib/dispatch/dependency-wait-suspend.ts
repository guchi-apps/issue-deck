/**
 * 依存待ちの間、セッションを閉じて枠とメモリを空ける（#6690）。
 *
 * **閉じてよいかの最後の判断はpollerが持つ**（入力欄の未送信文字はホストの画面でしか分からない）。
 * ここは候補を挙げ、閉じる直前の「席取り」と後始末を記録する。`suspendedAt`が「仕組みが閉じた」
 * 印で、自動の起こし直しはこの印がある待ちだけに限る（利用者が終了させたセッションは起こさない）。
 */

import type { SessionDependencyWait } from "@prisma/client";

import { db } from "@/lib/db";
import { findDispatchSessionForIssue, markDispatchSessionEnded } from "@/lib/dispatch/sessions";

/** 登録（と直近の起動・応答）からこの時間が経ったら閉じる */
export const DEPENDENCY_WAIT_SUSPEND_AFTER_MS = 10 * 60 * 1000;

/** 閉じてよい待ちの状態。条件が成立して再開へ進んだ行は閉じない */
const SUSPENDABLE_STATUSES = ["WAITING", "NEEDS_CONFIRM"];

export type SuspendCandidate = { id: string; repository: string; issue: number; session: string };

type LaunchRecord = { kind: string; claudeModel: string | null; effort: string | null };

/** このIssueのセッションを最後に起こしたジョブ（同じモデルで起こし直すためと、対象外の判定に使う） */
async function findLastLaunch(repositoryFullName: string, issueNumber: number): Promise<LaunchRecord | null> {
  return db.dispatchJob.findFirst({
    where: { repositoryFullName, issueNumber, kind: { in: ["LAUNCH", "MANUAL_STEP_SESSION"] } },
    orderBy: { createdAt: "desc" },
    select: { kind: true, claudeModel: true, effort: true },
  });
}

/**
 * 閉じても会話を引き継いで起こせるセッションか。満たさなければ`null`。
 *
 * Codexは入力欄を確かめる手段が無く、DeepSeekは過去の会話を再開せず（#6289）、手作業セッションは
 * 起動の入口が別なので、いずれも閉じない。
 */
async function findSuspendTarget(row: SessionDependencyWait, hostName: string, now: Date) {
  if (row.suspendedAt || !SUSPENDABLE_STATUSES.includes(row.status)) return null;
  const threshold = now.getTime() - DEPENDENCY_WAIT_SUSPEND_AFTER_MS;
  if (row.registeredAt.getTime() > threshold) return null;
  const session = await findDispatchSessionForIssue({
    repositoryFullName: row.repositoryFullName,
    issueNumber: row.issueNumber,
  });
  if (!session || session.state !== "ALIVE" || session.host !== hostName) return null;
  if (session.codexThreadKnown != null) return null;
  // 閉じた後に人が起こし直したセッションや、応答したばかりのセッションは少し待つ
  if (Date.parse(session.firstSeenAt) > threshold) return null;
  if (session.activity === "RESPONDED" && session.activityAt && Date.parse(session.activityAt) > threshold) {
    return null;
  }
  const launch = await findLastLaunch(row.repositoryFullName, row.issueNumber);
  if (launch?.kind === "MANUAL_STEP_SESSION" || launch?.claudeModel?.startsWith("deepseek")) return null;
  return { session, claudeModel: launch?.claudeModel ?? null, effort: launch?.effort ?? null };
}

/**
 * pollerの巡回へ返す一覧。`suspend`は閉じる候補、`keep`はこのホストで仕組みが閉じたままのセッション
 * （worktreeの掃除から外す）。
 */
export async function listDependencyWaitSessionsForHost(
  hostName: string,
  now: Date = new Date(),
): Promise<{ suspend: SuspendCandidate[]; keep: string[] }> {
  const rows = await db.sessionDependencyWait.findMany({ where: { activeKey: { not: null } } });
  const suspend: SuspendCandidate[] = [];
  const keep: string[] = [];
  for (const row of rows) {
    if (row.suspendedAt) {
      if (row.suspendedHost === hostName) keep.push(tmuxSessionNameFor(row.repositoryFullName, row.issueNumber));
      continue;
    }
    const target = await findSuspendTarget(row, hostName, now);
    if (!target) continue;
    suspend.push({
      id: row.id,
      repository: row.repositoryFullName,
      issue: row.issueNumber,
      session: target.session.tmuxSessionName,
    });
  }
  return { suspend, keep };
}

/** pollerの`expected_session_name`と同じ規約（`<リポジトリ名>-issue-<番号>`） */
export function tmuxSessionNameFor(repositoryFullName: string, issueNumber: number): string {
  const repo = repositoryFullName.slice(repositoryFullName.indexOf("/") + 1);
  return `${repo.replace(/[^A-Za-z0-9_-]/g, "-")}-issue-${issueNumber}`;
}

export type SuspendPhase = "claim" | "done" | "release";

/**
 * pollerが閉じる前後に呼ぶ。`claim`は条件を確かめ直して印を付け、`release`は閉じられなかったときに
 * 印を外す（外さないと、あとで利用者が終了させたセッションまで起こしてしまう）。`done`は一括報告を
 * 待たずにセッションを終了扱いにする。
 */
export async function reportDependencyWaitSuspend(params: {
  id: string;
  hostName: string;
  tmuxSessionName: string;
  phase: SuspendPhase;
  now?: Date;
}): Promise<{ ok: boolean }> {
  const now = params.now ?? new Date();
  const row = await db.sessionDependencyWait.findUnique({ where: { id: params.id } });
  if (!row) return { ok: false };

  if (params.phase === "claim") {
    const target = await findSuspendTarget(row, params.hostName, now);
    if (!target || target.session.tmuxSessionName !== params.tmuxSessionName) return { ok: false };
    const claimed = await db.sessionDependencyWait.updateMany({
      where: { id: row.id, status: row.status, activeKey: row.activeKey, suspendedAt: null },
      data: { suspendedAt: now, suspendedHost: params.hostName, suspendedClaudeModel: target.claudeModel, suspendedEffort: target.effort },
    });
    return { ok: claimed.count === 1 };
  }

  if (row.suspendedHost !== params.hostName) return { ok: false };
  if (params.phase === "release") {
    await db.sessionDependencyWait.updateMany({
      where: { id: row.id },
      data: { suspendedAt: null, suspendedHost: null, suspendedClaudeModel: null, suspendedEffort: null },
    });
    return { ok: true };
  }
  // 終了扱いにできるのは、この待ちのIssueのセッションだけ
  if (params.tmuxSessionName !== tmuxSessionNameFor(row.repositoryFullName, row.issueNumber)) return { ok: false };
  await markDispatchSessionEnded({ hostName: params.hostName, tmuxSessionName: params.tmuxSessionName, now });
  return { ok: true };
}
