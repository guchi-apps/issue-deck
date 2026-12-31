"use client";

import { createContext, useContext, type ReactNode } from "react";
import { createPortal } from "react-dom";

/**
 * 全画面の確認待ち（#6677）で、主操作を画面下の固定枠へ送るための差し込み口。
 * 各パネルは操作の並びを`FlowActions`で包むだけでよく、全画面の外では従来どおりその場に出る。
 */
const FlowFooterContext = createContext<HTMLElement | null>(null);

export const FlowFooterProvider = FlowFooterContext.Provider;

/** 全画面の中で描かれているか */
export function useInCheckFlow(): boolean {
  return useContext(FlowFooterContext) !== null;
}

export function FlowActions({ children }: { children: ReactNode }) {
  const target = useContext(FlowFooterContext);
  return target ? createPortal(children, target) : children;
}
