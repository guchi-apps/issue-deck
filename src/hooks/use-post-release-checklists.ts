"use client";

import { useCallback, useEffect, useMemo, useState } from "react";

import type { PostReleaseChecklistSummary } from "@/lib/publish-flow/post-release-check";
import { summarizeCheckItems, type PostReleaseCheckItemView } from "@/lib/publish-flow/post-release-check";

export type PostReleaseChecklistActions = {
  markStatus: (itemId: string, status: "passed" | "pending", note?: string) => Promise<{ ok: true } | { ok: false; message: string }>;
  createIssue: (
    itemId: string,
    input: { title?: string; note?: string },
  ) => Promise<{ ok: true; issueNumber: number; issueUrl: string } | { ok: false; message: string }>;
};

function updateItemInChecklists(
  list: readonly PostReleaseChecklistSummary[],
  updated: PostReleaseCheckItemView,
): PostReleaseChecklistSummary[] {
  return list.map((checklist) => {
    if (!checklist.items.some((item) => item.id === updated.id)) return checklist;
    const items = checklist.items.map((item) => (item.id === updated.id ? updated : item));
    return { ...checklist, ...summarizeCheckItems(items), items };
  });
}

/**
 * 公開後の確認チェックリスト一覧を取得・更新するフック（#6815）。
 * 「あなたの番」作業待ち・リリース履歴で同じ取得結果を共有する。
 */
export function usePostReleaseChecklists(enabled: boolean) {
  const [checklists, setChecklists] = useState<PostReleaseChecklistSummary[]>([]);
  // 一度でも取得できたか。できていない間の空配列は「0件」ではなく「不明」（#6911）
  const [loaded, setLoaded] = useState(false);
  const [fetchFailed, setFetchFailed] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const res = await fetch("/api/repositories/publish-flow/checklists", { cache: "no-store" });
      if (!res.ok) {
        setFetchFailed(true);
        return;
      }
      const data = (await res.json()) as { checklists?: PostReleaseChecklistSummary[] };
      if (!Array.isArray(data.checklists)) {
        setFetchFailed(true);
        return;
      }
      setChecklists(data.checklists);
      setLoaded(true);
      setFetchFailed(false);
    } catch {
      // 次回の更新で拾い直す
      setFetchFailed(true);
    }
  }, []);

  useEffect(() => {
    if (!enabled) return;
    const init = window.setTimeout(() => {
      void refresh();
    }, 0);
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void refresh();
    }, 60_000);
    return () => {
      window.clearTimeout(init);
      window.clearInterval(timer);
    };
  }, [enabled, refresh]);

  const markStatus = useCallback<PostReleaseChecklistActions["markStatus"]>(
    async (itemId, status, note) => {
      try {
        const res = await fetch(`/api/repositories/publish-flow/check-items/${encodeURIComponent(itemId)}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ status, ...(note ? { note } : {}) }),
        });
        const data = (await res.json().catch(() => ({}))) as {
          ok?: boolean;
          message?: string;
          item?: PostReleaseCheckItemView;
        };
        if (!res.ok || !data.item) {
          return { ok: false, message: data.message ?? "更新できませんでした" };
        }
        setChecklists((prev) => updateItemInChecklists(prev, data.item!));
        return { ok: true };
      } catch (error) {
        return { ok: false, message: error instanceof Error ? error.message : "通信に失敗しました" };
      }
    },
    [],
  );

  const createIssue = useCallback<PostReleaseChecklistActions["createIssue"]>(async (itemId, input) => {
    try {
      const res = await fetch(`/api/repositories/publish-flow/check-items/${encodeURIComponent(itemId)}/issue`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        message?: string;
        issueNumber?: number;
        issueUrl?: string;
        item?: PostReleaseCheckItemView;
      };
      if (!res.ok || !data.item || !data.issueNumber || !data.issueUrl) {
        return { ok: false, message: data.message ?? "Issueを起案できませんでした" };
      }
      setChecklists((prev) => updateItemInChecklists(prev, data.item!));
      return { ok: true, issueNumber: data.issueNumber, issueUrl: data.issueUrl };
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : "通信に失敗しました" };
    }
  }, []);

  const pendingChecklists = useMemo(
    () => checklists.filter((checklist) => checklist.pendingCount > 0),
    [checklists],
  );

  const checklistByReleaseKey = useMemo(() => {
    const map = new Map<string, PostReleaseChecklistSummary>();
    for (const checklist of checklists) {
      if (checklist.version) {
        map.set(`${checklist.repositoryFullName}#v${checklist.version}`, checklist);
      }
      map.set(`${checklist.repositoryFullName}#${checklist.branch}`, checklist);
    }
    return map;
  }, [checklists]);

  return {
    checklists,
    pendingChecklists,
    checklistByReleaseKey,
    loaded,
    // 取得済みの一覧があれば、その後の失敗では直前の値を使い続ける
    failed: !loaded && fetchFailed,
    refresh,
    actions: useMemo(() => ({ markStatus, createIssue }), [markStatus, createIssue]),
  };
}
