import { beforeEach, describe, expect, it, vi } from "vitest";

/** GitHubと記録を差し替えて、`advance`を最後まで通す。DBは1件の公開だけを持つ簡易な実装 */
const world = vi.hoisted(() => ({
  publication: {} as Record<string, unknown>,
  appSetting: null as Record<string, unknown> | null,
  events: [] as string[],
  /** 修正ジョブ（`job1`）の状態。期限切れは`TIMEOUT`＋`activeKey: null` */
  job: { status: "RUNNING", activeKey: "running", finishedAt: null } as { status: string; activeKey: string | null; finishedAt: Date | null },
  main: "",
  head: "",
  versions: {} as Record<string, string>,
  compare: {} as Record<string, { aheadBy: number; files: { filename: string }[] }>,
  ci: [] as { name: string; status: string; conclusion: string | null }[],
  records: [] as { kind: string; state: string; baseSha: string; headSha: string; findings?: unknown }[],
  fixes: [] as Record<string, unknown>[],
  questions: [] as Record<string, unknown>[],
  branches: {} as Record<string, string>,
  tasks: [] as Record<string, unknown>[],
  issueState: "open",
  sync: { state: "synced" } as Record<string, unknown>,
  openPrs: [] as unknown[],
  mergeable: true,
  merged: false,
  deploy: null as null | { id: number; status: string; conclusion: string; createdAt: string; headSha: string; htmlUrl?: string; title?: string },
  deployText: "deploy",
  /** deploy.ymlが稼働版を照合するか（#6416） */
  versionChecked: true,
  /** 点検結果の記録（`publicationCheck`） */
  checks: [] as Record<string, unknown>[],
  /** 版のReleaseがマージSHAを指して公開されているか（deploy.ymlの無いアプリ） */
  releasePublished: false,
  /** 配備先が書いたcommit status（#6501） */
  commitStatus: null as null | { state: string; description: string | null; createdAt: string } | Error,
  created: [] as Record<string, unknown>[],
}));

const mocks = vi.hoisted(() => ({
  merge: vi.fn(),
  dispatch: vi.fn(),
  mergeIntoBranch: vi.fn(),
  verify: vi.fn(),
  requestFix: vi.fn(),
  rerunReview: vi.fn(),
  createIssue: vi.fn(),
  updateIssue: vi.fn(),
  createPullRequest: vi.fn(),
  deleteBranch: vi.fn(),
  push: vi.fn(),
  judgeManualWait: vi.fn(),
}));

/** 条件は等値と`null`だけを解釈する簡易なテーブル */
function table(rows: () => Record<string, unknown>[]) {
  const match = (row: Record<string, unknown>, where: Record<string, unknown> = {}) =>
    Object.entries(where).every(([key, value]) => {
      const list = (value as { in?: unknown[] } | null)?.in;
      return list ? list.includes(row[key]) : (row[key] ?? null) === value;
    });
  return {
    // `status`の条件だけは効かせる（後始末の対象選びが依存する）
    findMany: async ({ where }: { where?: Record<string, unknown> } = {}) =>
      rows().filter((r) => !where?.status || match(r, { status: where.status })).map((r) => ({ ...r })),
    findFirst: async ({ where }: { where?: Record<string, unknown> } = {}) => rows().filter((r) => match(r, where)).at(-1) ?? null,
    create: async ({ data }: { data: Record<string, unknown> }) => {
      const row = { id: `r${rows().length + 1}`, costUsd: null, finishedAt: null, answeredAt: null, ...data };
      rows().push(row);
      return row;
    },
    update: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) =>
      Object.assign(rows().find((r) => r.id === where.id)!, data),
    updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
      const hits = rows().filter((r) => match(r, where));
      hits.forEach((r) => Object.assign(r, data));
      return { count: hits.length };
    },
    delete: async ({ where }: { where: { id: string } }) => rows().splice(rows().findIndex((r) => r.id === where.id), 1),
  };
}

vi.mock("@/lib/publish-flow/manual-wait", () => ({ judgeManualWait: mocks.judgeManualWait }));

vi.mock("@/lib/db", () => {
  const db = {
    publicationFix: table(() => world.fixes),
    publicationQuestion: table(() => world.questions),
    publicationTask: {
      ...table(() => world.tasks),
      upsert: async ({ create }: { create: Record<string, unknown> }) => world.tasks.push(create),
    },
    repository: {
      findFirst: async ({ where }: { where: { fullName: string } }) => {
        const [ownerLogin, name] = where.fullName.split("/");
        return { ownerLogin, name, installation: { installationId: 1 } };
      },
    },
    publication: {
      findUnique: async () => ({ ...world.publication }),
      findFirst: async () => null,
      findMany: async () => [],
      update: async ({ data }: { data: Record<string, unknown> }) => Object.assign(world.publication, data),
      updateMany: async () => ({ count: 1 }),
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: `h${world.created.length + 1}`, ...data };
        world.created.push(row);
        return row;
      },
    },
    appSetting: { findUnique: async () => world.appSetting },
    publicationEvent: { create: async ({ data }: { data: { message: string } }) => world.events.push(data.message) },
    publicationCheck: {
      findFirst: async () => null,
      findMany: async ({ where }: { where: { headSha?: string | { in: string[] }; state?: string } }) => {
        const head = where.headSha;
        return world.checks.filter(
          (c) =>
            (where.state === undefined || c.state === where.state) &&
            (head === undefined || (typeof head === "string" ? c.headSha === head : head.in.includes(c.headSha as string))),
        );
      },
      upsert: async ({ create }: { create: Record<string, unknown> }) => {
        const same = (c: Record<string, unknown>) => ["headSha", "baseSha", "kind"].every((k) => c[k] === create[k]);
        world.checks = [...world.checks.filter((c) => !same(c)), create];
      },
    },
    dispatchJob: {
      findMany: async () => [],
      findUnique: async () => ({ ...world.job, claimedByHost: "subpc" }),
      updateMany: async () => ({ count: 0 }),
    },
    issue: { findMany: async () => [], findFirst: async () => null },
    $transaction: async (work: (tx: unknown) => Promise<unknown>) => work(db),
  };
  return { db };
});
vi.mock("@/lib/github/app-auth", () => ({ getInstallationToken: async () => "token" }));
vi.mock("@/lib/publish-flow/push", () => ({ sendPublishPush: mocks.push }));
vi.mock("@/lib/publish-flow/github", () => ({
  fetchCompareCommitMessages: async () => [],
  fetchWorkflowRunByTitle: async () => null,
  // 戻すデプロイは題で引く（SHAに依らない）
  fetchRollbackRuns: async (_o: string, _r: string, id: string) =>
    world.deploy?.title?.startsWith("rollback ") && world.deploy.title.split(" ").includes(id) ? [world.deploy] : [],
  mergeIntoBranch: mocks.mergeIntoBranch,
  findPullRequestNumberByHead: async () => null,
  findRecentOpenIssueByMarker: async (_o: string, _r: string, marker: string) =>
    mocks.createIssue.mock.calls.some(
      (call, i) => mocks.createIssue.mock.settledResults[i]?.type === "fulfilled" && String(call[3].body).includes(marker),
    )
      ? 99
      : null,
}));
vi.mock("@/lib/github/actions-api", () => ({
  mergePullRequest: mocks.merge,
  closePullRequest: vi.fn(),
  fetchWorkflowRunJobs: async () => [{ id: 5, name: "build", conclusion: "failure" }],
  fetchWorkflowJobLogs: async () => "Error: build failed",
}));
vi.mock("@/lib/github/workflow-dispatch", () => ({ dispatchWorkflow: mocks.dispatch }));
vi.mock("@/lib/github/branches-api", () => ({
  compareBranches: async (_o: string, _r: string, base: string, head: string) => world.compare[`${base}...${head}`] ?? { aheadBy: 0, files: [] },
}));
vi.mock("@/lib/github/pull-requests-api", () => ({
  fetchPullRequest: async () => ({ merged: world.merged, state: "open", head: { sha: world.head } }),
}));
vi.mock("@/lib/github/required-checks", () => ({
  fetchUnmetRequiredChecks: async (_o: string, _r: string, base: string) => (base === "develop" ? developUnmet : []),
}));
let developUnmet: { name: string }[] = [];
vi.mock("@/lib/github/release-api", () => ({
  createBranchRef: vi.fn(),
  createPullRequest: mocks.createPullRequest,
  deleteBranch: mocks.deleteBranch,
  fetchBranchHeadSha: async (_o: string, _r: string, branch: string) => world.branches[branch] ?? world.head,
  fetchMainHeadSha: async () => world.main,
  fetchComparePatches: async () => ({}),
  fetchFileTextAtRef: async (_o: string, _r: string, path: string, sha: string) =>
    path === "package.json"
      ? JSON.stringify({ version: world.versions[sha] })
      : path.endsWith("ios-testflight.yml")
        ? "ios"
        : world.deployText,
  fetchOpenPullRequestsForBase: async () => world.openPrs,
  fetchPullMergeInfo: async () => ({ mergeCommitSha: "9".repeat(40) }),
  fetchPullRequestCiState: async () => ({ mergeable: world.mergeable, ciChecks: world.ci }),
  fetchTagRefs: async (_o: string, _r: string, _t: string, prefix: string) =>
    prefix === "v1.0.0" ? [{ ref: "refs/tags/v1.0.0", sha: "x" }] : [],
}));
vi.mock("@/lib/github/commit-status-api", () => ({
  fetchLatestCommitStatus: async () => {
    if (world.commitStatus instanceof Error) throw world.commitStatus;
    return world.commitStatus;
  },
}));
vi.mock("@/lib/github/deploy-launch-watch", () => ({ recordDeployLaunchWatch: async () => true }));
vi.mock("@/lib/release-verification", () => ({
  registerReleaseVerification: async () => ({ created: [] }),
  listReleaseVerificationDetails: async () => world.records,
}));
vi.mock("@/lib/dispatch/release-fix-jobs", () => ({ requestReleaseFixJob: mocks.requestFix }));
vi.mock("@/lib/dispatch/release-review-jobs", () => ({ rerunReleaseReviewJob: mocks.rerunReview }));
vi.mock("@/lib/github/request", () => ({
  GITHUB_API: "https://api",
  githubFetch: async () => ({ ok: true, json: async () => ({ state: world.issueState }) }),
}));
vi.mock("@/lib/github/issues-api", () => ({
  createIssue: mocks.createIssue,
  updateIssue: mocks.updateIssue,
  fetchIssue: async () => ({ state: world.issueState, body: mocks.createIssue.mock.calls.at(-1)?.[3].body ?? "" }),
}));
vi.mock("@/lib/dispatch/release-verify-jobs", () => ({ requestReleaseVerifyJob: mocks.verify }));
vi.mock("@/lib/dispatch/release-review-start", () => ({ requestReleaseReviewAfterIntegration: vi.fn() }));
vi.mock("@/lib/release-prerequisites-run", () => ({ loadPrerequisiteBlockersForPrNumbers: async () => [] }));
vi.mock("@/lib/publish-flow/readiness", () => ({ checkPublishReadiness: async () => null }));
vi.mock("@/lib/release-production-verification", () => ({
  classifyProductionTarget: () => (world.versionChecked ? "deploy_version_check" : "deploy_without_version_check"),
}));
vi.mock("@/lib/github/deploy-run-observation", () => ({
  // 本物と同じく、戻すデプロイは除く
  fetchDeployRunsForSha: async () => (world.deploy && !world.deploy.title?.startsWith("rollback ") ? [world.deploy] : []),
  hasVersionVerification: async () => true,
  fetchWorkflowRunsForSha: async () => (world.deploy ? [world.deploy] : []),
}));
vi.mock("@/lib/release-production-verification-run", () => ({
  fetchPublishedRelease: async () => ({ published: world.releasePublished, url: null }),
}));
vi.mock("@/lib/release-develop-sync-run", () => ({ ensureDevelopSync: async () => world.sync }));

