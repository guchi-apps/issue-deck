import { NextResponse, type NextRequest } from "next/server";

import { privacyTermCategoryLabel } from "@/lib/privacy/match";
import { parsePrivacyPrecheckPayload, precheckPrivacyForUser } from "@/lib/privacy/precheck";
import { authenticateShareToken } from "@/lib/share-token/auth";

/**
 * iOSの共有画面の起票前の点検（#6214）。**共有トークンで呼ぶ。**
 *
 * 判定はIssue作成画面の`POST /api/privacy/check`と同じ（`precheckPrivacyForUser`）。共有画面は
 * 「作成」を押したときにこれを先に呼び、該当があれば作らずに警告を出す。**作成は止めない**——
 * 「このまま作成」で`POST /api/share/issues`へ進める。点検に失敗したときも共有画面はそのまま作る。
 */
export async function POST(request: NextRequest) {
  const user = await authenticateShareToken(request.headers.get("authorization"));
  if (!user) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const payload = parsePrivacyPrecheckPayload(await request.json().catch(() => null));
  if (!payload) return NextResponse.json({ error: "invalid_request" }, { status: 400 });

  const result = await precheckPrivacyForUser(user.id, payload.repositoryFullName, payload.text);
  if (!result) return NextResponse.json({ error: "not_found" }, { status: 404 });
  // 分類の表示名はサーバーが持つ（Appへ一覧を複製しない）
  const termMatches = result.termMatches.map((match) => ({
    ...match,
    categoryLabel: privacyTermCategoryLabel(match.category),
  }));
  return NextResponse.json({ ...result, termMatches }, { headers: { "Cache-Control": "no-store" } });
}
