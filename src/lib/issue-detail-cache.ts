import type { Prisma } from "@prisma/client";

import { db } from "@/lib/db";
import type { GithubApiComment } from "@/lib/github/issues-api";
import type { IssuePullRequest } from "@/types/pull-request";

/**
 * Issue詳細を開いた直後に出すための、GitHubの写し（#6669）。
 *
 * **正はGitHubのまま**で、画面はこの写しを先に描いてから、取り直した内容へ置き換える。
 * そのため読み書きの失敗はすべて握りつぶす——写しが無い・古いのは「表示が遅くなる」だけで、
 * 本来の取得やWebhookの処理を止める理由にならない。
 */

/** 表示（`mapComment`）に使う項目だけを残す。ユーザー情報などの丸ごとは持たない */
function slim(comment: GithubApiComment): GithubApiComment {
  return {
    id: comment.id,
    user: comment.user ? { login: comment.user.login, type: comment.user.type } : null,
    author_association: comment.author_association,
    body: comment.body,
    created_at: comment.created_at,
    html_url: comment.html_url,
    reactions: { "+1": comment.reactions?.["+1"] ?? 0 },
  };
}

async function read(repositoryId: string, issueNumber: number) {
  try {
    return await db.issueDetailCache.findUnique({
      where: { repositoryId_issueNumber: { repositoryId, issueNumber } },
    });
  } catch (error) {
    console.warn("[issue-detail-cache] 保存した内容を読めませんでした", error);
    return null;
  }
}

async function write(
  repositoryId: string,
  issueNumber: number,
  data: { comments?: Prisma.InputJsonValue; pullRequests?: Prisma.InputJsonValue },
) {
  try {
    await db.issueDetailCache.upsert({
      where: { repositoryId_issueNumber: { repositoryId, issueNumber } },
      create: { repositoryId, issueNumber, ...data },
      update: data,
    });
  } catch (error) {
    console.warn("[issue-detail-cache] 内容を保存できませんでした", error);
  }
}

/** 保存が無ければ`null`（「コメント0件」の`[]`とは区別する） */
export async function readCachedComments(
  repositoryId: string,
  issueNumber: number,
): Promise<GithubApiComment[] | null> {
  const row = await read(repositoryId, issueNumber);
  return Array.isArray(row?.comments) ? (row.comments as unknown as GithubApiComment[]) : null;
}

export async function saveCachedComments(
  repositoryId: string,
  issueNumber: number,
  comments: GithubApiComment[],
) {
  await write(repositoryId, issueNumber, {
    comments: comments.map(slim) as unknown as Prisma.InputJsonValue,
  });
}

/**
 * Webhookの`issue_comment`を写しへ反映する。**写しがまだ無いIssueには作らない**
 * （1件だけの一覧を「全件」として出してしまうため）。
 *
 * 同じIssueへの配信が重なると片方が落ちうるが、次に開いたときの取り直しで全件が入れ直る。
 */
export async function applyCommentEventToCache(
  repositoryId: string,
  issueNumber: number,
  action: string,
  comment: Partial<GithubApiComment>,
) {
  if (typeof comment.id !== "number") return;
  const cached = await readCachedComments(repositoryId, issueNumber);
  if (!cached) return;

  const rest = cached.filter((c) => c.id !== comment.id);
  if (action === "deleted") {
    await saveCachedComments(repositoryId, issueNumber, rest);
    return;
  }
  if (action !== "created" && action !== "edited") return;
  // GitHubの一覧と同じ作成順。idは作成順に増える
  const next = [...rest, comment as GithubApiComment].sort((a, b) => a.id - b.id);
  await saveCachedComments(repositoryId, issueNumber, next);
}

export async function readCachedPullRequests(
  repositoryId: string,
  issueNumber: number,
): Promise<IssuePullRequest[] | null> {
  const row = await read(repositoryId, issueNumber);
  return Array.isArray(row?.pullRequests)
    ? (row.pullRequests as unknown as IssuePullRequest[])
    : null;
}

export async function saveCachedPullRequests(
  repositoryId: string,
  issueNumber: number,
  pullRequests: IssuePullRequest[],
) {
  await write(repositoryId, issueNumber, {
    pullRequests: pullRequests as unknown as Prisma.InputJsonValue,
  });
}
