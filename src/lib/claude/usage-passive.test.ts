import { beforeEach, describe, expect, it, vi } from "vitest";

const fetchClaudeUsage = vi.fn();
const peekClaudeUsage = vi.fn();
vi.mock("@/lib/claude/usage", () => ({
  fetchClaudeUsage: (...args: unknown[]) => fetchClaudeUsage(...args),
  peekClaudeUsage: () => peekClaudeUsage(),
}));

const { readClaudeUsagePassively } = await import("@/lib/claude/usage-passive");

const NOW = 1_000_000_000_000;
const cached = (resetsAtMs: number) => ({
  windows: [{ key: "5h", resetsAt: resetsAtMs / 1000 }],
  fetchedAt: NOW - 600_000,
});

describe("readClaudeUsagePassively", () => {
  beforeEach(() => {
    fetchClaudeUsage.mockReset().mockResolvedValue({ windows: [], fetchedAt: NOW, stale: false });
    peekClaudeUsage.mockReset().mockReturnValue(null);
  });

  it("5時間枠が動いている間は取り直す", async () => {
    peekClaudeUsage.mockReturnValue(cached(NOW + 60_000));
    await readClaudeUsagePassively("token", NOW);
    expect(fetchClaudeUsage).toHaveBeenCalledWith("token");
  });

  it("枠が止まっていて使っていなければ、送らずに最後の値を返す", async () => {
    peekClaudeUsage.mockReturnValue(cached(NOW - 60_000));
    expect(await readClaudeUsagePassively("token", NOW)).toEqual(cached(NOW - 60_000));
    expect(await readClaudeUsagePassively("token", NOW, async () => false)).not.toBeNull();
    expect(fetchClaudeUsage).not.toHaveBeenCalled();
  });

  it("値が無くても、作業中なら取得する", async () => {
    await readClaudeUsagePassively("token", NOW, async () => true);
    expect(fetchClaudeUsage).toHaveBeenCalledTimes(1);
  });

  it("作業中かどうかを調べられなければ送らない", async () => {
    await readClaudeUsagePassively("token", NOW, () => Promise.reject(new Error("db")));
    expect(fetchClaudeUsage).not.toHaveBeenCalled();
  });

  it("取得に失敗したら前の値にstaleを付ける", async () => {
    peekClaudeUsage.mockReturnValue(cached(NOW + 60_000));
    fetchClaudeUsage.mockRejectedValue(new Error("timeout"));
    expect(await readClaudeUsagePassively("token", NOW)).toMatchObject({ stale: true });
  });
});
