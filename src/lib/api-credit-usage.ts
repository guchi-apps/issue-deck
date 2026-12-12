import { API_CREDIT_MODEL_PREFIX, estimateCostUsd, resolveModelRate } from "@/lib/ai-model-pricing";
import { API_CREDIT_RETENTION_MS } from "@/lib/claude/api-usage-persistence";
import { db } from "@/lib/db";

/**
 * 月次APIクレジットで使った概算額（#5953）。StatusHubが残高の推定に使う。
 *
 * 材料は`api-credit/`付きの2つで、記録の経路が分かれているので二重に数えない。
 * アプリ内AIは`ClaudeApiUsageBucket`、`claude -p`は`SessionUsage`。
 * **StatusHubは形が違うと応答全体を捨てる**ため、項目名・型を変えない。
 */
export type ApiCreditUsage = {
  since: string;
  spentUsd: number;
  calls: number;
  unpricedCalls: number;
  asOf: string;
  recordedSince: string | null;
};

/** アプリ内AIのバケット幅。起点を含むバケットも数える */
const BUCKET_MS = 5 * 60_000;

const ISO_8601 = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2}))?$/;

export function parseSince(value: string | null): Date | null {
  if (!value || !ISO_8601.test(value)) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

export async function getApiCreditUsage(since: Date, now: Date = new Date()): Promise<ApiCreditUsage> {
  const creditBucket = { model: { startsWith: API_CREDIT_MODEL_PREFIX } };
  const creditSession = { models: { contains: API_CREDIT_MODEL_PREFIX } };

  const [buckets, sessions, oldestBucket, oldestSession] = await Promise.all([
    db.claudeApiUsageBucket.findMany({
      where: { ...creditBucket, startedAt: { gte: new Date(Math.floor(since.getTime() / BUCKET_MS) * BUCKET_MS) } },
    }),
    // 起点をまたぐセッションは全額を数える（使った額を少なく出さない側へ倒す）
    db.sessionUsage.findMany({
      where: { ...creditSession, endedAt: { gte: since } },
      select: {
        models: true,
        responses: true,
        costUsd: true,
        apiCreditCostUsd: true,
        apiCreditResponses: true,
        inputTokens: true,
        cacheCreate5mTokens: true,
        cacheCreate1hTokens: true,
        cacheReadTokens: true,
        outputTokens: true,
      },
    }),
    db.claudeApiUsageBucket.findFirst({
      where: creditBucket,
      orderBy: { startedAt: "asc" },
      select: { startedAt: true },
    }),
    db.sessionUsage.findFirst({ where: creditSession, orderBy: { startedAt: "asc" }, select: { startedAt: true } }),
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

  // `SessionUsage.costUsd`は集計側（`scripts/lib/session-usage.sh`）が出した金額で、単価の無いモデルは0。
  // 途中でサブスク枠へ切り替えた行は、クレジット分の内訳（#6286）だけを数える。内訳の無い行は全額
  for (const session of sessions) {
    const sessionCalls = session.apiCreditResponses ?? session.responses;
    const sessionCost = session.apiCreditCostUsd ?? session.costUsd;
    calls += sessionCalls;
    spentUsd += sessionCost;
    const tokens =
      session.inputTokens +
      session.cacheCreate5mTokens +
      session.cacheCreate1hTokens +
      session.cacheReadTokens +
      session.outputTokens;
    if (session.costUsd === 0 && tokens > 0) unpricedCalls += sessionCalls;
    // 一部のモデルだけ単価が無い場合は応答ごとの内訳が無いので、1件として数える
    else if (hasUnpricedModel(session.models)) unpricedCalls += 1;
  }

  const oldest = [oldestBucket?.startedAt, oldestSession?.startedAt].flatMap((date) => (date ? [date.getTime()] : []));
  // アプリ内AIの行は保持期間で消えるので、それより前は`SessionUsage`が残っていても欠けている
  const recordedSince =
    oldest.length === 0
      ? null
      : new Date(Math.max(Math.min(...oldest), now.getTime() - API_CREDIT_RETENTION_MS)).toISOString();

  return {
    since: since.toISOString(),
    spentUsd: Math.round(spentUsd * 10_000) / 10_000,
    calls,
    unpricedCalls,
    asOf: now.toISOString(),
    recordedSince,
  };
}

/** `SessionUsage.models`（JSON配列）に単価の分からないモデルがあるか。`<synthetic>`はモデルではない */
function hasUnpricedModel(models: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(models);
  } catch {
    return false;
  }
  if (!Array.isArray(parsed)) return false;
  return parsed.some((model) => typeof model === "string" && !model.startsWith("<") && !resolveModelRate(model));
}
