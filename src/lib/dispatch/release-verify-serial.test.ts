import { beforeEach, describe, expect, it, vi } from "vitest";

const findFirst = vi.fn();
const findMany = vi.fn();
const updateMany = vi.fn();

vi.mock("@/lib/db", () => ({
  db: {
    dispatchJob: {
      get findFirst() {
        return findFirst;
      },
      get findMany() {
        return findMany;
      },
      get updateMany() {
        return updateMany;
      },
    },
  },
}));

import {
  releaseVerifyBusyHosts,
  selectControlCandidates,
  yieldIfNotFirstVerify,
} from "@/lib/dispatch/release-verify-serial";

beforeEach(() => {
  findFirst.mockReset();
  findMany.mockReset();
  updateMany.mockReset();
});

describe("selectControlCandidates（#6252）", () => {
  const jobs = [
    { id: "a", kind: "RELEASE_VERIFY" },
    { id: "b", kind: "RELEASE_REVIEW" },
    { id: "c", kind: "RELEASE_VERIFY" },
    { id: "d", kind: "RELEASE_FIX" },
  ] as const;

  it("実行中が無ければ、統合ビルドは古い順の1件だけ払い出す", () => {
    expect(selectControlCandidates(jobs, false).map((job) => job.id)).toEqual(["a", "b", "d"]);
  });

  it("実行中があれば統合ビルドは払い出さず、他の制御ジョブはそのまま", () => {
    expect(selectControlCandidates(jobs, true).map((job) => job.id)).toEqual(["b", "d"]);
  });
});

describe("yieldIfNotFirstVerify（#6252。同じホストの同時claim）", () => {
  it("最も早く取ったものなら戻さない", async () => {
    findFirst.mockResolvedValue({ id: "job-1" });
    expect(await yieldIfNotFirstVerify("job-1", "subpc")).toBe(false);
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("先に取られたものがあれば、後から取った方をQUEUEDへ戻す", async () => {
    findFirst.mockResolvedValue({ id: "job-0" });
    updateMany.mockResolvedValue({ count: 1 });
    expect(await yieldIfNotFirstVerify("job-1", "subpc")).toBe(true);
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { kind: "RELEASE_VERIFY", targetHost: "subpc", status: { in: ["CLAIMED", "RUNNING"] } },
        orderBy: [{ claimedAt: "asc" }, { id: "asc" }],
      }),
    );
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: "job-1", status: "CLAIMED" },
      data: { status: "QUEUED", claimedByHost: null, claimedAt: null },
    });
  });
});

describe("releaseVerifyBusyHosts（#6252）", () => {
  it("実行中・直近に終わった統合ビルドのホストを返す", async () => {
    findMany.mockResolvedValue([{ targetHost: "subpc" }, { targetHost: "macmini" }]);
    const since = new Date("2026-12-12T00:00:00Z");
    expect(await releaseVerifyBusyHosts(since)).toEqual(new Set(["subpc", "macmini"]));
    expect(findMany.mock.calls[0][0].where).toEqual({
      kind: "RELEASE_VERIFY",
      OR: [{ status: { in: ["CLAIMED", "RUNNING"] } }, { finishedAt: { gte: since } }],
    });
  });
});
