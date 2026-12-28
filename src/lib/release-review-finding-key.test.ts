import { describe, expect, it } from "vitest";

import { legacyReviewFindingKey, normalizeFindingTitle, reviewFindingKey } from "@/lib/release-review-finding-key";

describe("reviewFindingKey（#4766）", () => {
  it("行番号に依存しない", () => {
    expect(reviewFindingKey({ title: "設定漏れ", file: "a.ts", line: 3 })).toBe(reviewFindingKey({ title: "設定漏れ", file: "a.ts", line: 40 }));
  });
  it("空白・句読点・記号・大小・全角半角の揺れを除く", () => {
    expect(normalizeFindingTitle(" `Env`の 設定漏れ、！ ")).toBe(normalizeFindingTitle("ｅｎｖの設定漏れ"));
    expect(reviewFindingKey({ title: "API key missing.", file: "a.ts" })).toBe(reviewFindingKey({ title: "api-key missing", file: "a.ts" }));
  });
  it("ファイルが違えば別の指摘", () => {
    expect(reviewFindingKey({ title: "設定漏れ", file: "a.ts" })).not.toBe(reviewFindingKey({ title: "設定漏れ", file: "b.ts" }));
  });
  it("旧キーは題・ファイル・行のまま（旧IDの照合用）", () => {
    expect(legacyReviewFindingKey({ title: " 設定漏れ ", file: "a.ts", line: 3 })).toBe("設定漏れ|a.ts|3");
  });
});
