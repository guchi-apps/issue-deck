"use client";

import { useEffect, useState } from "react";

import { fetchWithTimeout } from "@/lib/fetch-with-timeout";
import type { PullRequestCiCheck } from "@/types/pull-request";

/** 内訳（`use-workflow-run-progress.ts`）と同じ間隔 */
const POLL_INTERVAL_MS = 15_000;

/**
 * PR1件のCIのチェック一覧を、**呼び出し側を描いている間だけ**取り直し続ける（公開画面の「CI」。#6537）。
 * タブが裏にある間は取りに行かない。
 */
export function usePullRequestChecks(repositoryFullName: string, number: number) {
  const [state, setState] = useState<{ key: string; checks: PullRequestCiCheck[] | null; error: string | null }>({
    key: "",
    checks: null,
    error: null,
  });
  const key = `${repositoryFullName}#${number}`;

  useEffect(() => {
    const [owner, repo] = repositoryFullName.split("/");
    const controller = new AbortController();

    async function load() {
      if (document.hidden) return;
      try {
        const res = await fetchWithTimeout(
          `/api/pull-requests/checks?owner=${encodeURIComponent(owner)}&repo=${encodeURIComponent(repo)}&number=${number}`,
          { signal: controller.signal },
        );
        if (!res.ok) throw new Error(String(res.status));
        const data: { ciChecks: PullRequestCiCheck[] } = await res.json();
        if (!controller.signal.aborted) setState({ key, checks: data.ciChecks, error: null });
      } catch {
        if (controller.signal.aborted) return;
        // 取り直しの失敗では、前に取れた一覧を残す
        setState((prev) => ({
          key,
          checks: prev.key === key ? prev.checks : null,
          error: "CIの内訳を取得できませんでした",
        }));
      }
    }

    void load();
    const timer = setInterval(() => void load(), POLL_INTERVAL_MS);
    return () => {
      controller.abort();
      clearInterval(timer);
    };
  }, [repositoryFullName, number, key]);

  return state.key === key ? { checks: state.checks, error: state.error } : { checks: null, error: null };
}
