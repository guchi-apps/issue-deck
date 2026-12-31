"use client";

import { useSearchParams } from "next/navigation";
import { useCallback, useEffect } from "react";

import { useHistoryNavigation } from "@/hooks/use-history-navigation";
import { CHECK_FLOW_PARAM } from "@/lib/check-flow/queue";
import { recordHistoryPush } from "@/lib/history-stack";

/**
 * 全画面の確認待ち（#6677）の開閉をURLの`checkflow`に持つ。
 *
 * **起点は`window.location`にする**。一覧のタップでは画面遷移の直後に続けて開くため、
 * 描画時点の`searchParams`を起点にすると直前の遷移が消える。
 */
export function useCheckFlow() {
  const searchParams = useSearchParams();
  const { goBackOrFallback } = useHistoryNavigation();
  const value = searchParams.get(CHECK_FLOW_PARAM);

  const write = useCallback((next: string | null, history: "push" | "replace") => {
    const url = new URL(window.location.href);
    if (next === null) url.searchParams.delete(CHECK_FLOW_PARAM);
    else url.searchParams.set(CHECK_FLOW_PARAM, next);
    const path = `${url.pathname}${url.search}`;
    if (history === "push") {
      recordHistoryPush();
      window.history.pushState(null, "", path);
    } else {
      window.history.replaceState(null, "", path);
    }
  }, []);

  const open = useCallback((key: string) => write(key, "push"), [write]);
  const show = useCallback((key: string) => write(key, "replace"), [write]);
  const close = useCallback(
    () => goBackOrFallback(() => write(null, "replace")),
    [goBackOrFallback, write],
  );

  return { value, open, show, close };
}

/** 開いている間は下の画面がスクロールしないようにする */
export function useLockBodyScroll(locked: boolean) {
  useEffect(() => {
    if (!locked) return;
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = previous;
    };
  }, [locked]);
}
