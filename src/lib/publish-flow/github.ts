/** 新方式の公開フロー（#5713）だけが使うGitHub呼び出し。他の呼び出しは`lib/github/`の既存関数を使う */
import { GithubApiError } from "@/lib/github/github-api-error";
import { GITHUB_API, githubFetch } from "@/lib/github/request";

async function failure(res: Response, url: string): Promise<GithubApiError> {
  const detail = await res.text().catch(() => "");
  return new GithubApiError(res.status, `GitHub API request failed: ${res.status} ${url} ${detail}`, detail);
}

/** `base`に無く`head`にあるコミットの件名・本文。1000件を超える分は読まない */
export async function fetchCompareCommitMessages(owner: string, repo: string, base: string, head: string, token: string): Promise<string[]> {
  const messages: string[] = [];
  for (let page = 1; page <= 10; page += 1) {
    const url = `${GITHUB_API}/repos/${owner}/${repo}/compare/${base}...${head}?per_page=100&page=${page}`;
    const res = await githubFetch(url, token);
    if (!res.ok) throw await failure(res, url);
    const body: { commits?: { commit?: { message?: string } }[] } = await res.json();
    const commits = body.commits ?? [];
    messages.push(...commits.map((c) => c.commit?.message ?? ""));
    if (commits.length < 100) break;
  }
  return messages;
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
