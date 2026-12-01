import type { Prisma } from "@prisma/client";

import { db } from "@/lib/db";

/**
 * 全自動の巡回が副作用（公開承認・完了系列・指摘の判断）を確定してよいかの条件。
 *
 * 巡回は候補を読んでから副作用を起こすまでに時間があり、その間に利用者が停止できる。判断時点の読み取りでは
 * 防げないので、**確定と同じトランザクションで候補行を条件付き更新する**。停止（`autoPublishStoppedAt`の記録）と
 * 同じ行を取り合うため、停止が先なら確定は0件になり、確定が先なら停止はその後に走って確定した承認・系列を取り消せる。
 * 開始時刻まで一致させるので、停止して再開した後に、停止前の判断が実行されることもない
 */
export type AutopilotGuard = {
  candidateId: string;
  userId: string;
  startedAt: Date | null;
  /** 自動で再開した時刻（#5784）。再開をまたいだ古い判断を通さない */
  resumedAt?: Date | null;
};

export function autopilotGuardWhere(guard: AutopilotGuard) {
  return {
    autoPublishUserId: guard.userId,
    autoPublishStartedAt: guard.startedAt,
    ...(guard.resumedAt === undefined ? {} : { autoPublishResumedAt: guard.resumedAt }),
    autoPublishStoppedAt: null,
  };
}

/** **トランザクションの最初に呼ぶ。** 候補行を確保し、停止・再開されていればfalse */
export async function holdAutopilotGuard(tx: Pick<Prisma.TransactionClient, "releaseCandidate">, guard: AutopilotGuard): Promise<boolean> {
  const held = await tx.releaseCandidate.updateMany({
    where: { id: guard.candidateId, ...autopilotGuardWhere(guard) },
    data: { autoPublishStoppedAt: null },
  });
  return held.count === 1;
}

/** 取り消せない外部操作（Issueの起票など）の直前の確認。DBの確定には`holdAutopilotGuard`を使う */
export async function isAutopilotLive(guard: AutopilotGuard): Promise<boolean> {
  const row = await db.releaseCandidate.findFirst({ where: { id: guard.candidateId, ...autopilotGuardWhere(guard) }, select: { id: true } });
  return row !== null;
}
