"use client";

import { useEffect, useState } from "react";

import type { PrivacyTermMatch } from "@/lib/privacy/match";

export type PrivacyPrecheckResult = {
  isPublic: boolean;
  hit: boolean;
  termMatches: PrivacyTermMatch[];
  aiProbability: number | null;
};

/** 入力が止まってから点検するまでの待ち。打鍵ごとにAIへ送らないため */
const DEBOUNCE_MS = 1200;

/**
 * Issue作成画面の起票前の点検（#6212）。書きかけの本文を`POST /api/privacy/check`へ送り、
 * 公開リポジトリへ伏せたい語・勤務先を連想させる記述が載りそうかを返す。**作成は止めない。**
 * 点検に失敗したときは何も出さない（点検が落ちて作成できなくなる方が困る）。
 */
export function usePrivacyPrecheck(repositoryFullName: string, text: string, enabled: boolean) {
  const [result, setResult] = useState<PrivacyPrecheckResult | null>(null);

  useEffect(() => {
    if (!enabled || !repositoryFullName || !text.trim()) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setResult(null);
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => {
      fetch("/api/privacy/check", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ repositoryFullName, text }),
        signal: controller.signal,
      })
        .then(async (res) => (res.ok ? ((await res.json()) as PrivacyPrecheckResult) : null))
        .then((next) => {
          if (!controller.signal.aborted) setResult(next);
        })
        .catch(() => undefined);
    }, DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [repositoryFullName, text, enabled]);

  return result;
}
