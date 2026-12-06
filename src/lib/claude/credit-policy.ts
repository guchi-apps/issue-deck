import type { ClaudeUsageWindow } from "@/lib/claude/usage";

/**
 * 月次APIクレジット（#5932）を**いつ**使うか（#6011）。判定はこの純関数1か所に置き、アプリ内AI
 * （`credit.ts`の`fetchWithApiCredit`）と`claude -p`のラッパー（`scripts/claude-credit-run.sh`が
 * `GET /api/dispatch/api-credit`で問い合わせる）の両方がこれに従う。
 *
 * - `always`: キーがあれば常にクレジット（#5932の従来の動き。既定）
 * - `auto`: 5時間枠・週間枠の「使用率」と「時間の経過率」を比べ、どちらかの使用が時間より
 *   {@link API_CREDIT_AHEAD_POINTS}ポイント以上先行している（このままだと枠が先に尽きる）か、
 *   残りが{@link API_CREDIT_LOW_REMAINING_PERCENT}%未満ならクレジット。両方余裕があればサブスク枠
 * - `never`: 使わない（キーを消さずに止める）
 *
 * 仕様は`docs/multi-agent/claude-api-credit.md`。
 *
 * **このファイルは型以外を`usage.ts`から読まない。** 画面の部品（`api-credit-policy-section.tsx`）が
 * 読み込むため、`usage.ts`→`request.ts`→`credit.ts`→DBの連鎖をクライアントへ持ち込まない。
 */
export const API_CREDIT_MODES = ["always", "auto", "never"] as const;
export type ApiCreditMode = (typeof API_CREDIT_MODES)[number];
export const API_CREDIT_MODE_DEFAULT: ApiCreditMode = "always";

/** 残りがこれを下回ったら`auto`でクレジットへ切り替える（%）。使用量メーターの`CLAUDE_LOW_REMAINING_PERCENT`と同じ値 */
export const API_CREDIT_LOW_REMAINING_PERCENT = 10;

/** 使用が時間の経過よりこれだけ先行したら、`auto`でクレジットへ切り替える（ポイント） */
export const API_CREDIT_AHEAD_POINTS = 10;

/**
 * `auto`の判定に使う枠の値の古さの上限。値は`sweepAgentUsageLimitPause`がpollerの巡回ごとに
 * 5分キャッシュで取り直しているため、これより古いのはpollerが止まっているとき。判定のために
 * 探りは送らない（送信が5時間枠を開始するため）
 */
export const API_CREDIT_USAGE_MAX_AGE_MS = 30 * 60_000;

export function parseApiCreditMode(value: unknown): ApiCreditMode | null {
  return typeof value === "string" && (API_CREDIT_MODES as readonly string[]).includes(value)
    ? (value as ApiCreditMode)
    : null;
}

export function describeApiCreditMode(mode: ApiCreditMode): string {
  if (mode === "auto") return "枠の進みで判断";
  if (mode === "never") return "使わない";
  return "常に使う";
}

export type ApiCreditWindowPace = {
  key: string;
  label: string;
  /** 使用率（0-100）。リセット済みの枠は0 */
  usedPercent: number;
  /** 枠の時間のうち経過した割合（0-100）。リセット済みの枠は0 */
  elapsedPercent: number;
  /** 使用率−経過率（ポイント）。正なら時間より先に使っている */
  aheadPoints: number;
  /** リセット時刻（epoch ms） */
  resetsAt: number;
  /** キャッシュの値がリセット時刻を過ぎていた（前の枠の値なので使用0として扱った） */
  reset: boolean;
};

export type ApiCreditDecision = {
  /** キーがあればクレジットで実行するか */
  use: boolean;
  /** 画面とログに出す、判定の理由 */
  reason: string;
  /** 判定に使った（`auto`以外は表示用の）枠ごとの進み具合 */
  windows: ApiCreditWindowPace[];
};

function clampPercent(value: number): number {
  return Math.min(100, Math.max(0, value));
}

/**
 * 枠ごとの進み具合。**リセット時刻を過ぎた枠は「リセット済み＝使用0・先行なし」**として扱う
 * （`peekClaudeUsage`はリセット後も前の枠の値を返すため。`usage.ts`の`hasFiveHourWindowReset`と
 * 同じ理由）。リセット時刻が無い枠は経過率を出せないので外す。
 */
export function computeWindowPaces(
  windows: readonly ClaudeUsageWindow[],
  nowMs: number,
): ApiCreditWindowPace[] {
  const paces: ApiCreditWindowPace[] = [];
  for (const window of windows) {
    if (window.resetsAt === null || window.durationMs <= 0) continue;
    const resetsAt = window.resetsAt * 1000;
    if (resetsAt <= nowMs) {
      paces.push({ key: window.key, label: window.label, usedPercent: 0, elapsedPercent: 0, aheadPoints: 0, resetsAt, reset: true });
      continue;
    }
    const elapsedPercent = clampPercent(((window.durationMs - (resetsAt - nowMs)) / window.durationMs) * 100);
    paces.push({
      key: window.key,
      label: window.label,
      usedPercent: window.usedPercent,
      elapsedPercent,
      aheadPoints: window.usedPercent - elapsedPercent,
      resetsAt,
      reset: false,
    });
  }
  return paces;
}

export function decideApiCreditUse(params: {
  mode: ApiCreditMode;
  usage: { windows: readonly ClaudeUsageWindow[]; fetchedAt: number } | null;
  nowMs: number;
}): ApiCreditDecision {
  const { mode, usage, nowMs } = params;
  const windows = usage ? computeWindowPaces(usage.windows, nowMs) : [];
  if (mode === "always") return { use: true, reason: "「常に使う」を選択中", windows };
  if (mode === "never") return { use: false, reason: "「使わない」を選択中", windows };

  if (!usage || nowMs - usage.fetchedAt > API_CREDIT_USAGE_MAX_AGE_MS || windows.length === 0) {
    return { use: true, reason: "枠の状況が取れていないため、従来どおりクレジットを使います", windows };
  }
  const low = windows.find((pace) => !pace.reset && 100 - pace.usedPercent < API_CREDIT_LOW_REMAINING_PERCENT);
  if (low) {
    return { use: true, reason: `${low.label}枠の残りが${Math.round(100 - low.usedPercent)}%`, windows };
  }
  const ahead = windows
    .filter((pace) => pace.aheadPoints >= API_CREDIT_AHEAD_POINTS)
    .sort((a, b) => b.aheadPoints - a.aheadPoints)[0];
  if (ahead) {
    return {
      use: true,
      reason: `${ahead.label}枠の使用が時間より${Math.round(ahead.aheadPoints)}ポイント先行`,
      windows,
    };
  }
  return { use: false, reason: "どの枠も時間に対して使い方に余裕があります", windows };
}
