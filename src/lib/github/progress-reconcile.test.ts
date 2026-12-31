import { beforeEach, describe, expect, it, vi } from "vitest";

const updateMany = vi.fn();

vi.mock("@/lib/db", () => ({
  db: {
    issue: {
      get updateMany() {
        return updateMany;
      },
    },
  },
}));

vi.mock("@/lib/dispatch/runnable-repositories", () => ({
  listDispatchRunnableRepositories: vi.fn(async () => new Set(["guchi-apps/dayspan"])),
}));

import { closeStrandedProgress, fillMissingProgress } from "@/lib/github/progress-reconcile";

beforeEach(() => {
  updateMany.mockReset().mockResolvedValue({ count: 2 });
});

describe("fillMissingProgress", () => {
  it("実行できるリポジトリの、進捗が未設定のopenなIssueだけを未着手にする", async () => {
    await expect(fillMissingProgress(["repo-1"])).resolves.toBe(2);

    expect(updateMany).toHaveBeenCalledWith({
      where: {
        repositoryId: { in: ["repo-1"] },
        repository: { fullName: { in: ["guchi-apps/dayspan"] }, archived: false },
        state: "OPEN",
        projectStatus: null,
      },
      data: { projectStatus: "Ready" },
    });
  });
});

describe("closeStrandedProgress", () => {
  it("closedで計画・実装・PR中に残っているものだけを終端へ寄せる（Develop以降は触らない）", async () => {
    await expect(closeStrandedProgress(["repo-1"])).resolves.toBe(2);

    expect(updateMany).toHaveBeenCalledWith({
      where: {
        repositoryId: { in: ["repo-1"] },
        state: "CLOSED",
        projectStatus: { in: ["Planning", "Implementation", "Develop PR"] },
      },
      data: { projectStatus: "Closed" },
    });
  });
});
