import { db } from "@/lib/db";
import {
  getProgressStatusDef,
  matchProjectStatus,
  type ProgressStatusKey,
} from "@/lib/issue-progress";

/**
 * 進捗の問い合わせ（#991 Phase 5・#1010・#6670）。`GET /api/progress`の実体。
 *
 * 進捗の正はissue-deckのDB（`Issue.projectStatus`）なので、GitHubへは問い合わせない。
 * 各ワークフローは進捗をGitHub側から知る手段を持たず、このAPIを経由する。
 */

async function findRepositoryId(repositoryFullName: string): Promise<string | null> {
  const repository = await db.repository.findFirst({
    where: { fullName: repositoryFullName },
    select: { id: true },
  });
  return repository?.id ?? null;
}

export type IssueProgressQueryResult =
  | { available: true; status: ProgressStatusKey | null }
  /** 対象リポジトリがissue-deckに接続されていない */
  | { available: false; reason: "unknown_repository" };

/**
 * 1つのIssueの現在の進捗を返す。進捗が未設定・Issueが未取り込みなら`status: null`
 * （どちらも「進捗が始まっていない」として扱う）。
 */
export async function queryIssueProgressStatus(params: {
  repositoryFullName: string;
  issueNumber: number;
}): Promise<IssueProgressQueryResult> {
  const repositoryId = await findRepositoryId(params.repositoryFullName);
  if (!repositoryId) return { available: false, reason: "unknown_repository" };

  const issue = await db.issue.findUnique({
    where: { repositoryId_number: { repositoryId, number: params.issueNumber } },
    select: { projectStatus: true },
  });
  const status = issue?.projectStatus ?? null;
  return { available: true, status: status ? matchProjectStatus(status) : null };
}

export type IssueListQueryResult =
  | { available: true; issues: number[] }
  | { available: false; reason: "unknown_repository" };

/**
 * 指定した進捗状態にある**openな**Issueの番号を、リポジトリ単位で返す（昇順）。
 *
 * develop→mainのリリース関連ジョブ（`main-pr-in-progress`・`main-pr-merged`）が使う。
 *
 * **closedなIssueは返さない。** closedのまま`Done`以外の進捗で残っているIssue（人が直接closeした等）を
 * リリースの対象に含めると、閉じたIssueを閉じ直すだけの無駄な操作になる。
 */
export async function queryIssuesByProgressStatus(params: {
  repositoryFullName: string;
  statuses: ProgressStatusKey[];
}): Promise<IssueListQueryResult> {
  const repositoryId = await findRepositoryId(params.repositoryFullName);
  if (!repositoryId) return { available: false, reason: "unknown_repository" };

  const issues = await db.issue.findMany({
    where: {
      repositoryId,
      state: "OPEN",
      projectStatus: { in: params.statuses.map((key) => getProgressStatusDef(key).projectStatus) },
    },
    select: { number: true },
    orderBy: { number: "asc" },
  });
  return { available: true, issues: issues.map((issue) => issue.number) };
}
