import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { flushBucketToDb } from "@/lib/claude/api-usage-persistence";

type Where = {
  startedAt?: { gte?: Date; lt?: Date };
  endedAt?: { gte: Date };
  model?: { startsWith: string };
  models?: { contains: string };
  NOT?: Where;
  OR?: Where[];
};
type Row = Record<string, unknown>;

// 削除と抽出の条件が効くことを確かめるため、使う条件だけを解釈するメモリ上のDB
const store = vi.hoisted(() => ({ buckets: [] as Row[], sessions: [] as Row[] }));

function matches(row: Row, where: Where): boolean {
  const time = (key: string) => (row[key] as Date).getTime();
  if (where.OR && !where.OR.some((condition) => matches(row, condition))) return false;
  if (where.NOT && matches(row, where.NOT)) return false;
  if (where.startedAt?.gte && time("startedAt") < where.startedAt.gte.getTime()) return false;
  if (where.startedAt?.lt && time("startedAt") >= where.startedAt.lt.getTime()) return false;
  if (where.endedAt && time("endedAt") < where.endedAt.gte.getTime()) return false;
  if (where.model && !(row.model as string).startsWith(where.model.startsWith)) return false;
  if (where.models && !(row.models as string).includes(where.models.contains)) return false;
  return true;
}

function table(rows: () => Row[]) {
  return {
    findMany: async ({ where }: { where: Where }) => rows().filter((row) => matches(row, where)),
    findFirst: async ({ where }: { where: Where }) =>
      rows()
        .filter((row) => matches(row, where))
        .sort((a, b) => (a.startedAt as Date).getTime() - (b.startedAt as Date).getTime())[0] ?? null,
  };
}

vi.mock("@/lib/db", () => ({
  db: {
    // 共有トークンはDBに無い前提（環境変数へのフォールバックを見る）
    sharedToken: { findUnique: vi.fn().mockResolvedValue(null) },
    sharedTokenUsage: { create: vi.fn() },
    claudeApiUsageBucket: {
      ...table(() => store.buckets),
      upsert: async () => {},
      deleteMany: async ({ where }: { where: Where }) => {
        store.buckets = store.buckets.filter((row) => !matches(row, where));
      },
    },
    sessionUsage: table(() => store.sessions),
    $transaction: async (operations: Promise<unknown>[]) => Promise.all(operations),
  },
}));

const { GET } = await import("./route");

const NOW = new Date("2026-12-05T12:00:00.000Z");
const DAY = 24 * 60 * 60_000;
const daysAgo = (days: number) => new Date(NOW.getTime() - days * DAY);

function bucket(days: number, overrides: Row = {}): Row {
  return {
    startedAt: daysAgo(days),
    feature: "comment_summary",
    model: "api-credit/claude-opus-5",
    calls: 2,
    inputTokens: 1_000_000,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    ...overrides,
  };
}

function session(days: number, overrides: Row = {}): Row {
  return {
    startedAt: daysAgo(days),
    endedAt: daysAgo(days),
    models: JSON.stringify(["api-credit/claude-opus-5"]),
    responses: 3,
    costUsd: 1.5,
    inputTokens: BigInt(10),
    cacheCreate5mTokens: BigInt(0),
    cacheCreate1hTokens: BigInt(0),
    cacheReadTokens: BigInt(0),
    outputTokens: BigInt(10),
    ...overrides,
  };
}

function get(since?: string, authorization = "Bearer expected-token") {
  const query = since === undefined ? "" : `?since=${encodeURIComponent(since)}`;
  return GET(
    new Request(`http://localhost/api/api-credit/usage${query}`, {
      headers: { authorization },
    }) as unknown as Parameters<typeof GET>[0],
  );
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  vi.stubEnv("OPS_API_TOKEN", "expected-token");
  store.buckets = [];
  store.sessions = [];
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("GET /api/api-credit/usage", () => {
  it("設定が無ければ503、トークンが違えば401を返す", async () => {
    const wrong = await get(daysAgo(1).toISOString(), "Bearer incorrect");
    expect(wrong.status).toBe(401);
    await expect(wrong.json()).resolves.toEqual({ error: "unauthorized" });

    vi.stubEnv("OPS_API_TOKEN", "");
    const unconfigured = await get(daysAgo(1).toISOString());
    expect(unconfigured.status).toBe(503);
    await expect(unconfigured.json()).resolves.toEqual({ error: "not_configured" });
  });

  it.each([undefined, "", "yesterday", "2", "2026-13-01T00:00:00Z"])("読めないsince（%s）は400を返す", async (since) => {
    expect((await get(since)).status).toBe(400);
  });

  it("記録が無ければ0とrecordedSince: nullを返す", async () => {
    const response = await get("2026-11-18T00:00:00Z");

    expect(response.headers.get("Cache-Control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual({
      since: "2026-11-18T00:00:00.000Z",
      spentUsd: 0,
      calls: 0,
      unpricedCalls: 0,
      asOf: NOW.toISOString(),
      recordedSince: null,
    });
  });

  it("クレジット実行分だけを合算し、書き出しの掃除後も7日より前の分が残る", async () => {
    store.buckets = [
      bucket(30),
      bucket(30, { model: "claude-opus-5" }),
      bucket(1, { model: "claude-opus-5" }),
      bucket(40),
    ];
    store.sessions = [session(20), session(20, { models: JSON.stringify(["claude-opus-5"]), costUsd: 99 })];

    await flushBucketToDb({ startedAt: NOW.getTime(), entries: [] }, NOW.getTime());
    const response = await get(daysAgo(35).toISOString());

    // バケットはOpus 5の入力100万トークン（$5）と、セッションの$1.5
    await expect(response.json()).resolves.toMatchObject({
      spentUsd: 6.5,
      calls: 5,
      unpricedCalls: 0,
      recordedSince: daysAgo(40).toISOString(),
    });
    expect(store.buckets.map((row) => row.model)).toEqual([
      "api-credit/claude-opus-5",
      "claude-opus-5",
      "api-credit/claude-opus-5",
    ]);
  });

  it("単価の分からない分は金額に含めず件数で返す", async () => {
    store.buckets = [bucket(1, { model: "api-credit/claude-unknown" })];
    store.sessions = [
      session(1, { models: JSON.stringify(["api-credit/claude-unknown"]), costUsd: 0 }),
      session(1, { models: JSON.stringify(["api-credit/claude-opus-5", "api-credit/claude-unknown"]) }),
    ];

    await expect((await get(daysAgo(2).toISOString())).json()).resolves.toMatchObject({
      spentUsd: 1.5,
      calls: 8,
      unpricedCalls: 6,
    });
  });

  it("途中でサブスク枠へ切り替えたセッションは、クレジット分だけを数える（#6286）", async () => {
    store.sessions = [
      session(1, {
        models: JSON.stringify(["api-credit/claude-opus-5", "claude-opus-5"]),
        responses: 10,
        costUsd: 9,
        apiCreditCostUsd: 6,
        apiCreditResponses: 4,
      }),
    ];

    await expect((await get(daysAgo(2).toISOString())).json()).resolves.toMatchObject({
      spentUsd: 6,
      calls: 4,
      unpricedCalls: 0,
    });
  });

  it("recordedSinceはアプリ内AIの保持期間より前へさかのぼらない", async () => {
    store.sessions = [session(100)];

    await expect((await get(daysAgo(35).toISOString())).json()).resolves.toMatchObject({
      spentUsd: 0,
      recordedSince: daysAgo(62).toISOString(),
    });
  });
});
