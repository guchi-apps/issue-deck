import { NextResponse, type NextRequest } from "next/server";

import { requireUserId } from "@/lib/auth-user";
import { db } from "@/lib/db";
import { loadPublicationReviewOptions } from "@/lib/dispatch/publication-review-options";
import { supportsPublishFlow } from "@/lib/publish-flow/branch";

/** 公開の確認に出す「全体レビューのAI」（#6788）。`GET ?repo=owner/name`（複数可） */
export async function GET(request: NextRequest) {
  const userId = await requireUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const repos = request.nextUrl.searchParams.getAll("repo").filter(supportsPublishFlow);
  const accessible = await db.repository.findMany({
    where: { fullName: { in: repos }, installation: { userInstallations: { some: { userId } } } },
    select: { fullName: true },
  });
  return NextResponse.json(await loadPublicationReviewOptions(accessible.map((row) => row.fullName)), {
    headers: { "Cache-Control": "no-store" },
  });
}
