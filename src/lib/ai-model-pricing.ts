/**
 * モデル別の単価と、トークン数からの概算コスト（#2717）。
 *
 * **金額はAPI換算の目安で、サブスクの実費ではない。** 表示側で必ずその旨を断る
 * （`session-usage-view.ts`が既に同じ断りを持っている）。
 *
 * **同じ単価表が`scripts/lib/session-usage.sh`にもある。** 数える対象が違う
 * （あちらはClaude Codeの転記、こちらはissue-deck自身のAPI呼び出しと画面の見積り）ので
 * 統合はしないが、**料金が変わったら両方を直す**。
 *
 * キャッシュの扱いに注意する。読み出しは多くのモデルで入力単価の0.1倍だが、
 * **Claude Fable 5.1だけ$0.25/MTok（入力の0.025倍）**で、ここを0.1倍で数えると
 * 長いセッションの金額が2倍に膨らむ。だから倍率ではなく**単価そのもの**を持つ。
 */

/** 100万トークンあたりの単価（USD） */
export type ModelRate = {
  input: number;
  output: number;
  /** キャッシュ読み出し。**倍率ではなく単価**（モデルごとに倍率が違うため） */
  cacheRead: number;
};

/** キャッシュ書き込みの倍率（入力単価に対して）。TTLで違う */
export const CACHE_WRITE_5M_MULTIPLIER = 1.25;
export const CACHE_WRITE_1H_MULTIPLIER = 2.0;

/**
 * モデルID → 単価。AnthropicとOpenAIの公式料金表（2026-11時点）による。
 * Haiku 5.5の長い入力（10万トークン超）は別名の行で持ち、呼び出し1件ごとに`pricingModelName`で
 * 振り分ける（#6315）。GPTの長文割増（27.2万超）は持たず、安い側の単価で換算する。
 *
 * 日付サフィックス付きのID（`claude-haiku-4-5-20251001`）は前方一致で拾う（`resolveModelRate`）。
 */
export const MODEL_RATES: Readonly<Record<string, ModelRate>> = {
  "claude-fable-5-2": { input: 8.0, output: 40.0, cacheRead: 0.2 },
  "claude-mythos-5-2": { input: 8.0, output: 40.0, cacheRead: 0.2 },
  "claude-fable-5-1": { input: 10.0, output: 50.0, cacheRead: 0.25 },
  "claude-mythos-5-1": { input: 10.0, output: 50.0, cacheRead: 0.25 },
  "claude-fable-5": { input: 10.0, output: 50.0, cacheRead: 1.0 },
  "claude-mythos-5": { input: 10.0, output: 50.0, cacheRead: 1.0 },
  "claude-opus-5-6": { input: 4.0, output: 20.0, cacheRead: 0.2 },
  "claude-opus-5-5": { input: 4.0, output: 20.0, cacheRead: 0.2 },
  "claude-opus-5": { input: 5.0, output: 25.0, cacheRead: 0.5 },
  "claude-opus-4-8": { input: 5.0, output: 25.0, cacheRead: 0.5 },
  "claude-opus-4-7": { input: 5.0, output: 25.0, cacheRead: 0.5 },
  "claude-opus-4-6": { input: 5.0, output: 25.0, cacheRead: 0.5 },
  "claude-sonnet-5-6": { input: 2.0, output: 10.0, cacheRead: 0.1 },
  "claude-sonnet-5-5": { input: 2.0, output: 10.0, cacheRead: 0.1 },
  "claude-sonnet-5": { input: 2.0, output: 10.0, cacheRead: 0.2 },
  "claude-sonnet-4-6": { input: 3.0, output: 15.0, cacheRead: 0.3 },
  "claude-sonnet-4-5": { input: 3.0, output: 15.0, cacheRead: 0.3 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheRead: 0.01 },
  "claude-haiku-5-5-long-prompt": { input: 0.5, output: 2.5, cacheRead: 0.05 },
  "claude-haiku-4-5": { input: 1.0, output: 5.0, cacheRead: 0.1 },
  "gpt-6.2-astra": { input: 8.0, output: 40.0, cacheRead: 0.4 },
  "gpt-6.2-sol": { input: 2.0, output: 10.0, cacheRead: 0.1 },
  "gpt-6.1-sol": { input: 2.0, output: 10.0, cacheRead: 0.1 },
  "gpt-6.1-terra": { input: 1.0, output: 5.0, cacheRead: 0.05 },
  "gpt-6-astra": { input: 10.0, output: 50.0, cacheRead: 1.0 },
  "gpt-6-sol": { input: 2.0, output: 10.0, cacheRead: 0.2 },
  "gpt-6-luna": { input: 0.1, output: 0.5, cacheRead: 0.01 },
  // 既存の使用量記録を従来どおり換算するため、旧世代の単価は残す。
  "gpt-5.6-sol": { input: 4.0, output: 20.0, cacheRead: 0.4 },
  "gpt-5.6-terra": { input: 2.0, output: 12.0, cacheRead: 0.2 },
  "gpt-5.6-luna": { input: 0.2, output: 1.2, cacheRead: 0.02 },
  "gpt-5.5": { input: 5.0, output: 30.0, cacheRead: 0.5 },
  "gpt-5.4": { input: 2.5, output: 15.0, cacheRead: 0.25 },
  // DeepSeek（#6283）。ピーク時間帯（平日のUTC 1〜4時・6〜10時）は倍額だが、他の割増と同じく安い側で換算する
  "deepseek-flash": { input: 0.15, output: 0.6, cacheRead: 0.003 },
  "deepseek-v4-pro": { input: 0.66, output: 1.98, cacheRead: 0.022 },
  // Gemini（#6918。Google公式のStandard料金、2027-01時点）。`scripts/lib/gemini-session-usage.sh`にも
  // 同じ表がある。2027-01-12以降のキャッシュ書き込み割増は、記録に書き込み量が無いため数えない
  "gemini-4-carbon": { input: 4.0, output: 20.0, cacheRead: 0.2 },
  "gemini-4-neon": { input: 3.0, output: 15.0, cacheRead: 0.15 },
  "gemini-helium": { input: 1.5, output: 7.5, cacheRead: 0.075 },
  "gemini-4-hydrogen": { input: 1.5, output: 7.5, cacheRead: 0.075 },
  // TypeSafeのJev（#3189）。**出力は無料**——文章を返さず、選んだ答えと確率しか返さないため
  // 課金対象の出力トークンが存在しない。キャッシュの仕組みも無いので読み出しは入力と同額にする
  // （`resolveModelRate`は前方一致なので`jev-1.13.0`も`jev-latest`もここに当たる）。
  jev: { input: 0.042, output: 0, cacheRead: 0.042 },
};

