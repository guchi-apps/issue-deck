/**
 * ブラウザの`fetch`は、応答が返る前に通信が切れると`TypeError`を投げる。文言はブラウザごとに違い、
 * Safariは`Load failed`、Chromeは`Failed to fetch`、Firefoxは`NetworkError when attempting to fetch resource.`
 * になる。そのまま画面へ出すと何が起きたか伝わらないため、日本語の文へ置き換える。
 */
export const NETWORK_FAILURE_MESSAGE = "通信に失敗しました。接続を確認して、もう一度お試しください。";

/** つなぎ直している間に画面へ出す文言（#6180）。 */
export const RECONNECTING_MESSAGE = "通信に失敗しました。再接続しています…";

const NETWORK_FAILURE_PATTERN = /^(load failed|failed to fetch|networkerror when attempting to fetch resource\.?|network request failed|the network connection was lost\.?)$/i;

/** ブラウザの`fetch`が通信失敗で投げた例外かどうか。 */
export function isNetworkFailure(error: unknown): boolean {
  return error instanceof TypeError && NETWORK_FAILURE_PATTERN.test(error.message.trim());
}

/** 画面に出すエラー文言。通信失敗は日本語の定型文にし、それ以外は元のメッセージのまま返す。 */
export function clientErrorMessage(error: unknown): string {
  if (isNetworkFailure(error)) return NETWORK_FAILURE_MESSAGE;
  return error instanceof Error ? error.message : String(error);
}

/** つなぎ直すまでの待ち時間。要素の数が再試行の回数になる。 */
export const RETRY_DELAYS_MS: readonly number[] = [1000, 2000, 4000];

/** 圏外・画面が裏にある間に、戻るのを待つ時間の上限（1回の呼び出しの合計）。 */
const RECOVERY_WAIT_MS = 30_000;

export type RetryOptions = {
  /** 打ち切り。止まるのは待機と次の送り直しで、送信済みの1回は取り消さない。 */
  signal?: AbortSignal | null;
  /** 送り直すと決まるたびに呼ぶ（「再接続しています…」の表示用）。 */
  onRetry?: () => void;
  /** 通信失敗のほかに、待って送り直すエラー。 */
  isRetryable?: (error: unknown) => boolean;
  delaysMs?: readonly number[];
  /** 圏外・画面が裏の間に待つ上限。0なら待たない。 */
  recoveryWaitMs?: number;
};

function sleep(ms: number, signal?: AbortSignal | null): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done);
  });
}

function isUnreachable(): boolean {
  if (typeof document !== "undefined" && document.visibilityState === "hidden") return true;
  return typeof navigator !== "undefined" && navigator.onLine === false;
}

/** 圏内かつ画面が表になるまで待つ。待った時間（ミリ秒）を返す。 */
function waitUntilReachable(limitMs: number, signal?: AbortSignal | null): Promise<number> {
  if (limitMs <= 0 || signal?.aborted || !isUnreachable()) return Promise.resolve(0);
  const startedAt = Date.now();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      window.removeEventListener("online", check);
      document.removeEventListener("visibilitychange", check);
      signal?.removeEventListener("abort", done);
      resolve(Date.now() - startedAt);
    };
    const check = () => {
      if (!isUnreachable()) done();
    };
    const timer = setTimeout(done, limitMs);
    window.addEventListener("online", check);
    document.addEventListener("visibilitychange", check);
    signal?.addEventListener("abort", done);
  });
}

/**
 * 通信失敗のときに、間隔をあけて`run`をやり直す。
 *
 * **何度実行しても結果が変わらない通信だけに使う**（読み取りと、冪等キーを持つIssue作成など）。
 * 書き込みは、応答が返らなかっただけでサーバー側は実行済みの可能性があるため送り直さない。
 */
export async function retryOnNetworkFailure<T>(
  run: () => Promise<T>,
  {
    signal,
    onRetry,
    isRetryable,
    delaysMs = RETRY_DELAYS_MS,
    recoveryWaitMs = RECOVERY_WAIT_MS,
  }: RetryOptions = {},
): Promise<T> {
  let recoveryBudgetMs = recoveryWaitMs;
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      const retryable = isNetworkFailure(error) || Boolean(isRetryable?.(error));
      if (!retryable || attempt >= delaysMs.length || signal?.aborted) throw error;
      onRetry?.();
      await sleep(delaysMs[attempt], signal);
      recoveryBudgetMs -= await waitUntilReachable(recoveryBudgetMs, signal);
      // 素の`fetch`と同じく中断理由（既定は`AbortError`）を投げる。呼び出し側はこれで中断を見分ける
      if (signal?.aborted) throw signal.reason;
    }
  }
}
