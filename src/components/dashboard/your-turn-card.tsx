import { ChevronRight } from "lucide-react";

import { CountPlaceholder } from "@/components/dashboard/nav-count";
import type { NavCountValue } from "@/lib/nav-count-value";
import { cn } from "@/lib/utils";

export type YourTurnRowKey = "approval" | "work";

const ROWS: { key: YourTurnRowKey; label: string; description: string }[] = [
  { key: "approval", label: "承認待ち", description: "返事をするだけ" },
  { key: "work", label: "作業待ち", description: "コマンド・画面の操作" },
];

export type YourTurnCardData = {
  total: NavCountValue;
  counts: Record<YourTurnRowKey, NavCountValue>;
};

function Count({ value, className }: { value: NavCountValue; className?: string }) {
  if (typeof value === "string") return <CountPlaceholder state={value} />;
  return <span className={cn("tabular-nums", className)}>{value}</span>;
}

/**
 * 「あなたの番」のカード（#6679・#6789）。合計と2区分を出し、行から一覧へ進む。
 * PCの左メニューとスマホのホームで共有し、スマホだけ行を大きくする。
 */
export function YourTurnCard({
  data,
  onSelect,
  activeRow = null,
  touch = false,
}: {
  data: YourTurnCardData;
  onSelect: (row: YourTurnRowKey) => void;
  activeRow?: YourTurnRowKey | null;
  touch?: boolean;
}) {
  const waiting = typeof data.total === "number" && data.total > 0;
  return (
    <section
      aria-label="あなたの番"
      data-testid="your-turn-card"
      className={cn(
        "rounded-xl border p-2",
        waiting ? "border-amber-500/50 bg-amber-500/10" : "bg-card",
      )}
    >
      <div className="flex items-baseline justify-between px-2 pb-2">
        <h2 className="text-sm font-semibold">あなたの番</h2>
        <Count
          value={data.total}
          className={cn(
            "text-2xl leading-none font-bold",
            waiting ? "text-amber-600 dark:text-amber-400" : "text-muted-foreground",
          )}
        />
      </div>
      {data.total === 0 && (
        <p className="px-2 pb-2 text-xs text-muted-foreground">いま対応するものはありません</p>
      )}
      <ul className="flex flex-col">
        {ROWS.map((row) => (
          <li key={row.key} className={cn(touch && "border-t border-amber-500/20")}>
            <button
              type="button"
              onClick={() => onSelect(row.key)}
              className={cn(
                "flex w-full items-center justify-between rounded-md px-2 text-left text-sm hover:bg-accent",
                touch ? "min-h-14" : "py-1.5",
                activeRow === row.key && "bg-accent font-medium",
              )}
            >
              <span>
                {row.label}
                <span className="block text-[11px] font-normal text-muted-foreground">
                  {row.description}
                </span>
              </span>
              <span className="flex items-center gap-1 text-xs text-muted-foreground">
                <Count value={data.counts[row.key]} />
                {touch && <ChevronRight className="size-3.5" aria-hidden />}
              </span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
