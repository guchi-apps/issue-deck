import { describe, expect, it, vi, beforeEach } from "vitest";

const requireUserId = vi.fn();
const repositoryFindMany = vi.fn();
const syncRepositoryIssues = vi.fn();
const fillMissingProgress = vi.fn();
const closeStrandedProgress = vi.fn();

vi.mock("@/lib/auth-user", () => ({
  get requireUserId() {
    return requireUserId;
  },
}));

vi.mock("@/lib/db", () => ({
  db: {
    repository: {
      get findMany() {
        return repositoryFindMany;
      },
    },
  },
}));

vi.mock("@/lib/github/sync-issues", () => ({
  get syncRepositoryIssues() {
    return syncRepositoryIssues;
  },
}));

vi.mock("@/lib/github/progress-reconcile", () => ({
  get fillMissingProgress() {
    return fillMissingProgress;
  },
  get closeStrandedProgress() {
    return closeStrandedProgress;
  },
}));

import { POST } from "@/app/api/sync/issues/route";
import { readSyncEvents, type SyncEvent } from "@/lib/sync-progress";

async function readAll(response: Response) {
  const events: SyncEvent[] = [];
  await readSyncEvents(response.body!, (event) => events.push(event));
  return events;
}

/** 本処理は応答の本文が終わるまで続くため、結果を見る前に読み切る */
async function run() {
  const response = await POST();
  const done = (await readAll(response)).find((event) => event.type === "done");
  return { status: response.status, body: done! };
}

const REPO = {
  id: "repo-1",
  fullName: "guchi-apps/car-care",
  installation: { installationId: 42 },
};

beforeEach(() => {
  requireUserId.mockReset().mockResolvedValue("user-1");
  repositoryFindMany.mockReset().mockResolvedValue([REPO]);
  syncRepositoryIssues.mockReset().mockResolvedValue(3);
  fillMissingProgress.mockReset().mockResolvedValue(0);
  closeStrandedProgress.mockReset().mockResolvedValue(0);
});

describe("POST /api/sync/issues", () => {
  it("未ログインなら401", async () => {
    requireUserId.mockResolvedValue(null);

    const response = await POST();

    expect(response.status).toBe(401);
    expect(repositoryFindMany).not.toHaveBeenCalled();
  });

  it("Issueを取り込んだ後に、対象リポジトリの進捗を整える", async () => {
    const order: string[] = [];
    syncRepositoryIssues.mockImplementation(async () => {
      order.push("issues");
      return 0;
    });
    fillMissingProgress.mockImplementation(async () => void order.push("fill"));
    closeStrandedProgress.mockImplementation(async () => void order.push("close-stranded"));

    await run();

    // closedの取り残しはDBの開閉で判定するため、先に取り込んでおく必要がある
    expect(order).toEqual(["issues", "fill", "close-stranded"]);
    expect(fillMissingProgress).toHaveBeenCalledWith(["repo-1"]);
    expect(closeStrandedProgress).toHaveBeenCalledWith(["repo-1"]);
  });

  it("進捗の整理が失敗しても200で返し、理由をerrorsに載せる", async () => {
    fillMissingProgress.mockRejectedValue(new Error("boom"));

    const { status, body } = await run();

    expect(status).toBe(200);
    expect(body.errors).toEqual([{ label: "進捗の整理", message: "boom" }]);
    // **進捗の整理の失敗はsyncedから差し引かない（#1141）。** リポジトリ
    // 横断の失敗であり、Issueの取り込み自体は全リポジトリで成功しているため。
    // 以前は`repositories.length - errors.length`で数えていて、リポジトリが1つの環境では
    // 1 - 1 = 0 になり「1つも同期できなかった」と表示されていた
    expect(body.synced).toBe(1);
  });

  it("リポジトリ単位の失敗はsyncedから差し引く", async () => {
    syncRepositoryIssues.mockRejectedValue(new Error("repo failed"));

    const { body } = await run();

    expect(body.synced).toBe(0);
    expect(body.errors).toEqual([
      { label: "guchi-apps/car-care", message: "repo failed" },
    ]);
  });

  it("両方が失敗した場合、syncedはリポジトリ単位の失敗だけを反映する", async () => {
    syncRepositoryIssues.mockRejectedValue(new Error("repo failed"));
    fillMissingProgress.mockRejectedValue(new Error("boom"));

    const { body } = await run();

    expect(body.synced).toBe(0);
    // リポジトリ単位の失敗が先、進捗の整理の失敗が後の順で並ぶ
    expect(body.errors.map((error) => error.label)).toEqual([
      "guchi-apps/car-care",
      "進捗の整理",
    ]);
  });

  it("1件ごとの進捗を流し、そのあと進捗の整理の工程を知らせる", async () => {
    const events = await readAll(await POST());

    expect(events.slice(0, -1)).toEqual([
      { type: "progress", phase: "listing", done: 0, total: 0 },
      { type: "progress", phase: "syncing", done: 0, total: 1, issueCount: 0 },
      {
        type: "progress",
        phase: "syncing",
        done: 1,
        total: 1,
        current: "guchi-apps/car-care",
        issueCount: 3,
      },
      { type: "progress", phase: "linking", done: 1, total: 1, issueCount: 3 },
    ]);
    expect(events.at(-1)).toMatchObject({ type: "done", synced: 1, total: 1, issueCount: 3 });
  });
});
