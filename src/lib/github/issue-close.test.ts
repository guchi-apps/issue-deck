import { describe, expect, it } from "vitest";

import {
  CLOSE_CATEGORIES,
  isAnyCloseReasonLabel,
  isCloseReasonLabelName,
  isLabelClearedOnClose,
} from "@/lib/github/issue-close";

describe("isLabelClearedOnClose", () => {
  it("`00.check-user`と理由ラベル（旧名を含む）・`11.local`を対象にする", () => {
    expect(isLabelClearedOnClose("00.check-user")).toBe(true);
    expect(isLabelClearedOnClose("01.check-plan")).toBe(true);
    expect(isLabelClearedOnClose("01.check-blocked")).toBe(true);
    expect(isLabelClearedOnClose("00.qa-answered")).toBe(true);
    expect(isLabelClearedOnClose("11.local")).toBe(true);
  });

  it("実装オプション・種別・クローズ理由は対象にしない", () => {
    // `21.plan-required`は再オープンしたときも計画提示が要るため残す
    expect(isLabelClearedOnClose("21.plan-required")).toBe(false);
    expect(isLabelClearedOnClose("50.feature")).toBe(false);
    expect(isLabelClearedOnClose("71.manual-step")).toBe(false);
    expect(isLabelClearedOnClose("91.Close: duplicate")).toBe(false);
  });
});

describe("クローズの分類（#6524）", () => {
  it("完了と確認しないは内訳なし、残り2つは`not_planned`で内訳を持つ", () => {
    expect(CLOSE_CATEGORIES.map((c) => [c.id, c.stateReason, c.reasons.length])).toEqual([
      ["done", "completed", 0],
      ["skipped", "not_planned", 0],
      ["declined", "not_planned", 4],
      ["elsewhere", "not_planned", 3],
    ]);
  });

  it("内訳のラベルは重複せず、APIの入力検証を通る", () => {
    const names = CLOSE_CATEGORIES.flatMap((c) => [
      ...(c.labelName ? [c.labelName] : []),
      ...c.reasons.map((r) => r.name),
    ]);
    expect(new Set(names).size).toBe(names.length);
    for (const name of names) {
      expect(name).toMatch(/^9\d\.Close: /);
      expect(isCloseReasonLabelName(name)).toBe(true);
    }
  });

  it("`96.Close: completed`は選択肢に無いが、閉じ直すときに外す対象には含む", () => {
    expect(isCloseReasonLabelName("96.Close: completed")).toBe(false);
    expect(isAnyCloseReasonLabel("96.Close: completed")).toBe(true);
  });

  it("一覧に無いラベル名は受け付けない（任意のラベルを付けさせない）", () => {
    for (const name of ["99.Close: unknown", "11.local"]) {
      expect(isCloseReasonLabelName(name)).toBe(false);
      expect(isAnyCloseReasonLabel(name)).toBe(false);
    }
  });
});
