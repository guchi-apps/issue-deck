import { describe, expect, it } from "vitest";

import {
  describeReleaseVerificationWait,
  isReleaseCandidateClear,
  releaseChecksFromSummary,
  releaseVerificationBlock,
  resolvePullRequestReleaseVerification,
  resolveReleaseCandidateVerification,
} from "@/lib/release-candidate-status";
import type { ReleaseVerificationSummary } from "@/lib/release-verification-summary";
import type { PullRequestReleaseChecks } from "@/types/pull-request";

const PASSED: PullRequestReleaseChecks = {
  aiReview: "passed",
  integration: "passed",
  enforced: true,
  started: { aiReview: false, integration: false, mac: false },
  integrationSetupGap: null,
};

function resolve(overrides: Partial<PullRequestReleaseChecks>) {
  return resolveReleaseCandidateVerification({ ...PASSED, ...overrides }, true);
}

describe("修正系列の合流（#4972）", () => {
  const fix = (overrides: Record<string, unknown> = {}) =>
    ({ status: "fix_in_progress", issueNumber: 4980, sourceKind: "review_finding", stalled: false, reason: null, ...overrides }) as PullRequestReleaseChecks["fix"];

  it("全体レビューが要確認で修正が対応中なら、問題でなく「修正対応中」として出す", () => {
    const v = resolve({ aiReview: "needs_check", fix: fix() });
    expect(v.problem).toBeNull();
    expect(v.progress?.label).toBe("修正対応中");
    expect(v.progress?.checks[0]).toMatchObject({ name: "全体レビュー", stageLabel: "修正対応中（修正Issue #4980）" });
  });

  it("修正が止まっているときは、理由つきの問題にする", () => {
    const v = resolve({ aiReview: "needs_check", fix: fix({ stalled: true, reason: "判断待ち" }) });
    expect(v.progress).toBeNull();
    expect(v.problem).toMatchObject({ kind: "fix_stalled", label: "修正が停止中" });
    expect(v.problem?.reasons[0]).toContain("判断待ち");
  });

  it("起点が統合検証失敗なら統合検証に重ね、全体レビューの要確認は隠さない", () => {
    const v = resolve({ integration: "failed", aiReview: "needs_check", fix: fix({ sourceKind: "integration_failure" }) });
    expect(v.progress?.checks.map((c) => c.name)).toEqual(["統合検証"]);
    expect(v.problem?.kind).toBe("needs_check");
  });

  it("結果が通っている区分や、fixが無いときは従来どおり", () => {
    expect(resolve({ fix: fix() }).problem).toBeNull();
    expect(resolve({ fix: fix() }).progress).toBeNull();
    expect(resolve({ aiReview: "needs_check" }).problem?.kind).toBe("needs_check");
  });

  it("要約から組み直した検証にも修正の状態が載る", () => {
    const section = (state: string) => ({ state }) as ReleaseVerificationSummary["integration"];
    const summary = {
      enforced: true,
      aiReview: section("needs_check"),
      integration: section("passed"),
      mac: { state: "not_applicable" },
      fix: fix(),
    } as unknown as ReleaseVerificationSummary;
    expect(resolveReleaseCandidateVerification(releaseChecksFromSummary(summary), true).progress?.label).toBe("修正対応中");
  });
});

describe("修正の自動継続（#5614）", () => {
  const completion = (status: string, label: string) => ({ completion: { status, label } });

  it("原因を調査中（修正系列がまだ無い）でも、要確認を問題でなく修正中として出す", () => {
    const v = resolve({ aiReview: "needs_check", ...completion("investigating", "原因を調査中") });
    expect(v.problem).toBeNull();
    expect(v.progress?.label).toBe("修正対応中");
    expect(v.progress?.checks[0]).toMatchObject({ name: "全体レビュー", stageLabel: "修正の自動継続: 原因を調査中" });
  });

  it("判断待ちの系列は、従来どおり問題として出す", () => {
    const v = resolve({ aiReview: "needs_check", ...completion("awaiting_decision", "判断待ち") });
    expect(v.problem?.kind).toBe("needs_check");
  });

  it("系列を読めなかったときは、修正中に倒さない", () => {
    const v = resolve({ aiReview: "needs_check", unavailableParts: ["fix"], ...completion("investigating", "原因を調査中") });
    expect(v.problem?.kind).toBe("needs_check");
  });
});

