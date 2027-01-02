import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const requireUserId = vi.fn();
const sessionUsageFindMany = vi.fn();
const repositoryFindMany = vi.fn();
const issueFindMany = vi.fn();
const publicationFindMany = vi.fn();
const sessionUsageGroupBy = vi.fn();
const getInstallationToken = vi.fn();
const fetchPullRequest = vi.fn();
const listDispatchSessions = vi.fn();

vi.mock("@/lib/auth-user", () => ({
  get requireUserId() {
    return requireUserId;
  },
}));

vi.mock("@/lib/db", () => ({
  db: {
    sessionUsage: {
      get findMany() {
        return sessionUsageFindMany;
      },
      get groupBy() {
        return sessionUsageGroupBy;
      },
    },
    repository: {
      get findMany() {
        return repositoryFindMany;
      },
    },
    publication: {
      get findMany() {
        return publicationFindMany;
      },
    },
    issue: {
      get findMany() {
        return issueFindMany;
      },
    },
  },
}));

const fetchClaudeUsage = vi.fn();
const peekClaudeUsageWindows = vi.fn();
vi.mock("@/lib/claude/usage", () => ({
  get fetchClaudeUsage() {
    return fetchClaudeUsage;
  },
  get peekClaudeUsageWindows() {
    return peekClaudeUsageWindows;
  },
}));
vi.mock("@/lib/dispatch/codex-usage", () => ({ getCodexUsage: vi.fn().mockResolvedValue(null) }));
vi.mock("@/lib/dispatch/gemini-usage", () => ({ getGeminiUsage: vi.fn().mockResolvedValue(null) }));

vi.mock("@/lib/dispatch/sessions", () => ({
  get listDispatchSessions() {
    return listDispatchSessions;
  },
}));

vi.mock("@/lib/github/app-auth", () => ({
  get getInstallationToken() {
    return getInstallationToken;
  },
}));

vi.mock("@/lib/github/pull-requests-api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/github/pull-requests-api")>();
  return {
    ...actual,
    get fetchPullRequest() {
      return fetchPullRequest;
    },
  };
});

import type { NextRequest } from "next/server";

import { GET } from "@/app/api/session-usage/route";

/**
 * 「Issue・PR別」一覧のタイトル解決（#2686）。**GitHub APIを呼ぶのはissueNumberを持たない
 * PR単体の行だけ**であることと、どちらの経路も失敗時に使用量本体を壊さないことを確かめる。
 */

function request(days = 7, query = ""): NextRequest {
  const url = `http://localhost/api/session-usage?days=${days}${query}`;
  return { url, nextUrl: new URL(url) } as unknown as NextRequest;
}

/** `SessionUsage`テーブルの1行。テストで動かす列だけ埋める */
function sessionUsageRow(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    sessionId: "s1",
    agent: "claude",
    source: "local",
    host: "subpc",
    kind: "implementation",
    repository: "issue-deck",
    issueNumber: 2686,
    prNumber: null,
    responses: 1,
    inputTokens: BigInt(100),
    cacheCreate5mTokens: BigInt(0),
    cacheCreate1hTokens: BigInt(0),
    cacheReadTokens: BigInt(0),
    outputTokens: BigInt(50),
    costUsd: 1,
    inputCostUsd: null,
    outputCostUsd: null,
    planCostUsd: null,
    implementationCostUsd: null,
    models: "[]",
    startedAt: new Date("2026-08-30T01:00:00.000Z"),
    endedAt: new Date("2026-08-30T02:00:00.000Z"),
    workflowName: null,
    runUrl: null,
    reportedAt: new Date("2026-08-30T02:05:00.000Z"),
    ...overrides,
  };
}

/** `Repository`テーブルの1行 */
function repositoryRow(ownerLogin = "guchi-apps", name = "issue-deck", id = "repo-1") {
  return { id, name, fullName: `${ownerLogin}/${name}`, ownerLogin, installation: { installationId: 1 } };
}

/** 全登録と、利用者がアクセスできる登録を別々に返す */
function mockRepositories(registered: ReturnType<typeof repositoryRow>[], accessible: typeof registered) {
  repositoryFindMany.mockImplementation(async (args?: { where?: unknown }) =>
    args?.where ? accessible : registered,
  );
}

