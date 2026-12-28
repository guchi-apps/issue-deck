/** 新方式の公開フロー（#5713）だけが使うGitHub呼び出し。他の呼び出しは`lib/github/`の既存関数を使う */
import type { DeployRunObservation } from "@/lib/github/deploy-run-observation";
import { isRollbackDeployRunTitle } from "@/lib/deploy-rollback-run";
import { GithubApiError } from "@/lib/github/github-api-error";
import { GITHUB_API, githubFetch } from "@/lib/github/request";

async function failure(res: Response, url: string): Promise<GithubApiError> {
  const detail = await res.text().catch(() => "");
  return new GithubApiError(res.status, `GitHub API request failed: ${res.status} ${url} ${detail}`, detail);
}

/** `base`に無く`head`にあるコミットの件名・本文。1000件を超える分は読まない */
export async function fetchCompareCommitMessages(owner: string, repo: string, base: string, head: string, token: string): Promise<string[]> {
  return (await fetchCompareCommits(owner, repo, base, head, token)).map((commit) => commit.message);
}

export type CompareCommit = { message: string; committedAt: string | null };

/** `fetchCompareCommitMessages`にコミット時刻を添えたもの（自動公開の「最古の未公開」に使う。#6229） */
export async function fetchCompareCommits(owner: string, repo: string, base: string, head: string, token: string): Promise<CompareCommit[]> {
  const commits: CompareCommit[] = [];
  for (let page = 1; page <= 10; page += 1) {
    const url = `${GITHUB_API}/repos/${owner}/${repo}/compare/${base}...${head}?per_page=100&page=${page}`;
    const res = await githubFetch(url, token);
    if (!res.ok) throw await failure(res, url);
    const body: { commits?: { commit?: { message?: string; committer?: { date?: string } } }[] } = await res.json();
    const rows = body.commits ?? [];
    commits.push(...rows.map((c) => ({ message: c.commit?.message ?? "", committedAt: c.commit?.committer?.date ?? null })));
    if (rows.length < 100) break;
  }
  return commits;
}

/** `head`のSHAを`base`ブランチへマージコミットで取り込む。取り込み済みなら`up_to_date`、競合は`conflict`。force pushはしない */
export async function mergeIntoBranch(
  owner: string,
  repo: string,
  base: string,
  head: string,
  message: string,
  token: string,
): Promise<"merged" | "up_to_date" | "conflict"> {
  const url = `${GITHUB_API}/repos/${owner}/${repo}/merges`;
  const res = await githubFetch(url, token, { method: "POST", body: { base, head, commit_message: message } });
  if (res.status === 201) return "merged";
  if (res.status === 204) return "up_to_date";
  if (res.status === 409) return "conflict";
  throw await failure(res, url);
}

/** 指定workflowの直近の実行のうち、run名が一致するもの */
export async function fetchWorkflowRunByTitle(
  owner: string,
  repo: string,
  workflowFile: string,
  title: string,
  token: string,
): Promise<{ status: string; conclusion: string | null } | null> {
  const url = `${GITHUB_API}/repos/${owner}/${repo}/actions/workflows/${workflowFile}/runs?event=workflow_dispatch&per_page=30`;
  const res = await githubFetch(url, token);
  if (!res.ok) throw await failure(res, url);
  const body: { workflow_runs?: { display_title?: string; status?: string; conclusion?: string | null }[] } = await res.json();
  const run = (body.workflow_runs ?? []).find((r) => r.display_title === title);
  return run ? { status: run.status ?? "", conclusion: run.conclusion ?? null } : null;
}

/** `head`ブランチから`base`へ作ったPR（閉じたもの・マージ済みを含む）。やり直しで二重に作らないために探す */
export async function findPullRequestNumberByHead(owner: string, repo: string, head: string, base: string, token: string): Promise<number | null> {
  const url = `${GITHUB_API}/repos/${owner}/${repo}/pulls?head=${owner}:${encodeURIComponent(head)}&base=${base}&state=all&per_page=1`;
  const res = await githubFetch(url, token);
  if (!res.ok) throw await failure(res, url);
  const body: { number: number }[] = await res.json();
  return body[0]?.number ?? null;
}

/**
 * 本文に目印を持つopenなIssue。起票した直後は手元のDBへ未反映のことがあるので、GitHubの新しい順100件を直接読む。
 * 読めないときは例外にする（二重起票を避けて、次の機会にやり直す）
 */
export async function findRecentOpenIssueByMarker(owner: string, repo: string, marker: string, token: string): Promise<number | null> {
  const url = `${GITHUB_API}/repos/${owner}/${repo}/issues?state=open&sort=created&direction=desc&per_page=100`;
  const res = await githubFetch(url, token);
  if (!res.ok) throw await failure(res, url);
  const body: { number: number; body?: string | null }[] = await res.json();
  return body.find((issue) => issue.body?.includes(marker))?.number ?? null;
}

/**
 * この公開が依頼した「前の版へ戻すデプロイ」の実行（#5748）。戻すデプロイはmainで起動するので、実行の
 * `head_sha`は起動時点のmainの先端になる。マージ後にmainが進むとマージコミットのSHAでは引けないため、
 * 手動起動の実行を新しい順に読み、題（`rollback <タグ> <公開のID>`）で選ぶ
 */
export async function fetchRollbackRuns(owner: string, repo: string, publicationId: string, token: string): Promise<DeployRunObservation[]> {
  const url = `${GITHUB_API}/repos/${owner}/${repo}/actions/workflows/deploy.yml/runs?event=workflow_dispatch&per_page=30`;
  const res = await githubFetch(url, token);
  if (res.status === 404) return [];
  if (!res.ok) throw await failure(res, url);
  const body: {
    workflow_runs?: {
      id: number;
      html_url: string;
      created_at?: string;
      head_sha: string;
      status: string;
      conclusion: string | null;
      run_attempt?: number;
      display_title?: string;
    }[];
  } = await res.json();
  return (body.workflow_runs ?? [])
    .filter((run) => isRollbackDeployRunTitle(run.display_title) && run.display_title!.split(" ").includes(publicationId))
    .map((run) => ({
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
