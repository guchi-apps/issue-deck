/**
 * 版を上げた後の最終CIの再実行（#5797）。判断は純関数の`release-final-ci.ts`が持つ。
 * 記録の更新は`updatedAt`を条件にして、画面の読み込みと巡回が同時に走っても再実行を1回だけにする
 */
import { db } from "@/lib/db";
import { fetchWorkflowRun, rerunWorkflowRun } from "@/lib/github/actions-api";
import { fetchPullRequest } from "@/lib/github/pull-requests-api";
import { fetchPullRequestCiState } from "@/lib/github/release-api";
import {
  decideFinalCiFailure,
  failedFinalCiChecks,
  findFinalCiRerunBlock,
  parseFinalCiRecord,
  toFailedCheckList,
  type FinalCiCheck,
  type FinalCiRecord,
  type FinalCiRun,
  type FinalCiStopReason,
} from "@/lib/release-final-ci";
import type { Context } from "@/lib/release-rc-run";

type Row = { id: string; prNumber: number; finalHeadSha: string | null; finalCi?: unknown; createdAt: Date; updatedAt: Date };

type Candidate = { id: string; autoPublishUserId?: string | null; autoPublishStartedAt?: Date | null; autoPublishStoppedAt?: Date | null; createdAt?: Date };

/** 読んだ時点の行のままなら記録を書く。先に誰かが書いていればfalse */
async function writeRecord(row: Row, record: FinalCiRecord): Promise<boolean> {
  const updated = await db.releaseCandidateFinalization.updateMany({
    where: { id: row.id, status: "applied", updatedAt: row.updatedAt },
    data: { finalCi: record },
  });
  return updated.count === 1;
}

async function readRuns(ctx: Context, checks: readonly FinalCiCheck[]): Promise<Map<number, FinalCiRun>> {
  const ids = [...new Set(failedFinalCiChecks(checks).flatMap((c) => (c.runId === null ? [] : [c.runId])))];
  const entries = await Promise.all(
    ids.map(async (id) => {
      const run = await fetchWorkflowRun(ctx.owner, ctx.repo, id, ctx.token).catch(() => null);
      return run ? ([id, { status: run.status, conclusion: run.conclusion, attempt: run.run_attempt ?? 1 }] as const) : null;
    }),
  );
  return new Map(entries.flatMap((e) => (e ? [e] : [])));
}

/**
 * 最終CIが失敗している公開準備を1巡進める。**呼び出し側が、候補のheadと mainが記録のままだと確かめてから呼ぶ**
 */
export async function handleFinalCiFailure(
  ctx: Context,
  input: { candidate: Candidate; row: Row; checks: readonly FinalCiCheck[]; labels: readonly string[]; now?: Date },
): Promise<void> {
  const { candidate, row, checks } = input;
  const headSha = row.finalHeadSha;
  if (!headSha) return;
  const now = input.now ?? new Date();
  const record = parseFinalCiRecord(row.finalCi);
  if (record?.headSha === headSha && record.failure) return;

  const [runs, approval] = await Promise.all([
    readRuns(ctx, checks),
    db.releasePublishApproval.findUnique({ where: { activeKey: candidate.id }, select: { status: true, createdAt: true } }),
  ]);
  const block = findFinalCiRerunBlock({
    now,
    startedAt: candidate.autoPublishUserId ? (candidate.autoPublishStartedAt ?? candidate.createdAt ?? null) : (approval?.createdAt ?? null),
    autoPublishStopped: Boolean(candidate.autoPublishStoppedAt),
    approvalActive: approval?.status === "active",
    labels: input.labels,
  });
  const decision = decideFinalCiFailure({ now, headSha, checks, runs, record, block });
  if (decision.action === "wait") return;

  const previous = record?.headSha === headSha ? record : null;
  const stopped = (reason: FinalCiStopReason): FinalCiRecord => ({
    headSha,
    runs: previous?.runs ?? [],
    requestedAt: previous?.requestedAt ?? null,
    failure: { reason, checks: toFailedCheckList(checks) },
  });
  if (decision.action === "stop") {
    await writeRecord(row, stopped(decision.reason));
    return;
  }

  // 依頼の前に記録を確保する（同時の巡回が重ねて再実行しない）
  const requested: FinalCiRecord = {
    headSha,
    runs: decision.runIds.map((id) => ({ id, attempt: runs.get(id)!.attempt })),
    requestedAt: now.toISOString(),
    failure: null,
  };
  if (!(await writeRecord(row, requested))) return;
  try {
    for (const id of decision.runIds) await rerunWorkflowRun(ctx.owner, ctx.repo, id, true, ctx.token);
  } catch (error) {
    console.error("[release-final-ci] 再実行を依頼できませんでした", `${ctx.owner}/${ctx.repo}`, error);
    await db.releaseCandidateFinalization.updateMany({
      where: { id: row.id, status: "applied" },
      data: { finalCi: { ...requested, failure: { reason: "rerun_failed", checks: toFailedCheckList(checks) } } },
    });
  }
}

