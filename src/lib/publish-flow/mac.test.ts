import { describe, expect, it } from "vitest";

import { describeMacLine, mentionsMacBuild } from "@/lib/publish-flow/mac";

describe("公開画面のMac検証（#6066）", () => {
  it("全体レビューの失敗理由がMacのビルドに触れるかを見分ける", () => {
    expect(mentionsMacBuild("Swift・手書きpbxprojがXcodeの無い環境で未ビルド")).toBe(true);
    expect(mentionsMacBuild("型エラーがあります")).toBe(false);
  });

  it("成功以外は「成功とは扱いません」を添える", () => {
    const base = { summary: null, evidenceUrl: null, updatedAt: null };
    expect(describeMacLine({ ...base, state: "not_recorded", reason: "iOS検証の記録がありません" })).toBe(
      "Mac検証: 未実施（iOS検証の記録がありません）。成功とは扱いません",
    );
    expect(describeMacLine({ ...base, state: "passed", reason: null })).toBe("Mac検証: 成功");
  });
});
