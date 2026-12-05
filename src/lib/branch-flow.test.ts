import { describe, expect, it } from "vitest";

import { mergeHistoryPullRequests } from "@/lib/branch-flow-history";
import type { ManualStepReadinessMap } from "@/lib/manual-step-attention";
import { EMPTY_HEALTH_COUNTS } from "@/lib/pull-request-health";
import {
  buildBranchFlow,
  resolveLatestVersion,
  extractManualStepOrigin,
  formatUnreleasedSummary,
  hasChangesAfterReleaseFreeze,
  splitLanesByReleaseFreeze,
  splitLanesByReleaseCandidate,
  splitUnreleasedByReleaseCandidate,
  isClosedLane,
  isDevelopContentInMain,
  latestReleaseMergedAtByRepository,
  orderRepositoriesBySelection,
  resolveIssueTracking,
  repositoryUnreleasedSummary,
  unreleasedSummary,
  type BranchFlowIssueSource,
} from "@/lib/branch-flow";
import type {
  BranchComparison,
  BranchFlowDeployRun,
  BranchFlowLane,
  BranchFlowRepository,
  RepositoryBranchStatus,
  RepositoryDeployStatus,
  UnreleasedUnits,
} from "@/types/branch-flow";
import { AI_REVIEW_NONE } from "@/lib/github/check-rollup";
import type { PullRequestSummary } from "@/types/pull-request";

/**
 * レーンはバージョンごとの束へ分かれて返るため（#1510）、
 * 束の分かれ方に関心が無いテストはここで平らに戻す。
 */
function allLanes(repository: BranchFlowRepository): BranchFlowLane[] {
  return [
    ...repository.activeLanes,
    ...repository.releaseGroups.flatMap((group) => group.lanes),
    ...repository.unassignedLanes,
  ];
}

const REPO = "guchi-apps/issue-deck";

function pullRequest(overrides: Partial<PullRequestSummary> = {}): PullRequestSummary {
  const headRef = overrides.headRef ?? "issue-100";
  const baseRef = overrides.baseRef ?? "develop";
  return {
    ciRunId: null,
    ciChecks: [],
    headSha: "1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b",
    id: `${REPO}#${overrides.number ?? 1}`,
    repositoryFullName: REPO,
    repositoryPrivate: false,
    number: 1,
    title: "実装する",
    htmlUrl: `https://github.com/${REPO}/pull/1`,
    authorLogin: "guchi",
    draft: false,
    state: "open",
    merged: false,
    mergedAt: null,
    baseRef,
    headRef,
    kind: "issue",
    linkedIssueNumber: 100,
    linkedIssueNumbers: [],
    autoMergeEnabled: false,
    linkedIssueCheckUser: false,
    linkedIssueCheckReason: null,
    ciState: "success",
    mergeJudgement: { state: "unknown", step: null, runUrl: null, aiReview: AI_REVIEW_NONE },
    mergeable: null,
    repairWorkflowAvailability: {},
    repairRun: null,
    reviewVerdict: null,
    releaseVerification: null,
    createdAt: "2026-08-01T00:00:00Z",
    updatedAt: "2026-08-01T00:00:00Z",
    ...overrides,
  };
}

function issue(overrides: Partial<BranchFlowIssueSource> = {}): BranchFlowIssueSource {
  return {
    number: 100,
    title: "実装する",
    repositoryFullName: REPO,
    state: "open",
    projectStatus: "Implementation",
    ...overrides,
  };
}

function branchStatus(overrides: Partial<RepositoryBranchStatus> = {}): RepositoryBranchStatus {
  return {
    repositoryFullName: REPO,
    checkedBranches: ["main", "develop"],
    existingBranches: ["main", "develop"],
    developVsMain: null,
    hasReleaseWorkflow: false,
    hasDeployWorkflow: false,
    ...overrides,
  };
}

const REPOSITORIES = [{ fullName: REPO, private: false }];

function build(input: {
  pullRequests?: PullRequestSummary[];
  issues?: BranchFlowIssueSource[];
  branchStatuses?: RepositoryBranchStatus[];
  deployStatuses?: RepositoryDeployStatus[];
  prerequisiteReadiness?: ManualStepReadinessMap;
  now?: number;
}) {
  return buildBranchFlow({
    repositories: REPOSITORIES,
    pullRequests: input.pullRequests ?? [],
    issues: input.issues ?? [],
    branchStatuses: input.branchStatuses ?? [],
    deployStatuses: input.deployStatuses,
    prerequisiteReadiness: input.prerequisiteReadiness,
    now: input.now,
  });
}

