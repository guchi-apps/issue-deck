import { GITHUB_API, githubFetch } from "@/lib/github/request";
import type { Context } from "@/lib/release-develop-sync-run";

/**
 * 正式版のReleaseが公開済み（下書きでない）で、タグが対象コミットを指しているか。GitHubを読むだけで
 * DBへは書かない（公開フロー・#6426が使う）。`throwOnError`は404以外の
 * API失敗を「未公開」にせず例外にする（一時的な失敗を公開の失敗として聞かないため）
 */
export async function fetchPublishedRelease(
  ctx: Context,
  version: string | null,
  mergeSha: string,
  options: { throwOnError?: boolean } = {},
): Promise<{ published: boolean; url: string | null }> {
  const failed = (status: number) => {
    if (options.throwOnError && status !== 404) throw new Error(`Releaseを確認できません（GitHub API ${status}）`);
  };
  if (version === null) return { published: false, url: null };
  const res = await githubFetch(`${GITHUB_API}/repos/${ctx.owner}/${ctx.repo}/releases/tags/${encodeURIComponent(`v${version}`)}`, ctx.token);
  if (!res.ok) {
    failed(res.status);
    return { published: false, url: null };
  }
  const release: { draft?: boolean; html_url?: string; target_commitish?: string } = await res.json();
  if (release.draft !== false) return { published: false, url: release.html_url ?? null };
  const ref = await githubFetch(`${GITHUB_API}/repos/${ctx.owner}/${ctx.repo}/commits/${encodeURIComponent(`v${version}`)}`, ctx.token);
  if (!ref.ok) {
    failed(ref.status);
    return { published: false, url: release.html_url ?? null };
  }
  const commit: { sha?: string } = await ref.json();
  return { published: commit.sha === mergeSha, url: release.html_url ?? null };
}
