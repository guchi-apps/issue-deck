import { describe, expect, it } from "vitest";

import { parseCheckContext, pickFallbackComment } from "@/lib/check-flow/context";
import { buildPlanOutlineInstructions, parsePlanOutline } from "@/lib/check-flow/plan-outline";
import {
  buildCheckFlowKeys,
  mergeCheckFlowOrder,
  nextCheckFlowKey,
  parseCheckFlowKey,
  postponeCheckFlowKey,
  withCheckFlow,
} from "@/lib/check-flow/queue";

describe("順送りの項目と順序", () => {
  const keys = buildCheckFlowKeys({
    publicationRepositories: ["owner/app"],
    pullRequestIds: ["owner/app#3"],
    issueIds: ["1", "2"],
  });

  it("公開・PR・Issueの順に並べる", () => {
    expect(keys).toEqual(["publish:owner/app", "pr:owner/app#3", "issue:1", "issue:2"]);
  });

  it("片付いた項目を飛ばして次へ進み、末尾からは先頭へ回る", () => {
    expect(nextCheckFlowKey(keys, "issue:1", ["publish:owner/app", "issue:1"])).toBe("publish:owner/app");
    expect(nextCheckFlowKey(keys, "issue:1", ["issue:1"])).toBeNull();
  });

  it("「あとで」は末尾へ回し、増えた項目は末尾へ足す", () => {
    expect(postponeCheckFlowKey(keys, "publish:owner/app").at(-1)).toBe("publish:owner/app");
    expect(mergeCheckFlowOrder(keys, ["issue:9"])).toEqual([...keys, "issue:9"]);
  });

  it("キーの解釈とURLへの付与", () => {
    expect(parseCheckFlowKey("pr:owner/app#3")).toEqual({ kind: "pr", id: "owner/app#3" });
    expect(parseCheckFlowKey("1")).toBeNull();
    expect(withCheckFlow("/dashboard?a=1", "issue:1")).toBe("/dashboard?a=1&checkflow=issue%3A1");
  });
});

describe("確認の背景", () => {
  it("3項目を読み取り、次の見出しで止まる", () => {
    const text = "前置き\n\n### 確認の背景\n- ここまで: 調査した\n- 確認の理由：仕様の判断が要る\n- **押すと**: 実装を続ける\n\n## 別の節\n- ここまで: 無関係";
    expect(parseCheckContext(text)).toEqual({ done: "調査した", why: "仕様の判断が要る", effect: "実装を続ける" });
  });

  it("書かれていなければnull。直近のコメントは計画レビューを避ける", () => {
    expect(parseCheckContext("ふつうの本文")).toBeNull();
    expect(pickFallbackComment([{ body: "報告" }, { body: "指摘 <!-- supervisor:plan-review -->" }])).toBe("報告");
  });
});

describe("計画の要点", () => {
  const plan = [
    "## 要約",
    "",
    "**一覧に並び替えを足す**",
    "",
    "概要: 探しやすくする",
    "",
    "追加",
    "- 並び替えボタン",
    "",
    "変更",
    "- 並び順を覚える",
    "",
    "削除",
    "- なし",
    "",
    "影響範囲: 一覧のみ",
    "",
    "懸念点",
    "- 件数が多いと遅い",
    "",
    "## 変更するファイル",
    "- `a.ts`",
  ].join("\n");

  it("目的・追加・変更・懸念を項目にする（「なし」は出さない）", () => {
    expect(parsePlanOutline(plan)?.map((item) => [item.section, item.text])).toEqual([
      ["purpose", "探しやすくする"],
      ["add", "並び替えボタン"],
      ["change", "並び順を覚える"],
      ["concern", "件数が多いと遅い"],
    ]);
  });

  it("番号付きの書式も読む", () => {
    const numbered = "## 要約\n1. **タイトル** — 何か\n2. **概要** — なぜ\n3. **今回追加する・変更する・削除する機能**\n   追加\n   - ボタン\n5. **懸念点** — なし";
    expect(parsePlanOutline(numbered)?.map((item) => item.section)).toEqual(["purpose", "add"]);
  });

  it("書式が崩れた計画はnull", () => {
    expect(parsePlanOutline("直接直します")).toBeNull();
    expect(parsePlanOutline("## 要約\n全部直します")).toBeNull();
  });

  it("指示のある項目だけを本文へまとめる", () => {
    const items = parsePlanOutline(plan)!;
    expect(buildPlanOutlineInstructions(items, {})).toBe("");
    expect(buildPlanOutlineInstructions(items, { [items[1].id]: "右端に置く" })).toContain("【追加】並び替えボタン\n  指示: 右端に置く");
  });
});