describe("buildBranchFlow", () => {
  it("PRの無いブランチもレーンとして出し、ブランチ名からIssueを引く", () => {
    const flow = build({
      issues: [issue({ number: 1455, title: "可視化する" })],
      branchStatuses: [
        branchStatus({
          checkedBranches: ["main", "develop", "issue-1455"],
          existingBranches: ["main", "develop", "issue-1455"],
        }),
      ],
    });

    const [repository] = flow.repositories;
    expect(allLanes(repository)).toHaveLength(1);
    expect(allLanes(repository)[0]).toMatchObject({
      branchName: "issue-1455",
      status: "no-pull-request",
      kind: "issue",
    });
    expect(allLanes(repository)[0].issue).toMatchObject({
      number: 1455,
      title: "可視化する",
      progress: "implementation",
    });
    // ブランチが見つかっているIssueは「関連が切れている」側には出さない
    expect(repository.orphanIssues).toEqual([]);
  });

  it("マージ済みのブランチが残っていても、状態はmergedのまま扱う", () => {
    // マージ後のブランチ削除を自動化していないため残っているのが常態で、区別しても情報にならない
    const merged = pullRequest({
      state: "closed",
      merged: true,
      headRef: "issue-1400",
      headSha: "1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b",
      linkedIssueNumber: 1400,
    });

    const left = build({
      pullRequests: [merged],
      branchStatuses: [
        branchStatus({
          checkedBranches: ["issue-1400"],
          existingBranches: ["issue-1400"],
        }),
      ],
    });
    expect(allLanes(left.repositories[0])[0].status).toBe("merged");
  });

  it("ブランチ状況を取得できなかったリポジトリでも、PRだけで組み立てる", () => {
    const flow = build({
      pullRequests: [
        pullRequest({ state: "closed", merged: true, headRef: "issue-1400", linkedIssueNumber: 1400 }),
      ],
      branchStatuses: [],
    });

    expect(flow.repositories[0].branchesLoaded).toBe(false);
    expect(allLanes(flow.repositories[0])[0].status).toBe("merged");
  });

  it("未マージでクローズされたPRはclosedになる", () => {
    const flow = build({
      pullRequests: [pullRequest({ state: "closed", merged: false })],
      branchStatuses: [branchStatus()],
    });
    expect(allLanes(flow.repositories[0])[0].status).toBe("closed");
  });

  it("同じブランチに複数のPRがあるとき、生きているPRを先頭に置く", () => {
    const flow = build({
      pullRequests: [
        pullRequest({
          number: 10,
          state: "closed",
          merged: false,
          updatedAt: "2026-08-05T00:00:00Z",
        }),
        pullRequest({ number: 11, state: "open", updatedAt: "2026-08-02T00:00:00Z" }),
      ],
      branchStatuses: [branchStatus({ checkedBranches: ["issue-100"], existingBranches: ["issue-100"] })],
    });

    const [lane] = allLanes(flow.repositories[0]);
    expect(lane.pullRequests.map((item) => item.number)).toEqual([11, 10]);
    expect(lane.status).toBe("open");
  });

  it("1つのIssueから別々のブランチでPRが作られた場合、レーンはブランチごとに分かれる", () => {
    const flow = build({
      issues: [issue({ number: 1455, title: "可視化する" })],
      pullRequests: [
        pullRequest({ number: 10, headRef: "issue-1455", linkedIssueNumber: 1455 }),
        // 規約から外れたブランチ。タイトルの`#1455`から同じIssueへ紐づく
        pullRequest({
          number: 11,
          headRef: "fix/1455-followup",
          kind: "other",
          title: "#1455 の追従",
          linkedIssueNumber: 1455,
        }),
      ],
      branchStatuses: [branchStatus()],
    });

    const lanes = allLanes(flow.repositories[0]);
    expect(lanes.map((lane) => lane.branchName).sort()).toEqual(["fix/1455-followup", "issue-1455"]);
    // どちらのレーンも同じIssueを指す
    expect(lanes.every((lane) => lane.issue?.number === 1455)).toBe(true);
  });

  it("1本のPRが複数のIssueを扱う場合、2件目以降は関連Issueとして出す", () => {
    const flow = build({
      issues: [
        issue({ number: 1455, title: "可視化する" }),
        issue({ number: 1460, title: "一緒に直す" }),
      ],
      pullRequests: [
        pullRequest({
          number: 10,
          headRef: "issue-1455",
          linkedIssueNumber: 1455,
          linkedIssueNumbers: [1455, 1460],
        }),
      ],
      branchStatuses: [branchStatus()],
    });

    const [lane] = allLanes(flow.repositories[0]);
    expect(lane.issue?.number).toBe(1455);
    expect(lane.relatedIssues.map((item) => item.number)).toEqual([1460]);
    // 関連として出したIssueは「ブランチもPRも見つからない」側へ重複させない
    expect(flow.repositories[0].orphanIssues).toEqual([]);
  });

  describe("#番号の参照先がPRの場合（#4529）", () => {
    const oldRelease = () =>
      pullRequest({
        number: 4517,
        headRef: "release-main/v8.56.2",
        baseRef: "main",
        kind: "release",
        state: "closed",
        merged: false,
        title: "旧リリース",
      });

    it("本番PRだけを参照する修正PRは、Issueではなく修正対象PRとして出す", () => {
      const flow = build({
        issues: [],
        pullRequests: [
          oldRelease(),
          pullRequest({
            number: 4518,
            headRef: "fix/release-4517-watch",
            linkedIssueNumber: 4517,
            linkedIssueNumbers: [4517],
          }),
        ],
        branchStatuses: [branchStatus()],
      });
      const lane = allLanes(flow.repositories[0]).find((l) => l.branchName === "fix/release-4517-watch");
      expect(lane?.issue).toBeNull();
      expect(lane?.relatedIssues).toEqual([]);
      expect(lane?.referencedPullRequests.map((p) => p.number)).toEqual([4517]);
    });

    it("通常Issueが別にあればその対応を保持し、PR参照は修正対象へ分ける", () => {
      const flow = build({
        issues: [issue({ number: 4508, title: "通常Issue" })],
        pullRequests: [
          oldRelease(),
          pullRequest({
            number: 4512,
            headRef: "issue-4508",
            linkedIssueNumber: 4517,
            linkedIssueNumbers: [4517, 4508],
          }),
        ],
        branchStatuses: [branchStatus()],
      });
      const lane = allLanes(flow.repositories[0]).find((l) => l.branchName === "issue-4508");
      expect(lane?.issue?.number).toBe(4508);
      expect(lane?.referencedPullRequests.map((p) => p.number)).toEqual([4517]);
    });

    it("PR一覧にもIssueキャッシュにも無い番号は種別を断定せず番号だけのIssue参照のまま残す", () => {
      const flow = build({
        issues: [],
        pullRequests: [
          pullRequest({
            number: 20,
            headRef: "fix/x",
            linkedIssueNumber: 999,
            linkedIssueNumbers: [999],
          }),
        ],
        branchStatuses: [branchStatus()],
      });
      const [lane] = allLanes(flow.repositories[0]);
      expect(lane.issue).toEqual({ number: 999, title: null, progress: null, state: null });
      expect(lane.referencedPullRequests).toEqual([]);
    });

    it("Issueキャッシュにある番号はPRと同番号でもIssueとして扱う", () => {
      const flow = build({
        issues: [issue({ number: 50, title: "Issue" })],
        pullRequests: [
          pullRequest({ number: 50, headRef: "fix/other" }),
          pullRequest({ number: 51, headRef: "fix/y", linkedIssueNumber: 50, linkedIssueNumbers: [50] }),
        ],
        branchStatuses: [branchStatus()],
      });
      const lane = allLanes(flow.repositories[0]).find((l) => l.branchName === "fix/y");
      expect(lane?.issue?.number).toBe(50);
    });
  });

  it("対応Issueを特定できないPRはissueがnullになる", () => {
    const flow = build({
      pullRequests: [
        pullRequest({ headRef: "hotfix/typo", kind: "other", linkedIssueNumber: null }),
      ],
      branchStatuses: [branchStatus()],
    });

    expect(allLanes(flow.repositories[0])[0]).toMatchObject({
      branchName: "hotfix/typo",
      issue: null,
      kind: "other",
    });
  });

  it("DBキャッシュに無いIssueでも番号だけは残す", () => {
    const flow = build({
      pullRequests: [pullRequest({ linkedIssueNumber: 999 })],
      branchStatuses: [branchStatus()],
    });

    expect(allLanes(flow.repositories[0])[0].issue).toEqual({
      number: 999,
      title: null,
      progress: null,
      state: null,
    });
  });

  it("リリースPRは作業レーンではなく幹に置く", () => {
    const release = pullRequest({
      number: 500,
      baseRef: "main",
      headRef: "develop",
      kind: "release",
      linkedIssueNumber: null,
    });

    const flow = build({
      pullRequests: [release],
      branchStatuses: [branchStatus({ developVsMain: { aheadBy: 12, behindBy: 0, sameContent: false, units: null } })],
    });

    const [repository] = flow.repositories;
    expect(repository.release.pullRequest?.number).toBe(500);
    expect(repository.release.comparison).toEqual({ aheadBy: 12, behindBy: 0, sameContent: false, units: null });
    expect(allLanes(repository)).toEqual([]);
    // 幹に置いたリリースPRは、未リリースの束の見出しとして出す
    expect(repository.releaseGroups[0].pullRequest?.number).toBe(500);
    expect(repository.summary.releaseInProgress).toBe(true);
  });

  it("バージョンバンプのブランチも規約どおり分類する", () => {
    const flow = build({
      branchStatuses: [branchStatus({ checkedBranches: ["release/v3.18.0"], existingBranches: ["release/v3.18.0"] })],
    });
    expect(allLanes(flow.repositories[0])[0].kind).toBe("version-bump");
  });

  it("developへマージの段階なのにブランチもPRも無いIssueを別枠で出す", () => {
    const flow = build({
      issues: [
        issue({ number: 1451, projectStatus: "Develop PR" }),
        // 実装中・計画中はまだブランチが無くて当然なので対象外（#2386。「着手中」へ出す）
        issue({ number: 1450, projectStatus: "Implementation" }),
        issue({ number: 1452, projectStatus: "Planning" }),
        // developマージ済みはブランチが消えているのが正常
        issue({ number: 1453, projectStatus: "Develop" }),
        // closeされたIssueは追わない
        issue({ number: 1454, projectStatus: "Develop PR", state: "closed" }),
      ],
      branchStatuses: [branchStatus()],
    });

    expect(flow.repositories[0].orphanIssues.map((item) => item.number)).toEqual([1451]);
    expect(flow.repositories[0].startedIssues.map((item) => item.number)).toEqual([1452, 1450]);
  });

  it("レーンは手を動かすべきものから順に並ぶ", () => {
    const flow = build({
      pullRequests: [
        pullRequest({ number: 1, headRef: "issue-1", linkedIssueNumber: 1, state: "open" }),
        pullRequest({
          number: 2,
          headRef: "issue-2",
          linkedIssueNumber: 2,
          state: "closed",
          merged: true,
        }),
      ],
      branchStatuses: [
        branchStatus({
          checkedBranches: ["issue-1", "issue-3"],
          existingBranches: ["issue-1", "issue-3"],
        }),
      ],
    });

    // マージ済みのレーンはバージョンの束へ移るので、上段に残るのは流れている作業だけ
    expect(flow.repositories[0].activeLanes.map((lane) => lane.status)).toEqual([
      "open",
      "no-pull-request",
    ]);
    expect(allLanes(flow.repositories[0]).map((lane) => lane.status)).toContain("merged");
  });

  it("動きの無いリポジトリも1行ぶんは返す（既定で畳むので隠す理由が無い）", () => {
    const flow = buildBranchFlow({
      repositories: [
        { fullName: REPO, private: false },
        { fullName: "guchi-apps/quiet", private: false },
      ],
      pullRequests: [pullRequest()],
      issues: [],
      branchStatuses: [
        branchStatus({ checkedBranches: ["issue-100"], existingBranches: ["issue-100"] }),
        {
          repositoryFullName: "guchi-apps/quiet",
          checkedBranches: ["main", "develop"],
          existingBranches: ["main", "develop"],
          developVsMain: { aheadBy: 0, behindBy: 0, sameContent: false, units: null },
          hasReleaseWorkflow: false,
          hasDeployWorkflow: false,
        },
      ],
    });

    expect(flow.repositories.map((item) => item.repositoryFullName)).toEqual([
      REPO,
      "guchi-apps/quiet",
    ]);
    const quiet = flow.repositories[1];
    expect(quiet.activeLanes).toEqual([]);
    expect(quiet.releaseGroups).toEqual([]);
    expect(quiet.summary).toEqual({
      pullRequestHealth: { counts: EMPTY_HEALTH_COUNTS, humanCount: 0, failingHumanCount: 0, autoCount: 0 },
      activeLaneCount: 0,
      hasCiFailure: false,
      openManualStepCount: 0,
      startedIssueCount: 0,
      readyIssueCount: 0,
      releaseInProgress: false,
      releaseAutoProgressing: false,
      releaseMergeTarget: null,
      releaseVerification: null,
      releaseStages: [],
      releaseJourney: null,
      deploy: null,
    });
  });

  it("未リリースの変更があれば、レーンが無くても未リリースの束を作る", () => {
    const flow = build({
      branchStatuses: [branchStatus({ developVsMain: { aheadBy: 3, behindBy: 0, sameContent: false, units: null } })],
    });
    expect(flow.repositories[0].releaseGroups).toHaveLength(1);
    expect(flow.repositories[0].releaseGroups[0]).toMatchObject({
      key: "unreleased",
      mergedAt: null,
      lanes: [],
    });
  });

  // #2316。リリース直後はバンプPRのマージコミットだけが`develop`に残り、`aheadBy`は1のまま
  it("コミットが残っていても中身の差分が無ければ未リリースの束を作らない", () => {
    const flow = build({
      branchStatuses: [branchStatus({ developVsMain: { aheadBy: 1, behindBy: 24, sameContent: true, units: null } })],
    });
    expect(flow.repositories[0].releaseGroups).toEqual([]);
  });

  it("マージ済みの作業が、どのバージョンで本番へ出たかを解決する", () => {
    const flow = build({
      pullRequests: [
        // 古いリリース（比較の下限になる）
        pullRequest({
          number: 900,
          title: "v3.16.0をmainへリリースする",
          baseRef: "main",
          headRef: "develop",
          kind: "release",
          linkedIssueNumber: null,
          state: "closed",
          merged: true,
          mergedAt: "2026-08-01T00:00:00Z",
        }),
        pullRequest({
          number: 950,
          title: "v3.17.0をmainへリリースする",
          baseRef: "main",
          headRef: "develop",
          kind: "release",
          linkedIssueNumber: null,
          state: "closed",
          merged: true,
          mergedAt: "2026-08-10T00:00:00Z",
        }),
        // v3.17.0のリリース前にdevelopへ入った作業 → v3.17.0で本番へ出ている
        pullRequest({
          number: 910,
          headRef: "issue-910",
          linkedIssueNumber: 910,
          state: "closed",
          merged: true,
          mergedAt: "2026-08-05T00:00:00Z",
        }),
        // 最新リリースより後にdevelopへ入った作業 → まだ本番へ出ていない
        pullRequest({
          number: 960,
          headRef: "issue-960",
          linkedIssueNumber: 960,
          state: "closed",
          merged: true,
          mergedAt: "2026-08-12T00:00:00Z",
        }),
        // さらに古いマージ → 直後のリリース（v3.16.0）で本番へ出ている
        pullRequest({
          number: 800,
          headRef: "issue-800",
          linkedIssueNumber: 800,
          state: "closed",
          merged: true,
          mergedAt: "2026-07-20T00:00:00Z",
        }),
      ],
      branchStatuses: [branchStatus()],
    });

    const byBranch = new Map(allLanes(flow.repositories[0]).map((lane) => [lane.branchName, lane]));
    expect(byBranch.get("issue-910")?.releaseState).toEqual({
      kind: "released",
      version: "3.17.0",
      pullRequestNumber: 950,
    });
    expect(byBranch.get("issue-960")?.releaseState).toEqual({ kind: "pending" });
    expect(byBranch.get("issue-800")?.releaseState).toEqual({
      kind: "released",
      version: "3.16.0",
      pullRequestNumber: 900,
    });
    // mainの現在の版は、マージ済みリリースPRのうち最も新しいもの
    expect(flow.repositories[0].release.latestVersion).toBe("3.17.0");
  });

  // #2489。`release-main/vX.Y.Z`をheadにするリリースPRは作成時点で内容が凍結されており
  // （#2117）、PRが開いている間にdevelopへ入った作業は次のリリースへ回る
  it("リリースPRが開いている間にdevelopへ入った作業を、その版で本番反映と言わない", () => {
    const flow = build({
      pullRequests: [
        pullRequest({
          number: 2484,
          title: "v4.51.0をmainへリリースする",
          baseRef: "main",
          headRef: "release-main/v4.51.0",
          kind: "release",
          linkedIssueNumber: null,
          state: "closed",
          merged: true,
          // 17:33に凍結し、18:04に人がマージした
          createdAt: "2026-08-29T17:33:18Z",
          mergedAt: "2026-08-29T18:04:43Z",
        }),
        // 凍結より前にdevelopへ入った作業 → v4.51.0で本番へ出ている
        pullRequest({
          number: 2470,
          headRef: "issue-2470",
          linkedIssueNumber: 2470,
          state: "closed",
          merged: true,
          mergedAt: "2026-08-29T17:20:00Z",
        }),
        // 凍結の後・マージの前にdevelopへ入った作業 → この版には乗っていない
        pullRequest({
          number: 2485,
          headRef: "issue-2475",
          linkedIssueNumber: 2475,
          state: "closed",
          merged: true,
          mergedAt: "2026-08-29T17:58:25Z",
        }),
      ],
      branchStatuses: [branchStatus()],
    });

    const byBranch = new Map(allLanes(flow.repositories[0]).map((lane) => [lane.branchName, lane]));
    expect(byBranch.get("issue-2470")?.releaseState).toEqual({
      kind: "released",
      version: "4.51.0",
      pullRequestNumber: 2484,
    });
    expect(byBranch.get("issue-2475")?.releaseState).toEqual({ kind: "pending" });
    // 未リリースの束（先頭）へ入り、v4.51.0の束には並ばない
    expect(flow.repositories[0].releaseGroups[0]).toMatchObject({ key: "unreleased", mergedAt: null });
    expect(flow.repositories[0].releaseGroups[0].lanes.map((lane) => lane.branchName)).toEqual([
      "issue-2475",
    ]);
    expect(flow.repositories[0].releaseGroups[1].lanes.map((lane) => lane.branchName)).toEqual([
      "issue-2470",
    ]);
  });

  // #2661。リリース作業（バンプPRの作成〜main向けPRの作成）に時間がかかると、その間に
  // developへ入った作業のマージ時刻がリリースPRの作成時刻より早くなり、タイムスタンプの
  // 比較だけでは「その版で本番へ出た」と誤判定する（実例: developへ12:36にマージされた
  // #2657が、12:42に作られたv4.69.0のリリースPRに「含まれる」と判定されたが、実際は
  // バンプPRが12:12時点のdevelopから切られており#2657を運んでいない）。
  it("developとmainの実差分でまだ本番へ出ていないと分かれば、タイムスタンプの判定より優先する", () => {
    const flow = build({
      pullRequests: [
        pullRequest({
          number: 2659,
          title: "v4.69.0をmainへリリースする",
          baseRef: "main",
          headRef: "release-main/v4.69.0",
          kind: "release",
          linkedIssueNumber: null,
          state: "closed",
          merged: true,
          // リリースPRの作成はdevelopへの#2657マージ（12:36）より後
          createdAt: "2026-08-31T12:42:17Z",
          mergedAt: "2026-08-31T12:56:40Z",
        }),
        // developへはリリースPRの作成より前に見えるがマージ済み → タイムスタンプだけでは
        // 「released」と誤判定する
        pullRequest({
          number: 2657,
          headRef: "issue-2653",
          linkedIssueNumber: 2653,
          state: "closed",
          merged: true,
          mergedAt: "2026-08-31T12:36:19Z",
        }),
      ],
      branchStatuses: [
        branchStatus({
          developVsMain: {
            aheadBy: 1,
            behindBy: 0,
            sameContent: false,
            units: {
              mergeCount: 1,
              directCount: 0,
              versionBumpCount: 0,
              // developとmainの実差分に残っている＝まだ本番へ出ていない証拠
              mergedHeadRefs: ["issue-2653"],
            },
          },
        }),
      ],
    });

    const byBranch = new Map(allLanes(flow.repositories[0]).map((lane) => [lane.branchName, lane]));
    expect(byBranch.get("issue-2653")?.releaseState).toEqual({ kind: "pending" });
    // v4.69.0の束には並ばず、未リリースの束（先頭）へ入る
    expect(flow.repositories[0].releaseGroups[0]).toMatchObject({ key: "unreleased", mergedAt: null });
    expect(flow.repositories[0].releaseGroups[0].lanes.map((lane) => lane.branchName)).toEqual([
      "issue-2653",
    ]);
    expect(flow.repositories[0].releaseGroups).toHaveLength(1);
  });

  // #2704。back-merge（`main`の内容へ`develop`を揃え直すPR）はコミットがdevelopにしか
  // 残らないため、コミットの到達だけを見る判定（`resolveReleaseState`・`mergedHeadRefs`）が
  // 「まだ本番へ出ていない」と読む。実例: guchi-apps/vps#211が「次のリリース・1件」と出続け、
  // 一方で「リリースする」は`sameContent`で押せない（＝出す手段が無いのに未反映と言う）状態。
  it("mainとdevelopの中身が一致していれば、developにしか無いマージを未リリース扱いしない", () => {
    const flow = build({
      pullRequests: [
        pullRequest({
          number: 200,
          title: "v1.5.0をmainへリリースする",
          baseRef: "main",
          headRef: "release-main/v1.5.0",
          kind: "release",
          linkedIssueNumber: null,
          state: "closed",
          merged: true,
          createdAt: "2026-08-30T10:00:00Z",
          mergedAt: "2026-08-30T10:20:00Z",
        }),
        // リリースより後にdevelopへ入ったback-merge。中身はmainから来ているので出すものは無い
        pullRequest({
          number: 211,
          title: "developをmainの内容へ揃え直す",
          headRef: "issue-210",
          linkedIssueNumber: 210,
          state: "closed",
          merged: true,
          mergedAt: "2026-08-31T15:13:36Z",
        }),
      ],
      branchStatuses: [
        branchStatus({
          hasReleaseWorkflow: true,
          developVsMain: {
            aheadBy: 1,
            behindBy: 0,
            // tree OIDが一致＝mainとdevelopの中身は同じ
            sameContent: true,
            units: {
              mergeCount: 1,
              directCount: 0,
              versionBumpCount: 0,
              mergedHeadRefs: ["issue-210"],
            },
          },
        }),
      ],
    });

    const [repository] = flow.repositories;
    const byBranch = new Map(allLanes(repository).map((lane) => [lane.branchName, lane]));
    // 「どの版で本番へ出たか特定できない」へ落とす（`released`と言い切ると出ていない版を名乗る）
    expect(byBranch.get("issue-210")?.releaseState).toEqual({ kind: "unknown" });
    expect(repository.unassignedLanes.map((lane) => lane.branchName)).toEqual(["issue-210"]);
    // 「次のリリース」の束を作らない。ボタン（`canTriggerRelease`）と結論が揃う
    expect(repository.releaseGroups.some((group) => group.key === "unreleased")).toBe(false);
    expect(repository.canTriggerRelease).toBe(false);
  });

  // #2704。中身が一致していても、その版で本番へ出たと分かっているレーンの版までは消さない
  it("中身が一致していても、運び手が特定できたレーンは版を出し続ける", () => {
    const flow = build({
      pullRequests: [
        pullRequest({
          number: 200,
          title: "v1.5.0をmainへリリースする",
          baseRef: "main",
          headRef: "release-main/v1.5.0",
          kind: "release",
          linkedIssueNumber: null,
          state: "closed",
          merged: true,
          createdAt: "2026-08-30T10:00:00Z",
          mergedAt: "2026-08-30T10:20:00Z",
        }),
        pullRequest({
          number: 190,
          headRef: "issue-189",
          linkedIssueNumber: 189,
          state: "closed",
          merged: true,
          mergedAt: "2026-08-30T09:00:00Z",
        }),
      ],
      branchStatuses: [
        branchStatus({
          developVsMain: { aheadBy: 1, behindBy: 0, sameContent: true, units: null },
        }),
      ],
    });

    const byBranch = new Map(allLanes(flow.repositories[0]).map((lane) => [lane.branchName, lane]));
    expect(byBranch.get("issue-189")?.releaseState).toEqual({
      kind: "released",
      version: "1.5.0",
      pullRequestNumber: 200,
    });
  });

  // #2489。#2117以前・共有ワークフローの参照タグが古いリポジトリではheadが`develop`のままで、
  // PRのheadがブランチの先端を追い続ける（＝マージ時点のdevelopがmainへ入る）
  it("headがdevelopのリリースPRは、従来どおりマージ時刻で運び手を決める", () => {
    const flow = build({
      pullRequests: [
        pullRequest({
          number: 950,
          title: "v3.17.0をmainへリリースする",
          baseRef: "main",
          headRef: "develop",
          kind: "release",
          linkedIssueNumber: null,
          state: "closed",
          merged: true,
          createdAt: "2026-08-09T00:00:00Z",
          mergedAt: "2026-08-10T00:00:00Z",
        }),
        // 作成より後・マージより前にdevelopへ入った作業も、この版でmainへ入る
        pullRequest({
          number: 940,
          headRef: "issue-940",
          linkedIssueNumber: 940,
          state: "closed",
          merged: true,
          mergedAt: "2026-08-09T12:00:00Z",
        }),
      ],
      branchStatuses: [branchStatus()],
    });

    expect(allLanes(flow.repositories[0])[0].releaseState).toEqual({
      kind: "released",
      version: "3.17.0",
      pullRequestNumber: 950,
    });
  });

  it("マージされていないレーンは本番反映の判定を持たない", () => {
    const flow = build({
      pullRequests: [pullRequest({ state: "open" })],
      branchStatuses: [branchStatus({ checkedBranches: ["issue-100"], existingBranches: ["issue-100"] })],
    });
    expect(allLanes(flow.repositories[0])[0].releaseState).toBeNull();
  });

  it("リリースPRを1件も取得できていないときは版を断定しない", () => {
    const flow = build({
      pullRequests: [
        pullRequest({ state: "closed", merged: true, mergedAt: "2026-08-05T00:00:00Z" }),
      ],
      branchStatuses: [branchStatus()],
    });
    expect(allLanes(flow.repositories[0])[0].releaseState).toEqual({ kind: "unknown" });
    expect(flow.repositories[0].release.latestVersion).toBeNull();
    // 版が分からないレーンは、どの束にも入れずに別枠へ出す
    expect(flow.repositories[0].unassignedLanes).toHaveLength(1);
    expect(flow.repositories[0].releaseGroups).toEqual([]);
  });

  it("存在を確認できなかったブランチはレーンを作らない", () => {
    // 進行中のIssueぶんを問い合わせて見つからなかった場合。ブランチもPRも無いので
    // レーンではなく上流の「着手中」側に出る（#2386。押した直後は必ずこの状態を通る）。
    const flow = build({
      issues: [issue({ number: 1470 })],
      branchStatuses: [
        branchStatus({ checkedBranches: ["issue-1470"], existingBranches: [] }),
      ],
    });

    expect(allLanes(flow.repositories[0])).toEqual([]);
    expect(flow.repositories[0].startedIssues.map((item) => item.number)).toEqual([1470]);
    expect(flow.repositories[0].orphanIssues).toEqual([]);
  });
});


