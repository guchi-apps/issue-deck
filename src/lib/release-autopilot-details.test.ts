import { describe, expect, it } from "vitest";

import { describeAutoPublishDetails, type AutoPublishDetailInput } from "@/lib/release-autopilot-details";
import type { RcFinalizationOverview } from "@/lib/release-finalize-run";

const NOW = new Date("2026-01-01T00:10:00Z").getTime();

function input(overrides: Partial<AutoPublishDetailInput> = {}): AutoPublishDetailInput {
  return { phase: "preparing", running: true, importing: false, verification: null, nowMs: NOW, ...overrides };
}

function finalization(current: object, checks: object | null = null): RcFinalizationOverview {
  return {
    current: { createdAt: "2026-01-01T00:05:48Z", statusLabel: "依頼中", version: "1.2.0", finalHeadSha: "abc", runUrl: null, ...current },
    checks,
  } as unknown as RcFinalizationOverview;
}

const section = (state: string, progress: object | null = null) => ({ state, findings: [], progress });
const verification = (headSha: string, integration: object) =>
  ({ target: { headSha }, integration, aiReview: section("passed") }) as unknown as AutoPublishDetailInput["verification"];

describe("describeAutoPublishDetails", () => {
  it("公開準備の記録が未取得なら読み込み中にする", () => {
    expect(describeAutoPublishDetails(input())).toMatchObject({ loading: true, details: [] });
  });

  it("版の確定中は、版を上げる前の合格を並べない", () => {
    const view = describeAutoPublishDetails(
      input({ finalization: finalization({ status: "requested" }), verification: verification("abc", section("passed")) }),
    );
    expect(view.elapsed).toBe("4分12秒");
    expect(view.details.map((d) => [d.label, d.value])).toEqual([
      ["版の確定", "実行中"],
      ["CIとビルド", "版の確定後に実行"],
      ["統合検証", "版の確定後に実行"],
      ["全体レビュー", "版の確定後に実行"],
    ]);
  });

  it("版の確定後は、CIのジョブと同じ対象の検証の工程を出す", () => {
    const progress = {
      jobStatus: "running",
      requestedAt: "2026-01-01T00:08:00Z",
      claimedAt: null,
      startedAt: "2026-01-01T00:09:00Z",
      lastReportAt: "2026-01-01T00:09:30Z",
      finishedAt: null,
      steps: [{ key: "test", label: "テスト" }],
      currentIndex: 0,
      commandPosition: null,
      host: "subpc",
      stalledAfterMs: 600_000,
    };
    const checks = {
      ciState: "pending",
      aiReviewWaived: false,
      ciChecks: [
        { name: "lint", status: "completed", conclusion: "success", startedAt: "2026-01-01T00:00:00Z", completedAt: "2026-01-01T00:00:38Z", htmlUrl: null },
        { name: "build", status: "in_progress", conclusion: null, startedAt: "2026-01-01T00:08:00Z", completedAt: null, htmlUrl: null },
      ],
      reverify: [{ kind: "integration", label: "統合検証", state: "running", reason: null }],
    };
    const done = finalization({ status: "applied" }, checks);
    const same = describeAutoPublishDetails(input({ finalization: done, verification: verification("abc", section("running", progress)) }));
    expect(same.details.map((d) => d.value)).toEqual(["v1.2.0", "1/2 完了", "実行中"]);
    expect(same.details[1].children!.map((d) => d.value)).toEqual(["38秒", "実行中 2分00秒"]);
    expect(same.details[2].note).toBe("テスト ・ 経過 1分00秒");

    const other = describeAutoPublishDetails(input({ finalization: done, verification: verification("old", section("running", progress)) }));
    expect(other.details[2].note).toBeUndefined();

    const stalled = describeAutoPublishDetails(
      input({ finalization: done, verification: verification("abc", section("running", { ...progress, lastReportAt: "2025-12-31T23:00:00Z" })) }),
    );
    expect(stalled.details[2]).toMatchObject({ state: "stalled", value: "応答なし" });
  });

  it("mainマージ後の工程と、停止中の公開準備には内訳を出さない", () => {
    for (const overrides of [{ phase: "deploying" }, { phase: "verifying_production" }, { running: false }]) {
      expect(describeAutoPublishDetails(input(overrides))).toMatchObject({ details: [], loading: false });
    }
  });
});
