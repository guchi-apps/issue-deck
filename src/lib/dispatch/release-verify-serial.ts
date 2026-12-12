/**
 * 統合ビルド（`RELEASE_VERIFY`）を1台のホストで1本ずつにする（#6252）。
 *
 * 公開の点検は複数のリポジトリで同時に始まりうるが、統合ビルドの実行先は既定のホストへ集まりやすく
 * （`pickReleaseVerifyHost`）、`pnpm build`などが重なるとCPUを使い切る。制御系ジョブは同時実行の枠
 * （`dispatchConcurrency`）の外で払い出されるため、統合ビルドだけここで順番待ちにする。全体AIレビュー・
 * 自動修正はCPUが軽いので対象外。
 *
 * - 払い出し: 同じホストに実行中（`CLAIMED`／`RUNNING`）の統合ビルドがあれば払い出さない。無くても1回のclaimで
 *   払い出すのは1件まで（`selectControlCandidates`）。同じホストの同時claimで2件通った場合は、払い出し後に
 *   確かめて後から取った方を`QUEUED`へ戻す（`yieldIfNotFirstVerify`）
 * - 失効: 取りに来られない`QUEUED`は5分で`TIMEOUT`にするが、順番待ちの間に切れないよう、直近5分に
 *   そのホストで統合ビルドが動いていた（実行中・または終わったばかり）なら切らない（`releaseVerifyBusyHosts`）
 */
import type { DispatchJob } from "@prisma/client";

import { db } from "@/lib/db";

const VERIFY_KIND = "RELEASE_VERIFY";

/** 払い出す制御ジョブを選ぶ。統合ビルドは、実行中が無いときに古い順の1件だけ */
export function selectControlCandidates<T extends Pick<DispatchJob, "kind">>(controls: readonly T[], verifyRunning: boolean): T[] {
  let verifyTaken = verifyRunning;
  return controls.filter((job) => {
    if (job.kind !== VERIFY_KIND) return true;
    if (verifyTaken) return false;
    verifyTaken = true;
    return true;
  });
}

export async function hasActiveReleaseVerify(hostName: string): Promise<boolean> {
  const active = await db.dispatchJob.findFirst({
    where: { kind: VERIFY_KIND, targetHost: hostName, status: { in: ["CLAIMED", "RUNNING"] } },
    select: { id: true },
  });
  return active !== null;
}

/**
 * 払い出した統合ビルドが、そのホストで実行中のうち最も早く取ったものでなければ`QUEUED`へ戻す。
 * 戻したらtrue（呼び出し側は払い出した一覧から外す）
 */
export async function yieldIfNotFirstVerify(jobId: string, hostName: string): Promise<boolean> {
  const first = await db.dispatchJob.findFirst({
    where: { kind: VERIFY_KIND, targetHost: hostName, status: { in: ["CLAIMED", "RUNNING"] } },
    orderBy: [{ claimedAt: "asc" }, { id: "asc" }],
    select: { id: true },
  });
  if (!first || first.id === jobId) return false;
  const reverted = await db.dispatchJob.updateMany({
    where: { id: jobId, status: "CLAIMED" },
    data: { status: "QUEUED", claimedByHost: null, claimedAt: null },
  });
  return reverted.count > 0;
}

/** 直近`since`以降に統合ビルドが動いていたホスト（実行中・またはその後に終わった） */
export async function releaseVerifyBusyHosts(since: Date): Promise<Set<string>> {
  const rows = await db.dispatchJob.findMany({
    where: {
      kind: VERIFY_KIND,
      OR: [{ status: { in: ["CLAIMED", "RUNNING"] } }, { finishedAt: { gte: since } }],
    },
    select: { targetHost: true },
    distinct: ["targetHost"],
  });
  return new Set(rows.flatMap((row) => (row.targetHost ? [row.targetHost] : [])));
}