/**
 * `asset-manager`の実データと同じ形（#1510）。
 * v3.8.6 に #182・#181・#180、v3.8.5 に #177・#176 が乗り、
 * v3.8.6のリリースPR #183 はまだopen。
 */
function releasePullRequest(overrides: Partial<PullRequestSummary>): PullRequestSummary {
  return pullRequest({
    baseRef: "main",
    headRef: "develop",
    kind: "release",
    linkedIssueNumber: null,
    reviewVerdict: null,
    ...overrides,
  });
}

describe("バージョンごとの束（releaseGroups）", () => {
  const flow = build({
    pullRequests: [
      releasePullRequest({
        number: 183,
        title: "v3.8.6をmainへリリースする",
        state: "open",
        ciState: "pending",
      }),
      releasePullRequest({
        number: 178,
        title: "v3.8.5をmainへリリースする",
        state: "closed",
        merged: true,
        mergedAt: "2026-08-14T12:00:00Z",
      }),
      // v3.8.6に乗る（v3.8.5のリリース後にdevelopへ入った）
      pullRequest({
        number: 182,
        headRef: "release/v3.8.6",
        kind: "version-bump",
        linkedIssueNumber: null,
        state: "closed",
        merged: true,
        mergedAt: "2026-08-15T01:00:00Z",
      }),
      pullRequest({
        number: 181,
        headRef: "issue-137",
        linkedIssueNumber: 137,
        state: "closed",
        merged: true,
        mergedAt: "2026-08-15T00:30:00Z",
      }),
      // v3.8.5に乗った
      pullRequest({
        number: 176,
        headRef: "issue-am",
        linkedIssueNumber: 175,
        state: "closed",
        merged: true,
        mergedAt: "2026-08-14T09:00:00Z",
      }),
      // まだマージしていない
      pullRequest({ number: 187, headRef: "issue-186", linkedIssueNumber: 186, state: "open" }),
    ],
    branchStatuses: [branchStatus({ developVsMain: { aheadBy: 6, behindBy: 26, sameContent: false, units: null } })],
  });
  const [repository] = flow.repositories;

  it("未リリースの束を先頭に、本番へ出た束を新しい順に並べる", () => {
    expect(repository.releaseGroups.map((group) => group.version)).toEqual(["3.8.6", "3.8.5"]);
    expect(repository.releaseGroups[0].mergedAt).toBeNull();
    expect(repository.releaseGroups[0].pullRequest?.number).toBe(183);
    expect(repository.releaseGroups[1].mergedAt).toBe("2026-08-14T12:00:00Z");
  });

  it("リリースPRのマージ時刻の前後で、どの束に入るかが決まる", () => {
    // バンプPR（release/v3.8.6）は#1548でレーンから外したため、ここには現れない
    expect(repository.releaseGroups[0].lanes.map((lane) => lane.branchName).sort()).toEqual([
      "issue-137",
    ]);
    expect(repository.releaseGroups[1].lanes.map((lane) => lane.branchName)).toEqual(["issue-am"]);
  });

  it("まだdevelopへ入っていないレーンはどの束にも入れない", () => {
    expect(repository.activeLanes.map((lane) => lane.branchName)).toEqual(["issue-186"]);
    expect(repository.summary.activeLaneCount).toBe(1);
  });
});

describe("新方式のリリース候補の束の版（#5154）", () => {
  const rc = (number: number, mergedAt: string, title = `リリース候補 RC-${number}`) =>
    releasePullRequest({ number, title, state: "closed", merged: true, mergedAt });
  const lane = (number: number, mergedAt: string) =>
    pullRequest({ number, headRef: `issue-${number}`, linkedIssueNumber: number, state: "closed", merged: true, mergedAt });
  const pullRequests = [
    rc(30, "2026-08-10T12:00:00Z"),
    rc(31, "2026-08-14T12:00:00Z"),
    rc(32, "2026-08-18T12:00:00Z"),
    // 旧方式。タイトルの版が記録より優先される
    rc(29, "2026-08-05T12:00:00Z", "v3.0.0をmainへリリースする"),
    lane(101, "2026-08-04T00:00:00Z"),
    lane(102, "2026-08-09T00:00:00Z"),
    lane(103, "2026-08-13T00:00:00Z"),
    lane(104, "2026-08-17T00:00:00Z"),
  ];
  const versions = (status: Partial<RepositoryBranchStatus>) =>
    build({ pullRequests, branchStatuses: [branchStatus(status)] }).repositories[0].releaseGroups.map((g) => g.version);

  it("タイトルに版が無い束は、PR番号の記録で補う", () => {
    expect(versions({ releasedVersionByPr: { 30: "4.1.0", 31: "4.2.0", 32: "4.3.0", 29: "9.9.9" } })).toEqual([
      "4.3.0",
      "4.2.0",
      "4.1.0",
      "3.0.0",
    ]);
  });

  it("記録から引けない古い束はnullのまま（最新版を流用しない）", () => {
    expect(versions({ releasedVersion: "4.3.0", releasedVersionByPr: { 31: "4.2.0" } })).toEqual([
      "4.3.0",
      "4.2.0",
      null,
      "3.0.0",
    ]);
  });

  it("最新の束だけは記録が無くても直近に公開した版で補う（resolveLatestVersionと同じ結果）", () => {
    const flow = build({ pullRequests, branchStatuses: [branchStatus({ releasedVersion: "4.3.0" })] });
    expect(flow.repositories[0].releaseGroups[0].version).toBe("4.3.0");
    expect(flow.repositories[0].release.latestVersion).toBe("4.3.0");
  });
});

describe("mainへ直接マージされた作業の束（#2911）", () => {
  // guchi-apps/vpsの実状態（2026-09-08時点）を写したもの。
  // developは2026-09-06のバージョンバンプで止まり、以降の作業PRはすべてbase=mainで入っている。
  // main...developの差分はバンプのマージ1件だけなので`unreleasedCommitCount`は0になり、
  // 以前はこの3本が`unassignedLanes`（既定で非表示）へ落ちていた。
  const vpsBranchStatus = branchStatus({
    developVsMain: {
      aheadBy: 1,
      behindBy: 16,
      sameContent: false,
      units: {
        mergeCount: 0,
        directCount: 0,
        versionBumpCount: 1,
        mergedHeadRefs: ["release/v4.0.1"],
      },
    },
  });
  const flow = build({
    pullRequests: [
      releasePullRequest({
        number: 214,
        title: "v4.0.1をmainへリリースする",
        headRef: "release-main/v4.0.1",
        state: "closed",
        merged: true,
        createdAt: "2026-09-06T11:25:00Z",
        mergedAt: "2026-09-06T11:30:14Z",
      }),
      pullRequest({
        number: 222,
        baseRef: "main",
        headRef: "issue-220",
        linkedIssueNumber: 220,
        state: "closed",
        merged: true,
        mergedAt: "2026-09-07T16:19:44Z",
      }),
      pullRequest({
        number: 228,
        baseRef: "main",
        headRef: "issue-227",
        linkedIssueNumber: 227,
        state: "closed",
        merged: true,
        mergedAt: "2026-09-08T14:13:16Z",
      }),
    ],
    branchStatuses: [vpsBranchStatus],
  });
  const [repository] = flow.repositories;

  it("既定で表示される束（配列の先頭）に入り、unassignedLanesへ落とさない", () => {
    expect(repository.releaseGroups[0].key).toBe("merged-to-main");
    expect(repository.releaseGroups[0].lanes.map((lane) => lane.branchName)).toEqual([
      "issue-220",
      "issue-227",
    ]);
    expect(repository.unassignedLanes).toEqual([]);
  });

  it("版もリリースPRも持たず、日付は最後にmainへ入った時刻", () => {
    expect(repository.releaseGroups[0].version).toBeNull();
    expect(repository.releaseGroups[0].pullRequest).toBeNull();
    expect(repository.releaseGroups[0].deploy).toBeNull();
    expect(repository.releaseGroups[0].mergedAt).toBe("2026-09-08T14:13:16Z");
  });

  it("developを経由しない変更を「未リリース」とは数えない", () => {
    expect(unreleasedSummary(vpsBranchStatus.developVsMain).count).toBe(0);
    expect(repository.canTriggerRelease).toBe(false);
  });

  it("develop宛の作業PRは従来どおり版ごとの束へ入る", () => {
    const developFlow = build({
      pullRequests: [
        releasePullRequest({
          number: 178,
          title: "v3.8.5をmainへリリースする",
          state: "closed",
          merged: true,
          mergedAt: "2026-08-14T12:00:00Z",
        }),
        pullRequest({
          number: 176,
          headRef: "issue-175",
          linkedIssueNumber: 175,
          state: "closed",
          merged: true,
          mergedAt: "2026-08-14T09:00:00Z",
        }),
      ],
    });
    const groups = developFlow.repositories[0].releaseGroups;
    expect(groups.map((group) => group.key)).toEqual(["release-178"]);
    expect(groups[0].lanes.map((lane) => lane.branchName)).toEqual(["issue-175"]);
  });
});

describe("mainへ直接マージされた束と版ごとの束は日付順に並ぶ（#4863）", () => {
  // guchi-apps/car-careの実例（2026-10-19）を写したもの。#266は本番デプロイの復旧のため
  // mainへ直接マージされ、その翌日に#270のリリースで現在の本番版が出た。
  const releasePulls = [
    releasePullRequest({
      number: 270,
      title: "v4.0.25をmainへリリースする",
      createdAt: "2026-10-19T02:00:00Z",
      state: "closed",
      merged: true,
      mergedAt: "2026-10-19T03:00:00Z",
    }),
    pullRequest({
      number: 268,
      headRef: "issue-267",
      linkedIssueNumber: 267,
      state: "closed",
      merged: true,
      mergedAt: "2026-10-18T20:00:00Z",
    }),
  ];
  const directPull = (number: number, mergedAt: string) =>
    pullRequest({
      number,
      baseRef: "main",
      headRef: `issue-${number - 1}`,
      linkedIssueNumber: number - 1,
      state: "closed",
      merged: true,
      mergedAt,
    });
  const keysOf = (pullRequests: PullRequestSummary[]) =>
    build({ pullRequests }).repositories[0].releaseGroups.map((group) => group.key);

  it("直接マージが最新の版より古ければ、版の束を先頭（既定で出す位置）に置く", () => {
    expect(keysOf([...releasePulls, directPull(266, "2026-10-18T10:00:00Z")])).toEqual([
      "release-270",
      "merged-to-main",
    ]);
  });

  it("直接マージが最新の版より新しければ、直接マージの束を先頭に置く", () => {
    expect(keysOf([...releasePulls, directPull(272, "2026-10-19T05:00:00Z")])).toEqual([
      "merged-to-main",
      "release-270",
    ]);
  });

  it("同時刻なら版の束を先に出す", () => {
    expect(keysOf([...releasePulls, directPull(266, "2026-10-19T03:00:00Z")])).toEqual([
      "release-270",
      "merged-to-main",
    ]);
  });
});

describe("isClosedLane", () => {
  it("既定で隠すのは未マージのクローズだけ。マージ済みは束に入るので隠さない", () => {
    const flow = build({
      pullRequests: [
        releasePullRequest({
          number: 900,
          title: "v3.16.0をmainへリリースする",
          state: "closed",
          merged: true,
          mergedAt: "2026-08-05T00:00:00Z",
        }),
        pullRequest({ number: 1, headRef: "issue-1", linkedIssueNumber: 1 }),
        pullRequest({
          number: 2,
          headRef: "issue-2",
          linkedIssueNumber: 2,
          state: "closed",
          merged: true,
          mergedAt: "2026-08-01T00:00:00Z",
        }),
        pullRequest({
          number: 4,
          headRef: "issue-4",
          linkedIssueNumber: 4,
          state: "closed",
          merged: false,
        }),
      ],
      branchStatuses: [branchStatus()],
    });

    const [repository] = flow.repositories;
    expect(repository.activeLanes.filter(isClosedLane).map((lane) => lane.branchName)).toEqual([
      "issue-4",
    ]);
    // 本番へ出たものは畳まず、v3.16.0の束の中に見える
    expect(repository.releaseGroups[0].lanes.map((lane) => lane.branchName)).toEqual(["issue-2"]);
  });
});

describe("手作業Issueの紐づけ", () => {
  const manualStepBody = [
    "## 前提条件",
    "",
    "- 先に #1461 がdevelopへマージされていること",
    "",
    "## 関連",
    "",
    "- 起点Issue #137",
    "- 対応PR #181",
  ].join("\n");

  function buildWithManualStep(overrides: Partial<BranchFlowIssueSource> = {}) {
    return build({
      issues: [
        issue({ number: 137, title: "利用規約を整理" }),
        issue({
          number: 184,
          title: "[手作業] VPS: リダイレクトを外す",
          projectStatus: "Ready",
          labels: ["71.manual-step"],
          body: manualStepBody,
          ...overrides,
        }),
      ],
      pullRequests: [
        pullRequest({
          number: 181,
          headRef: "issue-137",
          linkedIssueNumber: 137,
          state: "closed",
          merged: true,
          mergedAt: "2026-08-15T00:30:00Z",
        }),
      ],
      branchStatuses: [branchStatus()],
    });
  }

  it("本文の「## 関連」が指す起点Issueのレーンへぶら下げる", () => {
    const [repository] = buildWithManualStep().repositories;
    const [lane] = allLanes(repository);
    expect(lane.issue?.number).toBe(137);
    expect(lane.manualSteps).toEqual([
      {
        number: 184,
        title: "[手作業] VPS: リダイレクトを外す",
        state: "open",
        tracking: { waitKind: null, blocking: [], timing: "post-release" },
      },
    ]);
  });

  it("束には未完了の手作業の件数を持たせる", () => {
    const open = buildWithManualStep().repositories[0];
    expect(open.unassignedLanes[0].manualSteps).toHaveLength(1);
    // 版を決められないレーンでも紐づけ自体は効く
    const done = buildWithManualStep({ state: "closed" }).repositories[0];
    expect(done.unassignedLanes[0].manualSteps[0].state).toBe("closed");
  });

  it("手作業Issueは「ブランチもPRも見つからないIssue」に混ぜない", () => {
    const flow = build({
      issues: [
        issue({
          number: 184,
          title: "[手作業] VPS: リダイレクトを外す",
          projectStatus: "Implementation",
          labels: ["71.manual-step"],
          body: manualStepBody,
        }),
      ],
      branchStatuses: [branchStatus()],
    });
    expect(flow.repositories[0].orphanIssues).toEqual([]);
  });
});

