import { GithubApiError } from "@/lib/github/github-api-error";
import { GITHUB_API, githubFetch } from "@/lib/github/request";

export type CommitStatus = {
  state: "success" | "pending" | "failure" | "error";
  description: string | null;
  createdAt: string;
};

/**
 * 指定した名前のcommit statusの最新の1件。付いていなければnull。
 * API失敗は「付いていない」にせず投げる（取り違えると、失敗した配備を待ち続ける）
 */
export async function fetchLatestCommitStatus(
  owner: string,
  repo: string,
  sha: string,
  context: string,
  token: string,
): Promise<CommitStatus | null> {
  // `/status`は名前ごとに最新の1件だけを返す
  const url = `${GITHUB_API}/repos/${owner}/${repo}/commits/${encodeURIComponent(sha)}/status?per_page=100`;
  const response = await githubFetch(url, token);
  if (!response.ok) throw new GithubApiError(response.status, `GitHub API request failed: ${response.status} ${url}`);
  const data: { statuses?: { context: string; state: CommitStatus["state"]; description: string | null; created_at: string }[] } =
    await response.json();
  const found = data.statuses?.find((s) => s.context === context);
  return found ? { state: found.state, description: found.description, createdAt: found.created_at } : null;
}
