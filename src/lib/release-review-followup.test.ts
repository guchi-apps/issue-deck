import { describe, expect, it } from "vitest";

import {
  appendFollowUpFinding,
  buildFollowUpIssueBody,
  chooseFollowUpIssue,
  normalizeFollowUpTitle,
  releaseReviewFollowUpMarker,
  type FollowUpCandidate,
} from "@/lib/release-review-followup";

const candidate = (over: Partial<FollowUpCandidate> = {}): FollowUpCandidate => ({
  number: 5836,
  findingIds: ["R-1c19f1"],
  state: "open",
  title: "レビュー判断待ちでの自動公開再開ボタンを改善する",
  body: "本文",
  projectStatus: "Ready",
  ...over,
});
const finding = { prNumber: 5834, findingId: "R-69cd54", findingTitle: "全件見送り", timing: "次のリリースまで", reason: "後で直す" };

describe("chooseFollowUpIssue", () => {
  const input = { findingIds: ["R-69cd54"], title: "レビュー判断待ちでの自動公開再開ボタンを改善する" };

  it("別の指摘でも同じ題の未着手Issueがあれば、書き足して使う（#5836・#5837の形）", () => {
    expect(chooseFollowUpIssue([candidate()], input)).toEqual({ kind: "reuse", number: 5836, append: true });
    expect(chooseFollowUpIssue([candidate({ projectStatus: null })], input)).toEqual({ kind: "reuse", number: 5836, append: true });
  });

  it("同じ題でも着手済みなら、新しく作って元のIssueを返す", () => {
    expect(chooseFollowUpIssue([candidate({ projectStatus: "Develop PR" })], input)).toEqual({ kind: "create", startedSameTitle: 5836 });
  });

  it("同じ指摘（判断記録・本文の目印・別名）の追跡先は、題や進捗によらず書き足さずに使う", () => {
    const started = { projectStatus: "Implementation", title: "別の題" };
    expect(chooseFollowUpIssue([candidate({ ...started, findingIds: ["R-69cd54"] })], input)).toEqual({ kind: "reuse", number: 5836, append: false });
    expect(chooseFollowUpIssue([candidate({ ...started, findingIds: [], body: releaseReviewFollowUpMarker("R-69cd54") })], input)).toMatchObject({ append: false });
    expect(chooseFollowUpIssue([candidate({ ...started, findingIds: ["R-old"] })], { ...input, findingIds: ["R-69cd54", "R-old"] })).toMatchObject({ kind: "reuse" });
  });

  it("closedのIssue・題の違うIssueは使わない", () => {
    expect(chooseFollowUpIssue([candidate({ state: "closed", findingIds: ["R-69cd54"] })], input)).toEqual({ kind: "create", startedSameTitle: null });
    expect(chooseFollowUpIssue([candidate({ title: "別の作業" })], input)).toEqual({ kind: "create", startedSameTitle: null });
  });

  it("題は空白・句読点・全角半角の揺れを無視して比べる", () => {
    expect(normalizeFollowUpTitle("ボタンを 改善する。")).toBe(normalizeFollowUpTitle("ボタンを改善する"));
    expect(normalizeFollowUpTitle("ＡＢＣ（x）")).toBe(normalizeFollowUpTitle("abc x"));
  });
});

describe("本文", () => {
  it("新規の本文は指摘の目印を持ち、着手済みの同じ題のIssueへリンクする", () => {
    const body = buildFollowUpIssueBody(finding, 5836);
    expect(body).toContain("リリース候補 #5834 の全体レビューの指摘 R-69cd54「全件見送り」を、本番公開後の作業として対応する。");
    expect(body).toContain("#5836 は着手済み");
    expect(body).toContain(releaseReviewFollowUpMarker("R-69cd54"));
    expect(buildFollowUpIssueBody(finding, null)).not.toContain("着手済み");
  });

  it("書き足しは元の本文を残し、追加の指摘と目印を末尾へ足す", () => {
    const body = appendFollowUpFinding("元の本文\n", finding);
    expect(body.startsWith("元の本文\n\n---")).toBe(true);
    expect(body).toContain("## 追加の指摘");
    expect(body.endsWith(releaseReviewFollowUpMarker("R-69cd54"))).toBe(true);
  });
});