/**
 * 月次APIクレジットで実行した分のモデル名に付ける接頭辞（#5932）。サブスクの利用枠を消費しないので
 * 5時間枠の換算から除く。`scripts/lib/session-usage.sh`と同じ語
 */
export const API_CREDIT_MODEL_PREFIX = "api-credit/";

/** DeepSeek APIのモデル名の接頭辞。使用額の集計と、使用量の記録を長く残す対象の判定に使う（#6298） */
export const DEEPSEEK_MODEL_PREFIX = "deepseek-";

/**
 * TypeSafeのJevの行（`jev`・`jev-1.13.0`など）を引くDBの条件。`jev`で始まるだけの別モデルは含めない（#6386）。
 * 使用量の記録を長く残す対象の判定と、日ごとの内訳の読み出しに使う（#6382）
 */
export const JEV_MODEL_CONDITIONS = [{ model: "jev" }, { model: { startsWith: "jev-" } }];

export function isApiCreditModel(model: string): boolean {
  return model.startsWith(API_CREDIT_MODEL_PREFIX);
}

/** 接頭辞を外した素のモデルID。単価・段・表示名はこれで引く */
export function stripApiCreditPrefix(model: string): string {
  return isApiCreditModel(model) ? model.slice(API_CREDIT_MODEL_PREFIX.length) : model;
}

/**
 * モデルIDから単価を引く。**知らないモデルは`null`**（表示側は金額を出さない）。
 *
 * 日付サフィックス付き（`claude-haiku-4-5-20251001`）は前方一致で拾い、
 * **いちばん長く一致した行を採る**——`claude-fable-5-1`を`claude-fable-5`として
 * 数えないための決まりで、`scripts/lib/session-usage.sh`の`price_for`と同じ作法。
 */
export function resolveModelRate(model: string | null | undefined): ModelRate | null {
  if (!model) return null;
  model = stripApiCreditPrefix(model);
  const exact = MODEL_RATES[model];
  if (exact) return exact;

  let bestKey: string | null = null;
  for (const key of Object.keys(MODEL_RATES)) {
    if (!model.startsWith(`${key}-`)) continue;
    if (bestKey === null || key.length > bestKey.length) bestKey = key;
  }
  return bestKey === null ? null : MODEL_RATES[bestKey];
}

