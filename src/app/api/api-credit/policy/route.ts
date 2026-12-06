import { NextResponse, type NextRequest } from "next/server";

import { requireUserId } from "@/lib/auth-user";
import { readApiCreditPolicy } from "@/lib/claude/credit";
import { parseApiCreditMode } from "@/lib/claude/credit-policy";
import { db } from "@/lib/db";
import { previewModeGuard } from "@/lib/preview-mode";

/**
 * 実行状況のClaude Code詳細ダイアログが読む・切り替える、APIクレジットの使いどころ（#6011）。
 *
 * GETは選んだモード・キーの登録有無・いまの判定と枠の進み具合を返す。枠の値は最後に見たものを
 * 読むだけで、探りは送らない。PUTはモードだけを書き換える。認証はSupabaseのログインセッション。
 */
export async function GET() {
  const userId = await requireUserId();
  if (!userId) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  return NextResponse.json(await readApiCreditPolicy(), { headers: { "Cache-Control": "no-store" } });
}

export async function PUT(request: NextRequest) {
  const guarded = previewModeGuard();
  if (guarded) return guarded;

  const userId = await requireUserId();
  if (!userId) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const payload = await request.json().catch(() => null);
  const mode = parseApiCreditMode(payload?.mode);
  if (!mode) {
    return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  }

  await db.appSetting.upsert({
    where: { id: 1 },
    create: { id: 1, claudeCreditMode: mode },
    update: { claudeCreditMode: mode },
  });
  return NextResponse.json(await readApiCreditPolicy(), { headers: { "Cache-Control": "no-store" } });
}
