import { resolveModelRate, stripApiCreditPrefix } from "@/lib/ai-model-pricing";
import { CLAUDE_ALIAS_MODEL_IDS, type ClaudeModel } from "@/lib/app-settings";
import type { IssueImplementationAgent } from "@/lib/dispatch/issue-session";

/**
 * エージェント×モデルの重さの色（#3075）。
 *
 * **Claude=朱寄りの赤・Codex=青寄りの緑で、同じ段どうしの明度をそろえている。** 実行状況の
 * ●は「濃いほど重いモデル」を表すため、2系統の濃さが段ごとに対応していないと読めない。
 * 以前のrose-800（#9f1239）と明るい緑（#33cc4d）は明度が大きく離れていて段を作れなかった。
 * 明度をそろえると赤緑の区別が色相だけに頼ることになるため、赤を朱へ・緑を青緑へ振り、
 * 1型・2型の色覚シミュレーションでも黄土色系／青灰色系に分かれて見えるようにした
 * （同じ段どうしのΔEは2型で16〜35、1型で10〜16）。
 */
export const AGENT_MODEL_TIER_COLORS: Readonly<
  Record<IssueImplementationAgent, readonly [string, string, string, string]>
> = {
  claude: ["#7a1a12", "#b3261e", "#e0533f", "#f3a293"],
  gemini: ["#143a80", "#205dc1", "#4285f4", "#97c1ff"],
  codex: ["#0b4a34", "#0f6b48", "#2f9469", "#8fcfb0"],
};

/**
 * AI使用量画面で色を分ける系統（#6850）。実行エージェントに、Claude Codeで動くDeepSeekを足したもの。
 * DeepSeekは記録上`agent="claude"`なので、エージェントではなく使ったモデルから引く。
 */
export type UsageColorFamily = IssueImplementationAgent | "deepseek";

export const USAGE_COLOR_FAMILIES: readonly UsageColorFamily[] = ["claude", "codex", "gemini", "deepseek"];

/** DeepSeekの紫は、赤・緑・青と色覚シミュレーション上も見分けられる色相（青とはやや近いので名前を併記する） */
export const USAGE_FAMILY_TIER_COLORS: Readonly<Record<UsageColorFamily, readonly [string, string, string, string]>> = {
  ...AGENT_MODEL_TIER_COLORS,
  deepseek: ["#531a63", "#7c2b91", "#b44cc9", "#e0a6ec"],
};

/** 段: 0=最重・1=重・2=標準・3=軽 */
export type ModelWeightTier = 0 | 1 | 2 | 3;

/**
 * 各エージェントの代表色。**濃淡で重さを表さない場所**——AI使用量画面の凡例・バー、
 * エージェントの一括操作の●、モデル未確定の中抜き●——はこの1色を使う。
 *
 * **Claudeだけ最重の段を採る。** 「重」の段（#b3261e）はAI使用量画面のトークン帯の
 * キャッシュ書き込み（`TOKEN_COLORS.local.cacheCreate` #a8452a）と、1型・2型の色覚
 * シミュレーションでΔE 5〜6まで寄り、#2667で分けた色が再び重なる。最重の段なら
 * そこから17以上離れ、Codex（重の段）との差も1型で15→22へ広がる。Codexの最重の段は
 * ダークモードの背景に沈むので、Codexは重の段のまま。
 */
export const AGENT_BASE_COLORS: Readonly<Record<IssueImplementationAgent, string>> = {
  claude: AGENT_MODEL_TIER_COLORS.claude[0],
  gemini: AGENT_MODEL_TIER_COLORS.gemini[1],
  codex: AGENT_MODEL_TIER_COLORS.codex[1],
};

