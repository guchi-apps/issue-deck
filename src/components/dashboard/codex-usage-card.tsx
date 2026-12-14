"use client";

import { UsageMeter, UsageMeterSkeleton } from "@/components/dashboard/usage-meter";
import { useNow } from "@/hooks/use-now";
import type { CodexUsage } from "@/lib/dispatch/codex-usage";
import { calcElapsedTimePercent, formatResetAt, formatResetSentence } from "@/lib/format-reset";

type Props = {
  data: CodexUsage | null;
  isLoading: boolean;
  error: string | null;
  notConfigured: boolean;
};

/** 転記へ戻ったときに出す最終観測時刻（日本時間の「9/18 03:12」） */
function formatObservedAt(ms: number): string {
  return new Intl.DateTimeFormat("ja-JP", {
    timeZone: "Asia/Tokyo",
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(ms);
}

function weeklyFirst(windows: CodexUsage["windows"]): CodexUsage["windows"] {
  return [...windows].sort((a, b) => Number(a.key === "primary") - Number(b.key === "primary"));
}

export function CodexUsageCard({ data, isLoading, error, notConfigured }: Props) {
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
        <p className="text-xs text-muted-foreground">GPT使用量の報告がまだありません</p>
      )}
      {data && (
        <ul className="flex flex-col gap-2">
          {/* Claudeと同じく週間（secondary）→5時間（primary）の順に並べる（#3195・#6350）。 */}
          {weeklyFirst(data.windows).map((window) => {
            // リセット後の使用量が分からない枠は、推定の0%を出さずにそう書く（#3052）
            if (window.expired) {
              return (
                <li key={window.key} className="rounded-lg border p-2">
                  <p className="text-sm font-semibold">{window.label}</p>
                  <p className="mt-1 text-xs text-muted-foreground">
                    リセット後の使用量はまだ取得できていません
                  </p>
                </li>
              );
            }
            const hasReset = now !== null;
            return (
              <li key={window.key} className="rounded-lg border p-2">
                <UsageMeter
                  label={window.label}
                  usedPercent={window.usedPercent}
                  remainingPercent={window.remainingPercent}
                  elapsedPercent={
                    hasReset
                      ? calcElapsedTimePercent(window.resetsAt, window.durationMs, now)
                      : null
                  }
                  resetSentence={hasReset ? formatResetSentence(window.resetsAt, now) : null}
                  resetTitle={hasReset ? formatResetAt(window.resetsAt, now) : null}
                />
              </li>
            );
          })}
          {/* ops-dashboardから読めていないことに気付けるようにする（#3052。設定漏れで
              転記へ戻ったまま、実際と違う値が出続けていた） */}
          {data.source === "transcript" && (
            <li className="text-xs text-muted-foreground">
              ops-dashboardから取得できないため、DeskMiniの転記（最終観測 {formatObservedAt(data.fetchedAt)}）を表示しています
            </li>
          )}
        </ul>
      )}
    </>
  );
}
