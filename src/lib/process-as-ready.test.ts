import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { processAsReady } from "@/lib/process-as-ready";

type Item = { name: string; batch: boolean };

function after(ms: number, name: string, batch = true): Promise<Item> {
  return new Promise((resolve) => setTimeout(() => resolve({ name, batch }), ms));
}

async function run(tasks: Promise<Item>[]) {
  const calls: string[][] = [];
  const done = processAsReady(tasks, {
    shouldBatch: (item) => item.batch,
    flushAfterMs: [1_000, 3_000],
    process: async (items) => {
      calls.push(items.map((item) => item.name));
    },
  });
  return { calls, done };
}

describe("processAsReady（#6700）", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("区切りまでに全部揃えば、まとめ処理は1回で済む", async () => {
    const { calls, done } = await run([after(100, "a"), after(500, "b")]);
    await vi.advanceTimersByTimeAsync(500);
    await done;
    expect(calls).toEqual([["a", "b"]]);
  });

  it("まとめる必要が無いものは、届き次第すぐ処理する", async () => {
    const { calls, done } = await run([after(100, "a", false), after(5_000, "slow")]);
    await vi.advanceTimersByTimeAsync(100);
    expect(calls).toEqual([["a"]]);
    await vi.advanceTimersByTimeAsync(5_000);
    await done;
    expect(calls).toEqual([["a"], ["slow"]]);
  });

  it("遅い1件を待たず区切りの時刻で出し、回数は区切りの数＋1を超えない", async () => {
    const { calls, done } = await run([
      after(100, "a"),
      after(200, "b"),
      after(1_500, "c"),
      after(4_000, "d"),
      after(5_000, "e"),
      after(20_000, "slow"),
    ]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(calls).toEqual([["a", "b"]]);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(calls).toEqual([["a", "b"], ["c"]]);
    await vi.advanceTimersByTimeAsync(20_000);
    await done;
    expect(calls).toEqual([["a", "b"], ["c"], ["d", "e", "slow"]]);
  });

  it("区切りを過ぎて溜まりが無ければ、次に届いたものをすぐ出す", async () => {
    const { calls, done } = await run([after(2_000, "a"), after(10_000, "slow")]);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(calls).toEqual([["a"]]);
    await vi.advanceTimersByTimeAsync(10_000);
    await done;
  });

  it("処理の失敗は呼び出し元へ伝える", async () => {
    const result = processAsReady([Promise.resolve(1)], {
      shouldBatch: () => false,
      flushAfterMs: [],
      process: async () => {
        throw new Error("boom");
      },
    });
    await expect(result).rejects.toThrow("boom");
  });
});
