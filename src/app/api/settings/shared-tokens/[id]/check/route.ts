import { NextResponse, type NextRequest } from "next/server";

import { requireUserId } from "@/lib/auth-user";
import { checkSharedTokenUsage, getSharedTokenCheckProgress } from "@/lib/shared-token-usage-check";

/** 1件だけ使用状況を調べ直す（#6294） */
export async function POST(_request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const userId = await requireUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  // 全件チェック中は検索の枠が埋まっていて、応答が数分待たされる
  if (getSharedTokenCheckProgress().running) return NextResponse.json({ error: "already_running" }, { status: 409 });

  const { id } = await params;
  if (!(await checkSharedTokenUsage(id))) return NextResponse.json({ error: "not_found" }, { status: 404 });
  return NextResponse.json({ ok: true });
}
