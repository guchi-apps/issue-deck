"use client";

import { useCallback, useEffect, useState } from "react";

import type { SharedTokenDetails } from "@/lib/shared-tokens";
import type { SharedToken, SharedTokenCheckProgress, SharedTokenInput } from "@/types/shared-token";

import { clientErrorMessage } from "@/lib/client-error-message";
export function useSharedTokens(enabled: boolean) {
  const [data, setData] = useState<SharedToken[] | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [check, setCheck] = useState<SharedTokenCheckProgress | null>(null);
  // 取得が終わった回数（失敗を含む）。失敗すると`check`が変わらないので、次の取り直しはこちらで予約し直す
  const [settledCount, setSettledCount] = useState(0);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    // 設定画面を開いたタイミング・再取得要求のタイミングで取得する同期処理。
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setIsLoading(true);
    setError(null);
    fetch("/api/settings/shared-tokens")
      .then((res) => {
        if (!res.ok) throw new Error(`取得に失敗しました (${res.status})`);
        return res.json() as Promise<{ sharedTokens: SharedToken[]; check?: SharedTokenCheckProgress }>;
      })
      .then((json) => {
        if (cancelled) return;
        setData(json.sharedTokens);
        setCheck(json.check ?? null);
      })
      .catch((err) => {
        if (!cancelled) setError(clientErrorMessage(err));
      })
      .finally(() => {
        if (cancelled) return;
        setIsLoading(false);
        setSettledCount((count) => count + 1);
      });
    return () => {
      cancelled = true;
    };
  }, [enabled, reloadKey]);

  const refetch = useCallback(() => setReloadKey((key) => key + 1), []);
  // 全件チェック中は、進み具合と済んだ結果を取り直す（#6294）
  useEffect(() => {
    if (!enabled || !check?.running) return;
    const timer = setTimeout(refetch, 5_000);
    return () => clearTimeout(timer);
  }, [enabled, check, settledCount, refetch]);

  return { data, isLoading, error, refetch, check };
}

export function useSharedTokenMutations() {
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [checkingId, setCheckingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  /** 成功時は自動生成した値（値を指定した場合は null）を返し、失敗時は undefined を返す。 */
  async function createSharedToken(input: SharedTokenInput): Promise<{ generatedValue: string | null } | undefined> {
    setIsSubmitting(true);
    setError(null);
    try {
      const res = await fetch("/api/settings/shared-tokens", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
      });
      if (!res.ok) {
        if (res.status === 409) throw new Error("同じ名前のトークンが既に登録されています");
        if (res.status === 400) throw new Error("入力内容が不正です。トークン名の入力と各項目の文字数を確認してください");
        throw new Error(`登録に失敗しました (${res.status})`);
      }
      const json = (await res.json()) as { generatedValue?: string };
      return { generatedValue: json.generatedValue ?? null };
    } catch (err) {
      setError(clientErrorMessage(err));
      return undefined;
    } finally {
      setIsSubmitting(false);
    }
  }

  async function revealSharedToken(id: string): Promise<string | null> {
    setError(null);
    try {
      const res = await fetch(`/api/settings/shared-tokens/${id}`);
      if (!res.ok) throw new Error(`表示に失敗しました (${res.status})`);
      const json = (await res.json()) as { value: string };
      return json.value;
    } catch (err) {
      setError(clientErrorMessage(err));
      return null;
    }
  }

  async function updateSharedToken(id: string, details: SharedTokenDetails): Promise<boolean> {
    setIsSubmitting(true);
    setError(null);
    try {
      const res = await fetch(`/api/settings/shared-tokens/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(details),
      });
      if (!res.ok) {
        if (res.status === 400) throw new Error("入力内容が不正です。文字数と利用元の数を確認してください");
        throw new Error(`更新に失敗しました (${res.status})`);
      }
      return true;
    } catch (err) {
      setError(clientErrorMessage(err));
      return false;
    } finally {
      setIsSubmitting(false);
    }
  }

  /** `id`を省略すると全件。全件は開始だけして返り、進み具合は一覧の取得で分かる */
  async function checkUsage(id?: string): Promise<boolean> {
    setCheckingId(id ?? "all");
    setError(null);
    try {
      const path = id ? `/api/settings/shared-tokens/${id}/check` : "/api/settings/shared-tokens/check";
      const res = await fetch(path, { method: "POST" });
      if (!res.ok) {
        if (res.status === 409) throw new Error("全件チェックを実行中です。終わってからもう一度押してください");
        throw new Error(`使用状況のチェックに失敗しました (${res.status})`);
      }
      return true;
    } catch (err) {
      setError(clientErrorMessage(err));
      return false;
    } finally {
      setCheckingId(null);
    }
  }

  async function deleteSharedToken(id: string): Promise<boolean> {
    setIsSubmitting(true);
    setError(null);
    try {
      const res = await fetch(`/api/settings/shared-tokens/${id}`, { method: "DELETE" });
      if (!res.ok) throw new Error(`削除に失敗しました (${res.status})`);
      return true;
    } catch (err) {
      setError(clientErrorMessage(err));
      return false;
    } finally {
      setIsSubmitting(false);
    }
  }

  return { createSharedToken, revealSharedToken, updateSharedToken, checkUsage, checkingId, deleteSharedToken, isSubmitting, error };
}
