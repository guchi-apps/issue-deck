import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CREDIT_UNAVAILABLE_MS, fetchWithApiCredit, resetApiCreditState } from "@/lib/claude/credit";

const { readSharedTokenValue, findUnique, peekClaudeUsage } = vi.hoisted(() => ({
  readSharedTokenValue: vi.fn(),
  findUnique: vi.fn(),
  peekClaudeUsage: vi.fn(),
}));

vi.mock("@/lib/shared-token-reader", () => ({ readSharedTokenValue }));
vi.mock("@/lib/db", () => ({ db: { appSetting: { findUnique } } }));
vi.mock("@/lib/claude/usage", () => ({ peekClaudeUsage }));

const reply = (status: number, body = "") => vi.fn(async () => new Response(body, { status }));

describe("fetchWithApiCredit", () => {
  beforeEach(() => {
    resetApiCreditState();
    readSharedTokenValue.mockResolvedValue("sk-test");
    findUnique.mockResolvedValue(null);
    peekClaudeUsage.mockReturnValue(null);
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it("キーが未登録なら送らない", async () => {
    readSharedTokenValue.mockResolvedValue(null);
    const send = reply(200);
    expect(await fetchWithApiCredit(send)).toBeNull();
    expect(send).not.toHaveBeenCalled();
  });

  it("成功した応答はそのまま返す", async () => {
    const send = reply(200);
    expect((await fetchWithApiCredit(send))?.status).toBe(200);
    expect(send).toHaveBeenCalledWith("sk-test");
  });

  it("残高切れはサブスクへ戻し、しばらくクレジットを試さない", async () => {
    const send = reply(400, '{"error":{"message":"Your credit balance is too low"}}');
    expect(await fetchWithApiCredit(send, () => 0)).toBeNull();
    expect(await fetchWithApiCredit(send, () => CREDIT_UNAVAILABLE_MS - 1)).toBeNull();
    expect(send).toHaveBeenCalledTimes(1);
    await fetchWithApiCredit(send, () => CREDIT_UNAVAILABLE_MS);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("429は今回だけ戻し、次はまた試す", async () => {
    const send = reply(429);
    expect(await fetchWithApiCredit(send)).toBeNull();
    expect(await fetchWithApiCredit(send)).toBeNull();
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("内容の問題の400はそのまま返す", async () => {
    expect((await fetchWithApiCredit(reply(400, "max_tokens: invalid")))?.status).toBe(400);
  });

  it("「使わない」を選んでいればキーがあっても送らない（#6011）", async () => {
    findUnique.mockResolvedValue({ claudeCreditMode: "never" });
    const send = reply(200);
    expect(await fetchWithApiCredit(send)).toBeNull();
    expect(send).not.toHaveBeenCalled();
  });

  it("「枠の進みで判断」で枠に余裕があれば送らず、先行していれば送る（#6011）", async () => {
    findUnique.mockResolvedValue({ claudeCreditMode: "auto" });
    const now = 1_000_000_000_000;
    const window = (usedPercent: number) => ({
      key: "7d",
      label: "週間",
      usedPercent,
      remainingPercent: 100 - usedPercent,
      // 半分経過した枠
      resetsAt: (now + 3.5 * 24 * 60 * 60_000) / 1000,
      status: "allowed",
      durationMs: 7 * 24 * 60 * 60_000,
    });
    const send = reply(200);
    peekClaudeUsage.mockReturnValue({ windows: [window(30)], fetchedAt: now });
    expect(await fetchWithApiCredit(send, () => now)).toBeNull();
    peekClaudeUsage.mockReturnValue({ windows: [window(70)], fetchedAt: now });
    expect((await fetchWithApiCredit(send, () => now))?.status).toBe(200);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("設定を読めなければ従来どおり送る", async () => {
    findUnique.mockRejectedValue(new Error("db down"));
    expect((await fetchWithApiCredit(reply(200)))?.status).toBe(200);
  });
});
