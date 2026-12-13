import { Prisma } from "@prisma/client";
import { NextResponse, type NextRequest } from "next/server";

import { requireUserId } from "@/lib/auth-user";
import { decryptSecret } from "@/lib/crypto/secret-cipher";
import { db } from "@/lib/db";
import { parseSharedTokenDetails } from "@/lib/shared-tokens";

export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const userId = await requireUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const { id } = await params;
  const row = await db.sharedToken.findUnique({ where: { id }, select: { encryptedValue: true } });
  if (!row) return NextResponse.json({ error: "not_found" }, { status: 404 });

  return NextResponse.json({ value: decryptSecret(row.encryptedValue) });
}

/**
 * 後から直せる項目（説明・1Password参照先・想定される利用元）を更新する（#4998・#6294）。
 * 指定されたキーだけを書き換える。名前と値は、利用側が名前で取得するためここでは変えない
 */
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const userId = await requireUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const details = parseSharedTokenDetails(await request.json().catch(() => null));
  if (!details) return NextResponse.json({ error: "invalid_request" }, { status: 400 });

  const { expectedConsumers, ...texts } = details;
  const { id } = await params;
  const { count } = await db.sharedToken.updateMany({
    where: { id },
    data: {
      ...texts,
      ...(expectedConsumers
        ? { expectedConsumers: expectedConsumers.length > 0 ? expectedConsumers : Prisma.DbNull }
        : {}),
    },
  });
  if (count === 0) return NextResponse.json({ error: "not_found" }, { status: 404 });
  return NextResponse.json(details);
}

export async function DELETE(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const userId = await requireUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const { id } = await params;
  await db.sharedToken.deleteMany({ where: { id } });
  return NextResponse.json({ ok: true });
}