import { GithubApiError } from "@/lib/github/github-api-error";
import { advanceActivePublications, advancePublication, answerPublication, cancelPublication, confirmPublication } from "@/lib/publish-flow/advance";
import { applyReleaseFixReport, finishReleaseFixReportDelivery, progressFix } from "@/lib/publish-flow/fix";
import { fileFollowUp, fileManualTasks, filePostRelease } from "@/lib/publish-flow/tasks";

const rollbackable =
  "run-name: ${{ inputs.rollback_request }}\non:\n  workflow_dispatch:\n    inputs:\n      rollback_ref:\n        type: string\n      rollback_request:\n        type: string\njobs:\n";
const verificationFor = (headSha: string, state = "passed") =>
  ["integration", "ai_review"].map((kind) => ({ kind, state, baseSha: "main1", headSha }));

beforeEach(() => {
  mocks.judgeManualWait.mockReset().mockResolvedValue({ state: "user", reason: "#99: 操作を待っています" });
  Object.assign(world, {
    events: [],
    job: { status: "RUNNING", activeKey: "running", finishedAt: null },
    main: "main1",
    head: "frozen",
    versions: { main1: "1.0.0", frozen: "1.0.0", bumped: "1.0.1" },
    compare: {},
    ci: [{ name: "ci", status: "completed", conclusion: "success" }],
    records: verificationFor("frozen"),
    merged: false,
    deploy: null,
    deployText: "deploy",
    versionChecked: true,
    releasePublished: false,
    commitStatus: null,
    created: [],
    checks: [],
    fixes: [],
    questions: [],
    branches: {},
    tasks: [],
    issueState: "open",
    appSetting: null,
    sync: { state: "synced" },
    openPrs: [],
    mergeable: true,
  });
  mocks.createPullRequest.mockReset().mockResolvedValue({ number: 77 });
  mocks.deleteBranch.mockReset().mockResolvedValue(undefined);
  // 本物はジョブの作成と同じトランザクションで修正を`queued`にする
  mocks.requestFix.mockReset().mockImplementation(async ({ fixId }: { fixId: string }) => {
    Object.assign(world.fixes.find((f) => f.id === fixId)!, { status: "queued", jobId: "job1" });
    return { ok: true, jobId: "job1" };
  });
  mocks.rerunReview.mockReset().mockResolvedValue({ ok: true });
  mocks.createIssue.mockReset().mockResolvedValue({ number: 99 });
  mocks.updateIssue.mockReset();
  mocks.push.mockReset();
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
    sequence: 1,
    waivedReview: false,
    reviewRetriedSha: null,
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

  it("版ファイル以外が積まれたら点検へ戻す", async () => {
    await advancePublication("p1");
    world.head = "extra";
    world.versions.extra = "1.0.1";
    world.compare["frozen...extra"] = { aheadBy: 2, files: [{ filename: "package.json" }, { filename: "src/app.ts" }] };
    await advancePublication("p1");
    expect(world.publication).toMatchObject({ step: "check", checkedSha: null, headSha: "extra" });
    expect(mocks.merge).not.toHaveBeenCalled();
  });

  it.each(["version", "final"])("baseだけが変わったら、%sの工程からでも点検へ戻し、免除も解除する", async (step) => {
    await advancePublication("p1");
    Object.assign(world.publication, { step, waivedReview: true, waivedReviewTarget: "main1:frozen" });
    world.main = "main2";
    world.versions.main2 = "1.0.0";
    await advancePublication("p1");
    expect(world.publication).toMatchObject({ step: "check", checkedSha: null, baseSha: "main2", waivedReview: false });
    expect(mocks.merge).not.toHaveBeenCalled();
    expect(mocks.verify).toHaveBeenLastCalledWith(expect.objectContaining({ baseSha: "main2", headSha: "frozen" }));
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

  it("自動で開始した公開は、自動公開がOFFになるとマージ前に止まり、確認すれば続く（#6229）", async () => {
    world.publication.autoTrigger = { enabledByUserId: "u1", reason: "count" };
    world.appSetting = { autoPublishEnabled: true, autoPublishEnabledByUserId: "u1" };
    await advancePublication("p1");
    expect(world.publication).toMatchObject({ step: "version", status: "running" });

    world.appSetting = { autoPublishEnabled: false, autoPublishEnabledByUserId: null };
    pushVersionCommit();
    await advancePublication("p1");
    expect(world.publication).toMatchObject({ status: "your_turn", reasonKind: "confirm" });
    expect(mocks.merge).not.toHaveBeenCalled();

    expect(await confirmPublication("p1", "u2")).toMatchObject({ ok: true });
    expect(world.publication.autoTrigger).toMatchObject({ confirmedByUserId: "u2" });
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

const withFindings = (headSha: string) =>
  verificationFor(headSha).map((r) =>
    r.kind === "ai_review" ? { ...r, state: "needs_check", findings: { findings: [{ title: "検査が抜けています", file: "src/a.ts" }] } } : r,
  );

/** 修正ジョブが`release-fix/*`へpushして報告した状態にする */
async function reportFix(sha: string, file: string) {
  const fix = world.fixes.at(-1)!;
  world.branches[fix.pushBranch as string] = sha;
  world.compare[`${fix.headSha}...${sha}`] = { aheadBy: 1, files: [{ filename: file }] };
  const saved = await applyReleaseFixReport("job1", "subpc", "succeeded", null, { outcome: "pushed", resultSha: sha, costUsd: 1.5, summary: "直した" });
  // 受け口と同じく、ジョブの終了を書き込めたものとして確定する
  if (saved) await finishReleaseFixReportDelivery(saved, true);
}

const SHA = (c: string) => c.repeat(40);
const answer = (choice: string | null, text: string | null = null) =>
  answerPublication("p1", { questionId: world.questions.at(-1)!.id as string, choice, text, userId: "u1" });

describe("advanceの自動修正と質問", () => {
  beforeEach(() => {
    world.records = withFindings("frozen");
    mocks.mergeIntoBranch.mockImplementation(async (_o: string, _r: string, _b: string, sha: string) => {
      world.head = sha;
      world.versions[sha] = "1.0.0";
      return "merged";
    });
  });

  it("指摘があれば修正を依頼し、結果を取り込んで点検し直す。版上げもマージもしない", async () => {
    await advancePublication("p1");
    expect(world.publication).toMatchObject({ status: "running", step: "fix" });
    expect(mocks.requestFix).toHaveBeenCalledTimes(1);
    expect(world.fixes[0].instruction).toContain("検査が抜けています");

    await reportFix(SHA("a"), "src/a.ts");
    await advancePublication("p1");
    expect(mocks.mergeIntoBranch).toHaveBeenCalledWith("guchi-apps", "issue-deck", "release/1", SHA("a"), expect.any(String), "token");
    expect(world.fixes[0].status).toBe("applied");
    expect(world.publication).toMatchObject({ step: "check", headSha: SHA("a") });
    expect(mocks.merge).not.toHaveBeenCalled();
    expect(mocks.dispatch).not.toHaveBeenCalled();
  });

  it("2回直しても解消しなければ聞き、「後で直して公開」で版上げへ進む", async () => {
    world.fixes = [1, 2].map((n) => ({ id: `old${n}`, sequence: n, status: "applied", userOrdered: false, costUsd: 1, budgetUsd: 10 }));
    await advancePublication("p1");
    expect(world.publication).toMatchObject({ status: "your_turn", reasonKind: "question" });
    expect(mocks.requestFix).not.toHaveBeenCalled();

    expect((await answer("defer")).ok).toBe(true);
    expect(mocks.createIssue).toHaveBeenCalledTimes(1);
    await advancePublication("p1");
    expect(world.publication).toMatchObject({ step: "version", waivedReview: true });
  });

  it("2回直した後も指摘が変わる間は直し続け、同じ指摘が残ったら聞く（#6705）", async () => {
    const review = (headSha: string, title: string) =>
      verificationFor(headSha).map((r) =>
        r.kind === "ai_review" ? { ...r, state: "needs_check", findings: { findings: [{ title, file: "src/a.ts" }] } } : r,
      );
    const titles = ["経路A", "経路B", "経路C"];
    let head = "frozen";
    for (const [index, title] of titles.entries()) {
      world.records = review(head, title);
      await advancePublication("p1");
      expect(mocks.requestFix).toHaveBeenCalledTimes(index + 1);
      head = SHA(String(index + 1));
      await reportFix(head, "src/a.ts");
      await advancePublication("p1");
    }
    expect(world.questions).toHaveLength(0);
    expect(world.fixes[2].instruction).toContain("これまで2回直しました");
    expect(world.fixes[0].instruction).toContain("同じ種類の問題");

    world.records = review(head, "経路A");
    await advancePublication("p1");
    expect(mocks.requestFix).toHaveBeenCalledTimes(3);
    expect(world.questions.at(-1)).toMatchObject({ kind: "exhausted", question: expect.stringContaining("同じ指摘") });
    // 前提を確かめる指示は、2回直した後の自動修正と、行き詰まりへの回答で起こす修正にだけ入る（#6739）
    expect(world.fixes[1].instruction).not.toContain("前提を1文で");
    expect(world.fixes[2].instruction).toContain("前提を1文で");

    expect((await answer("retry", "経路の扱いをそろえて")).ok).toBe(true);
    const retried = String(world.fixes.at(-1)!.instruction);
    expect(retried).toContain("これまでの修正:");
    expect(retried).toContain("前提を1文で");
  });

  it("期限切れで終わったジョブへ遅れて届いた報告は保存せず、結果が届かなかった失敗として扱う（#5753）", async () => {
    await advancePublication("p1");
    world.job = { status: "TIMEOUT", activeKey: null, finishedAt: new Date(Date.now() - 11 * 60_000) };
    await reportFix(SHA("a"), "src/a.ts");
    expect(world.fixes[0]).toMatchObject({ status: "queued" });
    expect(world.fixes[0].resultSha ?? null).toBeNull();

    await advancePublication("p1");
    expect(world.fixes[0].status).toBe("failed");
    expect(world.events).toContain("修正の結果が届きませんでした");
    expect(mocks.mergeIntoBranch).not.toHaveBeenCalled();
  });

  it("保存した直後にジョブが期限切れになっていたら、保存を戻してジョブの記録に揃える（#5753）", async () => {
    await advancePublication("p1");
    const saved = await applyReleaseFixReport("job1", "subpc", "failed", "落ちた", {});
    expect(saved).not.toBeNull();
    expect(world.fixes[0].status).toBe("reporting");

    await finishReleaseFixReportDelivery(saved!, false);
    expect(world.fixes[0]).toMatchObject({ status: "queued", resultSha: null, finishedAt: null });
    expect(world.events.some((e) => e.startsWith("修正に失敗しました"))).toBe(false);
  });

  it("確認の要る箇所に触れた修正は、回答があるまで取り込まない", async () => {
    await advancePublication("p1");
    await reportFix(SHA("b"), "src/lib/auth-user.ts");
    await advancePublication("p1");
    expect(world.questions.at(-1)).toMatchObject({ kind: "risky" });
    expect(mocks.mergeIntoBranch).not.toHaveBeenCalled();

    await advancePublication("p1");
    expect(world.publication.status).toBe("your_turn");
    await answer("apply");
    await advancePublication("p1");
    expect(mocks.mergeIntoBranch).toHaveBeenCalledTimes(1);
    expect(world.fixes[0].status).toBe("applied");
  });

  it("修正セッションの質問へ回答すると、回答を指示に入れて直し直す", async () => {
    await advancePublication("p1");
    await applyReleaseFixReport("job1", "subpc", "succeeded", null, {
      outcome: "asked",
      question: { question: "どちらにしますか", options: [{ label: "案A" }, { label: "案B" }], recommended: 0 },
    });
    await advancePublication("p1");
    expect(world.publication).toMatchObject({ status: "your_turn", reason: "どちらにしますか" });

    await answer("a2");
    await advancePublication("p1");
    expect(mocks.requestFix).toHaveBeenCalledTimes(2);
    expect(world.fixes.at(-1)).toMatchObject({ userOrdered: true, status: "queued" });
    expect(world.fixes.at(-1)!.instruction).toContain("案B");
  });

  it("全体レビューの失敗は1回だけ自動でやり直し、だめなら聞く", async () => {
    world.records = verificationFor("frozen").map((r) => (r.kind === "ai_review" ? { ...r, state: "failed" } : r));
    await advancePublication("p1");
    expect(mocks.rerunReview).toHaveBeenCalledTimes(1);
    await advancePublication("p1");
    expect(world.questions.at(-1)).toMatchObject({ kind: "review_failed" });
    expect(mocks.requestFix).not.toHaveBeenCalled();

    await answer("skip_review");
    await advancePublication("p1");
    expect(world.publication).toMatchObject({ step: "version" });
  });

  it("質問で中止を選ぶと公開を中止する", async () => {
    world.fixes = [1, 2].map((n) => ({ id: `old${n}`, sequence: n, status: "failed", userOrdered: false, costUsd: 1, budgetUsd: 10 }));
    await advancePublication("p1");
    await answer("cancel");
    expect(world.publication).toMatchObject({ status: "cancelled" });
  });

  it("公開前の手作業は起票して聞き、Issueがcloseされるまで続けない", async () => {
    await advancePublication("p1");
    await applyReleaseFixReport("job1", "subpc", "succeeded", null, {
      outcome: "manual",
      manualSteps: [{ title: "Secretsを登録する", body: "手順" }],
    });
    await advancePublication("p1");
    expect(mocks.createIssue.mock.calls[0][3]).toMatchObject({ title: "[手作業] Secretsを登録する", labels: ["71.manual-step"] });
    expect(world.publication.status).toBe("your_turn");

    expect(await answer("done")).toMatchObject({ ok: false, message: expect.stringContaining("#99") });
    world.issueState = "closed";
    expect((await answer("done")).ok).toBe(true);
    expect(mocks.rerunReview).toHaveBeenCalledTimes(1);
  });

  it("公開前の手作業は、AIが進めている間は通知せず、完了確認まで済めば回答なしで続ける（#6838）", async () => {
    mocks.judgeManualWait.mockResolvedValue({ state: "ai" });
    await advancePublication("p1");
    await applyReleaseFixReport("job1", "subpc", "succeeded", null, {
      outcome: "manual",
      manualSteps: [{ title: "設定を確かめる", body: "手順" }],
    });
    mocks.push.mockClear();
    await advancePublication("p1");
    expect(world.publication.status).toBe("running");
    expect(mocks.push).not.toHaveBeenCalled();

    mocks.judgeManualWait.mockResolvedValue({ state: "user", reason: "#99: あなたの答えを待っています。" });
    await advancePublication("p1");
    expect(world.publication).toMatchObject({ status: "your_turn", reason: expect.stringContaining("#99") });
    expect(mocks.push).toHaveBeenCalledTimes(1);

    mocks.judgeManualWait.mockResolvedValue({ state: "done" });
    world.issueState = "closed";
    await advancePublication("p1");
    expect(world.questions[0]).toMatchObject({ answerKey: "done", answeredByUserId: null });
    expect(mocks.rerunReview).toHaveBeenCalledTimes(1);
  });

  it("全体レビューの免除は、対象が変われば解除して新しい候補のレビューを待つ", async () => {
    world.fixes = [1, 2].map((n) => ({ id: `old${n}`, sequence: n, status: "applied", userOrdered: false, costUsd: 1, budgetUsd: 10 }));
    await advancePublication("p1");
    await answer("defer");
    expect(world.publication.waivedReviewTarget).toBe("main1:frozen");

    world.main = "main2";
    world.versions.main2 = "1.0.0";
    world.compare["frozen...main2"] = { aheadBy: 1, files: [] };
    mocks.mergeIntoBranch.mockImplementation(async () => {
      world.head = "with-main";
      world.versions["with-main"] = "1.0.0";
      world.compare = {};
      return "merged";
    });
    world.records = [];
    await advancePublication("p1");
    expect(world.publication).toMatchObject({ waivedReview: false, step: "check", checkedSha: null });
    expect(mocks.dispatch).not.toHaveBeenCalled();
  });

  it("公開前の手作業の起票に失敗したら先へ進まず、次の呼び出しで起票して聞く", async () => {
    await advancePublication("p1");
    await applyReleaseFixReport("job1", "subpc", "succeeded", null, {
      outcome: "manual",
      manualSteps: [{ title: "Secretsを登録する", body: "手順" }],
    });
    world.records = verificationFor("frozen");
    mocks.createIssue.mockRejectedValueOnce(new Error("network"));
    await advancePublication("p1");
    expect(world.fixes[0].status).toBe("reporting");
    expect(world.questions).toHaveLength(0);
    expect(mocks.dispatch).not.toHaveBeenCalled();

    await advancePublication("p1");
    expect(world.fixes[0].status).toBe("manual");
    expect(world.questions).toHaveLength(1);
    expect(world.publication.status).toBe("your_turn");
    expect(mocks.dispatch).not.toHaveBeenCalled();
  });

  it("担当ではないホストの報告は保存しない", async () => {
    await advancePublication("p1");
    await applyReleaseFixReport("job1", "other", "succeeded", null, { outcome: "no_change" });
    expect(world.fixes[0].status).toBe("queued");
  });

  it("回答の後の操作が失敗したら質問は開いたままで、同じ回答をやり直せる", async () => {
    world.fixes = [1, 2].map((n) => ({ id: `old${n}`, sequence: n, status: "applied", userOrdered: false, costUsd: 1, budgetUsd: 10 }));
    await advancePublication("p1");
    mocks.createIssue.mockRejectedValueOnce(new Error("network"));
    await expect(answer("defer")).rejects.toThrow("network");
    expect(world.questions[0].answeredAt).toBeNull();
    expect((await answer("defer")).ok).toBe(true);
    expect(world.questions[0].answerKey).toBe("defer");
  });

  it("「この変更を外す」はPRの打ち消しを依頼する。含まれないPRは受け付けない", async () => {
    world.fixes = [1, 2].map((n) => ({ id: `old${n}`, sequence: n, status: "failed", userOrdered: false, costUsd: 1, budgetUsd: 10 }));
    await advancePublication("p1");
    expect(await answer("drop", "#1234")).toMatchObject({ ok: false, status: 400 });
    expect((await answer("drop", "#9")).ok).toBe(true);
    await advancePublication("p1");
    expect(world.fixes.at(-1)).toMatchObject({ mode: "drop", status: "queued", commits: "9".repeat(40), budgetUsd: 0 });
  });

  it("mainと競合したら解消を依頼し、解消できなければ止まる", async () => {
    world.records = verificationFor("frozen");
    await advancePublication("p1");
    world.main = "main2";
    world.compare["frozen...main2"] = { aheadBy: 1, files: [] };
    mocks.mergeIntoBranch.mockResolvedValue("conflict");
    await advancePublication("p1");
    expect(world.fixes.at(-1)).toMatchObject({ mode: "merge", status: "queued", commits: "main2" });

    await applyReleaseFixReport("job1", "subpc", "failed", "解消できません", {});
    await advancePublication("p1");
    expect(world.publication.status).toBe("your_turn");
    expect(mocks.requestFix).toHaveBeenCalledTimes(1);
  });

  it("中止したら、取り込んだ修正をdevelopへのPRにする", async () => {
    world.fixes = [{ id: "f1", sequence: 1, mode: "fix", status: "applied", headSha: SHA("1"), resultSha: SHA("2"), costUsd: 1, budgetUsd: 10 }];
    world.publication.pullRequestNumber = 10;
    await cancelPublication("p1");
    expect(mocks.deleteBranch).not.toHaveBeenCalled();
    expect(world.fixes.at(-1)).toMatchObject({ mode: "salvage", status: "queued", commits: `${SHA("1")}..${SHA("2")}` });

    await applyReleaseFixReport("job1", "subpc", "succeeded", null, { outcome: "pushed", resultSha: SHA("3") });
    await advanceActivePublications();
    expect(mocks.createPullRequest.mock.calls[0][3]).toMatchObject({ base: "develop", head: world.fixes.at(-1)!.pushBranch });
  });

  it("develop戻しの競合は解消してSHA指定でマージし、外した変更はdevelopへ戻す", async () => {
    const synced = SHA("5");
    world.publication.mergeSha = "mergesha";
    world.publication.step = "release";
    world.deploy = { id: 1, status: "completed", conclusion: "success", createdAt: "2026-01-01", headSha: "mergesha" };
    world.fixes = [{ id: "d1", sequence: 1, mode: "drop", status: "applied", headSha: SHA("1"), resultSha: SHA("2"), instruction: "外す", costUsd: 0, budgetUsd: 0 }];
    world.sync = { state: "unsynced", reason: "developと競合しています", autoMerge: { ok: false, waiting: false } };
    world.openPrs = [{ number: 20, head: { sha: SHA("4"), ref: "release-sync/main-abc" }, labels: [] }];
    world.branches.develop = SHA("d");
    world.mergeable = false;
    await advancePublication("p1");
    expect(world.fixes.at(-1)).toMatchObject({ mode: "sync", status: "queued", commits: SHA("d"), headSha: SHA("4") });

    const fix = world.fixes.at(-1)!;
    world.branches[fix.pushBranch as string] = SHA("3");
    world.compare[`${SHA("4")}...${SHA("3")}`] = { aheadBy: 1, files: [{ filename: "src/a.ts" }] };
    world.compare[`${SHA("d")}...${SHA("3")}`] = { aheadBy: 1, files: [{ filename: "src/a.ts" }] };
    await applyReleaseFixReport("job1", "subpc", "succeeded", null, { outcome: "pushed", resultSha: SHA("3") });
    mocks.mergeIntoBranch.mockImplementation(async () => {
      world.branches["release-sync/main-abc"] = synced;
      world.openPrs = [{ number: 20, head: { sha: synced, ref: "release-sync/main-abc" }, labels: [] }];
      world.mergeable = true;
      return "merged";
    });
    mocks.merge.mockImplementation(async () => {
      world.sync = { state: "synced" };
      return { sha: "syncmerge" };
    });
    // 必須チェックのまとめ役がまだ作られていない間はマージしない（#5786）
    developUnmet = [{ name: "lint-and-build" }];
    await advancePublication("p1");
    // 解消を取り込んだ後は、同期PRのCI待ちを「解消中」と出さない（#5878）
    expect(world.publication.step).toBe("release");
    expect(mocks.merge).not.toHaveBeenCalledWith("guchi-apps", "issue-deck", 20, "token", synced);
    developUnmet = [];
    await advancePublication("p1");
    expect(mocks.merge).toHaveBeenCalledWith("guchi-apps", "issue-deck", 20, "token", synced);
    expect(world.publication.status).toBe("done");
    expect(world.fixes.at(-1)).toMatchObject({ mode: "reapply", status: "queued", commits: `${SHA("1")}..${SHA("2")}` });
  });
});

describe("本番反映の失敗（#5715）", () => {
  /** 点検・版上げを通してmainへマージした状態にする */
  async function mergeToMain() {
    await advancePublication("p1");
    pushVersionCommit();
    await advancePublication("p1");
    expect(world.publication).toMatchObject({ step: "release", mergeSha: "mergesha" });
  }

  it("デプロイが失敗したら直すか戻すかを聞き、再実行が成功すれば質問を閉じて完了する", async () => {
    await mergeToMain();
    world.deploy = { id: 1, status: "completed", conclusion: "failure", createdAt: "2026-01-01", headSha: "mergesha", htmlUrl: "run1" };
    await advancePublication("p1");
    expect(world.publication).toMatchObject({ status: "your_turn" });
    expect(world.questions).toHaveLength(1);
    // deploy.ymlが前の版へのデプロイに対応していないので、選べるのは直す方だけ
    expect((world.questions[0].options as { key: string }[]).map((o) => o.key)).toEqual(["republish"]);

    world.deploy = { id: 2, status: "completed", conclusion: "success", createdAt: "2026-01-02", headSha: "mergesha" };
    await advancePublication("p1");
    expect(world.questions[0].answerKey).toBe("superseded");
    expect(world.publication).toMatchObject({ status: "done" });
  });

  it("再実行中は進行中にし、また失敗すれば「あなたの番」へ戻す（質問は増やさない。#5878）", async () => {
    await mergeToMain();
    world.deploy = { id: 1, status: "completed", conclusion: "failure", createdAt: "2026-01-01", headSha: "mergesha" };
    await advancePublication("p1");
    world.deploy = { id: 1, status: "in_progress", conclusion: "", createdAt: "2026-01-01", headSha: "mergesha" };
    await advancePublication("p1");
    expect(world.publication).toMatchObject({ status: "running" });
    world.deploy = { id: 1, status: "completed", conclusion: "failure", createdAt: "2026-01-01", headSha: "mergesha" };
    await advancePublication("p1");
    expect(world.publication).toMatchObject({ status: "your_turn", reasonKind: "question" });
    expect(world.questions).toHaveLength(1);
  });

  it("「前の版へ戻す」は前の版のタグでデプロイを起動し、成功を見届けて中止（戻した）で閉じる", async () => {
    world.deployText = rollbackable;
    await mergeToMain();
    world.deploy = { id: 1, status: "completed", conclusion: "failure", createdAt: "2026-01-01T00:00:00Z", headSha: "mergesha", htmlUrl: "run1" };
    await advancePublication("p1");
    const question = world.questions[0];
    expect((question.options as { key: string }[]).map((o) => o.key)).toEqual(["republish", "rollback"]);

    mocks.dispatch.mockClear();
    const result = await answerPublication("p1", { questionId: question.id as string, choice: "rollback", text: null, userId: "u1" });
    expect(result.ok).toBe(true);
    expect(mocks.dispatch).toHaveBeenCalledWith("guchi-apps", "issue-deck", "deploy.yml", "main", { rollback_ref: "v1.0.0", rollback_request: "p1" }, "token");
    expect(world.publication).toMatchObject({ rollbackTag: "v1.0.0", status: "running" });

    world.deploy = { id: 3, status: "completed", conclusion: "success", createdAt: new Date().toISOString(), headSha: "mergesha", htmlUrl: "run3", title: "rollback v1.0.0 p1" };
    await advancePublication("p1");
    expect(world.publication).toMatchObject({ status: "cancelled", activeKey: null });
    expect(String(world.publication.reason)).toContain("前の版v1.0.0へ戻しました");
  });

  it("戻すデプロイの起動に失敗したら、同じ回答をやり直せる", async () => {
    world.deployText = rollbackable;
    await mergeToMain();
    world.deploy = { id: 1, status: "completed", conclusion: "failure", createdAt: "2026-01-01T00:00:00Z", headSha: "mergesha", htmlUrl: "run1" };
    await advancePublication("p1");

    mocks.dispatch.mockReset().mockRejectedValueOnce(new GithubApiError(422, "rejected"));
    await expect(answer("rollback")).rejects.toThrow("rejected");
    expect(world.questions[0].answeredAt).toBeNull();
    await advancePublication("p1");
    expect(world.publication.status).toBe("your_turn");

    expect((await answer("rollback")).ok).toBe(true);
    expect(mocks.dispatch).toHaveBeenCalledTimes(2);
    expect(world.questions[0].answerKey).toBe("rollback");
  });

  it("「自動で直して再公開」は失敗した公開を引き継ぎで閉じ、mainから直す修正だけの公開を作る", async () => {
    await mergeToMain();
    world.deploy = { id: 1, status: "completed", conclusion: "failure", createdAt: "2026-01-01", headSha: "mergesha", htmlUrl: "run1" };
    await advancePublication("p1");
    const question = world.questions[0];

    const result = await answerPublication("p1", { questionId: question.id as string, choice: "republish", text: "ビルドだけ直して", userId: "u1" });
    expect(result.ok).toBe(true);
    expect(world.publication).toMatchObject({ status: "cancelled", activeKey: null });
    expect(world.created).toHaveLength(1);
    expect(world.created[0]).toMatchObject({ kind: "hotfix", frozenSha: "main1", originPublicationId: "p1", step: "fix" });
    const fix = world.fixes.at(-1)!;
    expect(fix).toMatchObject({ status: "pending", userOrdered: true });
    expect(String(fix.instruction)).toContain("失敗したジョブ: build");
    expect(String(fix.instruction)).toContain("利用者の指示: ビルドだけ直して");
  });
});

describe("稼働版の照合が無いrepoの本番反映（#6416）", () => {
  const success = { id: 1, status: "completed", conclusion: "success", createdAt: "2026-01-01T00:00:00Z", headSha: "mergesha", htmlUrl: "run1" };

  async function mergeToMain() {
    world.versionChecked = false;
    await advancePublication("p1");
    pushVersionCommit();
    await advancePublication("p1");
    expect(world.publication).toMatchObject({ step: "release", mergeSha: "mergesha" });
  }

  it("デプロイの成功後に稼働を聞き、「確認した」で完了する（理由だけで止まらない）", async () => {
    await mergeToMain();
    world.deploy = success;
    await advancePublication("p1");
    expect(world.publication).toMatchObject({ status: "your_turn", reasonKind: "question" });
    expect(world.questions).toHaveLength(1);
    expect(world.questions[0]).toMatchObject({ kind: "verify_production", headSha: "mergesha" });

    // 何度巡回しても質問は増えず、完了もしない
    await advancePublication("p1");
    expect(world.questions).toHaveLength(1);
    expect(world.publication.status).toBe("your_turn");

    const result = await answerPublication("p1", { questionId: world.questions[0].id as string, choice: "confirmed", text: null, userId: "u1" });
    expect(result.ok).toBe(true);
    await advancePublication("p1");
    expect(world.publication).toMatchObject({ status: "done", activeKey: null });
    expect(world.events).toContain("利用者の確認で稼働を確かめ、mainをdevelopへ戻しました");
    expect(mocks.push).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "done", confirmedByUser: true }));
  });

  it("開いている質問の案内が古ければ、同じ質問のまま今の文面へ書き換える（#6444）", async () => {
    await mergeToMain();
    world.deploy = success;
    await advancePublication("p1");
    const { id, question, detail } = world.questions[0];
    Object.assign(world.questions[0], { question: "古い質問", detail: "下のコマンドを実行します" });
    world.publication.reason = "古い質問";

    await advancePublication("p1");
    expect(world.questions).toHaveLength(1);
    expect(world.questions[0]).toMatchObject({ id, question, detail, answeredAt: null });
    expect(world.publication).toMatchObject({ status: "your_turn", reason: question });
  });

  it("確認の質問が開いている間にデプロイが再実行・失敗したら、質問を失敗の側へ切り替える", async () => {
    world.deployText = rollbackable;
    await mergeToMain();
    world.deploy = success;
    await advancePublication("p1");

    world.deploy = { ...success, status: "in_progress", conclusion: "" };
    await advancePublication("p1");
    expect(world.questions[0].answerKey).toBe("superseded");
    expect(world.publication.status).toBe("running");

    world.deploy = { ...success, conclusion: "failure" };
    await advancePublication("p1");
    expect(world.questions.at(-1)).toMatchObject({ kind: "deploy_failed", answeredAt: null });
    // 照合が無いと戻した版も確かめられないので、戻す選択肢は出さない
    expect((world.questions.at(-1)!.options as { key: string }[]).map((o) => o.key)).toEqual(["republish"]);

    world.deploy = { ...success, id: 2 };
    await advancePublication("p1");
    expect(world.questions.filter((q) => q.kind === "deploy_failed").at(-1)!.answerKey).toBe("superseded");
    expect(world.questions.at(-1)).toMatchObject({ kind: "verify_production", answeredAt: null });
    expect(world.publication.status).toBe("your_turn");
  });

  it("「動いていない」は症状を必須にし、症状を渡して修正だけの公開を作る", async () => {
    await mergeToMain();
    world.deploy = success;
    await advancePublication("p1");
    const id = world.questions[0].id as string;

    expect((await answerPublication("p1", { questionId: id, choice: "republish", text: null, userId: "u1" })).ok).toBe(false);
    expect((await answerPublication("p1", { questionId: id, choice: null, text: "動いていました", userId: "u1" })).ok).toBe(false);
    expect(world.questions[0].answeredAt).toBeNull();

    const result = await answerPublication("p1", { questionId: id, choice: "republish", text: "トップが500になる", userId: "u1" });
    expect(result.ok).toBe(true);
    expect(world.created[0]).toMatchObject({ kind: "hotfix", originPublicationId: "p1" });
    const instruction = String(world.fixes.at(-1)!.instruction);
    expect(instruction).toContain("利用者が本番で正しく動いていないと報告しました");
    expect(instruction).toContain("利用者が報告した症状: トップが500になる");
    expect(instruction).not.toContain("失敗したジョブ");
    // デプロイは成功しているので、履歴に「失敗」とは残さない（#6422）
    expect(world.publication.reason).toContain("本番で正しく動いていないと報告されたため");
    expect(world.events.join("\n")).toContain("本番で正しく動いていない症状を直す公開を開始しました");
    expect(world.events.join("\n")).not.toContain("本番デプロイの失敗");
  });
});

describe("止めない改善（#5745）", () => {
  const failedDeploy = { id: 1, status: "completed", conclusion: "failure", createdAt: "2026-01-01T00:00:00Z", headSha: "mergesha", htmlUrl: "run1" };
  const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000);

  /** 戻すデプロイの起動が、成否の分からない失敗で終わった状態にする */
  async function ambiguousRollback() {
    world.deployText = rollbackable;
    await advancePublication("p1");
    pushVersionCommit();
    await advancePublication("p1");
    world.deploy = { ...failedDeploy };
    await advancePublication("p1");
    mocks.dispatch.mockReset().mockRejectedValueOnce(new GithubApiError(502, "bad gateway"));
    await expect(answer("rollback")).rejects.toThrow("bad gateway");
  }

  it("起動直後の再回答は二重に起動せず、時間をおけば起動し直せる", async () => {
    await ambiguousRollback();
    expect(await answer("rollback")).toMatchObject({ ok: false });
    expect(mocks.dispatch).toHaveBeenCalledTimes(1);

    world.publication.rollbackRequestedAt = minutesAgo(6);
    expect((await answer("rollback")).ok).toBe(true);
    expect(mocks.dispatch).toHaveBeenCalledTimes(2);
  });

  it("戻すデプロイが起動していなければ、再実行の成功で完了する", async () => {
    await ambiguousRollback();
    world.deploy = { ...failedDeploy, conclusion: "success" };
    await advancePublication("p1");
    expect(world.publication.status).toBe("your_turn");

    world.publication.rollbackRequestedAt = minutesAgo(6);
    await advancePublication("p1");
    expect(world.publication).toMatchObject({ status: "done", rollbackTag: null });
    expect(world.questions[0].answerKey).toBe("superseded");
  });

  it("失敗に見えた起動が実行されていれば、回答なしで見届ける", async () => {
    await ambiguousRollback();
    world.deploy = { ...failedDeploy, id: 3, conclusion: "success", createdAt: new Date().toISOString(), title: "rollback v1.0.0 p1" };
    await advancePublication("p1");
    expect(world.publication).toMatchObject({ status: "cancelled" });
    expect(String(world.publication.reason)).toContain("前の版v1.0.0へ戻しました");
  });

  it("同じSHAの別のデプロイは、戻すデプロイが起動したと数えない", async () => {
    await ambiguousRollback();
    world.deploy = { ...failedDeploy, id: 3, conclusion: "success", createdAt: new Date().toISOString(), title: "Deploy to Production" };
    world.publication.rollbackRequestedAt = minutesAgo(6);
    expect((await answer("rollback")).ok).toBe(true);
    expect(mocks.dispatch).toHaveBeenCalledTimes(2);
  });

  it("同じ題でも手順が違う手作業は、別のIssueにする", async () => {
    await advancePublication("p1");
    const context = { owner: "guchi-apps", repo: "issue-deck", token: "token" };
    const publication = { ...world.publication } as unknown as Parameters<typeof fileManualTasks>[1];
    await fileManualTasks(context, publication, [{ title: "登録", body: "手順A" }]);
    await fileManualTasks(context, publication, [{ title: "登録", body: "手順B" }]);
    const markers = mocks.createIssue.mock.calls.map((c) => String(c[3].body).match(/publication-manual:\w+/)?.[0]);
    expect(mocks.createIssue).toHaveBeenCalledTimes(2);
    expect(new Set(markers).size).toBe(2);
  });

  it("修正だけの公開は、PR作成前の手作業を「完了した」と答えたら修正を作り直す", async () => {
    Object.assign(world.publication, { kind: "hotfix", step: "fix", pullRequestNumber: null });
    world.fixes = [{ id: "f1", sequence: 1, mode: "fix", status: "manual", instruction: "直す", costUsd: 1, budgetUsd: 10 }];
    world.questions = [{ id: "q1", publicationId: "p1", fixId: "f1", answerKey: "done", answeredAt: new Date() }];
    await advancePublication("p1");
    expect(world.fixes).toHaveLength(2);
    expect(world.fixes[1]).toMatchObject({ status: "queued", userOrdered: true });
    expect(String(world.fixes[1].instruction)).toContain("直す");
  });

  it.each([
    ["稼働確認の報告から出し直した公開は、デプロイ失敗の入口を案内しない", [{ publicationId: "p0", kind: "verify_production", answerKey: "republish", answeredAt: new Date() }], "症状をIssueにして直し"],
    ["デプロイ失敗から出し直した公開は、デプロイ失敗の入口を案内する", [], "もう一度デプロイ失敗から直してください"],
  ])("修正が作れなかったとき: %s（#6422）", async (_, questions, guide) => {
    Object.assign(world.publication, { kind: "hotfix", step: "fix", pullRequestNumber: null, originPublicationId: "p0", frozenSha: "frozen" });
    world.questions = questions;
    await advancePublication("p1");
    expect(world.publication).toMatchObject({ status: "your_turn", reasonKind: "no_resume" });
    expect(String(world.publication.reason)).toContain(guide);
  });

  it("公開後に対応することは、2回目以降を同じIssueへ追記する", async () => {
    await advancePublication("p1");
    const context = { owner: "guchi-apps", repo: "issue-deck", token: "token" };
    const publication = { ...world.publication } as unknown as Parameters<typeof filePostRelease>[1];
    await filePostRelease(context, publication, { suggestions: [], notes: [{ title: "一つ目", body: "a" }] });
    await filePostRelease(context, publication, { suggestions: [], notes: [{ title: "二つ目", body: "b" }] });
    expect(mocks.createIssue).toHaveBeenCalledTimes(1);
    expect(mocks.updateIssue).toHaveBeenCalledTimes(1);
    expect(mocks.updateIssue.mock.calls[0][4].body).toMatch(/一つ目[\s\S]*二つ目/);
  });

  it("後処理がGitHubに拒まれ続けても、通知は1回だけ", async () => {
    world.records = withFindings("frozen");
    await advancePublication("p1");
    await applyReleaseFixReport("job1", "subpc", "succeeded", null, { outcome: "manual", manualSteps: [{ title: "登録", body: "手順" }] });
    mocks.createIssue.mockRejectedValue(new GithubApiError(422, "rejected"));
    await advancePublication("p1");
    await advancePublication("p1");
    await advancePublication("p1");
    expect(mocks.push).toHaveBeenCalledTimes(1);
    expect(world.publication).toMatchObject({ status: "your_turn", step: "fix" });
  });

  it("終わった公開の後始末が拒まれたら打ち切って、1回だけ知らせる", async () => {
    world.publication.status = "done";
    world.fixes = [{ id: "f1", publicationId: "p1", sequence: 1, mode: "reapply", status: "reporting", report: { outcome: "pushed", postRelease: [] }, pushBranch: "release-fix/1-1", instruction: "戻す", costUsd: 0, budgetUsd: 0 }];
    mocks.createPullRequest.mockRejectedValue(new GithubApiError(422, "rejected"));
    mocks.createIssue.mockRejectedValue(new GithubApiError(422, "disabled"));
    await advanceActivePublications();
    await advanceActivePublications();
    expect(world.fixes[0].status).toBe("failed");
    expect(mocks.createPullRequest).toHaveBeenCalledTimes(1);
    expect(mocks.push).toHaveBeenCalledTimes(1);
  });

  it("結果の未着を確定する直前に届いた報告は上書きしない", async () => {
    world.records = withFindings("frozen");
    await advancePublication("p1");
    const read = { ...world.fixes[0] };
    Object.assign(world.fixes[0], { status: "reporting" });
    const step = await progressFix({ owner: "o", repo: "r", token: "t" }, world.publication as never, { ...read, jobId: null } as never, {
      prNumber: 10,
      baseSha: "main1",
      headSha: "frozen",
    });
    expect(step).toEqual({ kind: "wait" });
    expect(world.fixes[0].status).toBe("reporting");
  });
});

describe("止めない改善（#5748）", () => {
  const failedDeploy = { id: 1, status: "completed", conclusion: "failure", createdAt: "2026-01-01T00:00:00Z", headSha: "mergesha", htmlUrl: "run1" };
  const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000);

  async function deployFailed() {
    world.deployText = rollbackable;
    await advancePublication("p1");
    pushVersionCommit();
    await advancePublication("p1");
    world.deploy = { ...failedDeploy };
    await advancePublication("p1");
    expect(world.questions).toHaveLength(1);
  }

  it("戻すデプロイが失敗したら、記録を消して「デプロイ失敗」の質問を出し直す", async () => {
    await deployFailed();
    expect((await answer("rollback")).ok).toBe(true);
    world.deploy = { ...failedDeploy, id: 3, createdAt: new Date().toISOString(), htmlUrl: "run3", title: "rollback v1.0.0 p1" };
    await advancePublication("p1");
    expect(world.publication).toMatchObject({ status: "your_turn", rollbackTag: null, rollbackRequestedAt: null });
    expect(world.questions).toHaveLength(2);
    const again = world.questions[1];
    expect(again.answeredAt).toBeNull();
    expect(String(again.question)).toContain("前の版へのデプロイが失敗しました");
    expect((again.options as { key: string }[]).map((o) => o.key)).toEqual(["republish", "rollback"]);
  });

  it("戻すデプロイが始まらないまま時間が過ぎたら、質問を出し直す", async () => {
    await deployFailed();
    expect((await answer("rollback")).ok).toBe(true);
    world.publication.rollbackRequestedAt = minutesAgo(16);
    await advancePublication("p1");
    expect(world.publication).toMatchObject({ status: "your_turn", rollbackTag: null });
    expect(String(world.questions[1].question)).toContain("始まりませんでした");
  });

  it("戻すデプロイの起動の成否が分からない間は、「自動で直して再公開」を受け付けない", async () => {
    await deployFailed();
    mocks.dispatch.mockReset().mockRejectedValueOnce(new GithubApiError(502, "bad gateway"));
    await expect(answer("rollback")).rejects.toThrow("bad gateway");

    expect(await answer("republish")).toMatchObject({ ok: false });
    expect(world.created).toHaveLength(0);

    // 起動していたなら、直す方は選ばせない
    world.deploy = { ...failedDeploy, id: 3, status: "in_progress", createdAt: new Date().toISOString(), title: "rollback v1.0.0 p1" };
    world.publication.rollbackRequestedAt = minutesAgo(6);
    expect(await answer("republish")).toMatchObject({ ok: false });

    // 起動していないと確かめられれば、直す方へ進める
    world.deploy = { ...failedDeploy };
    expect((await answer("republish")).ok).toBe(true);
    expect(world.created).toHaveLength(1);
  });

  it("headが同じでbaseだけ変わったら、点検結果から出した古い質問を閉じる", async () => {
    await advancePublication("p1");
    world.questions.push({ id: "q-old", publicationId: "p1", kind: "exhausted", headSha: "frozen", question: "古い", options: [], answeredAt: null });
    world.main = "main2";
    await advancePublication("p1");
    expect(world.questions.find((q) => q.id === "q-old")).toMatchObject({ answerKey: "superseded" });
    expect(world.publication.reason).not.toBe("古い");
  });

  it("baseが変わっても、仕様の選び方の質問は残す", async () => {
    await advancePublication("p1");
    world.questions.push({ id: "q-choice", publicationId: "p1", kind: "choice", headSha: "frozen", question: "どちらにしますか", options: [], answeredAt: null });
    world.main = "main2";
    await advancePublication("p1");
    expect(world.questions.find((q) => q.id === "q-choice")?.answeredAt).toBeNull();
  });

  it("「後で直して公開」の起票は、同じheadで内容の違う指摘を既存Issueへ追記する", async () => {
    await advancePublication("p1");
    const context = { owner: "guchi-apps", repo: "issue-deck", token: "token" };
    const publication = { ...world.publication } as unknown as Parameters<typeof fileFollowUp>[1];
    const first = await fileFollowUp(context, publication, { key: "deferred-frozen", title: "公開後に直す", body: "指摘A" });
    const again = await fileFollowUp(context, publication, { key: "deferred-frozen", title: "公開後に直す", body: "指摘A" });
    expect(mocks.updateIssue).not.toHaveBeenCalled();
    const second = await fileFollowUp(context, publication, { key: "deferred-frozen", title: "公開後に直す", body: "指摘B" });
    expect(mocks.createIssue).toHaveBeenCalledTimes(1);
    expect(again.issueNumber).toBe(first.issueNumber);
    expect(second.issueNumber).toBe(first.issueNumber);
    expect(mocks.updateIssue).toHaveBeenCalledTimes(1);
    expect(mocks.updateIssue.mock.calls[0][4].body).toMatch(/指摘A[\s\S]*指摘B/);
  });
});

describe("kakitoriの公開はTestFlightへの配布とReleaseで完了する（#6447）", () => {
  const success = { id: 1, status: "completed", conclusion: "success", createdAt: "2026-01-01T00:00:00Z", headSha: "mergesha", htmlUrl: "run1" };

  beforeEach(() => {
    Object.assign(world.publication, { repositoryFullName: "guchi-apps/kakitori", step: "release", mergeSha: "mergesha", version: "1.0.1" });
    // kakitoriはdeploy.ymlを持たない
    world.deployText = null as unknown as string;
  });

  it("配布とReleaseがそろえば、利用者に聞かずに完了する", async () => {
    world.deploy = success;
    world.releasePublished = true;
    await advancePublication("p1");
    expect(world.publication).toMatchObject({ status: "done" });
    expect(world.questions).toHaveLength(0);
    expect(world.events).toContain("TestFlightへの配布とReleaseの公開を確認し、mainをdevelopへ戻しました");
  });

  it("開いている稼働確認の質問は閉じて先へ進む", async () => {
    world.publication.status = "your_turn";
    world.questions.push({ id: "q1", publicationId: "p1", kind: "verify_production", headSha: "mergesha", answeredAt: null, answerKey: null, question: "確かめてください" });
    world.deploy = success;
    world.releasePublished = true;
    await advancePublication("p1");
    expect(world.questions[0].answerKey).toBe("superseded");
    expect(world.publication.status).toBe("done");
  });

  it("Releaseが無いまま稼働確認を聞いている公開は質問を残し、「確認した」の回答で完了する", async () => {
    world.publication.status = "your_turn";
    world.questions.push({ id: "q1", publicationId: "p1", kind: "verify_production", headSha: "mergesha", answeredAt: null, answerKey: null, question: "確かめてください" });
    world.deploy = success;
    world.releasePublished = false;
    await advancePublication("p1");
    expect(world.questions).toHaveLength(1);
    // 以前の案内（TestFlightでの確かめ方）をdeploy.yml向けの汎用文へ書き換えない（#6455）
    expect(world.questions[0]).toMatchObject({ kind: "verify_production", answeredAt: null, question: "確かめてください" });
    expect(world.publication).toMatchObject({ status: "your_turn", reason: "確かめてください" });

    Object.assign(world.questions[0], { answeredAt: new Date(), answerKey: "confirmed" });
    world.publication.status = "running";
    await advancePublication("p1");
    expect(world.publication.status).toBe("done");
  });

  it("開いた稼働確認に「動いていない」と答えても、直し方の指示に本番デプロイの成功を書かない（#6455）", async () => {
    world.publication.status = "your_turn";
    world.questions.push({ id: "q1", publicationId: "p1", kind: "verify_production", headSha: "mergesha", answeredAt: null, answerKey: null, question: "確かめてください", options: [{ key: "confirmed", label: "確認した" }, { key: "republish", label: "動いていない" }] });
    world.deploy = success;
    const result = await answerPublication("p1", { questionId: "q1", choice: "republish", text: "文字が入らない", userId: "u1" });
    expect(result.ok).toBe(true);
    const instruction = String(world.fixes.at(-1)!.instruction);
    expect(instruction).toContain("このアプリに本番デプロイはありません");
    expect(instruction).not.toContain("本番デプロイは成功");
  });

  it("配布が失敗したら完了にせず、直し方の指示へios-testflight.ymlの失敗ログを渡す", async () => {
    world.deploy = { ...success, conclusion: "failure" };
    await advancePublication("p1");
    expect(world.publication.status).toBe("your_turn");
    expect(world.questions[0]).toMatchObject({ kind: "deploy_failed" });
    expect(String(world.questions[0].question)).toContain("TestFlightへの配布が失敗しました");

    const result = await answerPublication("p1", { questionId: world.questions[0].id as string, choice: "republish", text: null, userId: "u1" });
    expect(result.ok).toBe(true);
    expect(String(world.fixes.at(-1)!.instruction)).toContain("Error: build failed");
  });
});

describe("deploy.ymlの外で配備するアプリの本番反映（#6501）", () => {
  const status = (state: string, createdAt = new Date().toISOString(), description: string | null = null) => ({ state, createdAt, description });
  const old = "2026-01-01T00:00:00Z";

  beforeEach(() => {
    Object.assign(world.publication, { repositoryFullName: "guchi-apps/clip-hive", step: "release", mergeSha: "mergesha", version: "1.0.1" });
    world.versionChecked = false;
    world.deploy = { id: 1, status: "completed", conclusion: "success", createdAt: new Date().toISOString(), headSha: "mergesha", htmlUrl: "run1" };
  });

  it("配備の結果を待ち、成功が届けば聞かずに完了する", async () => {
    await advancePublication("p1");
    expect(world.publication.status).toBe("running");
    world.commitStatus = status("pending");
    await advancePublication("p1");
    expect(world.publication.status).toBe("running");

    world.commitStatus = status("success");
    await advancePublication("p1");
    expect(world.publication).toMatchObject({ status: "done", activeKey: null });
    expect(world.questions).toHaveLength(0);
    expect(mocks.push).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "done", confirmedByUser: false }));
  });

  it("結果が届かなければ聞き、後から届いた成功で質問を閉じて完了する", async () => {
    world.deploy!.createdAt = old;
    await advancePublication("p1");
    expect(world.questions).toHaveLength(1);
    expect(world.questions[0]).toMatchObject({ kind: "verify_production", answeredAt: null });
    expect(String(world.questions[0].question)).toContain("サブPCから本番の配備結果が届いていません");

    world.commitStatus = status("success");
    await advancePublication("p1");
    expect(world.questions[0].answerKey).toBe("superseded");
    expect(world.publication.status).toBe("done");
  });

  it("配備の失敗はやり直し方を添えて聞き、期限後のやり直しも見届ける", async () => {
    world.deploy!.createdAt = old;
    world.commitStatus = status("failure", old, "ビルド で失敗しました");
    await advancePublication("p1");
    expect(world.questions[0]).toMatchObject({ kind: "deploy_failed", answeredAt: null });
    expect(String(world.questions[0].question)).toContain("ビルド で失敗しました");
    expect(String(world.questions[0].detail)).toContain("deploy.sh --retry v1.0.1");

    world.commitStatus = status("pending");
    await advancePublication("p1");
    expect(world.publication.status).toBe("running");
    expect(world.questions).toHaveLength(1);
    expect(world.questions[0].answeredAt).toBeNull();

    world.commitStatus = status("success");
    await advancePublication("p1");
    expect(world.publication.status).toBe("done");
  });

  it("「自動で直して再公開」の指示に、配備先で失敗しログが無いことを書く", async () => {
    world.commitStatus = status("failure", old, "ビルド で失敗しました");
    await advancePublication("p1");
    const result = await answerPublication("p1", { questionId: world.questions[0].id as string, choice: "republish", text: null, userId: "u1" });
    expect(result.ok).toBe(true);
    const instruction = String(world.fixes.at(-1)!.instruction);
    expect(instruction).toContain("サブPCでの本番の配備が失敗しました");
    expect(instruction).toContain("ビルド で失敗しました");
  });

  it("commit statusを読めないときは、聞かず完了もせず次の巡回でやり直す", async () => {
    world.deploy!.createdAt = old;
    world.commitStatus = new Error("GitHub API request failed: 502");
    await advancePublication("p1").catch(() => undefined);
    expect(world.questions).toHaveLength(0);
    expect(world.publication.status).toBe("running");
  });
});
