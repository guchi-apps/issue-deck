import { afterEach, describe, expect, it, vi } from "vitest";

import type { ClaudeApiTotals, ClaudeApiUsageSummary } from "@/lib/claude/api-usage";
import { authorizeAiUsage, summarizeAiUsage } from "@/lib/ai-usage-export";

// 共有トークンはDBに無い前提（環境変数へのフォールバックを見る）。#3561
vi.mock("@/lib/db", () => ({
  db: {
    sharedToken: { findUnique: vi.fn().mockResolvedValue(null) },
    sharedTokenUsage: { create: vi.fn() },
  },
}));

function totals(
  calls: number,
  inputTokens: number,
  outputTokens = 0,
  cacheReadTokens = 0,
  cacheCreationTokens = 0,
): ClaudeApiTotals {
  return { calls, inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens };
}

function summary(features: ClaudeApiUsageSummary["features"]): ClaudeApiUsageSummary {
  return { measuringSince: 0, totalLast24h: totals(0, 0), totalLast7d: totals(0, 0), features };
}

describe("summarizeAiUsage", () => {
  it("api-credit/を外し、同じモデルの行を合算する（#5945）", () => {
    const result = summarizeAiUsage(
      summary([
        {
          key: "comment_summary",
          label: "コメントの要約",
          last24h: totals(0, 0),
          last7d: totals(0, 0),
          models: [
            { model: "claude-opus-5", last24h: totals(1, 10), last7d: totals(2, 20) },
            { model: "api-credit/claude-opus-5", last24h: totals(3, 30), last7d: totals(4, 40) },
          ],
        },
      ]),
    );

    expect(result.features).toHaveLength(1);
    expect(result.features[0]).toMatchObject({
      model: "claude-opus-5",
      last24h: { calls: 4, inputTokens: 40 },
      last7d: { calls: 6, inputTokens: 60 },
    });
  });

  it("長い入力の割増の行は、実在するモデルIDの行へ合算する（#6330）", () => {
    const result = summarizeAiUsage(
      summary([
        {
          key: "comment_summary",
          label: "コメントの要約",
          last24h: totals(0, 0),
          last7d: totals(0, 0),
          models: [
            { model: "claude-haiku-5-5-long-prompt", last24h: totals(1, 200_000), last7d: totals(1, 200_000) },
            { model: "claude-haiku-5-5", last24h: totals(1, 10), last7d: totals(2, 20) },
            { model: "api-credit/claude-haiku-5-5-long-prompt", last24h: totals(0, 0), last7d: totals(1, 150_000) },
          ],
        },
      ]),
    );

    expect(result.features).toHaveLength(1);
    expect(result.features[0]).toMatchObject({
      model: "claude-haiku-5-5",
      last24h: { calls: 2, inputTokens: 200_010 },
      last7d: { calls: 4, inputTokens: 350_020 },
    });
  });

  // ops-dashboardの集計（モデル別の回数は`callsByModel`が`canonicalModelId`ごとに`calls`を加算、
  // アプリ別は`summarizeApps`が`features`を合計）は加算だけなので、行をまとめても値は変わらない
  it("Haikuの行を統合しても、利用側が加算するモデル別・全体の合計は統合前と同じ（#6330）", () => {
    const models = [
      { model: "claude-haiku-5-5", last24h: totals(1, 10, 1, 2, 3), last7d: totals(2, 20, 2, 4, 6) },
      { model: "claude-haiku-5-5-long-prompt", last24h: totals(1, 200_000, 5), last7d: totals(3, 600_000, 15) },
    ];
    const feature = (entries: typeof models) => ({
      key: "comment_summary" as const,
      label: "コメントの要約",
      last24h: totals(0, 0),
      last7d: totals(0, 0),
      models: entries,
    });
    const sum = (rows: ReturnType<typeof summarizeAiUsage>["features"]) =>
      (["last24h", "last7d"] as const).map((window) =>
        (["calls", "inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"] as const).map((field) =>
          rows.reduce((total, row) => total + row[window][field], 0),
        ),
      );

    // 1モデルずつ渡した結果が、統合前の2行に当たる
    const before = models.flatMap((entry) => summarizeAiUsage(summary([feature([entry])])).features);
    const after = summarizeAiUsage(summary([feature(models)])).features;

    expect(before).toHaveLength(2);
    expect(after).toHaveLength(1);
    expect(sum(after)).toEqual(sum(before));
    expect(sum(after)).toEqual([
      [2, 200_010, 6, 2, 3],
      [5, 600_020, 17, 4, 6],
    ]);
  });

  it("呼び出しが無ければ空配列を返す", () => {
    expect(summarizeAiUsage(summary([]))).toEqual({ features: [] });
  });

  it("機能×モデルごとに1行で、Claude・OpenAI・Jevをすべて含める", () => {
    const result = summarizeAiUsage(
      summary([
        {
          key: "comment_summary",
          label: "コメントの要約",
          last24h: totals(0, 0),
          last7d: totals(0, 0),
          models: [
            {
              model: "claude-opus-5",
              last24h: totals(2, 200, 20, 5, 7),
              last7d: totals(6, 600, 60, 15, 21),
            },
            { model: "gpt-5.6", last24h: totals(1, 100, 10), last7d: totals(3, 300, 30) },
          ],
        },
        {
          key: "model_pick",
          label: "モデルの自動選択",
          last24h: totals(0, 0),
          last7d: totals(0, 0),
          models: [{ model: "jev-1.13.0", last24h: totals(4, 40), last7d: totals(8, 80) }],
        },
      ]),
    );

    expect(result.features).toEqual([
      {
        label: "コメントの要約",
        model: "claude-opus-5",
        last24h: { calls: 2, inputTokens: 200, outputTokens: 20, cacheReadTokens: 5, cacheWriteTokens: 7 },
        last7d: { calls: 6, inputTokens: 600, outputTokens: 60, cacheReadTokens: 15, cacheWriteTokens: 21 },
      },
      {
        label: "コメントの要約",
        model: "gpt-5.6",
        last24h: { calls: 1, inputTokens: 100, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
        last7d: { calls: 3, inputTokens: 300, outputTokens: 30, cacheReadTokens: 0, cacheWriteTokens: 0 },
      },
      {
        label: "モデルの自動選択",
        model: "jev-1.13.0",
        last24h: { calls: 4, inputTokens: 40, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
        last7d: { calls: 8, inputTokens: 80, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      },
    ]);
  });

  it("同じ機能でモデルを切り替えていれば2行に分ける", () => {
    const result = summarizeAiUsage(
      summary([
        {
          key: "issue_search",
          label: "AI検索",
          last24h: totals(0, 0),
          last7d: totals(0, 0),
          models: [
            { model: "claude-haiku-4-5", last24h: totals(1, 10), last7d: totals(1, 10) },
            { model: "claude-opus-5", last24h: totals(0, 0), last7d: totals(2, 20) },
          ],
        },
      ]),
    );

    expect(result.features.map((row) => [row.label, row.model])).toEqual([
      ["AI検索", "claude-haiku-4-5"],
      ["AI検索", "claude-opus-5"],
    ]);
    expect(result.features[1].last24h.calls).toBe(0);
  });

  it("OpenAIのinputTokensからは読み込み済みキャッシュを差し引く（キャッシュに載らなかった分だけを返す）", () => {
    const result = summarizeAiUsage(
      summary([
        {
          key: "other",
          label: "その他",
          last24h: totals(0, 0),
          last7d: totals(0, 0),
          models: [{ model: "gpt-5.6", last24h: totals(1, 1000, 50, 800), last7d: totals(1, 1000, 50, 800) }],
        },
      ]),
    );

    expect(result.features[0].last7d).toMatchObject({ inputTokens: 200, cacheReadTokens: 800 });
  });

  it("モデルIDが空の行と、7日間の呼び出しが無い行は出さない", () => {
    const result = summarizeAiUsage(
      summary([
        {
          key: "other",
          label: "その他",
          last24h: totals(0, 0),
          last7d: totals(0, 0),
          models: [
            { model: "", last24h: totals(1, 1), last7d: totals(1, 1) },
            { model: "claude-opus-5", last24h: totals(0, 0), last7d: totals(0, 0) },
          ],
        },
      ]),
    );

    expect(result.features).toEqual([]);
  });

  it("応答の数値は常に有限の非負整数にする", () => {
    const result = summarizeAiUsage(
      summary([
        {
          key: "other",
          label: "その他",
          last24h: totals(0, 0),
          last7d: totals(0, 0),
          models: [
            {
              model: "claude-opus-5",
              last24h: totals(1, Number.NaN, -3, Number.POSITIVE_INFINITY, 1.4),
              last7d: totals(1, 1, 1, 1, 1),
            },
          ],
        },
      ]),
    );

    expect(result.features[0].last24h).toEqual({
      calls: 1,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 1,
    });
  });
});

describe("authorizeAiUsage", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("OPS_API_TOKENと一致するBearerだけを通す", async () => {
    vi.stubEnv("OPS_API_TOKEN", "expected-token");

    expect(await authorizeAiUsage("Bearer expected-token")).toBe("ok");
    expect(await authorizeAiUsage("Bearer incorrect")).toBe("unauthorized");
    expect(await authorizeAiUsage(null)).toBe("unauthorized");
  });

  it("OPS_API_TOKENが空なら設定漏れとして区別する", async () => {
    vi.stubEnv("OPS_API_TOKEN", "");

    expect(await authorizeAiUsage("Bearer anything")).toBe("not_configured");
  });
});
