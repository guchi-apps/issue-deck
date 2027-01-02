/**
 * 公開前の手作業を待っている公開が、いま誰の番かを決める（#6838）。
 *
 * - `done` … 手作業がすべて完了確認を経てcloseされた。回答を待たずに公開を続ける
 * - `ai` … 手作業セッションが進めている。人がすることは無いので通知しない
 * - `user` … 人の操作が要る。`reason`に何が要るかを入れる
 */
import { db } from "@/lib/db";
import { mapComment, dbIssueToDisplayIssue } from "@/lib/github/issue-mapper";
import { fetchCommentsForIssue } from "@/lib/github/issues-api";
import { GITHUB_API, githubFetch } from "@/lib/github/request";
import { loadManualStepAutomation } from "@/lib/manual-step-auto-start-run";
import { findLatestManualStepVerification } from "@/lib/manual-step-investigation";

export type ManualWait = { state: "done" } | { state: "ai" } | { state: "user"; reason: string };

type Context = { owner: string; repo: string; token: string };
type GithubIssue = { state?: string; state_reason?: string | null; closed_at?: string | null };

const numbers = (list: readonly number[]) => list.map((n) => `#${n}`).join("・");

/** GitHubを読めないときは`null`（何も変えず、次の巡回で確かめ直す） */
export async function judgeManualWait(
  ctx: Context,
  publication: { id: string; repositoryFullName: string },
  askedAt: Date,
): Promise<ManualWait | null> {
  const tasks = await db.publicationTask.findMany({ where: { publicationId: publication.id, kind: "manual" } });
  if (tasks.length === 0) return null;
  const open: number[] = [];
  const closed: { number: number; issue: GithubIssue }[] = [];
  for (const { issueNumber } of tasks) {
    const res = await githubFetch(`${GITHUB_API}/repos/${ctx.owner}/${ctx.repo}/issues/${issueNumber}`, ctx.token);
    if (!res.ok) return null;
    const issue = (await res.json()) as GithubIssue;
    if (issue.state === "closed") closed.push({ number: issueNumber, issue });
    else open.push(issueNumber);
  }
  if (open.length > 0) return judgeOpenTasks(publication.repositoryFullName, open, askedAt);

  const unverified: number[] = [];
  for (const { number, issue } of closed) {
    const comments = await fetchCommentsForIssue(ctx.owner, ctx.repo, number, ctx.token);
    const verified = findLatestManualStepVerification(comments.map(mapComment))?.passed === true;
    if (!verified || issue.state_reason === "not_planned") unverified.push(number);
  }
  if (unverified.length > 0) {
    return { state: "user", reason: `${numbers(unverified)}は完了確認の記録が無いままcloseされています。作業が済んでいれば「完了した」を押してください` };
  }
  // 閉じ済みのIssueだけを再報告されたときは自動で進めない（修正と再報告が繰り返される）
  if (!closed.some(({ issue }) => issue.closed_at && new Date(issue.closed_at) > askedAt)) {
    return { state: "user", reason: `${numbers(closed.map((c) => c.number))}は質問より前にcloseされています。足りていれば「完了した」を押してください` };
  }
  return { state: "done" };
}

/** 起票したばかりのIssueがDBへ同期されるまで待つ長さ */
const SYNC_GRACE_MS = 10 * 60 * 1000;

async function judgeOpenTasks(repositoryFullName: string, open: number[], askedAt: Date): Promise<ManualWait> {
  const rows = await db.issue.findMany({
    where: { repository: { fullName: repositoryFullName }, number: { in: open } },
    include: { labels: { orderBy: { id: "asc" } }, repository: true },
  });
  const issues = rows.map((row) => dbIssueToDisplayIssue(row.repository, row));
  const automation = await loadManualStepAutomation(issues);
  const waiting = open.flatMap((number) => {
    const issue = issues.find((i) => i.number === number);
    if (!issue && Date.now() - askedAt.getTime() < SYNC_GRACE_MS) return [];
    const current = issue ? automation.get(issue.id) : undefined;
    if (current && current.state !== "attention") return [];
    return [`#${number}: ${current?.note ?? "自動で始まっていません。Issueを開いて状況を確かめてください"}`];
  });
  return waiting.length === 0 ? { state: "ai" } : { state: "user", reason: waiting.join(" / ") };
}
