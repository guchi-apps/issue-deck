import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  describeAutoPublishUsageBlock,
  loadAutoPublishUsage,
  type AutoPublishAgentUsage,
} from "@/lib/publish-flow/auto-start-usage";

const mocks = vi.hoisted(() => ({ claude: vi.fn(), codex: vi.fn(), setting: vi.fn() }));
vi.mock("@/lib/claude/usage", () => ({ fetchClaudeUsage: mocks.claude }));
vi.mock("@/lib/dispatch/codex-usage", () => ({ getCodexUsage: mocks.codex }));
vi.mock("@/lib/db", () => ({ db: { appSetting: { findUnique: mocks.setting } } }));

const NOW = new Date("2026-12-12T12:00:00Z");
const LATER = NOW.getTime() + 60 * 60_000;
const limits = { maxFiveHourUsagePercent: 80, maxWeeklyUsagePercent: 90 };

function claude(fiveHour: number, weekly: number, extra: Partial<{ resetsAt: number; rejected: boolean }> = {}): AutoPublishAgentUsage {
  return {
    agent: "claude",
    windows: [
      { kind: "fiveHour", usedPercent: fiveHour, resetsAt: LATER, ...extra },
      { kind: "weekly", usedPercent: weekly, resetsAt: LATER },
    ],
  };
}

describe("describeAutoPublishUsageBlock（#6278）", () => {
  it("上限未満なら開始する", () => {
    expect(describeAutoPublishUsageBlock(limits, [claude(79.9, 89)], NOW)).toBeNull();
  });

  it("上限以上の枠を理由にする", () => {
    expect(describeAutoPublishUsageBlock(limits, [claude(80, 95)], NOW)).toBe(
      "Claudeの5時間枠が使用率80%（上限80%）・Claudeの週間枠が使用率95%（上限90%）",
    );
  });

  it("比率の換算誤差で境界を取りこぼさない", () => {
    const limit = { maxFiveHourUsagePercent: 58, maxWeeklyUsagePercent: 0 };
    expect(describeAutoPublishUsageBlock(limit, [claude(0.58 * 100, 100)], NOW)).toContain("使用率58%");
  });

  it("拒否されていれば使用率が低くても見送る", () => {
    expect(describeAutoPublishUsageBlock(limits, [claude(10, 10, { rejected: true })], NOW)).toBe(
      "Claudeの5時間枠が上限に達しています",
    );
  });

  it("リセット時刻を過ぎた枠は使わない", () => {
    expect(describeAutoPublishUsageBlock(limits, [claude(100, 10, { resetsAt: NOW.getTime() })], NOW)).toBeNull();
  });

  it("取得できなければ見送る。上限が両方0なら確認しない", () => {
    const unknown: AutoPublishAgentUsage[] = [{ agent: "codex", windows: null }];
    expect(describeAutoPublishUsageBlock(limits, unknown, NOW)).toBe("Codexの使用率を取得できません");
    expect(describeAutoPublishUsageBlock({ maxFiveHourUsagePercent: 0, maxWeeklyUsagePercent: 0 }, unknown, NOW)).toBeNull();
  });
});

describe("loadAutoPublishUsage（#6278）", () => {
  beforeEach(() => {
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "dummy");
    mocks.claude.mockReset().mockResolvedValue({
      stale: false,
      fetchedAt: NOW.getTime(),
      windows: [{ key: "5h", usedPercent: 10, resetsAt: LATER / 1000, status: "allowed" }],
    });
    mocks.codex.mockReset().mockResolvedValue({
      windows: [
        { key: "primary", usedPercent: 20, resetsAt: LATER / 1000, durationMs: 300 * 60_000 },
        { key: "secondary", usedPercent: 30, resetsAt: LATER / 1000, durationMs: 10_080 * 60_000 },
      ],
    });
    mocks.setting.mockReset().mockResolvedValue({ releaseReviewAgent: "claude" });
  });

  it("レビュー担当がClaudeならClaudeだけを見る", async () => {
    await expect(loadAutoPublishUsage()).resolves.toEqual([
      { agent: "claude", windows: [{ kind: "fiveHour", usedPercent: 10, resetsAt: LATER, rejected: false }] },
    ]);
    expect(mocks.codex).not.toHaveBeenCalled();
  });

  it("レビュー担当がCodexならCodexの枠も見る", async () => {
    mocks.setting.mockResolvedValue({ releaseReviewAgent: "codex" });
    const usages = await loadAutoPublishUsage();
    expect(usages.map((usage) => usage.agent)).toEqual(["claude", "codex"]);
    expect(usages[1].windows?.map((window) => window.kind)).toEqual(["fiveHour", "weekly"]);
  });

  it("古い値しか取れない・失敗した場合は取得できない扱いにする", async () => {
    mocks.claude.mockResolvedValueOnce({ stale: true, fetchedAt: 0, windows: [] });
    expect((await loadAutoPublishUsage())[0].windows).toBeNull();
    mocks.claude.mockRejectedValueOnce(new Error("failed"));
    expect((await loadAutoPublishUsage())[0].windows).toBeNull();
  });
});
