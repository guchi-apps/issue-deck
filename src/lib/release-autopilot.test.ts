import { describe, expect, it } from "vitest";

import {
  AUTOPILOT_TTL_MS,
  autopilotRunWindow,
  autopilotStopCodeOfRun,
  classifyCandidateUpdate,
  decideAutopilot,
  decideAutoResume,
  effectiveAutopilotStopCode,
  isAwaitingAutoResume,
  type AutopilotInput,
  type AutoResumeInput,
} from "@/lib/release-autopilot";
import { decideReleaseCompletion } from "@/lib/release-completion";
import type { ReleaseVerificationSummary } from "@/lib/release-verification-summary";

const createdAt = new Date("2026-11-28T00:00:00Z");

function verification(aiReview: object, integration: object = { state: "passed" }): ReleaseVerificationSummary {
  return { aiReview: { findings: [], ...aiReview }, integration } as unknown as ReleaseVerificationSummary;
}

function input(overrides: Partial<AutopilotInput> = {}): AutopilotInput {
  return {
    now: new Date(createdAt.getTime() + 60_000),
    startedAt: createdAt,
    phase: "review",
    hasPendingRevision: false,
    runActive: false,
    runAwaitingApproval: false,
    candidateRunStatus: null,
    approvalStatus: null,
    contract: null,
    verification: null,
    labels: [],
    ...overrides,
  };
}

const ready = { requiresAiReviewWaiver: false };
const undecided = verification({ state: "needs_check", decisions: { counts: { undecidedBlocking: 2, fixNow: 0 } } });

