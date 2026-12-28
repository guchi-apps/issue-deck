import { isRollbackDeployRunTitle } from "@/lib/deploy-rollback-run";
import { hasVersionCheck } from "@/lib/deploy-version-check";
import { fetchWorkflowRunJobs } from "@/lib/github/actions-api";
import { GithubApiError } from "@/lib/github/github-api-error";
import { GITHUB_API, githubFetch } from "@/lib/github/request";

/** 本番デプロイの実行と稼働版の照合を読む（公開フローと本番反映の確認が使う） */

const DEPLOY_WORKFLOW_PATH = ".github/workflows/deploy.yml";

/** 対象SHAに対するdeploy workflowの実行（GitHubから読んだもの）。 */
export type DeployRunObservation = {
  id: number;
  htmlUrl: string;
  createdAt: string;
  headSha: string;
  status: string;
  conclusion: string | null;
  attempt: number;
  /** 実行名（`display_title`）。戻すデプロイの識別に使う */
  title?: string;
};

async function requestJson<T>(url: string, token: string): Promise<T> {
  const response = await githubFetch(url, token);
  if (!response.ok) {
    throw new GithubApiError(response.status, `GitHub API request failed: ${response.status} ${url}`);
  }
  return response.json();
}

type GithubWorkflowRun = {
  id: number;
  path?: string;
  status: string;
  conclusion: string | null;
  html_url: string;
  head_sha: string;
  head_branch: string | null;
  run_attempt?: number;
  display_title?: string;
};

export async function fetchDeployRunsForSha(
  owner: string,
  repo: string,
  sha: string,
  token: string,
): Promise<DeployRunObservation[]> {
  // 前の版へ戻すデプロイは、このSHAの版の本番反映ではない（#5748）
  return (await fetchWorkflowRunsForSha(owner, repo, "deploy.yml", sha, token)).filter((run) => !isRollbackDeployRunTitle(run.title));
}

/** 指定したworkflowファイルの、そのコミットのrun（#4713でソース配布の`release-artifacts.yml`にも使う） */
export async function fetchWorkflowRunsForSha(
  owner: string,
  repo: string,
  workflowFile: string,
  sha: string,
  token: string,
): Promise<DeployRunObservation[]> {
  let data: { workflow_runs?: Array<GithubWorkflowRun & { created_at?: string }> };
  try {
    data = await requestJson(
      `${GITHUB_API}/repos/${owner}/${repo}/actions/workflows/${encodeURIComponent(workflowFile)}/runs?head_sha=${encodeURIComponent(sha)}&per_page=20`,
      token,
    );
  } catch (error) {
    // workflowファイルが無いrepo（deploy.ymlを持たないrepoなど）は404になる。例外にせず「runが無い」として返し、
    // 判定側が待機→期限切れの`needs_attention`で人へ渡せるようにする（#4728）
    if (error instanceof GithubApiError && error.status === 404) return [];
    throw error;
  }
  return (data.workflow_runs ?? []).map((run) => ({
    id: run.id,
    htmlUrl: run.html_url,
    createdAt: run.created_at ?? "",
    headSha: run.head_sha,
    status: run.status,
    conclusion: run.conclusion,
    attempt: run.run_attempt ?? 1,
    title: run.display_title,
  }));
}

/**
 * 稼働SHAの一致を確かめた証拠があるか。次の2つが揃うときだけtrue。
 * - そのrunの`deploy`ジョブが成功している
 * - そのコミットの`deploy.yml`が、`/api/app-version`のSHAと突き合わせるヘルスチェックを持つ
 *   （コメントを除いた実行行で、deploy.yml自身の照合かgateへの委譲かを判定する。`deploy-version-check.ts`。無い版のdeployは旧版がHTTP 200を返すだけでも成功になるため証拠にしない）
 */
export async function hasVersionVerification(owner: string, repo: string, run: DeployRunObservation, token: string): Promise<boolean> {
  try {
    const jobs = await fetchWorkflowRunJobs(owner, repo, run.id, token);
    const deployJob = jobs.find((job) => job.name === "deploy");
    if (deployJob?.conclusion !== "success") return false;
    const response = await githubFetch(
      `${GITHUB_API}/repos/${owner}/${repo}/contents/${DEPLOY_WORKFLOW_PATH}?ref=${encodeURIComponent(run.headSha)}`,
      token,
    );
    if (!response.ok) return false;
    const file: { content?: string; encoding?: string } = await response.json();
    const text = Buffer.from(file.content ?? "", file.encoding === "base64" ? "base64" : "utf-8").toString("utf-8");
    return hasVersionCheck(text);
  } catch (error) {
    // 読めなかったことは「確かめられた」ではない。次の巡回でやり直す（上限で人へ渡る）。
    console.error("[deploy-recovery] 稼働版の確認材料を読めませんでした", run.id, error);
    return false;
  }
}
