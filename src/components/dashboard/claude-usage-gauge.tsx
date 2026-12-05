"use client";

import { ChevronRight, RefreshCw } from "lucide-react";
import { useState } from "react";

import { LOW_REMAINING_PERCENT, UsageMeter } from "@/components/dashboard/usage-meter";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from "@/components/ui/sheet";
import {
  refreshClaudeUsageIndicator,
  useClaudeUsageIndicator,
  type ClaudeUsageIndicatorState,
} from "@/hooks/use-claude-usage-indicator";
import { useNow } from "@/hooks/use-now";
import { useReferenceNavigation } from "@/hooks/use-reference-navigation";
import type { ClaudeUsageWindow } from "@/lib/claude/usage";
import { calcElapsedTimePercent, formatResetAt, formatResetSentence } from "@/lib/format-reset";
import { formatMonthDayTime, formatTimeOfDay, isSameJstDay } from "@/lib/format-date-time";
import { cn } from "@/lib/utils";

const GAUGES = [
  { key: "5h", short: "5h", label: "5時間" },
  { key: "7d", short: "週", label: "週間" },
] as const;

const SIZE = 30;
const CENTER = SIZE / 2;
const RADIUS = 12;
/** 4分の3円。左下（135°）から時計回りに270° */
const START_DEG = 135;
const SWEEP_DEG = 270;

function point(radius: number, percent: number): [number, number] {
  const rad = ((START_DEG + (SWEEP_DEG * percent) / 100) * Math.PI) / 180;
  const round = (value: number) => Math.round(value * 100) / 100;
  return [round(CENTER + radius * Math.cos(rad)), round(CENTER + radius * Math.sin(rad))];
}

function arcPath(percent: number): string {
  const [x1, y1] = point(RADIUS, 0);
  const [x2, y2] = point(RADIUS, percent);
  const large = (SWEEP_DEG * percent) / 100 > 180 ? 1 : 0;
  return `M${x1} ${y1}A${RADIUS} ${RADIUS} 0 ${large} 1 ${x2} ${y2}`;
}

type GaugeValue = {
  used: number;
  elapsed: number | null;
  danger: boolean;
};

/**
 * ゲージに描く値。**枠ごとに自分のリセット時刻で判定する**（5時間枠が切れても週間枠は出し続ける）。
 * 値が無い・リセット時刻を過ぎている場合はnull（リセット後の使用量は分からない）。
 */
export function toGaugeValue(usageWindow: ClaudeUsageWindow | undefined, now: number | null): GaugeValue | null {
  if (!usageWindow) return null;
  const { resetsAt } = usageWindow;
  if (now !== null && resetsAt !== null && resetsAt * 1000 <= now) return null;
  return {
    used: Math.min(100, Math.max(0, usageWindow.usedPercent)),
    elapsed:
      now !== null && resetsAt !== null ? calcElapsedTimePercent(resetsAt, usageWindow.durationMs, now) : null,
    danger:
      usageWindow.remainingPercent < LOW_REMAINING_PERCENT ||
      // 赤にする条件は「AI使用量」のメーターと揃える
      (usageWindow.status !== null && usageWindow.status !== "allowed"),
  };
}

function Gauge({ value, text }: { value: GaugeValue | null; text: string }) {
  const tick = value?.elapsed ?? null;
  const [x1, y1] = tick === null ? [0, 0] : point(RADIUS - 3, tick);
  const [x2, y2] = tick === null ? [0, 0] : point(RADIUS + 3, tick);
  return (
    <svg width={SIZE} height={SIZE} viewBox={`0 0 ${SIZE} ${SIZE}`} aria-hidden className="shrink-0">
      <path d={arcPath(100)} fill="none" strokeWidth={3.5} strokeLinecap="round" className="stroke-muted" />
      {value && value.used > 0 && (
        <path
          data-slot="usage-gauge-fill"
          d={arcPath(value.used)}
          fill="none"
          strokeWidth={3.5}
          strokeLinecap="round"
          className={value.danger ? "stroke-destructive" : "stroke-primary"}
        />
      )}
      {tick !== null && (
        <g data-slot="usage-gauge-tick" strokeLinecap="round">
          <line x1={x1} y1={y1} x2={x2} y2={y2} strokeWidth={3.6} className="stroke-background" />
          <line x1={x1} y1={y1} x2={x2} y2={y2} strokeWidth={1.8} className="stroke-muted-foreground" />
        </g>
      )}
      <text
        x={CENTER}
        y={CENTER + 3.5}
        textAnchor="middle"
        fontSize={9}
        fontWeight={600}
        className={cn(
          !value ? "fill-muted-foreground" : value.danger ? "fill-destructive" : "fill-foreground",
        )}
      >
        {text}
      </text>
    </svg>
  );
}

function describe(label: string, value: GaugeValue | null): string {
  if (!value) return `${label} 未取得`;
  const elapsed = value.elapsed === null ? "" : `・経過${Math.round(value.elapsed)}%`;
  return `${label} 使用${Math.round(value.used)}%${elapsed}`;
}

