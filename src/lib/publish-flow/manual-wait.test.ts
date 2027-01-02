import { beforeEach, describe, expect, it, vi } from "vitest";

import { judgeManualWait } from "@/lib/publish-flow/manual-wait";

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  comments: vi.fn(),
  automation: vi.fn(),
  issues: [] as unknown[],
}));

vi.mock("@/lib/db", () => ({
  db: {
    publicationTask: { findMany: async () => [{ issueNumber: 90 }] },
    issue: { findMany: async () => mocks.issues },
  },
}));
vi.mock("@/lib/github/request", () => ({ GITHUB_API: "https://api.github.com", githubFetch: mocks.fetch }));
vi.mock("@/lib/github/issues-api", () => ({ fetchCommentsForIssue: mocks.comments }));
vi.mock("@/lib/manual-step-auto-start-run", () => ({ loadManualStepAutomation: mocks.automation }));
vi.mock("@/lib/github/issue-mapper", () => ({
  mapComment: (raw: unknown) => raw,
  dbIssueToDisplayIssue: (_repository: unknown, row: unknown) => row,
}));

const ctx = { owner: "owner", repo: "repo", token: "t" };
const publication = { id: "p1", repositoryFullName: "owner/repo" };
const askedAt = new Date("2026-01-01T00:00:00Z");
const verified = {
  authorTrusted: true,
  body: "<!-- issue-deck:manual-step-verification -->\n- 終了コード0: `true`",
};
const github = (issue: Record<string, unknown>) => mocks.fetch.mockResolvedValue({ ok: true, json: async () => issue });
const judge = () => judgeManualWait(ctx, publication, askedAt);

describe("公開前の手作業は誰の番か（#6838）", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.issues = [{ id: "1", number: 90 }];
    mocks.comments.mockResolvedValue([verified]);
    github({ state: "closed", state_reason: "completed", closed_at: "2026-01-02T00:00:00Z" });
  });

  it("質問の後に完了確認を経てcloseされていれば完了", async () => {
    expect(await judge()).toEqual({ state: "done" });
  });

  it("完了確認の記録が無ければ人に聞く", async () => {
    mocks.comments.mockResolvedValue([]);
    expect(await judge()).toMatchObject({ state: "user" });
  });

  it("対応不要でcloseされたものは人に聞く", async () => {
    github({ state: "closed", state_reason: "not_planned", closed_at: "2026-01-02T00:00:00Z" });
    expect(await judge()).toMatchObject({ state: "user" });
  });

  it("質問より前にcloseされたものだけなら自動で進めない", async () => {
    github({ state: "closed", state_reason: "completed", closed_at: "2025-12-31T00:00:00Z" });
    expect(await judge()).toMatchObject({ state: "user" });
  });

  it("AIが進めている間はAIの番、止まっていれば理由を添えて人の番", async () => {
    github({ state: "open" });
    mocks.automation.mockResolvedValue(new Map([["1", { state: "running", note: null }]]));
    expect(await judge()).toEqual({ state: "ai" });
    mocks.automation.mockResolvedValue(new Map([["1", { state: "attention", note: "あなたの答えを待っています。" }]]));
    expect(await judge()).toEqual({ state: "user", reason: "#90: あなたの答えを待っています。" });
    mocks.automation.mockResolvedValue(new Map());
    expect(await judge()).toMatchObject({ state: "user" });
  });

  it("GitHubを読めないときは何も決めない", async () => {
    mocks.fetch.mockResolvedValue({ ok: false });
    expect(await judge()).toBeNull();
  });
});
