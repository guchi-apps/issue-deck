import { describe, expect, it } from "vitest";

import type { ReleaseReviewAssignee } from "@/lib/release-review-assignee";
import { RELEASE_REVIEW_CHECKLIST_VERSION } from "@/lib/release-review-checklist";
import {
  buildReusedFindings,
  decideReleaseReviewReuse,
  readReuseSkipped,
  releaseReviewAssigneeKey,
  reusedMessage,
  type ReuseCandidate,
} from "@/lib/release-review-reuse";

const assignee: ReleaseReviewAssignee = { agent: "claude", appModel: "claude-opus-5-6" as never, claudeModel: "opus", codexModel: null };
const initialTarget = { mode: "initial" as const, decisionCount: 0, integrationState: "passed" };

function candidate(overrides: Partial<ReuseCandidate> & { findings?: Record<string, unknown> } = {}): ReuseCandidate {
  return {
    prNumber: 5771,
    state: "passed",
    agent: "claude:opus",
    unverifiedScope: null,
    decisionCount: 0,
    ...overrides,
    findings: {
      findings: [],
      review: {
        checklistVersion: RELEASE_REVIEW_CHECKLIST_VERSION,
        legacy: false,
        mode: "initial",
        checks: [{ id: "c1", status: "confirmed", evidence: "確認した" }],
      },
      coverage: { inputFiles: 10, reviewed: 10, unreadable: 0, unreviewed: 0, open: [], batches: 2, pendingBatches: 0 },
      ...(overrides.findings ?? {}),
    },
  };
}

describe("releaseReviewAssigneeKey", () => {
  it("結果の記録と同じ`担当:モデル`の形にする", () => {
    expect(releaseReviewAssigneeKey(assignee)).toBe("claude:opus");
    expect(releaseReviewAssigneeKey({ agent: "codex", appModel: "gpt" as never, claudeModel: null, codexModel: "gpt-5.5" as never })).toBe(
      "codex:gpt-5.5",
    );
  });
});