describe("extractManualStepOrigin", () => {
  it("「## 関連」の最初の#番号を起点として読む", () => {
    const body = [
      "## 前提条件",
      "- #999 がマージ済みであること",
      "## 関連",
      "- 起点Issue #137",
      "- 対応PR #181",
    ].join("\n");
    expect(extractManualStepOrigin(body)).toBe(137);
  });

  it("見出しが無い場合は「起点」を含む行から読む", () => {
    expect(extractManualStepOrigin("起点: #1510\n\n何かの説明 #2000")).toBe(1510);
  });

  it("手掛かりが無ければnull", () => {
    expect(extractManualStepOrigin("VPSで作業する。#999 は無関係。")).toBeNull();
    expect(extractManualStepOrigin(null)).toBeNull();
  });
});

describe("本番デプロイ起動の可否（canTriggerDeploy・#2020）", () => {
  const MERGED_AT = "2026-08-15T10:00:00Z";
  const NOW = new Date("2026-08-15T10:01:00Z").getTime();

  const RELEASED = [
    pullRequest({
      number: 1573,
      title: "v3.22.0をmainへリリースする",
      baseRef: "main",
      headRef: "develop",
      kind: "release",
      linkedIssueNumber: null,
      state: "closed",
      merged: true,
      mergedAt: MERGED_AT,
    }),
  ];

  function buildDeploy(input: {
    hasDeployWorkflow?: boolean;
    deployRun?: Partial<BranchFlowDeployRun> | null;
    aheadBy?: number;
  }) {
    const deployStatuses: RepositoryDeployStatus[] | undefined =
      input.deployRun === null
        ? undefined
        : [
            {
              repositoryFullName: REPO,
              deployRun: {
                id: 1,
                status: "completed",
                conclusion: "success",
                htmlUrl: `https://github.com/${REPO}/actions/runs/1`,
                createdAt: "2026-08-15T10:00:30Z",
                event: "push",
                runAttempt: 1,
                ...input.deployRun,
              },
            },
          ];
    return build({
      pullRequests: RELEASED,
      branchStatuses: [
        branchStatus({
          developVsMain: { aheadBy: input.aheadBy ?? 0, behindBy: 0, sameContent: false, units: null },
          hasDeployWorkflow: input.hasDeployWorkflow ?? true,
        }),
      ],
      deployStatuses,
      now: NOW,
    }).repositories[0];
  }

  it("deploy.ymlがあり、デプロイが動いていなければ押せる", () => {
    expect(buildDeploy({}).canTriggerDeploy).toBe(true);
  });

  it("未リリースの変更があっても押せる（mainをそのまま出し直す操作のため）", () => {
    expect(buildDeploy({ aheadBy: 5 }).canTriggerDeploy).toBe(true);
  });

  it("deploy.ymlを持たないリポジトリでは押せない", () => {
    expect(buildDeploy({ hasDeployWorkflow: false }).canTriggerDeploy).toBe(false);
  });

  it("デプロイが動いている間は押せない（重ねて起動すると走っている実行を打ち切るため）", () => {
    const repository = buildDeploy({ deployRun: { status: "in_progress", conclusion: null } });
    expect(repository.summary.deploy?.kind).toBe("running");
    expect(repository.canTriggerDeploy).toBe(false);
  });

  it("マージ済みだが実行がまだ現れていない間も押せない", () => {
    // マージより前の実行しか無い＝今回ぶんの実行を待っている状態（`waiting`）
    const repository = buildDeploy({ deployRun: { createdAt: "2026-08-15T09:00:00Z" } });
    expect(repository.summary.deploy?.kind).toBe("waiting");
    expect(repository.canTriggerDeploy).toBe(false);
  });

  // 計画レビューの指摘1（#2020）。出し直しの実行を版の判定へそのまま流すと、すでに本番へ
  // 出ている版が「まだ出ていない」ように読める
  it("手動の出し直しは版の状態を取り消さない（manualの印を付けて渡す）", () => {
    const running = buildDeploy({
      deployRun: { status: "in_progress", conclusion: null, event: "workflow_dispatch" },
    });
    expect(running.summary.deploy).toMatchObject({ kind: "running", manual: true });

    const failed = buildDeploy({
      deployRun: { conclusion: "failure", event: "workflow_dispatch" },
    });
    expect(failed.summary.deploy).toMatchObject({ kind: "failure", manual: true });

    // mainへのpushで走った実行は従来どおり（版が本番へ出たかを表す）
    expect(buildDeploy({ deployRun: { status: "in_progress", conclusion: null } }).summary.deploy)
      .toMatchObject({ kind: "running", manual: false });
  });

  // #2134。自動再実行は同じrunのattemptを増やすだけなので、`createdAt`も`event`も初回のまま
  // 変わらない。再実行されたことを言える材料は`runAttempt`しかない
  it("自動再実行された実行にはautoRetriedの印を付ける", () => {
    const running = buildDeploy({
      deployRun: { status: "in_progress", conclusion: null, runAttempt: 2 },
    });
    expect(running.summary.deploy).toMatchObject({ kind: "running", autoRetried: true });

    const failed = buildDeploy({ deployRun: { conclusion: "failure", runAttempt: 2 } });
    expect(failed.summary.deploy).toMatchObject({ kind: "failure", autoRetried: true });

    // 初回の試行には付けない
    expect(
      buildDeploy({ deployRun: { status: "in_progress", conclusion: null } }).summary.deploy,
    ).toMatchObject({ kind: "running", autoRetried: false });
  });

  // まだ現れていない実行に試行回数は無い（印を付けると「再実行を待っている」ように読める）
  it("デプロイ待ちにはautoRetriedを付けない", () => {
    const repository = buildDeploy({
      deployRun: { createdAt: "2026-08-15T09:00:00Z", runAttempt: 2 },
    });
    expect(repository.summary.deploy).toMatchObject({ kind: "waiting", autoRetried: false });
  });

  // 出し直しの実行はマージ時刻との比較に掛けない（掛けると「デプロイ待ち」に化ける）
  it("マージより前に始まった出し直しでも「デプロイ待ち」にしない", () => {
    const repository = buildDeploy({
      deployRun: { createdAt: "2026-08-15T09:00:00Z", event: "workflow_dispatch" },
    });
    expect(repository.summary.deploy).toMatchObject({ kind: "success", manual: true });
  });

  it("デプロイに失敗した後は押せる（出し直せることが要る）", () => {
    const repository = buildDeploy({ deployRun: { conclusion: "failure" } });
    expect(repository.summary.deploy?.kind).toBe("failure");
    expect(repository.canTriggerDeploy).toBe(true);
  });

  it("デプロイ状況を取得できていなくても押せる（判定材料が無いだけで、起動は妨げない）", () => {
    expect(buildDeploy({ deployRun: null }).canTriggerDeploy).toBe(true);
  });
});

describe("リリース起動の可否（canTriggerRelease）", () => {
  const repositories = [{ fullName: REPO, private: false }];

  function buildRelease(input: {
    pullRequests?: PullRequestSummary[];
    aheadBy?: number;
    hasReleaseWorkflow?: boolean;
    /** ブランチ状況そのものが取得できていない場合 */
    branchStatusMissing?: boolean;
    sameContent?: boolean;
    units?: UnreleasedUnits | null;
    deployRun?: Partial<BranchFlowDeployRun> | null;
  }) {
    return buildBranchFlow({
      repositories,
      pullRequests: input.pullRequests ?? [],
      issues: [],
      branchStatuses: input.branchStatusMissing
        ? []
        : [
            branchStatus({
              developVsMain: {
                aheadBy: input.aheadBy ?? 3,
                behindBy: 0,
                sameContent: input.sameContent ?? false,
                units: input.units ?? null,
              },
              hasReleaseWorkflow: input.hasReleaseWorkflow ?? true,
            }),
          ],
      deployStatuses:
        input.deployRun === undefined
          ? []
          : [
              {
                repositoryFullName: REPO,
                deployRun:
                  input.deployRun === null
                    ? null
                    : {
                        id: 1,
                        status: "completed",
                        conclusion: "success",
                        htmlUrl: `https://github.com/${REPO}/actions/runs/1`,
                        createdAt: "2026-08-15T10:00:30Z",
                        event: "push",
                        runAttempt: 1,
                        ...input.deployRun,
                      },
              },
            ],
    }).repositories[0];
  }

  it("未リリースの変更があり、リリースPRもバンプPRも無ければ押せる", () => {
    expect(buildRelease({}).canTriggerRelease).toBe(true);
  });

  // #5353。本番が無いので、一括リリースの対象・未リリース件数から外す
  it("公開停止中のリポジトリは押せず、未リリースを0件として扱う", () => {
    const repository = buildBranchFlow({
      repositories: [{ fullName: "guchi-apps/solitaire", private: false }],
      pullRequests: [],
      issues: [],
      branchStatuses: [
        branchStatus({
          repositoryFullName: "guchi-apps/solitaire",
          developVsMain: { aheadBy: 3, behindBy: 0, sameContent: false, units: null },
          hasReleaseWorkflow: true,
        }),
      ],
    }).repositories[0];
    expect(repository.productionSuspension).toContain("公開停止中");
    expect(repository.canTriggerRelease).toBe(false);
    expect(repository.releaseBlockedReason).toBe("production-suspended");
    expect(repositoryUnreleasedSummary(repository).count).toBe(0);
    expect(buildRelease({}).productionSuspension).toBeNull();
    expect(repositoryUnreleasedSummary(buildRelease({})).count).toBe(3);
  });

  // #4599。本番マージから20分未満でも、時刻だけを理由に手動開始を止めない
  it("直近のリリースPRのmainマージ直後でも、未リリースの変更があれば押せる", () => {
    const mergedAt = new Date(Date.now() - 5 * 60 * 1000).toISOString();
    const repository = buildRelease({
      pullRequests: [
        pullRequest({
          number: 50,
          baseRef: "main",
          headRef: "develop",
          kind: "release",
          state: "closed",
          merged: true,
          mergedAt,
          title: "Release v1.0.0",
        }),
      ],
    });
    expect(repository.canTriggerRelease).toBe(true);
    expect(repository.releaseBlockedReason).toBeNull();
  });

  it("リリース用workflowを持たないリポジトリでは押せない（#1538）", () => {
    const repository = buildRelease({ hasReleaseWorkflow: false });
    expect(repository.canRelease).toBe(false);
    expect(repository.canTriggerRelease).toBe(false);
  });

  it("ブランチ状況を取得できていなければ押せない", () => {
    expect(buildRelease({ branchStatusMissing: true }).canTriggerRelease).toBe(false);
  });

  it("未リリースの変更が無ければ押せない", () => {
    expect(buildRelease({ aheadBy: 0 }).canTriggerRelease).toBe(false);
  });

  // #2316。バンプPRのマージコミットだけが残った状態で押すと、中身ゼロのリリースが1本走る
  it("コミットは残っていても中身の差分が無ければ押せない", () => {
    expect(buildRelease({ aheadBy: 1, sameContent: true }).canTriggerRelease).toBe(false);
  });

  // #2704。レーンの版判定とボタンの可否を同じ材料で決めるための判定
  it("isDevelopContentInMainは、出すものが無いときだけtrue（取得できていなければfalse）", () => {
    expect(isDevelopContentInMain({ aheadBy: 1, behindBy: 0, sameContent: true, units: null })).toBe(
      true,
    );
    expect(
      isDevelopContentInMain({
        aheadBy: 1,
        behindBy: 0,
        sameContent: false,
        units: { mergeCount: 0, directCount: 0, versionBumpCount: 1, mergedHeadRefs: [] },
      }),
    ).toBe(true);
    expect(
      isDevelopContentInMain({ aheadBy: 2, behindBy: 0, sameContent: false, units: null }),
    ).toBe(false);
    // ブランチ状況を取得できていない状態を「出すものは無い」と読まない
    expect(isDevelopContentInMain(null)).toBe(false);
  });

  // #2678。mainがdevelopより先行しているとtree比較（sameContent）は常にfalseになるが、
  // developの固有コミットがバンプのマージだけならunitsで判定して押せなくする
  it("mainがdevelopより先行していて中身の差分がバンプのみなら押せない", () => {
    const repository = buildRelease({
      aheadBy: 1,
      sameContent: false,
      units: { mergeCount: 0, directCount: 0, versionBumpCount: 1, mergedHeadRefs: [] },
    });
    expect(repository.canTriggerRelease).toBe(false);
  });

  // #2678。同じくmain先行でsameContentがfalseでも、バンプ以外の実質的な作業コミットが
  // 残っていれば従来どおり押せる
  it("mainがdevelopより先行していても実質的な未リリースの変更があれば押せる", () => {
    const repository = buildRelease({
      aheadBy: 2,
      sameContent: false,
      units: { mergeCount: 1, directCount: 0, versionBumpCount: 1, mergedHeadRefs: ["issue-1"] },
    });
    expect(repository.canTriggerRelease).toBe(true);
  });

  it("openなリリースPRがあれば押せない", () => {
    const repository = buildRelease({
      pullRequests: [
        releasePullRequest({ number: 183, title: "v3.8.6をmainへリリースする", state: "open" }),
      ],
    });
    expect(repository.canTriggerRelease).toBe(false);
  });

  it("openなバンプPRがあれば押せない（起こし直すと二重に走る）", () => {
    const repository = buildRelease({
      pullRequests: [
        pullRequest({
          number: 182,
          headRef: "release/v3.8.6",
          kind: "version-bump",
          linkedIssueNumber: null,
          state: "open",
        }),
      ],
    });
    expect(repository.canTriggerRelease).toBe(false);
  });

  it("本番デプロイが失敗している間は押せない（#3897）", () => {
    const repository = buildRelease({
      deployRun: { conclusion: "failure" },
    });
    expect(repository.canTriggerRelease).toBe(false);
    expect(repository.releaseBlockedReason).toBe("deploy-failed");
  });

  it("失敗中でも未リリースの変更が無ければ修正リリースを出さない", () => {
    const repository = buildRelease({ aheadBy: 0, deployRun: { conclusion: "failure" } });
    expect(repository.releaseBlockedReason).toBe("nothing-to-release");
  });

  it("手動の再デプロイが失敗した場合も新規リリースを止める", () => {
    const repository = buildRelease({
      deployRun: { conclusion: "failure", event: "workflow_dispatch" },
    });
    expect(repository.canTriggerRelease).toBe(false);
    expect(repository.releaseBlockedReason).toBe("deploy-failed");
  });

  // #2711。押せないときにボタンごと消すと、「次のリリース（本番未反映）」の束から本番へ出す
  // 手段が画面から無くなるため、理由を持たせて無効のボタンを出せるようにする
  describe("押せない理由（releaseBlockedReason）", () => {
    it("押せるときはnull", () => {
      expect(buildRelease({}).releaseBlockedReason).toBeNull();
    });

    it("ブランチ状況を取得できていなければbranches-unloaded", () => {
      expect(buildRelease({ branchStatusMissing: true }).releaseBlockedReason).toBe(
        "branches-unloaded",
      );
    });

    it("リリース用workflowを持たなければno-workflow", () => {
      expect(buildRelease({ hasReleaseWorkflow: false }).releaseBlockedReason).toBe("no-workflow");
    });

    it("openなリリースPRがあればrelease-in-progress", () => {
      const repository = buildRelease({
        pullRequests: [
          releasePullRequest({ number: 183, title: "v3.8.6をmainへリリースする", state: "open" }),
        ],
      });
      expect(repository.releaseBlockedReason).toBe("release-in-progress");
    });

    it("出すものが無ければnothing-to-release", () => {
      expect(buildRelease({ aheadBy: 0 }).releaseBlockedReason).toBe("nothing-to-release");
    });
  });
});

