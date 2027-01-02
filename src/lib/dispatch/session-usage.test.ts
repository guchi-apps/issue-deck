import { describe, expect, it } from "vitest";

import {
  parseSessionUsagePayload,
  parseSessionUsageReport,
} from "@/lib/dispatch/session-usage";

/**
 * トークン使用量の報告（#2504）の受け取り。
 *
 * **ここの要点は「壊れた行を捨てて残りを受け入れる」こと。** `DispatchSession`の報告
 * （`session-state.ts`）は1件でも壊れていたら全体を拒否するが、あちらは落とすと「消えた」と
 * 判定されてしまうためで、こちらは落としても次の報告で入り直す。転記の形はClaude Codeの
 * 内部仕様なので、想定外が1件混ざっただけでその日の数字が丸ごと欠けるほうが損になる。
 */

function reportInput(overrides: Record<string, unknown> = {}) {
  return {
    sessionId: "abc-123",
    transcript: "/home/u/.claude/projects/-slug/abc-123.jsonl",
    kind: "implementation",
    repository: "issue-deck",
    issue: 2504,
    responses: 10,
    input: 100,
    cacheCreate5m: 200,
    cacheCreate1h: 300,
    cacheRead: 400,
    output: 50,
    costUsd: 1.25,
    inputCostUsd: 1.0,
    outputCostUsd: 0.25,
    planCostUsd: 0.3,
    implementationCostUsd: 0.95,
    models: ["claude-opus-5"],
    startedAt: "2026-08-30T01:00:00.000Z",
    endedAt: "2026-08-30T02:00:00.000Z",
    ...overrides,
  };
}

describe("parseSessionUsageReport", () => {
  it("シェルが送る形をそのまま受け取れる", () => {
    const parsed = parseSessionUsageReport(reportInput());
    expect(parsed).toMatchObject({
      agent: "claude",
      sessionId: "abc-123",
      kind: "implementation",
      repository: "issue-deck",
      issueNumber: 2504,
      responses: 10,
      cacheCreate1hTokens: 300,
      costUsd: 1.25,
    });
    expect(parsed?.startedAt.toISOString()).toBe("2026-08-30T01:00:00.000Z");
  });

  it("金額の内訳を受け取り、片方でも欠けたら両方nullにする（#2626）", () => {
    expect(parseSessionUsageReport(reportInput())).toMatchObject({
      inputCostUsd: 1.0,
      outputCostUsd: 0.25,
    });

    // 内訳を送らない古いpollerからの報告も、行そのものは落とさない。
    const legacy = reportInput();
    delete (legacy as Record<string, unknown>).inputCostUsd;
    delete (legacy as Record<string, unknown>).outputCostUsd;
    expect(parseSessionUsageReport(legacy)).toMatchObject({
      costUsd: 1.25,
      inputCostUsd: null,
      outputCostUsd: null,
    });

    // 片側だけ・壊れた値は内訳なしとして扱う（「料金＝入力＋出力」が崩れるため）。
    for (const broken of [{ outputCostUsd: null }, { inputCostUsd: -1 }, { outputCostUsd: "0.25" }]) {
      const parsed = parseSessionUsageReport(reportInput(broken));
      expect(parsed?.costUsd).toBe(1.25);
      expect(parsed?.inputCostUsd).toBeNull();
      expect(parsed?.outputCostUsd).toBeNull();
    }
  });

  it("計画/実装の内訳を受け取り、片方でも欠けたら両方nullにする（#2646）", () => {
    expect(parseSessionUsageReport(reportInput())).toMatchObject({
      planCostUsd: 0.3,
      implementationCostUsd: 0.95,
    });

    // Plan modeを使っていないセッションは両方送られてこない（集計側がnullのまま送る）。
    const noPlan = reportInput();
    delete (noPlan as Record<string, unknown>).planCostUsd;
    delete (noPlan as Record<string, unknown>).implementationCostUsd;
    expect(parseSessionUsageReport(noPlan)).toMatchObject({
      costUsd: 1.25,
      planCostUsd: null,
      implementationCostUsd: null,
    });

    // 片側だけ・壊れた値は区分なしとして扱う。
    for (const broken of [{ implementationCostUsd: null }, { planCostUsd: -1 }]) {
      const parsed = parseSessionUsageReport(reportInput(broken));
      expect(parsed?.costUsd).toBe(1.25);
      expect(parsed?.planCostUsd).toBeNull();
      expect(parsed?.implementationCostUsd).toBeNull();
    }
  });

  it("Codexの報告を区別し、未知のエージェントは捨てる", () => {
    expect(parseSessionUsageReport(reportInput({ agent: "codex" }))?.agent).toBe("codex");
    expect(parseSessionUsageReport(reportInput({ agent: "gemini" }))?.agent).toBe("gemini");
    expect(parseSessionUsageReport(reportInput({ agent: "other" }))).toBeNull();
  });

  it("Issue番号・リポジトリを持たないセッション（計画レビュー・横断質問）も受け取る", () => {
    const parsed = parseSessionUsageReport(
      reportInput({ kind: "question", repository: null, issue: null }),
    );
    expect(parsed?.repository).toBeNull();
    expect(parsed?.issueNumber).toBeNull();
  });

  it("コードレビューの種別を受け取る（#2832）", () => {
    const parsed = parseSessionUsageReport(
      reportInput({ kind: "code-review", repository: "asset-manager", issue: 310 }),
    );
    expect(parsed?.kind).toBe("code-review");
    expect(parsed?.repository).toBe("asset-manager");
  });

  it("一覧に無い種別も、形が合っていれば受け取る（#2832）", () => {
    // 集計するpollerは`develop`から走り、報告先は本番（`main`）。一覧で弾くと、シェル側が
    // 新しい種別を送り始めてからリリースが届くまで、その種別のセッションが丸ごと消える。
    expect(parseSessionUsageReport(reportInput({ kind: "future-kind" }))?.kind).toBe("future-kind");
  });

  it.each([
    ["セッションIDが空", { sessionId: "" }],
    ["種別が種別の形をしていない", { kind: "Code Review!" }],
    ["種別がカラムに入らない長さ", { kind: "a".repeat(33) }],
    ["トークン数が負", { cacheRead: -1 }],
    ["金額が数値でない", { costUsd: "1.25" }],
    ["時刻が壊れている", { endedAt: "きのう" }],
    ["モデルが文字列の配列でない", { models: [1] }],
    ["応答が0（数える意味が無い）", { responses: 0 }],
  ])("%s 行は受け取らない", (_label, overrides) => {
    expect(parseSessionUsageReport(reportInput(overrides))).toBeNull();
  });
});

