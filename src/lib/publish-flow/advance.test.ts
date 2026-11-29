import { beforeEach, describe, expect, it, vi } from "vitest";

/** GitHubと記録を差し替えて、`advance`を最後まで通す。DBは1件の公開だけを持つ簡易な実装 */
const world = vi.hoisted(() => ({
  publication: {} as Record<string, unknown>,
  events: [] as string[],
  main: "",
  head: "",
  versions: {} as Record<string, string>,
  compare: {} as Record<string, { aheadBy: number; files: { filename: string }[] }>,
  ci: [] as { name: string; status: string; conclusion: string | null }[],
  records: [] as { kind: string; state: string; baseSha: string; headSha: string }[],
  labelled: [] as number[],
  merged: false,
  deploy: null as null | { id: number; status: string; conclusion: string; createdAt: string; headSha: string },
}));

const mocks = vi.hoisted(() => ({
  merge: vi.fn(),
  dispatch: vi.fn(),
  mergeIntoBranch: vi.fn(),
  verify: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  db: {
    repository: { findFirst: async () => ({ ownerLogin: "guchi-apps", name: "issue-deck", installation: { installationId: 1 } }) },
    publication: {
      findUnique: async () => ({ ...world.publication }),
      findFirst: async () => null,
      update: async ({ data }: { data: Record<string, unknown> }) => Object.assign(world.publication, data),
      updateMany: async () => ({ count: 1 }),
    },
    publicationEvent: { create: async ({ data }: { data: { message: string } }) => world.events.push(data.message) },
    publicationCheck: {
      findFirst: async () => null,
      upsert: async () => undefined,
    },
    dispatchJob: { findMany: async () => [] },
    issue: { findMany: async () => world.labelled.map((number) => ({ number, title: "" })) },
  },
}));
vi.mock("@/lib/github/app-auth", () => ({ getInstallationToken: async () => "token" }));
vi.mock("@/lib/publish-flow/flow-setting", () => ({ isPublishFlowEnabled: async () => true }));
vi.mock("@/lib/publish-flow/push", () => ({ sendPublishPush: async () => undefined }));
vi.mock("@/lib/publish-flow/github", () => ({
  fetchCompareCommitMessages: async () => [],
  fetchWorkflowRunByTitle: async () => null,
  mergeIntoBranch: mocks.mergeIntoBranch,
}));
vi.mock("@/lib/github/actions-api", () => ({ mergePullRequest: mocks.merge, closePullRequest: vi.fn() }));
vi.mock("@/lib/github/workflow-dispatch", () => ({ dispatchWorkflow: mocks.dispatch }));
vi.mock("@/lib/github/branches-api", () => ({
  compareBranches: async (_o: string, _r: string, base: string, head: string) => world.compare[`${base}...${head}`] ?? { aheadBy: 0, files: [] },
}));
vi.mock("@/lib/github/pull-requests-api", () => ({
  fetchPullRequest: async () => ({ merged: world.merged, state: "open", head: { sha: world.head } }),
}));
vi.mock("@/lib/github/required-checks", () => ({ fetchUnmetRequiredChecks: async () => [] }));
vi.mock("@/lib/github/release-api", () => ({
  createBranchRef: vi.fn(),
  createPullRequest: vi.fn(),
  deleteBranch: async () => undefined,
  fetchBranchHeadSha: async () => world.head,
  fetchMainHeadSha: async () => world.main,
  fetchComparePatches: async () => ({}),
  fetchFileTextAtRef: async (_o: string, _r: string, path: string, sha: string) =>
    path === "package.json" ? JSON.stringify({ version: world.versions[sha] }) : "deploy",
  fetchOpenPullRequestsForBase: async () => [],
  fetchPullMergeInfo: async () => null,
  fetchPullRequestCiState: async () => ({ mergeable: true, ciChecks: world.ci }),
  fetchTagRefs: async (_o: string, _r: string, _t: string, prefix: string) =>
    prefix === "v1.0.0" ? [{ ref: "refs/tags/v1.0.0", sha: "x" }] : [],
}));
vi.mock("@/lib/github/deploy-launch-watch", () => ({ recordDeployLaunchWatch: async () => true }));
vi.mock("@/lib/release-verification", () => ({
  registerReleaseVerification: async () => ({ created: [] }),
  listReleaseVerificationDetails: async () => world.records,
}));
vi.mock("@/lib/dispatch/release-verify-jobs", () => ({ requestReleaseVerifyJob: mocks.verify }));
vi.mock("@/lib/dispatch/release-review-start", () => ({ requestReleaseReviewAfterIntegration: vi.fn() }));
vi.mock("@/lib/release-prerequisites-run", () => ({ loadPrerequisiteBlockersForPrNumbers: async () => [] }));
vi.mock("@/lib/release-production-verification", () => ({ classifyProductionTarget: () => "deploy_version_check" }));
vi.mock("@/lib/deploy-recovery-series-run", () => ({
  fetchDeployRunsForSha: async () => (world.deploy ? [world.deploy] : []),
  hasVersionVerification: async () => true,
}));
vi.mock("@/lib/release-develop-sync-run", () => ({ ensureDevelopSync: async () => ({ state: "synced" }) }));

import { GithubApiError } from "@/lib/github/github-api-error";
import { advancePublication } from "@/lib/publish-flow/advance";

const verificationFor = (headSha: string, state = "passed") =>
  ["integration", "ai_review"].map((kind) => ({ kind, state, baseSha: "main1", headSha }));

