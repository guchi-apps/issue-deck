import { describe, expect, it } from "vitest";

import {
  buildCandidateKey,
  buildCheckItemIssueDraft,
  buildReviewUnverifiedItems,
  collectPublicationChainIds,
  normalizePostReleaseCheckResults,
  summarizeCheckItems,
  type PostReleaseCheckItemView,
} from "@/lib/publish-flow/post-release-check";

function makeItem(overrides: Partial<PostReleaseCheckItemView> = {}): PostReleaseCheckItemView {
  return {
    id: "i1",
    publicationId: "p1",
    itemKey: "review:config_migration",
    source: "review_unverified",
    title: "設定・マイグレーション",
    detail: "詳細",
    status: "pending",
    checkedBy: null,
    evidence: null,
    autoCheckNote: null,
    autoCheckedAt: null,
    resolvedAt: null,
    linkedIssueNumber: null,
    linkedIssueUrl: null,
    ...overrides,
  };
}

describe("post-release-check（#6815）", () => {
  it("構造化review.checksからunconfirmed項目だけを抽出する", () => {
    const items = buildReviewUnverifiedItems({
      findings: {
        review: {
          checks: [
            { id: "auth_boundary", status: "confirmed", evidence: "問題なし" },
            { id: "config_migration", status: "unconfirmed", evidence: "本番での適用確認が必要" },
            { id: "host_compat", status: "unconfirmed", evidence: "ホスト適用版の照合が必要" },
            { id: "data_integrity", status: "not_applicable", evidence: "該当なし" },
          ],
        },
      },
      fallbackDetail: "全体の詳細文",
      candidateKey: buildCandidateKey("base1", "head1"),
    });

    expect(items).toHaveLength(2);
    expect(items.map((item) => item.itemKey)).toEqual([
      "review:config_migration",
      "review:host_compat",
    ]);
    expect(items[0].candidateKey).toBe("base1:head1");
    expect(items[0].detail).toBe("本番での適用確認が必要");
  });

  it("構造化review.checksが無い古い結果では1件にフォールバックする", () => {
    const items = buildReviewUnverifiedItems({
      findings: null,
      fallbackDetail: "古い形式の未確認範囲です",
      candidateKey: "b:h",
    });

    expect(items).toHaveLength(1);
    expect(items[0].itemKey).toMatch(/^review:scope-/);
    expect(items[0].detail).toBe("古い形式の未確認範囲です");
  });

  it("根拠のないpassedや未報告の項目はunconfirmedへ倒す", () => {
    const normalized = normalizePostReleaseCheckResults(["k1", "k2", "k3", "k4"], [
      { itemKey: "k1", status: "passed", evidence: "run #10 success" },
      { itemKey: "k2", status: "passed", evidence: "   " },
      { itemKey: "k3", status: "failed", evidence: "500エラーを確認" },
    ]);

    expect(normalized).toEqual([
      { itemKey: "k1", status: "passed", evidence: "run #10 success" },
      {
        itemKey: "k2",
        status: "unconfirmed",
        evidence: "根拠が無いため自動確認済みにできませんでした。手動で確認してください。",
      },
      { itemKey: "k3", status: "failed", evidence: "500エラーを確認" },
      {
        itemKey: "k4",
        status: "unconfirmed",
        evidence: "自動確認の結果が報告されませんでした。手動で確認してください。",
      },
    ]);
  });

  it("originPublicationIdの連鎖を循環せずに集める", () => {
    const origins = new Map<string, string | null>([
      ["p3", "p2"],
      ["p2", "p1"],
      ["p1", "p3"], // 循環
    ]);
    expect(collectPublicationChainIds("p3", origins)).toEqual(["p3", "p2", "p1"]);
  });

  it("件数サマリーを状態と確認者別に集計する", () => {
    expect(
      summarizeCheckItems([
        makeItem({ id: "1", status: "pending" }),
        makeItem({ id: "2", status: "passed", checkedBy: "auto" }),
        makeItem({ id: "3", status: "passed", checkedBy: "manual" }),
        makeItem({ id: "4", status: "issue_created", linkedIssueNumber: 99 }),
      ]),
    ).toEqual({
      pendingCount: 1,
      autoPassedCount: 1,
      manualPassedCount: 1,
      issueCreatedCount: 1,
      totalCount: 4,
    });
  });

  it("起案ドラフトに対象リリース・確認内容・根拠・メモを引き継ぐ", () => {
    const draft = buildCheckItemIssueDraft({
      repositoryFullName: "example/app",
      version: "1.2.3",
      branch: "release/12",
      pullRequestNumber: 45,
      title: "認証付き疎通の確認",
      detail: "本番で疎通を確かめる",
      autoCheckNote: "読み取りAPIだけでは未確認",
      evidence: null,
      userNote: "401が返った",
    });

    expect(draft.title).toContain("v1.2.3");
    expect(draft.title).toContain("認証付き疎通の確認");
    expect(draft.body).toContain("example/app");
    expect(draft.body).toContain("#45");
    expect(draft.body).toContain("読み取りAPIだけでは未確認");
    expect(draft.body).toContain("401が返った");
  });
});
