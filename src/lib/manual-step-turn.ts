import { canCompleteManualStep } from "@/lib/github/approval-labels";
import { isManualStepAutomated } from "@/lib/manual-step-auto-start";
import { resolveLeftoverViewReason } from "@/lib/verification-only-issue";
import type { Issue } from "@/types/issue";

/**
 * 手作業Issueが「あなたの作業」か（#6734）。一覧の札・Issue詳細の枠・全画面の札が同じ判定を読む。
 *
 * openで前提がそろい、手作業セッションも起動ジョブも自動の起動も無いときだけ真。
 * 公開後の確認（残作業）は別の札なので含めない。調査報告は一覧が持たないため材料にしない。
 */
export function isUserManualStepTurn({
  issue,
  blocked,
  sessionAlive,
  launching,
}: {
  issue: Issue;
  /** 先に完了している必要があるIssue・PRがまだ残っている */
  blocked: boolean;
  sessionAlive: boolean;
  /** 起動ジョブが未処理か、セッションの報告待ち */
  launching: boolean;
}): boolean {
  return (
    canCompleteManualStep(issue) &&
    resolveLeftoverViewReason(issue) === null &&
    !isManualStepAutomated(issue) &&
    !blocked &&
    !sessionAlive &&
    !launching
  );
}
