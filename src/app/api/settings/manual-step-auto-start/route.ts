import { NextResponse, type NextRequest } from "next/server";

import { requireUserId } from "@/lib/auth-user";
import { db } from "@/lib/db";

/**
 * 「手作業を自動で始める」の設定（#6678）。画面の設定から読み書きする口。
 * 読む側（pollerの巡回）はDBを直接読む（`manual-step-auto-start-run.ts`）。
 */
export async function GET() {
  if (!(await requireUserId())) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const setting = await db.appSetting.findUnique({
    where: { id: 1 },
    select: { manualStepAutoStartEnabled: true },
  });
  return NextResponse.json({ manualStepAutoStartEnabled: setting?.manualStepAutoStartEnabled ?? true });
}

export async function PATCH(request: NextRequest) {
  if (!(await requireUserId())) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const enabled = (await request.json().catch(() => null))?.manualStepAutoStartEnabled;
  if (typeof enabled !== "boolean") {
    return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  }
  await db.appSetting.upsert({
    where: { id: 1 },
    create: { id: 1, manualStepAutoStartEnabled: enabled },
    update: { manualStepAutoStartEnabled: enabled },
  });
  return NextResponse.json({ manualStepAutoStartEnabled: enabled });
}
