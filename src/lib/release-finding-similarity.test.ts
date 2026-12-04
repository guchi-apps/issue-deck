import { describe, expect, it } from "vitest";

import { groupSimilarFindings, planFixSelection } from "@/lib/release-finding-similarity";

const findings = [
  { id: "a", title: "つなぎ直したターンが失敗すると「もう一度」が前の指示を再送し得る", file: "src/chat.ts" },
  { id: "b", title: "つなぎ直したターンの失敗後、「もう一度」で前の指示が再送される可能性", file: "src/chat.ts" },
  { id: "c", title: "確認待ちに残る案でもHermesが「覚えました」と案内する", file: "src/hermes.ts" },
  { id: "d", title: "確認待ちに残る案でも、Hermesは「覚えました」と案内してしまう", file: "src/hermes.ts" },
  { id: "e", title: "利用許可の取り消しを再確認しない", file: "src/hermes.ts" },
];
const none = () => false;

describe("言い換えの指摘のまとめ（#5864）", () => {
  it("同じファイルの言い換えをまとめ、別の指摘は分ける", () => {
    expect(groupSimilarFindings(findings)).toEqual([[0, 1], [2, 3], [4]]);
  });

  it("既定の選択は、まとまりごとに代表の1件", () => {
    expect(planFixSelection({ findings, isExcluded: none })).toMatchObject({ selected: [0, 2, 4], onlyFixNow: false });
  });

  it("「今回直す」の判断があれば、既定はそれだけにする", () => {
    expect(planFixSelection({ findings, isExcluded: none, fixNowIds: ["d"] })).toMatchObject({ selected: [3], onlyFixNow: true });
  });

  it("修正しない判断の指摘は選ばず、まとまりの別の指摘を代表にする", () => {
    expect(planFixSelection({ findings, isExcluded: (i) => i === 0 }).selected).toEqual([1, 2, 4]);
  });
});
