import { describe, expect, it, vi, beforeEach } from "vitest";

const requireUserId = vi.fn();
const repositoryFindMany = vi.fn();
const syncRepositoryIssues = vi.fn();
const addMissingProjectItems = vi.fn();
const syncProjectStatuses = vi.fn();
const closeStrandedProjectItems = vi.fn();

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

vi.mock("@/lib/github/sync-project-status", () => ({
  get addMissingProjectItems() {
    return addMissingProjectItems;
  },
  get syncProjectStatuses() {
    return syncProjectStatuses;
  },
  get closeStrandedProjectItems() {
    return closeStrandedProjectItems;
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
  addMissingProjectItems.mockReset().mockResolvedValue({ added: 0, skipped: false });
  syncProjectStatuses.mockReset().mockResolvedValue({ updated: 0, cleared: 0, skipped: false });
  closeStrandedProjectItems.mockReset().mockResolvedValue({ closed: 0, skipped: false });
});

describe("POST /api/sync/issues", () => {
  it("未ログインなら401", async () => {
    requireUserId.mockResolvedValue(null);

    const response = await POST();

    expect(response.status).toBe(401);
    expect(repositoryFindMany).not.toHaveBeenCalled();
  });

  // **順序が仕様（#1137）。** 逆順にすると、addMissingProjectItemsが追加直後に書いた
  // Statusを、syncProjectStatusesがProjectの読み直し結果（まだReadyを返さないことがある）で
  // 上書きしてしまう。DBがnullのままだと、載せた直後の最初のドラッグが無反応になる（#1132）。
  it("Projectの取り込みを先に行い、盤面への追加をそのあとに行う", async () => {
    const order: string[] = [];
    syncProjectStatuses.mockImplementation(async () => {
      order.push("sync");
      return { updated: 0, cleared: 0, skipped: false };
    });
    addMissingProjectItems.mockImplementation(async () => {
      order.push("backfill");
      return { added: 0, skipped: false };
    });

    await run();

    expect(order).toEqual(["sync", "backfill"]);
  });

  // 取り残しの是正は最後（#1856）。先に置くとsyncProjectStatusesがProjectの読み直し結果で
  // DBを上書きし、直した値が消える（#1137と同じ理由）
  it("closedなのに実装中に残っているIssueの是正は、取り込み・追加のあとに行う", async () => {
    const order: string[] = [];
    syncProjectStatuses.mockImplementation(async () => {
      order.push("sync");
      return { updated: 0, cleared: 0, skipped: false };
    });
    addMissingProjectItems.mockImplementation(async () => {
      order.push("backfill");
      return { added: 0, skipped: false };
    });
    closeStrandedProjectItems.mockImplementation(async () => {
      order.push("close-stranded");
      return { closed: 0, skipped: false };
    });

    await run();

    expect(order).toEqual(["sync", "backfill", "close-stranded"]);
  });

  it("Issueの取り込みはProject連携より先に行う", async () => {
    const order: string[] = [];
    syncRepositoryIssues.mockImplementation(async () => {
      order.push("issues");
    });
    syncProjectStatuses.mockImplementation(async () => {
      order.push("sync");
      return { updated: 0, cleared: 0, skipped: false };
    });

    await run();

    // 盤面へ載せる際にDBのIssue行を更新するため、先に取り込んでおく必要がある
    expect(order).toEqual(["issues", "sync"]);
  });

  it("Project連携が無効（skipped）なら盤面への追加を行わない", async () => {
    syncProjectStatuses.mockResolvedValue({ updated: 0, cleared: 0, skipped: true });

    await run();

    expect(addMissingProjectItems).not.toHaveBeenCalled();
  });

  it("Project連携が失敗しても200で返し、理由をerrorsに載せる", async () => {
    syncProjectStatuses.mockRejectedValue(new Error("boom"));

    const { status, body } = await run();

    expect(status).toBe(200);
    expect(body.errors).toEqual([{ label: "Project連携", message: "boom" }]);
    // **Project連携の失敗はsyncedから差し引かない（#1141）。** インストール単位・リポジトリ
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
    syncProjectStatuses.mockRejectedValue(new Error("boom"));

    const { body } = await run();

    expect(body.synced).toBe(0);
    // リポジトリ単位の失敗が先、Project連携の失敗が後の順で並ぶ
    expect(body.errors.map((error) => error.label)).toEqual([
      "guchi-apps/car-care",
      "Project連携",
    ]);
  });

  it("1件ごとの進捗を流し、そのあとProject連携の工程を知らせる", async () => {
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
