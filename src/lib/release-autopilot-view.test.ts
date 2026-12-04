import { describe, expect, it } from "vitest";

import type { ReleaseVerificationSummary } from "@/lib/release-verification-summary";

import { describeAutoPublishView, type AutoPublishViewInput } from "@/lib/release-autopilot-view";

function input(overrides: Partial<AutoPublishViewInput> = {}): AutoPublishViewInput {
  return {
    phase: "review",
    autoPublish: { active: true, stopCode: null, stopReason: null },
    importing: false,
    publishApproved: false,
    productionStopped: false,
    verification: null,
    ...overrides,
  };
}

const stopped = (stopCode: string) => ({ active: false, stopCode, stopReason: "理由" });

describe("describeAutoPublishView", () => {
  it("公開承認の工程を出さない", () => {
    const view = describeAutoPublishView(input())!;
    expect(view.steps.map((step) => step.label)).toEqual(["候補を作成", "検証と修正", "最終検証", "mainマージ", "本番反映", "稼働確認"]);
  });

  it("mainマージ前に動いている間は手動の操作を出さず、止める操作だけを出す", () => {
    for (const phase of ["creating", "review", "preparing", "awaiting_approval"]) {
      expect(describeAutoPublishView(input({ phase }))).toMatchObject({ mode: "running", hideManual: true, canStop: true, resume: null });
    }
    expect(describeAutoPublishView(input({ phase: "deploying" }))).toMatchObject({ hideManual: false, canStop: false });
  });

  it("統合検証が合格済みなら、再実行せずに再開する（合格済みの再実行は受け付けられない。#5784）", () => {
    const passed = { integration: { state: "passed" }, aiReview: { state: "passed", findings: [] } } as unknown as ReleaseVerificationSummary;
    const view = describeAutoPublishView(input({ autoPublish: stopped("integration_environment"), verification: passed }));
    expect(view!.resume).toEqual({ label: "自動公開を再開する", rerun: null });
  });

  it("止める指摘を全件修正しない判断にした候補は「修正しています」「操作は不要です」と出さない（#5828）", () => {
    const allDeferred = {
      integration: { state: "passed" },
      aiReview: {
        state: "needs_check",
        findings: [{ id: "R-639147" }, { id: "R-9e0014" }],
        stage: { kind: "needs_check", autoReevaluated: false, items: ["findings"], cleared: true },
        decisions: { cleared: true, counts: { undecidedBlocking: 0, fixNow: 0, postRelease: 0, deferred: 2, rejected: 0, stale: 0 } },
      },
    } as unknown as ReleaseVerificationSummary;
    const running = describeAutoPublishView(input({ verification: allDeferred, nowMs: Date.now() }))!;
    expect(running.headline).toBe("指摘をすべて修正しない判断にしました");
    expect(running.headline).not.toContain("修正しています");
    expect(running.note).not.toContain("操作は不要です");

    const halted = describeAutoPublishView(input({ autoPublish: stopped("review_waiver_required"), verification: allDeferred }))!;
    expect(halted).toMatchObject({ mode: "stopped", headline: "指摘をすべて修正しない判断にしました", hideManual: false });
    // 判断を変えずに再開すると止まり直すので、再開は出さず公開承認へ案内する（#5837）
    expect(halted.resume).toBeNull();
    expect(halted.note).toContain("全体レビューの結果を承知で本番公開へ進む（公開承認）");
  });

  it("全件見送りで止まった後に扱いを「今回直す」へ変えたら、再開を出す（#5837）", () => {
    const changed = {
      integration: { state: "passed" },
      aiReview: { state: "needs_check", findings: [{ id: "R-1" }], decisions: { cleared: false, counts: { undecidedBlocking: 0, fixNow: 1 } } },
    } as unknown as ReleaseVerificationSummary;
    const view = describeAutoPublishView(input({ autoPublish: stopped("review_waiver_required"), verification: changed }))!;
    expect(view.resume).toEqual({ label: "自動公開を再開する", rerun: null });
    expect(view.note).not.toContain("再開ボタンは出していません");
    // 検証を読むまでは止まり直すか分からないので出さない
    expect(describeAutoPublishView(input({ autoPublish: stopped("review_waiver_required") }))!.resume).toBeNull();
  });

  it("指摘の扱いが未判断の間は「判断しています」、今回直す指摘があるときだけ「修正しています」と出す（#5828）", () => {
    const withCounts = (counts: object) =>
      ({
        integration: { state: "passed" },
        aiReview: { state: "needs_check", findings: [{ id: "R-1" }], decisions: { cleared: false, counts: { undecidedBlocking: 0, fixNow: 0, postRelease: 0, deferred: 0, rejected: 0, stale: 0, ...counts } } },
      }) as unknown as ReleaseVerificationSummary;
    expect(describeAutoPublishView(input({ verification: withCounts({ undecidedBlocking: 1 }), nowMs: Date.now() }))!.headline).toBe("指摘1件の扱いを判断しています");
    expect(describeAutoPublishView(input({ verification: withCounts({ fixNow: 1 }), nowMs: Date.now() }))!.headline).toBe("指摘1件を修正しています");
  });

  it("自動再開を待つ停止は、公開まで進むことを予告して止められる（#5809）", () => {
    const autoPublish = { ...stopped("integration_environment"), awaitsAutoResume: true };
    const view = describeAutoPublishView(input({ autoPublish }))!;
    expect(view.canStop).toBe(true);
    expect(view.note).toContain("自動で再開して本番へ公開します");
    // 公開準備より後で承認が残っていなければ再開しないので出さない
    expect(describeAutoPublishView(input({ phase: "preparing", autoPublish }))!.canStop).toBe(false);
    expect(describeAutoPublishView(input({ autoPublish: stopped("integration_environment") }))!.canStop).toBe(false);
  });

  it("停止したら手動の操作を戻し、理由に応じた再開を出す", () => {
    expect(describeAutoPublishView(input({ autoPublish: stopped("integration_environment") }))).toMatchObject({
      mode: "stopped",
      hideManual: false,
      resume: { rerun: "integration" },
    });
    expect(describeAutoPublishView(input({ autoPublish: stopped("review_unverified") }))!.resume?.rerun).toBe("review");
    expect(describeAutoPublishView(input({ autoPublish: stopped("run_stopped") }))!.resume).toMatchObject({ rerun: null });
    expect(describeAutoPublishView(input({ autoPublish: stopped("main_advanced") }))!.resume).toBeNull();
  });

  it("再開できない段階ではボタンを出さず、案内を選択肢に合わせる（#5688）", () => {
    const autoPublish = stopped("stopped_by_user");
    const creating = describeAutoPublishView(input({ phase: "creating", autoPublish }))!;
    expect(creating.resume).toBeNull();
    expect(creating.note).toContain("候補の作成が終わると");
    for (const phase of ["preparing", "awaiting_approval"]) {
      const view = describeAutoPublishView(input({ phase, autoPublish }))!;
      expect(view.resume).toBeNull();
      expect(view.note).toContain("改めて公開承認");
      expect(describeAutoPublishView(input({ phase, autoPublish, publishApproved: true }))!.resume).not.toBeNull();
    }
    expect(describeAutoPublishView(input({ autoPublish }))!.resume).not.toBeNull();
  });

  it("対象でない候補・取り消した候補は出さない", () => {
    expect(describeAutoPublishView(input({ autoPublish: null }))).toBeNull();
    expect(describeAutoPublishView(input({ phase: "cancelled" }))).toBeNull();
  });

  // #5695
  const summary = (aiReview: object, integration: object = { state: "passed" }) =>
    ({ aiReview: { findings: [], ...aiReview }, integration }) as unknown as AutoPublishViewInput["verification"];

  it("全体レビューが進まない停止は、全体レビューを再実行してから再開する", () => {
    expect(describeAutoPublishView(input({ autoPublish: stopped("review_stalled") }))).toMatchObject({
      headline: "全体レビューを最後まで行えませんでした",
      resume: { rerun: "review" },
    });
  });

  it("全体レビューで止まり統合検証が合格していれば、承知で公開へ進む道も案内する（#5709）", () => {
    const passed = summary({ state: "failed" });
    expect(describeAutoPublishView(input({ autoPublish: stopped("review_stalled"), verification: passed }))!.note).toContain("結果を承知のまま公開へ進む");
    expect(describeAutoPublishView(input({ autoPublish: stopped("review_unverified"), verification: passed }))!.note).toContain("公開の必須条件ではない");
    // 統合検証が合格していない・全体レビュー以外の停止では出さない
    const integrationFailed = summary({ state: "failed" }, { state: "failed" });
    expect(describeAutoPublishView(input({ autoPublish: stopped("review_stalled"), verification: integrationFailed }))!.note).not.toContain("公開の必須条件");
    expect(describeAutoPublishView(input({ autoPublish: stopped("run_stopped"), verification: passed }))!.note).not.toContain("公開の必須条件");
  });

  it("統合検証の結果待ちの間は、再実行を伴う再開を出さず理由を書く", () => {
    const view = describeAutoPublishView(input({ autoPublish: stopped("review_unverified"), verification: summary({ state: "needs_check" }, { state: "running" }) }))!;
    expect(view.resume).toBeNull();
    expect(view.note).toContain("統合検証の完了後");
    // 再実行を伴わない再開は出す
    expect(describeAutoPublishView(input({ autoPublish: stopped("run_stopped"), verification: summary({ state: "needs_check" }, { state: "running" }) }))!.resume).not.toBeNull();
  });

  it("動いている間に全体レビューが先へ進めなくなったら「操作は不要です」と出さない", () => {
    const nowMs = Date.parse("2026-11-28T01:00:00Z");
    const unverified = summary({ state: "needs_check", stage: { kind: "needs_check", autoReevaluated: false, items: ["check_unconfirmed"] } });
    expect(describeAutoPublishView(input({ verification: unverified, nowMs }))).toMatchObject({ mode: "running", headline: "全体レビューに未確認の範囲が残っています" });
    const stuck = summary({ state: "waiting", progress: null, updatedAt: "2026-11-28T00:00:00Z", awaitingIntegration: false });
    expect(describeAutoPublishView(input({ verification: stuck, nowMs }))!.headline).toBe("全体レビューが止まっています");
    // 実行の失敗は系列が自動で再実行するので従来どおり
    expect(describeAutoPublishView(input({ verification: summary({ state: "failed" }), nowMs }))!.headline).toBe("候補を検証しています");
    // 時刻が無ければ判定しない
    expect(describeAutoPublishView(input({ verification: stuck }))!.headline).toBe("候補を検証しています");
  });
});

