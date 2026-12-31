/**
 * 新方式の公開の自動修正ジョブ（`RELEASE_FIX`・#5714）のDB操作。実行はサブPCのpollerが取りに来る。
 *
 * ジョブが直した結果は`release-fix/<番号>-<回>`へpushされ、**リリースブランチへ取り込むのはサーバー**
 * （`publish-flow/fix.ts`が差分を確かめてから）。指示の本文はジョブの行ではなく`PublicationFix`が持ち、
 * ランナーは`/api/dispatch/release-fix-context`で読む。
 *
 * **ジョブの作成と`PublicationFix`への紐付けは同じトランザクションで確定する。** 紐付け前のジョブを
 * pollerが取ると、直す内容を取得できず、終了報告も行き先を失うため。
 */
import { db } from "@/lib/db";
import {
  DISPATCH_HOST_ONLINE_WINDOW_MS,
  isDispatchHostOnline,
  parseDispatchHostRepositories,
} from "@/lib/dispatch/dispatch-job";
import { sortDispatchHosts } from "@/lib/dispatch/host-label";
import { loadPublicationReviewModel } from "@/lib/dispatch/publication-review-model";
import { expireStaleDispatchJobs } from "@/lib/dispatch/jobs";
import { notifyDispatchHostWake } from "@/lib/dispatch/wake-notify";

export const RELEASE_FIX_NO_HOST_MESSAGE =
  "自動修正を実行できるDeskMiniがありません（オフライン・常駐プログラムが未対応・リポジトリ未登録のいずれか）。「更新して再起動」で最新にしてください";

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
  // 公開の確認でClaudeのモデルを選んだ公開は、直すのも同じモデル（#6788）。Codexを選んでも実行はClaude固定
  const chosen = await loadPublicationReviewModel(input.repositoryFullName, input.prNumber);
  const claudeModel = chosen?.agent === "claude" ? chosen.model : (setting?.releaseReviewClaudeModel ?? null);
  const job = await db.$transaction(async (tx) => {
    const created = await tx.dispatchJob.create({
      data: {
        repositoryFullName: input.repositoryFullName,
        // 必須列。PR番号を埋め草として入れる（`PR_REVIEW`と同じ）
        issueNumber: input.prNumber,
        targetHost: host.name,
        kind: "RELEASE_FIX",
        agent: "claude",
        claudeModel,
        status: "QUEUED",
        activeKey: `release_fix:${input.fixId}`,
        prNumber: input.prNumber,
        baseSha: input.baseSha,
        headSha: input.headSha,
      },
    });
    const linked = await tx.publicationFix.updateMany({
      where: { id: input.fixId, status: "pending" },
      data: { status: "queued", jobId: created.id },
    });
    // 中止などで修正が消えていたら、ジョブごと取り消す
    if (linked.count !== 1) throw new Error("修正が依頼待ちではありません");
    return created;
  });
  notifyDispatchHostWake(job.targetHost);
  return { ok: true, jobId: job.id };
}
