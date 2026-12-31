import { GithubApiError } from "@/lib/github/github-api-error";
import { GITHUB_API, githubFetch } from "@/lib/github/request";

/**
 * マージ済みPRのマージコミットが本番（`main`）に入っているか。`compare/{sha}...main`が
 * `ahead`か`identical`なら入っている。未マージ・確かめられない場合はnull。
 */
export async function fetchPullRequestInProduction(
  parsed: { owner: string; repo: string },
  pr: { merged?: boolean | null; merge_commit_sha?: string | null },
  token: string,
): Promise<boolean | null> {
  if (pr.merged !== true) return null;
  const sha = pr.merge_commit_sha ?? null;
  if (!sha) return null;
  const res = await githubFetch(`${GITHUB_API}/repos/${parsed.owner}/${parsed.repo}/compare/${sha}...main`, token);
  if (res.ok) {
    const compare: { status?: string } = await res.json().catch(() => ({}));
    return compare.status === "ahead" || compare.status === "identical";
  }
  if (res.status === 401) throw new GithubApiError(401, "GitHub API request failed: 401");
  return null;
}
