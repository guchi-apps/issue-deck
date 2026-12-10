import { describe, expect, it, vi } from "vitest";

const findMany = vi.fn();

vi.mock("@/lib/auth-user", () => ({ requireUserId: vi.fn(async () => "user-1") }));
vi.mock("@/lib/db", () => ({ db: { repository: { findMany: (...args: unknown[]) => findMany(...args) } } }));
vi.mock("@/lib/secrets-sync-runs", () => ({
  expireStaleSecretSyncRuns: vi.fn(async () => {}),
  findLatestSecretSyncRuns: vi.fn(async () => ({})),
}));
vi.mock("@/lib/github/secrets-sync-repositories", () => ({
  filterSecretsSyncRepositories: vi.fn(async (repositories: { fullName: string }[]) =>
    repositories.filter((repository) => repository.fullName !== "owner/without"),
  ),
}));

import { GET } from "@/app/api/secrets-sync/route";

describe("GET /api/secrets-sync", () => {
  it("旧Issue callerの有無で母集団を絞らず、sync-secrets.ymlを持つリポジトリを返す（#6159）", async () => {
    findMany.mockResolvedValue([{ fullName: "owner/with" }, { fullName: "owner/without" }]);

    const response = await GET();

    expect(findMany.mock.calls[0]?.[0].where).not.toHaveProperty("hasClaudeWorkflow");
    expect(await response.json()).toEqual({
      repositories: [{ fullName: "owner/with", latestRun: null }],
    });
  });
});
