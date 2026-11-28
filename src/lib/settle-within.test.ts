import { afterEach, describe, expect, it, vi } from "vitest";

import { settleWithin } from "@/lib/settle-within";

describe("settleWithin", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("時間内に終われば結果を返す", async () => {
    expect(await settleWithin(Promise.resolve("ok"), 1000)).toBe("ok");
  });

  it("超えたらnullを返し、処理は打ち切らない", async () => {
    vi.useFakeTimers();
    let done = false;
    const work = new Promise<string>((resolve) => setTimeout(() => resolve("late"), 100)).then((value) => {
      done = true;
      return value;
    });
    const result = settleWithin(work, 10);
    await vi.advanceTimersByTimeAsync(10);
    expect(await result).toBeNull();
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(100);
    expect(done).toBe(true);
  });
});