const HAIKU_MODEL_ID = "claude-haiku-5-5";
/** 割増分を分けて数えるための行名の末尾。単価を引くためだけの名前で、実在するモデルIDではない */
const LONG_PROMPT_SUFFIX = "-long-prompt";

/**
 * 集計の行名を、実在するモデルIDへ戻す。issue-deckの外へ使用量を出すときに使う（#6330）。
 * 課金先の印（`api-credit/`）と割増の印（`-long-prompt`）はどちらも金額の換算用なので外す。
 */
export function baseModelId(model: string): string {
  const bare = stripApiCreditPrefix(model);
  return bare === `${HAIKU_MODEL_ID}${LONG_PROMPT_SUFFIX}` ? HAIKU_MODEL_ID : bare;
}
/** 入力（キャッシュ読み書きを含む）がこれを超えるリクエストは、全項目が割増になる */
const HAIKU_LONG_PROMPT_TOKENS = 100_000;

/**
 * 呼び出し**1件ぶん**のトークン数から、単価を引くモデル名を決める（#6315）。
 * 合算した後のトークン数を渡してはいけない（短い呼び出しの合計が10万を超える）。
 *
 * 日付サフィックス付きのIDも固定の別名へ寄せる（末尾へ足すと前方一致で安い行に当たる）。
 */
export function pricingModelName(model: string, tokens: ModelTokenCounts): string {
  const bare = stripApiCreditPrefix(model);
  if (bare !== HAIKU_MODEL_ID && !bare.startsWith(`${HAIKU_MODEL_ID}-`)) return model;
  const prompt = tokens.inputTokens + tokens.cacheReadTokens + tokens.cacheCreationTokens;
  if (prompt <= HAIKU_LONG_PROMPT_TOKENS) return model;
  const prefix = isApiCreditModel(model) ? API_CREDIT_MODEL_PREFIX : "";
  return `${prefix}${HAIKU_MODEL_ID}${LONG_PROMPT_SUFFIX}`;
}

/** 概算コストの入力。`usage`が返す実測のトークン数をそのまま渡す */
export type ModelTokenCounts = {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  /** キャッシュ書き込み。TTLの内訳が無いので5分TTL（1.25倍）として数える */
  cacheCreationTokens: number;
};

/**
 * トークン数からAPI換算の金額（USD）を出す。**知らないモデルは`null`。**
 *
 * キャッシュ書き込みのTTLを区別できる呼び出し元（セッションの見積り）は
 * `estimateSessionCostUsd`を使う。
 */
export function estimateCostUsd(
  model: string | null | undefined,
  tokens: ModelTokenCounts,
): number | null {
  const rate = resolveModelRate(model);
  if (!rate) return null;
  return (
    (tokens.inputTokens * rate.input +
      tokens.cacheCreationTokens * rate.input * CACHE_WRITE_5M_MULTIPLIER +
      tokens.cacheReadTokens * rate.cacheRead +
      tokens.outputTokens * rate.output) /
    1_000_000
  );
}

/**
 * 起動ダイアログのモデル欄に「実装セッション1件あたりの目安」を出していた
 * （`estimateSessionCostUsd`と、その元になる実測の平均トークン数）が、**#2723で消した。**
 *
 * 1回ぶんなのか月額なのか、実費なのかAPI換算なのかが画面から決まらず、しかも費用の6割強が
 * キャッシュ読み出しのため FableとOpusがほぼ並び、数字を見比べても選べなかった。モデル欄は
 * 「向いている作業」で選ばせる形にし、**実績の金額は「AI使用量」の画面（実測のトークンから
 * `estimateCostUsd`で出す）に一本化**した。
 *
 * 単価表（`MODEL_RATES`）はそちらが使い続けるので残る。
 */

/**
 * 画面に出す金額の書き方。**小さすぎて`$0.00`になる額は桁を増やす**——
 * アプリ内AIの1回は数セントで、2桁だと全部`$0.00`になり比較にならない。
 */
export function formatCostUsd(value: number | null): string | null {
  if (value === null || !Number.isFinite(value)) return null;
  if (value === 0) return "$0.00";
  if (value < 0.01) return `$${value.toFixed(4)}`;
  if (value < 1) return `$${value.toFixed(3)}`;
  return `$${value.toFixed(2)}`;
}