describe("describeAutoPublishView: 修正が止まっている候補（#5773）", () => {
  const stalledFix = { issueNumber: 12, reason: "仕様の判断が必要" };

  it("操作は不要と出さず、理由と確認先を出して手動の操作を隠さない", () => {
    const view = describeAutoPublishView(input({ stalledFix }))!;
    expect(view).toMatchObject({ mode: "stopped", headline: "修正が止まっています", hideManual: false, canStop: true, resume: null });
    expect(view.note).toContain("仕様の判断が必要");
    expect(view.note).toContain("#12");
    expect(view.note).not.toContain("操作は不要");
  });

  it("mainマージ後は修正の停止を出さない", () => {
    expect(describeAutoPublishView(input({ phase: "deploying", stalledFix }))!.mode).toBe("running");
  });
});

describe("稼働確認が止まった工程（#5765）", () => {
  it("段階が稼働確認でも、デプロイの失敗は本番反映の工程に付ける", () => {
    const view = describeAutoPublishView({
      phase: "verifying_production",
      autoPublish: { active: true, stopCode: null, stopReason: null },
      publishApproved: true,
      importing: false,
      productionStopped: true,
      productionStopReason: "deploy_failed",
      verification: null,
    })!;
    expect(view.headline).toBe("本番反映が止まっています");
    expect(view.steps.map((step) => step.state)).toEqual(["done", "done", "done", "done", "failed", "todo"]);
  });
});

