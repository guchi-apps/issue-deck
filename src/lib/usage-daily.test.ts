import { beforeEach, describe, expect, it, vi } from "vitest";

import { getDeepSeekUsage } from "@/lib/deepseek-usage";
import { getTypeSafeDailyUsage } from "@/lib/typesafe/usage";

const { findMany, findFirst } = vi.hoisted(() => ({ findMany: vi.fn(), findFirst: vi.fn() }));

vi.mock("@/lib/db", () => ({ db: { claudeApiUsageBucket: { findMany, findFirst } } }));
vi.mock("@/lib/claude/deepseek", () => ({
  readDeepSeekBalance: async () => ({ status: "not_configured" }),
}));

// 日本時間の2026-03-03 12:00
const NOW = new Date("2026-03-03T03:00:00.000Z");

function row(startedAt: string, model: string, feature = "model_pick", calls = 1) {
  return {
    startedAt: new Date(startedAt),
    feature,
    model,
    calls,
    inputTokens: calls * 100,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
  };
}

beforeEach(() => {
  findMany.mockReset();
  findFirst.mockReset();
});

describe("getDeepSeekUsageのdaily", () => {
  it("日本時間の日ごとにモデル別へ足し合わせ、単価の無いモデルの金額はnullにする", async () => {
    const rows = [
      // 日本時間では3/3の0:00。3/2のぶんより後に並ぶ
      row("2026-03-02T15:00:00.000Z", "deepseek-flash"),
      row("2026-03-02T14:55:00.000Z", "deepseek-flash", "other", 2),
      row("2026-03-02T01:00:00.000Z", "deepseek-flash", "model_pick", 3),
      row("2026-03-02T01:00:00.000Z", "deepseek-unknown"),
    ];
    findMany.mockResolvedValueOnce([]).mockResolvedValueOnce(rows);
    findFirst.mockResolvedValue({ startedAt: new Date("2026-03-02T01:00:00.000Z") });

    const usage = await getDeepSeekUsage(new Date("2026-03-03T00:00:00.000Z"), NOW);

    expect(usage.calls).toBe(0);
    expect(usage.dailyRecordedSince).toBe("2026-03-02T01:00:00.000Z");
    expect(usage.daily.map((day) => day.date)).toEqual(["2026-03-02", "2026-03-03"]);
    expect(usage.daily[0].series).toEqual([
      { key: "deepseek-flash", label: "deepseek-flash", calls: 5, inputTokens: 500, costUsd: expect.closeTo(0.000075) },
      { key: "deepseek-unknown", label: "deepseek-unknown", calls: 1, inputTokens: 100, costUsd: null },
    ]);
    // 内訳は`since`ではなく、今日を含む62日（日本時間の1/1の0:00）から
    expect(findMany.mock.calls[1][0].where.startedAt).toEqual({ gte: new Date("2025-12-31T15:00:00.000Z") });
  });
});

describe("getTypeSafeDailyUsage", () => {
  it("Jevだけを機能キーごとに返し、金額は持たない", async () => {
    findMany.mockResolvedValue([
      row("2026-03-02T01:00:00.000Z", "jev-1.13.0", "issue_suggest"),
      row("2026-03-02T02:00:00.000Z", "jev", "issue_suggest", 2),
      row("2026-03-02T02:00:00.000Z", "jevx", "model_pick"),
    ]);
    findFirst.mockResolvedValue({ startedAt: new Date("2025-01-01T00:00:00.000Z") });

    await expect(getTypeSafeDailyUsage(NOW)).resolves.toEqual({
      // 保持期間より古い行が残っていても、62日前で打ち切る
      dailyRecordedSince: "2025-12-31T03:00:00.000Z",
      daily: [
        {
          date: "2026-03-02",
          series: [{ key: "issue_suggest", label: "ラベルの選択", calls: 3, inputTokens: 300 }],
        },
      ],
    });
  });

  it("記録が無ければnullと空配列を返す", async () => {
    findMany.mockResolvedValue([]);
    findFirst.mockResolvedValue(null);

    await expect(getTypeSafeDailyUsage(NOW)).resolves.toEqual({ dailyRecordedSince: null, daily: [] });
  });

  it("DBから読めなければundefinedを返す", async () => {
    vi.spyOn(console, "error").mockImplementationOnce(() => {});
    findMany.mockRejectedValue(new Error("connection refused"));
    findFirst.mockResolvedValue(null);

    await expect(getTypeSafeDailyUsage(NOW)).resolves.toBeUndefined();
  });
});
