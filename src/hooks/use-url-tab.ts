"use client";

import { useSearchParams } from "next/navigation";
import { useCallback, useState } from "react";

/**
 * 画面内のタブ・表示の切り替えをURLクエリに持つ（#6485）。再読み込みや共有で同じ表示が開く。
 *
 * 切り替えは現在地の移動ではないので履歴を積まず`replaceState`で書く（#1396）。
 * 既定値はクエリに残さない。Next.jsがパッチした`replaceState`で`useSearchParams`も追従する。
 * ルーターの無い場所（テスト）でも切り替えられるよう、手元の状態も持つ。
 */
export function useUrlTab<T extends string>(
  key: string,
  values: readonly T[],
  fallback: T,
): [T, (next: T) => void] {
  const urlValue = useSearchParams()?.get(key) ?? null;
  const [state, setState] = useState({ seen: urlValue, value: urlValue });
  // URLの側が変わった（戻る・別のPRを開いた）ときはURLに合わせる
  if (state.seen !== urlValue) setState({ seen: urlValue, value: urlValue });
  const current = state.seen === urlValue ? state.value : urlValue;
  const value = values.includes(current as T) ? (current as T) : fallback;

  const select = useCallback(
    (next: T) => {
      setState((previous) => ({ ...previous, value: next }));
      const params = new URLSearchParams(window.location.search);
      if (next === fallback) params.delete(key);
      else params.set(key, next);
      const query = params.toString();
      window.history.replaceState(null, "", query ? `${window.location.pathname}?${query}` : window.location.pathname);
    },
    [key, fallback],
  );

  return [value, select];
}
