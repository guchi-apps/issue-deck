/**
 * 新方式の公開の自動修正ジョブ（`RELEASE_FIX`・#5714）のDB操作。実行はサブPCのpollerが取りに来る。
 *
 * ジョブが直した結果は`release-fix/<番号>-<回>`へpushされ、**リリースブランチへ取り込むのはサーバー**
 * （`publish-flow/fix.ts`が差分を確かめてから）。指示の本文はジョブの行ではなく`PublicationFix`が持ち、
 * ランナーは`/api/dispatch/release-fix-context`で読む。
 */
import { db } from "@/lib/db";
import {
  DISPATCH_HOST_ONLINE_WINDOW_MS,
  isDispatchHostOnline,
  parseDispatchHostRepositories,
} from "@/lib/dispatch/dispatch-job";
import { sortDispatchHosts } from "@/lib/dispatch/host-label";
import { expireStaleDispatchJobs } from "@/lib/dispatch/jobs";
import { notifyDispatchHostWake } from "@/lib/dispatch/wake-notify";

export const RELEASE_FIX_NO_HOST_MESSAGE =
  "自動修正を実行できるDeskMiniがありません（オフライン・pollerが未対応・リポジトリ未登録のいずれか）。「更新して再起動」で最新にしてください";

export async function requestReleaseFixJob(
  input: { repositoryFullName: string; prNumber: number; baseSha: string; headSha: string; fixId: string },
  now: Date = new Date(),
): Promise<{ ok: true; jobId: string } | { ok: false; message: string }> {
  await expireStaleDispatchJobs(now);
  const hosts = await db.dispatchHost.findMany({
    where: { lastSeenAt: { gte: new Date(now.getTime() - DISPATCH_HOST_ONLINE_WINDOW_MS) } },
    orderBy: { name: "asc" },
  });
  const host = sortDispatchHosts(hosts).find(
    (h) =>
      isDispatchHostOnline(h.lastSeenAt, now) &&
      h.releaseFixCapable === true &&
      parseDispatchHostRepositories(h.repositories).includes(input.repositoryFullName),
  );
  if (!host) return { ok: false, message: RELEASE_FIX_NO_HOST_MESSAGE };

  const setting = await db.appSetting.findUnique({ where: { id: 1 }, select: { releaseReviewClaudeModel: true } });
  const job = await db.dispatchJob.create({
    data: {
      repositoryFullName: input.repositoryFullName,
      // 必須列。PR番号を埋め草として入れる（`PR_REVIEW`と同じ）
      issueNumber: input.prNumber,
      targetHost: host.name,
      kind: "RELEASE_FIX",
      agent: "claude",
      claudeModel: setting?.releaseReviewClaudeModel ?? null,
      status: "QUEUED",
      activeKey: `release_fix:${input.fixId}`,
      prNumber: input.prNumber,
      baseSha: input.baseSha,
      headSha: input.headSha,
    },
  });
  notifyDispatchHostWake(job.targetHost);
  return { ok: true, jobId: job.id };
}
