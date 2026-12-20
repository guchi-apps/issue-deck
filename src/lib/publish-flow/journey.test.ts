import { describe, expect, it } from "vitest";

import { buildPublishJourney, resolveStepTimes } from "@/lib/publish-flow/journey";
import type { PublicationView, PublishQuestionView } from "@/lib/publish-flow/types";

function publication(extra: Partial<PublicationView> = {}): PublicationView {
  return {
    id: "p1",
    sequence: 3,
    status: "running",
    step: "check",
    branch: "release/3",
    pullRequestNumber: 50,
    version: null,
    reason: null,
    needsConfirm: false,
    autoResume: true,
    merged: false,
    question: null,
    fix: { rounds: 0, maxRounds: 2, costUsd: 0, costLimitUsd: 30 },
    tasks: [],
    mac: null,
    waivedReview: false,
    bumpKind: null,
    kind: "release",
    rollbackTag: null,
    rollbackUnconfirmed: false,
    contents: { pullRequests: [], issues: [] },
    systemPullRequests: [],
    droppedPullRequests: [],
    startedAt: "2026-11-29T00:00:00Z",
    finishedAt: null,
    checks: [],
    events: [],
    stepTimes: {},
    fixApplied: false,
    ...extra,
  };
}

const question = (kind: PublishQuestionView["kind"]): PublishQuestionView => ({
  id: "q1",
  kind,
  question: "どうしますか",
  detail: null,
  options: [],
  recommendation: null,
  reason: null,
});

const states = (p: PublicationView) => buildPublishJourney(p).steps.map((s) => `${s.key}:${s.state}`);

describe("buildPublishJourney（#5867）", () => {
  it("点検の失敗を直している間、点検は済みにしない", () => {
    expect(states(publication({ step: "fix" }))).toEqual(["check:todo", "fix:fixing", "version:todo", "final:todo", "release:todo"]);
  });

  it("修正だけの公開は自動修正→点検の順に並べる", () => {
    expect(states(publication({ kind: "hotfix", step: "fix" }))).toEqual([
      "fix:fixing",
      "check:todo",
      "version:todo",
      "final:todo",
      "release:todo",
    ]);
  });

  it("通らなかった自動修正は対象外にする", () => {
    expect(states(publication({ step: "version" }))).toEqual(["check:done", "fix:skipped", "version:running", "final:todo", "release:todo"]);
  });

  it("mainマージ後の競合解消でstepが戻っても、いまの工程は本番反映", () => {
    const p = publication({ step: "fix", merged: true });
    expect(states(p)).toEqual(["check:done", "fix:skipped", "version:done", "final:done", "release:fixing"]);
    expect(buildPublishJourney(p).headline?.label).toBe("developへ戻すコンフリクトを解消中");
  });

  it.each([
    { status: "your_turn", rollbackUnconfirmed: false },
    { status: "running", rollbackUnconfirmed: true },
  ] as const)("デプロイ失敗の質問が開いていれば要修正（%o）", (state) => {
    const journey = buildPublishJourney(publication({ ...state, step: "release", merged: true, question: question("deploy_failed") }));
    expect(journey.steps.at(-1)?.state).toBe("failed");
    expect(journey.owner).toBe("user");
    expect(journey.attention).toBeNull();
  });

  it("デプロイの再実行中は、前の失敗を出さない", () => {
    const journey = buildPublishJourney(publication({ step: "release", merged: true, question: question("deploy_failed") }));
    expect(journey.headline?.label).toBe("本番反映を再実行中");
    expect(journey.steps.at(-1)?.state).toBe("running");
    expect(journey.owner).toBe("auto");
  });

  it("稼働確認の質問は、本番反映で利用者の確認待ちとして出す（#6416）", () => {
    const journey = buildPublishJourney(
      publication({ status: "your_turn", step: "release", merged: true, autoResume: false, question: question("verify_production") }),
    );
    expect(journey.headline?.label).toBe("本番の稼働確認待ち");
    expect(journey.owner).toBe("user");
    expect(journey.next).not.toContain("自動では続きません");
  });

  it("自動で続かない停止には、自動で続くと出さない", () => {
    const next = (autoResume: boolean) => buildPublishJourney(publication({ status: "your_turn", reason: "止まりました", autoResume })).next;
    expect(next(true)).toContain("自動で続きます");
    expect(next(false)).toContain("自動では続きません");
  });

  it("進行中は質問があっても担当は自動", () => {
    expect(buildPublishJourney(publication({ question: question("choice") })).owner).toBe("auto");
  });

  it("あなたの番は承認・判断・要修正に分ける", () => {
    const of = (extra: Partial<PublicationView>) => {
      const j = buildPublishJourney(publication({ status: "your_turn", step: "final", ...extra }));
      return [j.headline?.tone, j.attention];
    };
    expect(of({ needsConfirm: true })).toEqual(["user", "approval"]);
    expect(of({ question: question("choice") })).toEqual(["user", "decision"]);
    expect(of({ reason: "止まりました" })).toEqual(["failed", null]);
  });

  it("自動修正中の失敗した点検は修正中にする", () => {
    const journey = buildPublishJourney(
      publication({ step: "fix", checks: [{ kind: "ci", state: "failed", message: "test" }] }),
    );
    expect(journey.checks).toEqual([{ key: "ci", label: "CI", state: "fixing", status: "CI 修正中", title: "test" }]);
  });
});

