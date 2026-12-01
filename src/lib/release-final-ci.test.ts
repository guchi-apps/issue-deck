import { describe, expect, it } from "vitest";

import { describeAutoPublishView } from "@/lib/release-autopilot-view";
import {
  decideFinalCiFailure,
  describeFinalCiFailure,
  findFinalCiRerunBlock,
  type FinalCiCheck,
  type FinalCiRecord,
  type FinalCiRun,
} from "@/lib/release-final-ci";

const HEAD = "c".repeat(40);
const NOW = new Date("2026-12-01T11:00:00Z");

const check = (over: Partial<FinalCiCheck> = {}): FinalCiCheck => ({
  name: "unit-tests (2)",
  status: "completed",
  conclusion: "failure",
  htmlUrl: "https://github.com/o/r/actions/runs/1/job/2",
  runId: 1,
  ...over,
});
const run = (over: Partial<FinalCiRun> = {}): FinalCiRun => ({ status: "completed", conclusion: "failure", attempt: 1, ...over });
const record: FinalCiRecord = { headSha: HEAD, runs: [{ id: 1, attempt: 1 }], requestedAt: NOW.toISOString(), failure: null };

const decide = (over: Partial<Parameters<typeof decideFinalCiFailure>[0]> = {}) =>
  decideFinalCiFailure({ now: NOW, headSha: HEAD, checks: [check()], runs: new Map([[1, run()]]), record: null, block: null, ...over });

describe("decideFinalCiFailure（版を上げた後のCI失敗。#5797）", () => {
  it("初めての失敗は、失敗したrunを再実行する", () => {
    expect(decide()).toEqual({ action: "rerun", runIds: [1] });
  });

  it("実行中の検査・runがある間は待つ", () => {
    expect(decide({ checks: [check(), check({ name: "build", status: "in_progress", conclusion: null })] })).toEqual({ action: "wait" });
    expect(decide({ runs: new Map([[1, run({ status: "in_progress", conclusion: null })]]) })).toEqual({ action: "wait" });
    expect(decide({ runs: new Map() })).toEqual({ action: "wait" });
  });

  it("再実行した試行も失敗したら止める（繰り返さない）", () => {
    expect(decide({ record, runs: new Map([[1, run({ attempt: 2 })]]) })).toEqual({ action: "stop", reason: "failed_again" });
  });

  it("再実行が反映されるまでは待ち、始まらないまま過ぎたら止める", () => {
    expect(decide({ record })).toEqual({ action: "wait" });
    expect(decide({ record, now: new Date(NOW.getTime() + 11 * 60 * 1000) })).toEqual({ action: "stop", reason: "rerun_not_started" });
    expect(decide({ record, runs: new Map([[1, run({ conclusion: "success", attempt: 2 })]]) })).toEqual({ action: "wait" });
  });

  it("止めた記録がある間は何もしない。別のheadの記録は使わない", () => {
    expect(decide({ record: { ...record, failure: { reason: "failed_again", checks: [] } } })).toEqual({ action: "wait" });
    expect(decide({ record: { ...record, headSha: "d".repeat(40) } })).toEqual({ action: "rerun", runIds: [1] });
  });

  it("条件を外れていれば再実行せずに止める", () => {
    expect(decide({ block: "expired" })).toEqual({ action: "stop", reason: "expired" });
  });

  it("GitHub Actions以外の検査は再実行できないので止める", () => {
    expect(decide({ checks: [check({ runId: null })] })).toEqual({ action: "stop", reason: "not_rerunnable" });
    expect(decide({ checks: [] })).toEqual({ action: "stop", reason: "not_rerunnable" });
  });
});

describe("findFinalCiRerunBlock", () => {
  const base = { now: NOW, startedAt: new Date(NOW.getTime() - 60_000), autoPublishStopped: false, approvalActive: true, labels: [] as string[] };

  it("開始から24時間以内・停止なし・人の確認ラベルなしなら再実行してよい", () => {
    expect(findFinalCiRerunBlock(base)).toBeNull();
  });

  it.each([
    [{ autoPublishStopped: true }, "stopped"],
    [{ approvalActive: false }, "not_approved"],
    [{ startedAt: new Date(NOW.getTime() - 24 * 60 * 60 * 1000) }, "expired"],
    [{ labels: ["00.check-user"] }, "human_check_label"],
    [{ labels: ["22.merge-confirm-required"] }, "human_check_label"],
  ])("%oなら%s", (over, reason) => {
    expect(findFinalCiRerunBlock({ ...base, ...over })).toBe(reason);
  });
});

describe("止まったときの画面（#5797）", () => {
  const failure = { reason: "failed_again" as const, checks: [{ name: "unit-tests (2)", url: "https://example.test/log" }] };
  const view = describeAutoPublishView({
    phase: "preparing",
    autoPublish: { active: false, stopCode: "final_ci_failed", stopReason: describeFinalCiFailure(failure) },
    publishApproved: true,
    importing: false,
    productionStopped: false,
    verification: null,
    finalization: { current: { version: "8.119.4", status: "applied", ciFailure: failure, createdAt: NOW.toISOString() } } as never,
  })!;

  it("赤い工程は最終検証で、失敗した検査の名前とログへのリンクを出す", () => {
    expect(view.steps.filter((s) => s.state === "failed").map((s) => s.label)).toEqual(["最終検証"]);
    const ci = view.steps[2].details.find((d) => d.label === "CIとビルド")!;
    expect(ci.children).toEqual([{ label: "unit-tests (2)", href: "https://example.test/log", state: "failed", value: "失敗" }]);
    expect(view.headline).toBe("版を上げた後のCIが失敗しました");
  });

  it("主な操作は再実行して続ける1つ", () => {
    expect(view.resume).toEqual({ label: "失敗した検査を再実行して公開を続ける", rerun: null });
    expect(view.canStop).toBe(false);
  });
});
