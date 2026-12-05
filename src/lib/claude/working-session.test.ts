import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ db: {} }));

const { isRecentlyWorking } = await import("@/lib/claude/working-session");

const NOW = 1_000_000_000_000;
const ago = (minutes: number) => new Date(NOW - minutes * 60_000);

describe("isRecentlyWorking", () => {
  it("直近に作業の記録があれば作業中", () => {
    expect(isRecentlyWorking({ activity: "WORKING", activityAt: ago(1), stepSeenAt: null }, NOW)).toBe(true);
    expect(isRecentlyWorking({ activity: null, activityAt: null, stepSeenAt: ago(2) }, NOW)).toBe(true);
    expect(isRecentlyWorking({ activity: "RESPONDED", activityAt: ago(5), stepSeenAt: ago(1) }, NOW)).toBe(true);
  });

  it("応答を終えた・人を待っている・記録が古いものは数えない", () => {
    expect(isRecentlyWorking({ activity: "RESPONDED", activityAt: ago(1), stepSeenAt: ago(2) }, NOW)).toBe(false);
    expect(isRecentlyWorking({ activity: "RESPONDED", activityAt: ago(1), stepSeenAt: null }, NOW)).toBe(false);
    expect(isRecentlyWorking({ activity: "WAITING_INPUT", activityAt: ago(1), stepSeenAt: ago(1) }, NOW)).toBe(false);
    expect(isRecentlyWorking({ activity: "WORKING", activityAt: ago(30), stepSeenAt: ago(20) }, NOW)).toBe(false);
    expect(isRecentlyWorking({ activity: null, activityAt: null, stepSeenAt: null }, NOW)).toBe(false);
  });
});