describe("decideReleaseReviewReuse", () => {
  it("同じ担当・モデル・確認項目の版で完走した別PRの結果を引き継ぐ", () => {
    const source = candidate();
    expect(decideReleaseReviewReuse({ assignee, target: initialTarget, candidates: [source] })).toEqual({ action: "reuse", source });
  });

  it("要確認（needs_check）の結果も、証跡に依存しなければ引き継ぐ", () => {
    const source = candidate({ state: "needs_check" });
    expect(decideReleaseReviewReuse({ assignee, target: initialTarget, candidates: [source] }).action).toBe("reuse");
  });

  it("別PRの記録が無ければ、理由を残さず実行する", () => {
    expect(decideReleaseReviewReuse({ assignee, target: initialTarget, candidates: [] })).toEqual({ action: "run", skipped: null });
  });

  it.each([
    ["失敗", candidate({ state: "failed" }), "完走していません"],
    ["実行中", candidate({ state: "waiting" }), "まだ終わっていません"],
    ["担当・モデル違い", candidate({ agent: "claude:sonnet" }), "担当・モデルが違います"],
    ["確認項目の版違い", candidate({ findings: { review: { checklistVersion: 1, legacy: false, mode: "initial", checks: [] } } }), "確認項目の版が違います"],
    ["再レビューの結果", candidate({ findings: { review: { checklistVersion: RELEASE_REVIEW_CHECKLIST_VERSION, legacy: false, mode: "rereview", checks: [] } } }), "再レビュー"],
    ["残りバッチあり", candidate({ findings: { coverage: { pendingBatches: 3 } } }), "確認し終えていません"],
    ["網羅の記録なし", candidate({ findings: { coverage: null } }), "確認し終えていません"],
    [
      "証跡待ちの未確認",
      candidate({ state: "needs_check", unverifiedScope: "統合検証の証跡が未確認のため" }),
      "証跡や常駐プログラムの稼働状況",
    ],
    ["元の自動対応にユーザー判断", candidate({ decisionCount: 2 }), "ユーザー判断"],
    ["元の自動対応の判断を読めない", candidate({ decisionCount: null }), "ユーザー判断"],
  ])("%sは引き継がず、理由を残す", (_label, source, reason) => {
    const decision = decideReleaseReviewReuse({ assignee, target: initialTarget, candidates: [source] });
    expect(decision.action).toBe("run");
    if (decision.action !== "run") return;
    expect(decision.skipped?.prNumber).toBe(5771);
    expect(decision.skipped?.reason).toContain(reason);
  });

  it("対象PRに再レビューの文脈・ユーザー判断があれば引き継がない", () => {
    const source = candidate();
    const rereview = decideReleaseReviewReuse({ assignee, target: { ...initialTarget, mode: "rereview" }, candidates: [source] });
    expect(rereview).toMatchObject({ action: "run", skipped: { reason: expect.stringContaining("修正の履歴") } });
    const decided = decideReleaseReviewReuse({ assignee, target: { ...initialTarget, decisionCount: 1 }, candidates: [source] });
    expect(decided).toMatchObject({ action: "run", skipped: { reason: expect.stringContaining("ユーザー判断") } });
  });

  it.each([
    ["failed", "失敗"],
    ["needs_check", "要確認"],
  ])("対象PRの統合検証が%sなら引き継がず、その結果をレビューに評価させる（#5973）", (integrationState, label) => {
    const decision = decideReleaseReviewReuse({ assignee, target: { ...initialTarget, integrationState }, candidates: [candidate()] });
    expect(decision).toMatchObject({ action: "run", skipped: { reason: expect.stringContaining(`統合検証が${label}`) } });
  });

  it("対象PRに統合検証の記録が無ければ引き継げる", () => {
    const decision = decideReleaseReviewReuse({ assignee, target: { ...initialTarget, integrationState: null }, candidates: [candidate()] });
    expect(decision.action).toBe("reuse");
  });

  it("新しい候補が使えなければ、次に新しい使える候補を選ぶ。理由は最も新しい候補のものを残す", () => {
    const running = candidate({ prNumber: 5800, state: "waiting" });
    const done = candidate({ prNumber: 5771 });
    expect(decideReleaseReviewReuse({ assignee, target: initialTarget, candidates: [running, done] })).toEqual({
      action: "reuse",
      source: done,
    });
    const decision = decideReleaseReviewReuse({
      assignee,
      target: initialTarget,
      candidates: [running, candidate({ prNumber: 5771, agent: "codex:gpt" })],
    });
    expect(decision).toMatchObject({ action: "run", skipped: { prNumber: 5800, reason: expect.stringContaining("PR #5800") } });
  });
});

describe("buildReusedFindings", () => {
  it("元の結果を写し、元のPRでの実行の印は外して引き継ぎ元を残す", () => {
    const updatedAt = new Date("2026-11-30T13:40:00Z");
    const findings = buildReusedFindings({
      source: {
        prNumber: 5771,
        updatedAt,
        findings: {
          findings: [{ title: "x" }],
          previousRun: { state: "failed" },
          autoRerun: { at: "x" },
          continuation: { host: "subpc" },
          reuseSkipped: { prNumber: 1, reason: "r" },
        },
      },
      targetFindings: { previousRun: { state: "needs_check" }, awaitingIntegration: { since: "x" } },
    });
    expect(findings).toEqual({
      findings: [{ title: "x" }],
      previousRun: { state: "needs_check" },
      reusedFrom: { prNumber: 5771, at: updatedAt.toISOString() },
    });
  });
});

describe("reusedMessage・readReuseSkipped", () => {
  it("AIを呼んでいないことを先頭に書く", () => {
    expect(reusedMessage(5771, null)).toContain("PR #5771");
    expect(reusedMessage(5771, "本文")).toMatch(/AIを呼んでいません）。\n\n本文$/);
  });

  it("引き継がなかった理由を読む", () => {
    expect(readReuseSkipped({ reuseSkipped: { prNumber: 3, reason: "r" } })).toEqual({ prNumber: 3, reason: "r" });
    expect(readReuseSkipped({ reuseSkipped: { prNumber: "3" } })).toBeNull();
    expect(readReuseSkipped(null)).toBeNull();
  });
});
