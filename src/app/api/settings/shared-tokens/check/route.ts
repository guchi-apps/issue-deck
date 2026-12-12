import { after, NextResponse } from "next/server";

import { requireUserId } from "@/lib/auth-user";
import { getSharedTokenCheckProgress, startSharedTokenCheck } from "@/lib/shared-token-usage-check";

/** 全トークンの使用状況チェックを始める（#6294）。40件で数分かかるので応答の後で順に調べる */
export async function POST() {
  const userId = await requireUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const run = startSharedTokenCheck();
  if (!run) return NextResponse.json({ error: "already_running" }, { status: 409 });
  after(run);
  return NextResponse.json({ check: getSharedTokenCheckProgress() }, { status: 202 });
}
