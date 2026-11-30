import { beforeEach, describe, expect, it, vi } from "vitest";

import { resolveIssueLink } from "@/lib/issue-link-resolve";

const mocks = vi.hoisted(() => ({
  findRepository: vi.fn(),
  findIssue: vi.fn(),
  fetchIssue: vi.fn(),
  upsert: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  db: {
    repository: { findFirst: mocks.findRepository },
    issue: { findUnique: mocks.findIssue },
  },
}));
vi.mock("@/lib/github/app-auth", () => ({ getInstallationToken: vi.fn(async () => "token") }));
vi.mock("@/lib/github/issues-api", () => ({ fetchIssue: mocks.fetchIssue }));
vi.mock("@/lib/github/sync-issues", () => ({ upsertIssueFromWebhookPayload: mocks.upsert }));

const target = { owner: "guchi-apps", repo: "morrow", number: 1312 };
const githubUrl = "https://github.com/guchi-apps/morrow/issues/1312";
const raw = { id: 42, html_url: githubUrl };

describe("resolveIssueLink", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.unstubAllEnvs();
    mocks.findRepository.mockResolvedValue({
      id: "r1",
      ownerLogin: "guchi-apps",
      name: "morrow",
      fullName: "guchi-apps/morrow",
      installation: { installationId: 1 },
    });
    mocks.findIssue.mockResolvedValue(null);
  });

  it("管理対象外のリポジトリはGitHubへ問い合わせない", async () => {
    mocks.findRepository.mockResolvedValue(null);
    expect(await resolveIssueLink("u1", target)).toEqual({ kind: "unmanaged" });
    expect(mocks.fetchIssue).not.toHaveBeenCalled();
  });

  it("同期済みならDBのIDを返す", async () => {
    mocks.findIssue.mockResolvedValue({ githubIssueId: BigInt(7) });
    expect(await resolveIssueLink("u1", target)).toEqual({ kind: "found", githubIssueId: BigInt(7) });
    expect(mocks.fetchIssue).not.toHaveBeenCalled();
  });

  it("未同期ならGitHubから取り込んで返す", async () => {
    mocks.fetchIssue.mockResolvedValue(raw);
    expect(await resolveIssueLink("u1", target)).toEqual({ kind: "found", githubIssueId: BigInt(42) });
    expect(mocks.upsert).toHaveBeenCalledWith("r1", raw);
  });

  it.each([
    ["GitHubに無い", null],
    ["PRの番号", { ...raw, pull_request: {} }],
    ["移管先が返った", { ...raw, html_url: "https://github.com/guchi-apps/other/issues/1" }],
  ])("%sときは取り込まない", async (_name, response) => {
    mocks.fetchIssue.mockResolvedValue(response);
    expect(await resolveIssueLink("u1", target)).toEqual({ kind: "not-synced", githubUrl });
    expect(mocks.upsert).not.toHaveBeenCalled();
  });

  it("取得に失敗してもGitHubへのリンクを返す", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.fetchIssue.mockRejectedValue(new Error("boom"));
    expect(await resolveIssueLink("u1", target)).toEqual({ kind: "not-synced", githubUrl });
  });

  it("確認環境では取り込まない", async () => {
    vi.stubEnv("PREVIEW_MODE", "true");
    expect(await resolveIssueLink("u1", target)).toEqual({ kind: "not-synced", githubUrl });
    expect(mocks.fetchIssue).not.toHaveBeenCalled();
  });
});
