import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  audits: [] as Array<Record<string, unknown>>,
  repoOk: true,
  candidates: [] as Array<Record<string, unknown>>,
}));

vi.mock("@/lib/db", () => ({
  db: {
    reviewAgentAuditLog: { create: async ({ data }: { data: Record<string, unknown> }) => void m.audits.push(data) },
    repository: { findFirst: async () => (m.repoOk ? { id: "r" } : null) },
    releaseCandidate: { findMany: async () => m.candidates },
  },
}));
vi.mock("@/lib/release-verification", () => ({ listReleaseVerificationDetails: vi.fn(async () => []) }));
vi.mock("@/lib/release-verification-load", () => ({ loadReleaseVerificationSummary: vi.fn() }));

import type { ReviewAgentPrincipal } from "@/lib/review-agent/auth";
import { callReviewAgentTool, listReviewAgentTools, pageOf } from "@/lib/review-agent/service";

const SHA = "a".repeat(40);
const principal = (over: Partial<ReviewAgentPrincipal> = {}): ReviewAgentPrincipal => ({
  tokenId: "tokA",
  userId: "u1",
  name: "n",
  scopes: ["read", "write", "resume"],
  repositories: ["o/r"],
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  m.audits = [];
  m.repoOk = true;
  m.candidates = [];
});

describe("認可", () => {
  it("操作範囲の無いトークンは取得できず、拒否が監査に残る", async () => {
    const r = await callReviewAgentTool(principal({ scopes: [] }), "list_release_candidates", { repository: "o/r" });
    expect(r).toMatchObject({ ok: false, status: 403, error: "scope_not_allowed" });
    expect(m.audits).toEqual([expect.objectContaining({ tool: "list_release_candidates", outcome: "denied", tokenId: "tokA", errorCode: "scope_not_allowed" })]);
  });
  it("許可リスト外のrepositoryは拒否する", async () => {
    const read = await callReviewAgentTool(principal(), "list_release_candidates", { repository: "o/other" });
    expect(read).toMatchObject({ ok: false, status: 403, error: "repository_not_allowed" });
  });
  it("発行者の連携が外れたrepositoryは404", async () => {
    m.repoOk = false;
    expect(await callReviewAgentTool(principal(), "list_release_candidates", { repository: "o/r" })).toMatchObject({ ok: false, status: 404, error: "repository_not_found" });
  });
  it("未知のツールは404", async () => {
    expect(await callReviewAgentTool(principal(), "drop_table", {})).toMatchObject({ ok: false, status: 404 });
  });
});

describe("読み取りは副作用なし", () => {
  it("成功した取得は監査に書かない", async () => {
    const r = await callReviewAgentTool(principal(), "list_release_candidates", { repository: "o/r" });
    expect(r).toMatchObject({ ok: true });
    expect(m.audits).toHaveLength(0);
  });
  it("一覧は件数を超える分をnextCursorで示す", async () => {
    m.candidates = [3, 2, 1].map((sequence) => ({ sequence, phase: "x", activeKey: null, currentRevision: 0, frozenDevelopSha: SHA, cancelledAt: null, cancelReason: null, createdAt: new Date(), revisions: [] }));
    const r = await callReviewAgentTool(principal(), "list_release_candidates", { repository: "o/r", limit: 2 });
    expect(r.ok && (r.data as { page: unknown }).page).toEqual({ limit: 2, hasMore: true, nextCursor: 2 });
  });
});

describe("ページングと公開範囲", () => {
  it("切り捨てた分は件数と次の位置で明示する", () => {
    expect(pageOf([1, 2, 3, 4, 5], 0, 2)).toEqual({ items: [1, 2], total: 5, offset: 0, limit: 2, nextOffset: 2, truncated: true });
    expect(pageOf([1, 2, 3], 2, 2)).toMatchObject({ items: [3], nextOffset: null, truncated: false });
  });
  it("公開するツールは決まった取得だけ（任意SQL・テーブル操作は無い）", () => {
    expect(listReviewAgentTools().map((t) => t.name)).toEqual(["list_release_candidates", "get_release_candidate"]);
  });
});
