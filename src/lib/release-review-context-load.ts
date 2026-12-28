import { db } from "@/lib/db";
import type { ReleaseReviewCheckStatus } from "@/lib/release-review-checklist";
import {
  buildReviewPromptContext,
  type PreviousReviewRecord,
  type ReleaseReviewPromptContext,
} from "@/lib/release-review-context";
import { reviewFindingId } from "@/lib/release-review-result";
import type { ReleaseVerificationTarget } from "@/lib/release-verification";

/**
 * 全体レビューの再レビュー文脈をDBから組み立てる（#4559）。ランナー向けのAPIと、結果の記録時の
 * 正規化の両方が使う。**記録時はランナーの申告ではなく、ここで取り直した値で引き継ぎの可否を決める**。
 */

const FINISHED_STATES = ["passed", "needs_check", "failed"];

function str(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

function readPrevious(row: {
  prNumber: number;
  baseSha: string;
  headSha: string;
  state: string;
  findings: unknown;
  unverifiedScope: string | null;
}): PreviousReviewRecord {
  const detail = (typeof row.findings === "object" && row.findings !== null ? row.findings : {}) as Record<string, unknown>;
  const review = (typeof detail.review === "object" && detail.review !== null ? detail.review : {}) as Record<string, unknown>;
  const checkStatuses: Record<string, ReleaseReviewCheckStatus> = {};
  for (const c of Array.isArray(review.checks) ? review.checks : []) {
    const rec = c as Record<string, unknown>;
    if (typeof rec?.id === "string" && (rec.status === "confirmed" || rec.status === "not_applicable" || rec.status === "unconfirmed")) {
      checkStatuses[rec.id] = rec.status;
    }
  }
  const findings = (Array.isArray(detail.findings) ? detail.findings : []).flatMap((f) => {
    const rec = f as Record<string, unknown>;
    const title = str(rec?.title);
    if (!title) return [];
    const file = str(rec.file);
    const line = typeof rec.line === "number" ? rec.line : null;
    return [
      {
        id: str(rec.id) ?? reviewFindingId({ title, file, line }),
        title,
        file,
        line,
        detail: str(rec.detail) ?? "",
        occurrences: typeof rec.occurrences === "number" && rec.occurrences > 0 ? rec.occurrences : 1,
      },
    ];
  });
  return {
    prNumber: row.prNumber,
    baseSha: row.baseSha,
    headSha: row.headSha,
    state: row.state,
    checklistVersion: typeof review.checklistVersion === "number" ? review.checklistVersion : null,
    checkStatuses,
    findings,
    unverifiedScope: row.unverifiedScope,
  };
}

export async function loadReleaseReviewContext(target: ReleaseVerificationTarget): Promise<ReleaseReviewPromptContext> {
  const rows = await db.releaseVerification.findMany({
    where: {
      repoFullName: target.repoFullName,
      kind: "ai_review",
      prNumber: target.prNumber,
      state: { in: FINISHED_STATES },
      headSha: { not: target.headSha },
    },
    orderBy: { updatedAt: "desc" },
    take: 1,
  });
  const previous = rows[0] ? readPrevious(rows[0]) : null;

  return buildReviewPromptContext({
    current: target,
    previous,
    publicationFixed:
      previous !== null &&
      (await db.publicationFix.count({
        where: {
          status: "applied",
          publication: { repositoryFullName: target.repoFullName, pullRequestNumber: target.prNumber },
        },
      })) > 0,
  });
}
