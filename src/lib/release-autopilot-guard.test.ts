import { beforeEach, describe, expect, it, vi } from "vitest";

const candidateUpdateMany = vi.fn();
vi.mock("@/lib/db", () => ({ db: { releaseCandidate: { updateMany: candidateUpdateMany } } }));

const { markAutopilotStoppedByUser } = await import("@/lib/release-autopilot-guard");

describe("markAutopilotStoppedByUser（#5812）", () => {
  beforeEach(() => {
    candidateUpdateMany.mockReset().mockResolvedValue({ count: 1 });
  });

  it("動いている候補と再開待ちの候補を1回の更新で利用者の停止にする（間に自動の再開が割り込めない）", async () => {
    const now = new Date("2026-12-01T00:00:00Z");
    await markAutopilotStoppedByUser("o/r", "c1", now);
    expect(candidateUpdateMany).toHaveBeenCalledTimes(1);
    const { where, data } = candidateUpdateMany.mock.calls[0][0];
    expect(where).toMatchObject({ id: "c1", repositoryFullName: "o/r", autoPublishUserId: { not: null } });
    expect(where.OR).toEqual([{ autoPublishStoppedAt: null }, { autoPublishStopCode: "integration_environment" }]);
    expect(data).toMatchObject({ autoPublishStopCode: "stopped_by_user", autoPublishStoppedAt: now, autoPublishStoppedHeadSha: null });
  });
});
