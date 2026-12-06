import { NextResponse, type NextRequest } from "next/server";

import { requireUserId } from "@/lib/auth-user";
import { db } from "@/lib/db";

/**
 * 実描画したウィジェットの画像を返す（#6025）。そのリポジトリを見られるユーザーにだけ配る。
 * 行は書き出しのたびに作り直す（IDが変わる）ので、同じURLの中身は変わらない＝長くキャッシュしてよい
 */
const ID = /^[a-z0-9]{20,32}$/;

export async function GET(_request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const userId = await requireUserId();
  if (!userId) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const { id } = await params;
  if (!ID.test(id)) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  const snapshot = await db.iosWidgetSnapshot.findFirst({
    where: { id, repository: { installation: { userInstallations: { some: { userId } } } } },
    select: { png: true },
  });
  if (!snapshot) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  return new NextResponse(Buffer.from(snapshot.png), {
    headers: {
      "Content-Type": "image/png",
      "Cache-Control": "private, max-age=31536000, immutable",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
