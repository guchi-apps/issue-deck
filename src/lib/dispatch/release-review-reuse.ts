import { Prisma } from "@prisma/client";

import { db } from "@/lib/db";
import { buildReleaseReviewActiveKey } from "@/lib/dispatch/release-review-jobs";
import { resolveReleaseReviewAssignee } from "@/lib/release-review-assignee";
import { loadReleaseReviewContext } from "@/lib/release-review-context-load";
import {
  buildReusedFindings,
  decideReleaseReviewReuse,
  reusedMessage,
  type ReuseCandidate,
} from "@/lib/release-review-reuse";
import type { ReleaseVerificationTarget } from "@/lib/release-verification";

/**
 * 同じリポジトリ・base・headで別PRが完了済みの全体レビューを、AIを呼ばずに引き継ぐ（#5956）。判定は純関数
 * `decideReleaseReviewReuse`が持ち、ここは記録を読み書きするだけ。
 *
 * 呼ぶのは自動で全体レビューを積む入口（`requestReleaseReviewAfterIntegration`）だけ。画面の再実行・自動の再評価・
 * 実行障害の自動再実行は、その対象で確かめ直すこと自体が目的なので引き継がない。
 *
 * 引き継げなかったときは、同じbase・headの別PRの記録があった場合に限り理由を`findings.reuseSkipped`へ残し、
 * 結果の記録まで持ち越す（なぜ重複して実行したのかを後から読めるように）。
 */

/** 同じbase・headの別PRの記録を何件まで見るか。同じheadのPRは実際には2本程度 */
const MAX_CANDIDATES = 5;

export type ReleaseReviewReuseOutcome =
  | { reused: true; sourcePrNumber: number }
  | { reused: false };

async function decisionCount(target: ReleaseVerificationTarget): Promise<number | null> {
  try {
    const context = await loadReleaseReviewContext(target);
    return context.decisions.length;
  } catch {
    return null;
  }
}

export async function reuseCompletedReleaseReview(
  target: ReleaseVerificationTarget,
  /** 引き継ぎ先の統合検証の状態。記録が無ければnull */
  { integrationState }: { integrationState: string | null },
): Promise<ReleaseReviewReuseOutcome> {
  const rows = await db.releaseVerification.findMany({
    where: {
      repoFullName: target.repoFullName,
      baseSha: target.baseSha,
      headSha: target.headSha,
      kind: "ai_review",
      prNumber: { not: target.prNumber },
    },
    orderBy: { updatedAt: "desc" },
    take: MAX_CANDIDATES,
  });
  if (rows.length === 0) return { reused: false };

  // 引き継ぎ先は、まだ結果の無い記録だけ。この対象のジョブが動いていれば、その実行が結果を報告する
  const own = await db.releaseVerification.findFirst({
    where: { ...target, kind: "ai_review" },
    select: { state: true, findings: true, updatedAt: true },
  });
  if (!own || own.state !== "waiting") return { reused: false };
  if (await db.dispatchJob.findFirst({ where: { activeKey: buildReleaseReviewActiveKey(target) }, select: { id: true } })) {
    return { reused: false };
  }

  const setting = await db.appSetting.findUnique({
    where: { id: 1 },
    select: {
      appAiModelReasoning: true,
      aiExecutionProvider: true,
      releaseReviewAgent: true,
      releaseReviewClaudeModel: true,
      releaseReviewCodexModel: true,
    },
  });
  const assignee = resolveReleaseReviewAssignee(setting);
  const targetContext = await loadReleaseReviewContext(target).catch(() => null);

  const candidates: ReuseCandidate[] = [];
  for (const row of rows) {
    const finished = row.state === "passed" || row.state === "needs_check";
    candidates.push({
      prNumber: row.prNumber,
      state: row.state,
      agent: row.agent,
      findings: row.findings,
      unverifiedScope: row.unverifiedScope,
      // 判断の件数は、引き継ぎ候補になりうる記録だけ読む
      decisionCount: finished ? await decisionCount({ ...target, prNumber: row.prNumber }) : null,
    });
  }
  const decision = decideReleaseReviewReuse({
    assignee,
    // 文脈を読めないときは、判断ありとみなして引き継がない側へ倒す
    target: {
      ...(targetContext
        ? { mode: targetContext.mode, decisionCount: targetContext.decisions.length }
        : { mode: "initial" as const, decisionCount: 1 }),
      integrationState,
    },
    candidates,
  });

  if (decision.action === "run") {
    if (decision.skipped) await writeSkipped(target, own, decision.skipped);
    return { reused: false };
  }

  const source = rows.find((row) => row.prNumber === decision.source.prNumber)!;
  // 状態と更新時刻を条件にして書く。判定の間に結果が届いた・別の経路が書き換えた記録は上書きしない
  const updated = await db.releaseVerification.updateMany({
    where: { ...target, kind: "ai_review", state: "waiting", updatedAt: own.updatedAt },
    data: {
      state: source.state,
      agent: source.agent,
      summary: source.summary,
      findings: buildReusedFindings({ source, targetFindings: own.findings }) as Prisma.InputJsonObject,
      unverifiedScope: source.unverifiedScope,
      evidenceUrl: source.evidenceUrl,
      message: reusedMessage(source.prNumber, source.message),
    },
  });
  if (updated.count === 0) return { reused: false };
  console.info(
    `[release-review-reuse] ${target.repoFullName}#${target.prNumber}@${target.headSha.slice(0, 7)}: PR #${source.prNumber}の結果を引き継ぎました`,
  );
  return { reused: true, sourcePrNumber: source.prNumber };
}

/** 引き継がなかった理由を、まだ結果の無い記録へ残す。同じ理由が既にあれば書かない */
async function writeSkipped(
  target: ReleaseVerificationTarget,
  own: { findings: unknown; updatedAt: Date },
  skipped: { prNumber: number; reason: string },
): Promise<void> {
  const current =
    typeof own.findings === "object" && own.findings !== null && !Array.isArray(own.findings)
      ? { ...(own.findings as Record<string, unknown>) }
      : {};
  const existing = current.reuseSkipped as { prNumber?: unknown; reason?: unknown } | undefined;
  if (existing?.prNumber === skipped.prNumber && existing?.reason === skipped.reason) return;
  current.reuseSkipped = skipped;
  await db.releaseVerification.updateMany({
    where: { ...target, kind: "ai_review", state: "waiting", updatedAt: own.updatedAt },
    data: { findings: current as Prisma.InputJsonObject },
  });
}
