import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const repositoryFindMany = vi.fn();
const issueFindMany = vi.fn();
const issueFindFirst = vi.fn();
const issueCount = vi.fn();
const issueUpdateMany = vi.fn();
const dispatchSessionFindMany = vi.fn();
const releaseCandidateRevisionFindMany = vi.fn();
const getInstallationToken = vi.fn();
const fetchProjectItems = vi.fn();
const fetchPullRequestsForHead = vi.fn();
const fetchPullRequest = vi.fn();
const fetchBranchHeadSha = vi.fn();
const compareBranches = vi.fn();
const fetchBlobShasAtRef = vi.fn();
const fetchPullRequestFiles = vi.fn();
const closePullRequest = vi.fn();
const fetchCommentsForIssue = vi.fn();
const createComment = vi.fn();
const hasReopenedEvent = vi.fn();
const updateIssue = vi.fn();
const removeIssueLabel = vi.fn();
const addIssueLabels = vi.fn();
const fetchRepositoryLabelNames = vi.fn();
const addCheckUserWithReason = vi.fn();
const reportProgressStatus = vi.fn();

vi.mock("@/lib/db", () => ({
  db: {
    repository: {
      get findMany() {
        return repositoryFindMany;
      },
    },
    issue: {
      get findMany() {
        return issueFindMany;
      },
      get findFirst() {
        return issueFindFirst;
      },
      get count() {
        return issueCount;
      },
      get updateMany() {
        return issueUpdateMany;
      },
    },
    dispatchSession: {
      get findMany() {
        return dispatchSessionFindMany;
      },
    },
    releaseCandidateRevision: {
      get findMany() {
        return releaseCandidateRevisionFindMany;
      },
    },
  },
}));

vi.mock("@/lib/github/app-auth", () => ({
  get getInstallationToken() {
    return getInstallationToken;
  },
}));

vi.mock("@/lib/github/projects-api", () => ({
  get fetchProjectItems() {
    return fetchProjectItems;
  },
}));

vi.mock("@/lib/github/pull-requests-api", () => ({
  get fetchPullRequestsForHead() {
    return fetchPullRequestsForHead;
  },
  get fetchPullRequest() {
    return fetchPullRequest;
  },
  get fetchPullRequestFiles() {
    return fetchPullRequestFiles;
  },
  PULL_REQUEST_FILES_PER_PAGE: 100,
}));

vi.mock("@/lib/github/branches-api", () => ({
  get fetchBranchHeadSha() {
    return fetchBranchHeadSha;
  },
  get compareBranches() {
    return compareBranches;
  },
  get fetchBlobShasAtRef() {
    return fetchBlobShasAtRef;
  },
}));

vi.mock("@/lib/github/actions-api", () => ({
  get closePullRequest() {
    return closePullRequest;
  },
}));

vi.mock("@/lib/github/issues-api", () => ({
  get fetchCommentsForIssue() {
    return fetchCommentsForIssue;
  },
  get createComment() {
    return createComment;
  },
  get removeIssueLabel() {
    return removeIssueLabel;
  },
  get addIssueLabels() {
    return addIssueLabels;
  },
  get fetchRepositoryLabelNames() {
    return fetchRepositoryLabelNames;
  },
  get hasReopenedEvent() {
    return hasReopenedEvent;
  },
  get updateIssue() {
    return updateIssue;
  },
}));

vi.mock("@/lib/dispatch/check-user-labels", () => ({
  get addCheckUserWithReason() {
    return addCheckUserWithReason;
  },
}));

vi.mock("@/lib/github/report-progress", () => ({
  get reportProgressStatus() {
    return reportProgressStatus;
  },
}));

import {
  resetContentCheckCacheForTest,
  resetProgressSweepIntervalForTest,
  runProgressSweep,
} from "./progress-sweep-run";

const NOW = new Date("2026-08-25T12:00:00Z");
/** mainの先端（#5438。mainとの比較はこのSHAとのSHA同士で行う） */
const MAIN_TIP_SHA = "0123456789abcdef0123456789abcdef01234567";

const REPO = {
  id: "repo-issue-deck",
  githubRepositoryId: 555,
  ownerLogin: "guchi-apps",
  name: "issue-deck",
  fullName: "guchi-apps/issue-deck",
  installation: { id: "inst-row", installationId: 111 },
};

function projectItem(overrides: Record<string, unknown> = {}) {
  return {
    itemId: "item-1",
    repositoryDatabaseId: 555,
    issueNumber: 2294,
    issueOpen: true,
    status: "Develop PR",
    ...overrides,
  };
}

function mergedPullRequest(overrides: Record<string, unknown> = {}) {
  return {
    html_url: "https://github.com/guchi-apps/issue-deck/pull/1",
    merged_at: "2026-08-25T10:00:00Z",
    head: { ref: "issue-2294", sha: "aaa111" },
    ...overrides,
  };
}

/** state引数で「クローズ済み」「開いている」を出し分けるモック */
function pullRequestsForHead(closed: unknown[], open: unknown[] = []) {
  return vi.fn(async (..._args: unknown[]) => (_args[4] === "closed" ? closed : open));
}

/**
 * `db.issue.findMany`は複数の巡回（滞留した`00.check-user`の回収・手作業ラベルの埋め直し・
 * 全指摘対応済みのコードレビューIssueのclose）が使うので、`where`の形で振り分ける。
 * `title`で絞り込むものは、`startsWith`の接頭辞（手作業・コードレビュー）と`in`（指摘のIssue）で見分ける。
 * コードレビューは既定では0件（自動closeの細かい振る舞いは`code-review-close-sweep-run.test.ts`）。
 */
function issueRowsFor(rows: {
  staleCheckUser?: unknown[];
  manualStep?: unknown[];
  codeReview?: unknown[];
  codeReviewFindings?: unknown[];
  /** 対象PRの`対象PR: #NN`マーカーで絞り込む修正Issue（#3353） */
  fixIssue?: unknown[];
  /** 進捗巡回の対象選び（#5440）。`repositoryId`・`number`・`state`・`projectStatus`の行 */
  progress?: unknown[];
}) {
  return vi.fn(
    async (args: {
      where?: {
        title?: { startsWith?: string; in?: unknown };
        body?: { contains?: string };
        repositoryId?: unknown;
      };
    }) => {
      if (args?.where?.body?.contains !== undefined) return rows.fixIssue ?? [];
      if (args?.where?.repositoryId !== undefined && args.where.title === undefined) {
        return rows.progress ?? [];
      }
      const title = args?.where?.title;
      if (title === undefined) return rows.staleCheckUser ?? [];
      if (title.in !== undefined) return rows.codeReviewFindings ?? [];
      if (title.startsWith === "[レビュー] ") return rows.codeReview ?? [];
      return rows.manualStep ?? [];
    },
  );
}

/** signaly#200の実測。11:27:25にラベルが付き、11:28:28にPRがマージされた */
const CHECK_USER_LABELED_AT = new Date("2026-08-25T11:27:25Z");
const CHECK_USER_MERGED_AT = "2026-08-25T11:28:28Z";

