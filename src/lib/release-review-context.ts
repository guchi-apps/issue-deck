import { RELEASE_REVIEW_CHECKLIST_VERSION, type ReleaseReviewCheckStatus } from "@/lib/release-review-checklist";
import type { ReleaseReviewContextFinding, ReleaseReviewNormalizeContext } from "@/lib/release-review-result";

/**
 * 全体レビューの再レビューへ渡す文脈（#4559）。**純関数だけ**を置き、DBの読み出しは
 * `release-review-context-load.ts`が持つ。
 *
 * 前回の記録を使えるのは、同じPRの前回の結果が「項目別の確認結果つきで完走」しており、base・確認項目の版が
 * 同じで、公開の自動修正（`PublicationFix`）が取り込まれたときだけ。**どれか欠ければ全体確認へ戻し、旧い合格を流用しない**。
 */

/** 前回の全体レビューの記録（`ReleaseVerification`の`ai_review`行から読み出したもの） */
export type PreviousReviewRecord = {
  prNumber: number;
  baseSha: string;
  headSha: string;
  state: string;
  /** 項目別の記録が無い旧ランナーの結果ではnull */
  checklistVersion: number | null;
  checkStatuses: Record<string, ReleaseReviewCheckStatus>;
  findings: ReleaseReviewContextFinding[];
  unverifiedScope: string | null;
};

export type ReleaseReviewPromptContext = ReleaseReviewNormalizeContext & {
  checklistVersion: number;
};

/** 再レビューを成立させてよいか。成立しなければ理由（全体確認へ戻す理由）を返す */
export function decideReviewMode(input: {
  current: { baseSha: string; headSha: string };
  previous: PreviousReviewRecord | null;
  /** 公開（#5714）が、このPRへ自動修正を取り込んだ */
  publicationFixed: boolean;
}): { mode: "initial" | "rereview"; reason: string | null } {
  const { current, previous } = input;
  if (!previous) return { mode: "initial", reason: "前回の全体レビューの記録が無いため、対象全体を確認します" };
  if (previous.state === "failed")
    return { mode: "initial", reason: "前回の全体レビューが完走していないため、対象全体を確認します" };
  if (previous.checklistVersion === null)
    return { mode: "initial", reason: "前回の結果に項目別の確認記録が無いため、対象全体を確認します" };
  if (previous.checklistVersion !== RELEASE_REVIEW_CHECKLIST_VERSION)
    return {
      mode: "initial",
      reason: `確認項目の版が変わった（v${previous.checklistVersion}→v${RELEASE_REVIEW_CHECKLIST_VERSION}）ため、対象全体を確認します`,
    };
  if (previous.baseSha !== current.baseSha)
    return { mode: "initial", reason: "mainの先端（base）が変わったため、対象全体を確認します" };
  if (!input.publicationFixed)
    return { mode: "initial", reason: "修正の履歴を辿れないため、対象全体を確認します" };
  return { mode: "rereview", reason: null };
}

export function buildReviewPromptContext(input: {
  current: { baseSha: string; headSha: string };
  previous: PreviousReviewRecord | null;
  publicationFixed: boolean;
}): ReleaseReviewPromptContext {
  const { previous } = input;
  const decision = decideReviewMode(input);
  return {
    mode: decision.mode,
    fullReviewReason: decision.reason,
    previous: previous
      ? {
          prNumber: previous.prNumber,
          baseSha: previous.baseSha,
          headSha: previous.headSha,
          statuses: previous.checkStatuses,
          runFailed: previous.state === "failed",
        }
      : null,
    previousFindings: previous?.findings ?? [],
    checklistVersion: RELEASE_REVIEW_CHECKLIST_VERSION,
  };
}
