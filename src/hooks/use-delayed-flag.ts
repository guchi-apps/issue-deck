"use client";

import { useEffect, useState } from "react";

/** 読み込み表示を出すまでの待ち時間（#5846）。これより早く終わる通信では何も出さず、ちらつかせない */
export const DELAYED_LOADING_MS = 1_000;

/** `active`が`delayMs`以上続いている間だけ真を返す。偽に戻った時点で即座に偽になる。 */
export function useDelayedFlag(active: boolean, delayMs: number = DELAYED_LOADING_MS): boolean {
  const [elapsed, setElapsed] = useState(false);

  useEffect(() => {
    if (!active) return;
    const timerId = window.setTimeout(() => setElapsed(true), delayMs);
    return () => {
      window.clearTimeout(timerId);
      setElapsed(false);
    };
  }, [active, delayMs]);

  return active && elapsed;
}