/**
 * 金額の棒（`agentModelTierParts`）で、モデルの段が決まらない金額に使う色（#3572）。
 *
 * **`AGENT_BASE_COLORS`を使わない。** Claudeの代表色は最重の段（`AGENT_MODEL_TIER_COLORS.claude[0]`）
 * と同値のため、濃淡で重さを表す棒の中で使うと「未確定」が「確定した最重モデル」と同じ色になり、
 * 実際には決まっていない重さを最重であるかのように見せてしまう（GitHub Actions分は#3555まで
 * `models`が常に空で送られており、この見分けの付かなさがそのまま「CI/CD・レビュー」の帯を
 * 最重色一色に見せていた）。
 *
 * **同じ画面で別の意味を持つ既存のグレーとは別の色にする**（計画レビュー#3572での指摘）。
 * `session-usage-panel.tsx`の`KIND_ROW_COLORS.question`は
 * `#a8a29e`（暖色寄りのグレー）で、行頭の点として別の意味に使っている。棒の内側（未使用部分）も
 * `bg-muted`のグレーのため、暖色寄りのグレーを再利用すると「未確定の金額」「地の色」「行頭の点」が
 * 互いに紛れる。そこで彩度は抑えつつ寒色寄り（青灰）にして、色相の向きで見分けられるようにする。
 */
export const UNRESOLVED_MODEL_TIER_COLOR = "#64748b";

/**
 * モデルの重さの段。**出力単価（1Mトークンあたり）で決める**ので、Claude・Codexを同じ
 * 物差しで並べられる（Opus≒GPT-5.6 Sol、Sonnet≒Sol・Terra、Haiku≒Luna）。単価表に無い
 * モデル・`auto`（どのモデルで立つかCLI任せ）は`null`で、呼び出し側は「未確定」として扱う。
 */
export function modelWeightTier(model: string | null | undefined): ModelWeightTier | null {
  if (!model || model === "auto") return null;
  const id = CLAUDE_ALIAS_MODEL_IDS[model as Exclude<ClaudeModel, "auto">] ?? stripApiCreditPrefix(model);
  const rate = resolveModelRate(id);
  if (!rate) return null;
  // GPT-6.1 Terraは値下げで出力単価が軽量帯に入るが、位置づけは「標準」のまま（#5668）
  if (id.startsWith("gpt-6.1-terra")) return 2;
  if (rate.output >= 40) return 0;
  if (rate.output >= 20) return 1;
  if (rate.output >= 8) return 2;
  return 3;
}

/** エージェントとモデルから●の色を引く。段が決まらなければ`null`（中抜きで出す） */
export function agentModelColor(
  agent: IssueImplementationAgent,
  model: string | null | undefined,
): string | null {
  const tier = modelWeightTier(model);
  return tier === null ? null : AGENT_MODEL_TIER_COLORS[agent][tier];
}

/**
 * セッションが使っているモデル群（`DispatchSessionView.models`）から、●に出す1つを選ぶ。
 * **いちばん重いものを採る。** Claude Codeは小さな処理（タイトル付け等）でHaikuを併用する
 * ことがあり、並び順や件数で選ぶと本体がOpusでも薄い色になってしまう。段が決まるモデルが
 * 1つも無ければ`null`（未集計・単価表に無いモデル）。
 */
export function pickPrimaryModel(models: readonly string[]): string | null {
  let best: { model: string; tier: ModelWeightTier } | null = null;
  for (const model of models) {
    const tier = modelWeightTier(model);
    if (tier === null) continue;
    if (best === null || tier < best.tier) best = { model, tier };
  }
  return best?.model ?? null;
}

/** モデル名の提供元。知らない名前・`auto`は`null` */
export function modelColorFamily(model: string): UsageColorFamily | null {
  const id = stripApiCreditPrefix(model.trim()).toLowerCase();
  if (id.startsWith("claude-")) return "claude";
  if (id.startsWith("gpt-") || /^o\d/.test(id)) return "codex";
  if (id.startsWith("gemini-")) return "gemini";
  if (id.startsWith("deepseek-")) return "deepseek";
  return null;
}

/**
 * セッションを塗る系統。**代表モデル（いちばん重いもの）の提供元**で、引けなければ
 * 実行エージェントへ倒す（金額を棒から落とさないため）。
 */
export function usageColorFamily(models: readonly string[], agent: IssueImplementationAgent): UsageColorFamily {
  const model = pickPrimaryModel(models) ?? models[0];
  return (model ? modelColorFamily(model) : null) ?? agent;
}
