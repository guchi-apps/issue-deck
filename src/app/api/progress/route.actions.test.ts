import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/actions-auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/actions-auth")>()),
  authorizeActionsCall: vi.fn(),
}));
vi.mock("@/lib/github/report-progress", () => ({ reportProgressStatus: vi.fn(async () => ({})) }));
vi.mock("@/lib/github/query-progress", () => ({
  queryIssueProgressStatus: vi.fn(async () => ({})),
  queryIssuesByProgressStatus: vi.fn(async () => ({})),
}));
vi.mock("@/lib/github/api-usage", () => ({
  withGithubApiFeature: (_feature: string, run: () => unknown) => run(),
}));

import { authorizeActionsCall } from "@/lib/actions-auth";
import { reportProgressStatus } from "@/lib/github/report-progress";
import { queryIssueProgressStatus } from "@/lib/github/query-progress";
import { GET, POST } from "./route";

const report = (repository: string) =>
  POST(
    new NextRequest("http://localhost/api/progress", {
      method: "POST",
      body: JSON.stringify({ repository, issue: 1, status: "develop" }),
    }),
  );

describe("短期の値で認証した進捗の受け口", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(authorizeActionsCall).mockResolvedValue({
      status: "ok",
      shortLived: true,
      permits: (repository) => repository === "guchi-apps/sample-app",
    });
  });

  it("実行元のリポジトリは書ける", async () => {
    expect((await report("guchi-apps/sample-app")).status).toBe(200);
    expect(reportProgressStatus).toHaveBeenCalledOnce();
  });

  it("他のリポジトリは書けず、読めもしない", async () => {
    expect((await report("guchi-apps/other-app")).status).toBe(403);
    const url = "http://localhost/api/progress?repository=guchi-apps/other-app&issue=1";
    expect((await GET(new NextRequest(url))).status).toBe(403);
    expect(reportProgressStatus).not.toHaveBeenCalled();
    expect(queryIssueProgressStatus).not.toHaveBeenCalled();
  });

  it("許可していない呼び出し元は403", async () => {
    vi.mocked(authorizeActionsCall).mockResolvedValue({ status: "forbidden" });
    expect((await report("guchi-apps/sample-app")).status).toBe(403);
  });
});
