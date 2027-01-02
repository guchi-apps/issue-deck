"use client";

import { UsageMeter, UsageMeterSkeleton } from "@/components/dashboard/usage-meter";
import { useNow } from "@/hooks/use-now";
import type { GeminiUsage } from "@/lib/dispatch/gemini-usage";
import { calcElapsedTimePercent, formatResetAt, formatResetSentence } from "@/lib/format-reset";

type Props = {
  data: GeminiUsage | null;
  isLoading: boolean;
  error: string | null;
  notConfigured: boolean;
};

/** 15分以上古いときに出す最終観測時刻（日本時間の「1/1 17:40」） */
function formatObservedAt(ms: number): string {
  return new Intl.DateTimeFormat("ja-JP", {
    timeZone: "Asia/Tokyo",
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(ms);
}

function weeklyFirst(windows: GeminiUsage["windows"]): GeminiUsage["windows"] {
  return [...windows].sort((a, b) => Number(a.key === "primary") - Number(b.key === "primary"));
}

export function GeminiUsageCard({ data, isLoading, error, notConfigured }: Props) {
  const now = useNow();
  return (
    <>
      {isLoading && (
        // 実物と同じ週間・5時間の2行を先に描く（#3304・#6350）
        <ul className="flex flex-col gap-2">
          <li className="rounded-lg border p-2">
            <UsageMeterSkeleton label="週間" />
          </li>
          <li className="rounded-lg border p-2">
            <UsageMeterSkeleton label="5時間" />
          </li>
        </ul>
      )}
      {error && <p className="text-xs text-destructive">{error}</p>}
      {notConfigured && (
        <p className="text-xs text-muted-foreground">Gemini使用量の報告がまだありません</p>
      )}
      {data && (
        <ul className="flex flex-col gap-2">
          {/* Claude / GPT と同じく週間（secondary）→ 5時間（primary）の順に並べる。 */}
          {weeklyFirst(data.windows).map((usageWindow) => {
            if (usageWindow.expired) {
              return (
                <li key={usageWindow.key} className="rounded-lg border p-2">
                  <p className="text-sm font-semibold">{usageWindow.label}</p>
                  <p className="mt-1 text-xs text-muted-foreground">
                    リセット後の使用量はまだ取得できていません
                  </p>
                </li>
              );
            }
            const hasReset = usageWindow.resetsAt !== null && now !== null;
            return (
              <li key={usageWindow.key} className="rounded-lg border p-2">
                <UsageMeter
                  label={usageWindow.label}
                  usedPercent={usageWindow.usedPercent}
                  remainingPercent={usageWindow.remainingPercent}
                  elapsedPercent={
                    hasReset
                      ? calcElapsedTimePercent(usageWindow.resetsAt!, usageWindow.durationMs, now)
                      : null
                  }
                  resetSentence={hasReset ? formatResetSentence(usageWindow.resetsAt!, now) : null}
                  resetTitle={hasReset ? formatResetAt(usageWindow.resetsAt!, now) : null}
                />
              </li>
            );
          })}
          {data.stale && (
            <li className="text-xs text-muted-foreground">
              最終観測 {formatObservedAt(data.fetchedAt)} の値です
            </li>
          )}
        </ul>
      )}
    </>
  );
}
