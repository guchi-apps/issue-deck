import { describe, expect, it } from "vitest";

import { toGaugeValue } from "@/components/dashboard/claude-usage-gauge";
import type { ClaudeUsageWindow } from "@/lib/claude/usage";

const NOW = 1_000_000_000_000;
const HOUR = 60 * 60_000;

function usageWindow(patch: Partial<ClaudeUsageWindow>): ClaudeUsageWindow {
  return {
    key: "5h",
    label: "5時間",
    usedPercent: 40,
    remainingPercent: 60,
    resetsAt: (NOW + HOUR) / 1000,
    status: "allowed",
    durationMs: 5 * HOUR,
    ...patch,
  };
}

describe("toGaugeValue", () => {
  it("使用率と経過率を返す", () => {
    expect(toGaugeValue(usageWindow({}), NOW)).toEqual({ used: 40, elapsed: 80, danger: false });
  });

  it("残り10%未満や上限到達は警告にする", () => {
    expect(toGaugeValue(usageWindow({ usedPercent: 95, remainingPercent: 5 }), NOW)?.danger).toBe(true);
    expect(toGaugeValue(usageWindow({ status: "rejected" }), NOW)?.danger).toBe(true);
  });

  it("値が無い枠・リセット時刻を過ぎた枠はnull", () => {
    expect(toGaugeValue(undefined, NOW)).toBeNull();
    expect(toGaugeValue(usageWindow({ resetsAt: (NOW - 1000) / 1000 }), NOW)).toBeNull();
  });
});