describe("decideAutopilot", () => {
  it("合格した候補は公開承認を出す（系列が承認待ちで残っていても）", () => {
    expect(decideAutopilot(input({ contract: ready }))).toEqual({ action: "approve" });
    expect(decideAutopilot(input({ contract: ready, runActive: true, candidateRunStatus: "awaiting_approval" }))).toEqual({ action: "approve" });
  });

  it("全体レビューを承知で進む必要がある候補は承認せず、実行障害は系列へ渡す", () => {
    const decision = decideAutopilot(input({ contract: { requiresAiReviewWaiver: true }, verification: verification({ state: "failed" }) }));
    expect(decision).toEqual({ action: "start_fix" });
  });

  it("未判断の指摘は確定し、今回直す指摘が残れば自動修正を始める", () => {
    expect(decideAutopilot(input({ verification: undecided }))).toEqual({ action: "decide_findings" });
    const fixNow = verification({ state: "needs_check", decisions: { counts: { undecidedBlocking: 0, fixNow: 1 } } });
    expect(decideAutopilot(input({ verification: fixNow }))).toEqual({ action: "start_fix" });
  });

  it("統合検証が終わる前と、系列・取り込みが動いている間は待つ", () => {
    const pending = verification({ state: "needs_check", decisions: { counts: { undecidedBlocking: 1, fixNow: 0 } } }, { state: "running" });
    expect(decideAutopilot(input({ verification: pending }))).toEqual({ action: "wait" });
    expect(decideAutopilot(input({ verification: undecided, runActive: true }))).toEqual({ action: "wait" });
    expect(decideAutopilot(input({ contract: ready, hasPendingRevision: true }))).toEqual({ action: "wait" });
  });

  // RC-26（guchi-apps/work-relay・#5828）の記録: 止める指摘2件を巡回がAIの推奨どおり「見送り」で確定し、
  // 未確認範囲は無く統合検証は合格。全体レビューの記録は要確認のままなので契約は免除を要し、以前は`wait`のまま進まなかった
  const allDeferred = verification({
    state: "needs_check",
    findings: [{ id: "R-639147" }, { id: "R-9e0014" }],
    stage: { kind: "needs_check", autoReevaluated: false, items: ["findings"], cleared: true },
    decisions: { cleared: true, counts: { undecidedBlocking: 0, fixNow: 0, postRelease: 0, deferred: 2, rejected: 0, stale: 0 } },
  });

  it("止める指摘を全件修正しない判断にした候補は、待たずに止めて公開承認を人へ渡す（#5828）", () => {
    for (const contract of [{ requiresAiReviewWaiver: true }, null]) {
      expect(decideAutopilot(input({ contract, verification: allDeferred }))).toEqual({ action: "stop", reason: "review_waiver_required", notify: true });
    }
    // 系列が動いている間は系列に任せる
    expect(decideAutopilot(input({ contract: { requiresAiReviewWaiver: true }, verification: allDeferred, runActive: true }))).toEqual({ action: "wait" });
  });

  // 修正系列を経由した後（RC-109の指摘R-af6cb3・#5838）: 再検証の指摘が全件修正しない判断になると、完了系列は
  // 公開準備を人に任せて`awaiting_approval`のまま残る。系列と全自動が待ち合うと期限まで何も起きない
  it("修正系列の後で全件見送りになり、系列が公開承認待ちなら、系列が進行中でも止める（#5838）", () => {
    const run = decideReleaseCompletion(
      {
        status: "checking",
        scope: "until_ready",
        startedByUserId: "u1",
        expiresAt: new Date(createdAt.getTime() + AUTOPILOT_TTL_MS),
        stoppedAt: null,
        candidatePrNumber: 12,
        candidateHeadSha: "head",
        candidateBaseSha: "base",
        dispatchedSeriesId: null,
        dispatchedAt: null,
        costLimitUsd: 30,
        costUsedUsd: 0,
      },
      {
        now: new Date(createdAt.getTime() + 60_000),
        candidate: { number: 12, state: "open", merged: false, headSha: "head", baseSha: "base", mergeCommitSha: null },
        series: null,
        checks: {
          aiReview: "needs_check",
          integration: "passed",
          mac: "not_applicable",
          findingCount: 2,
          integrationFailureKind: null,
          integrationSetupGap: false,
          aiReviewClearedByDecision: true,
        },
        finalization: { phase: "review", applied: null },
      },
    );
    expect(run).toMatchObject({ action: "wait", status: "awaiting_approval" });

    const waiting = input({ contract: { requiresAiReviewWaiver: true }, verification: allDeferred, runActive: true, runAwaitingApproval: true, candidateRunStatus: "awaiting_approval" });
    expect(decideAutopilot(waiting)).toEqual({ action: "stop", reason: "review_waiver_required", notify: true });
    // 公開承認待ちでも、未判断の指摘があるうちは系列に任せる
    expect(decideAutopilot({ ...waiting, verification: undecided })).toEqual({ action: "wait" });
  });

  it("止める指摘は全件修正しない判断でも、未確認範囲が残れば未確認として止める（#5828）", () => {
    const unverified = verification({
      state: "needs_check",
      findings: [{ id: "R-1" }],
      unverifiedScope: "外部APIの応答",
      stage: { kind: "needs_check", autoReevaluated: true, items: ["findings", "unverified"] },
      decisions: { cleared: false, counts: { undecidedBlocking: 0, fixNow: 0, postRelease: 0, deferred: 1, rejected: 0, stale: 0 } },
    });
    expect(decideAutopilot(input({ verification: unverified }))).toEqual({ action: "stop", reason: "review_unverified", notify: true });
    // 再評価の途中は待てば変わる
    const reevaluating = verification({ ...unverified.aiReview, stage: { kind: "reevaluating" } });
    expect(decideAutopilot(input({ verification: reevaluating }))).toEqual({ action: "wait" });
  });

  it("環境不足の失敗・人の確認ラベル・期限切れでは止める", () => {
    const environment = verification({ state: "passed" }, { state: "failed", summary: "P1001", reason: null });
    expect(decideAutopilot(input({ verification: environment }))).toMatchObject({ action: "stop", reason: "integration_environment" });
    expect(decideAutopilot(input({ contract: ready, labels: ["22.merge-confirm-required"] }))).toMatchObject({ action: "stop", reason: "human_check_label" });
    expect(decideAutopilot(input({ contract: ready, now: new Date(createdAt.getTime() + AUTOPILOT_TTL_MS) }))).toMatchObject({ action: "stop", reason: "expired" });
  });

  it("系列の停止・承認の取消の後は、合格していても承認し直さない", () => {
    expect(decideAutopilot(input({ contract: ready, candidateRunStatus: "stopped" }))).toMatchObject({ action: "stop", notify: false });
    expect(decideAutopilot(input({ contract: ready, approvalStatus: "revoked" }))).toMatchObject({ action: "stop", reason: "approval_ended" });
    expect(decideAutopilot(input({ contract: ready, approvalStatus: "active" }))).toEqual({ action: "wait" });
  });

  it("公開準備に入った後は系列に任せ、系列が止まったら停止にする", () => {
    expect(decideAutopilot(input({ phase: "awaiting_approval", candidateRunStatus: "needs_attention" }))).toMatchObject({ action: "stop" });
    expect(decideAutopilot(input({ phase: "preparing", contract: ready }))).toEqual({ action: "wait" });
  });

  // #5695: 全体レビューが進まない・未確認範囲で止まったまま、自動公開が「動いている」表示で放置されない
  const unverified = verification({ state: "needs_check", stage: { kind: "needs_check", autoReevaluated: true, items: ["check_unconfirmed"] } });
  const stuck = verification({ state: "waiting", progress: null, updatedAt: "2026-11-28T00:00:00Z", awaitingIntegration: false });

  it("結果を出さないまま止まった全体レビューは、系列が動いていても止めて再実行を伴う再開へ渡す", () => {
    const now = new Date(createdAt.getTime() + 11 * 60_000);
    expect(decideAutopilot(input({ now, verification: stuck }))).toEqual({ action: "stop", reason: "review_stalled", notify: true });
    expect(decideAutopilot(input({ now, verification: stuck, runActive: true }))).toMatchObject({ reason: "review_stalled" });
    // 開始直後（ジョブが作られるまでの間）は待つ
    expect(decideAutopilot(input({ verification: { ...stuck, aiReview: { ...stuck.aiReview, updatedAt: new Date(createdAt.getTime() + 30_000).toISOString() } } }))).toEqual({ action: "wait" });
  });

  it("統合検証の結果待ちの間は、進まない全体レビューでも止めない（再実行を受け付けないため）", () => {
    const now = new Date(createdAt.getTime() + 11 * 60_000);
    const pending = { ...stuck, integration: { state: "running" } } as unknown as ReleaseVerificationSummary;
    expect(decideAutopilot(input({ now, verification: pending }))).toEqual({ action: "wait" });
  });

  it("系列が全体レビューの未確認・失敗で止まったら、全体レビューの理由で止める", () => {
    expect(decideAutopilot(input({ candidateRunStatus: "needs_attention", verification: unverified }))).toEqual({
      action: "stop",
      reason: "review_unverified",
      notify: false,
      fromRun: true,
    });
    expect(decideAutopilot(input({ candidateRunStatus: "stopped", verification: verification({ state: "failed" }) }))).toMatchObject({ reason: "review_stalled" });
    // 統合検証の結果待ち・全体レビューが原因でない停止は従来どおり
    const pending = verification({ state: "failed" }, { state: "waiting" });
    expect(decideAutopilot(input({ candidateRunStatus: "stopped", verification: pending }))).toMatchObject({ reason: "run_stopped" });
    expect(decideAutopilot(input({ candidateRunStatus: "stopped", verification: verification({ state: "passed" }) }))).toMatchObject({ reason: "run_stopped" });
  });
});

