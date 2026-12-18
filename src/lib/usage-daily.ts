import { API_CREDIT_RETENTION_MS } from "@/lib/claude/api-usage-persistence";
import { startOfJstDayMs, toJstParts } from "@/lib/format-date-time";

/**
 * StatusHubの「AI」タブへ渡す日ごとの内訳（#6382）。DeepSeek・TypeSafeの使用量APIで共有する。
 * 材料は`ClaudeApiUsageBucket`の行。日付は日本時間の暦日。
 */

/** 返す日数（今日を含む）。行の保持期間（`API_CREDIT_RETENTION_MS`）の内側に収める */
export const DAILY_USAGE_DAYS = 62;

export type DailyUsageEntry = {
  key: string;
  label: string;
  calls: number;
  inputTokens: number;
  /** 概算金額。単価が分からなければ`null`。金額を出さない提供元では持たない */
  costUsd?: number | null;
};

export type DailyUsage = { date: string; series: DailyUsageEntry[] };

/** 内訳の対象になる最初の時刻（日本時間の61日前の0:00） */
export function dailyUsageStart(now: Date): Date {
  return new Date(startOfJstDayMs(now, -(DAILY_USAGE_DAYS - 1))!);
}

function jstDate(value: Date): string {
  const { year, month, day } = toJstParts(value)!;
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/** 行を日ごと・系列ごとに足し合わせる。日付は古い順。記録のある日だけを返す */
export function buildDailyUsage<Row extends { startedAt: Date }>(
  rows: Row[],
  toEntry: (row: Row) => DailyUsageEntry,
): DailyUsage[] {
  const days = new Map<string, Map<string, DailyUsageEntry>>();
  for (const row of rows) {
    const date = jstDate(row.startedAt);
    const series = days.get(date) ?? new Map<string, DailyUsageEntry>();
    days.set(date, series);

    const entry = toEntry(row);
    const total = series.get(entry.key);
    if (!total) {
      series.set(entry.key, entry);
      continue;
    }
    total.calls += entry.calls;
    total.inputTokens += entry.inputTokens;
    if (entry.costUsd !== undefined) {
      total.costUsd = total.costUsd == null || entry.costUsd === null ? null : total.costUsd + entry.costUsd;
    }
  }

  return [...days]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, series]) => ({
      date,
      series: [...series.values()].sort((a, b) => a.key.localeCompare(b.key)),
    }));
}

/** 内訳の記録がそろっている最も古い時刻。古い行は保持期間で消えるのでそこで打ち切る */
export function usageRecordedSince(oldest: { startedAt: Date } | null, now: Date): string | null {
  if (!oldest) return null;
  return new Date(Math.max(oldest.startedAt.getTime(), now.getTime() - API_CREDIT_RETENTION_MS)).toISOString();
}
