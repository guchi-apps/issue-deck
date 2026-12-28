import { describe, expect, it } from "vitest";

import { groupCiChecks, summarizeCiChecks, type CiCheckWithWorkflow } from "@/lib/ci-workflow-groups";

function check(name: string, conclusion: string | null, extra: Partial<CiCheckWithWorkflow> = {}): CiCheckWithWorkflow {
  return {
    name,
    status: conclusion === null ? "in_progress" : "completed",
    conclusion,
    startedAt: null,
    completedAt: null,
    htmlUrl: null,
    runId: 1,
    workflowName: "CI",
    ...extra,
  };
}

describe("groupCiChecks", () => {
  it("同じワークフローの同名ジョブは1行にまとめ、失敗を残してそのrunを代表にする", () => {
    const [group] = groupCiChecks([
      check("lint", "success", { runId: 1 }),
      check("lint", "failure", { runId: 2 }),
      check("build", "success", { runId: 2 }),
    ]);
    expect(group.checks.map((c) => [c.name, c.conclusion])).toEqual([
      ["lint", "failure"],
      ["build", "success"],
    ]);
    expect(group).toMatchObject({ state: "failed", runId: 2 });
  });

  it("版上げ前は版タグ検査の失敗だけを合否に数えない", () => {
    const checks = [
      check("version-tag-check", "failure", { workflowName: "Version tag check" }),
      check("deploy-config-check", "success", { workflowName: "Version tag check" }),
    ];
    expect(groupCiChecks(checks, { beforeVersionBump: true })[0]).toMatchObject({
      state: "done",
      ignoredVersionTag: true,
    });
    expect(groupCiChecks(checks)[0]).toMatchObject({ state: "failed", ignoredVersionTag: false });
  });
});

describe("summarizeCiChecks", () => {
  it("中止は完了扱いにせず、失敗も実行中も無ければ中止を出す（#6559）", () => {
    const checks = [check("lint", "success"), check("test", "cancelled")];
    expect(groupCiChecks(checks)[0]).toMatchObject({ state: "failed" });
    expect(summarizeCiChecks(checks)).toEqual({ tone: "failed", workflow: "CI", text: "test が中止" });
    expect(summarizeCiChecks([...checks, check("build", null)])).toMatchObject({ tone: "running" });
  });

  it("実行中のジョブと進み具合を出し、スキップは数えない", () => {
    expect(
      summarizeCiChecks([
        check("lint", "success"),
        check("test", null),
        check("build", null),
        check("notice", "skipped"),
      ]),
    ).toEqual({ tone: "running", workflow: "CI", text: "test・build を実行中（1/3完了）" });
  });

  it("失敗を実行中より優先し、全部通っていれば出さない", () => {
    expect(summarizeCiChecks([check("test", "failure"), check("build", null)])).toMatchObject({
      tone: "failed",
      text: "test が失敗",
    });
    expect(summarizeCiChecks([check("test", "success")])).toBeNull();
  });
});
