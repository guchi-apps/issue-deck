import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = { number: number; title: string; state: "OPEN" | "CLOSED"; manualStep: boolean };

const world = vi.hoisted(() => ({
  tasks: [] as { publicationId: string; kind: string; issueNumber: number; title: string }[],
  issues: [] as Row[],
}));
const mocks = vi.hoisted(() => ({ createIssue: vi.fn(), fetchIssue: vi.fn(), updateIssue: vi.fn() }));

vi.mock("@/lib/db", () => ({
  db: {
    publicationTask: {
      findMany: async ({ where }: { where: { publicationId: string; kind: string } }) =>
        world.tasks.filter((t) => t.publicationId === where.publicationId && t.kind === where.kind),
      upsert: async ({ create }: { create: (typeof world.tasks)[number] }) => {
        if (!world.tasks.some((t) => t.publicationId === create.publicationId && t.issueNumber === create.issueNumber)) world.tasks.push(create);
      },
    },
    issue: {
      findMany: async ({ where, take }: { where: { number?: { in: number[] }; state?: string }; take?: number }) =>
        world.issues
          .filter((i) => (where.number ? where.number.in.includes(i.number) : i.state === where.state && i.manualStep))
          .sort((a, b) => b.number - a.number)
          .slice(0, take)
          .map(({ number, title, state }) => ({ number, title, state })),
      findFirst: async ({ where }: { where: { number?: number } }) => {
        const i = world.issues.find((r) => r.number === where.number && r.state === "OPEN" && r.manualStep);
        return i ? { number: i.number, title: i.title } : null;
      },
    },
  },
}));
vi.mock("@/lib/github/issues-api", () => ({ createIssue: mocks.createIssue, fetchIssue: mocks.fetchIssue, updateIssue: mocks.updateIssue }));
vi.mock("@/lib/publish-flow/github", () => ({ findRecentOpenIssueByMarker: async () => null }));

import { fileManualTasks, formatKnownManualTasks, listKnownManualTasks } from "@/lib/publish-flow/tasks";

const ctx = { owner: "guchi-apps", repo: "asset-manager", token: "token" };
const publication = { id: "p1", repositoryFullName: "guchi-apps/asset-manager", branch: "release/24", pullRequestNumber: 10 } as never;

beforeEach(() => {
  world.tasks = [];
  world.issues = [];
  mocks.createIssue.mockReset();
  mocks.fetchIssue.mockReset();
  mocks.updateIssue.mockReset();
  let next = 100;
  mocks.createIssue.mockImplementation(async () => ({ number: next++ }));
});

