import { db } from "@/lib/db";

/** 修正系列（#4317）に記録された修正Issueの組を、`owner/repo#番号`の集合で返す（#5865） */
export async function findReleaseFixIssueKeys(targets: readonly { repositoryFullName: string; issueNumber: number }[]): Promise<Set<string>> {
  if (targets.length === 0) return new Set();
  const rows = await db.releaseFixSeries.findMany({
    where: { OR: targets.map((t) => ({ repositoryFullName: t.repositoryFullName, issueNumber: t.issueNumber })) },
    select: { repositoryFullName: true, issueNumber: true },
  });
  return new Set(rows.map((row) => releaseFixIssueKey(row.repositoryFullName, row.issueNumber)));
}

export function releaseFixIssueKey(repositoryFullName: string, issueNumber: number): string {
  return `${repositoryFullName}#${issueNumber}`;
}

/** `issue-<番号>`→developのPRが、修正系列の修正PRか */
export async function isReleaseFixPullRequest(repositoryFullName: string, baseRef: string, headRef: string): Promise<boolean> {
  const issueNumber = baseRef === "develop" ? /^issue-([1-9][0-9]*)$/.exec(headRef)?.[1] : undefined;
  if (!issueNumber) return false;
  return (await findReleaseFixIssueKeys([{ repositoryFullName, issueNumber: Number(issueNumber) }])).size > 0;
}
