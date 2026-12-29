import { describe, expect, it } from "vitest";

import { MERGE_JUDGEMENT_UNKNOWN } from "@/lib/github/check-rollup";
import { isReleaseJourneyMerged, isReleaseJourneyNeedingUser, resolveReleaseJourney, type ReleaseJourney } from "@/lib/release-journey";
import type { BranchFlowDeployState } from "@/types/branch-flow";
import type { PullRequestSummary } from "@/types/pull-request";

type Input = Parameters<typeof resolveReleaseJourney>[0];
type JourneyPullRequest = NonNullable<Input["bumpPullRequest"]>;

function pr(overrides: Partial<PullRequestSummary> = {}): JourneyPullRequest {
  return {
    state: "open",
    merged: false,
    baseRef: "develop",
    headRef: "release-bump/v1",
    ciState: "success",
    ciChecks: [],
    mergeJudgement: MERGE_JUDGEMENT_UNKNOWN,
    ...overrides,
  } as JourneyPullRequest;
}

/** develop→mainのPR */
function candidate(overrides: Partial<PullRequestSummary> = {}): JourneyPullRequest {
  return pr({ baseRef: "main", headRef: "develop", ...overrides });
}

function deploy(overrides: Partial<BranchFlowDeployState>): BranchFlowDeployState {
  return { kind: "running", htmlUrl: null, runId: 1, manual: false, autoRetried: false, ...overrides } as BranchFlowDeployState;
}

const check = (status: string) => ({ status }) as PullRequestSummary["ciChecks"][number];

function run(input: Partial<Input>): ReleaseJourney | null {
  return resolveReleaseJourney({ bumpPullRequest: null, candidatePullRequest: null, mergeTarget: null, deploy: null, ...input });
}

const states = (journey: ReleaseJourney | null) => journey?.steps.map((step) => step.state);

describe("resolveReleaseJourney", () => {
  it("旧方式のリリースPRは、マージではなく閉じる操作を案内する", () => {
    const journey = run({ candidatePullRequest: candidate({ headRef: "release-main/v1.2.3" }) });
    expect(journey?.headline).toMatchObject({ key: "merge", label: "旧方式のPRを閉じてください" });
    expect(journey?.owner).toBe("user");
  });

  it("リリースが動いていなければnull", () => {
    expect(run({})).toBeNull();
    // 成功したデプロイ・画面からの出し直しはリリースの工程として出さない
    for (const state of [deploy({ kind: "success" }), deploy({ manual: true })]) expect(run({ deploy: state })).toBeNull();
  });

  it("バンプPRのCI実行中は、最初の区切りだけが回る", () => {
    const journey = run({ bumpPullRequest: pr({ ciState: "pending", ciChecks: [check("in_progress")] }) });
    expect(states(journey)).toEqual(["running", "todo", "todo", "todo"]);
    expect(journey?.headline).toMatchObject({ key: "create", label: "版番号の更新のCI実行中", tone: "running" });
    expect(journey?.owner).toBe("auto");
    expect([journey?.done, journey?.total]).toEqual([0, 4]);
  });

  it("CIが揃ってマージを待つPRは琥珀（人の番・承認）", () => {
    const journey = run({ candidatePullRequest: candidate(), mergeTarget: "main" });
    expect(states(journey)).toEqual(["done", "done", "user", "todo"]);
    expect(journey?.headline).toMatchObject({ label: "mainへマージ待ち", tone: "user" });
    expect(journey).toMatchObject({ owner: "user", attention: "approval" });
    expect(isReleaseJourneyNeedingUser(journey)).toBe(true);
    expect([journey?.done, journey?.total]).toEqual([2, 4]);
  });

  it("失敗は人のマージ待ちより優先して見出しにし、並行する工程は隠さない", () => {
    const journey = run({ candidatePullRequest: candidate({ ciState: "failure" }), mergeTarget: "main" });
    expect(journey?.headline).toMatchObject({ key: "verify", label: "CIが失敗", tone: "failed" });
    expect(journey?.others).toEqual(["mainへマージ待ち"]);
    expect(journey).toMatchObject({ owner: "user", attention: null });
  });

  it("CIを読めないときは推測で済みにせず取得不能にし、ドラフトなら対象外にする（#4916）", () => {
    const unknown = run({ candidatePullRequest: candidate({ ciState: "unknown" }) });
    expect(states(unknown)).toEqual(["done", "unknown", "todo", "todo"]);
    expect(unknown?.owner).toBe("none");
    const draft = run({ candidatePullRequest: candidate({ ciState: "unknown", draft: true }) });
    expect(states(draft)).toEqual(["done", "skipped", "todo", "todo"]);
    expect(draft?.total).toBe(3);
  });

  it("マージ後のデプロイは本番反映の区切りが引き継ぐ", () => {
    const running = run({ deploy: deploy({ kind: "running" }) });
    expect(states(running)).toEqual(["done", "done", "done", "running"]);
    expect(running?.headline?.label).toBe("本番反映中");
    expect(isReleaseJourneyMerged(running!)).toBe(true);
    const failed = run({ deploy: deploy({ kind: "failure", autoRetried: true }) });
    expect(failed?.headline).toMatchObject({ label: "再デプロイも失敗", tone: "failed" });
    expect(failed?.owner).toBe("user");
  });

  it("自動マージ可否の判定中は、CIが済んでいても検証を実行中にする（#2326）", () => {
    const journey = run({ candidatePullRequest: candidate({ mergeJudgement: { ...MERGE_JUDGEMENT_UNKNOWN, state: "pending" } }) });
    expect(journey?.headline).toMatchObject({ key: "verify", label: "リリースのマージ判定中", tone: "running" });
    expect(isReleaseJourneyNeedingUser(journey)).toBe(false);
  });
});
