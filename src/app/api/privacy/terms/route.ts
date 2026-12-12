import { NextResponse, type NextRequest } from "next/server";

import { requireUserId } from "@/lib/auth-user";
import { encryptSecret } from "@/lib/crypto/secret-cipher";
import { db } from "@/lib/db";
import { clearPrivacyTermsCache, loadPrivacyTermValues } from "@/lib/privacy/check";
import { isPrivacyTermCategory, maskPrivacyTerm, normalizePrivacyTerm } from "@/lib/privacy/match";

/**
 * 公開リポジトリへ載せたくない語の登録・一覧・削除（#6212）。
 *
 * **一覧は伏せ字だけを返し、語そのものは返さない。** 登録した本人でも、画面を覗き込まれたり
 * スクリーンショットを貼ったりしたときに語が漏れないようにする。直したいときは消して登録し直す。
 */

const MAX_TERM_LENGTH = 100;

export async function GET() {
  const userId = await requireUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const rows = await db.privacyTerm.findMany({
    select: { id: true, maskedValue: true, category: true, createdAt: true },
    orderBy: { createdAt: "asc" },
  });
  return NextResponse.json({ terms: rows });
}

export async function POST(request: NextRequest) {
  const userId = await requireUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const payload = await request.json().catch(() => null);
  const value = typeof payload?.value === "string" ? payload.value.trim() : "";
  const category = payload?.category;
  if (!isPrivacyTermCategory(category) || value.length > MAX_TERM_LENGTH) {
    return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  }
  const normalized = normalizePrivacyTerm(value);
  // 1文字の語は何にでも当たるので受け付けない
  if (normalized.length < 2) return NextResponse.json({ error: "too_short" }, { status: 400 });

  const existing = await loadPrivacyTermValues(0);
  if (existing.some((term) => normalizePrivacyTerm(term.value) === normalized)) {
    return NextResponse.json({ error: "duplicate" }, { status: 409 });
  }

  const row = await db.privacyTerm.create({
    data: { encryptedValue: encryptSecret(value), maskedValue: maskPrivacyTerm(value), category },
    select: { id: true, maskedValue: true, category: true, createdAt: true },
  });
  clearPrivacyTermsCache();
  return NextResponse.json({ term: row }, { status: 201 });
}

export async function DELETE(request: NextRequest) {
  const userId = await requireUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const id = request.nextUrl.searchParams.get("id");
  if (!id) return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  const { count } = await db.privacyTerm.deleteMany({ where: { id } });
  clearPrivacyTermsCache();
  if (count === 0) return NextResponse.json({ error: "not_found" }, { status: 404 });
  return NextResponse.json({ ok: true });
}
