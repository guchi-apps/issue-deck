/**
 * 既存のIssue・コメントの一括点検（#6212）。公開リポジトリ1件ぶんを、区切りながら少しずつ進める。
 *
 * **1回の呼び出しで全部はやらない。** issue-deck自身のように数千件のIssue・数万件のコメントを持つ
 * リポジトリがあり、1リクエストで回すとタイムアウトする。画面が`cursor`を受け取って呼び直す。
 *
 * - Issue: DBの`Issue`（タイトル＋本文）を`ISSUE_BATCH`件ずつ読む
 * - コメント: **本文はDBに無い**（`docs/code-map.md`「コメントはキャッシュせず、都度GitHub APIから
 *   取得する」）ので、`GET /repos/{owner}/{repo}/issues/comments`をページングして読む。PRの会話の
 *   コメントも同じ一覧に入る（PRも公開されているので対象に含める）
 *
 * Jevは手掛かり語を含む本文か語に当たった本文だけに送る（`inspectPrivacy`の`ai: "hint"`）。
 */

import { db } from "@/lib/db";
import { getInstallationToken } from "@/lib/github/app-auth";
import { GITHUB_API, githubFetch } from "@/lib/github/request";
import {
  inspectPrivacy,
  issuePrivacyText,
  loadPrivacyTermValues,
  recordPrivacyFinding,
  type PrivacyTarget,
} from "@/lib/privacy/check";

const ISSUE_BATCH = 200;
const COMMENT_PAGES_PER_CALL = 5;
const COMMENT_PAGE_SIZE = 100;
const AI_CONCURRENCY = 6;

export type PrivacyScanCursor = { phase: "issues"; offset: number } | { phase: "comments"; page: number };

export type PrivacyScanStep = {
  scannedIssues: number;
  scannedComments: number;
  /** 新しく要確認になった件数 */
  opened: number;
  /** 続きがあれば次に渡すカーソル。終わったらnull */
  next: PrivacyScanCursor | null;
};

export function parsePrivacyScanCursor(value: unknown): PrivacyScanCursor | null {
  if (value === undefined || value === null) return { phase: "issues", offset: 0 };
  if (typeof value !== "object") return null;
  const cursor = value as Record<string, unknown>;
  if (cursor.phase === "issues" && Number.isInteger(cursor.offset) && (cursor.offset as number) >= 0) {
    return { phase: "issues", offset: cursor.offset as number };
  }
  if (cursor.phase === "comments" && Number.isInteger(cursor.page) && (cursor.page as number) >= 1) {
    return { phase: "comments", page: cursor.page as number };
  }
  return null;
}

/** 並びを保ったまま、同時実行数を絞って回す */
async function mapLimit<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next++];
      await fn(item);
    }
  });
  await Promise.all(workers);
}

/** `https://api.github.com/repos/o/r/issues/123`の末尾の番号 */
export function issueNumberFromApiUrl(url: string): number | null {
  const match = /\/issues\/(\d+)$/.exec(url);
  return match ? Number(match[1]) : null;
}

type ScanItem = { target: PrivacyTarget; text: string };

async function scanItems(items: readonly ScanItem[]): Promise<number> {
  const terms = await loadPrivacyTermValues();
  let opened = 0;
  await mapLimit(items, AI_CONCURRENCY, async ({ target, text }) => {
    const inspection = await inspectPrivacy(text, { ai: "hint", terms });
    const outcome = await recordPrivacyFinding(target, text, inspection, "scan");
    if (outcome === "opened") opened += 1;
  });
  return opened;
}

export async function runPrivacyScanStep(
  repository: { id: string; fullName: string; installationId: number },
  cursor: PrivacyScanCursor,
): Promise<PrivacyScanStep> {
  if (cursor.phase === "issues") {
    const issues = await db.issue.findMany({
      where: { repositoryId: repository.id },
      orderBy: { number: "asc" },
      skip: cursor.offset,
      take: ISSUE_BATCH,
      select: { number: true, title: true, body: true, htmlUrl: true },
    });
    const opened = await scanItems(
      issues.map((issue) => ({
        target: {
          repositoryFullName: repository.fullName,
          issueNumber: issue.number,
          commentId: null,
          htmlUrl: issue.htmlUrl,
        },
        text: issuePrivacyText(issue),
      })),
    );
    const next: PrivacyScanCursor =
      issues.length < ISSUE_BATCH ? { phase: "comments", page: 1 } : { phase: "issues", offset: cursor.offset + issues.length };
    return { scannedIssues: issues.length, scannedComments: 0, opened, next };
  }

  const token = await getInstallationToken(repository.installationId);
  let page = cursor.page;
  let scannedComments = 0;
  let opened = 0;
  for (let i = 0; i < COMMENT_PAGES_PER_CALL; i++, page++) {
    const url = `${GITHUB_API}/repos/${repository.fullName}/issues/comments?per_page=${COMMENT_PAGE_SIZE}&page=${page}&sort=created&direction=asc`;
    const response = await githubFetch(url, token);
    if (!response.ok) throw new Error(`コメントを取得できませんでした（HTTP ${response.status}）`);
    const comments = (await response.json()) as { id: number; html_url: string; issue_url: string; body: string | null }[];
    const items: ScanItem[] = [];
    for (const comment of comments) {
      const issueNumber = issueNumberFromApiUrl(comment.issue_url);
      if (issueNumber === null) continue;
      items.push({
        target: {
          repositoryFullName: repository.fullName,
          issueNumber,
          commentId: String(comment.id),
          htmlUrl: comment.html_url,
        },
        text: comment.body ?? "",
      });
    }
    opened += await scanItems(items);
    scannedComments += comments.length;
    if (comments.length < COMMENT_PAGE_SIZE) {
      return { scannedIssues: 0, scannedComments, opened, next: null };
    }
  }
  return { scannedIssues: 0, scannedComments, opened, next: { phase: "comments", page } };
}
