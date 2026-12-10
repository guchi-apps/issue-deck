import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/github/app-auth", () => ({
  getInstallationToken: vi.fn(async () => "token"),
}));
vi.mock("@/lib/github/workflow-exists-cache", () => ({
  workflowExists: vi.fn(),
}));

import { filterSecretsSyncRepositories } from "@/lib/github/secrets-sync-repositories";
import { workflowExists } from "@/lib/github/workflow-exists-cache";

const repository = (name: string) => ({
  ownerLogin: "owner",
  name,
  fullName: `owner/${name}`,
  installation: { installationId: 1 },
});

describe("filterSecretsSyncRepositories", () => {
  beforeEach(() => {
    vi.mocked(workflowExists).mockReset();
  });

  it("sync-secrets.yml を持つリポジトリだけを、並び順を保って残す", async () => {
    vi.mocked(workflowExists).mockImplementation(async (_owner, repo) => repo !== "without");

    const result = await filterSecretsSyncRepositories(["a", "without", "b"].map(repository));

    expect(result.map((r) => r.fullName)).toEqual(["owner/a", "owner/b"]);
    expect(workflowExists).toHaveBeenCalledWith("owner", "a", "sync-secrets.yml", "token", {
      missingTtlMs: 60_000,
    });
  });

  it("有無を確認できなかったリポジトリは残す", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.mocked(workflowExists).mockRejectedValue(new Error("boom"));

    const result = await filterSecretsSyncRepositories([repository("a")]);

    expect(result.map((r) => r.fullName)).toEqual(["owner/a"]);
  });
});
