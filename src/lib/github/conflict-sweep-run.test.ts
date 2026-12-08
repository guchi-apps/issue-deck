import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const findMany = vi.fn();
const getInstallationToken = vi.fn();
const fetchOpenPullRequests = vi.fn();
const fetchPullRequestCiStates = vi.fn();
const fetchRepairWorkflowAvailability = vi.fn();
const fetchCheckUserIssueReasons = vi.fn();
const fetchLatestConflictRepairRuns = vi.fn();
const recordPullRequestRepairRun = vi.fn();
const settleResolvedConflictRepairRuns = vi.fn();
const dispatchWorkflow = vi.fn();
const fetchIssueTimeline = vi.fn();
const removeIssueLabel = vi.fn();
const createComment = vi.fn();

const findReleaseFixSeries = vi.fn(async () => [] as { repositoryFullName: string; issueNumber: number }[]);

vi.mock("@/lib/db", () => ({
  db: {
    releaseFixSeries: { findMany: () => findReleaseFixSeries() },
    repository: {
      get findMany() {
        return findMany;
      },
    },
  },
}));

vi.mock("@/lib/github/app-auth", () => ({
  get getInstallationToken() {
    return getInstallationToken;
  },
}));

vi.mock("@/lib/github/pull-requests-api", () => ({
  get fetchOpenPullRequests() {
    return fetchOpenPullRequests;
  },
}));

vi.mock("@/lib/github/release-api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/github/release-api")>();
  return {
    ...actual,
    get fetchPullRequestCiStates() {
      return fetchPullRequestCiStates;
    },
  };
});

vi.mock("@/lib/github/repair-workflow-cache", () => ({
  get fetchRepairWorkflowAvailability() {
    return fetchRepairWorkflowAvailability;
  },
}));

vi.mock("@/lib/pull-request-check-user", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/pull-request-check-user")>();
  return {
    ...actual,
    get fetchCheckUserIssueReasons() {
      return fetchCheckUserIssueReasons;
    },
  };
});

vi.mock("@/lib/github/pull-request-repair-run", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/github/pull-request-repair-run")>();
  return {
    ...actual,
    get fetchLatestConflictRepairRuns() {
      return fetchLatestConflictRepairRuns;
    },
    get recordPullRequestRepairRun() {
      return recordPullRequestRepairRun;
    },
    get settleResolvedConflictRepairRuns() {
      return settleResolvedConflictRepairRuns;
    },
  };
});

vi.mock("@/lib/github/issues-api", () => ({
  get fetchIssueTimeline() {
    return fetchIssueTimeline;
  },
  get removeIssueLabel() {
    return removeIssueLabel;
  },
  get createComment() {
    return createComment;
  },
}));

const rerunPullRequestAutoMerge = vi.hoisted(() => vi.fn(async () => ({ ok: true })));
vi.mock("@/lib/github/pull-request-auto-merge-rerun", () => ({ rerunPullRequestAutoMerge }));

vi.mock("@/lib/github/workflow-dispatch", () => ({
  get dispatchWorkflow() {
    return dispatchWorkflow;
  },
}));

import { CONFLICT_RESOLVE_WORKFLOW_FILE, PR_REPAIR_WORKFLOW_FILE } from "@/lib/github/pull-request-repair";

import { resetConflictSweepIntervalForTest, runConflictSweep } from "./conflict-sweep-run";

const MYROOM = {
  id: "repo-myroom",
  fullName: "guchi-apps/myroom",
  ownerLogin: "guchi-apps",
  name: "myroom",
  installation: { installationId: 111 },
};

function openPullRequest(overrides: Record<string, unknown> = {}) {
  return {
    number: 191,
    draft: false,
    base: { ref: "develop" },
    head: { ref: "issue-109", sha: "abc" },
    ...overrides,
  };
}

