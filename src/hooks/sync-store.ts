"use client";

import { useSyncExternalStore } from "react";

import { clientErrorMessage } from "@/lib/client-error-message";
import { readSyncEvents, type SyncProgress, type SyncResult } from "@/lib/sync-progress";

export type SyncState =
  | { status: "idle" }
  | ({ status: "running" } & SyncProgress)
  | ({ status: "done" } & SyncResult)
  /** 途中で受信が切れた。サーバー側の再同期は続いている */
  | { status: "disconnected" }
  | { status: "failed"; message: string };

/** 結果を見せてから画面を更新するまでの時間 */
const RELOAD_DELAY_MS = 3000;

const IDLE: SyncState = { status: "idle" };

/**
 * 再同期の状態を**コンポーネントの外**に持つ（#6680）。設定画面を閉じて開き直しても、
 * 進捗が続きから見え、二重に始められないようにする。
 */
export function createSyncStore(url: string) {
  let state: SyncState = IDLE;
  const listeners = new Set<() => void>();

  function set(next: SyncState) {
    state = next;
    listeners.forEach((listener) => listener());
  }

  function subscribe(listener: () => void) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  async function start() {
    if (state.status === "running") return;
    set({ status: "running", phase: "listing", done: 0, total: 0 });

    let body: ReadableStream<Uint8Array>;
    try {
      const res = await fetch(url, { method: "POST" });
      if (!res.ok || !res.body) {
        throw new Error(`再同期に失敗しました (${res.status})`);
      }
      body = res.body;
    } catch (error) {
      set({ status: "failed", message: clientErrorMessage(error) });
      return;
    }

    try {
      await readSyncEvents(body, (event) => {
        if (event.type === "progress") {
          const { type: _type, ...progress } = event;
          set({ status: "running", ...progress });
        } else if (event.type === "done") {
          const { type: _type, ...result } = event;
          set({ status: "done", ...result });
          // 失敗があるときは読めるよう残し、人が「画面を更新」を押すまで待つ
          if (result.errors.length === 0) {
            setTimeout(() => window.location.reload(), RELOAD_DELAY_MS);
          }
        } else {
          set({ status: "failed", message: event.message });
        }
      });
    } catch {
      // 読み取り中の切断。下で扱う
    }
    if ((state as SyncState).status === "running") set({ status: "disconnected" });
  }

  function useSync() {
    const current = useSyncExternalStore(
      subscribe,
      () => state,
      () => IDLE,
    );
    return { state: current, isSyncing: current.status === "running", handleSync: start };
  }

  return { useSync };
}
