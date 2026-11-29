import { db } from "@/lib/db";
import type { ReleaseVerificationTarget } from "@/lib/release-verification";

/**
 * 対象が今も現在の候補か。**GitHub APIは呼ばずDBだけで決める**（報告の経路は利用者の権限を持たない）。
 * 統合検証の完了後の開始（#4763・`release-review-start.ts`）と、残りバッチの続きの自動投入（#5702・#5706）も同じ判定を使う。
 * - 同じPRに、より新しく依頼された別のSHAの記録があれば古い対象（候補の更新・mainの前進・バンプ後へ移った）
 * - 新方式の候補（`ReleaseCandidate`）に属するなら、候補が進行中（取消・完了していない）であること
 */
export async function isCurrentReleaseReviewTarget(target: ReleaseVerificationTarget): Promise<boolean> {
  const own = await db.releaseVerification.findFirst({
    where: { ...target, kind: "ai_review" },
    select: { createdAt: true },
  });
  if (!own) return false;
  const newer = await db.releaseVerification.findFirst({
    where: {
      repoFullName: target.repoFullName,
      prNumber: target.prNumber,
      kind: "ai_review",
      createdAt: { gt: own.createdAt },
      OR: [{ baseSha: { not: target.baseSha } }, { headSha: { not: target.headSha } }],
    },
    select: { id: true },
  });
  if (newer) return false;
  const revision = await db.releaseCandidateRevision.findFirst({
    where: { prNumber: target.prNumber, candidate: { repositoryFullName: target.repoFullName } },
    orderBy: { createdAt: "desc" },
    select: { candidate: { select: { activeKey: true } } },
  });
  // 旧方式（候補の記録を持たないリリースPR）は、上の「より新しい対象が無い」だけで判断する
  return revision === null || revision.candidate.activeKey !== null;
}
