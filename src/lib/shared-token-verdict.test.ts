import { describe, expect, it } from "vitest";

import { judgeSharedToken, parseSharedTokenDetails } from "@/lib/shared-tokens";
import type { SharedTokenInspection, SharedTokenReferenceKind } from "@/types/shared-token";

const NOW = Date.parse("2026-12-12T00:00:00.000Z");
const OLD = "2026-01-01T00:00:00.000Z";
const RECENT = "2026-12-01T00:00:00.000Z";

function inspection(kinds: SharedTokenReferenceKind[] = [], incompleteReason: string | null = null): SharedTokenInspection {
  return {
    checkedAt: RECENT,
    references: kinds.map((kind) => ({ repository: "guchi-apps/a", path: "x", url: "https://example.com", kind })),
    incompleteReason,
    purpose: null,
  };
}

const judge = (createdAt: string, lastReadAt: string | null, value: SharedTokenInspection | null) =>
  judgeSharedToken({ createdAt, lastReadAt, inspection: value }, NOW);

describe("judgeSharedToken", () => {
  it("最近の取得かコードの参照があれば使用中", () => {
    expect(judge(OLD, RECENT, null)).toBe("in_use");
    expect(judge(OLD, null, inspection(["code"]))).toBe("in_use");
  });

  it("文書だけ・調べ切れない・登録直後は要確認", () => {
    expect(judge(OLD, null, inspection(["doc"]))).toBe("review");
    expect(judge(OLD, null, inspection(["loose"]))).toBe("review");
    expect(judge(OLD, null, inspection([], "検索に失敗"))).toBe("review");
    expect(judge(RECENT, null, inspection())).toBe("review");
  });

  it("古い取得だけで参照が無ければ削除候補。未チェックは判定しない", () => {
    expect(judge(OLD, OLD, inspection())).toBe("unused_candidate");
    expect(judge(OLD, null, null)).toBeNull();
  });
});

describe("parseSharedTokenDetails", () => {
  it("指定されたキーだけを返し、空欄は消す指定にする", () => {
    expect(parseSharedTokenDetails({ description: " a ", sourceReference: "" })).toEqual({
      description: "a",
      sourceReference: null,
    });
    expect(parseSharedTokenDetails({ expectedConsumers: ["App"] })).toEqual({ expectedConsumers: ["app"] });
  });

  it("指定なしと不正な値は null", () => {
    expect(parseSharedTokenDetails({})).toBeNull();
    expect(parseSharedTokenDetails({ description: 1 })).toBeNull();
    expect(parseSharedTokenDetails({ sourceReference: "a".repeat(501) })).toBeNull();
  });
});
