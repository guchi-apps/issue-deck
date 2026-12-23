import { describe, expect, it } from "vitest";

import { resolveReleaseOrigin, resolveReleaseOriginBadge } from "@/lib/release-origin";
import { buildFollowUpIssueBody } from "@/lib/release-review-followup";

// 起票済みの#5836の本文（目印を入れる前の形）
const LEGACY_FOLLOW_UP = [
  "## 目的",
  "リリース候補 #5834 の全体レビューの指摘 R-1c19f1「review_waiver_requiredで「自動公開を再開する」を押すと同じ理由で止まり直す」を、本番公開後の作業として対応する。",
  "",
  "## 関連",
  "- リリース候補: #5834",
].join("\n");

describe("resolveReleaseOrigin", () => {
  it("全体レビューの公開後対応を、目印の無い過去分も定型文から判定する", () => {
    expect(resolveReleaseOrigin(LEGACY_FOLLOW_UP)).toEqual({ kind: "post_release", releasePrNumber: 5834 });
    const body = buildFollowUpIssueBody({ prNumber: 12, findingId: "R-000001", findingTitle: "t", timing: "後で", reason: "r" }, null);
    expect(resolveReleaseOrigin(body)).toEqual({ kind: "post_release", releasePrNumber: 12 });
  });

  it("修正系列の修正Issueは元のリリースPRを読む", () => {
    const body = "<!-- issue-deck-release-fix:abc -->\n\n## 対象のリリース候補\n\n- 元リリースPR: #4321（v1.2.3）";
    expect(resolveReleaseOrigin(body)).toEqual({ kind: "fix", releasePrNumber: 4321 });
  });

  it("新方式の公開フローの手作業・公開後の作業", () => {
    const tail = "本番リリース release/12（PR #900）で起票しました。";
    expect(resolveReleaseOrigin(`手順\n\n${tail}\n\n<!-- issue-deck:publication-manual:aa -->`)).toEqual({ kind: "manual", releasePrNumber: 900 });
    expect(resolveReleaseOrigin(`- [ ] x\n\n${tail}\n\n<!-- issue-deck:publication-followup:p:post-release -->`)).toEqual({
      kind: "post_release",
      releasePrNumber: 900,
    });
  });

  it("使い回した既存のIssueに足した目印では、公開が作ったIssueにしない（#6378）", () => {
    expect(resolveReleaseOrigin("手順\n\n<!-- issue-deck:publication-manual:reused -->")).toBeNull();
  });

  it("本番復旧と、由来の無い本文", () => {
    expect(resolveReleaseOrigin("<!-- issue-deck-deploy-recovery-series:s1 -->")).toEqual({ kind: "deploy_recovery", releasePrNumber: null });
    expect(resolveReleaseOrigin("普通のIssue。リリース候補 #3 について")).toBeNull();
    expect(resolveReleaseOrigin(null)).toBeNull();
  });
});

describe("resolveReleaseOriginBadge", () => {
  it("openのIssueにだけ、リリース番号と種類を出す", () => {
    expect(resolveReleaseOriginBadge({ state: "open", body: LEGACY_FOLLOW_UP })).toMatchObject({ label: "リリース #5834（公開後対応）" });
    expect(resolveReleaseOriginBadge({ state: "closed", body: LEGACY_FOLLOW_UP })).toBeNull();
    expect(resolveReleaseOriginBadge({ state: "open", body: "<!-- issue-deck-deploy-recovery-series:s1 -->" })).toMatchObject({ label: "本番復旧" });
  });
});
