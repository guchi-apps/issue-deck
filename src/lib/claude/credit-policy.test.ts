import { describe, expect, it } from "vitest";

import {
  API_CREDIT_USAGE_MAX_AGE_MS,
  computeWindowPaces,
  decideApiCreditUse,
  parseApiCreditMode,
} from "@/lib/claude/credit-policy";
import type { ClaudeUsageWindow } from "@/lib/claude/usage";

const NOW = 1_800_000_000_000;
const HOUR = 60 * 60_000;

/** `elapsed`は枠の時間のうち経過した割合（0-1） */
function window(key: "5h" | "7d", usedPercent: number, elapsed: number): ClaudeUsageWindow {
  const durationMs = key === "5h" ? 5 * HOUR : 7 * 24 * HOUR;
  return {
    key,
    label: key === "5h" ? "5時間" : "週間",
    usedPercent,
    remainingPercent: 100 - usedPercent,
    resetsAt: (NOW + durationMs * (1 - elapsed)) / 1000,
    status: "allowed",
    durationMs,
  };
}

const usage = (...windows: ClaudeUsageWindow[]) => ({ windows, fetchedAt: NOW });

describe("parseApiCreditMode", () => {
  it("既知のモードだけを通す", () => {
    expect(parseApiCreditMode("auto")).toBe("auto");
    expect(parseApiCreditMode("sometimes")).toBeNull();
    expect(parseApiCreditMode(undefined)).toBeNull();
  });
});

describe("computeWindowPaces", () => {
  it("使用率と経過率の差を出す", () => {
    const [pace] = computeWindowPaces([window("5h", 40, 0.5)], NOW);
    expect(pace.elapsedPercent).toBeCloseTo(50);
    expect(pace.aheadPoints).toBeCloseTo(-10);
    expect(pace.reset).toBe(false);
  });

  it("リセット時刻を過ぎた枠は前の枠の値なので使用0として扱う", () => {
    const stale = { ...window("5h", 95, 0), resetsAt: (NOW - 60_000) / 1000 };
    expect(computeWindowPaces([stale], NOW)).toEqual([
      expect.objectContaining({ usedPercent: 0, elapsedPercent: 0, aheadPoints: 0, reset: true }),
    ]);
  });

  it("リセット時刻が無い枠は外す", () => {
    expect(computeWindowPaces([{ ...window("7d", 50, 0.5), resetsAt: null }], NOW)).toEqual([]);
  });
});

describe("decideApiCreditUse", () => {
  it("常に使う・使わないは枠に関係なく決まる", () => {
    expect(decideApiCreditUse({ mode: "always", usage: null, nowMs: NOW }).use).toBe(true);
    expect(decideApiCreditUse({ mode: "never", usage: usage(window("7d", 99, 0.1)), nowMs: NOW }).use).toBe(false);
  });

  it("両方の枠に余裕があればサブスク枠", () => {
    const decision = decideApiCreditUse({
      mode: "auto",
      usage: usage(window("5h", 30, 0.6), window("7d", 40, 0.5)),
      nowMs: NOW,
    });
    expect(decision.use).toBe(false);
    expect(decision.windows).toHaveLength(2);
  });

  it("どちらかの使用率が時間の経過を超えていればクレジット", () => {
    const decision = decideApiCreditUse({
      mode: "auto",
      usage: usage(window("5h", 12, 0.3), window("7d", 78, 0.56)),
      nowMs: NOW,
    });
    expect(decision.use).toBe(true);
    expect(decision.reason).toBe("週間枠の使用が時間の経過を超過");
  });

  it("わずかな超過でもクレジット、経過と同じ使用率ならサブスク枠", () => {
    expect(decideApiCreditUse({ mode: "auto", usage: usage(window("7d", 51, 0.5)), nowMs: NOW }).use).toBe(true);
    expect(decideApiCreditUse({ mode: "auto", usage: usage(window("7d", 50, 0.5)), nowMs: NOW }).use).toBe(false);
  });

  it.each([
    ["5h", 80, true, "5時間枠の残りが20%"],
    ["5h", 79, false, null],
    ["7d", 90, true, "週間枠の残りが10%"],
    ["7d", 89, false, null],
  ] as const)("%s枠の使用%i%%は、残りの閾値で切り替える（%s）", (key, used, use, reason) => {
    // 経過99%にして、時間の超過では切り替わらない状態で残りだけを見る
    const decision = decideApiCreditUse({ mode: "auto", usage: usage(window(key, used, 0.99)), nowMs: NOW });
    expect(decision.use).toBe(use);
    if (reason) expect(decision.reason).toBe(reason);
  });

  it("5時間枠がリセット済みなら、その古い値では切り替えず週間枠で判断する", () => {
    const stale5h = { ...window("5h", 90, 0), resetsAt: (NOW - 60_000) / 1000 };
    expect(
      decideApiCreditUse({ mode: "auto", usage: usage(stale5h, window("7d", 30, 0.5)), nowMs: NOW }).use,
    ).toBe(false);
  });

  it("枠の値が無い・古い・使える枠が無いときは従来どおりクレジット", () => {
    expect(decideApiCreditUse({ mode: "auto", usage: null, nowMs: NOW }).use).toBe(true);
    expect(
      decideApiCreditUse({
        mode: "auto",
        usage: { windows: [window("7d", 10, 0.5)], fetchedAt: NOW - API_CREDIT_USAGE_MAX_AGE_MS - 1 },
        nowMs: NOW,
      }).use,
    ).toBe(true);
    expect(
      decideApiCreditUse({
        mode: "auto",
        usage: usage({ ...window("7d", 10, 0.5), resetsAt: null }),
        nowMs: NOW,
      }).use,
    ).toBe(true);
  });
});
