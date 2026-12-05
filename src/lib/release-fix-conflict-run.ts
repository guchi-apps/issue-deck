import { db } from "@/lib/db";
import { addIssueLabels, createComment, fetchCommentsForIssue } from "@/lib/github/issues-api";
import { buildInactiveReleaseFixConflictComment, hasInactiveReleaseFixConflictNotice } from "@/lib/release-fix-conflict";
import { isReleaseFixActive } from "@/lib/release-fix-series";

/**
 * 止まった・終わった系列の修正PRのコンフリクトを知らせる（#5875）。系列の巡回は進行中の系列しか見ないため、
 * コンフリクトの巡回から呼ぶ。同じ先端には1回だけ知らせる（進行中向けの知らせとは別に数える）
 */
export async function notifyInactiveReleaseFixConflict(input: {
  owner: string;
  repo: string;
  token: string;
  issueNumber: number;
  fixPrNumber: number;
  headSha: string;
}): Promise<boolean> {
  const { owner, repo, token, issueNumber } = input;
  const rows = await db.releaseFixSeries.findMany({
    where: { repositoryFullName: `${owner}/${repo}`, issueNumber },
    select: { status: true },
  });
  // 進行中の系列は、系列の巡回が担当へ知らせる
  if (rows.length === 0 || rows.some((row) => isReleaseFixActive(row.status))) return false;
  const comments = await fetchCommentsForIssue(owner, repo, issueNumber, token);
  // 進行中に担当へ知らせた先端でも、止まった後の扱いの判断は改めて求める（#5886）
  if (hasInactiveReleaseFixConflictNotice(comments.map((comment) => comment.body), input.headSha)) return false;
  await createComment(owner, repo, issueNumber, token, { body: buildInactiveReleaseFixConflictComment(input) });
  await addIssueLabels(owner, repo, issueNumber, token, ["00.check-user", "01.check-blocked"]);
  return true;
}
