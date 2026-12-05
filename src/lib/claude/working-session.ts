import { db } from "@/lib/db";

/** pollerは60秒ごとに報告する。数回ぶん途切れた行は、今の様子として扱わない */
const REPORT_FRESH_MS = 3 * 60_000;

/** 作業の記録（フック・ツール実行）がこれより古いセッションは、止まっているとみなす */
const WORK_RECENT_MS = 10 * 60_000;

export type WorkingSessionRow = {
  activity: "WAITING_INPUT" | "WORKING" | "RESPONDED" | "NOT_STARTED" | null;
  activityAt: Date | null;
  stepSeenAt: Date | null;
};

/**
 * そのセッションがいまClaudeの枠を使っているとみなせるか（#5927）。
 *
 * 誤って真にすると5時間枠を始めてしまうため、**直近の作業の記録があるものだけ**にする。
 * 走っているかの見分けは`isSessionBusy`と同じで、`RESPONDED`は後からツールが走っていれば作業中。
 */
export function isRecentlyWorking(row: WorkingSessionRow, nowMs: number): boolean {
  if (row.activity === "WAITING_INPUT" || row.activity === "NOT_STARTED") return false;
  const activityAt = row.activityAt?.getTime() ?? null;
  const stepSeenAt = row.stepSeenAt?.getTime() ?? null;
  if (row.activity === "RESPONDED" && (stepSeenAt === null || (activityAt !== null && stepSeenAt < activityAt))) {
    return false;
  }
  const latest = Math.max(activityAt ?? 0, stepSeenAt ?? 0);
  return latest >= nowMs - WORK_RECENT_MS;
}

/** 作業中のClaude Codeのセッションがあるか。Codex（`codexThreadKnown`がnullでない行）は数えない */
export async function hasWorkingClaudeSession(nowMs: number): Promise<boolean> {
  const rows = await db.dispatchSession.findMany({
    where: {
      state: "ALIVE",
      codexThreadKnown: null,
      lastReportedAt: { gte: new Date(nowMs - REPORT_FRESH_MS) },
    },
    select: { activity: true, activityAt: true, stepSeenAt: true },
  });
  return rows.some((row) => isRecentlyWorking(row, nowMs));
}