/**
 * ヘッダーに常設するClaudeの利用枠ゲージ（#5927）。塗りが使用率、目盛りが時間の経過で、
 * 「AI使用量」画面の`UsageMeter`と同じ読み方。押すと内訳を出す（PCはポップオーバー、スマホは下からのシート）。
 */
export function ClaudeUsageGauge({ variant }: { variant: "pc" | "mobile" }) {
  const usage = useClaudeUsageIndicator();
  const now = useNow();
  const [open, setOpen] = useState(false);

  if (usage.notConfigured) return null;

  const values = GAUGES.map((gauge) => ({
    ...gauge,
    value: toGaugeValue(
      usage.windows.find((entry) => entry.key === gauge.key),
      now,
    ),
  }));
  const summary = `Claudeの利用枠: ${values.map((entry) => describe(entry.label, entry.value)).join("、")}`;

  const trigger = (
    <button
      type="button"
      aria-label={summary}
      title={summary}
      className={cn(
        "flex shrink-0 items-center gap-1 rounded-md px-1 hover:bg-accent",
        variant === "pc" ? "h-9" : "h-11",
      )}
    >
      {values.map((entry) => (
        <Gauge key={entry.key} value={entry.value} text={entry.short} />
      ))}
    </button>
  );

  const body = <Details usage={usage} now={now} onClose={() => setOpen(false)} />;

  if (variant === "pc") {
    return (
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>{trigger}</PopoverTrigger>
        <PopoverContent align="end" className="w-80 p-3">
          <h3 className="mb-2 text-xs font-semibold">Claude プラン枠</h3>
          {body}
        </PopoverContent>
      </Popover>
    );
  }

  return (
    <Sheet open={open} onOpenChange={setOpen}>
      <SheetTrigger asChild>{trigger}</SheetTrigger>
      <SheetContent side="bottom" className="max-h-[85svh] gap-2 overflow-y-auto p-4 pb-8">
        <SheetHeader className="p-0">
          <SheetTitle className="text-sm">Claude プラン枠</SheetTitle>
          <SheetDescription className="sr-only">5時間枠と週間枠の使用状況</SheetDescription>
        </SheetHeader>
        {body}
      </SheetContent>
    </Sheet>
  );
}

/** 「時点の値」の時刻。自動の読み取りは使っていない間は取り直さないので、今日でなければ日付を添える */
export function formatFetchedAt(fetchedAt: number, now: number | null): string {
  return now !== null && isSameJstDay(fetchedAt, now) ? formatTimeOfDay(fetchedAt) : formatMonthDayTime(fetchedAt);
}

/** 内訳。開いている間しか描かれないため、ルーターを要求するフックはここで呼ぶ */
function Details({
  usage,
  now,
  onClose,
}: {
  usage: ClaudeUsageIndicatorState;
  now: number | null;
  onClose: () => void;
}) {
  const { openUsage } = useReferenceNavigation();

  return (
    <div className="flex flex-col gap-2">
      <ul className="flex flex-col gap-2">
        {GAUGES.map((gauge) => {
          const usageWindow = usage.windows.find((entry) => entry.key === gauge.key);
          const value = toGaugeValue(usageWindow, now);
          const resetsAt = usageWindow?.resetsAt ?? null;
          return (
            <li key={gauge.key} className="rounded-lg border p-2">
              {usageWindow && value ? (
                <UsageMeter
                  label={gauge.label}
                  usedPercent={usageWindow.usedPercent}
                  remainingPercent={usageWindow.remainingPercent}
                  elapsedPercent={value.elapsed}
                  resetSentence={resetsAt !== null && now !== null ? formatResetSentence(resetsAt, now) : null}
                  resetTitle={resetsAt !== null && now !== null ? formatResetAt(resetsAt, now) : null}
                  isBlocked={value.danger}
                />
              ) : (
                <div className="flex items-baseline justify-between gap-2 text-xs">
                  <span className="font-medium">{gauge.label}</span>
                  <span className="text-muted-foreground">
                    {usageWindow ? "リセット後は未取得" : "未取得"}
                  </span>
                </div>
              )}
            </li>
          );
        })}
      </ul>

      <div className="flex items-center justify-between gap-2">
        <span className="text-xs text-muted-foreground">
          {usage.fetchedAt !== null && `${formatFetchedAt(usage.fetchedAt, now)}時点の値`}
        </span>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="text-xs"
          disabled={usage.isRefreshing}
          onClick={() => void refreshClaudeUsageIndicator()}
          title="Claudeへ最小のリクエストを1回送ります。5時間枠が止まっていれば始まります"
        >
          <RefreshCw className={cn("size-3", usage.isRefreshing && "animate-spin")} />
          今の値を取得
        </Button>
      </div>
      <p className="text-[10px] text-muted-foreground">
        取得は5時間枠が止まっていれば枠を始めます。
      </p>
      {usage.stale && <p className="text-xs text-destructive">取得に失敗したため、前の値を表示しています</p>}
      {usage.error && <p className="text-xs text-destructive">{usage.error}</p>}

      <Button
        type="button"
        variant="outline"
        size="sm"
        className="self-end text-xs"
        onClick={() => {
          onClose();
          openUsage();
        }}
      >
        AI使用量を開く
        <ChevronRight className="size-3" />
      </Button>
    </div>
  );
}
