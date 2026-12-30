import { NextResponse, type NextRequest } from "next/server";

import { requireUserId } from "@/lib/auth-user";
import { db } from "@/lib/db";
import { generateDispatchHostKey, hashDispatchHostKey } from "@/lib/dispatch/dispatch-auth";
import { parseDispatchHostName } from "@/lib/dispatch/dispatch-job";

/** 共通の鍵の利用を「使われている」とみなす期間 */
const LEGACY_WINDOW_DAYS = 30;

/** ホストごとの鍵の一覧と、共通の鍵がまだ使われているか（#6621） */
export async function GET() {
  if (!(await requireUserId())) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const since = new Date(Date.now() - LEGACY_WINDOW_DAYS * 24 * 60 * 60 * 1000);
  const [hosts, keys, legacy] = await Promise.all([
    db.dispatchHost.findMany({ select: { name: true } }),
    db.dispatchHostKey.findMany({ select: { host: true, lastUsedAt: true } }),
    db.dispatchLegacyKeyUsage.findMany({ where: { lastUsedAt: { gte: since } } }),
  ]);
  const keyByHost = new Map(keys.map((key) => [key.host, key]));
  const legacyByHost = new Map(legacy.map((row) => [row.source, row.lastUsedAt]));
  const names = [...new Set([...hosts.map((h) => h.name), ...keyByHost.keys(), ...legacyByHost.keys()])]
    .filter((name) => name !== "")
    .sort((a, b) => a.localeCompare(b));
  return NextResponse.json({
    hosts: names.map((host) => ({
      host,
      hasKey: keyByHost.has(host),
      keyLastUsedAt: keyByHost.get(host)?.lastUsedAt?.toISOString() ?? null,
      legacyLastUsedAt: legacyByHost.get(host)?.toISOString() ?? null,
    })),
    // ホストを名乗らない呼び出しも含めた、共通の鍵の最後の利用
    legacyLastUsedAt: legacy.length
      ? new Date(Math.max(...legacy.map((row) => row.lastUsedAt.getTime()))).toISOString()
      : null,
  });
}

/** 鍵を発行する（既にあれば作り直す）。値はこの応答でだけ返し、保存するのはハッシュだけ */
export async function POST(request: NextRequest) {
  if (!(await requireUserId())) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  const host = parseDispatchHostName(body?.host);
  if (!host) return NextResponse.json({ error: "invalid_request" }, { status: 400 });

  const key = generateDispatchHostKey();
  const keyHash = hashDispatchHostKey(key);
  await db.dispatchHostKey.upsert({
    where: { host },
    create: { host, keyHash },
    update: { keyHash, lastUsedAt: null },
  });
  return NextResponse.json({ key }, { status: 201, headers: { "Cache-Control": "no-store" } });
}

export async function DELETE(request: NextRequest) {
  if (!(await requireUserId())) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const host = parseDispatchHostName(request.nextUrl.searchParams.get("host"));
  if (!host) return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  await db.dispatchHostKey.deleteMany({ where: { host } });
  return NextResponse.json({ ok: true });
}
