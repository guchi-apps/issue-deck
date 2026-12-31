import type { DispatchSessionActivity, ManualStepAutoStartStatus } from "@prisma/client";

import { CHECK_USER_LABEL, isManualStepIssue } from "@/lib/github/approval-labels";
import {
  collectPrerequisiteReferences,
  formatManualStepReference,
  resolveManualStepPrerequisites,
  summarizeManualStepPrerequisites,
} from "@/lib/manual-step-prerequisites";
import { SESSION_ACTIVITY_STALE_MS } from "@/lib/workflow-badge-activity";
import type { Issue, ManualStepAutomation } from "@/types/issue";
import type { IssuePullRequest } from "@/types/pull-request";

/**
 * 手作業Issueの自動起動（#6678）の判定。**DBにもGitHubにも触らない**（触る側は
 * `manual-step-auto-start-run.ts`）。
 *
 * 前提がそろった手作業Issueは、人が「起動」を押さなくてもセッションを起こす。起こしてよいのは、
 * 本番などに触る操作がフックで止まる（`manual-step-approval.ts`）からで、**起動そのものは
 * 承認の代わりにならない。**
 */

/** 1つのIssueで起動に失敗してよい回数 */
export const AUTO_START_MAX_ATTEMPTS = 3;
/** 起動に失敗してから、次に試すまでの間隔 */
export const AUTO_START_RETRY_MS = 5 * 60 * 1000;
/** 自動起動したセッションを同時に残してよい数。人の答えを待つものも含む */
export const AUTO_START_MAX_ALIVE_SESSIONS = 3;
/** 起動の成功から、セッションが報告されるまでの隙間 */
const LAUNCH_GAP_MS = 5 * 60 * 1000;
/** ターンを終えたセッションを「止まった」とみなすまでの猶予（裏の処理の完了で再開することがある） */
const RESPONDED_GRACE_MS = 5 * 60 * 1000;

const LOCAL_LABEL = "11.local";

export type AutoStartReadiness =
  /** 起動してよい */
  | { state: "ready" }
  /** 前提の完了を待っている、または自動起動の対象ではない */
  | { state: "waiting" }
  /** 前提の状態を確かめられない。`numbers`は同じリポジトリの、PRかもしれない番号 */
  | { state: "blocked"; message: string; numbers: number[] };

/**
 * 前提条件から、自動で起動してよいかを決める。
 *
 * 画面の「いま実行できる」（`manual-step-attention.ts`）は、状態の分からない前提を**待ちに数えない**。
 * 人が見て判断するからで、自動起動では逆に**起動しない側**へ倒す。
 */
export function resolveAutoStartReadiness(
  issue: Issue,
  issues: Issue[],
  pullRequests: IssuePullRequest[] = [],
): AutoStartReadiness {
  if (issue.state !== "open" || issue.repositoryArchived || !isManualStepIssue(issue.labels)) {
    return { state: "waiting" };
  }
  // 人の確認待ち・ほかの場所で対応中のものには割り込まない
  if (issue.labels.some((label) => label.name === CHECK_USER_LABEL || label.name === LOCAL_LABEL)) {
    return { state: "waiting" };
  }
  const prerequisites = resolveManualStepPrerequisites(
    collectPrerequisiteReferences(issue, issues),
    issues,
    pullRequests,
    issue.repositoryFullName,
  );
  const summary = summarizeManualStepPrerequisites(prerequisites, issue.repositoryFullName, { manualStep: true });
  if (summary.blocking.length > 0) return { state: "waiting" };

  const unknown = prerequisites.filter((prerequisite) => prerequisite.stage === "unknown");
  if (unknown.length === 0) return { state: "ready" };
  return {
    state: "blocked",
    message: `前提（${unknown
      .map((reference) => formatManualStepReference(reference, issue.repositoryFullName))
      .join("・")}）の状態を確かめられないため、自動では始めていません。`,
    numbers: unknown
      .filter((reference) => reference.repositoryFullName === issue.repositoryFullName)
      .map((reference) => reference.number),
  };
}

export type AutomationSession = {
  activity: DispatchSessionActivity | null;
  activityAt: Date | null;
  firstSeenAt: Date;
  lastReportedAt: Date;
};

/** いま手を動かしているか（同時に1件だけにする判定に使う）。答え待ち・ターンを終えたものは含まない */
export function isAutomationSessionWorking(
  session: AutomationSession,
  hasWaitingRequest: boolean,
  now: Date,
): boolean {
  if (hasWaitingRequest) return false;
  if (now.getTime() - session.lastReportedAt.getTime() > SESSION_ACTIVITY_STALE_MS) return false;
  return session.activity !== "WAITING_INPUT" && session.activity !== "RESPONDED";
}

/** 手作業Issue1件が、自動で進んでいるか・人の番か */
export function resolveManualStepAutomation(params: {
  now: Date;
  /** 動いているセッション。無ければ`null` */
  session: AutomationSession | null;
  /** 画面から答える待ち（質問・計画・コマンドの承認）があるか */
  hasWaitingRequest: boolean;
  /** 別のIssue・PRの完了を待っていて、そろえば自動で再開するか（`SessionDependencyWait`） */
  hasDependencyWait: boolean;
  /** 未完了の起動ジョブがあるか */
  hasActiveJob: boolean;
  record: { status: ManualStepAutoStartStatus; startedAt: Date | null; message: string | null } | null;
  /** 自動起動が働いているか（設定・起票者・対応ホスト・保留を含む） */
  autoStartAvailable: boolean;
  readiness: () => AutoStartReadiness;
}): ManualStepAutomation | null {
  const { now, session, record } = params;
  const attention = (note: string | null): ManualStepAutomation => ({ state: "attention", note });

  if (params.hasWaitingRequest) return attention("あなたの答えを待っています。");
  if (session) {
    if (isAutomationSessionWorking(session, false, now)) {
      // 起動直後の確認画面で止まっているセッションは、いつまで待っても進まない
      const stuck =
        session.activity === "NOT_STARTED" && now.getTime() - session.firstSeenAt.getTime() > LAUNCH_GAP_MS;
      return stuck ? attention("セッションが起動の途中で止まっています。") : { state: "running", note: null };
    }
    const paused =
      session.activity === "RESPONDED" &&
      (params.hasDependencyWait ||
        (session.activityAt !== null && now.getTime() - session.activityAt.getTime() < RESPONDED_GRACE_MS));
    return paused
      ? { state: "running", note: null }
      : attention("セッションが作業の途中で止まっています。");
  }
  if (params.hasActiveJob) return { state: "starting", note: null };
  if (params.hasDependencyWait) return { state: "running", note: null };

  if (record?.status === "STARTING" || record?.status === "STARTED") {
    const inGap = record.startedAt !== null && now.getTime() - record.startedAt.getTime() < LAUNCH_GAP_MS;
    return inGap ? { state: "starting", note: null } : attention("セッションが、完了しないまま終わっています。");
  }
  if (record?.status === "GAVE_UP" || record?.status === "BLOCKED") return attention(record.message);
  if (!params.autoStartAvailable) return null;
  if (record?.status === "PENDING" || params.readiness().state === "ready") {
    return { state: "starting", note: null };
  }
  return null;
}

/** 自動で進んでいて、人がすることが無い手作業か。件数・一覧・通知はこれで除く */
export function isManualStepAutomated(issue: Pick<Issue, "state" | "manualStepAutomation">): boolean {
  const state = issue.manualStepAutomation?.state;
  return issue.state === "open" && (state === "starting" || state === "running");
}
