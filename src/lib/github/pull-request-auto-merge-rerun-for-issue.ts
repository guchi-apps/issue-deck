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

/**
 * `rerunAutoMergeForIssue`の失敗を記録だけにする版（#6665）。確認待ちは外し終えているので、
 * やり直せなくても呼び出し元は成功として扱う。
 */
export async function tryRerunAutoMergeForIssue(
  params: Parameters<typeof rerunAutoMergeForIssue>[0],
): Promise<number | null> {
  try {
    return await rerunAutoMergeForIssue(params);
  } catch (error) {
    console.error(
      `[dispatch] 確認待ちを外したIssueのPRの自動マージ判定をやり直せませんでした（${params.owner}/${params.repo}#${params.issueNumber}）`,
      error,
    );
    return null;
  }
}
