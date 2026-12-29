import { NextResponse, type NextRequest } from "next/server";

import { requireUserId } from "@/lib/auth-user";
import { db } from "@/lib/db";
import { isUniqueConstraintError } from "@/lib/prisma-error";
import {
  generateSharedTokenClientKey,
  hashSharedTokenClientKey,
  parseClientConsumer,
  parseClientNames,
  readClientNames,
} from "@/lib/shared-token-clients";
import { SHARED_TOKEN_SELF_CONSUMER } from "@/lib/shared-token-reader";

/** 共通の鍵を使い続けている利用元を数える期間 */
const LEGACY_WINDOW_DAYS = 30;

export async function GET() {
  const userId = await requireUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const since = new Date(Date.now() - LEGACY_WINDOW_DAYS * 24 * 60 * 60 * 1000);
  const [clients, legacy] = await Promise.all([
    db.sharedTokenClient.findMany({ orderBy: { consumer: "asc" } }),
    db.sharedTokenUsage.groupBy({
      by: ["consumer"],
      where: { viaClientKey: false, usedAt: { gte: since }, consumer: { not: SHARED_TOKEN_SELF_CONSUMER } },
      _max: { usedAt: true },
    }),
  ]);
  return NextResponse.json({
    clients: clients.map((client) => ({
      id: client.id,
      consumer: client.consumer,
      readableNames: readClientNames(client.readableNames),
      writableNames: readClientNames(client.writableNames),
      lastUsedAt: client.lastUsedAt?.toISOString() ?? null,
    })),
    legacyConsumers: legacy
      .flatMap((group) => (group._max.usedAt ? [{ consumer: group.consumer, lastUsedAt: group._max.usedAt.toISOString() }] : []))
      .sort((a, b) => a.consumer.localeCompare(b.consumer)),
  });
}

/** 鍵を発行する。値はこの応答でだけ返し、保存するのはハッシュだけ */
export async function POST(request: NextRequest) {
  const userId = await requireUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  const consumer = parseClientConsumer(body?.consumer);
  const readableNames = parseClientNames(body?.readableNames ?? []);
  const writableNames = parseClientNames(body?.writableNames ?? []);
  if (!consumer || !readableNames || !writableNames) {
    return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  }

  const key = generateSharedTokenClientKey();
  try {
    await db.sharedTokenClient.create({
      data: { consumer, keyHash: hashSharedTokenClientKey(key), readableNames, writableNames },
    });
  } catch (error) {
    if (isUniqueConstraintError(error)) return NextResponse.json({ error: "duplicate_consumer" }, { status: 409 });
    throw error;
  }
  return NextResponse.json({ key }, { status: 201 });
}
