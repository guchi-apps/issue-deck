"use client";

import { useCallback, useSyncExternalStore } from "react";

const STORAGE_KEY = "issue-deck:app-badge-include-release-unchecked";
const CHANGE_EVENT = "issue-deck:app-badge-include-release-unchecked-change";

// localStorageが使えない環境でも、画面を開いている間は切り替えが効くように持つ
let unsavedValue: boolean | null = null;

function read(): boolean {
  if (unsavedValue !== null) return unsavedValue;
  try {
    // 未設定は従来どおり数える
    return window.localStorage.getItem(STORAGE_KEY) !== "false";
  } catch {
    return true;
  }
}

function subscribe(onChange: () => void) {
  // `storage`は別タブの変更、`CHANGE_EVENT`は同じ画面内の変更
  window.addEventListener("storage", onChange);
  window.addEventListener(CHANGE_EVENT, onChange);
  return () => {
    window.removeEventListener("storage", onChange);
    window.removeEventListener(CHANGE_EVENT, onChange);
  };
}

/**
 * アプリアイコンのバッジに「リリース未確認」を数えるか（#5961）。標準はtrue。端末ごとに保存する。
 *
 * `usePersistedState`はコンポーネントごとに値を持つため、設定画面で切り替えても
 * バッジ側（`AppBadgeSync`）へ伝わらない。
 */
export function useAppBadgeIncludeRelease() {
  const includeRelease = useSyncExternalStore(subscribe, read, () => true);

  const setIncludeRelease = useCallback((value: boolean) => {
    try {
      window.localStorage.setItem(STORAGE_KEY, String(value));
      unsavedValue = null;
    } catch {
      unsavedValue = value;
    }
    window.dispatchEvent(new Event(CHANGE_EVENT));
  }, []);

  return [includeRelease, setIncludeRelease] as const;
}