describe("バージョンバンプPRの扱い（#1548）", () => {
  const openBump = pullRequest({
    number: 1547,
    title: "v3.21.0をリリースする",
    headRef: "release/v3.21.0",
    kind: "version-bump",
    // バンプPR本文には今回のリリース対象issueが並ぶため、参照Issueが付く
    linkedIssueNumber: 1503,
    linkedIssueNumbers: [1503, 1527, 1528],
    state: "open",
    autoMergeEnabled: true,
    ciState: "pending",
  });

  const flow = build({
    pullRequests: [
      openBump,
      pullRequest({ number: 1545, headRef: "issue-1541", linkedIssueNumber: 1541, state: "open" }),
    ],
    issues: [issue({ number: 1541, projectStatus: "Develop PR" })],
    branchStatuses: [branchStatus({ developVsMain: { aheadBy: 16, behindBy: 0, sameContent: false, units: null } })],
  });
  const [repository] = flow.repositories;

  it("作業レーンには現れない（無関係なIssueがぶら下がるのを防ぐ）", () => {
    expect(allLanes(repository).map((lane) => lane.branchName)).not.toContain("release/v3.21.0");
  });

  it("未リリースの束が幹の一部として持つ", () => {
    expect(repository.releaseGroups[0].bumpPullRequest?.number).toBe(1547);
  });

  it("束の版はバンプPRのブランチ名から決まる", () => {
    expect(repository.releaseGroups[0].version).toBe("3.21.0");
  });

  it("リリース進行中として畳んだ行に出す", () => {
    expect(repository.summary.releaseInProgress).toBe(true);
  });

  // 畳んだ1行の「リリース中」を回してよいかの判定（#1931）。CIも判定も終わっていれば、
  // 待つのではなく人がマージする番なので回さない。
  it("CI実行中のバンプPRはリリースが自動で進んでいる扱いにする", () => {
    expect(repository.summary.releaseAutoProgressing).toBe(true);
  });

  it("CIも判定も終わったバンプPRは自動で進んでいる扱いにしない", () => {
    const done = build({
      pullRequests: [pullRequest({ ...openBump, ciState: "success" })],
      branchStatuses: [branchStatus({ developVsMain: { aheadBy: 16, behindBy: 0, sameContent: false, units: null } })],
    }).repositories[0];
    expect(done.summary.releaseAutoProgressing).toBe(false);
  });

  it("CIが落ちたバンプPRはCI失敗として拾う", () => {
    const failing = build({
      pullRequests: [pullRequest({ ...openBump, ciState: "failure" })],
      branchStatuses: [branchStatus({ developVsMain: { aheadBy: 16, behindBy: 0, sameContent: false, units: null } })],
    }).repositories[0];
    expect(failing.summary.hasCiFailure).toBe(true);
  });

  it("マージ済みのバンプPRはどこにも出さない（版の見出しが表すため）", () => {
    const merged = build({
      pullRequests: [
        pullRequest({
          number: 1547,
          headRef: "release/v3.21.0",
          kind: "version-bump",
          linkedIssueNumber: null,
          state: "closed",
          merged: true,
          mergedAt: "2026-08-15T01:00:00Z",
        }),
      ],
      branchStatuses: [branchStatus({ developVsMain: { aheadBy: 16, behindBy: 0, sameContent: false, units: null } })],
    }).repositories[0];

    expect(allLanes(merged).map((lane) => lane.branchName)).toEqual([]);
    expect(merged.releaseGroups[0].bumpPullRequest).toBeNull();
  });
});

describe("本番デプロイの状態（#1579）", () => {
  const MERGED_AT = "2026-08-15T10:00:00Z";
  const JUST_AFTER_MERGE = new Date("2026-08-15T10:01:00Z").getTime();

  /** mainへ入ったリリースPRと、その版に乗った作業レーン1本 */
  const RELEASED = [
    pullRequest({
      number: 1573,
      title: "v3.22.0をmainへリリースする",
      baseRef: "main",
      headRef: "develop",
      kind: "release",
      linkedIssueNumber: null,
      state: "closed",
      merged: true,
      mergedAt: MERGED_AT,
    }),
    pullRequest({
      number: 1570,
      headRef: "issue-1524",
      linkedIssueNumber: 1524,
      state: "closed",
      merged: true,
      mergedAt: "2026-08-15T09:00:00Z",
    }),
  ];

  function deployRun(overrides: Partial<BranchFlowDeployRun> = {}): RepositoryDeployStatus[] {
    return [
      {
        repositoryFullName: REPO,
        deployRun: {
          id: 1,
          status: "completed",
          conclusion: "success",
          htmlUrl: `https://github.com/${REPO}/actions/runs/1`,
          // 既定は「マージの後に始まった実行」
          createdAt: "2026-08-15T10:00:30Z",
          event: "push",
          runAttempt: 1,
          ...overrides,
        },
      },
    ];
  }

  function releasedGroup(deployStatuses?: RepositoryDeployStatus[], now = JUST_AFTER_MERGE) {
    const [repository] = build({
      pullRequests: RELEASED,
      branchStatuses: [branchStatus()],
      deployStatuses,
      now,
    }).repositories;
    return repository;
  }

  it("マージ後に始まった実行が終わっていなければ「実行中」", () => {
    const repository = releasedGroup(deployRun({ status: "in_progress", conclusion: null }));
    expect(repository.releaseGroups[0].deploy).toEqual({
      kind: "running",
      manual: false,
      autoRetried: false,
      htmlUrl: `https://github.com/${REPO}/actions/runs/1`,
      // 内訳（ジョブ単位の進み具合）を開くための鍵（#2777）
      runId: 1,
    });
    // 畳んだ1行にも同じ状態を出す
    expect(repository.summary.deploy?.kind).toBe("running");
  });

  it("成功していれば「成功」（ここで初めて本番反映と言ってよい）", () => {
    expect(releasedGroup(deployRun()).releaseGroups[0].deploy?.kind).toBe("success");
  });

  it("失敗・キャンセルは「失敗」（mainには入ったが本番には出ていない）", () => {
    expect(releasedGroup(deployRun({ conclusion: "failure" })).releaseGroups[0].deploy?.kind).toBe(
      "failure",
    );
    expect(releasedGroup(deployRun({ conclusion: "cancelled" })).releaseGroups[0].deploy?.kind).toBe(
      "failure",
    );
  });

  it("最新の実行がマージより古ければ「デプロイ待ち」（実行がまだ現れていない）", () => {
    const repository = releasedGroup(deployRun({ createdAt: "2026-08-14T00:00:00Z" }));
    expect(repository.releaseGroups[0].deploy).toEqual({
      kind: "waiting",
      htmlUrl: null,
      // 実行がまだ現れていないので、開ける内訳も無い（#2777）
      runId: null,
      manual: false,
      autoRetried: false,
    });
  });

  it("待っても実行が現れないまま15分を過ぎたら、状態を出すのをやめる", () => {
    // mainへのpushでデプロイしないリポジトリで、永久に「待ち」と言い続けないため
    const repository = releasedGroup(
      deployRun({ createdAt: "2026-08-14T00:00:00Z" }),
      new Date("2026-08-15T10:16:00Z").getTime(),
    );
    expect(repository.releaseGroups[0].deploy).toBeNull();
  });

  it("実行を取得できていなければ状態を出さない（従来どおりの表示に戻す）", () => {
    const repository = releasedGroup(undefined);
    expect(repository.releaseGroups[0].deploy).toBeNull();
    expect(repository.summary.deploy).toBeNull();
  });

  it("状態が乗るのはいちばん新しい版の束だけ（前の版のデプロイ結果は分からない）", () => {
    const [repository] = build({
      pullRequests: [
        ...RELEASED,
        pullRequest({
          number: 1400,
          title: "v3.21.0をmainへリリースする",
          baseRef: "main",
          headRef: "develop",
          kind: "release",
          linkedIssueNumber: null,
          state: "closed",
          merged: true,
          mergedAt: "2026-08-10T00:00:00Z",
        }),
        pullRequest({
          number: 1390,
          headRef: "issue-1380",
          linkedIssueNumber: 1380,
          state: "closed",
          merged: true,
          mergedAt: "2026-08-09T00:00:00Z",
        }),
      ],
      branchStatuses: [branchStatus()],
      deployStatuses: deployRun({ status: "in_progress", conclusion: null }),
      now: JUST_AFTER_MERGE,
    }).repositories;

    const [latest, previous] = repository.releaseGroups;
    expect(latest.version).toBe("3.22.0");
    expect(latest.deploy?.kind).toBe("running");
    expect(previous.version).toBe("3.21.0");
    expect(previous.deploy).toBeNull();
  });

  it("直近のリリースのマージ時刻をリポジトリごとに取り出せる（ポーリングの要否判定に使う）", () => {
    const merged = latestReleaseMergedAtByRepository([
      ...RELEASED,
      pullRequest({
        number: 1400,
        title: "v3.21.0をmainへリリースする",
        baseRef: "main",
        headRef: "develop",
        kind: "release",
        linkedIssueNumber: null,
        state: "closed",
        merged: true,
        mergedAt: "2026-08-10T00:00:00Z",
      }),
      // openなリリースPRはまだmainへ入っていないので数えない
      pullRequest({
        number: 1600,
        baseRef: "main",
        headRef: "develop",
        kind: "release",
        linkedIssueNumber: null,
        state: "open",
      }),
    ]);

    expect(merged.get(REPO)).toBe(MERGED_AT);
  });

  it("まだmainへ入っていない束には状態を出さない", () => {
    const [repository] = build({
      pullRequests: [
        pullRequest({
          number: 1600,
          title: "v3.23.0をmainへリリースする",
          baseRef: "main",
          headRef: "develop",
          kind: "release",
          linkedIssueNumber: null,
          state: "open",
        }),
      ],
      branchStatuses: [branchStatus({ developVsMain: { aheadBy: 3, behindBy: 0, sameContent: false, units: null } })],
      deployStatuses: deployRun(),
      now: JUST_AFTER_MERGE,
    }).repositories;

    expect(repository.releaseGroups[0].mergedAt).toBeNull();
    expect(repository.releaseGroups[0].deploy).toBeNull();
  });
});

describe("サマリー行の集計", () => {
  it("通常PRのCI失敗は工程の集計に入らない", () => {
    const flow = build({
      pullRequests: [
        pullRequest({ number: 1, headRef: "issue-1", linkedIssueNumber: 1, ciState: "failure" }),
        pullRequest({
          number: 2,
          headRef: "issue-2",
          linkedIssueNumber: 2,
          linkedIssueCheckUser: true,
          linkedIssueCheckReason: "merge",
        }),
      ],
      branchStatuses: [branchStatus()],
    });

    expect(flow.repositories[0].summary).toEqual({
      // 通常PRのCI失敗は本番リリース工程の集計に入らない（#4540）
      pullRequestHealth: { counts: EMPTY_HEALTH_COUNTS, humanCount: 0, failingHumanCount: 0, autoCount: 0 },
      activeLaneCount: 2,
      hasCiFailure: true,
      openManualStepCount: 0,
      startedIssueCount: 0,
      readyIssueCount: 0,
      releaseInProgress: false,
      releaseAutoProgressing: false,
      releaseMergeTarget: null,
      releaseVerification: null,
      releaseStages: [],
      releaseJourney: null,
      deploy: null,
    });
  });

  it("バンプPR・リリースPRだけを数え、通常PR・マージ済みPRで水増ししない（#4015・#4540）", () => {
    const flow = build({
      pullRequests: [
        pullRequest({ id: `${REPO}#1`, number: 1, headRef: "issue-1", linkedIssueNumber: 1, mergeable: false }),
        pullRequest({
          id: `${REPO}#2`,
          number: 2,
          headRef: "release/v1.0.1",
          kind: "version-bump",
          linkedIssueNumber: null,
          ciState: "failure",
        }),
        pullRequest({
          id: `${REPO}#3`,
          number: 3,
          baseRef: "main",
          headRef: "develop",
          kind: "release",
          linkedIssueNumber: null,
          ciState: "failure",
        }),
        pullRequest({
          id: `${REPO}#4`,
          number: 4,
          headRef: "issue-4",
          linkedIssueNumber: 4,
          state: "closed",
          merged: true,
          mergedAt: "2026-08-01T00:00:00Z",
          ciState: "failure",
        }),
      ],
      branchStatuses: [branchStatus()],
    });

    const { pullRequestHealth } = flow.repositories[0].summary;
    // 通常PR（#1）のコンフリクトは数えず、バンプPR・リリースPRの失敗だけを数える（#4540）
    expect(pullRequestHealth.counts["ci-failed"]).toBe(2);
    expect(pullRequestHealth.counts.conflict).toBe(0);
    expect(pullRequestHealth.humanCount).toBe(2);
  });

  it("未完了の手作業を数える。同じIssueが複数レーンにあっても1件（#1586）", () => {
    const manualStepBody = ["## 関連", "", "- 起点Issue #137"].join("\n");
    const flow = build({
      issues: [
        issue({ number: 137, title: "利用規約を整理" }),
        issue({
          number: 184,
          title: "[手作業] VPS: リダイレクトを外す",
          projectStatus: "Ready",
          labels: ["71.manual-step"],
          body: manualStepBody,
        }),
        issue({
          number: 185,
          title: "[手作業] VPS: 旧設定を消す",
          projectStatus: "Ready",
          state: "closed",
          labels: ["71.manual-step"],
          body: manualStepBody,
        }),
      ],
      // 同じIssueを2本のブランチで扱っている＝手作業も2レーンにぶら下がる
      pullRequests: [
        pullRequest({ number: 181, headRef: "issue-137", linkedIssueNumber: 137 }),
        pullRequest({ number: 182, headRef: "fix/137-followup", linkedIssueNumber: 137 }),
      ],
      branchStatuses: [branchStatus()],
    });

    // openの#184だけを、レーンの本数によらず1件として数える
    expect(flow.repositories[0].summary.openManualStepCount).toBe(1);
  });

  it("マージ済みのPRのCI失敗は数えない（もう手を動かす対象ではない）", () => {
    const flow = build({
      pullRequests: [
        pullRequest({
          number: 1,
          headRef: "issue-1",
          linkedIssueNumber: 1,
          state: "closed",
          merged: true,
          mergedAt: "2026-08-01T00:00:00Z",
          ciState: "failure",
        }),
      ],
      branchStatuses: [branchStatus()],
    });
    expect(flow.repositories[0].summary.hasCiFailure).toBe(false);
  });
});

/**
 * リリースが自動で進んでいるのか、人が押す番なのかの判定（#2038）。
 * 畳んだ1行が紫の「リリース中」を出すか、琥珀の「mainへマージ待ち」を出すかがここで決まる。
 */
