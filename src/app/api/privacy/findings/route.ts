import { NextResponse, type NextRequest } from "next/server";

import { requireUserId } from "@/lib/auth-user";
import { db } from "@/lib/db";

/**
 * 公開リポジトリで見つかった該当の一覧と、「問題なし」「要確認へ戻す」の切り替え（#6212）。
 * 対象は利用者が接続しているリポジトリに限る。
 *
 * Issue・コメントの該当（`PrivacyFinding`）とコミットの該当（`PrivacyCommitFinding`。#6213）を
 * 別の配列で返し、件数は合算する。切り替えは`kind: "commit"`でコミット側を指す。コミット側だけ
 * 「直した」（`resolved`）にもできる——Issueと違って本文の編集を検知できないため。
 */

const LIST_LIMIT = 200;

async function accessibleRepositoryNames(userId: string): Promise<string[]> {
  const rows = await db.repository.findMany({
    where: { installation: { userInstallations: { some: { userId } } } },
    select: { fullName: true },
  });
  return rows.map((row) => row.fullName);
}

export async function GET(request: NextRequest) {
  const userId = await requireUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const status = request.nextUrl.searchParams.get("status") ?? "open";
  if (!["open", "dismissed", "resolved"].includes(status)) {
    return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  }
  const repositories = await accessibleRepositoryNames(userId);
  const findings = await db.privacyFinding.findMany({
    where: { status, repositoryFullName: { in: repositories } },
    orderBy: { detectedAt: "desc" },
    take: LIST_LIMIT,
    select: {
      id: true,
      repositoryFullName: true,
      issueNumber: true,
      commentId: true,
      htmlUrl: true,
      termMatches: true,
      aiProbability: true,
      status: true,
      source: true,
      detectedAt: true,
    },
  });
  const commitFindings = await db.privacyCommitFinding.findMany({
    where: { status, repositoryFullName: { in: repositories } },
    orderBy: { detectedAt: "desc" },
    take: LIST_LIMIT,
    select: {
      id: true,
      repositoryFullName: true,
      commitSha: true,
      location: true,
      line: true,
      category: true,
      excerpt: true,
      status: true,
      source: true,
      detectedAt: true,
    },
  });
  const countWhere = { repositoryFullName: { in: repositories } };
  const [issueCounts, commitCounts] = await Promise.all([
    db.privacyFinding.groupBy({ by: ["status"], where: countWhere, _count: { _all: true } }),
    db.privacyCommitFinding.groupBy({ by: ["status"], where: countWhere, _count: { _all: true } }),
  ]);
  const counts: Record<string, number> = {};
  for (const row of [...issueCounts, ...commitCounts]) {
    counts[row.status] = (counts[row.status] ?? 0) + row._count._all;
  }
  return NextResponse.json({ findings, commitFindings, counts });
}

export async function PATCH(request: NextRequest) {
  const userId = await requireUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const payload = await request.json().catch(() => null);
  const id = payload?.id;
  const status = payload?.status;
  const isCommit = payload?.kind === "commit";
  const allowed = isCommit ? ["open", "dismissed", "resolved"] : ["open", "dismissed"];
  if (typeof id !== "string" || !allowed.includes(status)) {
    return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  }
  const repositories = await accessibleRepositoryNames(userId);
  const where = { id, repositoryFullName: { in: repositories } };
  const data = { status, dismissedAt: status === "dismissed" ? new Date() : null };
  const { count } = isCommit
    ? await db.privacyCommitFinding.updateMany({ where, data })
    : await db.privacyFinding.updateMany({ where, data });
  if (count === 0) return NextResponse.json({ error: "not_found" }, { status: 404 });
  return NextResponse.json({ ok: true });
}
