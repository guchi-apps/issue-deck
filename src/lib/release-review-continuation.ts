/**
 * 全体レビューが1回の起動の実行予算（`MAX_BATCHES_PER_RUN`）で終わらなかったときに、続きを自動で積む判定（#5702）。
 *
 * ランナーは残りのバッチを実行したホストの作業ディレクトリへ保存し、同じ対象の再実行がそこから続ける。
 * 以前は人が画面から再実行するまで「残りNバッチ」のまま止まっていた。**続きは報告したホストにだけ積む**
 * （別ホストでは保存済みのバッチを読めず、最初から確認し直して残りが減らない）。進捗の無い反復を止めるため、
 * 直前の続きより残りが減ったときだけ・上限回数までに限る。
 */

/** 続きを積める回数の上限。8バッチ×10回で、通常の候補はこれに当たらない */
export const RELEASE_REVIEW_CONTINUATION_LIMIT = 10;

/** 記録の`findings.continuation`。自動で積んだ続きの回数と、積んだ時点の残りバッチ数 */
export type ReviewContinuation = {
  count: number;
  pendingBatches: number;
  host: string;
  requestedAt: string;
};

export function readContinuation(findings: unknown): ReviewContinuation | null {
  const raw =
    typeof findings === "object" && findings !== null && !Array.isArray(findings)
      ? (findings as Record<string, unknown>).continuation
      : null;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (
    !Number.isInteger(r.count) ||
    !Number.isInteger(r.pendingBatches) ||
    typeof r.host !== "string" ||
    typeof r.requestedAt !== "string"
  ) {
    return null;
  }
  return {
    count: r.count as number,
    pendingBatches: r.pendingBatches as number,
    host: r.host,
    requestedAt: r.requestedAt,
  };
}

/**
 * 記録の`findings.autoRerun`。実行障害の自動再実行（#5311）を、この対象ですでに使ったことを表す（#5707）。
 *
 * 以前は同じ対象のレビュージョブの件数（1件以下なら再実行できる）で数えていたが、残りバッチの続き（#5702）も
 * 同じ対象のジョブとして積まれるため、続きを1回でも積んだ大きい候補では一時的な失敗が自動で再実行されなかった。
 * 続き・自動再評価と同じく自動の積み直しでは持ち越し、人の再実行で消える（人が始め直した系列は改めて1回やり直せる）
 */
export type ReviewAutoRerun = { requestedAt: string };

export function readReviewAutoRerun(findings: unknown): ReviewAutoRerun | null {
  const raw =
    typeof findings === "object" && findings !== null && !Array.isArray(findings)
      ? (findings as Record<string, unknown>).autoRerun
      : null;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const requestedAt = (raw as Record<string, unknown>).requestedAt;
  return typeof requestedAt === "string" ? { requestedAt } : null;
}

/**
 * 同じ対象のレビュージョブの件数の安全上限（#5707）。自動再実行の可否は`autoRerun`の印で決めるが、印が何かの経路で
 * 失われても再実行が繰り返されないよう、最初の実行・続きの上限・自動再実行1回を足した件数を超えたら積まない
 */
export const RELEASE_REVIEW_JOB_SAFETY_LIMIT = 1 + RELEASE_REVIEW_CONTINUATION_LIMIT + 1;

/** 実行障害の自動再実行（#5311）をまだ使えるか。`jobCount`は同じ対象のレビュージョブの件数（読めなければnull） */
export function isReviewAutoRerunAvailable(input: { findings: unknown; jobCount: number | null }): boolean {
  if (input.jobCount === null || input.jobCount > RELEASE_REVIEW_JOB_SAFETY_LIMIT) return false;
  return readReviewAutoRerun(input.findings) === null;
}

export type ContinuationDecision =
  | { continue: true; marker: ReviewContinuation }
  | { continue: false; reason: "complete" | "no_progress" | "limit" | "no_host" };

/**
 * 成功した報告の確認範囲から、続きを積むかを決める。`previous`は直前の記録が持っていた続きの印
 * （人の再実行で消えるので、人が始めた系列は1回目から数え直す）
 */
export function decideReleaseReviewContinuation(input: {
  coverage: { pendingBatches: number; rerunBatches?: number } | null;
  previous: ReviewContinuation | null;
  host: string | null;
  now: Date;
}): ContinuationDecision {
  const { coverage, previous, host, now } = input;
  if (!coverage || coverage.pendingBatches <= 0) return { continue: false, reason: "complete" };
  if (!host) return { continue: false, reason: "no_host" };
  // 今回1バッチも確認していない、または直前の続きから残りが減っていない（別ホストで最初からやり直した等）
  if ((coverage.rerunBatches ?? 0) <= 0) return { continue: false, reason: "no_progress" };
  if (previous && coverage.pendingBatches >= previous.pendingBatches) return { continue: false, reason: "no_progress" };
  const count = (previous?.count ?? 0) + 1;
  if (count > RELEASE_REVIEW_CONTINUATION_LIMIT) return { continue: false, reason: "limit" };
  return {
    continue: true,
    marker: { count, pendingBatches: coverage.pendingBatches, host, requestedAt: now.toISOString() },
  };
}
