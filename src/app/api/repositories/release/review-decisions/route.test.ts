import { beforeEach, describe, expect, it, vi } from "vitest";

const requireUserId = vi.fn();
const findRepository = vi.fn();
const countSeries = vi.fn();
const fetchPullRequest = vi.fn();
const createIssue = vi.fn();
const createComment = vi.fn();
const fetchIssueStateOrThrow = vi.fn();
const loadSummary = vi.fn();
const saveDecision = vi.fn();
const findRecommendation = vi.fn();
const findDecisions = vi.fn();
const findIssues = vi.fn();
const fetchIssue = vi.fn();
const updateIssue = vi.fn();

vi.mock("@/lib/auth-user", () => ({ requireUserId: (...a: unknown[]) => requireUserId(...a) }));
vi.mock("@/lib/db", () => ({
  db: {
    repository: { findFirst: (...a: unknown[]) => findRepository(...a) },
    releaseFixSeries: { count: (...a: unknown[]) => countSeries(...a) },
    releaseReviewDecision: { findMany: (...a: unknown[]) => findDecisions(...a) },
    issue: { findMany: (...a: unknown[]) => findIssues(...a) },
  },
}));
vi.mock("@/lib/github/app-auth", () => ({ getInstallationToken: vi.fn(async () => "token") }));
vi.mock("@/lib/github/actions-api", () => ({ fetchPullRequest: (...a: unknown[]) => fetchPullRequest(...a) }));
vi.mock("@/lib/github/issues-api", () => ({
  createIssue: (...a: unknown[]) => createIssue(...a),
  createComment: (...a: unknown[]) => createComment(...a),
  fetchIssueStateOrThrow: (...a: unknown[]) => fetchIssueStateOrThrow(...a),
  fetchIssue: (...a: unknown[]) => fetchIssue(...a),
  updateIssue: (...a: unknown[]) => updateIssue(...a),
}));
vi.mock("@/lib/release-verification-load", () => ({ loadReleaseVerificationSummary: (...a: unknown[]) => loadSummary(...a) }));
vi.mock("@/lib/release-review-decision-store", () => ({
  resolveReleaseDecisionChain: vi.fn(async () => [11, 10]),
  releaseDecisionScopeKey: () => "o/r#10",
  saveReleaseReviewDecision: (...a: unknown[]) => saveDecision(...a),
}));

vi.mock("@/lib/release-review-recommendation-store", () => ({
  findUsableRecommendation: (...a: unknown[]) => findRecommendation(...a),
}));

import type { NextRequest } from "next/server";

import { POST } from "@/app/api/repositories/release/review-decisions/route";

const BASE = "a".repeat(40);
const HEAD = "b".repeat(40);
const finding = { id: "R-0000aa", severity: "high", title: "フリート未配布", detail: "d", file: null, line: null, pullRequests: [] };

function request(body: Record<string, unknown>) {
  return {
    json: async () => ({
      owner: "o",
      repo: "r",
      pullRequestNumber: 11,
      baseSha: BASE,
      headSha: HEAD,
      findingId: finding.id,
      expectedDecisionId: null,
      decision: "post_release",
      reason: "公開後にしか配布できない",
      timing: "本番公開の直後",
      followUp: { kind: "existing", number: 4651 },
      ...body,
    }),
  } as unknown as NextRequest;
}

const summary = (decisions: unknown = null, findings = [finding]) => ({
  aiReview: { state: "needs_check", findings, suggestions: [], decisions },
});

beforeEach(() => {
  vi.clearAllMocks();
  requireUserId.mockResolvedValue("user-1");
  findRepository.mockResolvedValue({ installation: { installationId: 1 } });
  countSeries.mockResolvedValue(0);
  fetchPullRequest.mockResolvedValue({ state: "open", base: { ref: "main", sha: BASE }, head: { ref: "release-rc/3", sha: HEAD } });
  loadSummary.mockResolvedValue(summary());
  fetchIssueStateOrThrow.mockResolvedValue("open");
  createIssue.mockResolvedValue({ number: 5000 });
  createComment.mockResolvedValue({});
  findRecommendation.mockResolvedValue(null);
  findDecisions.mockResolvedValue([]);
  findIssues.mockResolvedValue([]);
  updateIssue.mockResolvedValue({});
  saveDecision.mockImplementation(async (input: Record<string, unknown>) => ({ ok: true, record: { id: "d1", ...input } }));
});