describe("parseSessionUsagePayload", () => {
  it("壊れた行だけを捨て、読めた行は受け入れる", () => {
    const parsed = parseSessionUsagePayload({
      host: "subpc",
      reportedAt: "2026-08-30T03:00:00.000Z",
      sessions: [reportInput(), reportInput({ kind: "壊れている" })],
    });

    expect(parsed?.sessions).toHaveLength(1);
    expect(parsed?.skipped).toBe(1);
    expect(parsed?.reportedAt.toISOString()).toBe("2026-08-30T03:00:00.000Z");
  });

  it("sessionsが配列でない本文は受け取らない", () => {
    expect(parseSessionUsagePayload({ host: "subpc", sessions: null })).toBeNull();
    expect(parseSessionUsagePayload(null)).toBeNull();
  });

  it("1回で受け取る件数には上限がある（pollerは分けて送る）", () => {
    const sessions = Array.from({ length: 501 }, (_unused, index) =>
      reportInput({ sessionId: `id-${index}` }),
    );
    expect(parseSessionUsagePayload({ host: "subpc", sessions })).toBeNull();
  });

  it("報告時刻が無ければ受け取った時刻で埋める", () => {
    const before = Date.now();
    const parsed = parseSessionUsagePayload({ host: "subpc", sessions: [] });
    expect(parsed?.reportedAt.getTime()).toBeGreaterThanOrEqual(before);
  });
});

describe("parseSessionUsageReport の対象PR（#6334）", () => {
  it("prを受け取り、送ってこない報告はnullにする", () => {
    expect(parseSessionUsageReport(reportInput({ pr: 6336 }))?.prNumber).toBe(6336);
    expect(parseSessionUsageReport(reportInput())?.prNumber).toBeNull();
    expect(parseSessionUsageReport(reportInput({ pr: -1 }))?.prNumber).toBeNull();
  });
});
