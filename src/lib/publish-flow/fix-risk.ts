/**
 * 自動修正の差分が、利用者に聞くべき箇所へ触れているか（#5714。#5712「データ削除を伴うDB変更・認証・
 * 課金・Secrets・本番設定」）。**修正セッションの自己申告は使わず、差分のパスと中身だけで決める。**
 * 迷う場合は聞く側へ倒す。
 */

const MAX_COMPARE_FILES = 300;

const RULES: readonly { label: string; pattern: RegExp }[] = [
  { label: "認証・権限", pattern: /(^|\/)[^/]*(auth|permission|session-token)[^/]*(\/|$)|(^|\/)(proxy|middleware)\.[cm]?[jt]s$/i },
  { label: "課金", pattern: /billing|payment|stripe|subscription-plan/i },
  { label: "Secrets", pattern: /(^|\/)\.env|secrets|\.env\.tpl$|shared-token/i },
  {
    label: "本番設定・デプロイ",
    pattern: /^\.github\/|(^|\/)(ecosystem\.config|next\.config|Dockerfile|docker-compose)|(^|\/)deploy[^/]*\.(sh|ya?ml)$|^deploy\//i,
  },
];

const DESTRUCTIVE_SQL = /^\+(?!\+\+).*\b(DROP|TRUNCATE|DELETE\s+FROM|RENAME)\b/im;
/** schema.prismaから行が消える（モデル・列の削除や型の変更） */
const REMOVED_SCHEMA_LINE = /^-(?!--)\s*(?!\/\/)\S/m;

export function findRiskyChanges(
  files: readonly { filename: string; previousFilename?: string | null }[],
  patches: Readonly<Record<string, string>>,
): string[] {
  const reasons: string[] = [];
  if (files.length >= MAX_COMPARE_FILES) reasons.push(`変更ファイルが多く、全部を確かめられません（${files.length}件以上）`);
  for (const file of files) {
    for (const path of [file.filename, file.previousFilename]) {
      if (!path || /\.test\.[cm]?[jt]sx?$/.test(path) || /^docs\//.test(path)) continue;
      if (path === "prisma/schema.prisma" || /^prisma\/migrations\/.+\.sql$/.test(path)) {
        const patch = patches[path];
        const destructive = path.endsWith(".sql") ? DESTRUCTIVE_SQL : REMOVED_SCHEMA_LINE;
        // 差分の中身を読めないときは、削除が無いと言えない
        if (patch === undefined || destructive.test(patch)) reasons.push(`データ削除を伴いうるDB変更: ${path}`);
        continue;
      }
      const rule = RULES.find((r) => r.pattern.test(path));
      if (rule) reasons.push(`${rule.label}: ${path}`);
    }
  }
  return [...new Set(reasons)];
}
