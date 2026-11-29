"use client";

import { useCallback, useEffect, useState } from "react";

import { clientErrorMessage } from "@/lib/client-error-message";
import { supportsPublishFlow } from "@/lib/publish-flow/branch";
import type { PublishFlowView } from "@/lib/publish-flow/types";

const ACTIVE_INTERVAL_MS = 10_000;
const IDLE_INTERVAL_MS = 60_000;

export type PublishFlowAction = "enable" | "disable" | "start" | "cancel" | "confirm" | "answer";

export type PublishAnswer = { questionId: string; choice: string | null; text: string | null };

export type PublishFlow = {
  /** 旧方式の開始操作を隠すか（新方式が有効と分かったときだけ。起動そのものはサーバーも拒む） */
  hidesLegacy: boolean;
  view: PublishFlowView | null;
  busy: boolean;
  error: string | null;
  run: (action: PublishFlowAction, answer?: PublishAnswer) => Promise<void>;
};

/** 新方式の公開フロー（#5713）の状態と操作。対象外のリポジトリでは何も取得しない */
export function usePublishFlow(repositoryFullName: string, enabled = true): PublishFlow {
  const supported = enabled && supportsPublishFlow(repositoryFullName);
  const [loaded, setLoaded] = useState<{ repo: string; view: PublishFlowView } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const view = loaded?.repo === repositoryFullName ? loaded.view : null;
  const publicationId = view?.publication?.id;
  const status = view?.publication?.status;
  const active = status === "running" || status === "your_turn";

  const reload = useCallback(async () => {
    try {
      const res = await fetch(`/api/repositories/publish-flow?repo=${encodeURIComponent(repositoryFullName)}`);
      if (res.ok) setLoaded({ repo: repositoryFullName, view: (await res.json()) as PublishFlowView });
    } catch {
      // 取れなければ前回の表示のまま
    }
  }, [repositoryFullName]);

  useEffect(() => {
    if (!supported) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- 取得結果の反映（同期的なsetStateではない）
    void reload();
    const timer = setInterval(
      () => {
        if (document.visibilityState === "visible") void reload();
      },
      active ? ACTIVE_INTERVAL_MS : IDLE_INTERVAL_MS,
    );
    return () => clearInterval(timer);
  }, [supported, active, reload]);

  const run = useCallback(
    async (action: PublishFlowAction, answer?: PublishAnswer) => {
      setBusy(true);
      setError(null);
      try {
        const res = await fetch("/api/repositories/publish-flow", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ repo: repositoryFullName, action, publicationId, ...answer }),
        });
        const body = await res.json().catch(() => null);
        if (!res.ok) throw new Error(body?.message ?? `操作できませんでした (${res.status})`);
        setLoaded({ repo: repositoryFullName, view: body as PublishFlowView });
      } catch (cause) {
        setError(clientErrorMessage(cause));
        void reload();
      } finally {
        setBusy(false);
      }
    },
    [repositoryFullName, publicationId, reload],
  );

  return { hidesLegacy: view?.enabled === true, view, busy, error, run };
}
