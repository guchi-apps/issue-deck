import { db } from "@/lib/db";

export type GeminiUsageWindow = {
  key: "primary" | "secondary";
  label: string;
  usedPercent: number;
  remainingPercent: number;
  /** リセット時刻（epoch秒）。未使用時などでCLIが返さない場合はnull */
  resetsAt: number | null;
  durationMs: number;
  /**
   * リセット時刻を過ぎた枠。リセット後の使用量は次の報告まで分からないため、
   * 推定の0%を出さず「リセット後の使用量はまだ取得できていません」と表示する。
   */
  expired: boolean;
};

export type GeminiUsage = {
  windows: GeminiUsageWindow[];
  host: string;
  fetchedAt: number;
  stale: boolean;
};

export type GeminiUsageReport = {
  observedAt: Date;
  primary: { usedPercent: number; windowMinutes: number; resetsAt: Date | null };
  secondary: { usedPercent: number; windowMinutes: number; resetsAt: Date | null };
};

const STALE_AFTER_MS = 15 * 60_000;

function parseTimestamp(value: unknown): Date | null {
  if (typeof value !== "string") return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function parseOptionalTimestamp(value: unknown): { ok: true; date: Date | null } | { ok: false } {
  if (value === null || value === undefined) return { ok: true, date: null };
  const parsed = parseTimestamp(value);
  return parsed ? { ok: true, date: parsed } : { ok: false };
}

function parseWindow(value: unknown): GeminiUsageReport["primary"] | null {
  if (typeof value !== "object" || value === null) return null;
  const input = value as Record<string, unknown>;
  const usedPercent = input.usedPercent;
  const windowMinutes = input.windowMinutes;
  const resetsAt = parseOptionalTimestamp(input.resetsAt);
  if (
    typeof usedPercent !== "number" ||
    !Number.isFinite(usedPercent) ||
    usedPercent < 0 ||
    usedPercent > 100 ||
    typeof windowMinutes !== "number" ||
    !Number.isSafeInteger(windowMinutes) ||
    windowMinutes <= 0 ||
    !resetsAt.ok
  ) {
    return null;
  }
  return { usedPercent, windowMinutes, resetsAt: resetsAt.date };
}

export function parseGeminiUsageReport(value: unknown): GeminiUsageReport | null {
  if (typeof value !== "object" || value === null) return null;
  const input = value as Record<string, unknown>;
  const observedAt = parseTimestamp(input.observedAt);
  const primary = parseWindow(input.primary);
  const secondary = parseWindow(input.secondary);
  if (!observedAt || !primary || !secondary) return null;
  return { observedAt, primary, secondary };
}

export async function storeGeminiUsage(host: string, report: GeminiUsageReport, reportedAt = new Date()) {
  const data = {
    primaryUsedPercent: report.primary.usedPercent,
    primaryWindowMinutes: report.primary.windowMinutes,
    primaryResetsAt: report.primary.resetsAt,
    secondaryUsedPercent: report.secondary.usedPercent,
    secondaryWindowMinutes: report.secondary.windowMinutes,
    secondaryResetsAt: report.secondary.resetsAt,
    observedAt: report.observedAt,
    reportedAt,
  };
  return db.geminiUsageSnapshot.upsert({ where: { host }, create: { host, ...data }, update: data });
}

function windowLabel(minutes: number): string {
  if (minutes === 300) return "5時間";
  if (minutes === 10_080) return "週間";
  if (minutes % 1_440 === 0) return `${minutes / 1_440}日`;
  if (minutes % 60 === 0) return `${minutes / 60}時間`;
  return `${minutes}分`;
}

export function toGeminiUsage(
  row: {
    host: string;
    primaryUsedPercent: number;
    primaryWindowMinutes: number;
    primaryResetsAt: Date | null;
    secondaryUsedPercent: number;
    secondaryWindowMinutes: number;
    secondaryResetsAt: Date | null;
    observedAt: Date;
  },
  now = Date.now(),
): GeminiUsage {
  const makeWindow = (
    key: GeminiUsageWindow["key"],
    usedPercent: number,
    minutes: number,
    resetsAt: Date | null,
  ): GeminiUsageWindow => {
    const durationMs = minutes * 60_000;
    return {
      key,
      label: windowLabel(minutes),
      usedPercent,
      remainingPercent: 100 - usedPercent,
      resetsAt: resetsAt ? Math.floor(resetsAt.getTime() / 1000) : null,
      durationMs,
      expired: resetsAt !== null && resetsAt.getTime() <= now,
    };
  };
  return {
    host: row.host,
    fetchedAt: row.observedAt.getTime(),
    stale: now - row.observedAt.getTime() > STALE_AFTER_MS,
    windows: [
      makeWindow("primary", row.primaryUsedPercent, row.primaryWindowMinutes, row.primaryResetsAt),
      makeWindow("secondary", row.secondaryUsedPercent, row.secondaryWindowMinutes, row.secondaryResetsAt),
    ],
  };
}

export async function getGeminiUsage(): Promise<GeminiUsage | null> {
  const row = await db.geminiUsageSnapshot.findFirst({ orderBy: { observedAt: "desc" } });
  return row ? toGeminiUsage(row) : null;
}
