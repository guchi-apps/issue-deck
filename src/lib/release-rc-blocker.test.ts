import { describe, expect, it } from "vitest";

import { decideRcFixBlocker, STOP_FIX_SERIES_LABEL, type RcBlockerSeries } from "@/lib/release-rc-blocker";

const held: RcBlockerSeries = {
  id: "s1",
  status: "awaiting_decision",
  active: true,
  issueNumber: 1375,
  fixPrNumber: 1381,
  stopReason: "内部確認: 独立レビューの指摘が残っています",
  sourceKind: "review_finding",
  itemTitles: ["利用許可の取り消しを再確認しない"],
  pause: null,
};

const decide = (series: RcBlockerSeries[], titles: string[] | null = ["別の指摘"]) =>
  decideRcFixBlocker({ phase: "review", series, currentFindingTitles: titles });

describe("decideRcFixBlocker（#5864）", () => {
  it("内部確認の保留（RC-82の状態）は、理由と「系列を止める」を主操作にする", () => {
    const blocker = decide([held]);
    expect(blocker?.reason).toContain("内部確認が終わっていない");
    expect(blocker?.reason).toContain("公開承認は、この修正系列が終わるか止まるまで出ません");
    expect(blocker?.primary.label).toBe(STOP_FIX_SERIES_LABEL);
    expect(blocker?.others).toEqual([]);
  });

  it("系列の指摘がすべて現在の結果にあるときだけ、判断で受け入れる方法を示す", () => {
    expect(decide([held], ["利用許可の取り消しを再確認しない", "別の指摘"])?.others.map((a) => a.kind)).toEqual(["accept_findings"]);
    expect(decide([held], null)?.others).toEqual([]);
  });

  it("一時停止は再開を、無関係な変更の判断待ちは取り込みを主操作にする", () => {
    const pause = { kind: "budget_reached" as const, message: "稼働予算を超えました", nextAction: "予算を追加してください", autoResumable: false, resumeNeed: "budget" as const };
    expect(decide([{ ...held, status: "fix_in_progress", pause }])?.primary).toMatchObject({ kind: "resume_internal", label: "予算を追加して再開" });
    expect(decide([{ ...held, stopReason: "developへ無関係な変更が入りました" }])?.primary.kind).toBe("accept_extra");
  });

  it("実装中は操作不要。作り直し・再チェック中、終わった系列、公開承認より後の段階では出さない", () => {
    expect(decide([{ ...held, status: "fix_in_progress" }])).toMatchObject({ needsUser: false, primary: { kind: "view_progress" } });
    expect(decide([{ ...held, status: "rebuilding" }])).toBeNull();
    expect(decide([{ ...held, status: "stopped", active: false }])).toBeNull();
    expect(decideRcFixBlocker({ phase: "preparing", series: [held], currentFindingTitles: null })).toBeNull();
  });

  it("内部確認の保留・一時停止で未解決の指摘があれば、受け入れを解除方法に挙げる（#5875）", () => {
    const open = { ...held, openInternalFindings: 2 };
    expect(decide([open])?.others.map((a) => a.kind)).toEqual(["accept_internal"]);
    const pause = { kind: "no_progress" as const, message: "進捗がありません", nextAction: "方針を入力してください", autoResumable: false, resumeNeed: "direction" as const };
    expect(decide([{ ...open, status: "fix_in_progress", pause }])?.others.map((a) => a.kind)).toEqual(["stop_series", "accept_internal"]);
  });

  it("予算・環境・判断による一時停止では、受け入れだけでは取り込まれないと書く（#5886）", () => {
    const open = { ...held, status: "fix_in_progress" as const, openInternalFindings: 1 };
    const stalled = { kind: "recurring_finding" as const, message: "同じ指摘", nextAction: "方針を入力", autoResumable: false, resumeNeed: "direction" as const };
    const budget = { kind: "budget_reached" as const, message: "予算超過", nextAction: "予算を追加", autoResumable: false, resumeNeed: "budget" as const };
    const effectOf = (pause: RcBlockerSeries["pause"]) => decide([{ ...open, pause }])?.others.find((a) => a.kind === "accept_internal")?.effect;
    expect(effectOf(stalled)).toContain("完了していれば取り込みます");
    expect(effectOf(budget)).toContain("受け入れでは解けない");
    expect(effectOf(budget)).toContain("「予算を追加して再開」も必要です");
    expect(effectOf({ ...budget, kind: "environment", autoResumable: true, resumeNeed: "none" })).toContain("「再開する」も必要です");
  });
});
