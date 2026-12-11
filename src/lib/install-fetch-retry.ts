import { retryOnNetworkFailure, type RetryOptions } from "@/lib/client-error-message";

const INSTALLED = Symbol.for("issue-deck.fetch-retry");

/** 自分のサーバーの`/api/`への読み取り（GET・HEAD）かどうか。 */
function isApiRead(input: RequestInfo | URL, init: RequestInit | undefined, base: string): boolean {
  const isRequest = typeof Request !== "undefined" && input instanceof Request;
  const method = (init?.method ?? (isRequest ? input.method : "GET")).toUpperCase();
  if (method !== "GET" && method !== "HEAD") return false;
  const url = new URL(isRequest ? input.url : String(input), base);
  return url.origin === new URL(base).origin && url.pathname.startsWith("/api/");
}

/**
 * `window.fetch`を包み、`/api/`の読み取りだけを通信失敗時に自動でつなぎ直す（#6180）。
 * 画面ごとの`fetch`は素のまま書けばよい。**書き込みはここでは送り直さない**（二重実行になるため）。
 */
export function installFetchRetry(
  target: Window & { [INSTALLED]?: boolean } = window,
  options?: Pick<RetryOptions, "delaysMs">,
): void {
  if (target[INSTALLED]) return;
  target[INSTALLED] = true;
  const original = target.fetch.bind(target);
  target.fetch = (input, init) => {
    if (!isApiRead(input, init, target.location.href)) return original(input, init);
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    return retryOnNetworkFailure(() => original(input, init), { ...options, signal });
  };
}