// #5784: 実行先の問題で止まった自動公開
const timedOut = { state: "failed", summary: "Test timed out in 5000ms.", reason: null };

describe("系列が止まった原因が統合検証の実行先の問題のとき", () => {
  const stopped = (over: Partial<AutopilotInput> = {}) =>
    decideAutopilot(
      input({
        candidateRunStatus: "needs_attention",
        candidateRunStopReason: "execution_failure",
        verification: verification({ state: "passed" }, timedOut),
        ...over,
      }),
    );

  it("実行先の問題の停止として記録する（公開準備の系列の停止理由でも同じ）", () => {
    expect(stopped()).toMatchObject({ reason: "integration_environment", notify: false });
    expect(stopped({ phase: "preparing", candidateRunStopReason: "approval_checks_failed" })).toMatchObject({ reason: "integration_environment" });
    expect(stopped({ candidateRunStopReason: "finalize_failed" })).toMatchObject({ reason: "integration_environment" });
  });

  it("利用者の停止・コードの失敗・全体レビューの指摘が原因の停止は変えない", () => {
    expect(stopped({ candidateRunStatus: "stopped" })).toMatchObject({ reason: "run_stopped" });
    expect(stopped({ candidateRunStopReason: "blocked_by_label" })).toMatchObject({ reason: "run_stopped" });
    const code = { state: "failed", summary: "テストが失敗しました", reason: null };
    expect(stopped({ verification: verification({ state: "passed" }, code) })).toMatchObject({ reason: "run_stopped" });
    const findings = verification({ state: "needs_check", findings: [{ title: "x" }] }, timedOut);
    expect(stopped({ verification: findings })).toMatchObject({ reason: "run_stopped" });
  });
});