const ORIGINAL_TOKEN= process.env.CLAUDE_CODE_OAUTH_TOKEN;

beforeEach(() => {
  vi.clearAllMocks();
  // 集計は「今日を含むN日」で切るため（`sessionUsagePeriodStartMs`）、時計を止めないと
  // フィクスチャの日付（2026-08-30）が窓から外れた日に、変更が無くても落ちる。実際に
  // 日本時間2026-09-06 00:00を回った時点で3件とも落ちた（#2816で気付いた）
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-08-30T03:00:00.000Z"));
  requireUserId.mockResolvedValue("user-1");
  repositoryFindMany.mockResolvedValue([repositoryRow()]);
  issueFindMany.mockResolvedValue([]);
  fetchClaudeUsage.mockResolvedValue(null);
  peekClaudeUsageWindows.mockReturnValue(null);
  listDispatchSessions.mockResolvedValue([]);
  publicationFindMany.mockResolvedValue([]);
  sessionUsageGroupBy.mockResolvedValue([]);
  process.env.CLAUDE_CODE_OAUTH_TOKEN = "test-token";
});

afterEach(() => {
  vi.useRealTimers();
  process.env.CLAUDE_CODE_OAUTH_TOKEN = ORIGINAL_TOKEN;
});

describe("GET /api/session-usage", () => {
  it("生きているセッションごとに、始まってからの使用量を返す（#3084）", async () => {
    listDispatchSessions.mockResolvedValue([
      {
        host: "subpc",
        tmuxSessionName: "issue-deck-issue-2686",
        repositoryFullName: "guchi-apps/issue-deck",
        issueNumber: 2686,
        state: "ALIVE",
        firstSeenAt: "2026-08-30T00:30:00.000Z",
        activity: "WAITING_INPUT",
        activityAt: "2026-08-30T02:50:00.000Z",
        step: null,
        stepAt: null,
        stepSeenAt: null,
        codexThreadKnown: null,
        waitingTool: null,
        waitingTarget: null,
        models: [],
      },
      // 終わったセッションは出さない
      {
        host: "subpc",
        tmuxSessionName: "issue-deck-issue-1",
        repositoryFullName: "guchi-apps/issue-deck",
        issueNumber: 1,
        state: "EXITED",
        firstSeenAt: "2026-08-30T00:30:00.000Z",
        models: [],
      },
    ]);
    // 期間の集計と実行中のセッションの2回引く。どちらも同じ行を返してよい
    sessionUsageFindMany.mockResolvedValue([sessionUsageRow({ costUsd: 3, responses: 12 })]);

    const response = await GET(request());
    const body = await response.json();

    expect(body.currentSessions).toHaveLength(1);
    expect(body.currentSessions[0]).toMatchObject({
      issueNumber: 2686,
      repository: "issue-deck",
      statusLabel: "入力を待っています",
      statusTone: "waiting",
      reported: true,
      costUsd: 3,
      responses: 12,
    });
    // 実行中のセッションの取得は、期間ではなくセッションの開始時刻から引く
    expect(sessionUsageFindMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          kind: "implementation",
          endedAt: { gte: new Date("2026-08-30T00:30:00.000Z") },
        }),
      }),
    );
  });

  it("current=1は実行中のセッションだけを返し、プラン枠を取得しない（#3135）", async () => {
    listDispatchSessions.mockResolvedValue([
      {
        host: "subpc",
        tmuxSessionName: "issue-deck-issue-2686",
        repositoryFullName: "guchi-apps/issue-deck",
        issueNumber: 2686,
        state: "ALIVE",
        firstSeenAt: "2026-08-30T00:30:00.000Z",
        activity: "WORKING",
        activityAt: "2026-08-30T02:50:00.000Z",
        step: null,
        stepAt: null,
        stepSeenAt: null,
        codexThreadKnown: null,
        waitingTool: null,
        waitingTarget: null,
        models: [],
      },
    ]);
    // 画面を開いたときの取得が残した5時間枠（10%）。窓は00:00〜05:00
    peekClaudeUsageWindows.mockReturnValue([
      {
        key: "5h",
        label: "5時間",
        usedPercent: 10,
        remainingPercent: 90,
        resetsAt: Date.parse("2026-08-30T05:00:00.000Z") / 1000,
        status: "allowed",
        durationMs: 5 * 60 * 60_000,
      },
    ]);
    // 1回目: 窓の中のClaudeの消費（$20 → 1%あたり$2）、2回目: 実行中のセッションの行（$3）
    sessionUsageFindMany
      .mockResolvedValueOnce([
        { agent: "claude", costUsd: 20, endedAt: new Date("2026-08-30T02:00:00.000Z") },
      ])
      .mockResolvedValueOnce([sessionUsageRow({ costUsd: 3, responses: 12 })]);

    const response = await GET(request(7, "&current=1"));
    const body = await response.json();

    expect(fetchClaudeUsage).not.toHaveBeenCalled();
    expect(Object.keys(body)).toEqual(["currentSessions"]);
    expect(body.currentSessions[0]).toMatchObject({ issueNumber: 2686, costUsd: 3, quotaPercent: 1.5 });
  });

  it("current=1でプラン枠のキャッシュが無ければ、割合を出さずに返す（#3135）", async () => {
    listDispatchSessions.mockResolvedValue([
      {
        host: "subpc",
        tmuxSessionName: "issue-deck-issue-2686",
        repositoryFullName: "guchi-apps/issue-deck",
        issueNumber: 2686,
        state: "ALIVE",
        firstSeenAt: "2026-08-30T00:30:00.000Z",
        models: [],
      },
    ]);
    sessionUsageFindMany.mockResolvedValue([sessionUsageRow({ costUsd: 3 })]);

    const body = await (await GET(request(7, "&current=1"))).json();

    expect(fetchClaudeUsage).not.toHaveBeenCalled();
    expect(sessionUsageFindMany).toHaveBeenCalledTimes(1);
    expect(body.currentSessions[0]).toMatchObject({ costUsd: 3, quotaPercent: null });
  });

  it("セッション一覧の取得に失敗しても、使用量本体はそのまま返す（#3084）", async () => {
    listDispatchSessions.mockRejectedValue(new Error("db down"));
    sessionUsageFindMany.mockResolvedValue([sessionUsageRow()]);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const response = await GET(request());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.currentSessions).toEqual([]);
    expect(body.byIssue).toHaveLength(1);
    errorSpy.mockRestore();
  });

  it("issueNumberを持つ行は、DBのIssueテーブルからタイトルを引く（GitHub APIは呼ばない）", async () => {
    sessionUsageFindMany.mockResolvedValue([sessionUsageRow()]);
    issueFindMany.mockResolvedValue([
      { repositoryId: "repo-1", number: 2686, title: "AI使用量画面にissue・PR別のタイトル表示機能を追加" },
    ]);

    const response = await GET(request());
    const body = await response.json();

    expect(body.byIssue).toHaveLength(1);
    expect(body.byIssue[0].title).toBe("AI使用量画面にissue・PR別のタイトル表示機能を追加");
    expect(fetchPullRequest).not.toHaveBeenCalled();
  });

  it("issueNumberを持たないPR単体の行だけ、GitHub APIでタイトルを取得する", async () => {
    sessionUsageFindMany.mockResolvedValue([
      sessionUsageRow({ sessionId: "pr", issueNumber: null, prNumber: 2691 }),
    ]);
    getInstallationToken.mockResolvedValue("token-1");
    fetchPullRequest.mockResolvedValue({ title: "developへのPRレビュー" });

    const response = await GET(request());
    const body = await response.json();

    expect(fetchPullRequest).toHaveBeenCalledWith("guchi-apps", "issue-deck", 2691, "token-1");
    expect(body.byIssue[0].title).toBe("developへのPRレビュー");
  });

  it("タイトルの取得に失敗しても、使用量本体はそのまま返す", async () => {
    sessionUsageFindMany.mockResolvedValue([
      sessionUsageRow({ sessionId: "pr", issueNumber: null, prNumber: 2691 }),
    ]);
    getInstallationToken.mockResolvedValue("token-1");
    fetchPullRequest.mockRejectedValue(new Error("404"));

    const response = await GET(request());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.byIssue[0].title).toBeNull();
    expect(body.byIssue[0].costUsd).toBe(1);
  });

  it("5時間枠の実測ヘッダが取れれば、換算レートとIssue別の枠%を計算して返す（#2988）", async () => {
    sessionUsageFindMany.mockResolvedValue([sessionUsageRow({ costUsd: 6 })]);
    // 集計はプラン枠を取得せず、取得済みのキャッシュだけを読む（#3304）
    peekClaudeUsageWindows.mockReturnValue([
      {
        key: "5h",
        label: "5時間",
        usedPercent: 20,
        remainingPercent: 80,
        // NOW(03:00Z)の3時間後(06:00Z)にリセット → ウィンドウ開始は01:00Z。
        resetsAt: Date.parse("2026-08-30T06:00:00.000Z") / 1000,
        status: "allowed",
        durationMs: 5 * 60 * 60_000,
      },
    ]);

    const response = await GET(request());
    const body = await response.json();

    expect(body.quotaEstimate).toEqual({
      usdPerPercent: 6 / 20,
      windowStartMs: Date.parse("2026-08-30T01:00:00.000Z"),
      windowCostUsd: 6,
    });
    expect(body.byIssue[0].quotaPercent).toBe(20);
  });

  it("プラン枠のキャッシュが無ければquotaEstimateはnull、Issueのquotaも全てnull", async () => {
    sessionUsageFindMany.mockResolvedValue([sessionUsageRow()]);
    peekClaudeUsageWindows.mockReturnValue(null);

    const response = await GET(request());
    const body = await response.json();

    expect(body.quotaEstimate).toBeNull();
    expect(body.byIssue[0].quotaPercent).toBeNull();
  });

  it("5時間枠のウィンドウが期間の開始より前へはみ出す場合、取得範囲をウィンドウ開始まで広げる（#2988）", async () => {
    // 日本時間2026-08-31 02:10（UTC 17:10）に設定。「1日」の期間開始は日本時間の今日0:00
    // = UTC 2026-08-30T15:00:00.000Z。
    vi.setSystemTime(new Date("2026-08-30T17:10:00.000Z"));
    sessionUsageFindMany.mockResolvedValue([sessionUsageRow({ costUsd: 6 })]);
    peekClaudeUsageWindows.mockReturnValue([
      {
        key: "5h",
        label: "5時間",
        usedPercent: 20,
        remainingPercent: 80,
        // リセットはUTC 18:00 → ウィンドウ開始は13:00Z。期間開始(15:00Z)より2時間早い。
        resetsAt: Date.parse("2026-08-30T18:00:00.000Z") / 1000,
        status: "allowed",
        durationMs: 5 * 60 * 60_000,
      },
    ]);

    const response = await GET(request(1));
    expect(response.status).toBe(200);

    // findManyへ渡された取得範囲が、期間の開始(15:00Z)ではなくウィンドウの開始(13:00Z)まで
    // 広がっていることを確かめる。
    const where = sessionUsageFindMany.mock.calls[0][0].where;
    expect(where.endedAt.gte.toISOString()).toBe("2026-08-30T13:00:00.000Z");
  });

  it("集計はプラン枠を取得せず、プラン枠の欄も返さない（#3304）", async () => {
    sessionUsageFindMany.mockResolvedValue([sessionUsageRow()]);

    const response = await GET(request());
    const body = await response.json();

    expect(fetchClaudeUsage).not.toHaveBeenCalled();
    expect(body).not.toHaveProperty("planUsage");
    expect(body).not.toHaveProperty("planNotConfigured");
    expect(body.byIssue).toHaveLength(1);
  });

  it("plan=1はプラン枠と換算だけを返し、集計・実行中のセッションは作らない（#3304）", async () => {
    sessionUsageFindMany.mockResolvedValue([sessionUsageRow({ costUsd: 6 })]);
    const claude = {
      windows: [
        {
          key: "5h",
          label: "5時間",
          usedPercent: 20,
          remainingPercent: 80,
          resetsAt: Date.parse("2026-08-30T06:00:00.000Z") / 1000,
          status: "allowed",
          durationMs: 5 * 60 * 60_000,
        },
      ],
      fetchedAt: Date.now(),
      stale: false,
    };
    fetchClaudeUsage.mockResolvedValue(claude);

    const response = await GET(request(7, "&plan=1"));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(fetchClaudeUsage).toHaveBeenCalledWith("test-token");
    expect(body.planUsage).toEqual({ claude, codex: null, gemini: null });
    expect(body.planNotConfigured).toEqual({ claude: false, codex: true, gemini: true });
    expect(body.quotaEstimate).toEqual({
      usdPerPercent: 6 / 20,
      windowStartMs: Date.parse("2026-08-30T01:00:00.000Z"),
      windowCostUsd: 6,
    });
    expect(body).not.toHaveProperty("byIssue");
    expect(body).not.toHaveProperty("currentSessions");
    expect(listDispatchSessions).not.toHaveBeenCalled();
  });

  it("plan=1でClaudeの取得に失敗しても、200でプラン枠なしとして返す（#3304）", async () => {
    fetchClaudeUsage.mockRejectedValue(new Error("boom"));

    const response = await GET(request(7, "&plan=1"));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.planUsage.claude).toBeNull();
    expect(body.quotaEstimate).toBeNull();
    expect(sessionUsageFindMany).not.toHaveBeenCalled();
  });

  it("plan=1でトークンが未設定なら、取得せずに未設定として返す（#3304）", async () => {
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN;

    const response = await GET(request(7, "&plan=1"));
    const body = await response.json();

    expect(fetchClaudeUsage).not.toHaveBeenCalled();
    expect(body.planNotConfigured.claude).toBe(true);
  });

  it("公開の記録は、利用者がアクセスできるリポジトリに限って取得する", async () => {
    sessionUsageFindMany.mockResolvedValue([]);

    await GET(request(7));

    expect(repositoryFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { installation: { userInstallations: { some: { userId: "user-1" } } } },
      }),
    );
    expect(publicationFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { repositoryFullName: { in: ["guchi-apps/issue-deck"] } },
      }),
    );
  });

  it("全体レビューは公開PRの行になり、含まれるIssueの実装は合計へ足さない（#6334）", async () => {
    sessionUsageFindMany.mockResolvedValue([
      sessionUsageRow({
        kind: "release-review",
        issueNumber: null,
        costUsd: 2,
        transcript: "/p/-tmp-issue-deck-release-review-issue-deck-6336-6866f051d51d/s.jsonl",
      }),
    ]);
    publicationFindMany.mockResolvedValue([
      {
        repositoryFullName: "guchi-apps/issue-deck",
        sequence: 56,
        pullRequestNumber: 6336,
        version: "8.153.1",
        branch: "release/56",
        status: "done",
        contents: { issues: [6000] },
        createdAt: new Date("2026-08-30T00:00:00.000Z"),
        finishedAt: new Date("2026-08-30T01:00:00.000Z"),
      },
    ]);
    sessionUsageGroupBy.mockResolvedValue([
      { repository: "issue-deck", issueNumber: 6000, _sum: { costUsd: 5 } },
    ]);

    const body = await (await GET(request(7))).json();

    expect(body.byIssue).toHaveLength(1);
    expect(body.byIssue[0]).toMatchObject({
      prNumber: 6336,
      title: "v8.153.1 の公開（release/56）",
      costUsd: 2,
      release: { includedCostUsd: 5, includedIssues: [{ issueNumber: 6000, costUsd: 5 }] },
    });
    expect(body.totals.costUsd).toBe(2);
    expect(fetchPullRequest).not.toHaveBeenCalled();
  });

  it("アクセス権の無いリポジトリの公開レビューの行は、出さず題名も取得しない", async () => {
    const hidden = repositoryRow("other-org", "secret-app", "repo-2");
    mockRepositories([repositoryRow(), hidden], [repositoryRow()]);
    sessionUsageFindMany.mockResolvedValue([
      sessionUsageRow({
        kind: "release-review",
        repository: "secret-app",
        issueNumber: null,
        transcript: "/p/-tmp-issue-deck-release-review-secret-app-12-6866f051d51d/s.jsonl",
      }),
    ]);

    const body = await (await GET(request(7))).json();

    expect(body.byIssue).toEqual([]);
    expect(body.totals.costUsd).toBe(0);
    expect(fetchPullRequest).not.toHaveBeenCalled();
  });

  it("同名リポジトリの自動修正は、ownerごとの行に分ける", async () => {
    const both = [repositoryRow(), repositoryRow("other-org", "issue-deck", "repo-2")];
    mockRepositories(both, both);
    const fix = (sessionId: string, releaseRepository: string | null, costUsd: number) =>
      sessionUsageRow({
        sessionId,
        kind: "release-fix",
        repository: null,
        issueNumber: null,
        costUsd,
        releaseRepository,
        releaseSequence: releaseRepository ? 56 : null,
        transcript: "/p/-tmp-issue-deck-release-fix-issue-deck-release-56-AbC123-repo/s.jsonl",
      });
    // 3件目は帰属先の無い旧い行で、候補が2つあるため数えない
    sessionUsageFindMany.mockResolvedValue([
      fix("a", "guchi-apps/issue-deck", 2),
      fix("b", "other-org/issue-deck", 3),
      fix("c", null, 100),
    ]);
    publicationFindMany.mockResolvedValue(
      ["guchi-apps/issue-deck", "other-org/issue-deck"].map((repositoryFullName) => ({
        repositoryFullName,
        sequence: 56,
        pullRequestNumber: 6336,
        version: null,
        branch: "release/56",
        status: "done",
        contents: { issues: [] },
        createdAt: new Date("2026-08-30T00:00:00.000Z"),
        finishedAt: new Date("2026-08-30T01:00:00.000Z"),
      })),
    );
    getInstallationToken.mockResolvedValue("token-1");

    const body = await (await GET(request(7))).json();

    expect(body.totals.costUsd).toBe(5);
    expect(
      Object.fromEntries(body.byIssue.map((row: { repository: string; costUsd: number }) => [row.repository, row.costUsd])),
    ).toEqual({ "guchi-apps/issue-deck": 2, "other-org/issue-deck": 3 });
  });

  it("同名リポジトリがあっても、実行URLでownerを特定できる記録は公開行へ足す", async () => {
    const both = [repositoryRow(), repositoryRow("other-org", "issue-deck", "repo-2")];
    mockRepositories(both, both);
    sessionUsageFindMany.mockResolvedValue([]);
    publicationFindMany.mockResolvedValue([
      {
        repositoryFullName: "guchi-apps/issue-deck",
        sequence: 56,
        pullRequestNumber: 6336,
        version: "8.153.1",
        branch: "release/56",
        status: "done",
        contents: { issues: [6000] },
        createdAt: new Date("2026-08-30T00:00:00.000Z"),
        finishedAt: new Date("2026-08-30T01:00:00.000Z"),
      },
    ]);
    sessionUsageGroupBy.mockResolvedValue([
      {
        repository: "issue-deck",
        issueNumber: 6000,
        runUrl: "https://github.com/guchi-apps/issue-deck/actions/runs/1",
        _sum: { costUsd: 5 },
      },
      {
        repository: "issue-deck",
        issueNumber: 6000,
        runUrl: "https://github.com/other-org/issue-deck/actions/runs/2",
        _sum: { costUsd: 7 },
      },
    ]);

    const body = await (await GET(request(7))).json();

    expect(body.byIssue[0].release.includedIssues).toMatchObject([{ issueNumber: 6000, costUsd: 5 }]);
    expect(body.byIssue[0].release.includedCostUsd).toBe(5);
  });

  it("同名リポジトリがあるとき、含まれるIssueの金額はownerを特定できる記録だけを足す", async () => {
    mockRepositories(
      [repositoryRow(), repositoryRow("other-org", "issue-deck", "repo-2")],
      [repositoryRow()],
    );
    sessionUsageFindMany.mockResolvedValue([]);
    publicationFindMany.mockResolvedValue([
      {
        repositoryFullName: "guchi-apps/issue-deck",
        sequence: 56,
        pullRequestNumber: 6336,
        version: "8.153.1",
        branch: "release/56",
        status: "done",
        contents: { issues: [6000] },
        createdAt: new Date("2026-08-30T00:00:00.000Z"),
        finishedAt: new Date("2026-08-30T01:00:00.000Z"),
      },
    ]);
    sessionUsageGroupBy.mockResolvedValue([
      { repository: "issue-deck", issueNumber: 6000, runUrl: null, _sum: { costUsd: 5 } },
      {
        repository: "issue-deck",
        issueNumber: 6000,
        runUrl: "https://github.com/other-org/issue-deck/actions/runs/1",
        _sum: { costUsd: 7 },
      },
    ]);

    const body = await (await GET(request(7))).json();

    expect(body.byIssue[0].release.includedIssues).toMatchObject([{ issueNumber: 6000, costUsd: null }]);
    expect(body.byIssue[0].release.includedCostUsd).toBe(0);
  });
});
