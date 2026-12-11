import { describe, expect, it, vi } from "vitest";

import {
  clientErrorMessage,
  isNetworkFailure,
  NETWORK_FAILURE_MESSAGE,
  retryOnNetworkFailure,
} from "./client-error-message";

describe("clientErrorMessage", () => {
  it.each(["Load failed", "Failed to fetch", "NetworkError when attempting to fetch resource."])(
    "%s を日本語にする",
    (message) => {
      expect(clientErrorMessage(new TypeError(message))).toBe(NETWORK_FAILURE_MESSAGE);
    },
  );

  it("通信失敗以外はそのまま返す", () => {
    expect(clientErrorMessage(new Error("Load failed"))).toBe("Load failed");
    expect(clientErrorMessage(new Error("権限がありません"))).toBe("権限がありません");
    expect(clientErrorMessage("x")).toBe("x");
    expect(isNetworkFailure(new TypeError("Cannot read properties of undefined"))).toBe(false);
  });
});

describe("retryOnNetworkFailure", () => {
  const delaysMs = [0, 0, 0];
  const failure = () => new TypeError("Load failed");

  it("通信が戻れば結果を返し、送り直すたびに知らせる", async () => {
    const run = vi.fn().mockRejectedValueOnce(failure()).mockRejectedValueOnce(failure()).mockResolvedValueOnce("ok");
    const onRetry = vi.fn();
    await expect(retryOnNetworkFailure(run, { delaysMs, onRetry })).resolves.toBe("ok");
    expect(run).toHaveBeenCalledTimes(3);
    expect(onRetry).toHaveBeenCalledTimes(2);
  });

  it("3回送り直しても失敗したら例外を返す", async () => {
    const run = vi.fn().mockRejectedValue(failure());
    await expect(retryOnNetworkFailure(run, { delaysMs })).rejects.toThrow("Load failed");
    expect(run).toHaveBeenCalledTimes(4);
  });

  it("通信失敗以外は送り直さない", async () => {
    const run = vi.fn().mockRejectedValue(new Error("boom"));
    await expect(retryOnNetworkFailure(run, { delaysMs })).rejects.toThrow("boom");
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("待っている間に打ち切ったら送り直さず、AbortErrorを返す", async () => {
    const run = vi.fn().mockRejectedValue(failure());
    const controller = new AbortController();
    const result = retryOnNetworkFailure(run, {
      delaysMs: [60_000],
      signal: controller.signal,
      onRetry: () => queueMicrotask(() => controller.abort()),
    });
    await expect(result).rejects.toMatchObject({ name: "AbortError" });
    expect(run).toHaveBeenCalledTimes(1);
  });
});
