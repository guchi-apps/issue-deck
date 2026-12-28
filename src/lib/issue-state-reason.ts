import {
  CLOSE_CATEGORIES,
  type CloseCategoryId,
  type CloseReason,
} from "@/lib/github/issue-close";
import type { Issue } from "@/types/issue";

type ClosedIssue = Pick<Issue, "stateReason" | "labels">;

/**
 * クローズ済みIssueの分類と内訳（#6524）。
 *
 * **`stateReason`を理由ラベルより優先する。** 巡回や`gh issue close`のように画面を通らない
 * クローズでは前回の理由ラベルが残りうるため、`completed`ならラベルを見ずに完了とする。
 * 種別が分からないものは完了と言い切らず`null`を返す。
 */
export function resolveCloseOutcome(
  issue: ClosedIssue,
): { category: CloseCategoryId; reason: CloseReason | null } | null {
  if (issue.stateReason === "completed") return { category: "done", reason: null };
  if (issue.stateReason !== "not_planned") return null;
  const names = new Set(issue.labels.map((label) => label.name));
  for (const category of CLOSE_CATEGORIES) {
    if (category.labelName && names.has(category.labelName)) {
      return { category: category.id, reason: null };
    }
    const reason = category.reasons.find((candidate) => names.has(candidate.name));
    if (reason) return { category: category.id, reason };
  }
  return { category: "declined", reason: null };
}

/** クローズ済みIssueのバッジ・アイコンに出す文言 */
export function closedStateLabel(issue: ClosedIssue): string {
  const outcome = resolveCloseOutcome(issue);
  if (!outcome) return "クローズ";
  const category = CLOSE_CATEGORIES.find((candidate) => candidate.id === outcome.category);
  return [category?.label, outcome.reason?.label].filter(Boolean).join("・");
}