describe("decideAutoResume", () => {
  const target = { headSha: "h1", baseSha: "m1" };
  const resume = (over: Partial<AutoResumeInput> = {}) =>
    decideAutoResume({
      now: new Date(createdAt.getTime() + 60_000),
      startedAt: createdAt,
      phase: "review",
      stopCode: "integration_environment",
      stoppedTarget: target,
      current: target,
      mainSha: "m1",
      hasPendingRevision: false,
      candidateRunStatus: "needs_attention",
      approvalStatus: null,
      verification: verification({ state: "passed" }),
      labels: [],
      ...over,
    });

  it("停止前と同じ対象が合格していれば再開する", () => {
    expect(resume()).toBe(true);
    expect(resume({ phase: "preparing", approvalStatus: "active" })).toBe(true);
  });

  it.each<[string, Partial<AutoResumeInput>]>([
    ["開始から24時間を過ぎた", { now: new Date(createdAt.getTime() + AUTOPILOT_TTL_MS) }],
    ["停止後に手動で取り込んでheadが変わった", { current: { headSha: "h2", baseSha: "m1" } }],
    ["mainが進んだ", { mainSha: "m2" }],
    ["停止時の対象の記録が無い", { stoppedTarget: null }],
    ["利用者が系列を止めた", { candidateRunStatus: "stopped" }],
    ["利用者の停止", { stopCode: "stopped_by_user" }],
    ["別の理由の停止", { stopCode: "run_stopped" }],
    ["公開承認の取消", { approvalStatus: "revoked" }],
    ["公開準備より後で承認が無い", { phase: "preparing" }],
    ["人の確認ラベル", { labels: ["00.check-user"] }],
    ["統合検証がまだ合格していない", { verification: verification({ state: "passed" }, { state: "running" }) }],
    ["全体レビューの指摘が残る", { verification: verification({ state: "needs_check" }) }],
    ["取り込み中", { hasPendingRevision: true }],
  ])("%sときは再開しない", (_label, over) => {
    expect(resume(over)).toBe(false);
  });
});

describe("isAwaitingAutoResume（再開待ちの予告。#5812）", () => {
  const awaiting = (over: Partial<Parameters<typeof isAwaitingAutoResume>[0]> = {}) =>
    isAwaitingAutoResume({
      now: new Date(createdAt.getTime() + 60_000),
      startedAt: createdAt,
      stopCode: "integration_environment",
      stoppedHeadSha: "h1",
      stoppedBaseSha: "m1",
      current: { headSha: "h1", baseSha: "m1" },
      candidateRunStatus: "needs_attention",
      ...over,
    });

  it("停止時と同じ対象のままなら予告する。今の対象が読めなければ変化を判定しない", () => {
    expect(awaiting()).toBe(true);
    expect(awaiting({ current: null, candidateRunStatus: undefined })).toBe(true);
  });

  it.each<[string, Partial<Parameters<typeof isAwaitingAutoResume>[0]>]>([
    ["headが変わった", { current: { headSha: "h2", baseSha: "m1" } }],
    ["baseが変わった", { current: { headSha: "h1", baseSha: "m2" } }],
    ["利用者が系列を止めた", { candidateRunStatus: "stopped" }],
    ["開始から24時間を過ぎた", { now: new Date(createdAt.getTime() + AUTOPILOT_TTL_MS) }],
    ["別の理由の停止", { stopCode: "stopped_by_user" }],
  ])("%sときは予告しない（decideAutoResumeが再開しない）", (_label, over) => {
    expect(awaiting(over)).toBe(false);
  });
});

describe("autopilotRunWindow（全自動が見る完了系列の範囲。#5812）", () => {
  const since = new Date("2026-12-01T00:00:00Z");

  it("再開後に作った系列・止めた系列・人へ渡した系列を読む", () => {
    expect(autopilotRunWindow(since)).toEqual([
      { createdAt: { gte: since } },
      { status: "stopped", stoppedAt: { gte: since } },
      // needs_attentionはstoppedAtを持たないので、終端になった時刻をupdatedAtで見る
      { status: "needs_attention", updatedAt: { gte: since } },
    ]);
  });
});