/** 滞留した`00.check-user`の回収が拾う行 */
function staleCheckUserRow(
  number: number,
  checkUserLabeledAt: Date | null = CHECK_USER_LABELED_AT,
  name = "signaly",
) {
  return {
    number,
    checkUserLabeledAt,
    repository: {
      ownerLogin: "guchi-apps",
      name,
      fullName: `guchi-apps/${name}`,
      installation: { id: "inst-row", installationId: 111 },
    },
  };
}

/** 手作業ラベルの埋め直しが拾う行 */
function manualStepRow(number: number) {
  return {
    number,
    title: "[手作業] VPS: .envを更新する",
    repository: {
      ownerLogin: "guchi-apps",
      name: "vps",
      fullName: "guchi-apps/vps",
      installation: { id: "inst-row", installationId: 111 },
    },
  };
}

describe("runProgressSweep", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetProgressSweepIntervalForTest();
    issueUpdateMany.mockReset();
    issueUpdateMany.mockResolvedValue({ count: 0 });
    resetContentCheckCacheForTest();
    fetchPullRequestFiles.mockResolvedValue([]);
    delete process.env.PROGRESS_SWEEP_INTERVAL_MINUTES;
    process.env.PROJECT_V2_OWNER = "guchi-apps";
    process.env.PROJECT_V2_NUMBER = "1";

    repositoryFindMany.mockResolvedValue([REPO]);
    issueFindMany.mockImplementation(issueRowsFor({}));
    dispatchSessionFindMany.mockResolvedValue([]);
    releaseCandidateRevisionFindMany.mockResolvedValue([]);
    getInstallationToken.mockResolvedValue("token");
    fetchProjectItems.mockResolvedValue([projectItem()]);
    fetchPullRequestsForHead.mockImplementation(pullRequestsForHead([mergedPullRequest()]));
    // mainの先端は別のSHAにしておく（mainとの比較がSHA同士で行われることを確かめるため。#5438）
    fetchBranchHeadSha.mockImplementation(async (_owner: string, _repo: string, branch: string) =>
      branch === "main" ? MAIN_TIP_SHA : "aaa111",
    );
    compareBranches.mockResolvedValue(null);
    fetchBlobShasAtRef.mockResolvedValue(null);
    issueFindFirst.mockResolvedValue(null);
    issueCount.mockResolvedValue(0);
    closePullRequest.mockResolvedValue(undefined);
    fetchCommentsForIssue.mockResolvedValue([]);
    createComment.mockResolvedValue({});
    hasReopenedEvent.mockResolvedValue(false);
    updateIssue.mockResolvedValue({});
    removeIssueLabel.mockResolvedValue([]);
    addIssueLabels.mockResolvedValue([]);
    fetchRepositoryLabelNames.mockResolvedValue(new Set(["71.manual-step"]));
    addCheckUserWithReason.mockResolvedValue([]);
    reportProgressStatus.mockResolvedValue({ applied: true, from: "Develop PR", to: "Develop" });
  });

  afterEach(() => {
    delete process.env.PROJECT_V2_OWNER;
    delete process.env.PROJECT_V2_NUMBER;
    delete process.env.PROGRESS_SWEEP_INTERVAL_MINUTES;
  });

  it("マージ済みなのに取り残されたIssueをDevelopへ進め、確認待ちを解いて通知する", async () => {
    const result = await runProgressSweep({ now: NOW });

    expect(result.swept).toBe(true);
    expect(result.candidates).toBe(1);
    expect(result.actions).toEqual([
      { repositoryFullName: "guchi-apps/issue-deck", issueNumber: 2294, kind: "advanced" },
    ]);
    expect(reportProgressStatus).toHaveBeenCalledWith({
      repositoryFullName: "guchi-apps/issue-deck",
      issueNumber: 2294,
      status: "develop",
      onlyFrom: ["develop-pr", "implementation"],
    });
    // `00.check-user`を外す
    expect(removeIssueLabel).toHaveBeenCalledWith(
      "guchi-apps",
      "issue-deck",
      2294,
      "token",
      "00.check-user",
    );
    expect(createComment).toHaveBeenCalledTimes(1);
    expect(createComment.mock.calls[0][4].body).toContain("developへのマージが完了しました");
  });

  it("同じPRのマージを通知済みならコメントを重ねない（進捗の報告は続ける）", async () => {
    fetchCommentsForIssue.mockResolvedValue([
      {
        body: "✅ developへのマージが完了しました: https://github.com/guchi-apps/issue-deck/pull/1",
      },
    ]);

    const result = await runProgressSweep({ now: NOW });

    expect(createComment).not.toHaveBeenCalled();
    expect(result.actions).toHaveLength(1);
    expect(reportProgressStatus).toHaveBeenCalled();
  });

  it("マージ済みPRが無ければ何もしない", async () => {
    fetchPullRequestsForHead.mockImplementation(pullRequestsForHead([]));

    const result = await runProgressSweep({ now: NOW });

    expect(result.actions).toEqual([]);
    expect(result.skipped).toMatchObject({ no_merged_pr: 1 });
    expect(reportProgressStatus).not.toHaveBeenCalled();
  });

  it("developへ入らないコミットが残っていれば取り残しとして通知し、進捗は進めない", async () => {
    fetchBranchHeadSha.mockResolvedValue("bbb222");
    compareBranches.mockResolvedValue({
      aheadBy: 2,
      changedFiles: 3,
      lastCommitAt: new Date(NOW.getTime() - 300 * 60_000).toISOString(),
    });

    const result = await runProgressSweep({ now: NOW });

    expect(result.actions).toEqual([
      { repositoryFullName: "guchi-apps/issue-deck", issueNumber: 2294, kind: "stranded" },
    ]);
    expect(addCheckUserWithReason).toHaveBeenCalledWith(
      "guchi-apps",
      "issue-deck",
      2294,
      "token",
      "blocked",
    );
    expect(createComment.mock.calls[0][4].body).toContain("developへ入っていないコミット");
    expect(reportProgressStatus).not.toHaveBeenCalled();
  });

  describe("取り残しの中身がdevelopに既にある場合（#4070）", () => {
    /** CI自動修正がマージ後にpushした、生成物の再生成コミット（#4039の実測の形） */
    const RESIDUAL_FILES = [
      { filename: "docs/a.md", status: "modified", sha: "blob-a", previousFilename: null },
      { filename: "docs/b.md", status: "modified", sha: "blob-b", previousFilename: null },
    ];
    /** 取り残しの通知が付けた確認待ち（マージより後） */
    const LABELED_AFTER_MERGE = new Date("2026-08-25T11:00:00Z");

    beforeEach(() => {
      fetchBranchHeadSha.mockResolvedValue("bbb222");
      compareBranches.mockResolvedValue({
        aheadBy: 1,
        changedFiles: 2,
        lastCommitAt: new Date(NOW.getTime() - 300 * 60_000).toISOString(),
        files: RESIDUAL_FILES,
      });
      fetchBlobShasAtRef.mockResolvedValue(
        new Map([
          ["docs/a.md", "blob-a"],
          ["docs/b.md", "blob-b"],
        ]),
      );
    });

    it("取り残しとして通知せずDevelopへ進め、待つ理由が無ければ確認待ちを外す（#4039の形）", async () => {
      issueFindFirst.mockResolvedValue({
        body: "## 背景\n- x",
        checkUserLabeledAt: LABELED_AFTER_MERGE,
        subIssuesTotal: null,
        subIssuesCompleted: null,
      });
      fetchPullRequestsForHead.mockImplementation(
        pullRequestsForHead([
          mergedPullRequest({ body: "## 未対応事項\n無し\n<!-- issue-deck-pr-role:closing -->" }),
        ]),
      );

      const result = await runProgressSweep({ now: NOW });

      expect(fetchBlobShasAtRef).toHaveBeenCalledWith(
        "guchi-apps",
        "issue-deck",
        "develop",
        ["docs/a.md", "docs/b.md"],
        "token",
      );
      expect(result.actions).toEqual([
        { repositoryFullName: "guchi-apps/issue-deck", issueNumber: 2294, kind: "advanced" },
      ]);
      expect(addCheckUserWithReason).not.toHaveBeenCalled();
      expect(removeIssueLabel).toHaveBeenCalledWith(
        "guchi-apps",
        "issue-deck",
        2294,
        "token",
        "00.check-user",
      );
      expect(reportProgressStatus).toHaveBeenCalled();
      // 中身がdevelopにあると分かった時点で、開いているPRの確認は要らない
      expect(fetchPullRequestsForHead).not.toHaveBeenCalledWith(
        "guchi-apps",
        "issue-deck",
        "develop",
        "issue-2294",
        "open",
        "token",
      );
    });

    it("手作業の子Issueが残っていれば、進めても確認待ちは外さない（#4022の形）", async () => {
      issueFindFirst.mockResolvedValue({
        body: "## 背景\n- x",
        checkUserLabeledAt: LABELED_AFTER_MERGE,
        subIssuesTotal: 1,
        subIssuesCompleted: 0,
      });
      const info = vi.spyOn(console, "info").mockImplementation(() => {});

      const result = await runProgressSweep({ now: NOW });

      expect(result.actions).toEqual([
        { repositoryFullName: "guchi-apps/issue-deck", issueNumber: 2294, kind: "advanced" },
      ]);
      expect(reportProgressStatus).toHaveBeenCalled();
      expect(removeIssueLabel).not.toHaveBeenCalled();
      expect(info.mock.calls[0]?.[0]).toContain("open_sub_issues");
      info.mockRestore();
    });

    it("前提条件のIssueがまだopenなら確認待ちは外さない", async () => {
      issueFindFirst.mockResolvedValue({
        body: "## 前提条件\n- 先に完了している必要があるIssue・PR: #39, guchi-apps/vps#12",
        checkUserLabeledAt: LABELED_AFTER_MERGE,
        subIssuesTotal: null,
        subIssuesCompleted: null,
      });
      issueCount.mockResolvedValue(1);
      vi.spyOn(console, "info").mockImplementation(() => {});

      await runProgressSweep({ now: NOW });

      expect(issueCount).toHaveBeenCalledWith({
        where: {
          state: "OPEN",
          OR: [
            { number: 39, repository: { fullName: "guchi-apps/issue-deck" } },
            { number: 12, repository: { fullName: "guchi-apps/vps" } },
          ],
        },
      });
      expect(removeIssueLabel).not.toHaveBeenCalled();
    });

    it("中身が1件でも食い違えば、従来どおり取り残しとして通知する", async () => {
      fetchBlobShasAtRef.mockResolvedValue(
        new Map([
          ["docs/a.md", "blob-a"],
          ["docs/b.md", "other"],
        ]),
      );

      const result = await runProgressSweep({ now: NOW });

      expect(result.actions).toEqual([
        { repositoryFullName: "guchi-apps/issue-deck", issueNumber: 2294, kind: "stranded" },
      ]);
      expect(reportProgressStatus).not.toHaveBeenCalled();
    });

    it("developのblobを取得できなければ、従来どおり取り残しとして通知する", async () => {
      fetchBlobShasAtRef.mockResolvedValue(null);

      const result = await runProgressSweep({ now: NOW });

      expect(result.actions[0]?.kind).toBe("stranded");
    });
  });

  it("同じ先端について通知済みなら重ねて通知しない（配布前のジョブと同じマーカーで見分ける）", async () => {
    fetchBranchHeadSha.mockResolvedValue("bbb222");
    compareBranches.mockResolvedValue({
      aheadBy: 2,
      changedFiles: 3,
      lastCommitAt: new Date(NOW.getTime() - 300 * 60_000).toISOString(),
    });
    fetchCommentsForIssue.mockResolvedValue([
      { body: "⚠️ 既に通知済み\n<!-- issue-deck-stranded:issue-2294@bbb222 -->" },
    ]);

    const result = await runProgressSweep({ now: NOW });

    expect(result.actions).toEqual([]);
    expect(result.skipped).toMatchObject({ already_notified: 1 });
    expect(createComment).not.toHaveBeenCalled();
    expect(addCheckUserWithReason).not.toHaveBeenCalled();
  });

  it("見送るだけの巡回ではコメント一覧を引かない（共有のレート制限枠を使わない）", async () => {
    fetchPullRequestsForHead.mockImplementation(pullRequestsForHead([]));

    await runProgressSweep({ now: NOW });

    expect(fetchCommentsForIssue).not.toHaveBeenCalled();
  });

  it("開いているdevelop向けPRがあれば実装中とみなして見送る", async () => {
    fetchBranchHeadSha.mockResolvedValue("bbb222");
    compareBranches.mockResolvedValue({
      aheadBy: 2,
      changedFiles: 3,
      lastCommitAt: new Date(NOW.getTime() - 300 * 60_000).toISOString(),
    });
    fetchPullRequestsForHead.mockImplementation(
      pullRequestsForHead([mergedPullRequest()], [{ html_url: "https://example.invalid/2" }]),
    );

    const result = await runProgressSweep({ now: NOW });

    expect(result.actions).toEqual([]);
    expect(result.skipped).toMatchObject({ develop_pr_open: 1 });
    expect(addCheckUserWithReason).not.toHaveBeenCalled();
  });

  it("1件が落ちても巡回全体は止めない", async () => {
    fetchBranchHeadSha.mockRejectedValue(new Error("boom"));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    const result = await runProgressSweep({ now: NOW });

    expect(result.swept).toBe(true);
    expect(result.skipped).toMatchObject({ fetch_failed: 1 });
    error.mockRestore();
  });

  it("間隔に達していなければ巡回しない（forceで無視できる）", async () => {
    await runProgressSweep({ now: NOW });
    const second = await runProgressSweep({ now: new Date(NOW.getTime() + 60_000) });

    expect(second.swept).toBe(false);
    expect(fetchProjectItems).toHaveBeenCalledTimes(1);

    const forced = await runProgressSweep({ now: new Date(NOW.getTime() + 60_000), force: true });
    expect(forced.swept).toBe(true);
  });

  describe("対象選びはDB、盤面は間隔を空けた安全網（#5440）", () => {
    const TEN_MINUTES_LATER = new Date(NOW.getTime() + 10 * 60_000);

    function progressRow(number: number, projectStatus: string, state: "OPEN" | "CLOSED" = "OPEN") {
      return { repositoryId: REPO.id, number, state, projectStatus };
    }

    afterEach(() => {
      delete process.env.PROGRESS_SWEEP_BOARD_INTERVAL_MINUTES;
    });

    it("盤面を読まない巡回では、DBで選んだIssueだけを見る", async () => {
      await runProgressSweep({ now: NOW });
      fetchProjectItems.mockClear();
      issueFindMany.mockImplementation(issueRowsFor({ progress: [progressRow(2294, "Develop PR")] }));

      const result = await runProgressSweep({ now: TEN_MINUTES_LATER });

      expect(fetchProjectItems).not.toHaveBeenCalled();
      expect(result.boardRead).toBe(false);
      expect(result.candidates).toBe(1);
      expect(result.actions).toEqual([
        { repositoryFullName: "guchi-apps/issue-deck", issueNumber: 2294, kind: "advanced" },
      ]);
      // 3経路の進捗とopen/closedで絞り込む
      const where = issueFindMany.mock.calls
        .map((call) => call[0]?.where)
        .find((w) => w?.repositoryId !== undefined && w?.title === undefined);
      expect(where).toEqual({
        repositoryId: { in: [REPO.id] },
        OR: [
          {
            state: "OPEN",
            projectStatus: { in: ["Develop PR", "Implementation", "Develop", "Release", "Done"] },
          },
          { state: "CLOSED", projectStatus: { in: ["Develop", "Release"] } },
        ],
      });
    });

    it("間隔（既定60分）を過ぎた巡回では盤面を読み、DBに無いIssueも拾う", async () => {
      await runProgressSweep({ now: NOW });
      fetchProjectItems.mockClear();
      issueFindMany.mockImplementation(issueRowsFor({ progress: [progressRow(10, "Develop", "CLOSED")] }));
      fetchProjectItems.mockResolvedValue([projectItem({ issueNumber: 2294 })]);

      const result = await runProgressSweep({ now: new Date(NOW.getTime() + 60 * 60_000) });

      expect(fetchProjectItems).toHaveBeenCalledTimes(1);
      expect(result.boardRead).toBe(true);
      expect(result.candidates).toBe(1);
      expect(result.closedCandidates).toBe(1);
    });

    it("forceなら間隔に関係なく盤面を読む", async () => {
      await runProgressSweep({ now: NOW });
      fetchProjectItems.mockClear();

      const result = await runProgressSweep({ now: TEN_MINUTES_LATER, force: true });

      expect(fetchProjectItems).toHaveBeenCalledTimes(1);
      expect(result.boardRead).toBe(true);
    });

    it("PROGRESS_SWEEP_BOARD_INTERVAL_MINUTES=0 なら毎巡読む（従来の挙動）", async () => {
      process.env.PROGRESS_SWEEP_BOARD_INTERVAL_MINUTES = "0";
      await runProgressSweep({ now: NOW });
      await runProgressSweep({ now: TEN_MINUTES_LATER });

      expect(fetchProjectItems).toHaveBeenCalledTimes(2);
    });

    it("DBと盤面の両方にあるIssueは、読んだばかりの盤面の進捗・openを採る", async () => {
      // DBでは`Done`のopen（close漏れ側）だが、盤面では`Develop PR`へ差し戻されている
      issueFindMany.mockImplementation(issueRowsFor({ progress: [progressRow(2294, "Done")] }));
      fetchProjectItems.mockResolvedValue([projectItem({ issueNumber: 2294, status: "Develop PR" })]);

      const result = await runProgressSweep({ now: NOW });

      expect(result.candidates).toBe(1);
      expect(result.mergedOpenCandidates).toBe(0);
      expect(updateIssue).not.toHaveBeenCalled();
    });

    it("盤面でreopenされていれば、DBがclosedのままでもclosed経路に回さない", async () => {
      issueFindMany.mockImplementation(issueRowsFor({ progress: [progressRow(2294, "Develop", "CLOSED")] }));
      fetchProjectItems.mockResolvedValue([projectItem({ issueNumber: 2294, status: "Develop", issueOpen: true })]);

      const result = await runProgressSweep({ now: NOW });

      expect(result.closedCandidates).toBe(0);
      expect(result.mergedOpenCandidates).toBe(1);
    });

    it("盤面でStatusが外れていれば、DBの古い進捗で巡回しない", async () => {
      issueFindMany.mockImplementation(issueRowsFor({ progress: [progressRow(2294, "Develop PR")] }));
      fetchProjectItems.mockResolvedValue([projectItem({ issueNumber: 2294, status: null })]);

      const result = await runProgressSweep({ now: NOW });

      expect(result.candidates).toBe(0);
      expect(fetchPullRequestsForHead).not.toHaveBeenCalled();
    });

    it("盤面が読めなくてもDBで選んだ分は巡回し、次の巡回で盤面を読み直す", async () => {
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      issueFindMany.mockImplementation(issueRowsFor({ progress: [progressRow(2294, "Develop PR")] }));
      fetchProjectItems.mockRejectedValueOnce(new Error("502"));

      const first = await runProgressSweep({ now: NOW });
      expect(first.boardRead).toBe(false);
      expect(first.failedRepositories).toEqual(["guchi-apps/issue-deck"]);
      expect(first.candidates).toBe(1);

      const second = await runProgressSweep({ now: TEN_MINUTES_LATER });
      expect(second.boardRead).toBe(true);
      expect(fetchProjectItems).toHaveBeenCalledTimes(2);
      error.mockRestore();
    });
  });

  it("PROGRESS_SWEEP_INTERVAL_MINUTES=0 で止められる", async () => {
    process.env.PROGRESS_SWEEP_INTERVAL_MINUTES = "0";

    const result = await runProgressSweep({ now: NOW });

    expect(result).toMatchObject({ swept: false, disabled: true });
    expect(fetchProjectItems).not.toHaveBeenCalled();
  });

  it("マージ時に外しそこねた 00.check-user を外す（#2335。signaly#200の形）", async () => {
    fetchProjectItems.mockResolvedValue([]);
    issueFindMany.mockImplementation(issueRowsFor({ staleCheckUser: [staleCheckUserRow(200)] }));
    fetchPullRequestsForHead.mockResolvedValue([
      { state: "closed", merged_at: CHECK_USER_MERGED_AT },
    ]);
    removeIssueLabel.mockResolvedValue(["01.check-merge", "40.investigation"]);

    const result = await runProgressSweep({ now: NOW });

    // baseは絞らず、開いているPRも含めて1回で引く
    expect(fetchPullRequestsForHead).toHaveBeenCalledWith(
      "guchi-apps",
      "signaly",
      null,
      "issue-200",
      "all",
      "token",
    );
    expect(removeIssueLabel).toHaveBeenCalledWith(
      "guchi-apps",
      "signaly",
      200,
      "token",
      "00.check-user",
    );
    // 理由ラベルは`01.check-merge`決め打ちではなく、付いているものを外す
    expect(removeIssueLabel).toHaveBeenCalledWith(
      "guchi-apps",
      "signaly",
      200,
      "token",
      "01.check-merge",
    );
    expect(result.actions).toEqual([
      { repositoryFullName: "guchi-apps/signaly", issueNumber: 200, kind: "check_user_cleared" },
    ]);
    // 進捗は動かさない（Developまで進み終えたIssueのラベルだけを相手にする）
    expect(reportProgressStatus).not.toHaveBeenCalled();
    expect(createComment).not.toHaveBeenCalled();
  });

  it("探すのは Develop・Release にいるopenなIssueだけ", async () => {
    fetchProjectItems.mockResolvedValue([]);
    issueFindMany.mockImplementation(issueRowsFor({ staleCheckUser: [staleCheckUserRow(200)] }));
    fetchPullRequestsForHead.mockResolvedValue([]);

    await runProgressSweep({ now: NOW });

    const where = issueFindMany.mock.calls.map((call) => call[0]?.where).find((w) => !w?.title && w?.labels);
    expect(where).toMatchObject({
      state: "OPEN",
      labels: { some: { name: "00.check-user" } },
      checkUserLabeledAt: { not: null },
      projectStatus: { in: ["Develop", "Release"] },
    });
  });

  it("マージより後に付いた確認待ちは外さない（判定前にマージされた場合の事後確認。#1968）", async () => {
    fetchProjectItems.mockResolvedValue([]);
    issueFindMany.mockImplementation(
      issueRowsFor({ staleCheckUser: [staleCheckUserRow(200, new Date("2026-08-25T11:30:00Z"))] }),
    );
    fetchPullRequestsForHead.mockResolvedValue([
      { state: "closed", merged_at: CHECK_USER_MERGED_AT },
    ]);

    const result = await runProgressSweep({ now: NOW });

    expect(removeIssueLabel).not.toHaveBeenCalled();
    expect(result.actions).toEqual([]);
    expect(result.skipped).toMatchObject({ check_user_after_merge: 1 });
  });

  it("まだ開いているPRがあれば外さない（本物のマージ待ち）", async () => {
    fetchProjectItems.mockResolvedValue([]);
    issueFindMany.mockImplementation(issueRowsFor({ staleCheckUser: [staleCheckUserRow(200)] }));
    fetchPullRequestsForHead.mockResolvedValue([
      { state: "closed", merged_at: CHECK_USER_MERGED_AT },
      { state: "open", merged_at: null },
    ]);

    const result = await runProgressSweep({ now: NOW });

    expect(removeIssueLabel).not.toHaveBeenCalled();
    expect(result.actions).toEqual([]);
    expect(result.skipped).toMatchObject({ check_user_pr_open: 1 });
  });

  it("issue-<番号>のマージ済みPRが無ければ外さない（人が手で付けた確認待ちを消さない）", async () => {
    fetchProjectItems.mockResolvedValue([]);
    issueFindMany.mockImplementation(issueRowsFor({ staleCheckUser: [staleCheckUserRow(200)] }));
    fetchPullRequestsForHead.mockResolvedValue([]);

    const result = await runProgressSweep({ now: NOW });

    expect(removeIssueLabel).not.toHaveBeenCalled();
    expect(result.actions).toEqual([]);
    expect(result.skipped).toMatchObject({ check_user_no_merged_pr: 1 });
  });

  it("DBが古くて実際には付いていなかった場合、巡回の成果として数えない", async () => {
    fetchProjectItems.mockResolvedValue([]);
    issueFindMany.mockImplementation(issueRowsFor({ staleCheckUser: [staleCheckUserRow(200)] }));
    fetchPullRequestsForHead.mockResolvedValue([
      { state: "closed", merged_at: CHECK_USER_MERGED_AT },
    ]);
    // 404（もともと付いていない）
    removeIssueLabel.mockResolvedValue(null);

    const result = await runProgressSweep({ now: NOW });

    expect(result.actions).toEqual([]);
  });

  it("全指摘が対応済みのコードレビューIssueを閉じ、成果に数える（#3216）", async () => {
    fetchProjectItems.mockResolvedValue([]);
    issueFindMany.mockImplementation(
      issueRowsFor({
        codeReview: [
          {
            number: 241,
            commentCount: 2,
            repositoryId: "repo-vps",
            repository: {
              ownerLogin: "guchi-apps",
              name: "vps",
              fullName: "guchi-apps/vps",
              installation: { id: "inst-row", installationId: 111 },
            },
          },
        ],
        codeReviewFindings: [{ number: 10, title: "指摘A", state: "CLOSED" }],
      }),
    );
    fetchCommentsForIssue.mockResolvedValue([
      { body: "<!-- issue-deck-code-review-report -->\n\n### [中] 指摘A\n\n本文\n" },
    ]);
    hasReopenedEvent.mockResolvedValue(false);

    const result = await runProgressSweep({ now: NOW });

    expect(updateIssue).toHaveBeenCalledWith("guchi-apps", "vps", 241, "token", {
      state: "closed",
      state_reason: "completed",
    });
    expect(result.actions).toEqual([
      { repositoryFullName: "guchi-apps/vps", issueNumber: 241, kind: "code_review_closed" },
    ]);
  });

  it("ラベルの無い手作業Issueへ 71.manual-step を付け直す", async () => {
    fetchProjectItems.mockResolvedValue([]);
    issueFindMany.mockImplementation(issueRowsFor({ manualStep: [manualStepRow(40)] }));

    const result = await runProgressSweep({ now: NOW });

    expect(addIssueLabels).toHaveBeenCalledWith("guchi-apps", "vps", 40, "token", [
      "71.manual-step",
    ]);
    expect(result.actions).toEqual([
      { repositoryFullName: "guchi-apps/vps", issueNumber: 40, kind: "manual_step_labeled" },
    ]);
  });

  it("ラベル定義が無いリポジトリへは付けない（色も説明も無いラベルを生やさない）", async () => {
    fetchProjectItems.mockResolvedValue([]);
    fetchRepositoryLabelNames.mockResolvedValue(new Set(["00.check-user"]));
    issueFindMany.mockImplementation(issueRowsFor({ manualStep: [manualStepRow(40)] }));

    const result = await runProgressSweep({ now: NOW });

    expect(addIssueLabels).not.toHaveBeenCalled();
    expect(result.actions).toEqual([]);
  });

  it("Project連携が無効でも手作業ラベルの埋め直しは行う", async () => {
    delete process.env.PROJECT_V2_OWNER;
    issueFindMany.mockImplementation(issueRowsFor({ manualStep: [manualStepRow(40)] }));

    const result = await runProgressSweep({ now: NOW });

    expect(fetchProjectItems).not.toHaveBeenCalled();
    expect(result.candidates).toBe(0);
    expect(result.actions).toHaveLength(1);
  });

  describe("closedなIssueの取り残し回収（#2690）", () => {
    function closedProjectItem(overrides: Record<string, unknown> = {}) {
      return {
        itemId: "item-2",
        repositoryDatabaseId: 555,
        issueNumber: 3000,
        issueOpen: false,
        status: "Release",
        ...overrides,
      };
    }

    beforeEach(() => {
      // openなIssue向けの既定候補と混ざらないよう、closed専用のアイテムだけにする
      fetchProjectItems.mockResolvedValue([closedProjectItem()]);
      compareBranches.mockResolvedValue({ aheadBy: 0, changedFiles: null, lastCommitAt: null });
    });

    it("mainの祖先になっていればdoneを報告し、確認待ちも外してコメントする", async () => {
      const result = await runProgressSweep({ now: NOW });

      expect(result.closedCandidates).toBe(1);
      expect(compareBranches).toHaveBeenCalledWith(
        "guchi-apps",
        "issue-deck",
        MAIN_TIP_SHA,
        "aaa111",
        "token",
      );
      expect(reportProgressStatus).toHaveBeenCalledWith({
        repositoryFullName: "guchi-apps/issue-deck",
        issueNumber: 3000,
        status: "done",
        onlyFrom: ["develop", "release"],
      });
      expect(removeIssueLabel).toHaveBeenCalledWith(
        "guchi-apps",
        "issue-deck",
        3000,
        "token",
        "00.check-user",
      );
      expect(createComment.mock.calls.at(-1)?.[4].body).toContain("Done へ進めました");
      expect(result.actions).toContainEqual({
        repositoryFullName: "guchi-apps/issue-deck",
        issueNumber: 3000,
        kind: "closed_advanced",
      });
    });

    it("まだmainの祖先になっていなければ見送る（次のリリース待ち）", async () => {
      compareBranches.mockResolvedValue({ aheadBy: 2, changedFiles: 3, lastCommitAt: null });

      const result = await runProgressSweep({ now: NOW });

      expect(result.skipped).toMatchObject({ closed_not_in_main_yet: 1 });
      expect(reportProgressStatus).not.toHaveBeenCalled();
      expect(createComment).not.toHaveBeenCalled();
    });

    it("候補へ取り込まれた修正PRは、取り込んだrevisionがmainの祖先ならdoneを報告する（#5133）", async () => {
      fetchPullRequestsForHead.mockImplementation(
        pullRequestsForHead([mergedPullRequest({ number: 800 })]),
      );
      releaseCandidateRevisionFindMany.mockResolvedValue([
        { headSha: "rc-head", importedPrs: [{ number: 800, title: "修正" }] },
      ]);
      compareBranches.mockImplementation(async (_o, _r, _base, head: string) =>
        head === "rc-head"
          ? { aheadBy: 0, changedFiles: null, lastCommitAt: null }
          : { aheadBy: 1, changedFiles: 1, lastCommitAt: null },
      );

      const result = await runProgressSweep({ now: NOW });

      expect(releaseCandidateRevisionFindMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            status: "applied",
            candidate: { repositoryFullName: "guchi-apps/issue-deck" },
          }),
        }),
      );
      expect(compareBranches).toHaveBeenCalledWith("guchi-apps", "issue-deck", MAIN_TIP_SHA, "rc-head", "token");
      expect(result.actions).toContainEqual({
        repositoryFullName: "guchi-apps/issue-deck",
        issueNumber: 3000,
        kind: "closed_advanced",
      });
    });

    it("取り込んだ候補がまだmainへ入っていなければ見送る（#5133）", async () => {
      fetchPullRequestsForHead.mockImplementation(
        pullRequestsForHead([mergedPullRequest({ number: 800 })]),
      );
      releaseCandidateRevisionFindMany.mockResolvedValue([
        { headSha: "rc-head", importedPrs: [{ number: 800 }] },
      ]);
      compareBranches.mockResolvedValue({ aheadBy: 1, changedFiles: 1, lastCommitAt: null });

      const result = await runProgressSweep({ now: NOW });

      expect(result.skipped).toMatchObject({ closed_not_in_main_yet: 1 });
      expect(reportProgressStatus).not.toHaveBeenCalled();
    });

    it("mainの祖先ならリリース候補の記録を引かない", async () => {
      await runProgressSweep({ now: NOW });

      expect(releaseCandidateRevisionFindMany).not.toHaveBeenCalled();
    });

    it("developへのマージ済みPRが無ければ見送り、mainとの比較もしない", async () => {
      fetchPullRequestsForHead.mockImplementation(pullRequestsForHead([]));

      const result = await runProgressSweep({ now: NOW });

      expect(result.skipped).toMatchObject({ closed_no_merged_pr: 1 });
      expect(compareBranches).not.toHaveBeenCalled();
      expect(reportProgressStatus).not.toHaveBeenCalled();
    });

    it("mainの先端を読めなければ、ブランチ名のまま比較する（#5438）", async () => {
      fetchBranchHeadSha.mockRejectedValue(new Error("boom"));

      const result = await runProgressSweep({ now: NOW });

      expect(compareBranches).toHaveBeenCalledWith("guchi-apps", "issue-deck", "main", "aaa111", "token");
      expect(result.actions).toHaveLength(1);
    });

    it("進捗の報告が反映されなければ通知もラベル除去も行わない", async () => {
      reportProgressStatus.mockResolvedValue({ applied: false, reason: "status_mismatch" });

      const result = await runProgressSweep({ now: NOW });

      expect(result.skipped).toMatchObject({ action_failed: 1 });
      expect(removeIssueLabel).not.toHaveBeenCalled();
      expect(createComment).not.toHaveBeenCalled();
      expect(result.actions).toEqual([]);
    });
  });

  describe("本番反映済みなのにopenのまま残ったIssueのclose（#2715）", () => {
    function mergedOpenItem(overrides: Record<string, unknown> = {}) {
      return {
        itemId: "item-3",
        repositoryDatabaseId: 555,
        issueNumber: 2700,
        issueOpen: true,
        status: "Develop",
        ...overrides,
      };
    }

    beforeEach(() => {
      fetchProjectItems.mockResolvedValue([mergedOpenItem()]);
      compareBranches.mockResolvedValue({ aheadBy: 0, changedFiles: null, lastCommitAt: null });
      reportProgressStatus.mockResolvedValue({ applied: true, from: "Develop", to: "Done" });
    });

    it("Developのままmainへ入っていればdoneを報告してからcloseし、コメントを残す", async () => {
      const result = await runProgressSweep({ now: NOW });

      expect(result.mergedOpenCandidates).toBe(1);
      expect(compareBranches).toHaveBeenCalledWith(
        "guchi-apps",
        "issue-deck",
        MAIN_TIP_SHA,
        "aaa111",
        "token",
      );
      expect(reportProgressStatus).toHaveBeenCalledWith({
        repositoryFullName: "guchi-apps/issue-deck",
        issueNumber: 2700,
        status: "done",
        onlyFrom: ["develop", "release"],
      });
      expect(updateIssue).toHaveBeenCalledWith("guchi-apps", "issue-deck", 2700, "token", {
        state: "closed",
        state_reason: "completed",
      });
      expect(removeIssueLabel).toHaveBeenCalledWith(
        "guchi-apps",
        "issue-deck",
        2700,
        "token",
        "00.check-user",
      );
      expect(createComment.mock.calls.at(-1)?.[4].body).toContain("Done へ進めて");
      expect(result.actions).toContainEqual({
        repositoryFullName: "guchi-apps/issue-deck",
        issueNumber: 2700,
        kind: "open_closed",
      });
    });

    /** 「公開済み・残作業」の理由として書いた値（冒頭の掃除を除く。#6257） */
    function recordedLeftovers() {
      return issueUpdateMany.mock.calls
        .filter(([args]) => args.where.number !== undefined)
        .map(([args]) => args.data.releaseLeftover);
    }

    const interimPullRequest = () =>
      pullRequestsForHead([mergedPullRequest({ body: "<!-- issue-deck-pr-role:interim -->" })]);

    it("途中PRが本番へ出ていれば、閉じずに「途中PRのみ反映」と記録する（#5756・#6257）", async () => {
      fetchPullRequestsForHead.mockImplementation(interimPullRequest());

      const result = await runProgressSweep({ now: NOW });

      expect(reportProgressStatus).not.toHaveBeenCalled();
      expect(updateIssue).not.toHaveBeenCalled();
      expect(hasReopenedEvent).not.toHaveBeenCalled();
      expect(result.skipped.open_interim_released).toBe(1);
      expect(recordedLeftovers()).toEqual(["interim"]);
    });

    it("途中PRがまだmainへ入っていなければ、記録を消して本番反映待ちに残す（#6257）", async () => {
      fetchPullRequestsForHead.mockImplementation(interimPullRequest());
      compareBranches.mockResolvedValue({ aheadBy: 2, changedFiles: 3, lastCommitAt: null });
      fetchPullRequestFiles.mockResolvedValue([{ filename: "a.ts", status: "modified" }]);
      fetchBlobShasAtRef.mockImplementation(async (_o: string, _r: string, ref: string) =>
        new Map([["a.ts", ref === "main" ? "old" : "new"]]),
      );

      const result = await runProgressSweep({ now: NOW });

      expect(result.skipped.open_interim_pull_request).toBe(1);
      expect(recordedLeftovers()).toEqual([null]);
    });

    it("報告はcloseより先に行う（closeが先だと終端Closedへ落ちうる）", async () => {
      const order: string[] = [];
      reportProgressStatus.mockImplementation(async () => {
        order.push("report");
        return { applied: true, from: "Develop", to: "Done" };
      });
      updateIssue.mockImplementation(async () => {
        order.push("close");
        return {};
      });

      await runProgressSweep({ now: NOW });

      expect(order).toEqual(["report", "close"]);
    });

    it("Doneのままopenなものは、PR・比較を1回も引かずにcloseする", async () => {
      fetchProjectItems.mockResolvedValue([mergedOpenItem({ status: "Done", issueNumber: 2690 })]);

      const result = await runProgressSweep({ now: NOW });

      expect(fetchPullRequestsForHead).not.toHaveBeenCalled();
      expect(compareBranches).not.toHaveBeenCalled();
      expect(reportProgressStatus).not.toHaveBeenCalled();
      expect(updateIssue).toHaveBeenCalledWith("guchi-apps", "issue-deck", 2690, "token", {
        state: "closed",
        state_reason: "completed",
      });
      expect(result.actions).toContainEqual({
        repositoryFullName: "guchi-apps/issue-deck",
        issueNumber: 2690,
        kind: "open_closed",
      });
    });

    it("まだmainへ入っていなければ見送る（次のリリース待ち＝正常）", async () => {
      compareBranches.mockResolvedValue({ aheadBy: 2, changedFiles: 3, lastCommitAt: null });

      const result = await runProgressSweep({ now: NOW });

      expect(result.skipped).toMatchObject({ open_not_in_main_yet: 1 });
      expect(updateIssue).not.toHaveBeenCalled();
      expect(createComment).not.toHaveBeenCalled();
    });

    it("候補へ取り込まれた修正PRは、候補がmainへ入っていればdoneを報告してcloseする（#5133）", async () => {
      fetchPullRequestsForHead.mockImplementation(
        pullRequestsForHead([mergedPullRequest({ number: 733 })]),
      );
      releaseCandidateRevisionFindMany.mockResolvedValue([
        { headSha: "other", importedPrs: [{ number: 734 }] },
        { headSha: "rc-head", importedPrs: [{ number: 733 }] },
      ]);
      compareBranches.mockImplementation(async (_o, _r, _base, head: string) =>
        head === "rc-head"
          ? { aheadBy: 0, changedFiles: null, lastCommitAt: null }
          : { aheadBy: 1, changedFiles: 1, lastCommitAt: null },
      );

      const result = await runProgressSweep({ now: NOW });

      expect(compareBranches).not.toHaveBeenCalledWith("guchi-apps", "issue-deck", "main", "other", "token");
      expect(reportProgressStatus).toHaveBeenCalledWith(
        expect.objectContaining({ issueNumber: 2700, status: "done" }),
      );
      expect(result.actions).toContainEqual({
        repositoryFullName: "guchi-apps/issue-deck",
        issueNumber: 2700,
        kind: "open_closed",
      });
    });

    it("人がreopenしたIssueは閉じ直さない", async () => {
      hasReopenedEvent.mockResolvedValue(true);

      const result = await runProgressSweep({ now: NOW });

      expect(result.skipped).toMatchObject({ open_reopened: 1 });
      expect(recordedLeftovers()).toEqual(["reopened"]);
      expect(reportProgressStatus).not.toHaveBeenCalled();
      expect(updateIssue).not.toHaveBeenCalled();
    });

    it("reopenの有無を確かめられなければ閉じない", async () => {
      hasReopenedEvent.mockResolvedValue(null);

      const result = await runProgressSweep({ now: NOW });

      expect(result.skipped).toMatchObject({ open_reopen_unknown: 1 });
      expect(updateIssue).not.toHaveBeenCalled();
    });

    it("見送るだけの巡回ではreopenの確認を行わない", async () => {
      compareBranches.mockResolvedValue({ aheadBy: 2, changedFiles: 3, lastCommitAt: null });

      await runProgressSweep({ now: NOW });

      expect(hasReopenedEvent).not.toHaveBeenCalled();
    });

    it("ローカルセッションが走っているIssueは閉じない（追加対応の途中で驚かせない）", async () => {
      dispatchSessionFindMany.mockResolvedValue([
        { repositoryFullName: "guchi-apps/issue-deck", issueNumber: 2700 },
      ]);

      const result = await runProgressSweep({ now: NOW });

      expect(result.skipped).toMatchObject({ open_session_alive: 1 });
      expect(updateIssue).not.toHaveBeenCalled();
    });

    it("セッションが走っていても、途中PRの反映は記録する（#6257）", async () => {
      dispatchSessionFindMany.mockResolvedValue([
        { repositoryFullName: "guchi-apps/issue-deck", issueNumber: 2700 },
      ]);
      fetchPullRequestsForHead.mockImplementation(interimPullRequest());

      await runProgressSweep({ now: NOW });

      expect(recordedLeftovers()).toEqual(["interim"]);
    });

    it("closeに失敗したらコメントは残さない", async () => {
      updateIssue.mockRejectedValue(new Error("boom"));

      const result = await runProgressSweep({ now: NOW });

      expect(result.skipped).toMatchObject({ action_failed: 1 });
      expect(createComment).not.toHaveBeenCalled();
      expect(result.actions).toEqual([]);
    });
  });

  describe("中身が同じ別コミットがmainにある（#5141）", () => {
    function blobs(map: Record<string, string | null>) {
      return new Map(Object.entries(map));
    }
    function mockBlobs(head: Record<string, string | null>, main: Record<string, string | null>) {
      fetchBlobShasAtRef.mockImplementation(async (_o, _r, ref: string) =>
        blobs(ref === "main" ? main : head),
      );
    }

    beforeEach(() => {
      fetchProjectItems.mockResolvedValue([
        {
          itemId: "item-closed",
          repositoryDatabaseId: 555,
          issueNumber: 322,
          issueOpen: false,
          status: "Release",
        },
        {
          itemId: "item-open",
          repositoryDatabaseId: 555,
          issueNumber: 799,
          issueOpen: true,
          status: "Develop",
        },
      ]);
      compareBranches.mockResolvedValue({ aheadBy: 2, changedFiles: 2, lastCommitAt: null });
      fetchBranchHeadSha.mockResolvedValue("main-sha");
      fetchPullRequestsForHead.mockImplementation(
        pullRequestsForHead([mergedPullRequest({ number: 900 })]),
      );
      fetchPullRequestFiles.mockResolvedValue([
        { filename: "a.ts", status: "modified" },
        { filename: "b.ts", status: "added" },
      ]);
      reportProgressStatus.mockResolvedValue({ applied: true, from: "Develop", to: "Done" });
    });

    it("全ファイルがmainと一致すれば、closedはdoneへ・openはdoneにしてcloseする", async () => {
      mockBlobs({ "a.ts": "x", "b.ts": "y" }, { "a.ts": "x", "b.ts": "y" });

      const result = await runProgressSweep({ now: NOW });

      expect(result.actions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ issueNumber: 322, kind: "content_in_main_recovered" }),
          expect.objectContaining({ issueNumber: 799, kind: "content_in_main_recovered" }),
        ]),
      );
      expect(reportProgressStatus).toHaveBeenCalledWith(
        expect.objectContaining({ issueNumber: 322, status: "done" }),
      );
      expect(updateIssue).toHaveBeenCalledWith("guchi-apps", "issue-deck", 799, "token", {
        state: "closed",
        state_reason: "completed",
      });
    });

    it("developにしか無いIssue（mainは古い内容）は進めない", async () => {
      mockBlobs({ "a.ts": "x", "b.ts": "y" }, { "a.ts": "old", "b.ts": null });

      const result = await runProgressSweep({ now: NOW });

      expect(reportProgressStatus).not.toHaveBeenCalled();
      expect(updateIssue).not.toHaveBeenCalled();
      expect(addCheckUserWithReason).not.toHaveBeenCalled();
      expect(result.skipped).toMatchObject({ closed_not_in_main_yet: 1, open_not_in_main_yet: 1 });
    });

    it("mainとPR先端が前回と同じなら、2回目の巡回はファイルを引き直さない", async () => {
      mockBlobs({ "a.ts": "x", "b.ts": "y" }, { "a.ts": "old", "b.ts": null });
      await runProgressSweep({ now: NOW });
      const calls = fetchPullRequestFiles.mock.calls.length;

      await runProgressSweep({ now: NOW, force: true });

      expect(fetchPullRequestFiles.mock.calls.length).toBe(calls);
    });

    it("一部だけ一致で、候補を経由した形跡が無ければ通知せず待つ（#6067）", async () => {
      mockBlobs({ "a.ts": "x", "b.ts": "y" }, { "a.ts": "x", "b.ts": "other" });
      releaseCandidateRevisionFindMany.mockResolvedValue([]);

      const result = await runProgressSweep({ now: NOW });

      expect(reportProgressStatus).not.toHaveBeenCalled();
      expect(addCheckUserWithReason).not.toHaveBeenCalled();
      expect(result.skipped).toMatchObject({ closed_not_in_main_yet: 1, open_not_in_main_yet: 1 });
    });

    it("一部だけ一致なら進めず、00.check-user＋01.check-blockedで通知し、重ねない", async () => {
      mockBlobs({ "a.ts": "x", "b.ts": "y" }, { "a.ts": "x", "b.ts": "other" });
      // 候補を経由した形跡がある（#6067）
      releaseCandidateRevisionFindMany.mockResolvedValue([
        { headSha: "rc-head", importedPrs: [{ number: 900 }] },
      ]);

      const result = await runProgressSweep({ now: NOW });

      expect(reportProgressStatus).not.toHaveBeenCalled();
      expect(updateIssue).not.toHaveBeenCalled();
      expect(addCheckUserWithReason).toHaveBeenCalledWith(
        "guchi-apps",
        "issue-deck",
        322,
        "token",
        "blocked",
      );
      expect(result.actions).toContainEqual(
        expect.objectContaining({ issueNumber: 322, kind: "partial_in_main_notified" }),
      );

      // 同じ先端の通知が既にあれば何もしない
      const markers = createComment.mock.calls.map((call) => ({ body: call[4].body }));
      createComment.mockClear();
      addCheckUserWithReason.mockClear();
      resetContentCheckCacheForTest();
      fetchCommentsForIssue.mockResolvedValue(markers);
      await runProgressSweep({ now: NOW, force: true });
      expect(createComment).not.toHaveBeenCalled();
      expect(addCheckUserWithReason).not.toHaveBeenCalled();
    });

    it("確かめられなければ（blob取得失敗）進めない", async () => {
      fetchBlobShasAtRef.mockResolvedValue(null);

      await runProgressSweep({ now: NOW });

      expect(reportProgressStatus).not.toHaveBeenCalled();
      expect(addCheckUserWithReason).not.toHaveBeenCalled();
    });
  });
});
