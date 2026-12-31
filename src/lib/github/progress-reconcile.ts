import { db } from "@/lib/db";
import { listDispatchRunnableRepositories } from "@/lib/dispatch/runnable-repositories";
import { CLOSE_TERMINAL_SOURCE_STATUSES, getProgressStatusDef } from "@/lib/issue-progress";

/**
 * 画面の再同期（`POST /api/sync/issues`）が、Issueを取り込んだ後に進捗を整える処理（#6670）。
 * どちらもDBだけで完結し、GitHubへは問い合わせない。
 */

/**
 * ホストが実行できると申告したリポジトリの、進捗が未設定のopenなIssueを「未着手」にする（#1036）。
 * 更新した件数を返す。
 *
 * **対象を絞る**のは、issue-deckが運用の対象でないリポジトリにも接続しているため。
 * そちらのIssueは未設定のままにし、画面でも進捗を出さない。
 */
export async function fillMissingProgress(repositoryIds: readonly string[]): Promise<number> {
  const result = await db.issue.updateMany({
    where: {
      repositoryId: { in: [...repositoryIds] },
      repository: {
        fullName: { in: [...(await listDispatchRunnableRepositories())] },
        archived: false,
      },
      state: "OPEN",
      projectStatus: null,
    },
    data: { projectStatus: getProgressStatusDef("ready").projectStatus },
  });
  return result.count;
}

/**
 * closedなのに進捗が`Planning`・`Implementation`・`Develop PR`に取り残されているIssueを、
 * 終端（`Closed`）へまとめて寄せる（#1856）。更新した件数を返す。
 *
 * 通常はIssueのcloseを受けたWebhook（`app/api/webhooks/github/route.ts`）がその場で遷移させる。
 * こちらはWebhookの取りこぼしへの安全網。
 */
export async function closeStrandedProgress(repositoryIds: readonly string[]): Promise<number> {
  const result = await db.issue.updateMany({
    where: {
      repositoryId: { in: [...repositoryIds] },
      state: "CLOSED",
      projectStatus: {
        in: CLOSE_TERMINAL_SOURCE_STATUSES.map((key) => getProgressStatusDef(key).projectStatus),
      },
    },
    data: { projectStatus: getProgressStatusDef("closed").projectStatus },
  });
  return result.count;
}
