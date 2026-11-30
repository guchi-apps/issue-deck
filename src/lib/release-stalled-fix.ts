import { db } from "@/lib/db";
import { isReleaseFixActive, toReleaseCandidateFix } from "@/lib/release-fix-series";

/** 待っても進まない候補の修正（#5773）。進捗カードと工程（公開画面・PR一覧）が同じ判定を使う */
export type ReleaseStalledFix = { issueNumber: number; reason: string | null };

/** 動いている系列のうち、待っても進まないもの。実行環境の障害は回復すれば自動で再開するので数えない（#5773） */
export async function findStalledFix(
  repositoryFullName: string,
  rows: Parameters<typeof toReleaseCandidateFix>[0][],
): Promise<ReleaseStalledFix | null> {
  for (const row of rows) {
    if (!isReleaseFixActive(row.status)) continue;
    const fix = toReleaseCandidateFix(row);
    if (!fix?.stalled) continue;
    if (row.internalStopReason) {
      const session = await db.releaseFixInternalSession.findFirst({
        where: { repositoryFullName, issueNumber: row.issueNumber },
        select: { pauseKind: true },
      });
      if (session?.pauseKind === "environment") continue;
    }
    return { issueNumber: fix.issueNumber, reason: fix.reason };
  }
  return null;
}
