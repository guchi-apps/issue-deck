import { beforeEach, describe, expect, it, vi } from "vitest";

import { RELEASE_REVIEW_CHECKLIST_VERSION } from "@/lib/release-review-checklist";

const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const UPDATED = new Date("2026-11-30T13:30:00Z");

const verificationFindMany = vi.fn();
const verificationFindFirst = vi.fn();
const verificationUpdateMany = vi.fn();
const jobFindFirst = vi.fn();
const settingFindUnique = vi.fn();
const loadContext = vi.fn();

vi.mock("@/lib/db", () => ({
  db: {
    releaseVerification: { findMany: verificationFindMany, findFirst: verificationFindFirst, updateMany: verificationUpdateMany },
    dispatchJob: { findFirst: jobFindFirst },
    appSetting: { findUnique: settingFindUnique },
    publication: { findFirst: async () => null },
  },
}));
vi.mock("@/lib/release-review-context-load", () => ({ loadReleaseReviewContext: loadContext }));

const { reuseCompletedReleaseReview } = await import("./release-review-reuse");

const target = { repoFullName: "guchi-apps/issue-deck", prNumber: 5772, baseSha: BASE, headSha: HEAD };

function sourceRow(overrides: Record<string, unknown> = {}) {
  return {
    repoFullName: target.repoFullName,
    prNumber: 5771,
    baseSha: BASE,
    headSha: HEAD,
    kind: "ai_review",
    state: "passed",
    agent: "claude:opus",
    summary: "問題なし",
    findings: {
      findings: [],
      review: { checklistVersion: RELEASE_REVIEW_CHECKLIST_VERSION, legacy: false, mode: "initial", checks: [] },
      coverage: { pendingBatches: 0 },
      autoRerun: { at: "x" },
    },
    unverifiedScope: null,
    evidenceUrl: null,
    message: "本文",
    updatedAt: UPDATED,
    ...overrides,
  };
}

const PASSED = { integrationState: "passed" };

beforeEach(() => {
  vi.clearAllMocks();
  verificationFindMany.mockResolvedValue([sourceRow()]);
  verificationFindFirst.mockResolvedValue({ state: "waiting", findings: null, updatedAt: new Date("2026-11-30T13:46:00Z") });
  verificationUpdateMany.mockResolvedValue({ count: 1 });
  jobFindFirst.mockResolvedValue(null);
  // 担当はopus（`claude:opus`）
  settingFindUnique.mockResolvedValue({ releaseReviewAgent: "claude", releaseReviewClaudeModel: "opus" });
  loadContext.mockResolvedValue({ mode: "initial" });
  vi.spyOn(console, "info").mockImplementation(() => {});
});

describe("reuseCompletedReleaseReview", () => {
  it("同じbase・headで別PRが完走した結果を、まだ結果の無い記録へ写す", async () => {
    expect(await reuseCompletedReleaseReview(target, PASSED)).toEqual({ reused: true, sourcePrNumber: 5771 });
    expect(verificationFindMany.mock.calls[0][0].where).toMatchObject({
      repoFullName: target.repoFullName,
      baseSha: BASE,
      headSha: HEAD,
      kind: "ai_review",
      prNumber: { not: 5772 },
    });
    const call = verificationUpdateMany.mock.calls[0][0];
    expect(call.where).toMatchObject({ ...target, kind: "ai_review", state: "waiting" });
    expect(call.data).toMatchObject({ state: "passed", agent: "claude:opus", summary: "問題なし" });
    expect(call.data.findings).toMatchObject({ reusedFrom: { prNumber: 5771 } });
    expect(call.data.findings).not.toHaveProperty("autoRerun");
    expect(call.data.message).toMatch(/^PR #5771で完了した/);
  });

  it("同じbase・headの別PRの記録が無ければ何も書かない", async () => {
    verificationFindMany.mockResolvedValue([]);
    expect(await reuseCompletedReleaseReview(target, PASSED)).toEqual({ reused: false });
    expect(verificationUpdateMany).not.toHaveBeenCalled();
  });

  it("対象の記録に結果があれば・対象のジョブが動いていれば触らない", async () => {
    verificationFindFirst.mockResolvedValue({ state: "passed", findings: null, updatedAt: UPDATED });
    expect(await reuseCompletedReleaseReview(target, PASSED)).toEqual({ reused: false });
    verificationFindFirst.mockResolvedValue({ state: "waiting", findings: null, updatedAt: UPDATED });
    jobFindFirst.mockResolvedValue({ id: "j1" });
    expect(await reuseCompletedReleaseReview(target, PASSED)).toEqual({ reused: false });
    expect(verificationUpdateMany).not.toHaveBeenCalled();
  });

  it("引き継げないときは、理由を`reuseSkipped`へ残して実行に回す", async () => {
    verificationFindMany.mockResolvedValue([sourceRow({ agent: "claude:sonnet" })]);
    verificationFindFirst.mockResolvedValue({ state: "waiting", findings: { awaitingIntegration: { since: "x" } }, updatedAt: UPDATED });
    expect(await reuseCompletedReleaseReview(target, PASSED)).toEqual({ reused: false });
    const data = verificationUpdateMany.mock.calls[0][0].data;
    expect(data.findings).toEqual({
      awaitingIntegration: { since: "x" },
      reuseSkipped: { prNumber: 5771, reason: expect.stringContaining("担当・モデルが違います") },
    });
  });

  it("対象PRの文脈を読めなければ引き継がない", async () => {
    loadContext.mockImplementation(async (t: { prNumber: number }) => {
      if (t.prNumber === 5772) throw new Error("db");
      return { mode: "initial" };
    });
    expect(await reuseCompletedReleaseReview(target, PASSED)).toEqual({ reused: false });
    expect(verificationUpdateMany.mock.calls[0][0].data.findings).toMatchObject({ reuseSkipped: { prNumber: 5771 } });
  });

  it("判定の間に記録が書き換わっていれば、引き継いだことにしない", async () => {
    verificationUpdateMany.mockResolvedValue({ count: 0 });
    expect(await reuseCompletedReleaseReview(target, PASSED)).toEqual({ reused: false });
  });
});
