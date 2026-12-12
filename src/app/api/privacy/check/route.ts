import { NextResponse, type NextRequest } from "next/server";

import { requireUserId } from "@/lib/auth-user";
import { parsePrivacyPrecheckPayload, precheckPrivacyForUser } from "@/lib/privacy/precheck";

/**
 * 起票前の点検（#6212）。Issue作成画面が書きかけの本文を送り、公開リポジトリなら
 * 伏せたい語・勤務先を連想させる記述の有無を返す。**作成は止めない**（警告だけ）。
 *
 * 非公開リポジトリは点検しない（`isPublic: false`で返す）。iOSの共有画面は同じ判定を
 * `POST /api/share/privacy-check`（共有トークン）で呼ぶ（#6214）。
 */
export async function POST(request: NextRequest) {
  const userId = await requireUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const payload = parsePrivacyPrecheckPayload(await request.json().catch(() => null));
  if (!payload) return NextResponse.json({ error: "invalid_request" }, { status: 400 });

  const result = await precheckPrivacyForUser(userId, payload.repositoryFullName, payload.text);
  if (!result) return NextResponse.json({ error: "not_found" }, { status: 404 });
  return NextResponse.json(result);
}
