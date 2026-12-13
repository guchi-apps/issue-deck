/**
 * 公開リポジトリのレビューをDeepSeekで実行する設定と判定（#6290。`docs/deepseek.md`）。
 *
 * 対象はサブPCの計画レビュー・コードレビュー・本番の全体レビュー。**ここで判定するのは対象リポジトリが
 * 公開かどうかまで**で、送る中身（連携資料・個人設定）の確認は実行側（`scripts/lib/deepseek-review.sh`）が持つ。
 * ジョブには`DispatchJob.deepSeekModel`として載せ、`claudeModel`は上書きしない（実行側が戻す先）。
 *
 * 画面からも読むので、DBに触れる判定は`review-deepseek-server.ts`に置く。
 */

export const REVIEW_DEEPSEEK_OFF = "off" as const;

export const REVIEW_DEEPSEEK_MODEL_OPTIONS = [
  { value: REVIEW_DEEPSEEK_OFF, label: "使わない" },
  { value: "deepseek-v4-pro", label: "DeepSeek V4 Pro（高精度）" },
  { value: "deepseek-flash", label: "DeepSeek Flash（高速）" },
] as const;

export type ReviewDeepSeekModelSetting = (typeof REVIEW_DEEPSEEK_MODEL_OPTIONS)[number]["value"];
export type ReviewDeepSeekModel = Exclude<ReviewDeepSeekModelSetting, typeof REVIEW_DEEPSEEK_OFF>;

export const REVIEW_DEEPSEEK_TARGET_OPTIONS = [
  { value: "plan_review", label: "計画レビュー", help: "指摘はこれまでどおりIssueへコメントします" },
  { value: "code_review", label: "コードレビュー", help: "指摘カードの書式は変わりません" },
  { value: "release_review", label: "本番の全体レビュー", help: "差分全体を読むため費用が大きくなります。非公開の連携資料がある回はClaudeで実行します" },
] as const;

export type ReviewDeepSeekTarget = (typeof REVIEW_DEEPSEEK_TARGET_OPTIONS)[number]["value"];

export const REVIEW_DEEPSEEK_TARGETS_DEFAULT: readonly ReviewDeepSeekTarget[] = ["plan_review", "code_review"];

export type ReviewDeepSeekSetting = {
  model: ReviewDeepSeekModelSetting;
  targets: ReviewDeepSeekTarget[];
};

export function parseReviewDeepSeekModelSetting(value: unknown): ReviewDeepSeekModelSetting | null {
  return REVIEW_DEEPSEEK_MODEL_OPTIONS.some((option) => option.value === value)
    ? (value as ReviewDeepSeekModelSetting)
    : null;
}

/** ジョブ・払い出しに載ってよいDeepSeekのモデル。`off`・未知の語はnull */
export function parseReviewDeepSeekModel(value: unknown): ReviewDeepSeekModel | null {
  const parsed = parseReviewDeepSeekModelSetting(value);
  return parsed === null || parsed === REVIEW_DEEPSEEK_OFF ? null : parsed;
}

/** 配列（APIの入力）か、DBに保存したカンマ区切りの文字列を受け取る。未知の語が混ざればnull */
export function parseReviewDeepSeekTargets(input: unknown): ReviewDeepSeekTarget[] | null {
  const value = typeof input === "string" ? input.split(",").filter((item) => item !== "") : input;
  if (!Array.isArray(value)) return null;
  const known = REVIEW_DEEPSEEK_TARGET_OPTIONS.map((option) => option.value) as string[];
  if (!value.every((item) => typeof item === "string" && known.includes(item))) return null;
  // 並びは選択肢の順に揃える（保存のたびに順序が変わって差分に見えないように）
  return REVIEW_DEEPSEEK_TARGET_OPTIONS.map((option) => option.value).filter((target) => value.includes(target));
}

/** DBの`AppSetting`行（未作成・不正値を含む）から読む。不正値は既定（使わない）へ倒す */
export function readReviewDeepSeekSetting(
  row: { reviewDeepSeekModel?: unknown; reviewDeepSeekTargets?: unknown } | null | undefined,
): ReviewDeepSeekSetting {
  return {
    model: parseReviewDeepSeekModelSetting(row?.reviewDeepSeekModel) ?? REVIEW_DEEPSEEK_OFF,
    targets: parseReviewDeepSeekTargets(row?.reviewDeepSeekTargets) ?? [...REVIEW_DEEPSEEK_TARGETS_DEFAULT],
  };
}

/** 設定上、そのレビューでDeepSeekを使うか（公開判定の前段。画面の注記にも使う） */
/** DBへ保存する形（カンマ区切り） */
export function serializeReviewDeepSeekTargets(targets: readonly ReviewDeepSeekTarget[]): string {
  return targets.join(",");
}

export function reviewDeepSeekModelFor(
  setting: ReviewDeepSeekSetting,
  target: ReviewDeepSeekTarget,
): ReviewDeepSeekModel | null {
  if (setting.model === REVIEW_DEEPSEEK_OFF) return null;
  return setting.targets.includes(target) ? setting.model : null;
}

export function describeReviewDeepSeekModel(model: ReviewDeepSeekModel): string {
  return REVIEW_DEEPSEEK_MODEL_OPTIONS.find((option) => option.value === model)?.label ?? model;
}