beforeEach(() => {
  Object.assign(world, {
    events: [],
    main: "main1",
    head: "frozen",
    versions: { main1: "1.0.0", frozen: "1.0.0", bumped: "1.0.1" },
    compare: {},
    ci: [{ name: "ci", status: "completed", conclusion: "success" }],
    records: verificationFor("frozen"),
    labelled: [],
    merged: false,
    deploy: null,
  });
  world.publication = {
    id: "p1",
    repositoryFullName: "guchi-apps/issue-deck",
    status: "running",
    step: "check",
    branch: "release/1",
    frozenSha: "frozen",
    headSha: null,
    baseSha: null,
    checkedSha: null,
    pullRequestNumber: 10,
    mergeSha: null,
    version: null,
    contents: { pullRequests: [9], issues: [8] },
    confirmedIssues: null,
    versionRequestedSha: null,
    versionRequestedAt: null,
    reason: null,
  };
  mocks.merge.mockReset().mockResolvedValue({ sha: "mergesha" });
  mocks.dispatch.mockReset();
  mocks.mergeIntoBranch.mockReset().mockResolvedValue("merged");
  mocks.verify.mockReset();
});

/** 版上げのworkflowがコミットを積んだ状態にする */
function pushVersionCommit() {
  world.head = "bumped";
  world.compare["frozen...bumped"] = { aheadBy: 1, files: [{ filename: "package.json" }] };
}

describe("advance", () => {
  it("点検→版上げ→SHA指定のマージ→稼働確認まで進み、何度呼んでもマージは1回", async () => {
    await advancePublication("p1");
    expect(mocks.verify).toHaveBeenCalled();
    expect(mocks.dispatch).toHaveBeenCalledTimes(1);
    expect(mocks.merge).not.toHaveBeenCalled();
    expect(world.publication).toMatchObject({ step: "version", checkedSha: "frozen" });

    pushVersionCommit();
    await advancePublication("p1");
    expect(mocks.merge).toHaveBeenCalledWith("guchi-apps", "issue-deck", 10, "token", "bumped");
    expect(world.publication).toMatchObject({ step: "release", mergeSha: "mergesha", version: "1.0.1", status: "running" });

    world.deploy = { id: 1, status: "completed", conclusion: "success", createdAt: "2026-01-01", headSha: "mergesha" };
    await advancePublication("p1");
    await advancePublication("p1");
    expect(world.publication).toMatchObject({ status: "done", activeKey: null });
    expect(mocks.merge).toHaveBeenCalledTimes(1);
  });

  it("全体レビューに指摘があれば理由を出して止まり、版上げもマージもしない", async () => {
    world.records = verificationFor("frozen", "needs_check");
    await advancePublication("p1");
    expect(world.publication).toMatchObject({ status: "your_turn", step: "check" });
    expect(mocks.dispatch).not.toHaveBeenCalled();
    expect(mocks.merge).not.toHaveBeenCalled();
  });

  it("版ファイル以外が積まれたら点検へ戻す", async () => {
    await advancePublication("p1");
    world.head = "extra";
    world.versions.extra = "1.0.1";
    world.compare["frozen...extra"] = { aheadBy: 2, files: [{ filename: "package.json" }, { filename: "src/app.ts" }] };
    await advancePublication("p1");
    expect(world.publication).toMatchObject({ step: "check", checkedSha: null, headSha: "extra" });
    expect(mocks.merge).not.toHaveBeenCalled();
  });

  it("mainが先に進んだら取り込んで点検へ戻り、公開は取り消さない", async () => {
    await advancePublication("p1");
    pushVersionCommit();
    world.main = "main2";
    world.versions.main2 = "1.0.0";
    world.compare["bumped...main2"] = { aheadBy: 1, files: [] };
    mocks.mergeIntoBranch.mockImplementation(async () => {
      world.head = "with-main";
      world.versions["with-main"] = "1.0.1";
      return "merged";
    });
    await advancePublication("p1");
    expect(mocks.mergeIntoBranch).toHaveBeenCalledTimes(1);
    expect(world.publication).toMatchObject({ status: "running", step: "check", baseSha: "main2", headSha: "with-main" });
    expect(mocks.merge).not.toHaveBeenCalled();
  });

  it("22.merge-confirm-requiredを含むときは、確認するまでマージしない", async () => {
    world.labelled = [8];
    await advancePublication("p1");
    pushVersionCommit();
    await advancePublication("p1");
    expect(world.publication).toMatchObject({ status: "your_turn", reasonKind: "confirm" });
    expect(mocks.merge).not.toHaveBeenCalled();

    world.publication.confirmedIssues = "8";
    await advancePublication("p1");
    expect(mocks.merge).toHaveBeenCalledTimes(1);
  });

  it("GitHubがマージを拒んだら理由を出して止まる", async () => {
    await advancePublication("p1");
    pushVersionCommit();
    mocks.merge.mockRejectedValue(new GithubApiError(405, "not mergeable"));
    await advancePublication("p1");
    expect(world.publication).toMatchObject({ status: "your_turn", reason: "GitHubが操作を拒みました: not mergeable" });
  });

  it("版上げ後のCIが失敗していればマージしない", async () => {
    await advancePublication("p1");
    pushVersionCommit();
    world.ci = [{ name: "version-tag-check", status: "completed", conclusion: "failure" }];
    await advancePublication("p1");
    expect(world.publication).toMatchObject({ status: "your_turn", step: "final" });
    expect(mocks.merge).not.toHaveBeenCalled();
  });
});
