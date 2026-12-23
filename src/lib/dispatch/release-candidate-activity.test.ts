import { describe, expect, it } from "vitest";

import {
  describeCandidateActivity,
  type CandidateActivityInput,
} from "@/lib/dispatch/release-activity-rows";

const base: CandidateActivityInput = {
  phase: "review",
  productionStopped: false,
  autoPublish: null,
  stalledFix: null,
  approval: null,
};
const auto = { stoppedAt: null, stopReason: null };
const stopped = { stoppedAt: new Date("2026-12-01T00:00:00Z"), stopReason: "利用者が停止しました" };
const approval = (approvedAt: string, runStatus: string | null) => ({
  status: "active" as const,
  approvedAt: new Date(approvedAt),
  runStatus,
});

describe("describeCandidateActivity（#5839）", () => {
  it("全自動が動いていれば、承認待ちの段階でも人の番にしない", () => {
    expect(describeCandidateActivity({ ...base, autoPublish: auto, phase: "awaiting_approval" })).toEqual({
      status: "running",
      statusLabel: "自動実行中（mainマージ）",
      note: null,
    });
    expect(describeCandidateActivity({ ...base, autoPublish: auto }).statusLabel).toBe("自動実行中（検証と修正）");
  });

  it("全自動が止まった候補は、理由を添えて人の番にする", () => {
    expect(describeCandidateActivity({ ...base, autoPublish: stopped })).toEqual({
      status: "your_turn",
      statusLabel: "自動公開が停止",
      note: "利用者が停止しました",
    });
  });

  it("全自動が動いたままでも、修正が止まっていれば人の番にする", () => {
    const view = describeCandidateActivity({
      ...base,
      autoPublish: auto,
      stalledFix: { issueNumber: 12, reason: "テストが通りません" },
    });
    expect(view.status).toBe("your_turn");
    expect(view.note).toBe("テストが通りません 修正Issue #12 を確認してください");
  });

  it("手動の公開承認の後は進行中にし、系列が止まっていれば人の番にする", () => {
    const input = { ...base, phase: "awaiting_approval" as const };
    expect(describeCandidateActivity({ ...input, approval: approval("2026-12-02T00:00:00Z", "checking") }).statusLabel).toBe("自動公開待ち");
    expect(describeCandidateActivity({ ...input, approval: approval("2026-12-02T00:00:00Z", "needs_attention") }).status).toBe("your_turn");
    expect(describeCandidateActivity(input)).toEqual({ status: "your_turn", statusLabel: "本番承認待ち", note: null });
  });

  it("全自動が止まった後に出し直した承認は、その系列の進行を出す", () => {
    const input = { ...base, phase: "preparing" as const, autoPublish: stopped };
    expect(describeCandidateActivity({ ...input, approval: approval("2026-12-02T00:00:00Z", "checking") })).toEqual({
      status: "running",
      statusLabel: "最終検証中",
      note: null,
    });
    expect(describeCandidateActivity({ ...input, approval: approval("2026-11-30T00:00:00Z", "checking") }).statusLabel).toBe("自動公開が停止");
  });

  it("mainへのマージ後は全自動の停止を見ず、稼働確認の停止で表す", () => {
    expect(describeCandidateActivity({ ...base, phase: "deploying", autoPublish: stopped }).status).toBe("running");
    expect(describeCandidateActivity({ ...base, phase: "verifying_production", productionStopped: true }).status).toBe("your_turn");
  });
});
