import { DEPLOY_WORKFLOW_FILE, RELEASE_WORKFLOW_FILE } from "@/lib/github/release-api";
import { workflowExists } from "@/lib/github/workflow-exists-cache";

/**
 * 本番へ出る経路（版上げcallerか`deploy.yml`）を持つリポジトリか。マージ待ちの件数とマージ待ちPushの対象を決める。
 *
 * **版上げcallerだけで決めない**（#6536）。callerが未配布のリポジトリでも、本番デプロイの失敗と
 * 人が作ったmain向けPRは知らせる必要がある。
 *
 * ファイルの有無はほとんど変化しないため、結果は`workflow-exists-cache.ts`がプロセス内にキャッシュする（#2020）。
 */
export async function releaseWorkflowExists(
  owner: string,
  repo: string,
  token: string,
): Promise<boolean> {
  return (
    (await workflowExists(owner, repo, RELEASE_WORKFLOW_FILE, token)) ||
    (await workflowExists(owner, repo, DEPLOY_WORKFLOW_FILE, token))
  );
}
