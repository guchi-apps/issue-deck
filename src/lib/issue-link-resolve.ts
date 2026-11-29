import { db } from "@/lib/db";
import { getInstallationToken } from "@/lib/github/app-auth";
import { fetchIssue } from "@/lib/github/issues-api";
import { upsertIssueFromWebhookPayload } from "@/lib/github/sync-issues";
import type { IssueLinkTarget } from "@/lib/issue-link";
import { isPreviewMode } from "@/lib/preview-mode";

export type IssueLinkResolution =
  /** 詳細を開ける */
  | { kind: "found"; githubIssueId: bigint }
  /** このユーザーが管理しているリポジトリではない。外部へのリンクも出さない */
  | { kind: "unmanaged" }
  /** 管理対象だが、まだ取り込めていない（GitHubに無い・PRの番号・取得失敗） */
  | { kind: "not-synced"; githubUrl: string };

/**
 * 同期済みならDBから引き、未同期（起票直後など）ならその場でGitHubから1件取り込む（#5733）。
 */
export async function resolveIssueLink(
  userId: string,
  { owner, repo, number }: IssueLinkTarget,
): Promise<IssueLinkResolution> {
  const repository = await db.repository.findFirst({
    where: {
      fullName: `${owner}/${repo}`,
      installation: { userInstallations: { some: { userId } } },
    },
    include: { installation: true },
  });
  if (!repository) return { kind: "unmanaged" };

  const existing = await db.issue.findUnique({
    where: { repositoryId_number: { repositoryId: repository.id, number } },
    select: { githubIssueId: true },
  });
  if (existing) return { kind: "found", githubIssueId: existing.githubIssueId };

  // URLの値ではなくDBの値から組み立てる
  const githubUrl = `https://github.com/${repository.fullName}/issues/${number}`;
  const notSynced = { kind: "not-synced", githubUrl } as const;
  // 確認環境（`PREVIEW_MODE`）からはDBへ書かない
  if (isPreviewMode()) return notSynced;

  try {
    const token = await getInstallationToken(repository.installation.installationId);
    const raw = await fetchIssue(repository.ownerLogin, repository.name, number, token);
    // PRは一覧の対象外。移管されたIssueはリダイレクト先が返るので、番号の指す相手が違えば取り込まない
    if (!raw || raw.pull_request) return notSynced;
    if (raw.html_url.toLowerCase() !== githubUrl.toLowerCase()) return notSynced;

    await upsertIssueFromWebhookPayload(repository.id, raw);
    return { kind: "found", githubIssueId: BigInt(raw.id) };
  } catch (error) {
    console.error(`[issue-link] Issueの取り込みに失敗しました（${repository.fullName}#${number}）`, error);
    return notSynced;
  }
}
