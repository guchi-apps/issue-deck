/**
 * リポジトリと番号だけでIssueの詳細を開く入口 `/issues/<owner>/<repo>/<number>`（#5733）。
 *
 * このパスは外部（Morrow）が組み立てる**URLの契約**なので、変える場合は利用側へ知らせる。
 */

export type IssueLinkTarget = { owner: string; repo: string; number: number };

const OWNER_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO_PATTERN = /^[A-Za-z0-9._-]{1,100}$/;
// 先頭0と符号を弾き、DBの`Int`に収まる桁数に限る
const NUMBER_PATTERN = /^[1-9][0-9]{0,8}$/;

/** パスの3区切りを検証する。形が正しくなければnull */
export function parseIssueLink(params: {
  owner: string;
  repo: string;
  number: string;
}): IssueLinkTarget | null {
  const { owner, repo, number } = params;
  if (!OWNER_PATTERN.test(owner)) return null;
  if (!REPO_PATTERN.test(repo) || repo === "." || repo === "..") return null;
  if (!NUMBER_PATTERN.test(number)) return null;
  return { owner, repo, number: Number(number) };
}

export function issueLinkPath({ owner, repo, number }: IssueLinkTarget): string {
  return `/issues/${owner}/${repo}/${number}`;
}

/** PC（`issue`）とスマホ（`mscreen`・`missue`）の両方で詳細が開くダッシュボードのURL */
export function issueDetailDashboardPath(githubIssueId: bigint | number): string {
  const id = String(githubIssueId);
  return `/dashboard?issue=${id}&mscreen=issue-detail&missue=${id}`;
}
