import { beforeEach, describe, expect, it, vi } from "vitest";

import { startPullRequestRepair } from "@/lib/github/pull-request-repair-service";

const { fetchCiState, fetchActiveRun, startLoop } = vi.hoisted(() => ({
  fetchCiState: vi.fn(),
  fetchActiveRun: vi.fn(),
  startLoop: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@/lib/github/app-auth", () => ({ getInstallationToken: async () => "token" }));
vi.mock("@/lib/github/pull-requests-api", () => ({
  fetchPullRequest: async () => ({
    number: 12,
    state: "open",
    draft: false,
    body: "body",
    head: { ref: "issue-1", sha: "abc" },
    base: { ref: "develop" },
  }),
}));
vi.mock("@/lib/github/release-api", () => ({ fetchPullRequestCiState: fetchCiState }));
vi.mock("@/lib/github/pull-request-review-verdict", () => ({
  parsePullRequestReviewVerdict: () => ({ reviewKind: "changes-requested", reviewedSha: "abc" }),
}));
vi.mock("@/lib/github/pull-request-repair-run", () => ({
  fetchActivePullRequestRepairRun: fetchActiveRun,
  isRepairSymptomGone: () => false,
}));
vi.mock("@/lib/github/pull-request-auto-repair-start", () => ({ startPullRequestAutoRepairLoop: startLoop }));

const repository = { installation: { installationId: 1 } } as never;
const start = () => startPullRequestRepair(repository, "o", "r", 12, { only: "review" });

beforeEach(() => {
  fetchCiState.mockResolvedValue({ mergeable: true, ciState: "success" });
  fetchActiveRun.mockResolvedValue(null);
  startLoop.mockReset().mockResolvedValue({ ok: true });
});

describe("startPullRequestRepair の only 指定", () => {
  it("指定した種類が起動対象なら起動する", async () => {
    await expect(start()).resolves.toMatchObject({ ok: true, kinds: ["review"] });
  });

  it.each([
    ["競合", { mergeable: false, ciState: "success" }],
    ["CI失敗", { mergeable: true, ciState: "failure" }],
  ])("%sが先にあるときは何も起動しない", async (_label, state) => {
    fetchCiState.mockResolvedValue(state);
    await expect(start()).resolves.toMatchObject({ ok: false, error: "not_repairable" });
    expect(startLoop).not.toHaveBeenCalled();
  });

  it("別の種類が実行中なら repair_in_progress にしない", async () => {
    fetchActiveRun.mockResolvedValue({ kind: "conflict" });
    await expect(start()).resolves.toMatchObject({ ok: false, error: "not_repairable" });
  });

  it("同じ種類が実行中なら repair_in_progress を返す", async () => {
    fetchActiveRun.mockResolvedValue({ kind: "review" });
    await expect(start()).resolves.toMatchObject({ ok: false, error: "repair_in_progress" });
  });
});
