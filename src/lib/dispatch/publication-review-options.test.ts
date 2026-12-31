import { beforeEach, describe, expect, it, vi } from "vitest";

const NOW = new Date("2026-10-10T12:00:00Z");
const hostFindMany = vi.fn();

vi.mock("@/lib/db", () => ({
  db: { appSetting: { findUnique: async () => null }, dispatchHost: { findMany: hostFindMany } },
}));
vi.mock("@/lib/review-deepseek-server", () => ({ resolveReviewDeepSeekModel: async () => null }));

const { loadPublicationReviewOptions } = await import("./publication-review-options");

beforeEach(() => {
  hostFindMany.mockResolvedValue([
    {
      name: "subpc",
      lastSeenAt: NOW,
      releaseReviewCapable: true,
      codexCapable: false,
      repositories: JSON.stringify(["guchi-apps/app-a"]),
    },
  ]);
});

describe("loadPublicationReviewOptions（#6788）", () => {
  it("担当ごとに、実行できるホストが無いリポジトリを返す", async () => {
    const result = await loadPublicationReviewOptions(["guchi-apps/app-a", "guchi-apps/app-b"], NOW);
    expect(result.unavailable).toEqual({
      default: ["guchi-apps/app-b"],
      claude: ["guchi-apps/app-b"],
      codex: ["guchi-apps/app-a", "guchi-apps/app-b"],
    });
    expect(result.settingLabel).toContain("Claude Code");
  });
});
