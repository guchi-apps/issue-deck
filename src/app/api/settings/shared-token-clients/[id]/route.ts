import { NextResponse, type NextRequest } from "next/server";

import { requireUserId } from "@/lib/auth-user";
import { db } from "@/lib/db";
import { generateSharedTokenClientKey, hashSharedTokenClientKey, parseClientNames } from "@/lib/shared-token-clients";

type Context = { params: Promise<{ id: string }> };

/** 許可する名前を書き換える */
export async function PATCH(request: NextRequest, { params }: Context) {
  const userId = await requireUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  const readableNames = parseClientNames(body?.readableNames, "read");
  const writableNames = parseClientNames(body?.writableNames, "write");
  if (!readableNames || !writableNames) return NextResponse.json({ error: "invalid_request" }, { status: 400 });

  const { id } = await params;
  const { count } = await db.sharedTokenClient.updateMany({ where: { id }, data: { readableNames, writableNames } });
  if (count === 0) return NextResponse.json({ error: "not_found" }, { status: 404 });
  return NextResponse.json({ ok: true });
}

/** 鍵を作り直す。古い鍵はその場で使えなくなる */
export async function POST(_request: NextRequest, { params }: Context) {
  const userId = await requireUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const { id } = await params;
  const key = generateSharedTokenClientKey();
  const { count } = await db.sharedTokenClient.updateMany({
    where: { id },
    data: { keyHash: hashSharedTokenClientKey(key), lastUsedAt: null },
  });
  if (count === 0) return NextResponse.json({ error: "not_found" }, { status: 404 });
  return NextResponse.json({ key });
}

export async function DELETE(_request: NextRequest, { params }: Context) {
  const userId = await requireUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const { id } = await params;
  await db.sharedTokenClient.deleteMany({ where: { id } });
  return NextResponse.json({ ok: true });
}
