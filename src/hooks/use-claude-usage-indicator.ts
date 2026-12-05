"use client";

import { useSyncExternalStore } from "react";

import type { ClaudeUsageWindow } from "@/lib/claude/usage";
import { clientErrorMessage } from "@/lib/client-error-message";

/** 開いたままの画面で読み直す間隔。サーバー側の取得キャッシュ（5分）に合わせる */
const REFRESH_INTERVAL_MS = 5 * 60_000;

/** 画面を移った直後に読み直さないための間隔 */
const REMOUNT_REFRESH_MS = 60_000;

export type ClaudeUsageIndicatorState = {
  windows: ClaudeUsageWindow[];
  fetchedAt: number | null;
  stale: boolean;
  /** 「今の値を取得」の通信中 */
  isRefreshing: boolean;
  error: string | null;
  /** トークン未設定。ゲージ自体を出さない */
  notConfigured: boolean;
};

const INITIAL: ClaudeUsageIndicatorState = {
  windows: [],
  fetchedAt: null,
  stale: false,
  isRefreshing: false,
  error: null,
  notConfigured: false,
};

// ヘッダーは画面ごとに作り直されるため、値はモジュールに持って共有する（移るたびに灰色へ戻さない）
let state = INITIAL;
let loadedAt = 0;
let timer: ReturnType<typeof setInterval> | null = null;
const listeners = new Set<() => void>();

function update(patch: Partial<ClaudeUsageIndicatorState>) {
  state = { ...state, ...patch };
  for (const listener of listeners) listener();
}

async function load(method: "GET" | "POST") {
  loadedAt = Date.now();
  try {
    const res = await fetch("/api/claude/usage/indicator", { method });
    if (res.status === 501) return update({ notConfigured: true });
    if (!res.ok) throw new Error(`取得に失敗しました (${res.status})`);
    const json = (await res.json()) as Pick<ClaudeUsageIndicatorState, "windows" | "fetchedAt" | "stale">;
    if (!Array.isArray(json?.windows)) return;
    update({ windows: json.windows, fetchedAt: json.fetchedAt, stale: json.stale, error: null });
  } catch (error) {
    update({ error: clientErrorMessage(error) });
  }
}

export async function refreshClaudeUsageIndicator() {
  if (state.isRefreshing) return;
  update({ isRefreshing: true, error: null });
  await load("POST");
  update({ isRefreshing: false });
}

function onVisibilityChange() {
  if (document.visibilityState === "visible" && Date.now() - loadedAt >= REMOUNT_REFRESH_MS) void load("GET");
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (listeners.size === 1) {
    timer = setInterval(() => {
      if (document.visibilityState === "visible") void load("GET");
    }, REFRESH_INTERVAL_MS);
    document.addEventListener("visibilitychange", onVisibilityChange);
  }
  if (Date.now() - loadedAt >= REMOUNT_REFRESH_MS) void load("GET");
  return () => {
    listeners.delete(listener);
    if (listeners.size > 0) return;
    if (timer) clearInterval(timer);
    timer = null;
    document.removeEventListener("visibilitychange", onVisibilityChange);
  };
}

/** テスト用にモジュールの状態を捨てる */
export function resetClaudeUsageIndicator() {
  state = INITIAL;
  loadedAt = 0;
}

export function useClaudeUsageIndicator(): ClaudeUsageIndicatorState {
  return useSyncExternalStore(
    subscribe,
    () => state,
    () => INITIAL,
  );
}
