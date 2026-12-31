import { beforeEach, describe, expect, it, vi } from "vitest";

const world = vi.hoisted(() => ({ steps: [] as string[], linked: 1, reviewModel: null as string | null, model: "" as unknown }));

vi.mock("@/lib/db", () => {
  const tx = {
    dispatchJob: {
      create: async ({ data }: { data: { claudeModel: string | null } }) => {
        world.model = data.claudeModel;
        world.steps.push("create");
        return { id: "job1", targetHost: "subpc" };
      },
    },
    publicationFix: {
      updateMany: async ({ data }: { data: { status: string; jobId: string } }) => {
        world.steps.push(`link:${data.status}:${data.jobId}`);
        return { count: world.linked };
      },
    },
  };
  return {
    db: {
      dispatchHost: {
        findMany: async () => [{ name: "subpc", lastSeenAt: new Date(), releaseFixCapable: true, repositories: "[]" }],
      },
      appSetting: { findUnique: async () => null },
      publication: { findFirst: async () => ({ reviewModel: world.reviewModel }) },
      $transaction: async (work: (client: typeof tx) => Promise<unknown>) => {
        const result = await work(tx);
        world.steps.push("commit");
        return result;
      },
    },
  };
});
vi.mock("@/lib/dispatch/jobs", () => ({ expireStaleDispatchJobs: async () => undefined }));
vi.mock("@/lib/dispatch/host-label", () => ({ sortDispatchHosts: (hosts: unknown[]) => hosts }));
vi.mock("@/lib/dispatch/dispatch-job", () => ({
  DISPATCH_HOST_ONLINE_WINDOW_MS: 60_000,
  isDispatchHostOnline: () => true,
  parseDispatchHostRepositories: () => ["guchi-apps/issue-deck"],
}));
vi.mock("@/lib/dispatch/wake-notify", () => ({ notifyDispatchHostWake: () => world.steps.push("wake") }));

import { requestReleaseFixJob } from "@/lib/dispatch/release-fix-jobs";

const input = { repositoryFullName: "guchi-apps/issue-deck", prNumber: 1, baseSha: "b", headSha: "h", fixId: "f1" };

beforeEach(() => {
  world.steps = [];
  world.linked = 1;
  world.reviewModel = null;
});

describe("requestReleaseFixJob（#5744）", () => {
  it("修正への紐付けを確定してから、pollerを起こす", async () => {
    expect(await requestReleaseFixJob(input)).toEqual({ ok: true, jobId: "job1" });
    expect(world.steps).toEqual(["create", "link:queued:job1", "commit", "wake"]);
  });

  it("公開でClaudeのモデルを選んでいれば、そのモデルで直す。Codexなら設定のまま（#6788）", async () => {
    world.reviewModel = "claude:opus";
    await requestReleaseFixJob(input);
    expect(world.model).toBe("opus");
    world.reviewModel = "codex:gpt-6.2-sol";
    await requestReleaseFixJob(input);
    expect(world.model).toBeNull();
  });

  it("紐付けられなければ、ジョブを確定せず起こさない", async () => {
    world.linked = 0;
    await expect(requestReleaseFixJob(input)).rejects.toThrow("依頼待ちではありません");
    expect(world.steps).not.toContain("commit");
    expect(world.steps).not.toContain("wake");
  });
});
