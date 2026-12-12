import { NextResponse, type NextRequest } from "next/server";

import { requireUserId } from "@/lib/auth-user";
import { db } from "@/lib/db";
import { inspectPrivacy, isPrivacyHit } from "@/lib/privacy/check";

/**
 * 起票前の点検（#6212）。Issue作成画面が書きかけの本文を送り、公開リポジトリなら
 * 伏せたい語・勤務先を連想させる記述の有無を返す。**作成は止めない**（警告だけ）。
 *
 * 非公開リポジトリは点検しない（`isPublic: false`で返す）。
 */

const MAX_TEXT_LENGTH = 65_536;

export async function POST(request: NextRequest) {
  const userId = await requireUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const payload = await request.json().catch(() => null);
  const repositoryFullName = payload?.repositoryFullName;
  const text = payload?.text;
  if (typeof repositoryFullName !== "string" || typeof text !== "string" || text.length > MAX_TEXT_LENGTH) {
    return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  }

  const repository = await db.repository.findFirst({
    where: { fullName: repositoryFullName, installation: { userInstallations: { some: { userId } } } },
    select: { private: true },
  });
  if (!repository) return NextResponse.json({ error: "not_found" }, { status: 404 });
  if (repository.private) {
    return NextResponse.json({ isPublic: false, hit: false, termMatches: [], aiProbability: null });
  }

  const inspection = await inspectPrivacy(text);
  return NextResponse.json({ isPublic: true, hit: isPrivacyHit(inspection), ...inspection });
}