describe("fileManualTasks（#6205）", () => {
  it("この公開で起票済みのIssueの番号を報告されたら、起票し直さない（完了済みでも）", async () => {
    world.tasks = [{ publicationId: "p1", kind: "manual", issueNumber: 1946, title: "[手作業] トークンを発行する" }];
    world.issues = [{ number: 1946, title: "[手作業] トークンを発行する", state: "CLOSED", manualStep: true }];
    const filed = await fileManualTasks(ctx, publication, [{ title: "判定用トークンを発行する", body: "言い換えた手順", issue: 1946 }]);
    expect(mocks.createIssue).not.toHaveBeenCalled();
    expect(filed).toEqual([{ issueNumber: 1946, title: "[手作業] トークンを発行する" }]);
  });

  it("リポジトリで開いている手作業Issueの番号を報告されたら、使い回してこの公開の作業として記録する", async () => {
    world.issues = [{ number: 50, title: "[手作業] StatusHubでトークンを発行する", state: "OPEN", manualStep: true }];
    const filed = await fileManualTasks(ctx, publication, [{ title: "StatusHub で トークンを発行する", body: "", issue: 50 }]);
    expect(mocks.createIssue).not.toHaveBeenCalled();
    expect(filed.map((f) => f.issueNumber)).toEqual([50]);
    expect(world.tasks.map((t) => t.issueNumber)).toEqual([50]);
  });

  it("使い回す開いたIssueへ、公開が待っている目印を1回だけ足す（#6370）", async () => {
    world.issues = [{ number: 50, title: "[手作業] A", state: "OPEN", manualStep: true }];
    mocks.fetchIssue.mockResolvedValue({ state: "open", body: "手順" });
    await fileManualTasks(ctx, publication, [{ title: "A", body: "", issue: 50 }]);
    expect(mocks.updateIssue).toHaveBeenCalledWith("guchi-apps", "asset-manager", 50, "token", {
      body: "手順\n\n<!-- issue-deck:publication-manual:reused -->",
    });
    mocks.updateIssue.mockClear();
    mocks.fetchIssue.mockResolvedValue({ state: "open", body: "手順\n\n<!-- issue-deck:publication-manual:reused -->" });
    await fileManualTasks(ctx, publication, [{ title: "A", body: "", issue: 50 }]);
    expect(mocks.updateIssue).not.toHaveBeenCalled();
  });

  it("番号の無い報告は、題が同じでも題では照合しない（#5744）", async () => {
    world.issues = [{ number: 50, title: "[手作業] 登録する", state: "OPEN", manualStep: true }];
    await fileManualTasks(ctx, publication, [{ title: "登録する", body: "別の手順" }]);
    expect(mocks.createIssue).toHaveBeenCalledTimes(1);
  });

  it("一覧の上限（20件）から漏れた古い開いている手作業Issueも、番号を指されたら使い回す（#6210）", async () => {
    world.issues = Array.from({ length: 25 }, (_, i) => ({ number: i + 1, title: `[手作業] ${i + 1}`, state: "OPEN" as const, manualStep: true }));
    const known = await listKnownManualTasks("guchi-apps/asset-manager", "p1");
    expect(known.some((k) => k.issueNumber === 1)).toBe(false);
    const filed = await fileManualTasks(ctx, publication, [{ title: "古い作業", body: "", issue: 1 }]);
    expect(mocks.createIssue).not.toHaveBeenCalled();
    expect(filed.map((f) => f.issueNumber)).toEqual([1]);
  });

  it("一覧に無い番号は信じず、新しく起票する", async () => {
    const filed = await fileManualTasks(ctx, publication, [{ title: "Secretsを登録する", body: "手順", issue: 9999 }]);
    expect(mocks.createIssue).toHaveBeenCalledTimes(1);
    expect(filed.map((f) => f.issueNumber)).toEqual([100]);
  });

  it("同じ報告で同じIssueを2回指しても、1件として返す", async () => {
    world.issues = [{ number: 50, title: "[手作業] A", state: "OPEN", manualStep: true }];
    const filed = await fileManualTasks(ctx, publication, [
      { title: "A", body: "", issue: 50 },
      { title: "A'", body: "", issue: 50 },
    ]);
    expect(filed).toHaveLength(1);
  });
});

describe("listKnownManualTasks・formatKnownManualTasks", () => {
  it("この公開の作業（完了を含む）と開いている手作業Issueを、重複なく並べる", async () => {
    world.tasks = [{ publicationId: "p1", kind: "manual", issueNumber: 3, title: "[手作業] A" }];
    world.issues = [
      { number: 3, title: "[手作業] A", state: "CLOSED", manualStep: true },
      { number: 5, title: "[手作業] B", state: "OPEN", manualStep: true },
    ];
    const known = await listKnownManualTasks("guchi-apps/asset-manager", "p1");
    expect(known).toEqual([
      { issueNumber: 3, title: "[手作業] A", closed: true },
      { issueNumber: 5, title: "[手作業] B", closed: false },
    ]);
    const text = formatKnownManualTasks(known);
    expect(text).toContain("- #3 [手作業] A（完了）");
    expect(text).toContain("- #5 [手作業] B");
    expect(formatKnownManualTasks([])).toBe("");
  });
});
