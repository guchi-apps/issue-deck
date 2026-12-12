"use client";

import { useCallback, useState } from "react";

import type { IssueSuggestLabelInput, IssueSuggestResult } from "@/lib/claude/issue-suggest";

import { clientErrorMessage, retryOnNetworkFailure } from "@/lib/client-error-message";
export function useIssueSuggest() {
  const [isGenerating, setIsGenerating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notConfigured, setNotConfigured] = useState(false);
  const [isReconnecting, setIsReconnecting] = useState(false);

  const generate = useCallback(
    async (
      body: string,
      labels: IssueSuggestLabelInput[],
      { signal, repository }: { signal?: AbortSignal; repository?: string } = {},
    ): Promise<IssueSuggestResult | null> => {
      setIsGenerating(true);
      setError(null);
      setNotConfigured(false);

      try {
        // 判定は何も書き込まないので、POSTでも送り直してよい
        const res = await retryOnNetworkFailure(
          () =>
            fetch("/api/issues/suggest", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ body, labels, repository }),
            }),
          // 打ち切れる呼び出し元だけが送り直す（判定の後に作成が続くため）
          signal ? { signal, onRetry: () => setIsReconnecting(true) } : { delaysMs: [] },
        );
        if (signal?.aborted) return null;
        if (res.status === 501) {
          setNotConfigured(true);
          return null;
        }
        if (!res.ok) {
          const data: { message?: string } = await res.json().catch(() => ({}));
          throw new Error(data.message ?? `提案の生成に失敗しました (${res.status})`);
        }
        return (await res.json()) as IssueSuggestResult;
      } catch (err) {
        if (!signal?.aborted) setError(clientErrorMessage(err));
        return null;
      } finally {
        setIsReconnecting(false);
        setIsGenerating(false);
      }
    },
    [],
  );

  return { isGenerating, isReconnecting, error, notConfigured, generate };
}
