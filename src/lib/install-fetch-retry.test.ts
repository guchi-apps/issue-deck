import { describe, expect, it, vi } from "vitest";

import { installFetchRetry } from "./install-fetch-retry";

function setup() {
  const fetchMock = vi
    .fn()
    .mockRejectedValueOnce(new TypeError("Load failed"))
    .mockResolvedValue(new Response("ok"));
  const target = {
    fetch: fetchMock,
    location: { href: "https://example.test/dashboard" },
  } as unknown as Window;
  installFetchRetry(target, { delaysMs: [0] });
  return { target, fetchMock };
}

describe("installFetchRetry", () => {
  it("/api/の読み込みは通信失敗を送り直す", async () => {
    const { target, fetchMock } = setup();
    await expect(target.fetch("/api/issues")).resolves.toBeInstanceOf(Response);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each(["POST", "PATCH", "DELETE"])("書き込み（%s）は送り直さない", async (method) => {
    const { target, fetchMock } = setup();
    await expect(target.fetch("/api/issues", { method })).rejects.toThrow("Load failed");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each(["https://other.test/api/x", "/dashboard"])("%s は包まない", async (url) => {
    const { target, fetchMock } = setup();
    await expect(target.fetch(url)).rejects.toThrow("Load failed");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("2回呼んでも二重に包まない", () => {
    const { target } = setup();
    const wrapped = target.fetch;
    installFetchRetry(target);
    expect(target.fetch).toBe(wrapped);
  });
});
