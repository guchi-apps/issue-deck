import { describe, expect, it } from "vitest";

import { parseGeminiUsageReport, toGeminiUsage } from "@/lib/dispatch/gemini-usage";

const valid = {
  observedAt: "2027-01-01T18:00:00.000Z",
  primary: { usedPercent: 27.64, windowMinutes: 300, resetsAt: "2027-01-01T21:49:20Z" },
  secondary: { usedPercent: 6.91, windowMinutes: 10_080, resetsAt: "2027-01-08T16:49:20Z" },
};

describe("parseGeminiUsageReport", () => {
  it("2つの枠を検証する", () => {
    expect(parseGeminiUsageReport(valid)).toEqual({
      observedAt: new Date(valid.observedAt),
      primary: { ...valid.primary, resetsAt: new Date(valid.primary.resetsAt) },
      secondary: { ...valid.secondary, resetsAt: new Date(valid.secondary.resetsAt) },
    });
  });

  it("resetsAtがnullの枠も受け入れる（未使用時）", () => {
    const input = {
      ...valid,
      primary: { usedPercent: 0, windowMinutes: 300, resetsAt: null },
      secondary: { usedPercent: 0, windowMinutes: 10_080, resetsAt: null },
    };
    expect(parseGeminiUsageReport(input)).toEqual({
      observedAt: new Date(valid.observedAt),
      primary: { usedPercent: 0, windowMinutes: 300, resetsAt: null },
      secondary: { usedPercent: 0, windowMinutes: 10_080, resetsAt: null },
    });
  });

  it.each([
    { ...valid, primary: { ...valid.primary, usedPercent: 101 } },
    { ...valid, secondary: { ...valid.secondary, usedPercent: -1 } },
    { ...valid, secondary: null },
    { ...valid, observedAt: "broken" },
    { ...valid, primary: { ...valid.primary, resetsAt: "not-a-date" } },
  ])("壊れた報告を拒否する", (value) => {
    expect(parseGeminiUsageReport(value)).toBeNull();
  });
});

describe("toGeminiUsage", () => {
  it("5時間・週間の残量と古さを画面用へ変換する", () => {
    const observedAt = new Date("2027-01-01T18:00:00Z");
    const usage = toGeminiUsage(
      {
        host: "subpc",
        observedAt,
        primaryUsedPercent: 28,
        primaryWindowMinutes: 300,
        primaryResetsAt: new Date("2027-01-01T21:49:20Z"),
        secondaryUsedPercent: 7,
        secondaryWindowMinutes: 10_080,
        secondaryResetsAt: new Date("2027-01-08T16:49:20Z"),
      },
      observedAt.getTime() + 16 * 60_000,
    );
    expect(usage.stale).toBe(true);
    expect(usage.windows.every((window) => !window.expired)).toBe(true);
    expect(
      usage.windows.map(({ label, usedPercent, remainingPercent }) => ({
        label,
        usedPercent,
        remainingPercent,
      })),
    ).toEqual([
      { label: "5時間", usedPercent: 28, remainingPercent: 72 },
      { label: "週間", usedPercent: 7, remainingPercent: 93 },
    ]);
  });

  it("リセット時刻を過ぎた枠はexpiredとして返す", () => {
    const usage = toGeminiUsage(
      {
        host: "subpc",
        observedAt: new Date("2027-01-01T18:00:00Z"),
        primaryUsedPercent: 28,
        primaryWindowMinutes: 300,
        primaryResetsAt: new Date("2027-01-01T20:00:00Z"),
        secondaryUsedPercent: 7,
        secondaryWindowMinutes: 10_080,
        secondaryResetsAt: null,
      },
      new Date("2027-01-01T21:00:00Z").getTime(),
    );
    expect(usage.windows[0]).toMatchObject({ label: "5時間", expired: true });
    expect(usage.windows[1]).toMatchObject({ label: "週間", resetsAt: null, expired: false });
  });
});