describe("resolveReleaseCandidateVerification", () => {
  it("コード確認済み・統合検証待ち／検証結果を確認中は、要確認でなく待てば進むものとして出す（#4664）", () => {
    const waiting = resolve({ aiReview: "needs_check", integration: "running", aiReviewStage: { kind: "integration_waiting" } });
    expect(waiting.problem).toBeNull();
    expect(waiting.progress?.checks[1]).toMatchObject({ name: "全体レビュー", stageLabel: "コード確認済み・統合検証待ち" });
    const reevaluating = resolve({ aiReview: "needs_check", aiReviewStage: { kind: "reevaluating" } });
    expect(reevaluating.problem).toBeNull();
    expect(reevaluating.progress?.checks).toEqual([{ name: "全体レビュー", started: true, stageLabel: "検証結果を確認中" }]);
    expect(describeReleaseVerificationWait(reevaluating)).toBe("全体レビュー（検証結果を確認中）の判定が出るまでマージできません");
  });

  it("統合検証の完了まで開始を待たせている全体レビューは、開始待ちとして段階名を出す（#4763）", () => {
    const v = resolve({ aiReview: "running", integration: "running", aiReviewStage: { kind: "awaiting_integration" } });
    expect(v.problem).toBeNull();
    expect(v.progress?.checks[1]).toEqual({ name: "全体レビュー", started: false, stageLabel: "統合検証の完了待ち" });
  });

  it("止める指摘がすべて非修正の判断済みなら、赤の要確認にしない。未判断なら従来どおり要確認（#4814）", () => {
    const cleared = resolve({
      aiReview: "needs_check",
      aiReviewStage: { kind: "needs_check", autoReevaluated: true, items: ["findings"], cleared: true },
    });
    expect(cleared.problem).toBeNull();
    expect(isReleaseCandidateClear(cleared)).toBe(true);
    const undecided = resolve({
      aiReview: "needs_check",
      aiReviewStage: { kind: "needs_check", autoReevaluated: true, items: ["findings"] },
    });
    expect(undecided.problem?.label).toBe("検証要確認");
    // 統合検証の失敗は、全体レビューの判断では消さない
    const failed = resolve({
      aiReview: "needs_check",
      integration: "failed",
      aiReviewStage: { kind: "needs_check", autoReevaluated: true, items: ["findings"], cleared: true },
    });
    expect(failed.problem?.label).toBe("検証失敗");
  });

  it("自動再評価後も残る要確認は、残件の種類を添えた要確認にする（#4664）", () => {
    const v = resolve({
      aiReview: "needs_check",
      aiReviewStage: { kind: "needs_check", autoReevaluated: true, items: ["findings", "ops"] },
    });
    expect(v.problem?.reasons[0]).toBe(
      "全体レビュー: 自動再評価済み・対応／判断が必要（対応・判断が必要な指摘、運用作業（常駐プログラム更新・再起動）の証跡待ち）",
    );
  });

  it("両方合格（または対象外）ならclearで、mainへマージ待ちを出してよい", () => {
    expect(isReleaseCandidateClear(resolve({}))).toBe(true);
    expect(isReleaseCandidateClear(resolve({ integration: "not_applicable" }))).toBe(true);
  });

  it("#554相当: 全体レビューが実行中ならリリース検証中で、マージ待ちにしない", () => {
    const v = resolve({
      aiReview: "running",
      integration: "not_applicable",
      enforced: false,
      started: { aiReview: true, integration: false, mac: false },
    });
    expect(v.progress?.label).toBe("リリース検証中");
    expect(v.problem).toBeNull();
    expect(isReleaseCandidateClear(v)).toBe(false);
    expect(describeReleaseVerificationWait(v)).toBe("全体レビュー（実行中）の判定が出るまでマージできません");
  });

  it("両方が待機中ならリリース検証待ち、一方でも動いていればリリース検証中", () => {
    expect(resolve({ aiReview: "running", integration: "running" }).progress?.label).toBe("リリース検証待ち");
    const oneRunning = resolve({
      aiReview: "running",
      integration: "running",
      started: { aiReview: false, integration: true, mac: false },
    });
    expect(oneRunning.progress?.label).toBe("リリース検証中");
    expect(oneRunning.detail).toBe("統合検証の実行中です。全体レビューの開始待ちです");
  });

  it("一方だけ完了・もう一方が待機中も、待っている検証の名前を出してマージ待ちにしない", () => {
    const v = resolve({ integration: "running" });
    expect(v.progress?.checks).toEqual([{ name: "統合検証", started: false }]);
    expect(describeReleaseVerificationWait(v)).toBe("統合検証（開始待ち）の判定が出るまでマージできません");
  });

  it("iOS検証の工程にいる統合検証はiOS検証と分かる名前にする", () => {
    const v = resolve({ integration: "running", started: { aiReview: false, integration: true, mac: true } });
    expect(v.progress?.checks[0].name).toBe("統合検証（iOS検証）");
  });

  it("失敗・設定不足・要確認・対象変更を理由付きで分け、いちばん重いものを見出しにする", () => {
    expect(resolve({ aiReview: "failed" }).problem).toEqual({
      kind: "failed",
      label: "検証失敗",
      reasons: ["全体レビューが失敗しています"],
    });
    expect(resolve({ integration: "failed", integrationSetupGap: "コマンド未設定" }).problem).toEqual({
      kind: "setup_missing",
      label: "検証の設定不足",
      reasons: ["統合検証: コマンド未設定"],
    });
    expect(resolve({ aiReview: "needs_check" }).problem?.label).toBe("検証要確認");
    expect(resolve({ integration: "invalidated" }).problem?.label).toBe("再検証が必要");
    const both = resolve({ aiReview: "needs_check", integration: "failed" });
    expect(both.problem?.label).toBe("検証失敗");
    expect(both.problem?.reasons).toHaveLength(2);
  });

  it("再実行が見込める invalidated は問題にせず進行中として出す（#4862）", () => {
    const base = { aiReview: "invalidated", integration: "invalidated", enforced: true } as const;
    const waiting = resolveReleaseCandidateVerification(
      { ...base, rerun: { aiReview: true, integration: true }, started: { aiReview: false, integration: false, mac: false } },
      true,
    );
    expect(waiting.problem).toBeNull();
    expect(waiting.progress?.label).toBe("リリース検証待ち");
    const running = resolveReleaseCandidateVerification(
      { ...base, rerun: { aiReview: true, integration: true }, started: { aiReview: false, integration: true, mac: false } },
      true,
    );
    expect(running.problem).toBeNull();
    expect(running.progress?.label).toBe("リリース検証中");
  });

  it("再実行が見込めない invalidated は従来どおり問題にする（#4862）", () => {
    const v = resolveReleaseCandidateVerification(
      { aiReview: "passed", integration: "invalidated", enforced: true, rerun: { aiReview: true, integration: false } },
      true,
    );
    expect(v.problem?.label).toBe("再検証が必要");
    expect(v.progress).toBeNull();
  });

  it("問題と進行が同時にあるときは両方を返す（問題を隠さない）", () => {
    const v = resolve({ aiReview: "failed", integration: "running" });
    expect(v.problem?.kind).toBe("failed");
    expect(v.progress?.checks).toHaveLength(1);
    expect(releaseVerificationBlock(v)).toBe("problem");
  });

  it("未実施は強制しているときだけ問題にする（#4354と同じく、依頼されていないものは待たない）", () => {
    expect(resolve({ aiReview: "not_run" }).problem?.kind).toBe("not_run");
    expect(isReleaseCandidateClear(resolve({ aiReview: "not_run", enforced: false }))).toBe(true);
  });

  it("記録が無い・読めなかった候補は取得不能で、マージ待ちにしない", () => {
    expect(resolveReleaseCandidateVerification(null, true).problem?.kind).toBe("unavailable");
    expect(resolveReleaseCandidateVerification({ ...PASSED, unavailable: true }, true).problem?.kind).toBe(
      "unavailable",
    );
  });

  it("リリース候補でないPR（旧世代のリリースPR）は検証を見ない", () => {
    expect(isReleaseCandidateClear(resolveReleaseCandidateVerification(null, false))).toBe(true);
  });
});

