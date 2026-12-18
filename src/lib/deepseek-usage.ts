import { DEEPSEEK_MODEL_PREFIX, estimateCostUsd } from "@/lib/ai-model-pricing";
import { type DeepSeekBalanceResult, readDeepSeekBalance } from "@/lib/claude/deepseek";
import { db } from "@/lib/db";
import { buildDailyUsage, type DailyUsage, dailyUsageStart, usageRecordedSince } from "@/lib/usage-daily";

/**
 * StatusHubへ渡すDeepSeekの残高と使用額（#6283）。
 *
 * DeepSeekには使用履歴のAPIが無いので、使用額はissue-deckが記録した呼び出し（`ClaudeApiUsageBucket`）を
 * オフピーク単価で換算した概算。残高はDeepSeekの`/user/balance`の値。
 */
export type DeepSeekUsage = DeepSeekBalanceResult & {
  since: string;
  spentUsd: number;
  calls: number;
  unpricedCalls: number;
  asOf: string;
  recordedSince: string | null;
  dailyRecordedSince: string | null;
  /** `since`に関係なく直近62日ぶん（#6382） */
  daily: DailyUsage[];
};

const BUCKET_MS = 5 * 60_000;

export async function getDeepSeekUsage(since: Date, now: Date = new Date()): Promise<DeepSeekUsage> {
  const where = { model: { startsWith: DEEPSEEK_MODEL_PREFIX } };
  const [buckets, dailyBuckets, oldest, balance] = await Promise.all([
    db.claudeApiUsageBucket.findMany({
      where: { ...where, startedAt: { gte: new Date(Math.floor(since.getTime() / BUCKET_MS) * BUCKET_MS) } },
    }),
    db.claudeApiUsageBucket.findMany({ where: { ...where, startedAt: { gte: dailyUsageStart(now) } } }),
    db.claudeApiUsageBucket.findFirst({ where, orderBy: { startedAt: "asc" }, select: { startedAt: true } }),
    readDeepSeekBalance(),
  ]);

  let spentUsd = 0;
  let calls = 0;
  let unpricedCalls = 0;
  for (const bucket of buckets) {
    calls += bucket.calls;
    const cost = estimateCostUsd(bucket.model, bucket);
    if (cost === null) unpricedCalls += bucket.calls;
    else spentUsd += cost;
  }

  const recordedSince = usageRecordedSince(oldest, now);

  return {
    ...balance,
    since: since.toISOString(),
    spentUsd: Math.round(spentUsd * 10_000) / 10_000,
    calls,
    unpricedCalls,
    asOf: now.toISOString(),
    recordedSince,
    dailyRecordedSince: recordedSince,
    daily: buildDailyUsage(dailyBuckets, (bucket) => ({
      key: bucket.model,
      label: bucket.model,
      calls: bucket.calls,
      inputTokens: bucket.inputTokens,
      costUsd: estimateCostUsd(bucket.model, bucket),
    })),
  };
}
