import { Prisma } from "@prisma/client";

import { db } from "@/lib/db";
import { deriveInheritedRecords, parseInheritanceEvidence, type FinalizeStatus } from "@/lib/release-finalize";
import type { ReleaseVerificationDetailRow } from "@/lib/release-verification-summary";
import {
  RELEASE_VERIFICATION_KINDS,
  type ReleaseVerificationKind,
  type ReleaseVerificationRecord,
  type ReleaseVerificationState,
  parseReleaseVerificationKind,
  parseReleaseVerificationState,
} from "@/lib/release-merge-gate";

/**
 * 固定リリース（#4212）の検証記録の読み書き。判定そのものは`release-merge-gate.ts`の純粋関数。
 *
 * 対象キーはリポジトリ・PR番号・baseSha・headSha・種別。**SHAが変われば別の行になる**ので、
 * 作り直し・main更新のあとに古い行を書き換えて新しい対象へ流用することは起きない。
 */
export type ReleaseVerificationTarget = {
  repoFullName: string;
  prNumber: number;
  baseSha: string;
  headSha: string;
};

/** 依頼を受けたとき、種別ごとの行を`waiting`で作る（冪等。既にある行は触らない） */
export async function registerReleaseVerification(
  target: ReleaseVerificationTarget,
  /** 依頼する種別。公開準備（#4496）では、引き継がなかった種別だけを再実行する */
  kinds: readonly ReleaseVerificationKind[] = RELEASE_VERIFICATION_KINDS,
): Promise<{ created: ReleaseVerificationKind[] }> {
  const created: ReleaseVerificationKind[] = [];
  for (const kind of kinds) {
    const where = { ...target, kind };
    const existing = await db.releaseVerification.findFirst({ where, select: { id: true } });
    if (existing) continue;
    try {
      await db.releaseVerification.create({ data: { ...where, state: "waiting" } });
      created.push(kind);
    } catch (error) {
      // 同じ対象への同時依頼は一意制約が止める。重複起動ではなく既存行を使う
      if ((error as { code?: string }).code !== "P2002") throw error;
    }
  }
  return { created };
}

/**
 * 統合検証の再開（#5020）で、前回の結果を消して`waiting`へ戻す。画面の再開は**ジョブを積めたあとにだけ呼ぶ**
 * （積めなかったときに前回の証跡だけが失われないように）。自動のやり直し（`retryReleaseVerifyJob`）は元の失敗を
 * 未保存で持ち、積めなければ記録し直すので、積む前に呼ぶ（#5809）。対象の行が無ければ何もしない
 */
export async function resetIntegrationVerification(target: ReleaseVerificationTarget): Promise<void> {
  await db.releaseVerification.updateMany({
    where: { ...target, kind: "integration" },
    data: {
      state: "waiting",
      agent: null,
      summary: null,
      findings: Prisma.DbNull,
      unverifiedScope: null,
      evidenceUrl: null,
      message: null,
    },
  });
}

export type ReleaseVerificationResult = {
  kind: ReleaseVerificationKind;
  state: ReleaseVerificationState;
  agent?: string | null;
  summary?: string | null;
  findings?: unknown;
  unverifiedScope?: string | null;
  evidenceUrl?: string | null;
  message?: string | null;
};

/** 結果を記録する。**行の無い対象には書かない**（依頼を経ていない結果を受け付けない） */
export async function recordReleaseVerificationResult(
  target: ReleaseVerificationTarget,
  result: ReleaseVerificationResult,
): Promise<boolean> {
  const { kind, findings, ...rest } = result;
  const updated = await db.releaseVerification.updateMany({
    where: { ...target, kind },
    data: { ...rest, ...(findings === undefined ? {} : { findings: findings as object }) },
  });
  return updated.count > 0;
}

/** PRの検証記録を、SHAを問わず全部返す（古い行は`viewReleaseVerifications`が無効にする） */
export async function listReleaseVerificationRecords(
  repoFullName: string,
  prNumber: number,
): Promise<ReleaseVerificationRecord[]> {
  const rows = await db.releaseVerification.findMany({
    where: { repoFullName, prNumber },
    orderBy: { updatedAt: "desc" },
  });
  const records = rows.flatMap((row) => {
    const kind = parseReleaseVerificationKind(row.kind);
    const state = parseReleaseVerificationState(row.state);
    if (!kind || !state) return [];
    return [{ kind, state, baseSha: row.baseSha, headSha: row.headSha, unverifiedScope: row.unverifiedScope }];
  });
  return [...records, ...(await loadInheritedRecords(repoFullName, prNumber, records))];
}

/**
 * 公開準備（#4496）で、バンプ前の合格をバンプ後のheadへ引き継いだ検証の**派生記録**。DBの検証行は書き換えず、
 * 引継ぎの証跡（元のSHA・差分・条件）が残っていて元の結果が今も合格のときだけ、バンプ後の対象に対する記録として足す。
 * バンプ後のSHAで実行した結果とは区別できるよう`inheritedFromHeadSha`を持つ
 */
export async function loadInheritedRecords<R extends ReleaseVerificationRecord>(
  repoFullName: string,
  prNumber: number,
  originals: readonly R[],
): Promise<(R & { inheritedFromHeadSha: string })[]> {
  const finalizations = await db.releaseCandidateFinalization.findMany({
    // 引継ぎの判定は適用した時点の事実で、その後に最終検証が失敗して修正工程へ戻っても変わらない
    where: { repositoryFullName: repoFullName, prNumber, finalHeadSha: { not: null } },
    select: { status: true, handoffEvidence: true },
  });
  return finalizations.flatMap((f) =>
    deriveInheritedRecords({ finalization: { status: f.status as FinalizeStatus, evidence: parseInheritanceEvidence(f.handoffEvidence) }, originals }),
  );
}

/** 画面向けに、要約・指摘・担当を含む行を返す（#4238）。古いSHAの行も含め、判定側が無効にする */
export async function listReleaseVerificationDetails(
  repoFullName: string,
  prNumber: number,
): Promise<ReleaseVerificationDetailRow[]> {
  const rows = await db.releaseVerification.findMany({
    where: { repoFullName, prNumber },
    orderBy: { updatedAt: "desc" },
  });
  const details = rows.flatMap((row) => {
    const kind = parseReleaseVerificationKind(row.kind);
    const state = parseReleaseVerificationState(row.state);
    if (!kind || !state) return [];
    return [
      {
        kind,
        state,
        baseSha: row.baseSha,
        headSha: row.headSha,
        agent: row.agent,
        summary: row.summary,
        findings: row.findings,
        unverifiedScope: row.unverifiedScope,
        evidenceUrl: row.evidenceUrl,
        message: row.message,
        updatedAt: row.updatedAt,
      },
    ];
  });
  // 引継ぎは元の結果を複写し、画面に引継ぎであることと元のheadが読めるよう理由を添える
  const inherited = (await loadInheritedRecords(repoFullName, prNumber, details)).map((row) => ({
    ...row,
    message: `版番号更新前（${row.inheritedFromHeadSha.slice(0, 7)}）の合格を引き継いでいます。版番号更新後の内容で実行した結果ではありません`,
  }));
  return [...details, ...inherited];
}