describe("リリースのマージ待ち（releaseMergeTarget）", () => {
  /** `claude-review-develop.yml`のレビューが走っている最中（#2326） */
  const pendingJudgement: PullRequestSummary["mergeJudgement"] = {
    state: "pending",
    step: "claude-review",
    runUrl: null,
    aiReview: { state: "pending", runUrl: null },
  };

  function summaryOf(pullRequests: PullRequestSummary[]) {
    return build({
      pullRequests,
      branchStatuses: [branchStatus({ developVsMain: { aheadBy: 3, behindBy: 0, sameContent: false, units: null } })],
    }).repositories[0].summary;
  }

  const releasePullRequest = (overrides: Partial<PullRequestSummary> = {}) =>
    pullRequest({
      number: 1600,
      title: "v3.23.0をmainへリリースする",
      headRef: "develop",
      baseRef: "main",
      kind: "release",
      linkedIssueNumber: null,
      state: "open",
      ...overrides,
    });

  const bumpPullRequest = (overrides: Partial<PullRequestSummary> = {}) =>
    pullRequest({
      number: 1599,
      title: "v3.23.0をリリースする",
      headRef: "release/v3.23.0",
      kind: "version-bump",
      linkedIssueNumber: null,
      state: "open",
      autoMergeEnabled: true,
      ...overrides,
    });

  it("CIが終わったリリースPRはmainへのマージ待ち", () => {
    expect(summaryOf([releasePullRequest({ ciState: "success" })]).releaseMergeTarget).toBe("main");
  });

  /**
   * #554相当（#4390）: CI成功・競合なし・判定済みでも、リリース候補の全体レビューが実行中なら
   * 「mainへマージ待ち」にせず、自動で進んでいる扱いにする。検証が揃ったら初めてマージ待ちになる
   */
  it("リリース候補の全体レビュー実行中はmainへのマージ待ちにせず、揃ったら待ちへ移る（#4390）", () => {
    const candidate = (releaseChecks: PullRequestSummary["releaseChecks"]) =>
      releasePullRequest({ headRef: "release-main/v3.23.0", ciState: "success", releaseChecks });
    const verifying = summaryOf([
      candidate({
        aiReview: "running",
        integration: "not_applicable",
        enforced: false,
        started: { aiReview: true, integration: false, mac: false },
      }),
    ]);
    expect(verifying.releaseMergeTarget).toBeNull();
    expect(verifying.releaseAutoProgressing).toBe(true);
    expect(verifying.releaseVerification?.progress?.label).toBe("リリース検証中");

    const failed = summaryOf([candidate({ aiReview: "failed", integration: "passed", enforced: false })]);
    expect(failed.releaseMergeTarget).toBeNull();
    expect(failed.releaseVerification?.problem?.label).toBe("検証失敗");

    // 候補なのに検証の状態を取れていない（未取得）ものもマージ待ちにしない
    expect(summaryOf([candidate(undefined)]).releaseMergeTarget).toBeNull();

    const settled = summaryOf([candidate({ aiReview: "passed", integration: "not_applicable", enforced: false })]);
    expect(settled.releaseMergeTarget).toBe("main");
    expect(settled.releaseAutoProgressing).toBe(false);
  });

  it("CI実行中は待ちにしない（まだマージできない操作を促さない）", () => {
    expect(summaryOf([releasePullRequest({ ciState: "pending" })]).releaseMergeTarget).toBeNull();
  });

  /**
   * CI通過後にClaudeのレビューが走っている窓（#2326）。判定のcheck-runはCI状態の集約から
   * 外してある（#1799）ため`ciState`は`success`のままで、CIだけを基準にすると琥珀の
   * 「mainへマージ待ち」が出ていた。そのあいだ画面のマージボタンは「判定中」で無効（#1968）。
   */
  it("自動マージ可否の判定中は待ちにせず、リリースは自動で進んでいる扱いにする（#2326）", () => {
    const summary = summaryOf([
      releasePullRequest({ ciState: "success", mergeJudgement: pendingJudgement }),
    ]);
    expect(summary.releaseMergeTarget).toBeNull();
    expect(summary.releaseAutoProgressing).toBe(true);
  });

  it("判定が終わっていれば（settled）従来どおりmainへのマージ待ち（#2326）", () => {
    const summary = summaryOf([
      releasePullRequest({
        ciState: "success",
        mergeJudgement: { state: "settled", step: null, runUrl: null, aiReview: AI_REVIEW_NONE },
      }),
    ]);
    expect(summary.releaseMergeTarget).toBe("main");
    expect(summary.releaseAutoProgressing).toBe(false);
  });

  // 判定のcheck-runを1件も持たないリポジトリ（ワークフロー未配布・起動前）を締め出さない
  it("判定のcheck-runが無い（unknown）ときは待ちのまま残す（#2326）", () => {
    expect(summaryOf([releasePullRequest({ ciState: "success" })]).releaseMergeTarget).toBe("main");
  });

  it("Auto-mergeが効かないバンプPRも、判定中は待ちにしない（#2326）", () => {
    const summary = summaryOf([
      bumpPullRequest({
        autoMergeEnabled: false,
        ciState: "success",
        mergeJudgement: pendingJudgement,
      }),
    ]);
    expect(summary.releaseMergeTarget).toBeNull();
    expect(summary.releaseAutoProgressing).toBe(true);
  });

  // 赤の「CI失敗」と琥珀の「マージ待ち」が同じ行に並ぶと、直すのかマージするのかを取り違える（#1059）
  it("CIが落ちているあいだは待ちにしない（CI失敗のバッジに任せる）", () => {
    const summary = summaryOf([releasePullRequest({ ciState: "failure" })]);
    expect(summary.releaseMergeTarget).toBeNull();
    expect(summary.hasCiFailure).toBe(true);
  });

  // CI状態が取れないだけで、待っているものが画面から消える方が困る
  it("CI状態が分からない（unknown）ときは待ちのまま残す", () => {
    expect(summaryOf([releasePullRequest({ ciState: "unknown" })]).releaseMergeTarget).toBe("main");
  });

  it("Auto-mergeが効いているバンプPRは待ちにしない（放っておけばdevelopへ入る）", () => {
    expect(summaryOf([bumpPullRequest({ ciState: "success" })]).releaseMergeTarget).toBeNull();
  });

  it("Auto-mergeが効かず滞留しているバンプPRはdevelopへのマージ待ち", () => {
    const summary = summaryOf([bumpPullRequest({ autoMergeEnabled: false, ciState: "success" })]);
    expect(summary.releaseMergeTarget).toBe("develop");
  });

  it("リリースPRとバンプPRが両方あればmainを優先する（先に押すのはmain側）", () => {
    const summary = summaryOf([
      releasePullRequest({ ciState: "success" }),
      bumpPullRequest({ autoMergeEnabled: false, ciState: "success" }),
    ]);
    expect(summary.releaseMergeTarget).toBe("main");
  });

  it("リリースが動いていなければnull", () => {
    expect(summaryOf([]).releaseMergeTarget).toBeNull();
  });

  /**
   * #5455: 新方式の候補（`release-rc/<番号>`）は公開承認の後にシステムがmainへマージする。作成直後（CIが未登録・
   * 候補の記録がまだPRに紐づかない）にCIだけで「main」を立てると、畳んだ行に琥珀の「承認: 公開手順を確認」が出ていた
   */
  describe("新方式の候補は工程の担当が人のときだけ待ちにする（#5455）", () => {
    const rcFacts = (overrides: Partial<NonNullable<NonNullable<PullRequestSummary["releaseChecks"]>["rc"]>> = {}) => ({
      sequence: 72,
      phase: "review",
      pendingRevision: null,
      approval: null,
      finalization: null,
      productionStopLabel: null,
      predecessor: null,
      updatedAt: "2026-11-15T11:55:00.000Z",
      ...overrides,
    });
    const rcCandidate = (overrides: Partial<PullRequestSummary> = {}) =>
      releasePullRequest({ headRef: "release-rc/72", title: "RC-72", ...overrides });
    const passed = {
      aiReview: "passed" as const,
      integration: "passed" as const,
      enforced: true,
      started: { aiReview: false, integration: false, mac: false },
      integrationSetupGap: null,
    };

    it("作成直後（CIが未登録・候補の記録がまだPRに紐づかない）は待ちにしない", () => {
      const summary = summaryOf([rcCandidate({ ciState: "unknown", releaseChecks: { ...passed, rc: null } })]);
      expect(summary.releaseMergeTarget).toBeNull();
    });

    it("候補の記録を読めない（取得不能）ときも待ちにしない", () => {
      const summary = summaryOf([
        rcCandidate({ ciState: "success", releaseChecks: { ...passed, rc: null, unavailableParts: ["rc"] } }),
      ]);
      expect(summary.releaseMergeTarget).toBeNull();
    });

    it("検証が揃って公開承認を待つ候補は従来どおり待ち（人の番）", () => {
      const summary = summaryOf([
        rcCandidate({ ciState: "success", releaseChecks: { ...passed, rc: rcFacts({ phase: "awaiting_approval" }) } }),
      ]);
      expect(summary.releaseJourney?.owner).toBe("user");
      expect(summary.releaseMergeTarget).toBe("main");
    });
  });
});

describe("mainマージ後の工程の版（#5788）", () => {
  const mergedAt = "2026-08-15T10:00:00Z";
  const summaryOf = (title: string, headRef: string) =>
    build({
      pullRequests: [releasePullRequest({ number: 1600, title, headRef, state: "closed", merged: true, mergedAt })],
      // 直前に公開した版。RCのマージ直後はまだ前の版のまま
      branchStatuses: [
        {
          repositoryFullName: REPO,
          checkedBranches: ["main", "develop"],
          existingBranches: ["main", "develop"],
          developVsMain: null,
          hasReleaseWorkflow: true,
          hasDeployWorkflow: true,
          releasedVersion: "1.0.0",
        },
      ],
      deployStatuses: [
        {
          repositoryFullName: REPO,
          deployRun: {
            id: 1,
            status: "in_progress",
            conclusion: null,
            htmlUrl: `https://github.com/${REPO}/actions/runs/1`,
            createdAt: mergedAt,
            event: "push",
            runAttempt: 1,
          },
        },
      ],
      now: new Date("2026-08-15T10:01:00Z").getTime(),
    }).repositories[0].summary.releaseJourney;

  it("記録が無ければ、マージしたリリースPRのタイトルの版を使う", () => {
    expect(summaryOf("v1.1.0をmainへリリースする", "release-main/v1.1.0")?.version).toBe("1.1.0");
  });

  it("承認待ちのままマージ済みのRC（記録を引けない）は、前の版で補わない", () => {
    expect(summaryOf("リリース候補 RC-102", "release-rc/102")?.version).toBeNull();
  });
});

describe("着手中のIssue（startedIssues。#2386）", () => {
  it("計画検討中・実装中のopen Issueを集め、件数をサマリーへ出す", () => {
    const flow = build({
      issues: [
        issue({ number: 10, title: "実装中のもの", projectStatus: "Implementation" }),
        issue({ number: 11, title: "計画検討中のもの", projectStatus: "Planning" }),
      ],
      branchStatuses: [branchStatus()],
    });

    const [repository] = flow.repositories;
    expect(repository.startedIssues.map((started) => started.number)).toEqual([11, 10]);
    expect(repository.startedIssues[0]).toMatchObject({
      number: 11,
      title: "計画検討中のもの",
      progress: "planning",
      priority: null,
    });
    expect(repository.summary.startedIssueCount).toBe(2);
  });

  /** #2386: 未着手（Ready）はバックログ全体なので、押した件数を見るこの数字には入れない */
  it("未着手・developへマージ以降・クローズ済み・手作業Issueは着手中に入れない", () => {
    const flow = build({
      issues: [
        issue({ number: 20, projectStatus: "Ready" }),
        issue({ number: 21, projectStatus: "Develop" }),
        issue({ number: 22, projectStatus: "Implementation", state: "closed" }),
        issue({ number: 23, projectStatus: "Implementation", labels: ["71.manual-step"] }),
      ],
      branchStatuses: [branchStatus()],
    });

    expect(flow.repositories[0].startedIssues).toEqual([]);
    expect(flow.repositories[0].summary.startedIssueCount).toBe(0);
  });

  /** 「進行中」（レーンの本数）と足して総数になるよう、ブランチが上がったものは外す */
  it("すでにレーンとして出ているIssueは、着手中へ重ねて出さない", () => {
    const flow = build({
      issues: [issue({ number: 30, projectStatus: "Implementation" })],
      pullRequests: [pullRequest({ number: 1, headRef: "issue-30", linkedIssueNumber: 30 })],
      branchStatuses: [branchStatus()],
    });

    expect(allLanes(flow.repositories[0])).toHaveLength(1);
    expect(flow.repositories[0].startedIssues).toEqual([]);
    expect(flow.repositories[0].summary.startedIssueCount).toBe(0);
  });

  /**
   * #2386: 除外に使うのはレーンの対応Issueだけ。`relatedIssues`はPRのタイトル・本文の`#番号`を
   * そのまま拾ったもので単なる言及も混ざるため、そこまで除くと走っているIssueが件数から消える。
   */
  it("他のPRの本文で言及されているだけのIssueは、着手中から落とさない", () => {
    const flow = build({
      issues: [
        issue({ number: 31, projectStatus: "Implementation" }),
        issue({ number: 32, projectStatus: "Implementation" }),
      ],
      pullRequests: [
        pullRequest({
          number: 1,
          headRef: "issue-31",
          linkedIssueNumber: 31,
          linkedIssueNumbers: [31, 32],
        }),
      ],
      branchStatuses: [branchStatus()],
    });

    const [repository] = flow.repositories;
    // #32はレーンの「関連」としても出るが、走っている本数からは落とさない
    expect(allLanes(repository)[0].relatedIssues.map((item) => item.number)).toEqual([32]);
    expect(repository.startedIssues.map((item) => item.number)).toEqual([32]);
    expect(repository.summary.startedIssueCount).toBe(1);
  });

  it("計画検討中 → 優先度の高い順 → 番号の新しい順で並べる", () => {
    const flow = build({
      issues: [
        issue({ number: 40, projectStatus: "Implementation" }),
        issue({ number: 41, projectStatus: "Implementation", labels: ["89.Priority: Low"] }),
        issue({ number: 42, projectStatus: "Implementation", labels: ["80.Priority: High"] }),
        issue({ number: 43, projectStatus: "Implementation" }),
        issue({ number: 44, projectStatus: "Planning" }),
      ],
      branchStatuses: [branchStatus()],
    });

    expect(flow.repositories[0].startedIssues.map((started) => started.number)).toEqual([
      44, 42, 43, 40, 41,
    ]);
    expect(flow.repositories[0].startedIssues[1].priority).toBe("high");
    expect(flow.repositories[0].startedIssues.at(-1)?.priority).toBe("low");
  });
});

describe("未着手のIssueの件数（readyIssueCount。#3163）", () => {
  function readyCount(issues: BranchFlowIssueSource[]): number {
    return build({ issues, branchStatuses: [branchStatus()] }).repositories[0].summary
      .readyIssueCount;
  }

  it("Readyのopen Issueを数え、着手中の件数とは分ける", () => {
    const flow = build({
      issues: [
        issue({ number: 1, projectStatus: "Ready" }),
        issue({ number: 2, projectStatus: "Ready" }),
        issue({ number: 3, projectStatus: "Implementation" }),
      ],
      branchStatuses: [branchStatus()],
    });

    expect(flow.repositories[0].summary.readyIssueCount).toBe(2);
    expect(flow.repositories[0].summary.startedIssueCount).toBe(1);
  });

  it("保留の`00.check-user`が付いたIssueも数える", () => {
    expect(
      readyCount([issue({ number: 1, projectStatus: "Ready", labels: ["00.check-user"] })]),
    ).toBe(1);
  });

  it("Ready以外・クローズ済み・手作業・質問・レビューIssueは数えない", () => {
    expect(
      readyCount([
        issue({ number: 1, projectStatus: "Develop" }),
        issue({ number: 2, projectStatus: "Ready", state: "closed" }),
        issue({ number: 3, projectStatus: "Ready", labels: ["71.manual-step"] }),
        issue({ number: 4, projectStatus: "Ready", title: "[質問] これは何ですか" }),
        issue({ number: 5, projectStatus: "Ready", title: "[レビュー] 全体" }),
      ]),
    ).toBe(0);
  });

  /** #3651: Issueとして登録済みなら、Projectへ未登録でも未着手として数える */
  it("Project Statusが無いIssueも数える", () => {
    expect(readyCount([issue({ number: 1, projectStatus: null })])).toBe(1);
  });

  /** 押した直後はStatusがReadyのまま。数えると押したのに未着手が減らない（#1347） */
  it("DeskMiniへ積んだ直後（dispatchPendingAt）のIssueは数えない", () => {
    expect(
      readyCount([
        issue({ number: 1, projectStatus: "Ready", dispatchPendingAt: "2026-09-20T00:00:00Z" }),
      ]),
    ).toBe(0);
  });

  it("すでにレーンとして出ているIssueは数えない", () => {
    const flow = build({
      issues: [issue({ number: 30, projectStatus: "Ready" })],
      pullRequests: [pullRequest({ number: 1, headRef: "issue-30", linkedIssueNumber: 30 })],
      branchStatuses: [branchStatus()],
    });

    expect(flow.repositories[0].summary.readyIssueCount).toBe(0);
  });
});

