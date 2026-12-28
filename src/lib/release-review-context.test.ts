import { describe, expect, it } from "vitest";

import { RELEASE_REVIEW_CHECKLIST_VERSION } from "./release-review-checklist";
import { buildReviewPromptContext, decideReviewMode, type PreviousReviewRecord } from "./release-review-context";

const current = { baseSha: "base1", headSha: "head2" };
const previous = (over: Partial<PreviousReviewRecord> = {}): PreviousReviewRecord => ({
  prNumber: 10,
  baseSha: "base1",
  headSha: "head1",
  state: "needs_check",
  checklistVersion: RELEASE_REVIEW_CHECKLIST_VERSION,
  checkStatuses: { auth_boundary: "confirmed" },
  findings: [{ id: "R-aaaaaa", title: "設定漏れ", file: "a.ts", line: 3, detail: "d", occurrences: 1 }],
  unverifiedScope: null,
  ...over,
});

describe("decideReviewMode", () => {
  it("前回の記録・版・baseが揃い、公開の自動修正を取り込んでいれば再レビュー", () => {
    expect(decideReviewMode({ current, previous: previous(), publicationFixed: true })).toEqual({ mode: "rereview", reason: null });
  });

  it.each([
    ["前回の記録が無い", null, true, "記録が無い"],
    ["前回が実行失敗", previous({ state: "failed" }), true, "完走していない"],
    ["旧ランナーの結果（履歴欠落）", previous({ checklistVersion: null }), true, "項目別の確認記録が無い"],
    ["確認項目の版が変わった", previous({ checklistVersion: RELEASE_REVIEW_CHECKLIST_VERSION + 1 }), true, "版が変わった"],
    ["baseが変わった", previous({ baseSha: "other" }), true, "base"],
    ["修正の履歴を辿れない", previous(), false, "履歴を辿れない"],
  ] as const)("%s → 全体確認へ戻す", (_name, prev, publicationFixed, reason) => {
    const decision = decideReviewMode({ current, previous: prev, publicationFixed });
    expect(decision.mode).toBe("initial");
    expect(decision.reason).toContain(reason);
  });
});

describe("buildReviewPromptContext", () => {
  it("再レビューでは前回の結果と指摘を渡す", () => {
    const ctx = buildReviewPromptContext({ current, previous: previous(), publicationFixed: true });
    expect(ctx.mode).toBe("rereview");
    expect(ctx.previousFindings.map((f) => f.id)).toEqual(["R-aaaaaa"]);
    expect(ctx.previous).toMatchObject({ headSha: "head1", runFailed: false });
  });

  it("前回が失敗でも指摘と実行障害の事実は文脈に残す（全体確認）", () => {
    const ctx = buildReviewPromptContext({ current, previous: previous({ state: "failed" }), publicationFixed: true });
    expect(ctx.mode).toBe("initial");
    expect(ctx.previous?.runFailed).toBe(true);
    expect(ctx.previousFindings).toHaveLength(1);
  });
});
