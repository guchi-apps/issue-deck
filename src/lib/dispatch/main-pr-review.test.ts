import { beforeEach, describe, expect, it, vi } from "vitest";

const hostFindMany = vi.fn();
const repositoryFindMany = vi.fn();
const jobFindFirst = vi.fn();
const findLatest = vi.fn();
const requestJob = vi.fn();
const fetchPulls = vi.fn();

vi.mock("@/lib/db", () => ({
  db: {
    dispatchHost: { findMany: hostFindMany },
    repository: { findMany: repositoryFindMany },
    dispatchJob: { findFirst: jobFindFirst },
  },
}));
vi.mock("@/lib/dispatch/pr-review-jobs", () => ({
  findLatestPrReviewJob: findLatest,
  requestPrReviewJob: requestJob,
}));
vi.mock("@/lib/github/app-auth", () => ({ getInstallationToken: vi.fn(async () => "token") }));
vi.mock("@/lib/github/release-api", () => ({ fetchOpenPullRequestsForBase: fetchPulls }));

const { isAutoReviewCandidate, sweepMainPrReviews } = await import("@/lib/dispatch/main-pr-review");

const REPO = "example/app";
function pull(overrides: { headRef?: string; repo?: string; draft?: boolean } = {}) {
  return {
    number: 7,
    draft: overrides.draft ?? false,
    head: { ref: overrides.headRef ?? "issue-3", sha: "a".repeat(40), repo: { full_name: overrides.repo ?? REPO } },
    base: { ref: "main", sha: "b".repeat(40) },
  } as never;
}

beforeEach(() => {
  vi.clearAllMocks();
  hostFindMany.mockResolvedValue([{ repositories: JSON.stringify([REPO]) }]);
  repositoryFindMany.mockResolvedValue([
    { fullName: REPO, ownerLogin: "example", name: "app", installation: { installationId: 1 } },
  ]);
  fetchPulls.mockResolvedValue([pull()]);
  jobFindFirst.mockResolvedValue({ agent: "codex" });
  requestJob.mockResolvedValue({ ok: true, created: true });
});

describe("isAutoReviewCandidate", () => {
  it("下書き・フォーク・リリースPRは対象にしない", () => {
    expect(isAutoReviewCandidate(pull(), REPO)).toBe(true);
    expect(isAutoReviewCandidate(pull({ draft: true }), REPO)).toBe(false);
    expect(isAutoReviewCandidate(pull({ repo: "someone/app" }), REPO)).toBe(false);
    expect(isAutoReviewCandidate(pull({ headRef: "develop" }), REPO)).toBe(false);
    expect(isAutoReviewCandidate(pull({ headRef: "release/12" }), REPO)).toBe(false);
    expect(isAutoReviewCandidate(pull({ headRef: "dependabot/npm/x" }), REPO)).toBe(true);
  });
});

describe("sweepMainPrReviews", () => {
  // 巡回の間引きはモジュールの状態なので、テストごとに時刻を進める
  let now = Date.parse("2030-01-01T00:00:00Z");
  const next = () => new Date((now += 10 * 60_000));

  it("実装担当のエージェントで依頼する", async () => {
    findLatest.mockResolvedValue(null);
    expect(await sweepMainPrReviews(next())).toBe(1);
    expect(requestJob).toHaveBeenCalledWith(
      expect.objectContaining({ target: expect.objectContaining({ agent: "codex", prNumber: 7 }) }),
    );
  });

  it("Gemini実装のPRはClaudeで依頼する", async () => {
    findLatest.mockResolvedValue(null);
    jobFindFirst.mockResolvedValue({ agent: "gemini" });
    expect(await sweepMainPrReviews(next())).toBe(1);
    expect(requestJob).toHaveBeenCalledWith(
      expect.objectContaining({ target: expect.objectContaining({ agent: "claude" }) }),
    );
  });

  it("同じHEAD・担当のジョブが1件でもあれば、失敗していても積み直さない", async () => {
    findLatest.mockResolvedValue({ status: "FAILED" });
    expect(await sweepMainPrReviews(next())).toBe(0);
    expect(requestJob).not.toHaveBeenCalled();
  });

  it("間隔が来るまではGitHubを読まない", async () => {
    findLatest.mockResolvedValue(null);
    const at = next();
    await sweepMainPrReviews(at);
    await sweepMainPrReviews(new Date(at.getTime() + 30_000));
    expect(fetchPulls).toHaveBeenCalledTimes(1);
  });
});
