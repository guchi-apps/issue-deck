import { beforeEach, describe, expect, it, vi } from "vitest";

const requireUserId = vi.fn();
const findFirst = vi.fn();
const getInstallationToken = vi.fn();
const fetchPullRequest = vi.fn();
const mergePullRequest = vi.fn();

vi.mock("@/lib/auth-user", () => ({ requireUserId: (...a: unknown[]) => requireUserId(...a) }));
vi.mock("@/lib/db", () => ({ db: { repository: { findFirst: (...a: unknown[]) => findFirst(...a) }, publication: { findFirst: async () => null } } }));
vi.mock("@/lib/github/app-auth", () => ({ getInstallationToken: (...a: unknown[]) => getInstallationToken(...a) }));
vi.mock("@/lib/github/actions-api", () => ({
  fetchPullRequest: (...a: unknown[]) => fetchPullRequest(...a),
  mergePullRequest: (...a: unknown[]) => mergePullRequest(...a),
}));
vi.mock("@/lib/github/api-usage", () => ({ withGithubApiFeature: (_f: string, fn: () => unknown) => fn() }));
vi.mock("@/lib/github/deploy-launch-watch", () => ({ recordDeployLaunchWatch: vi.fn().mockResolvedValue(true) }));
vi.mock("@/lib/preview-mode", () => ({ previewModeGuard: () => null }));
const fetchMergeFailureCheck = vi.fn();
vi.mock("@/lib/github/merge-failure-check", () => ({ fetchMergeFailureCheck: (...a: unknown[]) => fetchMergeFailureCheck(...a) }));

import { GithubApiError } from "@/lib/github/github-api-error";

import { POST } from "./route";

function request() {
  return new Request("http://localhost/api/issues/pull-request-merge", {
    method: "POST",
    body: JSON.stringify({ owner: "o", repo: "r", number: 7 }),
  }) as never;
}

describe("POST /api/issues/pull-request-merge でGitHubにマージを拒まれたとき（#4878）", () => {
  const developPr = { head: { sha: "h1", ref: "issue-1" }, base: { sha: "b", ref: "develop" }, body: null, draft: false, state: "open", merged: false, auto_merge: { merge_method: "merge" } };

  beforeEach(() => {
    vi.clearAllMocks();
    requireUserId.mockResolvedValue("u1");
    findFirst.mockResolvedValue({ installation: { installationId: 1 } });
    getInstallationToken.mockResolvedValue("t");
    fetchPullRequest.mockResolvedValue(developPr);
  });

  it("405の必須チェック待ちは、理由とチェックの状態を409で返す", async () => {
    const raw = JSON.stringify({ message: 'Repository rule violations found\n\nRequired status check "issue-deck/ios-precheck" is expected.' });
    mergePullRequest.mockRejectedValue(new GithubApiError(405, `GitHub API request failed: 405 https://api.github.com/x ${raw}`, raw));
    fetchMergeFailureCheck.mockResolvedValue({ state: "pending", description: "iOS修復待ち" });
    const res = await POST(request());
    expect(res.status).toBe(409);
    const json = await res.json();
    expect(json).toMatchObject({
      error: "merge_rejected",
      message: "必須チェックがまだ成功していないため、マージできません",
      failure: { kind: "required_check", checkName: "issue-deck/ios-precheck", check: { state: "pending" } },
    });
    expect(json.failure.next).toContain("Auto-merge");
    expect(fetchMergeFailureCheck).toHaveBeenCalledWith("o", "r", "h1", "issue-deck/ios-precheck", "t");
  });

  it("旧方式のリリースPR（release-rc/*・release-main/v*→main）は409で拒み、マージしない（#6536）", async () => {
    for (const ref of ["release-rc/12", "release-main/v1.2.3"]) {
      fetchPullRequest.mockResolvedValue({ ...developPr, head: { sha: "h1", ref }, base: { sha: "b", ref: "main" } });
      const req = new Request("http://localhost/api/issues/pull-request-merge", {
        method: "POST",
        body: JSON.stringify({ owner: "guchi-apps", repo: "r", number: 7 }),
      }) as never;
      const res = await POST(req);
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ error: "legacy_release_pr" });
    }
    expect(mergePullRequest).not.toHaveBeenCalled();
  });

  it("401・5xxは従来どおりgithub_api_errorの502で返す", async () => {
    mergePullRequest.mockRejectedValue(new GithubApiError(500, "GitHub API request failed: 500", "oops"));
    const res = await POST(request());
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ error: "github_api_error" });
    expect(fetchMergeFailureCheck).not.toHaveBeenCalled();
  });
});