/** 合格したら止まっていた記録を外す。再実行を使った事実は残す（同じheadで2回目の自動再実行をしない） */
export async function clearFinalCiFailure(row: Row): Promise<void> {
  const record = parseFinalCiRecord(row.finalCi);
  if (record?.failure) await writeRecord(row, { ...record, failure: null });
}

export type RerunFinalCiResult = { ok: true } | { ok: false; message: string };

/**
 * 利用者の「再開」で、止まっている最終CIの失敗した検査を走り直させる。止まっていなければ何もしない。
 * GitHub側で先に再実行されて実行中・成功のrunは、依頼せずに記録だけを外す
 */
export async function rerunFinalCi(ctx: Context, candidateId: string, now = new Date()): Promise<RerunFinalCiResult> {
  const row = await db.releaseCandidateFinalization.findFirst({ where: { candidateId, status: "applied" }, orderBy: { createdAt: "desc" } });
  const record = parseFinalCiRecord(row?.finalCi);
  if (!row || !record?.failure || record.headSha !== row.finalHeadSha) return { ok: true };

  const unobserved = { ok: false as const, message: "CIの状態を取得できないため再実行できません。時間をおいてもう一度押してください" };
  const [pull, ci] = await Promise.all([
    fetchPullRequest(ctx.owner, ctx.repo, row.prNumber, ctx.token).catch(() => null),
    fetchPullRequestCiState(ctx.owner, ctx.repo, row.prNumber, ctx.token).catch(() => null),
  ]);
  if (!pull || !ci || ci.ciState === "unknown") return unobserved;
  // headが動いていれば、照合が公開準備を取り直させる
  if (pull.head.sha !== row.finalHeadSha) return { ok: true };

  const checks = ci.ciState === "failure" ? (ci.ciChecks ?? []) : [];
  const runs = await readRuns(ctx, checks);
  const ids = [...new Set(failedFinalCiChecks(checks).flatMap((c) => (c.runId === null ? [] : [c.runId])))];
  if (ids.some((id) => !runs.has(id))) return unobserved;
  const requested: { id: number; attempt: number }[] = [];
  try {
    for (const id of ids) {
      const run = runs.get(id)!;
      if (run.status === "completed" && run.conclusion !== "success") {
        await rerunWorkflowRun(ctx.owner, ctx.repo, id, true, ctx.token);
        requested.push({ id, attempt: run.attempt });
      } else {
        requested.push({ id, attempt: run.attempt - 1 });
      }
    }
  } catch (error) {
    console.error("[release-final-ci] 再実行を依頼できませんでした", `${ctx.owner}/${ctx.repo}`, error);
    return { ok: false, message: "失敗した検査の再実行を依頼できませんでした。ログを確かめてください" };
  }
  await writeRecord(row, { headSha: record.headSha, runs: requested, requestedAt: now.toISOString(), failure: null });
  return { ok: true };
}
