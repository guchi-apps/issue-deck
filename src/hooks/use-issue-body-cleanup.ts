"use client";

import { useCallback, useState } from "react";

import type { IssueBodyCleanupResult } from "@/lib/claude/issue-body-cleanup";

import { clientErrorMessage } from "@/lib/client-error-message";
export function useIssueBodyCleanup() {
  const [isGenerating, setIsGenerating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notConfigured, setNotConfigured] = useState(false);

  const generate = useCallback(async (body: string, repository?: string): Promise<IssueBodyCleanupResult | null> => {
    setIsGenerating(true);
    setError(null);
    setNotConfigured(false);

    try {
      const res = await fetch("/api/issues/body-cleanup", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ body, repository }),
      });
      if (res.status === 501) {
        setNotConfigured(true);
        return null;
      }
      if (!res.ok) {
        const data: { message?: string } = await res.json().catch(() => ({}));
        throw new Error(data.message ?? `本文の整形に失敗しました (${res.status})`);
      }
      return (await res.json()) as IssueBodyCleanupResult;
    } catch (err) {
      setError(clientErrorMessage(err));
      return null;
    } finally {
      setIsGenerating(false);
    }
  }, []);

  return { isGenerating, error, notConfigured, generate };
}