describe("POST /api/repositories/release/review-decisions", () => {
  it("公開後対応を既存Issueへ関連付けて保存し、対象と原判定を判断と別に記録する", async () => {
    const res = await POST(request({}));
    expect(res.status).toBe(200);
    expect(saveDecision).toHaveBeenCalledWith(
      expect.objectContaining({
        scopeKey: "o/r#10",
        findingId: finding.id,
        decision: "post_release",
        followUp: { repo: "o/r", number: 4651 },
        timing: "本番公開の直後",
        prNumber: 11,
        headRef: "release-rc/3",
        baseSha: BASE,
        headSha: HEAD,
        severity: "high",
        blocking: true,
        userId: "user-1",
      }),
    );
    expect(createIssue).not.toHaveBeenCalled();
    expect(createComment).toHaveBeenCalledWith("o", "r", 4651, "token", expect.anything());
  });

  it("ログインしていなければ401、所有していないリポジトリは404", async () => {
    requireUserId.mockResolvedValue(null);
    expect((await POST(request({}))).status).toBe(401);
    requireUserId.mockResolvedValue("user-1");
    findRepository.mockResolvedValue(null);
    expect((await POST(request({}))).status).toBe(404);
    expect(saveDecision).not.toHaveBeenCalled();
  });

  it("候補が更新されていれば保存しない（古い画面からの判断）", async () => {
    fetchPullRequest.mockResolvedValue({ state: "open", base: { ref: "main", sha: BASE }, head: { ref: "release-rc/3", sha: "c".repeat(40) } });
    const res = await POST(request({}));
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe("release_pr_changed");
    expect(saveDecision).not.toHaveBeenCalled();
  });

  it("今の結果に無い指摘には判断を付けない", async () => {
    loadSummary.mockResolvedValue(summary(null, []));
    const res = await POST(request({}));
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe("finding_not_current");
  });

  it("見ていた判断より新しい判断があれば、Issueを作らず409で止める（黙って上書きしない）", async () => {
    loadSummary.mockResolvedValue(
      summary({ byFinding: { [finding.id]: { history: [{ id: "other" }] } }, detached: [], counts: {}, cleared: false, postReleaseWork: [], next: "" }),
    );
    const res = await POST(request({ followUp: { kind: "create", title: "配布する" } }));
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe("decision_conflict");
    expect(createIssue).not.toHaveBeenCalled();
    expect(saveDecision).not.toHaveBeenCalled();
  });

  it("見送りは影響・範囲が必須で、修正Issueや期限を作らない", async () => {
    expect((await POST(request({ decision: "defer", followUp: null }))).status).toBe(400);
    const res = await POST(request({ decision: "defer", followUp: null, timing: null, impact: "配布が遅れる", scope: "利用repo" }));
    expect(res.status).toBe(200);
    expect(createIssue).not.toHaveBeenCalled();
    expect(saveDecision).toHaveBeenCalledWith(expect.objectContaining({ decision: "defer", followUp: null, timing: null }));
  });

  it("新しいIssueはユーザーが明示したときだけ作る", async () => {
    const res = await POST(request({ followUp: { kind: "create", title: "フリートへ配布する" } }));
    expect(res.status).toBe(200);
    expect(createIssue).toHaveBeenCalledTimes(1);
    expect(saveDecision).toHaveBeenCalledWith(expect.objectContaining({ followUp: { repo: "o/r", number: 5000 } }));
  });

  describe("公開後対応Issueの使い回し（#5844）", () => {
    const create = { followUp: { kind: "create", title: "自動公開の再開ボタンを改善する" } };
    const issue = (over: Record<string, unknown> = {}) => ({ state: "open", title: "自動公開の再開ボタンを改善する", body: "元の本文", ...over });

    it("同じ系列に同じ題の未着手Issueがあれば、作らず本文へ指摘を書き足す", async () => {
      findDecisions.mockResolvedValue([{ findingId: "R-other", followUpNumber: 5836 }]);
      findIssues.mockResolvedValue([{ number: 5836, projectStatus: "Ready" }]);
      fetchIssue.mockResolvedValue(issue({ title: "自動公開の再開ボタンを改善する。" }));
      const res = await POST(request(create));
      expect(res.status).toBe(200);
      expect(findDecisions).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ scopeKey: "o/r#10", followUpRepo: "o/r" }) }));
      expect(createIssue).not.toHaveBeenCalled();
      expect(updateIssue).toHaveBeenCalledWith("o", "r", 5836, "token", {
        body: expect.stringContaining(`<!-- issue-deck:release-review-followup:${finding.id} -->`),
      });
      expect(saveDecision).toHaveBeenCalledWith(expect.objectContaining({ followUp: { repo: "o/r", number: 5836 } }));
    });

    it("同じ題でも着手済みなら新しく作り、元のIssueへリンクする", async () => {
      findDecisions.mockResolvedValue([{ findingId: "R-other", followUpNumber: 5836 }]);
      findIssues.mockResolvedValue([{ number: 5836, projectStatus: "Implementation" }]);
      fetchIssue.mockResolvedValue(issue());
      await POST(request(create));
      expect(updateIssue).not.toHaveBeenCalled();
      expect(createIssue).toHaveBeenCalledWith("o", "r", "token", expect.objectContaining({ body: expect.stringContaining("#5836 は着手済み") }));
    });

    it("同じ指摘の追跡先がopenなら、題が違っても使い回し、書き足さない", async () => {
      findDecisions.mockResolvedValue([{ findingId: finding.id, followUpNumber: 5836 }]);
      findIssues.mockResolvedValue([{ number: 5836, projectStatus: "Implementation" }]);
      fetchIssue.mockResolvedValue(issue({ title: "別の題" }));
      await POST(request(create));
      expect(createIssue).not.toHaveBeenCalled();
      expect(updateIssue).not.toHaveBeenCalled();
      expect(saveDecision).toHaveBeenCalledWith(expect.objectContaining({ followUp: { repo: "o/r", number: 5836 } }));
    });

    it("候補がcloseされていれば新しく作る", async () => {
      findDecisions.mockResolvedValue([{ findingId: finding.id, followUpNumber: 5836 }]);
      fetchIssue.mockResolvedValue(issue({ state: "closed" }));
      await POST(request(create));
      expect(createIssue).toHaveBeenCalledTimes(1);
    });
  });

  it("稼働中の修正系列があれば件数を返す（実行中の処理は止めない）", async () => {
    countSeries.mockResolvedValue(1);
    const res = await POST(request({ decision: "reject", followUp: null, timing: null, reason: "過剰な要求" }));
    expect((await res.json()).activeFixSeries).toBe(1);
  });

  describe("AIの推奨（#4676）", () => {
    const rec = {
      id: "rec1",
      findingId: finding.id,
      baseSha: BASE,
      headSha: HEAD,
      recommended: "reject",
      rationale: "根拠",
      drafts: {
        fix_now: { reason: "直す", impact: null, scope: null, timing: null, followUpTitle: null },
        post_release: { reason: "後で", impact: null, scope: null, timing: null, followUpTitle: null },
        defer: { reason: "見送る", impact: null, scope: null, timing: null, followUpTitle: null },
        reject: { reason: "対象外", impact: null, scope: null, timing: null, followUpTitle: null },
      },
      missing: [],
      createdAt: "2026-10-17T00:00:00.000Z",
    };
    const body = { decision: "reject", followUp: null, timing: null, recommendationId: "rec1" };

    it("推奨どおりの理由なら推奨の写しと「AI案のまま」を残す", async () => {
      findRecommendation.mockResolvedValue(rec);
      const res = await POST(request({ ...body, reason: "対象外" }));
      expect(res.status).toBe(200);
      expect(findRecommendation).toHaveBeenCalledWith("rec1", { scopeKey: "o/r#10", findingId: finding.id, baseSha: BASE, headSha: HEAD });
      expect(saveDecision).toHaveBeenCalledWith(
        expect.objectContaining({ recommendation: { id: "rec1", decision: "reject", reason: "対象外" }, reasonSource: "ai" }),
      );
    });

    it("理由を編集した・別の判断を選んだことを区別して残す", async () => {
      findRecommendation.mockResolvedValue(rec);
      await POST(request({ ...body, reason: "対象外。補足あり" }));
      expect(saveDecision).toHaveBeenLastCalledWith(expect.objectContaining({ reasonSource: "ai_edited" }));
      await POST(request({ ...body, decision: "fix_now", reason: "直す" }));
      expect(saveDecision).toHaveBeenLastCalledWith(
        expect.objectContaining({ decision: "fix_now", reasonSource: "ai", recommendation: expect.objectContaining({ decision: "reject" }) }),
      );
    });

    it("推奨なしの判断は手入力として残す", async () => {
      await POST(request({ decision: "reject", followUp: null, timing: null, reason: "自分で書いた" }));
      expect(findRecommendation).not.toHaveBeenCalled();
      expect(saveDecision).toHaveBeenCalledWith(expect.objectContaining({ recommendation: null, reasonSource: "manual" }));
    });

    it("今の対象の推奨でなければ保存せず、Issueも作らない", async () => {
      findRecommendation.mockResolvedValue(null);
      const res = await POST(request({ recommendationId: "rec1", followUp: { kind: "create", title: "t" } }));
      expect(res.status).toBe(409);
      expect((await res.json()).error).toBe("recommendation_stale");
      expect(saveDecision).not.toHaveBeenCalled();
      expect(createIssue).not.toHaveBeenCalled();
    });

    it("推奨IDの形が違えば400", async () => {
      expect((await POST(request({ recommendationId: "../x" }))).status).toBe(400);
    });
  });
});
