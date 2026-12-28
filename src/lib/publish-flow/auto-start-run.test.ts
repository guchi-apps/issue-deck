import { beforeEach, describe, expect, it, vi } from "vitest";

import { runAutoPublishSweep } from "@/lib/publish-flow/auto-start-run";
import { AUTO_PUBLISH_DEFAULTS } from "@/lib/publish-flow/auto-settings";

const mocks = vi.hoisted(() => ({ start: vi.fn(), usage: vi.fn(), update: vi.fn(), settings: vi.fn(), published: vi.fn(), enabled: vi.fn() }));

vi.mock("@/lib/db", () => ({
  db: {
    repository: { findFirst: async () => ({ id: "r" }), findMany: async () => [{ fullName: "guchi-apps/issue-deck" }, { fullName: "guchi-apps/vps" }] },
    publication: { findFirst: async ({ where }: { where: { status?: string } }) => (where.status === "done" ? mocks.published() : null) },
    dispatchSession: { findMany: async () => [] },
    implementationRun: { findFirst: async () => null },
    issue: { findMany: async () => [] },
    publishFlowSetting: {
      upsert: async ({ where }: { where: { repositoryFullName: string } }) => ({ repositoryFullName: where.repositoryFullName, enabled: mocks.enabled(), autoLastTriedSha: null }),
      updateMany: async () => ({ count: 1 }),
      update: mocks.update,
    },
  },
}));
vi.mock("@/lib/publish-flow/auto-settings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/publish-flow/auto-settings")>()),
  readAutoPublishSettings: mocks.settings,
}));
vi.mock("@/lib/publish-flow/auto-start-usage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/publish-flow/auto-start-usage")>()),
  loadAutoPublishUsage: mocks.usage,
}));
vi.mock("@/lib/publish-flow/fix", () => ({ loadFixContext: async () => ({ owner: "o", repo: "r", token: "t" }) }));
vi.mock("@/lib/publish-flow/advance", () => ({ startPublication: mocks.start, advancePublication: vi.fn() }));
vi.mock("@/lib/github/release-api", () => ({
  fetchBranchHeadSha: async () => "sha",
  fetchOpenPullRequestsForBase: async () => [],
}));
vi.mock("@/lib/publish-flow/github", () => ({ fetchCompareCommits: async () => [] }));
vi.mock("@/lib/publish-flow/decide", () => ({
  publishWorkPullRequests: () => [{ number: 1, mergedAt: "2026-12-01T00:00:00Z", issueNumber: null }],
}));

const usage = (usedPercent: number) => [
  { agent: "claude", windows: [{ kind: "fiveHour", usedPercent, resetsAt: null }] },
];

describe("runAutoPublishSweepの使用枠の確認（#6278）", () => {
  beforeEach(() => {
    mocks.start.mockReset().mockResolvedValue({ ok: true, publicationId: "p" });
    mocks.update.mockReset();
    mocks.enabled.mockReset().mockReturnValue(true);
    mocks.usage.mockReset();
    mocks.published.mockReset().mockReturnValue({ id: "done" });
    mocks.settings.mockReset().mockResolvedValue({
      ...AUTO_PUBLISH_DEFAULTS,
      enabled: true,
      featureTrigger: false,
      idleMinutes: 0,
      enabledByUserId: "u",
    });
  });

  it("上限以上なら開始せず理由を残し、試した内容に数えない", async () => {
    mocks.usage.mockResolvedValue(usage(85));
    await runAutoPublishSweep(new Date("2026-12-12T12:00:00Z"));
    expect(mocks.start).not.toHaveBeenCalled();
    const data = mocks.update.mock.calls[0][0].data;
    expect(data.autoLastResult).toMatchObject({ kind: "wait", message: "待機中 — Claudeの5時間枠が使用率85%（上限80%）" });
    expect(data).not.toHaveProperty("autoLastTriedSha");
  });

  it("上限未満なら開始する", async () => {
    mocks.usage.mockResolvedValue(usage(10));
    await runAutoPublishSweep(new Date("2026-12-12T12:00:00Z"));
    expect(mocks.start).toHaveBeenCalled();
    expect(mocks.update.mock.calls[0][0].data.autoLastTriedSha).toBe("sha");
  });

  it("以前に無効にしたリポジトリは自動公開しない（#6536）", async () => {
    mocks.enabled.mockReturnValue(false);
    mocks.usage.mockResolvedValue(usage(10));
    await runAutoPublishSweep(new Date("2026-12-12T12:00:00Z"));
    expect(mocks.start).not.toHaveBeenCalled();
    expect(mocks.update.mock.calls[0][0].data.autoLastResult).toMatchObject({ kind: "wait" });
  });

  it("一度も公開を完了していないリポジトリは自動公開せず、初回は手動と残す（#6536）", async () => {
    mocks.published.mockReturnValue(null);
    mocks.usage.mockResolvedValue(usage(10));
    await runAutoPublishSweep(new Date("2026-12-12T12:00:00Z"));
    expect(mocks.start).not.toHaveBeenCalled();
    // 対象外の`vps`は判定しない
    expect(mocks.update).toHaveBeenCalledTimes(1);
    expect(mocks.update.mock.calls[0][0].data.autoLastResult.message).toContain("初回は「公開する」");
  });
});
