import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CREDIT_UNAVAILABLE_MS, fetchWithApiCredit, resetApiCreditState } from "@/lib/claude/credit";

const { readSharedTokenValue } = vi.hoisted(() => ({ readSharedTokenValue: vi.fn() }));

vi.mock("@/lib/shared-token-reader", () => ({ readSharedTokenValue }));

const reply = (status: number, body = "") => vi.fn(async () => new Response(body, { status }));

describe("fetchWithApiCredit", () => {
  beforeEach(() => {
    resetApiCreditState();
    readSharedTokenValue.mockResolvedValue("sk-test");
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
});
