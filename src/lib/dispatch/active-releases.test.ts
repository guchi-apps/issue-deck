import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  repository: { findMany: vi.fn() },
  publication: { findMany: vi.fn() },
  releaseCandidate: { findMany: vi.fn() },
  publishFlowSetting: { findMany: vi.fn() },
  publicationFix: { findMany: vi.fn() },
}));
vi.mock("@/lib/db", () => ({ db }));

import { loadDispatchReleaseState } from "@/lib/dispatch/active-releases";

describe("loadDispatchReleaseState", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.repository.findMany.mockResolvedValue([{ fullName: "owner/mine" }]);
    db.publication.findMany.mockResolvedValue([]);
    db.releaseCandidate.findMany.mockResolvedValue([]);
    db.publishFlowSetting.findMany.mockResolvedValue([]);
    db.publicationFix.findMany.mockResolvedValue([]);
  });

  it("公開・候補・修正ジョブを、要求者が連携しているリポジトリに絞って引く（#5840）", async () => {
    await loadDispatchReleaseState("user-1", ["job-1"]);

    expect(db.repository.findMany.mock.calls[0][0].where).toEqual({
      installation: { userInstallations: { some: { userId: "user-1" } } },
    });
    const inOwn = { in: ["owner/mine"] };
    expect(db.publication.findMany.mock.calls[0][0].where.repositoryFullName).toEqual(inOwn);
    expect(db.releaseCandidate.findMany.mock.calls[0][0].where.repositoryFullName).toEqual(inOwn);
    expect(db.publicationFix.findMany.mock.calls[0][0].where).toEqual({
      jobId: { in: ["job-1"] },
      publication: { repositoryFullName: inOwn },
    });
  });

  it("連携しているリポジトリが無ければ、空の範囲で引く", async () => {
    db.repository.findMany.mockResolvedValue([]);

    await expect(loadDispatchReleaseState("user-2", [])).resolves.toEqual({
      active: [],
      fixJobs: {},
    });
    expect(db.publication.findMany.mock.calls[0][0].where.repositoryFullName).toEqual({ in: [] });
    expect(db.releaseCandidate.findMany.mock.calls[0][0].where.repositoryFullName).toEqual({
      in: [],
    });
  });
});
