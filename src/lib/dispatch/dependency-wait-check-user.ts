import { CHECK_USER_LABEL, CHECK_USER_REASON_LABELS, isCheckUserReasonLabel } from "@/lib/github/approval-labels";
import type { ConflictCheckUserTimelineEvent } from "@/lib/github/conflict-check-user-clear";

/**
 * 依存待ちの再開失敗が付けた確認待ち（`00.check-user`＋`01.check-blocked`）を、待ちが終わったときに
 * 外してよいか（#6133）。残すとセッションが作ったPRの`auto-merge`が確認待ちを見て見送り、
 * 人がマージするまで止まる（guchi-apps/quiz-live#117）。
 *
 * 考え方は`conflict-check-user-clear.ts`と同じで、**起点が再開失敗だと言えるときだけ**外す。
 * ただし「後のコメントがすべて同じ出所」は条件にできない。依存待ちの間にも他のセッションが
 * 引き継ぎのメモを残すため（quiz-live#74）。代わりに次を満たすことを求める。
 *
 * - 最後に`00.check-user`を付けたイベントの直前のコメントが再開失敗の報告で、投稿者と付与者が同じ
 * - その後に`00.check-user`が外されておらず、理由ラベルは`01.check-blocked`が1回付いただけ
 * - その後のコメントはエージェント（`implementer`）のものだけ。人・ワークフロー・引き上げの
 *   コメントがあれば、それが新しい起点かもしれないので残す
 * - 実装PRが作られているか、セッションがいま作業中。応答を終えて止まっているセッションは、
 *   ラベルが付いたまま別の相談をしていることがある（同じラベルの付け直しはtimelineに残らない）
 */
export const DEPENDENCY_RESUME_FAILED_MARKER = "<!-- issue-deck-dependency-wait:resume-failed -->";

/** 依存待ちの「人の確認が必要」が付けた確認待ちの印（#6730） */
export const DEPENDENCY_CONFIRM_MARKER = "<!-- issue-deck-dependency-wait:needs-confirm -->";

const IMPLEMENTER_MARKER = "<!-- issue-deck-agent:implementer -->";

export function shouldClearResumeFailureCheckUser(timeline: readonly ConflictCheckUserTimelineEvent[]): boolean {
  return startedByDependencyWait(timeline, DEPENDENCY_RESUME_FAILED_MARKER, CHECK_USER_REASON_LABELS.blocked);
}

/**
 * 依存待ちの「要確認」が付けた確認待ち（`00.check-user`＋`01.check-input`）か（#6730）。
 * セッションの質問も同じ組み合わせなので、起点が要確認のコメントだと言えるときだけ真にする。
 */
export function shouldClearConfirmCheckUser(timeline: readonly ConflictCheckUserTimelineEvent[]): boolean {
  return startedByDependencyWait(timeline, DEPENDENCY_CONFIRM_MARKER, CHECK_USER_REASON_LABELS.input);
}

function startedByDependencyWait(
  timeline: readonly ConflictCheckUserTimelineEvent[],
  marker: string,
  reasonLabel: string,
): boolean {
  const labeledIndex = timeline.findLastIndex(
    (event) => event.event === "labeled" && event.label?.name === CHECK_USER_LABEL,
  );
  if (labeledIndex < 0) return false;

  const trigger = timeline.slice(0, labeledIndex).findLast((event) => event.event === "commented");
  if (!trigger?.body?.includes(marker)) return false;
  const labeler = timeline[labeledIndex].actor?.login;
  if (labeler === undefined || labeler !== trigger.actor?.login) return false;

  const after = timeline.slice(labeledIndex + 1);
  if (after.some((event) => event.event === "unlabeled" && event.label?.name === CHECK_USER_LABEL)) return false;
  const reasons = after.flatMap((event) =>
    event.event === "labeled" && event.label && isCheckUserReasonLabel(event.label.name) ? [event.label.name] : [],
  );
  if (reasons.length > 1 || reasons.some((name) => name !== reasonLabel)) return false;

  return after
    .filter((event) => event.event === "commented")
    .every((event) => !!event.body?.includes(IMPLEMENTER_MARKER) && !event.body.includes("issue-deck-source:"));
}

/**
 * セッションがいまツールを走らせている最中か。`activity`はターンが終わるたびに`RESPONDED`へ戻り
 * 次のターンの開始を知らせないため、`stepSeenAt`が`activityAt`を追い越していれば作業中とみなす。
 */
export function isSessionWorking(
  session: {
    state: string;
    activity?: string | null;
    activityAt?: string | null;
    stepSeenAt?: string | null;
  } | null,
): boolean {
  if (!session || session.state !== "ALIVE" || session.activity === "WAITING_INPUT") return false;
  if (session.activity === "WORKING") return true;
  if (!session.stepSeenAt) return false;
  return !session.activityAt || Date.parse(session.stepSeenAt) > Date.parse(session.activityAt);
}
