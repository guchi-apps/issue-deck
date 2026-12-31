import { useCallback, useLayoutEffect, useRef, type RefObject } from "react";

/**
 * 詳細画面の表示位置を先頭へ戻す（#6736）。詳細は対象を切り替えても同じスクロール領域を使い回すため、
 * 戻さないと前の位置が残る。`id`か`signal`が変わったときは描画前に戻し、返した関数は操作の成功時に呼ぶ。
 * 操作の完了を待つ間に別の対象へ移っていたら、移った先は動かさない。
 */
export function useScrollToTop(
  ref: RefObject<HTMLElement | null>,
  id: string | undefined,
  signal = 0,
): (targetId: string) => void {
  const displayedIdRef = useRef(id);

  useLayoutEffect(() => {
    displayedIdRef.current = id;
    if (ref.current) ref.current.scrollTop = 0;
  }, [ref, id, signal]);

  return useCallback(
    (targetId: string) => {
      if (displayedIdRef.current === targetId && ref.current) ref.current.scrollTop = 0;
    },
    [ref],
  );
}
