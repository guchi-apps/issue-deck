import { NextResponse, type NextRequest } from "next/server";

import { requireUserId } from "@/lib/auth-user";
import { db } from "@/lib/db";
import { loadPostReleaseChecklists } from "@/lib/publish-flow/post-release-check-run";

/**
 * 公開後の確認チェックリスト一覧（#6815）。
 *
 * - `GET /api/repositories/publish-flow/checklists`: アクセス可能な全リポジトリの`done`公開のチェックリスト
 * - `?pendingOnly=1`: 未確認項目が残るリリースだけに絞る（「あなたの番」作業待ち用）
 * - `?repo=owner/name`: 1リポジトリだけに絞る
 */
export async function GET(request: NextRequest) {
  const userId = await requireUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const search = request.nextUrl.searchParams;
  const repoParam = search.get("repo");
  const onlyPending = search.get("pendingOnly") === "1";

  const repositories = await db.repository.findMany({
    where: {
      archived: false,
      ...(repoParam ? { fullName: repoParam } : {}),
      installation: { userInstallations: { some: { userId } } },
    },
    select: { fullName: true },
  });
  const checklists = await loadPostReleaseChecklists({
    repositoryFullNames: repositories.map((r) => r.fullName),
    onlyPending,
  });
  return NextResponse.json({ checklists }, { headers: { "Cache-Control": "no-store" } });
}
