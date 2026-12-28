import type { ReleaseReviewFinding } from "@/lib/release-review-result";

/**
 * 指摘の題の正規化（#4766）。全角・半角（NFKC）・大小・空白・句読点・記号の揺れを除き、言い回しの細部が
 * 違うだけの同じ指摘を同じ題として扱う。`scripts/run-release-review.sh`のバッチ間の重複除去も同じ規則
 * （jqはNFKCを持たないので大小・空白・句読点・記号だけ）で揃える
 */
export function normalizeFindingTitle(title: string): string {
  return title.normalize("NFKC").toLowerCase().replace(/[\s\p{P}\p{S}]/gu, "");
}

/**
 * 指摘1件の識別子（#4766）。正規化した題とファイルから決め、**行番号は入れない**（行がずれても同じ指摘）。
 * 機密や長文には依存しない
 */
export function reviewFindingKey(finding: Pick<ReleaseReviewFinding, "title" | "file"> & { line?: number | null }): string {
  return `${normalizeFindingTitle(finding.title)}|${finding.file ?? ""}`;
}

/** #4766より前の指摘の識別子（題・ファイル・行）。旧IDで保存した判断・結果との照合にだけ使う */
export function legacyReviewFindingKey(finding: Pick<ReleaseReviewFinding, "title" | "file" | "line">): string {
  return `${finding.title.trim()}|${finding.file ?? ""}|${finding.line ?? ""}`;
}