describe("resolveStepTimes（#5867）", () => {
  const at = (hour: number) => new Date(Date.UTC(2026, 10, 29, hour));

  it("工程の移り変わりの記録から完了時刻を読む", () => {
    expect(
      resolveStepTimes({
        events: [
          { type: "version", createdAt: at(1) },
          { type: "final", createdAt: at(2) },
          { type: "release", createdAt: at(3) },
        ],
        fixFinishedAt: [],
        finishedAt: at(4),
      }),
    ).toEqual({
      check: at(1).toISOString(),
      version: at(2).toISOString(),
      final: at(3).toISOString(),
      release: at(4).toISOString(),
    });
  });

  it("点検し直しより前の完了は使わない", () => {
    expect(
      resolveStepTimes({
        events: [
          { type: "version", createdAt: at(1) },
          { type: "final", createdAt: at(2) },
          { type: "check", createdAt: at(3) },
          { type: "version", createdAt: at(4) },
        ],
        fixFinishedAt: [at(2), null],
        finishedAt: null,
      }),
    ).toEqual({ check: at(4).toISOString(), fix: at(2).toISOString() });
  });
});

describe("Mac検証のチップ（#6066）", () => {
  const mac = (state: NonNullable<PublicationView["mac"]>["state"], reason: string | null = null) => ({
    state,
    reason,
    summary: null,
    evidenceUrl: null,
    updatedAt: null,
  });
  const chip = (state: NonNullable<PublicationView["mac"]>["state"], reason: string | null = null) =>
    buildPublishJourney(publication({ mac: mac(state, reason) })).checks.find((c) => c.key === "mac");

  it("mac が無ければ出さない", () => {
    expect(buildPublishJourney(publication({ mac: null })).checks.find((c) => c.key === "mac")).toBeUndefined();
  });

  it("成功・失敗・実行中・対象外は対応する状態になる", () => {
    expect(chip("passed")?.state).toBe("done");
    expect(chip("failed")?.state).toBe("failed");
    expect(chip("running")?.state).toBe("running");
    expect(chip("not_applicable", "ios/に差分がないため対象外です")?.state).toBe("skipped");
  });

  it("設定不足・未実施・古い結果は成功にも対象外にも見せない", () => {
    for (const state of ["needs_setup", "not_recorded", "invalidated"] as const) {
      const c = chip(state, "理由");
      expect(c?.state).toBe("unknown");
      expect(c?.status).toContain("Mac検証");
      expect(c?.title).toContain("理由");
    }
    expect(chip("not_recorded")?.status).toBe("Mac検証 未実施");
  });
});
