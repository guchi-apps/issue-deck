import { beforeEach, describe, expect, it, vi } from "vitest";

const recordReleaseVerificationResult = vi.fn();
const authorizeProgressReport = vi.fn();

vi.mock("@/lib/progress-report-auth", () => ({
  get authorizeProgressReport() {
    return authorizeProgressReport;
  },
}));
vi.mock("@/lib/release-verification", () => ({
  get recordReleaseVerificationResult() {
    return recordReleaseVerificationResult;
  },
  registerReleaseVerification: vi.fn(),
  listReleaseVerificationRecords: vi.fn(async () => []),
}));
vi.mock("@/lib/dispatch/release-review-start", () => ({ requestReleaseReviewAfterIntegration: vi.fn() }));
vi.mock("@/lib/dispatch/release-verify-jobs", () => ({ requestReleaseVerifyJob: vi.fn() }));

import { POST } from "./route";

const sha = "a".repeat(40);
const call = (body: unknown) =>
  POST(
    new Request("http://localhost/api/dispatch/release-verify", {
      method: "POST",
      headers: { authorization: "Bearer x" },
      body: JSON.stringify(body),
    }) as never,
  );

describe("POST /api/dispatch/release-verify の report", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    authorizeProgressReport.mockReturnValue("ok");
  });

  it("認証が通っても404で、結果を記録しない", async () => {
    const res = await call({
      action: "report",
      repository: "o/r",
      pullRequest: 1,
      baseSha: sha,
      headSha: sha,
      kind: "integration",
      state: "passed",
    });
    expect(res.status).toBe(404);
    expect(recordReleaseVerificationResult).not.toHaveBeenCalled();
  });

  it("認証が通らなければ401", async () => {
    authorizeProgressReport.mockReturnValue("unauthorized");
    const res = await call({ action: "report" });
    expect(res.status).toBe(401);
    expect(recordReleaseVerificationResult).not.toHaveBeenCalled();
  });
});