describe("runConflictSweep", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetConflictSweepIntervalForTest();
    delete process.env.CONFLICT_SWEEP_INTERVAL_MINUTES;
    findMany.mockResolvedValue([MYROOM]);
    getInstallationToken.mockResolvedValue("token");
    fetchOpenPullRequests.mockResolvedValue([openPullRequest()]);
    // mergeable=false（コンフリクト）
    fetchPullRequestCiStates.mockResolvedValue(
      new Map([["guchi-apps/myroom#191", { ciState: "success", mergeable: false }]]),
    );
    fetchRepairWorkflowAvailability.mockResolvedValue({ conflict: "available" });
    fetchCheckUserIssueReasons.mockResolvedValue(new Map());
    fetchLatestConflictRepairRuns.mockResolvedValue(new Map());
    recordPullRequestRepairRun.mockResolvedValue(undefined);
    settleResolvedConflictRepairRuns.mockResolvedValue(0);
    dispatchWorkflow.mockResolvedValue(undefined);
    fetchIssueTimeline.mockResolvedValue([]);
    removeIssueLabel.mockResolvedValue([]);
    createComment.mockResolvedValue({});
  });

  afterEach(() => {
    delete process.env.CONFLICT_SWEEP_INTERVAL_MINUTES;
  });

  it("同一repoのバンプPRはpr_numberで汎用修復を起動する", async () => {
    fetchOpenPullRequests.mockResolvedValue([openPullRequest({
      head: { ref: "release/v4.16.2", sha: "abc", repo: { full_name: MYROOM.fullName } },
    })]);
    const result = await runConflictSweep();
    expect(dispatchWorkflow).toHaveBeenCalledWith("guchi-apps", "myroom", PR_REPAIR_WORKFLOW_FILE,
      "develop", { pr_number: "191", mode: "conflict" }, "token");
    expect(result.dispatched[0].issueNumber).toBeNull();
    expect(fetchCheckUserIssueReasons).toHaveBeenCalledWith([{ repositoryId: MYROOM.id, issueNumbers: [] }]);
  });

  it("forkのバンプPRは起動しない", async () => {
    fetchOpenPullRequests.mockResolvedValue([openPullRequest({
      head: { ref: "release/v4.16.2", sha: "abc", repo: { full_name: "other/myroom" } },
    })]);
    await runConflictSweep();
    expect(dispatchWorkflow).not.toHaveBeenCalled();
  });

  it("バンプPRのcheck-userラベルを尊重する", async () => {
    fetchOpenPullRequests.mockResolvedValue([openPullRequest({
      head: { ref: "release/v4.16.2", sha: "abc", repo: { full_name: MYROOM.fullName } },
      labels: [{ name: "00.check-user" }],
    })]);
    expect((await runConflictSweep()).skipped.check_user).toBe(1);
    expect(dispatchWorkflow).not.toHaveBeenCalled();
  });

  it("コンフリクトしているPRのコンフリクト解消ワークフローを起動し、実行中として記録する", async () => {
    const result = await runConflictSweep();

    expect(result.swept).toBe(true);
    expect(result.conflicting).toBe(1);
    expect(result.dispatched).toEqual([
      { repositoryFullName: "guchi-apps/myroom", pullRequestNumber: 191, issueNumber: "109" },
    ]);
    expect(dispatchWorkflow).toHaveBeenCalledWith(
      "guchi-apps",
      "myroom",
      CONFLICT_RESOLVE_WORKFLOW_FILE,
      "develop",
      { issue_number: "109" },
      "token",
    );
    expect(recordPullRequestRepairRun).toHaveBeenCalledWith(
      expect.objectContaining({
        repositoryFullName: "guchi-apps/myroom",
        pullRequestNumber: 191,
        kind: "conflict",
        status: "running",
      }),
    );
  });

  it("コンフリクトしていなければコンフリクト判定までで終わり、何も起動しない", async () => {
    fetchPullRequestCiStates.mockResolvedValue(
      new Map([["guchi-apps/myroom#191", { ciState: "success", mergeable: true }]]),
    );

    const result = await runConflictSweep();

    expect(result.conflicting).toBe(0);
    expect(dispatchWorkflow).not.toHaveBeenCalled();
    // 確認待ちの解除（#4924）のためにDBは1回引くが、確認待ちでなければGitHubのコメントは取らない。
    expect(fetchCheckUserIssueReasons).toHaveBeenCalledTimes(1);
    expect(fetchLatestConflictRepairRuns).not.toHaveBeenCalled();
    expect(fetchIssueTimeline).not.toHaveBeenCalled();
  });

  // 終了の報告が届かないままの行を残すと、そのPRが再びコンフリクトしても`repair_running`で
  // 6時間起動しなくなる（#2165）。
  it("コンフリクトが解消されたPRの「実行中」の行を終わったことにする", async () => {
    fetchPullRequestCiStates.mockResolvedValue(
      new Map([["guchi-apps/myroom#191", { ciState: "success", mergeable: true }]]),
    );

    await runConflictSweep();

    expect(settleResolvedConflictRepairRuns).toHaveBeenCalledWith(
      [{ repositoryFullName: "guchi-apps/myroom", pullRequestNumber: 191 }],
      expect.any(Date),
    );
  });

  it("コンフリクトしたままのPRの行は終わったことにしない", async () => {
    await runConflictSweep();

    expect(settleResolvedConflictRepairRuns).toHaveBeenCalledWith([], expect.any(Date));
  });

  it("issue-<番号>→develop以外のPRはコンフリクト判定すら取りに行かない", async () => {
    fetchOpenPullRequests.mockResolvedValue([
      openPullRequest({ number: 900, base: { ref: "main" }, head: { ref: "develop", sha: "x" } }),
    ]);

    const result = await runConflictSweep();

    expect(result.skipped.no_auto_workflow).toBe(1);
    expect(fetchPullRequestCiStates).not.toHaveBeenCalled();
    expect(dispatchWorkflow).not.toHaveBeenCalled();
  });

  it("コンフリクト解消ワークフローが配られていないリポジトリでは起動しない", async () => {
    fetchRepairWorkflowAvailability.mockResolvedValue({ conflict: "unsupported" });

    const result = await runConflictSweep();

    expect(result.skipped.workflow_missing).toBe(1);
    expect(dispatchWorkflow).not.toHaveBeenCalled();
  });

  it("起動に失敗しても巡回は続き、失敗として数える", async () => {
    dispatchWorkflow.mockRejectedValue(new Error("boom"));

    const result = await runConflictSweep();

    expect(result.swept).toBe(true);
    expect(result.dispatched).toEqual([]);
    expect(result.skipped.dispatch_failed).toBe(1);
    expect(recordPullRequestRepairRun).not.toHaveBeenCalled();
  });

  it("起動に失敗したPRへは、待ち時間のあいだ投げ直さない", async () => {
    // `workflow_dispatch`に`issue_number`入力を持たない世代のcallerを置いたままのリポジトリへは
    // 常に422が返る。覚えておかないと巡回のたびに投げ続けることになる。
    dispatchWorkflow.mockRejectedValue(new Error("422"));
    await runConflictSweep();
    expect(dispatchWorkflow).toHaveBeenCalledTimes(1);

    const result = await runConflictSweep({ force: true });

    expect(dispatchWorkflow).toHaveBeenCalledTimes(1);
    expect(result.skipped.recent_failure).toBe(1);
  });

  it("一度起動できれば失敗の記録は消える", async () => {
    dispatchWorkflow.mockRejectedValueOnce(new Error("boom"));
    await runConflictSweep();
    // 待ち時間を跨いだ次の巡回で成功させる。
    await runConflictSweep({
      force: true,
      now: new Date(Date.now() + 31 * 60_000),
    });
    expect(dispatchWorkflow).toHaveBeenCalledTimes(2);

    const result = await runConflictSweep({ force: true });

    expect(result.dispatched).toHaveLength(1);
    expect(dispatchWorkflow).toHaveBeenCalledTimes(3);
  });

  it("1リポジトリのPR取得に失敗しても他のリポジトリの巡回は続く", async () => {
    const carCare = { ...MYROOM, id: "repo-car-care", fullName: "guchi-apps/car-care", name: "car-care" };
    findMany.mockResolvedValue([carCare, MYROOM]);
    fetchOpenPullRequests.mockImplementation(async (_owner: string, repo: string) => {
      if (repo === "car-care") throw new Error("boom");
      return [openPullRequest()];
    });

    const result = await runConflictSweep();

    expect(result.failedRepositories).toEqual(["guchi-apps/car-care"]);
    expect(result.dispatched).toHaveLength(1);
  });

  it("間隔に達していない再呼び出しは巡回しない", async () => {
    await runConflictSweep();
    findMany.mockClear();

    const result = await runConflictSweep();

    expect(result.swept).toBe(false);
    expect(findMany).not.toHaveBeenCalled();
  });

  it("forceを指定すれば間隔を無視して巡回する", async () => {
    await runConflictSweep();
    findMany.mockClear();

    const result = await runConflictSweep({ force: true });

    expect(result.swept).toBe(true);
    expect(findMany).toHaveBeenCalled();
  });

  it("間隔に0を指定すると巡回そのものを止める", async () => {
    process.env.CONFLICT_SWEEP_INTERVAL_MINUTES = "0";

    const result = await runConflictSweep();

    expect(result).toMatchObject({ swept: false, disabled: true });
    expect(findMany).not.toHaveBeenCalled();
  });

  describe("コンフリクトが消えたPRの確認待ちを外す（#4924）", () => {
    const BOT = { login: "github-actions[bot]" };
    const CONFLICT_COMMENT = {
      event: "commented",
      body: "解消しました\n\n<!-- issue-deck-source:claude-conflict-resolve -->",
      actor: BOT,
    };
    const HUMAN_COMMENT = { event: "commented", body: "人のコメント", actor: { login: "guchi" } };
    const CHECK_USER_LABELED = { event: "labeled", label: { name: "00.check-user" }, actor: BOT };

    beforeEach(() => {
      fetchPullRequestCiStates.mockResolvedValue(
        new Map([["guchi-apps/myroom#191", { ciState: "success", mergeable: true }]]),
      );
      fetchCheckUserIssueReasons.mockResolvedValue(new Map([["repo-myroom#109", "blocked"]]));
      fetchIssueTimeline.mockResolvedValue([HUMAN_COMMENT, CONFLICT_COMMENT, CHECK_USER_LABELED]);
      removeIssueLabel.mockResolvedValueOnce(["01.check-blocked", "30.bug"]).mockResolvedValue([]);
    });

    it("確認待ちを付けた直前のコメントがコンフリクト解消のものなら、00.check-userと理由ラベルを外して報告する", async () => {
      const result = await runConflictSweep();

      expect(removeIssueLabel).toHaveBeenNthCalledWith(1, "guchi-apps", "myroom", 109, "token", "00.check-user");
      expect(removeIssueLabel).toHaveBeenNthCalledWith(2, "guchi-apps", "myroom", 109, "token", "01.check-blocked");
      expect(removeIssueLabel).toHaveBeenCalledTimes(2);
      expect(createComment).toHaveBeenCalledTimes(1);
      // 見送ったまま終わっているauto-mergeをやり直す（#6133）
      expect(rerunPullRequestAutoMerge).toHaveBeenCalledWith({ owner: "guchi-apps", repo: "myroom", number: 191, token: "token" });
      expect(result.clearedCheckUser).toEqual([
        { repositoryFullName: "guchi-apps/myroom", pullRequestNumber: 191, issueNumber: "109" },
      ]);
      expect(dispatchWorkflow).not.toHaveBeenCalled();
    });

    it("確認待ちの後に別のコメントがあれば外さず、間隔内は取り直さない", async () => {
      fetchIssueTimeline.mockResolvedValue([CONFLICT_COMMENT, CHECK_USER_LABELED, HUMAN_COMMENT]);

      rerunPullRequestAutoMerge.mockClear();
      expect((await runConflictSweep()).clearedCheckUser).toEqual([]);
      expect(removeIssueLabel).not.toHaveBeenCalled();
      expect(rerunPullRequestAutoMerge).not.toHaveBeenCalled();

      await runConflictSweep({ force: true });
      expect(fetchIssueTimeline).toHaveBeenCalledTimes(1);
    });

    it("解消が走っている間・理由がblocked以外・未判定のPRはコメントも取りに行かない", async () => {
      fetchLatestConflictRepairRuns.mockResolvedValue(
        new Map([["guchi-apps/myroom#191", { status: "running", startedAt: new Date() }]]),
      );
      await runConflictSweep();

      fetchLatestConflictRepairRuns.mockResolvedValue(new Map());
      fetchCheckUserIssueReasons.mockResolvedValue(new Map([["repo-myroom#109", "merge"]]));
      await runConflictSweep({ force: true });

      fetchCheckUserIssueReasons.mockResolvedValue(new Map([["repo-myroom#109", "blocked"]]));
      fetchPullRequestCiStates.mockResolvedValue(
        new Map([["guchi-apps/myroom#191", { ciState: "success", mergeable: null }]]),
      );
      await runConflictSweep({ force: true });

      expect(fetchIssueTimeline).not.toHaveBeenCalled();
      expect(removeIssueLabel).not.toHaveBeenCalled();
    });
  });
});
