import { afterEach, describe, expect, it, vi } from "vitest";

// 共有トークンはDBに無い前提（環境変数へのフォールバックを見る）。#3561
vi.mock("@/lib/db", () => ({
  db: {
    sharedToken: { findUnique: vi.fn().mockResolvedValue(null) },
    sharedTokenUsage: { create: vi.fn() },
  },
}));

const getTypeSafeUsageSummary = vi.fn();
const getTypeSafeTotalInputTokens = vi.fn();
const getTypeSafeDailyUsage = vi.fn();

vi.mock("@/lib/typesafe/usage", () => ({
  getTypeSafeUsageSummary,
  getTypeSafeTotalInputTokens,
  getTypeSafeDailyUsage,
}));

const { GET } = await import("./route");

function request(authorization?: string) {
  return new Request("http://localhost/api/typesafe/usage", {
    headers: authorization ? { authorization } : {},
  }) as unknown as Parameters<typeof GET>[0];
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

describe("GET /api/typesafe/usage", () => {
  it("設定が無ければ503を返す", async () => {
    vi.stubEnv("OPS_API_TOKEN", "");

    const response = await GET(request("Bearer token"));

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({ error: "not_configured" });
    expect(getTypeSafeUsageSummary).not.toHaveBeenCalled();
  });

  it("トークンが無いか一致しなければ401を返す", async () => {
    vi.stubEnv("OPS_API_TOKEN", "expected-token");

    await expect((await GET(request())).json()).resolves.toEqual({ error: "unauthorized" });
    await expect((await GET(request("Bearer incorrect"))).json()).resolves.toEqual({ error: "unauthorized" });
    expect(getTypeSafeUsageSummary).not.toHaveBeenCalled();
  });

  it("認証済みのops-dashboardへJev限定の集計をキャッシュせず返す", async () => {
    vi.stubEnv("OPS_API_TOKEN", "expected-token");
    const usage = {
      last24h: { calls: 2, inputTokens: 200 },
      last7d: { calls: 4, inputTokens: 400 },
      features: [],
    };
    getTypeSafeUsageSummary.mockReturnValue(usage);
    getTypeSafeTotalInputTokens.mockResolvedValue(12345);
    const daily = {
      dailyRecordedSince: "2026-01-01T00:00:00.000Z",
      daily: [{ date: "2026-01-02", series: [{ key: "model_pick", label: "モデルの自動選択", calls: 1, inputTokens: 10 }] }],
    };
    getTypeSafeDailyUsage.mockResolvedValue(daily);

    const response = await GET(request("Bearer expected-token"));

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual({ ...usage, ...daily, totalInputTokens: 12345 });
    expect(getTypeSafeUsageSummary).toHaveBeenCalledOnce();
  });

  it("DBから読めない項目は載せずに返す", async () => {
    vi.stubEnv("OPS_API_TOKEN", "expected-token");
    const usage = { last24h: { calls: 0, inputTokens: 0 }, last7d: { calls: 0, inputTokens: 0 }, features: [] };
    getTypeSafeUsageSummary.mockReturnValue(usage);
    getTypeSafeTotalInputTokens.mockResolvedValue(undefined);
    getTypeSafeDailyUsage.mockResolvedValue(undefined);

    const response = await GET(request("Bearer expected-token"));

    await expect(response.json()).resolves.toEqual(usage);
  });
});
