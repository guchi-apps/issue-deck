import { NextResponse, type NextRequest } from "next/server";

import { requireUserId } from "@/lib/auth-user";
import { db } from "@/lib/db";

/**
 * 公開リポジトリで見つかった該当の一覧と、「問題なし」「要確認へ戻す」の切り替え（#6212）。
 * 対象は利用者が接続しているリポジトリに限る。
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
  const counts = await db.privacyFinding.groupBy({
    by: ["status"],
    where: { repositoryFullName: { in: repositories } },
    _count: { _all: true },
  });
  return NextResponse.json({
    findings,
    counts: Object.fromEntries(counts.map((row) => [row.status, row._count._all])),
  });
}

export async function PATCH(request: NextRequest) {
  const userId = await requireUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const payload = await request.json().catch(() => null);
  const id = payload?.id;
  const status = payload?.status;
  if (typeof id !== "string" || (status !== "open" && status !== "dismissed")) {
    return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  }
  const repositories = await accessibleRepositoryNames(userId);
  const { count } = await db.privacyFinding.updateMany({
    where: { id, repositoryFullName: { in: repositories } },
    data: { status, dismissedAt: status === "dismissed" ? new Date() : null },
  });
  if (count === 0) return NextResponse.json({ error: "not_found" }, { status: 404 });
  return NextResponse.json({ ok: true });
}
