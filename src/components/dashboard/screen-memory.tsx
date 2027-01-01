"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
  type SyntheticEvent,
} from "react";

/** 戻った直後にスクロール位置を当て直し続ける時間。中身が非同期に届くぶんを待つ */
const RESTORE_WINDOW_MS = 5_000;

const ScreenMemoryContext = createContext<Map<string, unknown> | null>(null);

/**
 * 画面を離れて戻ったときに、開閉とスクロール位置を元へ戻すための記憶（#6839）。
 * Issue詳細へ移ると元の画面はアンマウントされるため、残り続ける側（画面の外枠）で持つ。
 * 端末には保存しない（再読み込みで消える）。providerが無ければ普通のstateとして動く
 */
export function ScreenMemoryProvider({ children }: { children: ReactNode }) {
  const [memory] = useState(() => new Map<string, unknown>());
  return <ScreenMemoryContext.Provider value={memory}>{children}</ScreenMemoryContext.Provider>;
}

/** `useState`と同じだが、同じ`key`で描き直されたときに前の値から始める */
export function useRememberedState<T>(key: string, initial: T): [T, Dispatch<SetStateAction<T>>] {
  const memory = useContext(ScreenMemoryContext);
  const [value, setValue] = useState<T>(() => (memory?.has(key) ? (memory.get(key) as T) : initial));
  useEffect(() => {
    memory?.set(key, value);
  }, [memory, key, value]);
  return [value, setValue];
}

/** `<details>`へ渡すと、開閉を覚える。覚えるのは既定から変えたときだけで、触っていなければ既定に従う */
export function useRememberedDetails(key: string, defaultOpen = false) {
  const [chosen, setChosen] = useRememberedState<boolean | null>(key, null);
  const onToggle = useCallback(
    (event: SyntheticEvent<HTMLDetailsElement>) => {
      const next = event.currentTarget.open;
      setChosen(next === defaultOpen ? null : next);
    },
    [setChosen, defaultOpen],
  );
  return { open: chosen ?? defaultOpen, onToggle };
}

function scrollElementTo(element: HTMLElement, top: number) {
  element.scrollTop = top;
}

/**
 * スクロール位置を覚え、描き直されたときに戻す。中身が後から届くと高さが足りなかったり、上の欄が
 * 伸びてずれたりするので、しばらくは中身が変わるたびに当て直す。利用者が触れたらそこで打ち切る
 */
export function useRememberedScroll(element: HTMLElement | null, key: string, restore = true) {
  const memory = useContext(ScreenMemoryContext);
  useEffect(() => {
    if (!element || !memory) return;
    const saved = memory.get(key);
    const target = restore && typeof saved === "number" ? saved : 0;
    let restoring = target > 0;
    const apply = () => {
      if (restoring) scrollElementTo(element, target);
    };
    const observer = new MutationObserver(apply);
    const stop = () => {
      restoring = false;
      observer.disconnect();
    };
    const save = () => {
      // 当て直している間の値は、中身が足りずに丸められた位置かもしれないので覚えない
      if (!restoring) memory.set(key, element.scrollTop);
    };
    const inputs = ["pointerdown", "touchstart", "wheel", "keydown"] as const;
    inputs.forEach((type) => element.addEventListener(type, stop, { passive: true }));
    element.addEventListener("scroll", save, { passive: true });
    let timer: number | undefined;
    if (restoring) {
      observer.observe(element, { childList: true, subtree: true, attributes: true });
      apply();
      timer = window.setTimeout(stop, RESTORE_WINDOW_MS);
    }
    return () => {
      window.clearTimeout(timer);
      stop();
      inputs.forEach((type) => element.removeEventListener(type, stop));
      element.removeEventListener("scroll", save);
    };
  }, [element, memory, key, restore]);
}
