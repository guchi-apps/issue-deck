import { estimateCostUsd } from "@/lib/ai-model-pricing";
import { API_CREDIT_RETENTION_MS } from "@/lib/claude/api-usage-persistence";
import { type DeepSeekBalanceResult, readDeepSeekBalance } from "@/lib/claude/deepseek";
import { db } from "@/lib/db";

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
};

const MODEL_PREFIX = "deepseek-";
const BUCKET_MS = 5 * 60_000;

export async function getDeepSeekUsage(since: Date, now: Date = new Date()): Promise<DeepSeekUsage> {
  const where = { model: { startsWith: MODEL_PREFIX } };
  const [buckets, oldest, balance] = await Promise.all([
    db.claudeApiUsageBucket.findMany({
      where: { ...where, startedAt: { gte: new Date(Math.floor(since.getTime() / BUCKET_MS) * BUCKET_MS) } },
    }),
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

  return {
    ...balance,
    since: since.toISOString(),
    spentUsd: Math.round(spentUsd * 10_000) / 10_000,
    calls,
    unpricedCalls,
    asOf: now.toISOString(),
    // 古い行は保持期間で消える
    recordedSince: oldest
      ? new Date(Math.max(oldest.startedAt.getTime(), now.getTime() - API_CREDIT_RETENTION_MS)).toISOString()
      : null,
  };
}