// #1750: ブランチ画面はリポジトリ絞り込みを適用せず、選択中を先頭へ寄せて展開する
describe("orderRepositoriesBySelection", () => {
  const repositories = [
    { fullName: "owner/a" },
    { fullName: "owner/b" },
    { fullName: "owner/c" },
  ];

  it("選択中のリポジトリを先頭へ寄せ、どちらのグループも元の並びを保つ", () => {
    expect(orderRepositoriesBySelection(repositories, ["owner/c", "owner/b"])).toEqual([
      { fullName: "owner/b" },
      { fullName: "owner/c" },
      { fullName: "owner/a" },
    ]);
  });

  it("選択が無ければ並びは変わらない", () => {
    expect(orderRepositoriesBySelection(repositories, [])).toEqual(repositories);
  });

  it("選択されていても一覧に無いリポジトリは足さない（＝件数は増えない）", () => {
    expect(orderRepositoriesBySelection(repositories, ["owner/unknown"])).toEqual(repositories);
  });
});

describe("未リリースの件数（unreleasedSummary・#2333）", () => {
  const comparison = (overrides: Partial<BranchComparison> = {}): BranchComparison => ({
    aheadBy: 5,
    behindBy: 0,
    sameContent: false,
    units: null,
    ...overrides,
  });

  it("マージコミット単位の件数を出し、バージョンバンプは別枠にする", () => {
    const summary = unreleasedSummary(
      comparison({ units: { mergeCount: 2, directCount: 0, versionBumpCount: 1, mergedHeadRefs: [] } }),
    );

    expect(summary).toEqual({ count: 2, unit: "件", versionBumpCount: 1 });
    expect(formatUnreleasedSummary(summary)).toBe("2件（+バージョンバンプ1件）");
  });

  it("マージを経ないコミットも1件として数える", () => {
    const summary = unreleasedSummary(
      comparison({ aheadBy: 3, units: { mergeCount: 1, directCount: 2, versionBumpCount: 0, mergedHeadRefs: [] } }),
    );

    expect(formatUnreleasedSummary(summary)).toBe("3件");
  });

  // #2316時点では「sameContentがfalseなのにバンプのマージしか残っていない」を想定外として
  // 安全側に倒し、バンプの件数を本体で数えていた。#2678で、これはmainがdevelopより先行して
  // いるだけの正常な状態（tree比較が常に不一致になる）と判明したため、今は0件（未リリース
  // の表示なし）として扱う。
  it("mainが先行していてバージョンバンプのマージだけが残っているときは0件", () => {
    const summary = unreleasedSummary(
      comparison({ aheadBy: 1, units: { mergeCount: 0, directCount: 0, versionBumpCount: 1, mergedHeadRefs: [] } }),
    );

    expect(summary.count).toBe(0);
    expect(formatUnreleasedSummary(summary)).toBe("");
  });

  // コミット一覧を取れなかったときは、数え落とした件数ではなくコミット数を出す
  it("内訳が無ければ従来どおりコミット数を出す", () => {
    const summary = unreleasedSummary(comparison({ aheadBy: 12 }));

    expect(summary).toEqual({ count: 12, unit: "コミット", versionBumpCount: 0 });
    expect(formatUnreleasedSummary(summary)).toBe("12コミット");
  });

  // #2316の判定はそのまま効かせる（中身が同じなら出すものは無い）
  it("mainとdevelopの中身が同じなら0", () => {
    const summary = unreleasedSummary(
      comparison({
        aheadBy: 1,
        sameContent: true,
        units: { mergeCount: 0, directCount: 0, versionBumpCount: 1, mergedHeadRefs: [] },
      }),
    );

    expect(summary.count).toBe(0);
    expect(formatUnreleasedSummary(summary)).toBe("");
  });

  it("比較が取れていなければ0", () => {
    expect(unreleasedSummary(null).count).toBe(0);
  });
});

// #3468。mainにある版＝Xcodeで実機に入れた版、と運用で定義したリポジトリ
describe("buildBranchFlow deviceBuild", () => {
  const IOS = "guchi-apps/aide-ios";
  const mainHead = { oid: "3f2a1c9aaaa", committedAt: "2026-09-23T12:14:00Z" };
  const unreleasedComparison = { aheadBy: 2, behindBy: 0, sameContent: false, units: null };

  function buildIos(status: Partial<RepositoryBranchStatus>) {
    return buildBranchFlow({
      repositories: [{ fullName: IOS, private: true }],
      pullRequests: [],
      issues: [],
      branchStatuses: [branchStatus({ repositoryFullName: IOS, ...status })],
    }).repositories[0];
  }

  it("表に載ったリポジトリはmainの先頭を実機に入っている版として出す", () => {
    const repository = buildIos({
      mainHead,
      developHeadOid: "a81b0e2bbbb",
      developVsMain: unreleasedComparison,
    });

    expect(repository.deviceBuild).toEqual({
      pendingLabel: "実機未反映",
      reflectedLabel: "実機反映（Xcode）",
      command: "cd ~/Projects/AIDEios &&\ngit switch develop &&\ngit pull --ff-only origin develop &&\nsecurity unlock-keychain ~/Library/Keychains/login.keychain-db &&\nscripts/xcode-release.sh",
      installed: mainHead,
      buildTargetOid: "a81b0e2bbbb",
    });
  });

  it("未反映の変更が無ければビルド対象を出さない", () => {
    const repository = buildIos({
      mainHead,
      developHeadOid: "3f2a1c9aaaa",
      developVsMain: { aheadBy: 0, behindBy: 0, sameContent: true, units: null },
    });

    expect(repository.deviceBuild?.buildTargetOid).toBeNull();
    expect(repository.deviceBuild?.installed).toEqual(mainHead);
  });

  it("ブランチ状況が取れていなければ実機の版はnull", () => {
    const repository = buildBranchFlow({
      repositories: [{ fullName: IOS, private: true }],
      pullRequests: [],
      issues: [],
      branchStatuses: [],
    }).repositories[0];

    expect(repository.deviceBuild?.installed).toBeNull();
    expect(repository.deviceBuild?.buildTargetOid).toBeNull();
  });

  it("表に無いリポジトリはnull", () => {
    expect(build({ branchStatuses: [branchStatus({ mainHead })] }).repositories[0].deviceBuild).toBeNull();
  });
});

describe("リリースPR凍結後の変更の有無（hasChangesAfterReleaseFreeze。#3601）", () => {
  function unreleasedGroup(
    mergedAts: string[],
    releaseHeadRef = "release-main/v3.8.6",
    bumpCreatedAt?: string,
  ) {
    const flow = build({
      pullRequests: [
        // 過去にmainへ出た版があって初めて、その後の作業が「未リリース」に振り分けられる
        releasePullRequest({
          number: 178,
          title: "v3.8.5をmainへリリースする",
          state: "closed",
          merged: true,
          createdAt: "2026-08-10T00:00:00Z",
          mergedAt: "2026-08-10T01:00:00Z",
        }),
        releasePullRequest({
          number: 183,
          title: "v3.8.6をmainへリリースする",
          state: "open",
          headRef: releaseHeadRef,
          createdAt: "2026-08-15T02:00:00Z",
        }),
        ...(bumpCreatedAt
          ? [
              pullRequest({
                number: 182,
                headRef: "release/v3.8.6",
                kind: "version-bump",
                linkedIssueNumber: null,
                state: "closed",
                merged: true,
                createdAt: bumpCreatedAt,
                mergedAt: "2026-08-15T01:30:00Z",
              }),
            ]
          : []),
        ...mergedAts.map((mergedAt, index) =>
          pullRequest({
            number: 200 + index,
            headRef: `issue-${200 + index}`,
            linkedIssueNumber: 200 + index,
            state: "closed",
            merged: true,
            mergedAt,
          }),
        ),
      ],
    });
    return flow.repositories[0].releaseGroups[0];
  }

  it("凍結（リリースPR作成）より後にマージされた作業があればtrue", () => {
    expect(hasChangesAfterReleaseFreeze(unreleasedGroup(["2026-08-15T03:00:00Z"]))).toBe(true);
  });

  it("作業が凍結より前にマージされたものだけならfalse（リリースPRに乗っている）", () => {
    expect(hasChangesAfterReleaseFreeze(unreleasedGroup(["2026-08-15T01:00:00Z"]))).toBe(false);
  });

  it("バンプPR作成〜リリースPR作成の間にマージされた作業もtrue（凍結点はバンプPR側）", () => {
    expect(
      hasChangesAfterReleaseFreeze(
        unreleasedGroup(["2026-08-15T01:45:00Z"], "release-main/v3.8.6", "2026-08-15T01:00:00Z"),
      ),
    ).toBe(true);
  });

  it("作業が1本も無ければfalse", () => {
    expect(hasChangesAfterReleaseFreeze(unreleasedGroup([]))).toBe(false);
  });

  it("head=developの旧世代リリースPRではfalse", () => {
    expect(hasChangesAfterReleaseFreeze(unreleasedGroup(["2026-08-15T03:00:00Z"], "develop"))).toBe(false);
  });

  it("splitLanesByReleaseFreeze: 凍結後のレーンだけをafterFreezeへ分ける（#3664）", () => {
    const { afterFreeze, included } = splitLanesByReleaseFreeze(
      unreleasedGroup(["2026-08-15T01:00:00Z", "2026-08-15T03:00:00Z"]),
    );
    expect(afterFreeze.map((lane) => lane.branchName)).toEqual(["issue-201"]);
    expect(included.map((lane) => lane.branchName)).toEqual(["issue-200"]);
  });

  it("splitLanesByReleaseFreeze: head=developの旧世代リリースPRでは分けない", () => {
    const { afterFreeze, included } = splitLanesByReleaseFreeze(
      unreleasedGroup(["2026-08-15T03:00:00Z"], "develop"),
    );
    expect(afterFreeze).toEqual([]);
    expect(included).toHaveLength(1);
  });

  it("splitLanesByReleaseCandidate: 候補ありは凍結後をwaitingへ、候補なしは全てwaitingへ（#4787）", () => {
    const withRc = splitLanesByReleaseCandidate(
      unreleasedGroup(["2026-08-15T01:00:00Z", "2026-08-15T03:00:00Z"]),
    );
    expect(withRc.included.map((lane) => lane.branchName)).toEqual(["issue-200"]);
    expect(withRc.waiting.map((lane) => lane.branchName)).toEqual(["issue-201"]);

    const group = unreleasedGroup(["2026-08-15T01:00:00Z", "2026-08-15T03:00:00Z"]);
    const noRc = splitLanesByReleaseCandidate({ ...group, pullRequest: null });
    expect(noRc.included).toEqual([]);
    expect(noRc.waiting).toHaveLength(2);

    const released = splitLanesByReleaseCandidate({ ...group, mergedAt: "2026-08-16T00:00:00Z" });
    expect(released.waiting).toEqual([]);
    expect(released.included).toHaveLength(2);
  });

  it("splitUnreleasedByReleaseCandidate: 候補に入っていない件数と入っている件数に分ける（#5489）", () => {
    const comparison = (count: number): BranchComparison => ({
      aheadBy: count,
      behindBy: 0,
      sameContent: false,
      units: null,
    });
    const group = unreleasedGroup(["2026-08-15T01:00:00Z", "2026-08-15T03:00:00Z"]);
    const repo = (g: typeof group | null, count: number) => ({
      release: { comparison: comparison(count) },
      productionSuspension: null,
      releaseGroups: g ? [g] : [],
    });

    // 候補あり: 凍結後の1件が候補外、残りが候補入り
    expect(splitUnreleasedByReleaseCandidate(repo(group, 9))).toEqual({
      outsideCount: 1,
      insideCount: 8,
      hasCandidate: true,
    });
    // 候補なし: 分けず、総数だけ
    expect(splitUnreleasedByReleaseCandidate(repo({ ...group, pullRequest: null }, 9))).toEqual({
      outsideCount: 0,
      insideCount: 9,
      hasCandidate: false,
    });
    // 本番反映中の候補（リリースPRはmain済み）でも候補ありとして分ける
    expect(
      splitUnreleasedByReleaseCandidate(
        repo({ ...group, pullRequest: null, deployingCandidate: group.pullRequest! }, 9),
      ),
    ).toEqual({ outsideCount: 1, insideCount: 8, hasCandidate: true });
    // 候補外は総数を超えない
    expect(splitUnreleasedByReleaseCandidate(repo(group, 0)).outsideCount).toBe(0);
    // 未リリースの束が無い
    expect(splitUnreleasedByReleaseCandidate(repo(null, 3))).toEqual({
      outsideCount: 0,
      insideCount: 3,
      hasCandidate: false,
    });
  });

  describe("RCへ後から取り込んだ修正PR（#5103。AIDE#719/#721）", () => {
    const merged = ["2026-08-15T01:00:00Z", "2026-08-15T03:00:00Z"];
    // 凍結後にマージされたPRは番号201。headShaはテストのリリースPRの既定値に合わせる
    const withRc = (rc: unknown, headSha?: string) => {
      const group = unreleasedGroup(merged);
      const release = group.pullRequest!;
      return {
        ...group,
        pullRequest: {
          ...release,
          ...(headSha ? { headSha } : {}),
          releaseChecks: { aiReview: "not_run", integration: "not_run", rc },
        } as typeof release,
      };
    };
    const rcFacts = (extra: Record<string, unknown>) => ({ sequence: 10, phase: "open", ...extra });

    it("適用済みrevisionで取り込まれ、現行headと一致する修正PRは候補に入る", () => {
      const group = unreleasedGroup(merged);
      const head = group.pullRequest!.headSha;
      const result = splitLanesByReleaseCandidate(
        withRc(rcFacts({ importedPrs: [{ number: 201, revision: 2 }], currentHeadShas: [head] })),
      );
      expect(result.included.map((lane) => lane.branchName)).toEqual(["issue-200", "issue-201"]);
      expect(result.waiting).toEqual([]);
    });

    it("記録の先端が候補PRの現在のheadと違う（古い記録）なら断定せず次回対象のまま", () => {
      const result = splitLanesByReleaseCandidate(
        withRc(rcFacts({ importedPrs: [{ number: 201, revision: 2 }], currentHeadShas: ["old-head"] })),
      );
      expect(result.waiting.map((lane) => lane.branchName)).toEqual(["issue-201"]);
    });

    it("別のPRだけを取り込んだ場合、取り込んでいない凍結後PRは次回対象に残る", () => {
      const group = unreleasedGroup(merged);
      const result = splitLanesByReleaseCandidate(
        withRc(rcFacts({ importedPrs: [{ number: 999, revision: 2 }], currentHeadShas: [group.pullRequest!.headSha] })),
      );
      expect(result.waiting.map((lane) => lane.branchName)).toEqual(["issue-201"]);
    });

    it("記録が無い・取り込み一覧が無いときは従来どおり凍結時刻だけで分ける", () => {
      expect(splitLanesByReleaseCandidate(withRc(null)).waiting).toHaveLength(1);
      expect(splitLanesByReleaseCandidate(withRc(rcFacts({}))).waiting).toHaveLength(1);
    });
  });
});

