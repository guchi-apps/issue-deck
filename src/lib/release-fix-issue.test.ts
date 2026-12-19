import { describe, expect, it } from "vitest";

import { buildReleaseLineFixIssueDraft } from "@/lib/release-fix-issue";

const base = { repoFullName: "example/sample-app", tagName: "v0.20.0" };

describe("buildReleaseLineFixIssueDraft", () => {
  it("PRの行は番号をタイトルと対象PRに入れ、文面末尾の番号は重ねない", () => {
    const draft = buildReleaseLineFixIssueDraft({
      ...base,
      lineKey: "https://github.com/example/sample-app/pull/13",
      text: "案内文を表示する（#13）",
    });
    expect(draft.repositoryFullName).toBe("example/sample-app");
    expect(draft.title).toBe("#13 の修正: 案内文を表示する");
    expect(draft.bodyPrefix).toContain("v0.20.0");
    expect(draft.bodyPrefix).toContain("- 対象PR: #13 案内文を表示する\n");
    expect(draft.bodyPrefix).toContain("## 実機で確認した内容");
  });

  it("PR番号が無い行は版と文面だけを添える", () => {
    const draft = buildReleaseLineFixIssueDraft({ ...base, lineKey: "note:abc", text: "並び順を保存する" });
    expect(draft.title).toBe("並び順を保存するの修正");
    expect(draft.bodyPrefix).toContain("- 対象の変更: 並び順を保存する");
    expect(draft.bodyPrefix).not.toContain("対象PR");
  });

  it("引き継いだ行は本番へ出た版と引き継ぎ元の版の両方を書く", () => {
    const draft = buildReleaseLineFixIssueDraft({
      ...base,
      carriedFrom: "v0.19.0",
      lineKey: "#12",
      text: "配色を直す",
    });
    expect(draft.bodyPrefix).toContain("- 本番へ出た版: v0.20.0");
    expect(draft.bodyPrefix).toContain("- 引き継ぎ元の版: v0.19.0");
  });

  it("長い文面はタイトルを切り詰める", () => {
    const draft = buildReleaseLineFixIssueDraft({ ...base, lineKey: "#1", text: "あ".repeat(300) });
    expect(draft.title).toHaveLength(200);
  });
});
