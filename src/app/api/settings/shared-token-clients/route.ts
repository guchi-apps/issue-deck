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
  const [clients, legacy, keyed] = await Promise.all([
    db.sharedTokenClient.findMany({ orderBy: { consumer: "asc" } }),
    db.sharedTokenUsage.groupBy({
      by: ["consumer"],
      where: { viaClientKey: false, usedAt: { gte: since }, consumer: { not: SHARED_TOKEN_SELF_CONSUMER } },
      _max: { usedAt: true },
    }),
    db.sharedTokenUsage.groupBy({ by: ["consumer"], where: { viaClientKey: true }, _min: { usedAt: true } }),
  ]);

  // 鍵の`lastUsedAt`は名前の許可を調べる前に更新されるので使わず、成功した利用記録で判定する（#6620）。
  // 鍵での最初の成功より後に共通の鍵の記録があれば、まだ残っている経路がある
  const keyedConsumers = new Set(clients.map((client) => client.consumer));
  const firstKeyedAt = new Map(
    keyed.flatMap((group) => (group._min.usedAt ? [[group.consumer.toLowerCase(), group._min.usedAt] as const] : [])),
  );
  const legacyUsages = legacy
    .flatMap((group) => (group._max.usedAt ? [{ consumer: group.consumer, usedAt: group._max.usedAt }] : []))
    .sort((a, b) => a.consumer.localeCompare(b.consumer))
    .map(({ consumer, usedAt }) => {
      const name = consumer.toLowerCase();
      const first = keyedConsumers.has(name) ? firstKeyedAt.get(name) : undefined;
      return { consumer, lastUsedAt: usedAt.toISOString(), switched: first !== undefined && usedAt < first };
    });
  const pick = (switched: boolean) =>
    legacyUsages.filter((u) => u.switched === switched).map(({ consumer, lastUsedAt }) => ({ consumer, lastUsedAt }));

  return NextResponse.json({
    clients: clients.map((client) => ({
      id: client.id,
      consumer: client.consumer,
      readableNames: readClientNames(client.readableNames, "read"),
      writableNames: readClientNames(client.writableNames, "write"),
      lastUsedAt: client.lastUsedAt?.toISOString() ?? null,
    })),
    legacyConsumers: pick(false),
    switchedConsumers: pick(true),
  });
}

/** 鍵を発行する。値はこの応答でだけ返し、保存するのはハッシュだけ */
export async function POST(request: NextRequest) {
  const userId = await requireUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  const consumer = parseClientConsumer(body?.consumer);
  const readableNames = parseClientNames(body?.readableNames ?? [], "read");
  const writableNames = parseClientNames(body?.writableNames ?? [], "write");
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