describe("resolvePullRequestReleaseVerification", () => {
  it("base=main・head=release-main/v*のopenなPRだけを候補として判定する", () => {
    const candidate = { baseRef: "main", headRef: "release-main/v1.2.3", state: "open" as const };
    expect(resolvePullRequestReleaseVerification({ ...candidate, releaseChecks: null }).problem?.kind).toBe(
      "unavailable",
    );
    expect(
      isReleaseCandidateClear(resolvePullRequestReleaseVerification({ ...candidate, state: "closed" })),
    ).toBe(true);
    expect(
      isReleaseCandidateClear(resolvePullRequestReleaseVerification({ baseRef: "main", headRef: "develop" })),
    ).toBe(true);
  });
});

describe("releaseChecksFromSummary", () => {
  it("リリース画面の要約から、待機中と実行中を分けて畳む", () => {
    const section = (state: string) => ({ state }) as ReleaseVerificationSummary["integration"];
    const summary = {
      enforced: false,
      aiReview: section("running"),
      integration: section("waiting"),
      mac: { state: "not_applicable" },
    } as unknown as ReleaseVerificationSummary;
    const checks = releaseChecksFromSummary(summary);
    expect(checks).toMatchObject({
      aiReview: "running",
      integration: "running",
      started: { aiReview: true, integration: false, mac: false },
    });
    expect(resolveReleaseCandidateVerification(checks, true).progress?.label).toBe("リリース検証中");
  });
});
