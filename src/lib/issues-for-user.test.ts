import { beforeEach, describe, expect, it, vi } from "vitest";

const issueFindMany = vi.fn();
const selectPlanReviewHoldKeys = vi.fn();

vi.mock("@/lib/notifications/check-user-push", () => ({
  selectPlanReviewHoldKeys: (...args: unknown[]) => selectPlanReviewHoldKeys(...args),
  selectPendingCommandApprovalKeys: async () => new Set(),
}));

vi.mock("@/lib/db", () => ({
  db: {
    issue: {
      get findMany() {
        return issueFindMany;
      },
    },
  },
}));

vi.mock("@/lib/dispatch/pending-dispatch", () => ({
  getPendingDispatchAtByIssue: async () => new Map(),
}));

vi.mock("@/lib/manual-step-verification-patrol", () => ({
  listManualStepVerifiedAtByIssue: async () => new Map(),
}));

vi.mock("@/lib/parent-run/child-state-query", () => ({
  getParentRunChildMarksByIssue: async () => new Map(),
  toParentRunChildMark: () => null,
}));

import { getIssuesForUser } from "@/lib/issues-for-user";

function row(number: number, state: "OPEN" | "CLOSED") {
  const date = new Date("2026-01-01T00:00:00.000Z");
  return {
    id: `id-${number}`,
    githubIssueId: BigInt(number),
    number,
    title: `Issue ${number}`,
    state,
    stateReason: null,
    authorLogin: "author",
    assigneeLogin: null,
    labels: [],
    milestoneTitle: null,
    milestoneOpen: null,
    milestoneClosed: null,
    commentCount: 0,
    githubCreatedAt: date,
    githubUpdatedAt: date,
    githubClosedAt: state === "CLOSED" ? date : null,
    checkUserLabeledAt: null,
    qaAnswerPendingAt: null,
    lastCommentAt: null,
    projectStatus: null,
    htmlUrl: `https://github.com/owner/repo/issues/${number}`,
    repository: { fullName: "owner/repo", private: false, archived: false },
    favoritedBy: [],
    commentReadBy: [],
  };
}

describe("getIssuesForUser の本文（#3390）", () => {
  beforeEach(() => {
    selectPlanReviewHoldKeys.mockReset().mockResolvedValue(new Set());
    issueFindMany.mockReset().mockImplementation(async (args: { select?: unknown }) =>
      args.select ? [{ id: "id-1", body: "本文 1" }] : [row(1, "OPEN"), row(2, "CLOSED")],
    );
  });

  it("既定ではopenの本文だけを持たせ、closedは外して印を立てる", async () => {
    const [open, closed] = await getIssuesForUser("user-1");
    expect(open.body).toBe("本文 1");
    expect(open.bodyOmitted).toBeUndefined();
    expect(closed.body).toBe("");
    expect(closed.bodyOmitted).toBe(true);
  });

  it("一覧の本体クエリは本文を読まず、open分だけを別クエリで引く（#4255）", async () => {
    await getIssuesForUser("user-1");
    const [bodies, main] = issueFindMany.mock.calls.map(([args]) => args);
    expect(main.omit).toEqual({ body: true });
    expect(bodies.where.state).toBe("OPEN");
    expect(bodies.select).toEqual({ id: true, body: true });
  });

  it("openの本文を読んだ後に作成・再オープンされた行は、本文を読み足す（#6521）", async () => {
    issueFindMany.mockReset().mockImplementation(
      async (args: { select?: unknown; where: { id?: { in?: string[] } } }) => {
        if (!args.select) return [row(1, "OPEN"), row(2, "OPEN"), row(3, "CLOSED")];
        return args.where.id?.in ? [{ id: "id-2", body: "本文 2" }] : [{ id: "id-1", body: "本文 1" }];
      },
    );

    const issues = await getIssuesForUser("user-1");

    expect(issues.map((issue) => issue.body)).toEqual(["本文 1", "本文 2", ""]);
    expect(issueFindMany.mock.calls[2][0].where).toEqual({ id: { in: ["id-2"] } });
  });

  it("`none`なら本文用のクエリを発行しない（#4255）", async () => {
    await getIssuesForUser("user-1", { bodies: "none" });
    expect(issueFindMany).toHaveBeenCalledTimes(1);
  });

  it("`none`なら全件の本文を外す", async () => {
    const issues = await getIssuesForUser("user-1", { bodies: "none" });
    expect(issues.map((issue) => [issue.body, issue.bodyOmitted])).toEqual([
      ["", true],
      ["", true],
    ]);
  });
});

describe("getIssuesForUser の計画レビュー待ちの印（#6284）", () => {
  it("openの確認待ちだけを判定にかけ、当たったIssueへ印を付ける", async () => {
    const checkUser = { checkUserLabeledAt: new Date("2026-01-01T00:00:00.000Z") };
    issueFindMany.mockReset().mockImplementation(async (args: { select?: unknown }) =>
      args.select
        ? []
        : [{ ...row(1, "OPEN"), ...checkUser }, row(2, "OPEN"), { ...row(3, "CLOSED"), ...checkUser }],
    );
    selectPlanReviewHoldKeys.mockReset().mockResolvedValue(new Set(["owner/repo#1"]));

    const issues = await getIssuesForUser("user-1");

    expect(selectPlanReviewHoldKeys.mock.calls[0][0]).toEqual([
      { repositoryFullName: "owner/repo", issueNumber: 1 },
    ]);
    expect(issues.map((issue) => issue.planReviewPending)).toEqual([true, false, false]);
  });
});

describe("getIssuesForUser の500件ずつの読み取り（#6513）", () => {
  type MainArgs = { select?: unknown; where: { id?: { gt: string } }; take: number };

  // idの昇順がnumberの順になるように桁を揃える
  const rowAt = (n: number) => ({ ...row(n, "OPEN"), id: `id-${String(n).padStart(4, "0")}` });

  function mockRows(rows: ReturnType<typeof rowAt>[]) {
    issueFindMany.mockReset().mockImplementation(async (args: MainArgs) => {
      if (args.select) return [];
      const gt = args.where.id?.gt;
      return rows.filter((r) => gt === undefined || r.id > gt).slice(0, args.take);
    });
  }

  beforeEach(() => {
    selectPlanReviewHoldKeys.mockReset().mockResolvedValue(new Set());
  });

  it.each([
    [0, 1],
    [500, 2],
    [501, 2],
  ])("%i件でも欠落・重複なくid順に返す", async (count, mainQueries) => {
    mockRows(Array.from({ length: count }, (_, i) => rowAt(i + 1)));

    const issues = await getIssuesForUser("user-1", { bodies: "none" });

    expect(issues.map((issue) => issue.number)).toEqual(Array.from({ length: count }, (_, i) => i + 1));
    expect(issueFindMany).toHaveBeenCalledTimes(mainQueries);
  });

  it("2回目以降のバッチの行にも、後段の印が付く", async () => {
    const rows = Array.from({ length: 501 }, (_, i) => rowAt(i + 1));
    rows[500] = { ...rows[500], checkUserLabeledAt: new Date("2026-01-01T00:00:00.000Z") as never };
    mockRows(rows);
    selectPlanReviewHoldKeys.mockResolvedValue(new Set(["owner/repo#501"]));

    const issues = await getIssuesForUser("user-1");

    expect(selectPlanReviewHoldKeys.mock.calls[0][0]).toEqual([
      { repositoryFullName: "owner/repo", issueNumber: 501 },
    ]);
    expect(issues[500].planReviewPending).toBe(true);
  });
});
