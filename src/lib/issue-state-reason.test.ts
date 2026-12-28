import { describe, expect, it } from "vitest";

import { closedStateLabel } from "@/lib/issue-state-reason";
import type { Issue, IssueStateReason } from "@/types/issue";

function label(stateReason: IssueStateReason, ...names: string[]) {
  const labels = names.map((name) => ({ name })) as Issue["labels"];
  return closedStateLabel({ stateReason, labels });
}

describe("closedStateLabel", () => {
  it("分類と内訳を出す", () => {
    expect(label("completed")).toBe("完了");
    expect(label("not_planned", "30.bug", "95.Close: obsolete")).toBe("対応しない・不要になった");
    expect(label("not_planned", "97.Close: wrong-repository")).toBe("別で対応・リポジトリが違う");
    expect(label("not_planned")).toBe("対応しない");
  });

  it("完了なら、前回の理由ラベルが残っていても完了と出す", () => {
    expect(label("completed", "91.Close: duplicate")).toBe("完了");
  });

  it("種別が分からないものを完了と言い切らない", () => {
    expect(label(null)).toBe("クローズ");
  });
});
