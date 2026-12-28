/** 公開フロー（#5713）が進行中のPRを手動でマージさせないための判定 */
import { db } from "@/lib/db";
import { supportsPublishFlow } from "@/lib/publish-flow/branch";

/** このPRが進行中の公開のものか。手動マージを拒むために使う */
export async function isActivePublicationPullRequest(repositoryFullName: string, pullRequestNumber: number): Promise<boolean> {
  if (!supportsPublishFlow(repositoryFullName)) return false;
  const row = await db.publication.findFirst({
    where: { activeKey: repositoryFullName, pullRequestNumber },
    select: { id: true },
  });
  return row !== null;
}