describe("本番反映中のRCに入った作業の振り分け（#5227）", () => {
  const NOW_MS = new Date("2026-08-15T10:05:00Z").getTime();
  function buildDeploying(deployRun: { status: string; conclusion: string | null }) {
    return build({
      pullRequests: [
        releasePullRequest({
          number: 178,
          title: "v3.8.5をmainへリリースする",
          state: "closed",
          merged: true,
          createdAt: "2026-08-10T00:00:00Z",
          mergedAt: "2026-08-10T01:00:00Z",
        }),
        releasePullRequest({
          number: 183,
          title: "v3.8.6をmainへリリースする",
          state: "closed",
          merged: true,
          headRef: "release-main/v3.8.6",
          createdAt: "2026-08-15T02:00:00Z",
          mergedAt: "2026-08-15T10:00:00Z",
        }),
        // 凍結前にマージされた作業と、凍結後にマージされた作業
        ...["2026-08-15T01:00:00Z", "2026-08-15T03:00:00Z"].map((mergedAt, index) =>
          pullRequest({
            number: 200 + index,
            headRef: `issue-${200 + index}`,
            linkedIssueNumber: 200 + index,
            state: "closed",
            merged: true,
            mergedAt,
          }),
        ),
      ],
      branchStatuses: [
        branchStatus({
          developVsMain: {
            aheadBy: 2,
            behindBy: 0,
            sameContent: false,
            units: { mergedHeadRefs: ["issue-200", "issue-201"] } as never,
          },
          hasDeployWorkflow: true,
        }),
      ],
      deployStatuses: [
        {
          repositoryFullName: REPO,
          deployRun: {
            id: 1,
            htmlUrl: "https://github.com/x/actions/runs/1",
            createdAt: "2026-08-15T10:00:30Z",
            event: "push",
            runAttempt: 1,
            ...deployRun,
          } as BranchFlowDeployRun,
        },
      ],
      now: NOW_MS,
    }).repositories[0].releaseGroups[0];
  }

  it("デプロイ中のRCに入った作業は「リリース候補」、凍結後の作業は「developへ反映済み」", () => {
    const group = buildDeploying({ status: "in_progress", conclusion: null });
    expect(group.pullRequest).toBeNull();
    expect(group.deployingCandidate?.number).toBe(183);
    const { included, waiting } = splitLanesByReleaseCandidate(group);
    expect(included.map((lane) => lane.branchName)).toEqual(["issue-200"]);
    expect(waiting.map((lane) => lane.branchName)).toEqual(["issue-201"]);
    // 作り直しの判定には使わない
    expect(hasChangesAfterReleaseFreeze(group)).toBe(false);
  });

  it("デプロイが成功したあとは候補扱いをやめ、全て「developへ反映済み」へ戻る", () => {
    const group = buildDeploying({ status: "completed", conclusion: "success" });
    expect(group.deployingCandidate).toBeUndefined();
    expect(splitLanesByReleaseCandidate(group).included).toEqual([]);
  });
});

describe("リリース画面の追跡情報（#4748）", () => {
  const blocking = [
    {
      repositoryFullName: REPO,
      number: 4748,
      origin: false,
      explicit: true,
      kind: "issue" as const,
      title: null,
      htmlUrl: null,
      stage: "in-progress" as const,
      label: "実装中",
      satisfied: false,
      stepIndex: 0 as const,
      manualStep: false,
    },
  ];
  const readiness = (ids: string[]): ManualStepReadinessMap =>
    new Map(ids.map((id) => [id, { ready: false, blocking, message: "" }]));

  it("前提が残っていれば依存待ち、00.check-userが付けば本人の操作待ちを優先する", () => {
    const waiting = issue({ id: "a" });
    expect(
      resolveIssueTracking({ issue: waiting, readiness: readiness(["a"]), releaseState: null }),
    ).toEqual({
      waitKind: "dependency_wait",
      blocking: [{ reference: "#4748", label: "実装中" }],
      timing: "pre-release",
    });
    const user = issue({ id: "a", labels: ["00.check-user"] });
    expect(
      resolveIssueTracking({ issue: user, readiness: readiness(["a"]), releaseState: null })?.waitKind,
    ).toBe("user_action");
  });

  it("手作業はリリース後、本番へ届いた作業はリリース前と言わない", () => {
    expect(
      resolveIssueTracking({ issue: issue({ labels: ["71.manual-step"] }), releaseState: { kind: "pending" } })
        ?.timing,
    ).toBe("post-release");
    expect(
      resolveIssueTracking({
        issue: issue(),
        releaseState: { kind: "released", version: "1.0.0", pullRequestNumber: 9 },
      }),
    ).toBeNull();
  });

  it("closedのIssueは何も言わない", () => {
    expect(
      resolveIssueTracking({ issue: issue({ id: "a", state: "closed" }), readiness: readiness(["a"]), releaseState: null }),
    ).toBeNull();
  });

  it("main反映済みでも対応Issueがopenなら、レーンに未完了の残りを持つ", () => {
    const flow = build({
      issues: [issue({ number: 100 })],
      pullRequests: [
        pullRequest({
          number: 5,
          headRef: "issue-100",
          linkedIssueNumber: 100,
          state: "closed",
          merged: true,
          mergedAt: "2026-08-15T00:30:00Z",
          baseRef: "main",
        }),
      ],
      branchStatuses: [branchStatus()],
    });
    const [lane] = allLanes(flow.repositories[0]);
    expect(lane.featureIncomplete).toEqual(["Issue #100（本番での確認などが残っています）"]);
  });
});

describe("resolveLatestVersion (#4848)", () => {
  it("最新のリリースPRのタイトルから取れた版を優先する", () => {
    expect(resolveLatestVersion([{ version: "8.67.0" }, { version: "8.68.0" }], "8.66.0")).toBe("8.68.0");
  });

  it("最新がリリース候補（タイトルに版なし）なら公開済みの版で補い、古い版へ遡らない", () => {
    expect(resolveLatestVersion([{ version: "8.67.0" }, { version: null }], "8.68.0")).toBe("8.68.0");
    expect(resolveLatestVersion([{ version: "8.67.0" }, { version: null }], null)).toBeNull();
  });

  it("リリースPRが取れていなくても公開済みの版を出す", () => {
    expect(resolveLatestVersion([], "4.19.0")).toBe("4.19.0");
    expect(resolveLatestVersion([], null)).toBeNull();
  });
});

describe("過去のリリースの取り足し（#4844）", () => {
  // 画面を開いたときの母集団（更新順30件）。v3.17.0とその変更だけが入っている
  const base = [
    releasePullRequest({ number: 920, title: "v3.17.0をmainへリリースする", state: "closed", merged: true, mergedAt: "2026-08-10T00:00:00Z" }),
    pullRequest({ number: 915, headRef: "issue-915", state: "closed", merged: true, mergedAt: "2026-08-08T00:00:00Z" }),
    pullRequest({ number: 880, headRef: "issue-880", state: "closed", merged: true, mergedAt: "2026-07-25T00:00:00Z" }),
  ];
  // 「さらに表示」で取り足したPR（作成順のページ）。母集団と範囲が重なるので同じPRを含む
  const history = [
    releasePullRequest({ number: 920, title: "v3.17.0をmainへリリースする", state: "closed", merged: true, mergedAt: "2026-08-10T00:00:00Z" }),
    pullRequest({ number: 880, headRef: "issue-880", state: "closed", merged: true, mergedAt: "2026-07-25T00:00:00Z" }),
    releasePullRequest({ number: 900, title: "v3.15.0をmainへリリースする", state: "closed", merged: true, mergedAt: "2026-07-30T00:00:00Z" }),
    pullRequest({ number: 870, headRef: "issue-870", state: "closed", merged: true, mergedAt: "2026-07-20T00:00:00Z" }),
    releasePullRequest({ number: 860, title: "v3.14.0をmainへリリースする", state: "closed", merged: true, mergedAt: "2026-07-22T00:00:00Z" }),
  ];
  const lanesOf = (flow: ReturnType<typeof build>) =>
    Object.fromEntries(
      flow.repositories[0].releaseGroups.map((group) => [group.version, group.lanes.map((lane) => lane.branchName)]),
    );

  it("取り足す前は、取得範囲より古い変更が最古の版へ束ねられている", () => {
    expect(lanesOf(build({ pullRequests: base }))).toEqual({ "3.17.0": ["issue-880", "issue-915"] });
  });

  it("取り足したPRを足すと古い版の束が増え、同じ版・同じ変更は2回出ない", () => {
    const flow = build({ pullRequests: mergeHistoryPullRequests(base, history) });
    const groups = flow.repositories[0].releaseGroups;
    expect(groups.map((group) => group.version)).toEqual(["3.17.0", "3.15.0", "3.14.0"]);
    expect(lanesOf(flow)).toEqual({
      "3.17.0": ["issue-915"],
      "3.15.0": ["issue-880"],
      "3.14.0": ["issue-870"],
    });
    const branchNames = allLanes(flow.repositories[0]).map((lane) => lane.branchName);
    expect(new Set(branchNames).size).toBe(branchNames.length);
  });
});

describe("デプロイ状況が分からない間（#5774）", () => {
  const status = branchStatus({ hasDeployWorkflow: true });
  const buildWith = (deployLoad: { loaded: boolean; failed: boolean; failedRepositories: string[] }) =>
    buildBranchFlow({
      repositories: REPOSITORIES,
      pullRequests: [],
      issues: [],
      branchStatuses: [status],
      deployStatuses: [],
      deployLoad,
    }).repositories[0];

  it("取得中・取得失敗の間は再デプロイを開始させない", () => {
    const loading = buildWith({ loaded: false, failed: false, failedRepositories: [] });
    expect(loading.deployUnknown).toBe("loading");
    expect(loading.canTriggerDeploy).toBe(false);
    expect(buildWith({ loaded: false, failed: true, failedRepositories: [] }).deployUnknown).toBe("failed");
    expect(buildWith({ loaded: true, failed: false, failedRepositories: [REPO] }).deployUnknown).toBe("failed");
  });

  it("取得できてrunが無いリポジトリは分からない扱いにしない", () => {
    const loaded = buildWith({ loaded: true, failed: false, failedRepositories: [] });
    expect(loaded.deployUnknown).toBeNull();
    expect(loaded.canTriggerDeploy).toBe(true);
  });
});

describe("新方式の公開PR（release/<番号>）の扱い（#5901）", () => {
  const work = (number: number, mergedAt: string) =>
    pullRequest({
      number,
      headRef: `issue-${number}`,
      linkedIssueNumber: number,
      state: "closed",
      merged: true,
      mergedAt,
    });
  const publish = (number: number, sequence: number, createdAt: string, mergedAt: string | null, hotfix = false) =>
    pullRequest({
      number,
      title: `${hotfix ? "本番の修正" : "リリース"}: release/${sequence}`,
      baseRef: "main",
      headRef: `release/${sequence}`,
      kind: "other",
      linkedIssueNumber: null,
      createdAt,
      state: mergedAt ? "closed" : "open",
      merged: mergedAt !== null,
      mergedAt,
    });
  const sync = (number: number, mergedAt: string | null) =>
    pullRequest({
      number,
      title: "mainをdevelopへ戻す",
      headRef: `release-sync/main-${number}`,
      kind: "other",
      linkedIssueNumber: null,
      state: mergedAt ? "closed" : "open",
      merged: mergedAt !== null,
      mergedAt,
    });

  it("通常公開でmainへ出た作業は公開の束へ入り、後からdevelopへ入った作業だけが未リリースに残る", () => {
    const flow = build({
      pullRequests: [
        work(10, "2026-12-05T03:00:00Z"),
        work(11, "2026-12-05T05:00:00Z"),
        publish(20, 5, "2026-12-05T04:27:00Z", "2026-12-05T04:39:00Z"),
        sync(21, "2026-12-05T04:45:00Z"),
      ],
      branchStatuses: [branchStatus({ existingBranches: ["main", "develop", "release/5", "release-sync/main-21"] })],
    });
    const repository = flow.repositories[0];
    const [pending, released] = repository.releaseGroups;
    expect(pending.mergedAt).toBeNull();
    expect(pending.lanes.map((lane) => lane.key)).toEqual(["issue-11"]);
    expect(released.key).toBe("release-20");
    expect(released.lanes.map((lane) => lane.key)).toEqual(["issue-10"]);
    // 公開PR・同期PRは作業レーンにならない
    expect(allLanes(repository).map((lane) => lane.key).sort()).toEqual(["issue-10", "issue-11"]);
  });

  it("hotfixの公開は作業の運び手にしない", () => {
    const flow = build({
      pullRequests: [
        work(10, "2026-12-05T03:00:00Z"),
        publish(30, 7, "2026-12-05T04:00:00Z", "2026-12-05T04:10:00Z", true),
      ],
    });
    const repository = flow.repositories[0];
    expect(repository.releaseGroups.some((group) => group.key === "release-30")).toBe(false);
    expect(allLanes(repository).map((lane) => lane.key)).toEqual(["issue-10"]);
    expect(repository.releaseGroups.flatMap((group) => group.lanes).some((lane) => lane.key === "issue-10")).toBe(false);
  });

  const laneState = (flow: ReturnType<typeof build>, key: string) =>
    allLanes(flow.repositories[0]).find((lane) => lane.key === key)?.releaseState;

  it("公開から外した変更はその版で公開済みにせず、developへ戻した後の公開が運ぶ（#5922）", () => {
    const pullRequests = [work(10, "2026-12-05T03:00:00Z"), publish(20, 5, "2026-12-05T04:00:00Z", "2026-12-05T04:10:00Z")];
    const status = branchStatus({ droppedByReleasePr: { 20: [10] } });
    expect(laneState(build({ pullRequests, branchStatuses: [status] }), "issue-10")).toEqual({ kind: "pending" });

    const back = pullRequest({
      number: 22,
      title: "公開で外した変更をdevelopへ戻す（release/5）",
      headRef: "release-fix/5-1",
      kind: "other",
      linkedIssueNumber: null,
      state: "closed",
      merged: true,
      mergedAt: "2026-12-05T04:20:00Z",
    });
    const next = publish(23, 6, "2026-12-05T05:00:00Z", "2026-12-05T05:10:00Z");
    expect(laneState(build({ pullRequests: [...pullRequests, back, next], branchStatuses: [status] }), "issue-10")).toMatchObject({
      kind: "released",
      pullRequestNumber: 23,
    });
  });

  it("本番の版は、後からmainへ入ったhotfixの版まで進める（#5922）", () => {
    const pullRequests = [
      publish(20, 5, "2026-12-05T04:00:00Z", "2026-12-05T04:10:00Z"),
      publish(30, 6, "2026-12-05T05:00:00Z", "2026-12-05T05:10:00Z", true),
    ];
    const flow = build({
      pullRequests,
      branchStatuses: [branchStatus({ releasedVersionByPr: { 20: "1.2.0", 30: "1.2.1" } })],
    });
    expect(flow.repositories[0].release.latestVersion).toBe("1.2.1");
  });

  it("開いている公開PRと同期PRの扱い: 公開PRはレーンにせず、開いた同期PRは残す", () => {
    const flow = build({
      pullRequests: [publish(40, 8, "2026-12-05T06:00:00Z", null), sync(41, null)],
    });
    expect(allLanes(flow.repositories[0]).map((lane) => lane.key)).toEqual(["release-sync/main-41"]);
  });

  it("ポーリングの起点に公開PR（hotfixを含む）のマージを数える", () => {
    const merged = latestReleaseMergedAtByRepository([
      publish(20, 5, "2026-12-05T04:27:00Z", "2026-12-05T04:39:00Z"),
      publish(30, 6, "2026-12-05T05:00:00Z", "2026-12-05T05:10:00Z", true),
    ]);
    expect(merged.get(REPO)).toBe("2026-12-05T05:10:00Z");
  });
});
