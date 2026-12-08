import { rerunPullRequestAutoMerge } from "@/lib/github/pull-request-auto-merge-rerun";
import { fetchPullRequestsForHead } from "@/lib/github/pull-requests-api";

/**
 * 対応Issueの確認待ちを外した後、`issue-<番号>`のopenなdevelop向けPRがあれば`auto-merge`を
 * やり直す（#5326・#6133）。`auto-merge`は確認待ちを見て見送ったまま終わっており、ラベルを
 * 外しても走り直す契機が無い。やり直せたPR番号を返す。GitHub APIの失敗は例外のまま投げる。
 */
export async function rerunAutoMergeForIssue(params: {
  owner: string;
  repo: string;
  issueNumber: number;
  token: string;
}): Promise<number | null> {
  const { owner, repo, issueNumber, token } = params;
  const [pullRequest] = await fetchPullRequestsForHead(owner, repo, "develop", `issue-${issueNumber}`, "open", token);
  if (!pullRequest) return null;
  const outcome = await rerunPullRequestAutoMerge({ owner, repo, number: pullRequest.number, token });
  return outcome.ok ? pullRequest.number : null;
}