describe("autopilotStopCodeOfRun（mainの前進と候補の更新を分ける。#5866）", () => {
  it("系列の停止と公開承認の失効理由から付け分ける", () => {
    expect(autopilotStopCodeOfRun("base_changed", null)).toBe("main_advanced");
    expect(autopilotStopCodeOfRun("candidate_changed", null)).toBe("candidate_changed");
    // 公開承認の後にmainが進むと、系列の停止は`approval_invalidated`になる
    expect(autopilotStopCodeOfRun("approval_invalidated", "main_advanced")).toBe("main_advanced");
    expect(autopilotStopCodeOfRun("approval_invalidated", "candidate_changed")).toBe("candidate_changed");
    expect(autopilotStopCodeOfRun("approval_invalidated", "expired")).toBeNull();
    expect(autopilotStopCodeOfRun("ci_failed", "main_advanced")).toBeNull();
    expect(autopilotStopCodeOfRun(null, null)).toBeNull();
  });

  it("旧記録の`main_advanced`は、文面が候補の更新によるものだけ読み替える", () => {
    expect(effectiveAutopilotStopCode("main_advanced", "mainが先に進んだか、候補が変わりました（リリース候補が系列の外で作り直された、または変更されました（abe8321）。）")).toBe(
      "candidate_changed",
    );
    expect(effectiveAutopilotStopCode("main_advanced", "mainが先に進んだか、候補が変わりました（公開承認が失効したため（承認した後に候補が更新・置換されました）") ).toBe("candidate_changed");
    expect(effectiveAutopilotStopCode("main_advanced", "mainが先に進んだか、候補が変わりました（mainが進んだため（6dcc5d9 → 8911e8b））")).toBe("main_advanced");
    expect(effectiveAutopilotStopCode("run_stopped", "リリース候補が系列の外で作り直された")).toBe("run_stopped");
  });
});

describe("classifyCandidateUpdate（候補の更新の照合。#5866）", () => {
  const revision = (n: number, status: string, headSha: string, baseSha = "base1", importedPrs: { number: number }[] = []) => ({
    revision: n,
    status,
    prNumber: 1366,
    baseSha,
    headSha,
    importedPrs,
  });
  const revisions = [revision(4, "applied", "head4", "base1", [{ number: 1378 }, { number: 1381 }]), revision(2, "applied", "head2")];
  const pullRequest = { number: 1366, headSha: "head4", baseSha: "base1" };

  it("今のheadが適用済みの最新revisionと一致し、baseも動いていなければ記録済みの更新", () => {
    expect(classifyCandidateUpdate({ revisions, currentRevision: 4, pullRequest, stoppedBaseSha: "base1" })).toEqual({
      kind: "recorded",
      revision: 4,
      importedPrNumbers: [1378, 1381],
    });
    expect(classifyCandidateUpdate({ revisions, currentRevision: 4, pullRequest, stoppedBaseSha: null, mainSha: "base1" })).toMatchObject({ kind: "recorded" });
  });

  it("取り込み中は確定しない（取り込みの記録が届く前に系列が止まることがある）", () => {
    const pending = [revision(5, "requested", "head5"), ...revisions];
    expect(classifyCandidateUpdate({ revisions: pending, currentRevision: 4, pullRequest: { ...pullRequest, headSha: "head5" }, stoppedBaseSha: "base1" })).toEqual({
      kind: "importing",
    });
  });

  it("記録に無いpush・PR番号違いは記録に無い変更", () => {
    expect(classifyCandidateUpdate({ revisions, currentRevision: 4, pullRequest: { ...pullRequest, headSha: "pushed" }, stoppedBaseSha: "base1" })).toEqual({
      kind: "unrecorded",
    });
    expect(classifyCandidateUpdate({ revisions, currentRevision: 4, pullRequest: { ...pullRequest, number: 9 }, stoppedBaseSha: "base1" })).toEqual({
      kind: "unrecorded",
    });
  });

  it("止めた時点のbase・mainの今の先端から進んでいればmainの前進", () => {
    expect(classifyCandidateUpdate({ revisions, currentRevision: 4, pullRequest, stoppedBaseSha: "base0" })).toEqual({ kind: "main_advanced" });
    expect(classifyCandidateUpdate({ revisions, currentRevision: 4, pullRequest, stoppedBaseSha: "base1", mainSha: "base2" })).toEqual({ kind: "main_advanced" });
  });

  it("候補PRを読めなければ決めない", () => {
    expect(classifyCandidateUpdate({ revisions, currentRevision: 4, pullRequest: null, stoppedBaseSha: "base1" })).toBeNull();
    expect(classifyCandidateUpdate({ revisions, currentRevision: 4, pullRequest, stoppedBaseSha: "base1", mainSha: null })).toBeNull();
  });
});
