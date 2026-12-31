import { describe, expect, it } from "vitest";

import { findChangedPlanOutlineItems, parsePlanOutline } from "@/lib/check-flow/plan-outline";

const PREVIOUS = "## 要約\n\n概要: 目的の文\n\n追加:\n- A\n- B\n";

function changed(previous: string | null, current: string): string[] {
  const items = parsePlanOutline(current) ?? [];
  const ids = findChangedPlanOutlineItems(previous, items);
  return items.filter((item) => ids.has(item.id)).map((item) => item.text);
}

describe("findChangedPlanOutlineItems（#6732）", () => {
  it("追加・変更した項目だけを返す", () => {
    expect(changed(PREVIOUS, "## 要約\n\n概要: 目的の文\n\n追加:\n- A\n- B2\n- C\n")).toEqual([
      "B2",
      "C",
    ]);
  });

  it("区分を移した項目は変更とみなす", () => {
    expect(changed(PREVIOUS, "## 要約\n\n概要: 目的の文\n\n追加:\n- A\n\n変更:\n- B\n")).toEqual([
      "B",
    ]);
  });

  it("前回の計画が無ければ何も返さない", () => {
    expect(changed(null, PREVIOUS)).toEqual([]);
  });

  it("前回が要点に分けられない書式なら、本文に無い項目だけを返す", () => {
    expect(changed("目的の文\n- A", PREVIOUS)).toEqual(["B"]);
  });
});
