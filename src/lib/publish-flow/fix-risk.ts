/**
 * 自動修正の差分が、利用者に聞くべき箇所へ触れているか（#5714。#5712「データ削除を伴うDB変更・認証・
 * 課金・Secrets・本番設定」）。**修正セッションの自己申告は使わず、差分のパスと中身だけで決める。**
 * 迷う場合は聞く側へ倒す。
 */

export const MAX_COMPARE_FILES = 300;
export const FIX_RISK_VERDICTS = ["safe", "same_scope", "relaxes", "uncertain"] as const;
export type FixRiskReview = { verdict: (typeof FIX_RISK_VERDICTS)[number] } | { error: string };

const RULES = [
  { label: "認証・権限", pattern: /(^|\/)[^/]*(auth|permission|session-token)[^/]*(\/|$)|(^|\/)(proxy|middleware)\.[cm]?[jt]s$/i },
  { label: "課金", pattern: /billing|payment|stripe|subscription-plan/i },
  { label: "Secrets", pattern: /(^|\/)\.env|secrets|\.env\.tpl$|shared-token/i },
  {
    label: "本番設定・デプロイ",
    pattern: /^\.github\/|(^|\/)(ecosystem\.config|next\.config|Dockerfile|docker-compose)|(^|\/)deploy[^/]*\.(sh|ya?ml)$|^deploy\//i,
  },
] as const;

const DESTRUCTIVE_SQL = /^\+(?!\+\+).*\b(DROP|TRUNCATE|DELETE\s+FROM|RENAME)\b/im;
/** schema.prismaから行が消える（モデル・列の削除や型の変更） */
const REMOVED_SCHEMA_LINE = /^-(?!--)\s*(?!\/\/)\S/m;

const DATABASE_LABEL = "データ削除を伴いうるDB変更";
type RiskCategory = (typeof RULES)[number]["label"] | typeof DATABASE_LABEL;
export type RiskScope = { category: RiskCategory; path: string };

export function riskScopeKey(scope: RiskScope): string {
  return JSON.stringify([scope.category, scope.path]);
}

export function isReviewableRisk(scope: RiskScope): boolean {
  return scope.category === "認証・権限" || scope.category === "課金";
}

export function readRiskScopes(value: unknown): RiskScope[] {
  if (!Array.isArray(value)) return [];
  return value.filter((scope): scope is RiskScope =>
    scope !== null && typeof scope === "object" && typeof scope.path === "string" &&
    (RULES.some(({ label }) => label === scope.category) || scope.category === DATABASE_LABEL),
  );
}

export function findRiskScopes(
  files: readonly { filename: string; previousFilename?: string | null }[],
  patches: Readonly<Record<string, string>>,
): RiskScope[] {
  const scopes = new Map<string, RiskScope>();
  const add = (scope: RiskScope) => scopes.set(riskScopeKey(scope), scope);
  for (const file of files) {
    for (const path of [file.filename, file.previousFilename]) {
      if (!path || /\.test\.[cm]?[jt]sx?$/.test(path) || /^docs\//.test(path)) continue;
      if (path === "prisma/schema.prisma" || /^prisma\/migrations\/.+\.sql$/.test(path)) {
        const patch = Object.hasOwn(patches, path) ? patches[path] : undefined;
        const destructive = path.endsWith(".sql") ? DESTRUCTIVE_SQL : REMOVED_SCHEMA_LINE;
        // 差分の中身を読めないときは、削除が無いと言えない
        if (patch === undefined || destructive.test(patch)) add({ category: DATABASE_LABEL, path });
        continue;
      }
      for (const rule of RULES) {
        if (rule.pattern.test(path)) add({ category: rule.label, path });
      }
    }
  }
  return [...scopes.values()];
}

export function fixRiskReasons(
  scopes: readonly RiskScope[],
  approved: ReadonlySet<string>,
  review: FixRiskReview | null,
): string[] {
  const verdict = review && "verdict" in review ? review.verdict : null;
  const reasons = scopes.flatMap((scope) => {
    const seen = approved.has(riskScopeKey(scope));
    if (isReviewableRisk(scope) && (verdict === "safe" || (seen && verdict === "same_scope"))) return [];
    const prefix = seen ? "再確認" : "新しい確認箇所";
    return [`${prefix}（${scope.category}） ${scope.path}`];
  });
  if (review && "error" in review) reasons.push(review.error);
  if (verdict === "relaxes") reasons.push("権限・課金上の制限が緩むか、利用者による確認が減る変更があります");
  if (verdict === "uncertain") reasons.push("別AIが差分だけで変更の影響を判定できませんでした");
  return reasons;
}
