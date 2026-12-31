import type { ReactNode } from "react";

import { cn } from "@/lib/utils";

/**
 * 実行キューの行の2行目（#6752）。本文は幅が足りなければ省略し、**経過時間は右端で縮めない**。
 * 末尾に続けて書くと、PCの幅ではモデル名の後ろが切れて時間が読めなかった。
 */
export function DispatchMetaLine({
  className,
  time,
  children,
}: {
  className?: string;
  /** `formatRelativeDate`の結果。分からなければ`null` */
  time: string | null;
  children: ReactNode;
}) {
  if (!time) return <span className={cn("block truncate", className)}>{children}</span>;
  return (
    <span className={cn("flex items-baseline gap-2", className)}>
      <span className="min-w-0 flex-1 truncate">{children}</span>
      <span className="shrink-0 tabular-nums">{time}</span>
    </span>
  );
}