describe("describeAutoPublishView: mainの前進と候補の更新を分ける（#5866）", () => {
  const candidateStop = (candidateUpdate: unknown, stopCode = "candidate_changed", stopReason = "開始した後に候補が更新されました") => ({
    active: false,
    stopCode,
    stopReason,
    candidateUpdate: candidateUpdate as never,
  });

  it("mainが進んだ停止は「mainが先に進みました」で、再開を出さず作り直しへ案内する", () => {
    const view = describeAutoPublishView(input({ autoPublish: { active: false, stopCode: "main_advanced", stopReason: "mainが先に進みました（6dcc5d9 → 8911e8b）" } }))!;
    expect(view.headline).toBe("mainが先に進みました");
    expect(view.note).toContain("6dcc5d9 → 8911e8b");
    expect(view.note).toContain("候補を取り消して作り直してください");
    expect(view.resume).toBeNull();
  });

  it("記録済みのrevisionへの更新は「候補が更新されました」で、取り込んだPRを示して再開を出す", () => {
    const view = describeAutoPublishView(input({ autoPublish: candidateStop({ kind: "recorded", revision: 4, importedPrNumbers: [1378, 1380, 1381] }) }))!;
    expect(view.headline).toBe("候補が更新されました");
    expect(view.note).toContain("revision 4（#1378・#1380・#1381を取り込み）");
    expect(view.note).toContain("本番へ公開します");
    expect(view.note).not.toContain("mainが先に進み");
    expect(view.resume).toEqual({ label: "自動公開を再開する", rerun: null });
  });

  it("取り込み中・記録に無い変更・mainの前進・照合できないときは再開を出さない", () => {
    const cases: [unknown, string, string][] = [
      [{ kind: "importing" }, "候補を更新しています", "取り込みが終わると"],
      [{ kind: "unrecorded" }, "記録に無い変更で候補が更新されました", "候補を取り消して作り直してください"],
      [{ kind: "main_advanced" }, "mainが先に進みました", "候補を取り消して作り直してください"],
      [null, "候補が更新されました", "状態を取り直して"],
    ];
    for (const [state, headline, note] of cases) {
      const view = describeAutoPublishView(input({ autoPublish: candidateStop(state) }))!;
      expect(view.headline).toBe(headline);
      expect(view.note).toContain(note);
      expect(view.resume).toBeNull();
    }
  });

  it("#5866より前に`main_advanced`で記録した候補の更新も、照合の結果で表示する", () => {
    const legacy = candidateStop(
      { kind: "recorded", revision: 4, importedPrNumbers: [1381] },
      "main_advanced",
      "mainが先に進んだか、候補が変わりました（リリース候補が系列の外で作り直された、または変更されました（abe8321）。承認した内容と違うため、自動では進めません。）",
    );
    const view = describeAutoPublishView(input({ autoPublish: legacy }))!;
    expect(view.headline).toBe("候補が更新されました");
    expect(view.resume).not.toBeNull();
  });
});
