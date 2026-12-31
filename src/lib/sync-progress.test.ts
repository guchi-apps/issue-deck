import { describe, expect, it } from "vitest";

import { readSyncEvents, syncPercent, syncProgressResponse, type SyncEvent } from "@/lib/sync-progress";

describe("syncPercent", () => {
  it("取り込み中は件数の割合を返し、全件終わっても99%で止める", () => {
    expect(syncPercent({ phase: "syncing", done: 13, total: 21 })).toBe(61);
    expect(syncPercent({ phase: "syncing", done: 21, total: 21 })).toBe(99);
  });

  it("件数が基準にならない工程は割合を出さない", () => {
    expect(syncPercent({ phase: "listing", done: 0, total: 0 })).toBeNull();
    expect(syncPercent({ phase: "linking", done: 21, total: 21 })).toBeNull();
    expect(syncPercent({ phase: "syncing", done: 0, total: 0 })).toBeNull();
  });
});

describe("syncProgressResponse / readSyncEvents", () => {
  async function collect(response: Response) {
    const events: SyncEvent[] = [];
    await readSyncEvents(response.body!, (event) => events.push(event));
    return events;
  }

  it("途中経過のあとに結果を返す", async () => {
    const events = await collect(
      syncProgressResponse(async (report) => {
        report({ phase: "syncing", done: 1, total: 2 });
        return { synced: 2, total: 2, errors: [] };
      }),
    );

    expect(events).toEqual([
      { type: "progress", phase: "syncing", done: 1, total: 2 },
      { type: "done", synced: 2, total: 2, errors: [] },
    ]);
  });

  it("全体が落ちたらfatalを返す", async () => {
    const events = await collect(
      syncProgressResponse(async () => {
        throw new Error("boom");
      }),
    );

    expect(events).toEqual([{ type: "fatal", message: "boom" }]);
  });

  it("受け取り側が切断しても処理は最後まで走る", async () => {
    let finished = false;
    let resume = () => {};
    const gate = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const response = syncProgressResponse(async (report) => {
      await gate;
      report({ phase: "syncing", done: 1, total: 1 });
      finished = true;
      return { synced: 1, total: 1, errors: [] };
    });

    await response.body!.cancel();
    resume();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(finished).toBe(true);
  });
});
