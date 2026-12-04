"use client";

import { createContext, useContext } from "react";

import type { AiReviewWaiverPlacement } from "@/lib/release-rc-action";

/**
 * 本番公開の全自動が動いている間は、指摘の判断・検証の再実行・取り込みを出さず、結果だけを読ませる。
 * 操作の部品が深い位置にあるため、propsで引き回さずにcontextで渡す
 */
export const ReleaseReadOnlyContext = createContext(false);

/**
 * 「全体レビューの結果を承知で本番公開へ進む（公開承認）」が、この画面のどこに出ているか（#5864）。
 * nullは出ていない（このとき案内もしない）。既定はnullで、ボタンを置く画面だけが値を渡す
 */
export const ReleaseWaiverPlacementContext = createContext<AiReviewWaiverPlacement | null>(null);

export function useReleaseReadOnly(): boolean {
  return useContext(ReleaseReadOnlyContext);
}
