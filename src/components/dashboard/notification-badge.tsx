"use client";

import { cn } from "@/lib/utils";

/**
 * アイコンに重ねる件数バッジ（#1614・#1772）。スマホの下のナビが使う。
 *
 * `hasError`なら赤、それ以外は橙。0件のときは何も出さない。
 */
export function NotificationBadge({
  count,
  hasError,
  className = "-top-1 -right-1",
  max,
}: {
  count: number;
  hasError: boolean;
  className?: string;
  /** 指定すると、これを超える件数を`{max}+`と頭打ちにする（丸が隣の要素へはみ出さないように） */
  max?: number;
}) {
  if (count === 0) return null;

  return (
    <span
      className={cn(
        "absolute flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[10px] font-medium text-white",
        hasError ? "bg-destructive" : "bg-amber-500",
        className,
      )}
    >
      {max !== undefined && count > max ? `${max}+` : count}
    </span>
  );
}
