import { ChevronRight } from "lucide-react";

import { CountPlaceholder } from "@/components/dashboard/nav-count";
import { Button } from "@/components/ui/button";
import type { NavCountValue } from "@/lib/nav-count-value";
import { cn } from "@/lib/utils";

export type YourTurnRowKey = "check" | "manual" | "merge" | "publish" | "leftover";

const ROWS: { key: YourTurnRowKey; label: string }[] = [
  { key: "check", label: "確認待ち" },
  { key: "manual", label: "作業待ち" },
  { key: "merge", label: "マージ待ち" },
  { key: "publish", label: "公開" },
  { key: "leftover", label: "公開済み・残作業" },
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
 * 「あなたの番」のカード（#6679）。合計と内訳を出し、内訳の行から個別の一覧へ進む。
 * PCの左メニューとスマホのホームで共有し、スマホだけ行を大きくして順送りの入口を置く。
 */
export function YourTurnCard({
  data,
  onSelect,
  activeRow = null,
  onStart,
  startDisabled = false,
  touch = false,
}: {
  data: YourTurnCardData;
  onSelect: (row: YourTurnRowKey) => void;
  activeRow?: YourTurnRowKey | null;
  /** 順に処理する全画面を開く。渡さなければボタンを出さない（PC） */
  onStart?: () => void;
  startDisabled?: boolean;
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
      {onStart && (
        <Button className="mb-2 min-h-11 w-full" onClick={onStart} disabled={startDisabled}>
          順に処理する
        </Button>
      )}
      <ul className="flex flex-col">
        {ROWS.map((row) => (
          <li key={row.key} className={cn(touch && "border-t border-amber-500/20")}>
            <button
              type="button"
              onClick={() => onSelect(row.key)}
              className={cn(
                "flex w-full items-center justify-between rounded-md px-2 text-left text-sm hover:bg-accent",
                touch ? "min-h-11" : "py-1.5",
                activeRow === row.key && "bg-accent font-medium",
              )}
            >
              <span>{row.label}</span>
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
