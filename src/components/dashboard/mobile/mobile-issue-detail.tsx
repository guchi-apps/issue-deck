"use client";

import { useEffect, useMemo, useRef, useState } from "react";

import {
  ArrowLeft,
  ArrowRightLeft,
  ExternalLink,
  FilePlus2,
  Loader2,
  Clock,
  Link2,
  MoreHorizontal,
  Pencil,
  RotateCcw,
  TerminalSquare,
  Trash2,
  XCircle,
} from "lucide-react";

import { DelayedLoadingNote } from "@/components/loading-screen";
import { ApiErrorMessage } from "@/components/dashboard/api-error-message";
import { ArtifactPreviewProvider } from "@/components/dashboard/artifact-preview";
import { BodyCleanupButton } from "@/components/dashboard/body-cleanup-button";
import { CommentThread } from "@/components/dashboard/comment-thread";
import { CheckContextCard } from "@/components/dashboard/check-flow/check-context-card";
import { CheckFlowPullRequest } from "@/components/dashboard/check-flow/check-flow-pull-request";
import {
  CHECK_FLOW_KIND_EFFECT,
  CHECK_FLOW_KIND_LABEL,
  resolveCheckFlowIssueKind,
} from "@/components/dashboard/check-flow/check-flow-issue-summary";
import { FlowActions } from "@/components/dashboard/check-flow/flow-actions";
import { SessionStallPanel } from "@/components/dashboard/session-stall-panel";
import { resolveLeftoverViewReason } from "@/lib/verification-only-issue";
import { pickFallbackComment, resolveCheckContext } from "@/lib/check-flow/context";
import { buildPullRequestId } from "@/lib/github-reference";
import { selectSecretInputRequests, summarizeSecretRequests } from "@/lib/dispatch/secret-input";
import { CloseIssueDialog } from "@/components/dashboard/close-issue-dialog";
import { DeleteIssueDialog } from "@/components/dashboard/delete-issue-dialog";
import { CommandApprovalPanel } from "@/components/dashboard/command-approval-panel";
import { CommandPlanBands } from "@/components/dashboard/command-plan-band";
import { findCommandApprovalsForIssue } from "@/lib/dispatch/command-approval";
import { IssueArtifactPanel } from "@/components/dashboard/issue-artifact-panel";
import {
  DetailLoadingCard,
  resolveDetailLoading,
} from "@/components/dashboard/detail-loading-placeholders";
import { IssueAgentBadge } from "@/components/dashboard/issue-agent-badge";
import {
  IssueDetailLayout,
  IssuePullRequestsSection,
  IssueSubIssuesSection,
} from "@/components/dashboard/issue-detail-layout";
import { areIssueMergeChecksRunning } from "@/lib/check-user-attention";
import {
  isAttentionCoveredByCheckUserBadge,
  resolveIssueLaunchProgress,
  resolveIssueDetailAttentionFromState,
} from "@/lib/issue-attention-state";
import { buildDashboardUrl } from "@/lib/share-card";
import { IssueAttentionLine } from "@/components/dashboard/issue-attention-line";
import { IssueStatusCard } from "@/components/dashboard/issue-status-card";
import { isPlanReviewPending, resolvePendingPlanReview } from "@/lib/github/plan-review";
import { PlanReviewFindings } from "@/components/dashboard/plan-review-findings";
import { PlanApprovalPanel } from "@/components/dashboard/plan-approval-panel";
import { QuestionAnswerPanel } from "@/components/dashboard/question-answer-panel";
import { SecretInputLink } from "@/components/dashboard/secret-input-link";
import { IssueSummaryDialog } from "@/components/dashboard/issue-summary-dialog";
import { IssueBodyPending } from "@/components/dashboard/issue-body-pending";
import { MarkdownBody } from "@/components/dashboard/markdown-body";
import { MobileIssuePropertiesSection } from "@/components/dashboard/mobile/mobile-issue-properties-section";
import { MobileIssueSummaryCard } from "@/components/dashboard/mobile/mobile-issue-summary-card";
import { getRepoIssueSuggestions, MentionTextarea } from "@/components/dashboard/mention-textarea";
import {
  moveDestinationRepositories,
  MoveIssueDialog,
} from "@/components/dashboard/move-issue-dialog";
import { NightlyRunNotice } from "@/components/dashboard/nightly-run-marks";
import { StartImplementationDialog } from "@/components/dashboard/start-implementation-dialog";
import { StartSplitTrigger } from "@/components/dashboard/start-split-trigger";
import { StartLocalSessionButton } from "@/components/dashboard/start-local-session-button";
import { useScrollToTop } from "@/hooks/use-scroll-to-top";
import { useCodeReviewRun } from "@/hooks/use-code-review-run";
import { useDispatchState } from "@/hooks/use-dispatch-state";
import {
  findBlockingSession,
  findDispatchJobForIssue,
  findPlanReviewJobForIssue,
  isActiveDispatchJobStatus,
  isIssueExecutionPending,
  isLaunchAwaitingSessionReport,
  isPlanReviewAttentionHeld,
  resolveDefaultDispatchHost,
} from "@/lib/dispatch/dispatch-job";
import { formatDispatchHostName } from "@/lib/dispatch/host-label";
import {
  LocalSessionApprovalNotice,
  LocalSessionCommentNotice,
  LocalSessionWaitingInputNotice,
} from "@/components/dashboard/local-session-notice";
import { IssueOrderSection } from "@/components/dashboard/issue-order-section";
import { IssueWorkSummary } from "@/components/dashboard/issue-work-summary";
import { CodeReviewPanel } from "@/components/dashboard/code-review-panel";
import { ManualStepPanel } from "@/components/dashboard/manual-step-panel";
import {
  isIssueExecutionStarted,
  resolveIssueExecutionTarget,
} from "@/lib/dispatch/issue-execution-target";
import {
  describeSessionPermission,
  findSessionForIssue,
  isSessionWaitingInput,
  resolveIssueImplementationAgent,
  summarizeIssueSession,
} from "@/lib/dispatch/issue-session";
import { SnoozeMenu } from "@/components/dashboard/snooze-menu";
import { SnoozedItemNotice } from "@/components/dashboard/snoozed-item-notice";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useIssueCommentMutations } from "@/hooks/use-issue-comment-mutations";
import {
  approveCommentBody,
  canCompleteManualStep,
  checkUserReason,
  dismissCheckUserCommentBody,
  isApprovalPending,
  isMergeApprovalPending,
  labelsAfterApproval,
  labelsAfterCheckUserDismissal,
  labelsAfterRejection,
  rejectCommentBody,
  withoutCheckUserLabels,
  requestContinuationCommentBody,
  withRollbackFailureNotice,
  withRollbackNotice,
} from "@/lib/github/approval-labels";
import {
  isCheckUserNoticeShownInStatus,
  resolveCheckUserGuidance,
} from "@/lib/github/check-user-guidance";
import { isPlanningPhaseSkipped } from "@/lib/github/planning-phase";
import {
  canCloseAskRepoQuestion,
  isQaAnswerPending,
  resolveComposerPrimaryAction,
} from "@/lib/github/ask-claude";
import {
  buildCodeReviewFindingIssueIndex,
  findLatestCodeReviewReport,
  isCodeReviewIssue,
  type CodeReviewFinding,
} from "@/lib/github/code-review";
import {
  canStartImplementation,
} from "@/lib/github/start-implementation";
import { canCreateFollowupFromComment } from "@/lib/github/workflow-status";
import {
  selectVisiblePullRequestLinks,
  summarizeIssuePullRequestStates,
} from "@/lib/issue-pull-requests";
import { checkUserTargetProps, focusCheckUserTarget } from "@/lib/check-user-focus";
import type { ClaudeLocalModelSetting, CodexModelSetting, DefaultDispatchAgent } from "@/lib/app-settings";
import { findPlanRequestForIssue } from "@/lib/dispatch/session-plan-request";
import { findQuestionPremise } from "@/lib/dispatch/question-premise";
import { findManualStepForQuestion } from "@/lib/manual-step-question";
import { isUserManualStepTurn } from "@/lib/manual-step-turn";
import { findQuestionRequestForIssue } from "@/lib/dispatch/session-question-request";
import { resolveProgressStatus } from "@/lib/issue-progress";
import {
  findScheduledRunQueuedMark,
  type ScheduledRunQueuedMap,
} from "@/lib/nightly-run";
import {
  hasAttentionPullRequest,
  isPullRequestWaitingStatus,
  resolveIssuePullRequestProgress,
  resolvePullRequestStop,
  toIssuePullRequestProgressSource,
} from "@/lib/issue-pull-request-progress";
import { detectInfraConfigTargets, type InfraConfigTarget } from "@/lib/infra-config-repos";
import { resolveMergeCheckReasons } from "@/lib/merge-check-reasons";
import { summarizeSubIssueProgress } from "@/lib/sub-issue-progress";
import { useIssueCommentSummaries } from "@/hooks/use-issue-comment-summaries";
import { useIssueArtifacts } from "@/hooks/use-issue-artifacts";
import { useIssueComments } from "@/hooks/use-issue-comments";
import { useNow } from "@/hooks/use-now";
import { useReferenceNavigation } from "@/hooks/use-reference-navigation";
import {
  findActiveIssueSnooze,
  type SnoozeMap,
  type SnoozeTarget,
} from "@/lib/snooze";
import { useIssueMutations } from "@/hooks/use-issue-mutations";
import { ParentRunChildBadge, ParentRunSection } from "@/components/dashboard/parent-run-section";
import { useIssueSubIssues } from "@/hooks/use-issue-sub-issues";
import { useIssueTaskList } from "@/hooks/use-issue-task-list";
import { resolveWorkStatus } from "@/lib/issue-work-summary";
import { useManualStepPrerequisites } from "@/hooks/use-manual-step-prerequisites";
import { useIssueWorkflowRun } from "@/hooks/use-issue-workflow-run";
import { useIssuePullRequests } from "@/hooks/use-issue-pull-requests";
import { usePullRequestLinks } from "@/hooks/use-pull-request-link";
import { useSwipeBack } from "@/hooks/use-swipe-back";
import type { Issue } from "@/types/issue";
import type { ConnectedRepository } from "@/types/repository";

type MobileIssueDetailProps = {
  issue: Issue;
  issues: Issue[];
  repositories: ConnectedRepository[];
  /** ログイン中ユーザーのlogin名。コメント欄で自分のコメントを右寄せ表示するために使う */
  currentUserLogin: string | null;
  onBack: () => void;
  onEdit: (issue: Issue) => void;
  onIssueUpdated: (issue: Issue) => void;
  /** 「Issueを移動」の成功後。移動でIDが変わるため、`onIssueUpdated`ではなく移動元・移動先を両方渡す（#3145） */
  onIssueMoved: (source: Issue, moved: Issue) => void;
  onIssueDeleted: (issue: Issue) => void;
  onCreateFollowupIssue: (issue: Issue) => void;
  /**
   * 手作業の中の実機ファイル変更を、管理リポジトリ（`guchi-apps/vps`・`guchi-apps/subpc`）の
   * Issueとして切り出す（#2021）
   */
  onCreateConfigIssue: (issue: Issue, target: InfraConfigTarget) => void;
  /** コードレビューの指摘（#698）を、対象リポジトリのIssueとして起票する下書きを開く */
  onCreateCodeReviewFindingIssue: (issue: Issue, finding: CodeReviewFinding) => void;
  /** 未起票の指摘をまとめて選び、一括で起票する確認ダイアログを開く（#2859） */
  onBulkCreateCodeReviewFindingIssues: (issue: Issue, findings: CodeReviewFinding[]) => void;
  /** 同じリポジトリのコードレビュー（#698）をもう一度実行するダイアログを開く */
  onStartCodeReview: (repositoryFullName: string) => void;
  onSelectRepository: (repositoryFullName: string) => void;
  /**
   * 「いまは実施しない」（#2398）。PCの詳細・一覧の行と同じ引き当て表・同じ操作を受け取る。
   * 渡さない場合はメニュー項目も保留中の帯も出さない。
   */
  snoozes?: SnoozeMap;
  onSnooze?: (target: SnoozeTarget, until: string | null) => void;
  onUnsnooze?: (target: SnoozeTarget) => void;
  /**
   * 予約実行に積まれているIssueの引き当て表（#2866）。PCの詳細・一覧の行と同じ表で、
   * こちらは全幅の開始ボタンの上に出す注釈に使う。
   */
  nightlyRunQueued?: ScheduledRunQueuedMap;
  /** 「予約実行」画面へ移る。省略すると注釈にその導線を出さない */
  onOpenNightlyRun?: () => void;
  /** 積んだ予定を取り消す（`useNightlyRun`の`cancel`）。省略すると取り消しの導線を出さない */
  onCancelNightlyRun?: (entryId: string) => void;
  /** 「実装を開始」で次の5時間枠へ積めたときに呼ぶ（`useNightlyRun`の`refresh`）。#2866 */
  onNightlyRunQueued?: () => void;
  /** 手作業アシスタント（#1826）をこのIssueから開く */
  /**
   * アプリ設定「サブPC（Claude）：計画・実装」の現在値（#2776・#3106）。「実装を開始」ダイアログの
   * モデル欄で最初から選ぶモデル（「おまかせ」なら開いた直後に判定する）として、
   * `StartImplementationDialog`へ渡す。
   */
  claudeLocalModel: ClaudeLocalModelSetting;
  codexModel: CodexModelSetting;
  defaultDispatchAgent?: DefaultDispatchAgent;
  dispatchFailoverEnabled?: boolean;
  dispatchFailoverThresholdPercent?: number;
  /** 全画面の確認待ち（#6677）の中身として、確認に要る部分だけを描く */
  checkFlow?: boolean;
  /** 渡すと、確認待ちの間は各枠の代わりに小さな枠と「開いて確認する」を出す（#6677） */
  onOpenCheckFlow?: () => void;
};

export function MobileIssueDetail({
  issue,
  issues,
  repositories,
  currentUserLogin,
  onBack,
  onEdit,
  onIssueUpdated,
  onIssueMoved,
  onIssueDeleted,
  onCreateFollowupIssue,
  onCreateConfigIssue,
  onCreateCodeReviewFindingIssue,
  onBulkCreateCodeReviewFindingIssues,
  onStartCodeReview,
  onSelectRepository,
  snoozes,
  onSnooze,
  onUnsnooze,
  nightlyRunQueued,
  onOpenNightlyRun,
  onCancelNightlyRun,
  onNightlyRunQueued,
  claudeLocalModel,
  codexModel,
  defaultDispatchAgent = "claude",
  dispatchFailoverEnabled = true,
  dispatchFailoverThresholdPercent = 90,
  checkFlow = false,
  onOpenCheckFlow,
}: MobileIssueDetailProps) {
  // 保留の期限判定に使う現在時刻（#2398）。PCの詳細と同じく、早期returnより前で呼ぶ
  const snoozeNow = useNow();
  const {
    comments,
    isLoading,
    error,
    isStale: isCommentsStale,
    setComments,
    refresh: refreshComments,
  } = useIssueComments(issue);
  const { relations: subIssueRelations, isLoading: isSubIssuesLoading } = useIssueSubIssues(issue);
  // 親の実行状況は自分で取得するパネルから受け取る。関連情報の読み込み表示にまとめる（#5846）
  const [isParentRunLoading, setIsParentRunLoading] = useState(false);
  // セッションが公開したアーティファクト（#2154）。PC版（`issue-detail.tsx`）と同じ扱い
  const {
    artifacts,
    isLoaded: isArtifactsLoaded,
    isFailed: isArtifactsFailed,
    reload: reloadArtifacts,
  } = useIssueArtifacts(issue);
  const taskList = useIssueTaskList(issue, onIssueUpdated);
  // 手作業Issueが待っている相手の状況（#1705）。PCの詳細と同じフック・同じ部品を使う
  const manualStepPrerequisites = useManualStepPrerequisites(issue, issues);
  // 実機のファイル変更の切り出し先（#2021）。PCの詳細と同じ判定を使う
  const infraConfigTargets = useMemo(
    () => (issue && canCompleteManualStep(issue) ? detectInfraConfigTargets(issue.body) : []),
    [issue],
  );
  const hasSubIssueRelations =
    subIssueRelations.parent !== null || subIssueRelations.children.length > 0;
  const commentSummary = useIssueCommentSummaries(issue);
  const {
    run: workflowRun,
    runId: workflowRunId,
    commentId: workflowRunCommentId,
  } = useIssueWorkflowRun(issue, comments);
  const {
    updateIssue,
    deleteIssue,
    isSubmitting,
    error: deleteError,
    setError: setDeleteError,
  } = useIssueMutations();
  const [isDeleteDialogOpen, setIsDeleteDialogOpen] = useState(false);
  const [isCloseDialogOpen, setIsCloseDialogOpen] = useState(false);
  // 「実装を開始」分割ボタン（#5569）。▼で選んだ実行先を選択済みにしてダイアログを開く
  const [isStartDialogOpen, setIsStartDialogOpen] = useState(false);
  const [startPresetHost, setStartPresetHost] = useState<string | null>(null);
  const [isMoveDialogOpen, setIsMoveDialogOpen] = useState(false);
  const [isSummaryDialogOpen, setIsSummaryDialogOpen] = useState(false);
  // 保留を選んだ時点で操作メニューも閉じる（#2458）。「いまは実施しない」はメニューを
  // 開いたまま選択肢を出すため、開閉をここで持たないと選び終えても開きっぱなしになる
  const [isMoreMenuOpen, setIsMoreMenuOpen] = useState(false);
  const [isLinkCopied, setIsLinkCopied] = useState(false);
  const canMove = moveDestinationRepositories(repositories, issue.repositoryFullName).length > 0;
  // 「いまは実施しない」（#2398）。判定はPCの詳細・一覧と同じ`findActiveIssueSnooze`
  const snoozeTarget: SnoozeTarget | null = snoozes
    ? { kind: "issue", repositoryFullName: issue.repositoryFullName, number: issue.number }
    : null;
  const activeSnooze = snoozes
    ? findActiveIssueSnooze(snoozes, issue, snoozeNow)
    : null;
  // **▶ごと無効化しない**（#1262）。実行先の選択がダイアログの中にあるため、押せないと
  // サブPCでの起動まで塞がる。理由はダイアログへ渡してActionsの選択肢だけを落とす
  // ディスパッチ状態はこの画面で1回だけ取得し、起動ボタン・実行先の表示へ配る（#1262）
  const dispatch = useDispatchState(true);
  // コードレビューIssue（#698）の実行の状態（#4116）。一覧のバッジと同じ関数で決める
  const codeReviewRun = useCodeReviewRun(issue, comments, dispatch);
  // 計画が出し直されたら取り直す（#3493）。作成を依頼した後の計画では公開済みになっているため
  const planRequestId = (issue
    ? findPlanRequestForIssue(dispatch.planRequests ?? [], issue.repositoryFullName, issue.number)
    : undefined
  )?.id;
  useEffect(() => {
    if (planRequestId) reloadArtifacts();
  }, [planRequestId, reloadArtifacts]);
  const dispatchJob = findDispatchJobForIssue(
    dispatch.jobs,
    issue.repositoryFullName,
    issue.number,
  );
  // 起動済み（セッション生存中）のIssueは積ませない（#1311）。判定はAPI側
  // （`enqueueDispatchJob`）と同じものを使う
  const blockingSession = findBlockingSession({
    sessions: dispatch.sessions,
    hosts: dispatch.hosts,
    repositoryFullName: issue.repositoryFullName,
    issueNumber: issue.number,
  });
  const defaultDispatchHost = resolveDefaultDispatchHost({
    hosts: dispatch.hosts,
    repositoryFullName: issue.repositoryFullName,
    hasActiveJob: dispatchJob !== null && isActiveDispatchJobStatus(dispatchJob.status),
    blockingSession,
  });
  // もう走り始めているIssueでは開始の導線を出さない（#1667）。積んだ直後は進捗がまだ
  // `Ready`のままで、既定の実行先だけがGitHub Actionsへ移るため、「順番待ち」の真下に
  // 押せる「GitHub Actionsで開始」が全幅で残っていた。
  // **GitHub Actionsの実行中も同じく出さない**（#2032。PCの詳細と同じ判定）
  // 起動直後でセッションの報告がまだ届いていない間も「実行中」として扱う（#5656）。ジョブは
  // 「起動しました」で終わり、セッションは次の報告まで見えないため、その間「DeskMiniで開始」が
  // 出し直されて起動していないように見えていた（押せば二重に起動する）
  const awaitingSessionReport = isLaunchAwaitingSessionReport({
    job: dispatchJob,
    sessions: dispatch.sessions,
    now: new Date(),
  });
  const executionPending = isIssueExecutionPending({
    job: dispatchJob,
    blockingSession,
    awaitingSessionReport,
    actionsRun: workflowRun,
  });
  // 主導線（全幅の「実装を開始」）は`11.local`でも引っ込める（#1815）。ジョブ・セッションが
  // 画面へ届くまでの間、押す前とまったく同じボタンが残り、効かなかったように見えていた
  const executionStarted = isIssueExecutionStarted({
    job: dispatchJob,
    blockingSession,
    awaitingSessionReport,
    labels: issue.labels,
  });
  // 開始の主導線を出すか。`StartLocalSessionButton`の起動ボタンは、これが出ていないときだけ出す
  // （#1349。両方出すと「サブPCで開始」が2つ並ぶ）
  const showStartDialog = canStartImplementation(issue) && !executionStarted;
  // ホストの一覧が届くまでは実行先を名乗らない（#1666）。空の一覧のまま名乗ると
  // 「GitHub Actionsで開始」と出した直後に「サブPCで開始」へ書き変わる
  const startLabel = !dispatch.isLoaded
    ? "実装を開始"
    : defaultDispatchHost
      ? `${formatDispatchHostName(defaultDispatchHost)}で開始`
      : "GitHub Actionsで開始";
  // 起動したセッションの様子（#1264）。ジョブの状態表示は「tmuxが立った」までで終わっている
  const issueSession = findSessionForIssue(
    dispatch.sessions,
    issue.repositoryFullName,
    issue.number,
  );
  // 計画への返事待ち（#2061）。**PCの詳細と同じものを同じ位置（セッション表示の下）に出す**——
  // 承認・修正の出口が片方の画面にしか無いと、スマホから見たときに従来どおり
  // 「Remote Controlから答えてください」しか出ない
  // **テストの差し込みや古い応答では欠けうる**ので、無ければ「待っているものは無い」として読む
  // セッションが入力待ちのままなら、返事待ちが畳まれたあとも「端末に承認プロンプトが残っている」案内を
  // 出し続ける（#3711）
  const planRequest = findPlanRequestForIssue(
    dispatch.planRequests ?? [],
    issue.repositoryFullName,
    issue.number,
    new Date(),
    { sessionWaitingInput: isSessionWaitingInput(issueSession) },
  );
  // 計画承認待ちの間だけ（#2926）。アーティファクトの初期表示位置の出し分けに使う
  // （PCの詳細と同じ判定）
  const planDecisionPending = planRequest?.status === "WAITING";
  // 計画レビュー（G1）が作成中かどうか（#3565。PCの詳細と同じ判定）。モバイルには
  // `PlanReviewButton`が無いため、承認パネルへ渡すだけでよい
  const planReviewJob = findPlanReviewJobForIssue(
    dispatch.jobs,
    issue.repositoryFullName,
    issue.number,
  );
  // 計画レビュー待ちのあいだは確認待ち（橙）を出さない（#4304。PCの詳細と同じ判定）
  const planReviewCreating = isPlanReviewAttentionHeld({
    job: planReviewJob,
    now: new Date(),
    isLoaded: dispatch.isLoaded,
    isPlanReason: checkUserReason(issue.labels) === "plan",
  });
  // PC版と同じく、計画を出し直した時とレビューの投稿時にコメントを取り直す（#3936）。
  // 古いレビューが手元にあると、下の定期再取得だけでは新しいレビューを拾えない。
  useEffect(() => {
    if (planRequest?.id || planReviewJob?.reviewPostedAt) refreshComments();
  }, [planRequest?.id, planReviewJob?.reviewPostedAt, refreshComments]);
  // 未反映の計画レビュー（#3554。PCの詳細と同じ）
  const pendingPlanReview = resolvePendingPlanReview(comments);
  // 取得が終わるまで「出るはずの欄」の枠を出す（#5471）。該当なしと分かれば消える
  const detailLoading = resolveDetailLoading({
    labels: issue.labels,
    dispatchLoaded: dispatch.isLoaded,
    planRequestPresent: Boolean(planRequest),
    artifactsLoaded: isArtifactsLoaded,
    commentsLoading: isLoading,
    planReviewPresent: Boolean(pendingPlanReview),
  });
  // 計画レビューは計画の投稿から3〜6分で届く。開いたままでも「反映」ボタンが出るよう、
  // 承認待ちでレビュー未着のあいだだけ1分おきにコメントを取り直す（#3521）
  const awaitingPlanReview = planDecisionPending && !isPlanReviewPending(comments);
  useEffect(() => {
    if (!awaitingPlanReview) return;
    const timer = setInterval(refreshComments, 60_000);
    return () => clearInterval(timer);
  }, [awaitingPlanReview, refreshComments]);
  // 質問への回答待ち（#2189）。計画の返事待ちと同じ扱いで、**待っている間、端末には
  // 選択フォームが出ていない**ので、ここが唯一の答える場所になる
  const questionRequest = findQuestionRequestForIssue(
    dispatch.questionRequests ?? [],
    issue.repositoryFullName,
    issue.number,
  );
  const questionAnswerPending = questionRequest?.status === "WAITING";
  // 手作業セッションが実行してよいか聞いているコマンド（#6678）
  const commandApprovals = findCommandApprovalsForIssue(
    dispatch.commandApprovals ?? [],
    issue.repositoryFullName,
    issue.number,
  );
  /** 質問・コマンドの承認のどちらかが、画面での答えを待っている */
  const answerPending = questionAnswerPending || commandApprovals.length > 0;
  // 質問の前提として見せるコメント（#2742）。「上記の計画で〜」の“上記”はコメント欄の
  // ずっと下にあり、選択肢を見ながら読み返せない。取得済みのコメントから直前のエージェントの
  // 発言を選んでパネルへ渡す（選び方は`findQuestionPremise`）
  const questionPremise = questionRequest
    ? findQuestionPremise(comments, questionRequest.context)
    : null;
  // 質問が指している手作業の手順（#2820）。代行できない手順で「実施されましたか？」と
  // 聞かれたとき、答えるのに必要な「何をどこで実行するのか」は本文の中にしか無かった
  const questionManualStep = questionRequest
    ? findManualStepForQuestion({
        labels: issue.labels,
        body: issue.body,
        questions: questionRequest.questions,
      })
    : null;
  // 走っているセッションが入力待ちのときは、承認・修正ボタンを出さずRemote Controlへ寄せる（#1417）。
  // 入力待ちでは`00.check-user`が自動で付き、人が答えた時点で自動で外れる（`session-notify.sh`）
  const sessionWaitingInput = isSessionWaitingInput(issueSession);
  // 生きているセッションかどうか（#1903。PCのIssue詳細と同じ）
  const sessionAlive = issueSession?.state === "ALIVE";
  // セッションの一覧が届くまでは、確認待ちの案内も承認欄も形を決めない（#1810。#1666と同じ理由）。
  // 取得前の`sessions`は`[]`なので`sessionWaitingInput`は必ずfalseになり、承認欄へ送る案内を
  // 出してからRemote Controlの案内へ書き換わっていた
  const sessionStatePending = !dispatch.isLoaded;
  const executionTarget = resolveIssueExecutionTarget({
    repositoryFullName: issue.repositoryFullName,
    issueNumber: issue.number,
    labels: issue.labels,
    jobs: dispatch.jobs,
    sessions: dispatch.sessions,
  });
  // 予約実行に積まれているか（#2866）。判定はPCの詳細・一覧の行と同じ引き当て表
  const nightlyRunMark = findScheduledRunQueuedMark(nightlyRunQueued, issue.id);
  const {
    createComment,
    updateComment,
    deleteComment,
    isSubmitting: isCommentSubmitting,
    error: commentMutationError,
    setError: setCommentMutationError,
  } = useIssueCommentMutations();
  const { openRemoteSessions } = useReferenceNavigation();
  const [newCommentBody, setNewCommentBody] = useState("");
  // 計画レビューカードの「追加で修正したいこと」の下書き。承認欄の承認へ同梱する（#3852）
  const [planReviewAdditional, setPlanReviewAdditional] = useState("");
  const [isImageUploading, setIsImageUploading] = useState(false);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const scrollToTop = useScrollToTop(scrollContainerRef, issue.id);
  const issueSuggestions = useMemo(
    () => getRepoIssueSuggestions(issues, issue.repositoryFullName),
    [issues, issue.repositoryFullName],
  );
  const qaAnswerPending = isQaAnswerPending(comments);
  // 進捗ステッパーの計画フェーズをスキップ表示にするか（#2069）。コメントを持っている
  // この層でだけ判定できる
  const planningSkipped = isPlanningPhaseSkipped(issue, comments, isLoading);
  const { links: pullRequestLinks, isLoading: isPullRequestLinksLoading } = usePullRequestLinks(issue.repositoryFullName, issue.number, comments);
  const {
    pullRequests,
    isLoadingDetails: isPullRequestsChecking,
    loadFailed: isPullRequestsFailed,
  } = useIssuePullRequests(
    issue.repositoryFullName,
    issue.number,
    pullRequestLinks,
    // PCの詳細と同じ条件（#2816）。PRを待っている段のあいだは取り直しを続け、CIと
    // Claudeのレビューの進み具合が開いた時点で固まらないようにする
    isMergeApprovalPending(issue, comments) || isPullRequestWaitingStatus(resolveProgressStatus(issue)),
    isLoading || isPullRequestLinksLoading,
  );
  // CI・自動マージの判定中は、確認待ちの色・案内を出さない（#6398）。ラベルの操作は`issue`のまま
  const mergeChecksRunning = areIssueMergeChecksRunning(issue.labels, pullRequests);
  const stateLabels = mergeChecksRunning ? withoutCheckUserLabels(issue.labels) : issue.labels;
  const mergeApprovalPending = !mergeChecksRunning && isMergeApprovalPending(issue, comments);
  // 手作業が「あなたの作業」か（#6734）。一覧の札・全画面の札と同じ判定
  const manualStepTurn = isUserManualStepTurn({
    issue,
    blocked: (manualStepPrerequisites.summary?.blocking.length ?? 0) > 0,
    sessionAlive,
    launching:
      resolveIssueLaunchProgress({
        jobs: dispatch.jobs,
        sessions: dispatch.sessions,
        concurrency: dispatch.concurrency,
        repositoryFullName: issue.repositoryFullName,
        issueNumber: issue.number,
        now: new Date(),
      }) !== null,
  });
  // 現在状態と次の操作（#4425）。一覧の行・PC詳細と同じ`resolveIssueAttention`の結果
  const attention = resolveIssueDetailAttentionFromState({
    issue,
    session: issueSession,
    dependencyWaits: dispatch.dependencyWaits,
    planDecisionPending,
    questionAnswerPending,
    commandApprovalPending: commandApprovals.length > 0,
    mergeApprovalPending,
    planReviewCreating,
    stateLoaded: dispatch.isLoaded,
    reserved: nightlyRunMark !== null,
    manualStepTurn,
    dispatch,
  });
  // 自動マージされなかった理由（#1631）。対応PR一覧とコメント欄のマージ待ちカードへ同じ値を渡す
  const mergeCheckReasons = resolveMergeCheckReasons(comments);
  // 質問Issueをワンボタンで終える導線の表示条件（#1770）。⋯メニューとコメント欄の下の
  // 2か所で同じ値を使い、片方だけ出る状態を作らない
  const canCloseQuestion = canCloseAskRepoQuestion(issue, comments);
  // 操作列の主ボタン（#2345）。PC版（`issue-detail.tsx`）と同じ判定を共有する
  const composerPrimaryAction = resolveComposerPrimaryAction(
    issue,
    comments,
    newCommentBody.trim().length > 0,
  );
  // コードレビューIssue（#698）の結果。PC版（`issue-detail.tsx`）と同じ扱い
  const codeReview = isCodeReviewIssue(issue)
    ? {
        report: findLatestCodeReviewReport(comments),
        // 同じ指摘を2回起票しないための照合（#698）。**同じリポジトリの同じタイトル**だけを見る
        // （レビューを回し直すと同じ指摘が返るため、無いと同じIssueが何件も立つ）
        createdFindingIssues: buildCodeReviewFindingIssueIndex(issues, issue.repositoryFullName),
      }
    : null;
  // 「developへマージ」段の内訳（#2816）。PCの詳細と同じく、取得済みの対応PRから導くだけ
  const pullRequestProgress = isPullRequestWaitingStatus(resolveProgressStatus(issue))
    ? resolveIssuePullRequestProgress(pullRequests.map(toIssuePullRequestProgressSource))
    : null;
  // 対応PRがまだ分からない間は、内訳の代わりに確認中・取得失敗を出す（#6701）
  const pullRequestFetchState = isPullRequestsChecking
    ? "checking"
    : isPullRequestsFailed
      ? "failed"
      : null;
  // 止まっているPR（CI失敗など）。停止パネルの見出しを原因入りにする（#3144）
  const pullRequestStop = isPullRequestWaitingStatus(resolveProgressStatus(issue))
    ? resolvePullRequestStop(pullRequests.map(toIssuePullRequestProgressSource))
    : null;
  const swipeBackHandlers = useSwipeBack(onBack);
  // 対応PRのセクションは、一覧が実際に描く行が1件以上あるときだけ出す（#1577）。
  // 判定を`IssuePullRequestList`と共有しないと、行が無いのに空の枠だけが残る
  const visiblePullRequestLinks = selectVisiblePullRequestLinks(pullRequestLinks, pullRequests);
  const pullRequestSummary = summarizeIssuePullRequestStates(
    pullRequests,
    visiblePullRequestLinks.length,
  );
  // 対応PRの中にCI失敗・コンフリクト・レビュー失敗で止まっているものが1件でもあれば、
  // セクションを開いて赤く強調する（#3317）
  const hasFailingPullRequest = hasAttentionPullRequest(
    pullRequests.map(toIssuePullRequestProgressSource),
  );
  const subIssueSummary = summarizeSubIssueProgress(subIssueRelations.children);
  // 確認待ちのときに、次にどこの何を押せばよいかを上部から案内する（#1663）。PCの詳細と同じ
  const checkUserGuidance = resolveCheckUserGuidance({
    reason: checkUserReason(stateLabels),
    placement: "status",
    sessionWaitingInput,
    // ローカルが担当しているIssueでは「内容がエージェントへ渡ります」と案内しない（#1903）
    localSession: !executionTarget.expectsActionsRun,
    sessionAlive,
    remoteControlUrl: issueSession ? summarizeIssueSession(issueSession).remoteControlUrl : null,
    hasPullRequestSection: visiblePullRequestLinks.length > 0,
    // 計画への返事を画面から送れる間は、行き先をRemote Controlではなく計画パネルにする（#2061）
    planDecisionPending: planRequest?.status === "WAITING",
    questionAnswerPending,
    commandApprovalPending: commandApprovals.length > 0,
    commandPlanPending: (commandApprovals[0]?.planItems.length ?? 0) > 0,
    sessionStatePending,
    implementationAgent: issueSession ? resolveIssueImplementationAgent(issueSession) : undefined,
    pullRequestStop,
  });
  // タイトル欄の確認待ちバッジと同じことを言う帯は出さない（#6021）
  const attentionCovered =
    attention !== null &&
    isAttentionCoveredByCheckUserBadge({
      attention,
      badgeReason: planReviewCreating ? null : checkUserReason(stateLabels),
      noticeShown: isCheckUserNoticeShownInStatus(checkUserGuidance),
    });

  async function handleAssigneeChange(login: string | null) {
    const updated = await updateIssue({
      repositoryFullName: issue.repositoryFullName,
      number: issue.number,
      assignee: login,
    });
    if (updated) onIssueUpdated(updated);
  }

  /** 回答を確認した質問Issueを完了で閉じる。理由を選ぶクローズは`CloseIssueDialog`が行う */
  async function handleCloseQuestion() {
    const updated = await updateIssue({
      repositoryFullName: issue.repositoryFullName,
      number: issue.number,
      state: "closed",
      stateReason: "completed",
    });
    if (updated) onIssueUpdated(updated);
  }

  async function handleReopen() {
    const updated = await updateIssue({
      repositoryFullName: issue.repositoryFullName,
      number: issue.number,
      state: "open",
    });
    if (updated) onIssueUpdated(updated);
  }

  async function handleDelete() {
    const ok = await deleteIssue({
      repositoryFullName: issue.repositoryFullName,
      number: issue.number,
    });
    if (ok) {
      setIsDeleteDialogOpen(false);
      onIssueDeleted(issue);
      onBack();
    }
  }

  /** コメントを1件投稿し、一覧と件数へ反映する（PCのIssue詳細と同じ扱い） */
  async function postComment(body: string): Promise<boolean> {
    const [owner, repo] = issue.repositoryFullName.split("/");
    const created = await createComment({ owner, repo, number: issue.number, body });
    if (!created) return false;
    setComments((prev) => [...prev, created]);
    onIssueUpdated({ ...issue, commentCount: issue.commentCount + 1 });
    return true;
  }

  async function handleCreateComment() {
    if (!newCommentBody.trim()) return;
    if (await postComment(newCommentBody)) setNewCommentBody("");
  }

  /** 「リモートセッションで聞く」（#5047。PCのIssue詳細と同じ） */
  function handleOpenRemoteSession() {
    openRemoteSessions(issue.repositoryFullName);
  }

  /** ローカルセッション担当中の承認欄から押せる3つ（#1903。PCのIssue詳細と同じ） */
  async function handleApprovalComment(body: string) {
    await postComment(body);
  }

  async function handleDismissCheckUser(text?: string) {
    await updateLabelsAndComment(
      labelsAfterCheckUserDismissal(issue.labels),
      dismissCheckUserCommentBody(text),
    );
  }

  /**
   * 画面から計画に答えた・質問に回答した直後に、手元のIssueから`00.check-user`と理由ラベルを
   * 落とす（#2341）。**外すのはサーバー側**（`POST /api/dispatch/plan-decision`・
   * `/question-answer`）で、ここはその結果を一覧のポーリング（10秒間隔）より先に画面へ映すだけ。
   *
   * これが無いと、押した直後の画面にラベルと「計画の承認が必要です」のカードが残り続け、
   * まだ何か操作が要るように見える（Issueの元になった症状）。`21.plan-required`は残す
   * （フックが外すときと同じ）。
   */
  function handleCheckUserResolved() {
    // ラベルが既に外れていても、回答した事実は同じなので先に戻す
    scrollToTop(issue.id);
    const labels = withoutCheckUserLabels(issue.labels);
    if (labels.length === issue.labels.length) return;
    onIssueUpdated({ ...issue, labels, checkUserLabeledAt: null });
  }

  async function handleUpdateComment(commentId: string, body: string): Promise<boolean> {
    const [owner, repo] = issue.repositoryFullName.split("/");
    const updated = await updateComment({ owner, repo, commentId: Number(commentId), body });
    if (updated) {
      setComments((prev) => prev.map((c) => (c.id === commentId ? updated : c)));
      return true;
    }
    return false;
  }

  async function handleDeleteComment(commentId: string): Promise<boolean> {
    const [owner, repo] = issue.repositoryFullName.split("/");
    const ok = await deleteComment({ owner, repo, commentId: Number(commentId) });
    if (ok) {
      setComments((prev) => prev.filter((c) => c.id !== commentId));
      onIssueUpdated({ ...issue, commentCount: Math.max(0, issue.commentCount - 1) });
    }
    return ok;
  }

  /**
   * ラベル更新→コメント投稿の順で行う承認系操作の共通処理。
   * コメント投稿（個人のGitHub OAuthトークン使用）はトークン失効時に失敗しうるため、
   * その場合はラベル更新前の状態にロールバックし、「ラベルは外れたが実装は再開されない」
   * 不整合状態を防ぐ（#421）。
   *
   * ラベル更新はissue-deckのGitHub Appが行うためGitHub上はbotの操作として記録され、
   * issues.unlabeledイベントだけでは実装の再開がトリガーされない（#173）。個人アカウントで
   * 投稿されるコメントを続けて送ることで、issue_commentトリガー経由で確実に再開させる。
   */
  async function updateLabelsAndComment(
    newLabels: string[],
    commentBody: string,
  ): Promise<boolean> {
    const originalLabels = issue.labels.map((label) => label.name);
    const updated = await updateIssue({
      repositoryFullName: issue.repositoryFullName,
      number: issue.number,
      labels: newLabels,
    });
    if (!updated) return false;
    onIssueUpdated(updated);

    const [owner, repo] = issue.repositoryFullName.split("/");
    const created = await createComment({
      owner,
      repo,
      number: issue.number,
      body: commentBody,
    });
    if (created) {
      setComments((prev) => [...prev, created]);
      onIssueUpdated({ ...updated, commentCount: updated.commentCount + 1 });
      scrollToTop(updated.id);
      return true;
    }

    const rolledBack = await updateIssue({
      repositoryFullName: issue.repositoryFullName,
      number: issue.number,
      labels: originalLabels,
    });
    if (rolledBack) onIssueUpdated(rolledBack);
    setCommentMutationError((prev) =>
      rolledBack ? withRollbackNotice(prev ?? "") : withRollbackFailureNotice(prev ?? ""),
    );
    return false;
  }

  async function handleApprove(text?: string) {
    // カードの追記を黙って捨てない。承認コメントへ載せ、`@claude`がその文を読む（#3852）
    const note = [text?.trim(), planReviewAdditional.trim()].filter(Boolean).join("\n\n");
    text = note || undefined;
    setPlanReviewAdditional("");
    await updateLabelsAndComment(
      labelsAfterApproval(issue.labels),
      approveCommentBody(issue.labels, text),
    );
  }

  async function handleReject(reason: string) {
    setPlanReviewAdditional("");
    await updateLabelsAndComment(labelsAfterRejection(issue.labels), rejectCommentBody(issue.labels, reason));
  }

  async function handleWithdraw() {
    const updated = await updateIssue({
      repositoryFullName: issue.repositoryFullName,
      number: issue.number,
      state: "closed",
      stateReason: "not_planned",
      labels: labelsAfterApproval(issue.labels),
    });
    if (!updated) return;
    onIssueUpdated(updated);
    scrollToTop(updated.id);
  }

  async function handleRequestContinuation() {
    await updateLabelsAndComment(labelsAfterRejection(issue.labels), requestContinuationCommentBody());
  }

  // 全画面の確認待ち（#6677）の種類と、小さな枠に置き換えるかどうか
  const permission = issueSession ? describeSessionPermission(issueSession) : null;
  const secretPending = summarizeSecretRequests(
    selectSecretInputRequests(dispatch.secretInputs, issue.repositoryFullName, issue.number),
  ).attention;
  const checkPending =
    isApprovalPending(stateLabels) || answerPending || planDecisionPending || secretPending;
  const summarize = !checkFlow && onOpenCheckFlow !== undefined && checkPending;
  const checkKind = resolveCheckFlowIssueKind({
    questionPending: questionAnswerPending,
    planPending: planDecisionPending,
    commandPending: commandApprovals.length > 0,
    secretPending,
    permissionPending: permission !== null,
    mergePending: mergeApprovalPending,
    reason: checkUserReason(stateLabels),
    manualStep: canCompleteManualStep(issue),
    manualStepTurn,
    leftover: resolveLeftoverViewReason(issue) !== null,
  });
  const checkContext = resolveCheckContext([
    questionAnswerPending ? questionRequest.context : null,
    planDecisionPending ? planRequest.plan : null,
    ...comments.slice(-3).reverse().map((comment) => comment.body),
  ]);

  // 手作業Issueの状態と主操作。通常の表示と全画面の確認待ち（#6765）で同じものを出す
  const manualStepPanel = canCompleteManualStep(issue) && (
    <ManualStepPanel
      isSubmitting={isSubmitting}
      prerequisites={manualStepPrerequisites.prerequisites}
      prerequisiteSummary={manualStepPrerequisites.summary}
      dependents={manualStepPrerequisites.dependents}
      verifiedAt={issue.manualStepVerifiedAt}
      hostApplications={issue.manualStepHostApplications}
      comments={comments}
      configTargets={infraConfigTargets}
      onCreateConfigIssue={(target) => onCreateConfigIssue(issue, target)}
      repositoryFullName={issue.repositoryFullName}
      sessionIssue={issue}
      dispatch={dispatch}
      questionPending={questionAnswerPending}
      commandPending={commandApprovals.length > 0}
      questionAnswered={questionRequest?.status === "ANSWERED"}
      onShowQuestion={() => focusCheckUserTarget("question")}
      // スマホのIssue詳細では小さな枠にして、全画面で進める（#6734）
      onOpenCheckFlow={checkFlow ? undefined : onOpenCheckFlow}
      userTurn={manualStepTurn}
      compact
    />
  );

  function renderCommentThread({ approval, fold = false }: { approval: boolean; fold?: boolean }) {
    return (
              <CommentThread
                comments={comments}
                isLoading={isLoading}
                error={error}
                currentUserLogin={currentUserLogin}
                repositoryFullName={issue.repositoryFullName}
                issueSuggestions={issueSuggestions}
                onUpdate={handleUpdateComment}
                onDelete={handleDeleteComment}
                isUpdating={isCommentSubmitting}
                approvalPending={approval && isApprovalPending(stateLabels)}
                checkUserReason={checkUserReason(stateLabels)}
                localSessionNotice={
                  executionTarget.expectsActionsRun ? undefined : sessionWaitingInput ? (
                    <LocalSessionWaitingInputNotice
                      session={issueSession}
                      planDecisionPending={planRequest?.status === "WAITING"}
                      questionAnswerPending={questionRequest?.status === "WAITING"}
                    />
                  ) : (
                    <LocalSessionApprovalNotice session={issueSession} />
                  )
                }
                sessionWaitingInput={sessionWaitingInput}
                sessionStatePending={sessionStatePending}
                localSession={!executionTarget.expectsActionsRun}
                sessionAlive={sessionAlive}
                qaAnswerPending={qaAnswerPending}
                mergeApprovalPending={mergeApprovalPending}
                hasPullRequestSection={visiblePullRequestLinks.length > 0}
                pullRequestStop={pullRequestStop}
                workflowRun={workflowRun}
                workflowRunCommentId={workflowRunCommentId}
                onApprove={handleApprove}
                onReject={handleReject}
                onWithdraw={handleWithdraw}
                onComment={handleApprovalComment}
                onOpenRemoteSession={handleOpenRemoteSession}
                onDismissCheckUser={handleDismissCheckUser}
                onRequestContinuation={handleRequestContinuation}
                isApproving={isSubmitting}
                isRejecting={isCommentSubmitting}
                isWithdrawing={isSubmitting}
                isRequestingContinuation={isCommentSubmitting}
                commentSummary={commentSummary}
                foldComments={fold}
              />
    );
  }

  if (checkFlow) {
    const remoteControlUrl = issueSession
      ? summarizeIssueSession(issueSession).remoteControlUrl
      : null;
    const openPullRequests = visiblePullRequestLinks.filter(
      (link) => pullRequests.find((pullRequest) => pullRequest.number === link.number)?.state === "open",
    );
    // 画面から答える手段が無い待ち（端末の許可など）は、Remote Controlで開く
    const needsRemoteControl =
      permission !== null || (sessionWaitingInput && !questionAnswerPending && !planDecisionPending);
    return (
      <ArtifactPreviewProvider artifacts={artifacts}>
        <div className="flex flex-col gap-3">
          <div>
            <p className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              <span className="rounded-full border border-amber-500/60 bg-amber-500/10 px-2 font-semibold text-amber-700 dark:text-amber-400">
                {CHECK_FLOW_KIND_LABEL[checkKind]}
              </span>
              {issue.repositoryFullName} #{issue.number}
            </p>
            <h2 className="mt-1 text-base font-semibold break-words">{issue.title}</h2>
          </div>
          <CheckContextCard
            context={checkContext}
            defaultEffect={CHECK_FLOW_KIND_EFFECT[checkKind]}
            fallbackBody={issue.bodyOmitted ? null : issue.body}
            fallbackComment={pickFallbackComment(comments)}
          />
          {permission && (
            <div className="rounded-md border bg-card px-3 py-2 text-sm">
              <p className="font-semibold">{permission.toolLabel}</p>
              {permission.target && <code className="break-all text-xs">{permission.target}</code>}
              <p className="mt-1 text-xs text-muted-foreground">この画面からは許可できません。</p>
            </div>
          )}
          {needsRemoteControl &&
            (remoteControlUrl ? (
              <FlowActions>
                <Button asChild>
                  <a href={remoteControlUrl} target="_blank" rel="noreferrer">
                    Remote Controlを開く
                    <ExternalLink />
                  </a>
                </Button>
              </FlowActions>
            ) : (
              <p className="text-sm text-muted-foreground">
                このセッションはRemote Controlで開けません。端末（tmux attach）から答えてください。
              </p>
            ))}
          {manualStepPanel}
          <SessionStallPanel session={issueSession} dispatch={dispatch} />
          <SecretInputLink
            repositoryFullName={issue.repositoryFullName}
            issueNumber={issue.number}
            dispatch={dispatch}
          />
          {(questionAnswerPending || planDecisionPending) && artifacts.length > 0 && (
            <IssueArtifactPanel artifacts={artifacts} isFailed={isArtifactsFailed} onReload={reloadArtifacts} />
          )}
          <CommandPlanBands
            repositoryFullName={issue.repositoryFullName}
            issueNumber={issue.number}
            dispatch={dispatch}
          />
          {commandApprovals.length > 0 && (
            // 手作業の「コマンドを確認」「確認を依頼」の移動先（#6734）
            <div {...checkUserTargetProps("question")}>
              <CommandApprovalPanel
                key={commandApprovals[0].id}
                approval={commandApprovals[0]}
                waitingCount={commandApprovals.length}
                dispatch={dispatch}
                onCheckUserResolved={handleCheckUserResolved}
              />
            </div>
          )}
          {questionRequest && (
            <div {...checkUserTargetProps("question")}>
              <QuestionAnswerPanel
                key={questionRequest.id}
                request={questionRequest}
                session={issueSession}
                dispatch={dispatch}
                premise={questionPremise}
                manualStep={questionManualStep}
                onCheckUserResolved={handleCheckUserResolved}
              />
            </div>
          )}
          {planRequest && (
            <PlanApprovalPanel
              key={planRequest.id}
              request={planRequest}
              session={issueSession}
              dispatch={dispatch}
              onCheckUserResolved={handleCheckUserResolved}
              planReview={pendingPlanReview}
              planReviewJob={planReviewJob}
              artifactsMissing={isArtifactsLoaded && !isArtifactsFailed && artifacts.length === 0}
              artifactsPresent={isArtifactsLoaded && !isArtifactsFailed && artifacts.length > 0}
            />
          )}
          {executionTarget.expectsActionsRun &&
            !planDecisionPending &&
            checkUserReason(issue.labels) === "plan" &&
            pendingPlanReview && (
              <PlanReviewFindings
                key={pendingPlanReview.commentId}
                review={pendingPlanReview.review}
                reviewedAtLabel={pendingPlanReview.createdAtLabel}
                round={pendingPlanReview.round}
                repositoryFullName={issue.repositoryFullName}
                submitLabel="選んだ指摘で修正を依頼"
                fallbackSubmitLabel="レビューを反映するよう修正を依頼"
                approveHint="下の「承認」を押す"
                disabled={isSubmitting}
                isSubmitting={isSubmitting}
                additional={planReviewAdditional}
                onAdditionalChange={setPlanReviewAdditional}
                onSubmit={handleReject}
              />
            )}
          {mergeApprovalPending && pullRequestFetchState && openPullRequests.length === 0 && (
            <p className="text-sm text-muted-foreground" role="status">
              {pullRequestFetchState === "checking"
                ? "PR・CIの状態を確認中です…"
                : "PR・CIの状態を取得できませんでした。Issue詳細を開き直してください。"}
            </p>
          )}
          {mergeApprovalPending &&
            openPullRequests.map((link) => (
              <CheckFlowPullRequest
                key={link.number}
                pullRequestId={buildPullRequestId(issue.repositoryFullName, link.number)}
                mergeLabel={openPullRequests.length > 1 ? `#${link.number}をマージ` : undefined}
                onMerged={refreshComments}
              />
            ))}
          {!questionAnswerPending && !planDecisionPending && artifacts.length > 0 && (
            <IssueArtifactPanel artifacts={artifacts} isFailed={isArtifactsFailed} onReload={reloadArtifacts} />
          )}
          <details className="rounded-md border px-3 py-2 text-sm">
            <summary className="cursor-pointer text-muted-foreground">Issueの本文</summary>
            <div className="mt-2">
              <MarkdownBody content={issue.body} repositoryFullName={issue.repositoryFullName} />
            </div>
          </details>
          {renderCommentThread({
            // 質問・計画・コマンドは専用の操作で答える。重ねて承認欄を出さない
            approval: !answerPending && !planDecisionPending && !permission,
            fold: true,
          })}
          <ApiErrorMessage message={commentMutationError} />
        </div>
      </ArtifactPreviewProvider>
    );
  }

  return (
    // 本文・コメントの中のclaude.aiリンクもプレビューへ差し替えるので、詳細の全体を包む（#2154）
    <ArtifactPreviewProvider artifacts={artifacts}>
    <div className="relative flex h-full flex-col overflow-hidden" {...swipeBackHandlers}>
      {/* 設定の歯車はこの画面には置かない（#6374） */}
      <header className="flex shrink-0 items-center gap-3 border-b px-4 py-4">
        <button
          type="button"
          onClick={onBack}
          aria-label="戻る"
          className="-m-3 rounded-full p-3 active:bg-muted"
        >
          <ArrowLeft className="size-5" />
        </button>
        <button
          type="button"
          onClick={() => setIsSummaryDialogOpen(true)}
          className="min-w-0 flex-1 truncate text-left text-sm font-semibold"
        >
          #{issue.number} {issue.title}
        </button>
        {issueSession && (
          <IssueAgentBadge agent={resolveIssueImplementationAgent(issueSession)} />
        )}
        {/* ヘッダーに残す操作は★と⋯だけにする（#1646）。以前は▶（実装を開始）と?（Claudeに
            質問する）も並べていたが、▶は本文の全幅ボタンと表示条件が同一（`canStartImplementation`）で
            必ず二重になり、?はopenなIssueすべてで常時居座るため、390px幅では
            タイトルに120pxしか残らなかった。どちらも操作自体は消さず、▶は本文のボタンへ一本化し、
            ?と「回答を確認してクローズ」は下の⋯メニューへ移した（後者はコメント欄の下にも
            出す。#1770）。その後、?（Claudeに質問する）は⋯メニューからも外し（#1913）、
            質問機能そのものを#5047で廃止した。
            マージボタンはIssue単位ではなくPR単位の操作なので、対応PR一覧の各行に置いている（#1339） */}
        <DropdownMenu open={isMoreMenuOpen} onOpenChange={setIsMoreMenuOpen}>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label="操作メニュー"
              className="-m-3 rounded-full p-3 active:bg-muted"
            >
              <MoreHorizontal className="size-5 text-muted-foreground" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-fit min-w-0">
            {/* ヘッダーから移した「回答を確認してクローズ」（#1646）。先頭へ置き、押す回数の
                多い順を保つ */}
            {canCloseQuestion && (
              <DropdownMenuItem
                className="whitespace-nowrap text-xs"
                disabled={isSubmitting}
                onSelect={handleCloseQuestion}
              >
                <XCircle className="size-3.5" />
                回答を確認してクローズ
              </DropdownMenuItem>
            )}
            <DropdownMenuItem asChild className="whitespace-nowrap text-xs">
              <a href={issue.htmlUrl} target="_blank" rel="noreferrer">
                <ExternalLink className="size-3.5" />
                GitHubで開く
              </a>
            </DropdownMenuItem>
            <DropdownMenuItem
              className="whitespace-nowrap text-xs"
              onSelect={() => onCreateFollowupIssue(issue)}
            >
              <FilePlus2 className="size-3.5" />
              引き継いでIssueを作成
            </DropdownMenuItem>
            {/* PC側と同じ項目（#5091・#5097）。スマホは別コンポーネントのため#5092では抜けていた。
                コピー結果を見せるためメニューは閉じない */}
            <DropdownMenuItem
              className="whitespace-nowrap text-xs"
              onSelect={async (event) => {
                event.preventDefault();
                try {
                  await navigator.clipboard.writeText(
                    buildDashboardUrl(window.location.origin, "issue", String(issue.id)),
                  );
                } catch {
                  // コピーできていないのに成功表示を出さない
                  return;
                }
                setIsLinkCopied(true);
                window.setTimeout(() => setIsLinkCopied(false), 1500);
              }}
            >
              <Link2 className="size-3.5" />
              {isLinkCopied ? "コピーしました" : "リンクをコピー"}
            </DropdownMenuItem>
            <DropdownMenuItem className="whitespace-nowrap text-xs" onSelect={() => onEdit(issue)}>
              <Pencil className="size-3.5" />
              編集
            </DropdownMenuItem>
            {/* 「いまは実施しない」（#2398）。保留中は下の帯に操作があるので出さない */}
            {snoozeTarget && onSnooze && !activeSnooze && (
              <SnoozeMenu
                target={snoozeTarget}
                onSnooze={(target, until) => {
                  setIsMoreMenuOpen(false);
                  onSnooze(target, until);
                }}
                now={snoozeNow}
                align="end"
              >
                <DropdownMenuItem
                  className="whitespace-nowrap text-xs"
                  onSelect={(event) => event.preventDefault()}
                >
                  <Clock className="size-3.5" />
                  いまは実施しない
                </DropdownMenuItem>
              </SnoozeMenu>
            )}
            {canMove && (
              <DropdownMenuItem
                className="whitespace-nowrap text-xs"
                onSelect={() => setIsMoveDialogOpen(true)}
              >
                <ArrowRightLeft className="size-3.5" />
                リポジトリを移動
              </DropdownMenuItem>
            )}
            {issue.state === "open" ? (
              <DropdownMenuItem
                className="whitespace-nowrap text-xs"
                disabled={isSubmitting}
                onSelect={() => setIsCloseDialogOpen(true)}
              >
                <XCircle className="size-3.5" />
                クローズする
              </DropdownMenuItem>
            ) : (
              <DropdownMenuItem
                className="whitespace-nowrap text-xs"
                disabled={isSubmitting}
                onSelect={handleReopen}
              >
                <RotateCcw className="size-3.5" />
                再オープンする
              </DropdownMenuItem>
            )}
            <DropdownMenuItem
              className="whitespace-nowrap text-xs"
              variant="destructive"
              disabled={isSubmitting}
              onSelect={() => {
                setDeleteError(null);
                setIsDeleteDialogOpen(true);
              }}
            >
              <Trash2 className="size-3.5" />
              Issueを削除
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </header>

      {/* flex-1を外さない（#1664）。付けないと`flex: 0 1 auto`のまま＝この領域の高さが
          「中身の高さから縮んだ結果」として決まる。見た目の高さは同じでも、ポーリングの
          更新・画像やコメントの読み込みで中身の高さが変わるたびにflexの縮小計算が走り、
          スクロール領域の箱ごと再レイアウトされる。iOSのホーム画面アプリ（standalone PWA）
          ではこのときスクローラの描画内容が失われ、レイアウトは正しいのに背景も文字も
          描かれない領域が残る（その後Reactが更新した「7分前」などの一部だけが描き直される）。
          ブラウザで再現しないのは、URLバーの伸縮でビューポートが頻繁に変わり全面の描き直しに
          紛れるため。他のモバイル画面（home/settings/repos/issue-list）はいずれもflex-1を
          付けており、この画面だけが例外だった。規約は
          mobile-screen-scroll-container.test.tsで固定している */}
      {/* 保留中であることと、いつ戻るか（#2398）。**スクロールの外**に置くのは、
          一覧から消えた理由を開いた瞬間に読めるようにするため */}
      {snoozeTarget && onSnooze && onUnsnooze && (
        <SnoozedItemNotice
          entry={activeSnooze}
          target={snoozeTarget}
          onSnooze={onSnooze}
          onUnsnooze={onUnsnooze}
          now={snoozeNow}
        />
      )}

      {/* 下余白は外さない（#1793・#5990）。下端に浮いているフッターが、最下部までスクロール
          したときにコメント入力欄の操作列へ重ならないための余白 */}
      <div
        ref={scrollContainerRef}
        data-scroll-container
        className="flex flex-1 flex-col gap-4 overflow-x-hidden overflow-y-auto overscroll-contain p-4 pb-(--mobile-nav-space)"
      >
        <IssueDetailLayout
          title={
            <>
            {/* リポジトリ・タイトル・状態・進捗・担当者・コメント数・更新・ラベルを1枚へ畳む（#1646）。
                以前はこれらが独立した6ブロックとして縦に並び、説明が初期表示から押し出されていた */}
            <MobileIssueSummaryCard
              mergeChecksRunning={mergeChecksRunning}
              issue={issue}
              onSelectRepository={onSelectRepository}
              planReviewCreating={planReviewCreating}
              checkUserGuidance={checkUserGuidance}
            />
            </>
          }
          status={
            <>
            {/* 進捗ステップ・積んだジョブ・セッションの様子・横断質問・回答待ち・実行のキャンセルを
                1枚に集約する（#1577）。PCの詳細と同じものを使う。走っているものが1つも無いIssueでは
                カードごと描かれない */}
            {issue.parentRunChild && (
              <div className="rounded-lg border bg-card px-3 py-2 text-sm">
                <ParentRunChildBadge mark={issue.parentRunChild} showReason />
              </div>
            )}
            {/* 手作業の小さな枠が同じことを言うときは帯を出さない */}
            {attention && !attentionCovered && !(attention.kind === "manual" && onOpenCheckFlow) && (
              <IssueAttentionLine
                attention={attention}
                className="rounded-lg border bg-card px-3 py-2 text-sm"
              />
            )}
            <IssueStatusCard
              mergeChecksRunning={mergeChecksRunning}
              issue={issue}
              onIssueUpdated={onIssueUpdated}
              dispatch={dispatch}
              dispatchJob={dispatchJob}
              issueSession={issueSession}
              executionTarget={executionTarget}
              workflowRun={workflowRun}
              workflowRunId={workflowRunId}
              qaAnswerPending={qaAnswerPending}
              checkUserGuidance={checkUserGuidance}
              planningSkipped={planningSkipped}
              pullRequestProgress={pullRequestProgress}
              pullRequestFetchState={pullRequestFetchState}
              planReviewCreating={planReviewCreating}
            />

            {/* 通常Issueの作業サマリー（#4524）。目的・完了条件が本文にあるときだけ出す。
                手作業Issueは`ManualStepPanel`が同じ部品を状態カードの中に持つ */}
            {!canCompleteManualStep(issue) && (
              <IssueWorkSummary
                body={issue.body}
                status={resolveWorkStatus({
                  phase: null,
                  blockingCount: manualStepPrerequisites.summary?.blocking.length ?? 0,
                  sessionRunning: false,
                  questionPending: false,
                  isOpen: issue.state !== "closed",
                })}
                blockingMessage={manualStepPrerequisites.summary?.message}
                idPrefix="work-mobile"
              />
            )}

            {/* 手作業Issueの状態と、あなたの作業・主操作（#1280・#4426）。**状態カードの直後・質問パネルの
                直前**に置く——いま必要な行動を最初に見せ、確認の依頼はすぐ下の質問パネルで答える */}
            {/* 確認待ちの小さな枠が出ているときは、同じ入口を重ねない（#6734） */}
            {!summarize && manualStepPanel}

            {/* 予約実行に積まれている注釈（#2866）。**開始ボタンのすぐ上に置く**——
                スマホでは全幅のボタンが視線の終点になるので、そこへ届く前に読ませる */}
            {nightlyRunMark && (
              <NightlyRunNotice
                mark={nightlyRunMark}
                onOpenNightlyRun={onOpenNightlyRun}
                onCancel={onCancelNightlyRun}
              />
            )}

            {showStartDialog && (
              <StartImplementationDialog
                issue={issue}
                onIssueUpdated={onIssueUpdated}
                onCommentCreated={(comment) => setComments((prev) => [...prev, comment])}
                onNightlyRunQueued={onNightlyRunQueued}
                includeDispatchTargets
                dispatch={dispatch}
                comments={comments}
                subIssueRelations={subIssueRelations}
                claudeLocalModel={claudeLocalModel}
                codexModel={codexModel}
                defaultDispatchAgent={defaultDispatchAgent}
                dispatchFailoverEnabled={dispatchFailoverEnabled}
                dispatchFailoverThresholdPercent={dispatchFailoverThresholdPercent}
                open={isStartDialogOpen}
                onOpenChange={setIsStartDialogOpen}
                presetHost={startPresetHost}
              />
            )}
            {showStartDialog && (
              <StartSplitTrigger
                fullWidth
                label={startLabel}
                hostNames={dispatch.hosts.map((host) => host.name)}
                onStartDefault={() => {
                  setStartPresetHost(null);
                  setIsStartDialogOpen(true);
                }}
                onStartOnHost={(hostName) => {
                  setStartPresetHost(hostName);
                  setIsStartDialogOpen(true);
                }}
              />
            )}

            {/* DeskMiniへのディスパッチ（#1180）。積んだ結果（順番待ち・起動中・失敗）を出す場所も
                兼ねる。DeskMiniの申告が無ければこの導線ごと出ない。
                起動ボタンは、すぐ上の「実装を開始」（既定の実行先を文言にしている・#1262）が
                出ていないときだけ出す（#1349）。もう走っているIssueではどちらも出さない（#1667）。
                `11.local`だけが付いている状態（#1815）ではここが唯一の起動導線になる
                ——主導線は引っ込めるが、落ちたセッションの立て直しまで塞がない */}
            <StartLocalSessionButton
              issue={issue}
              onIssueUpdated={onIssueUpdated}
              fullWidth
              showStartButton={!showStartDialog && !executionPending}
              /* 積んだジョブの状態は`IssueStatusCard`が出すので、ここでは出さない（#1646）。
                 両方に出すと「順番待ち」が同じ画面に2つ並ぶ。PCの詳細と同じ渡し方 */
              showJobStatus={false}
              dispatch={dispatch}
            />
            </>
          }
          decision={
            <>
            {summarize ? (
              <section
                data-testid="check-flow-entry"
                {...checkUserTargetProps("approval")}
                className="flex flex-col gap-2 rounded-lg border border-amber-500/50 p-3"
              >
                <p className="text-sm font-semibold text-amber-700 dark:text-amber-400">
                  {/* 「マージ待ちを待っています」にしない（#6734） */}
                  {checkKind === "merge"
                    ? CHECK_FLOW_KIND_LABEL.merge
                    : `${CHECK_FLOW_KIND_LABEL[checkKind]}を待っています`}
                </p>
                <p className="text-xs text-muted-foreground">
                  {checkContext?.why ?? CHECK_FLOW_KIND_EFFECT[checkKind]}
                </p>
                {/* 上部の「次の操作」がどの種類でもここへ着地できるようにする */}
                <span className="block" {...checkUserTargetProps("question")}>
                  <span className="block" {...checkUserTargetProps("plan")}>
                    <Button className="min-h-11 w-full" onClick={onOpenCheckFlow}>
                      開いて確認する
                    </Button>
                  </span>
                </span>
              </section>
            ) : (
              <>
            {/* 質問の回答（#2189）。PCの詳細と同じ位置・同じ理由で、アーティファクト・計画の
                どちらよりも上に置く（#2860でアーティファクトを計画の上へ移した後も変わらない） */}
            {/* 計画なしの質問待ちのアーティファクト（#3686）。PC版と同じく質問パネルのすぐ上へ出す */}
            {questionAnswerPending && !planDecisionPending && (
              <IssueArtifactPanel artifacts={artifacts} isFailed={isArtifactsFailed} onReload={reloadArtifacts} />
            )}

            {/* エージェントが依頼した秘密値の案内（#6452）。入力は設定画面の「秘密値」で行う（#6500） */}
            <SecretInputLink
              repositoryFullName={issue.repositoryFullName}
              issueNumber={issue.number}
              dispatch={dispatch}
            />

            {/* 手作業セッションのコマンドの承認（#6678）。並んだ依頼は古い順に1件ずつ出す */}
            <CommandPlanBands
              repositoryFullName={issue.repositoryFullName}
              issueNumber={issue.number}
              dispatch={dispatch}
            />
            {commandApprovals.length > 0 && (
              <div {...checkUserTargetProps("question")}>
                <CommandApprovalPanel
                  key={commandApprovals[0].id}
                  approval={commandApprovals[0]}
                  waitingCount={commandApprovals.length}
                  dispatch={dispatch}
                  onCheckUserResolved={handleCheckUserResolved}
                />
              </div>
            )}

            {questionRequest && (
              <div {...checkUserTargetProps("question")}>
                {/* **質問が変われば作り直す**（#2158。PCの詳細と同じ理由） */}
                <QuestionAnswerPanel
                  key={questionRequest.id}
                  request={questionRequest}
                  session={issueSession}
                  dispatch={dispatch}
                  premise={questionPremise}
                  manualStep={questionManualStep}
                  onCheckUserResolved={handleCheckUserResolved}
                />
              </div>
            )}

            {/* アーティファクト（#2154・#2860・#2926）。PC版と同じく、計画承認待ちの間だけ
                計画パネルのすぐ上に置く（#2190）。承認後の本来の置き場所は対応PRの並びの上側
                （下記）で、ここに出すのは初めて見るときに見逃されないようにするための一時的な位置 */}
            {planDecisionPending && (
              <IssueArtifactPanel artifacts={artifacts} isFailed={isArtifactsFailed} onReload={reloadArtifacts} />
            )}

              </>
            )}

            {detailLoading.artifacts && <DetailLoadingCard label="アーティファクトを取得中…" tall />}

            {detailLoading.plan && <DetailLoadingCard label="計画を確認中…" />}


            {/* 計画の承認・修正（#2061）。**セッション表示のすぐ下**に置く（PCの詳細と同じ位置）。
                待っている間セッションは止まっているので、このIssueで今いちばん急ぐ操作になる */}
            {!summarize && planRequest && (
              <div {...checkUserTargetProps("plan")}>
                {/* **計画が変われば作り直す**（#2158。PCの詳細と同じ理由） */}
                <PlanApprovalPanel
                  key={planRequest.id}
                  request={planRequest}
                  session={issueSession}
                  dispatch={dispatch}
                  onCheckUserResolved={handleCheckUserResolved}
                  planReview={pendingPlanReview}
                  planReviewJob={planReviewJob}
                  artifactsMissing={
                      isArtifactsLoaded && !isArtifactsFailed &&
                      artifacts.length === 0
                    }
                  artifactsPresent={isArtifactsLoaded && !isArtifactsFailed && artifacts.length > 0}
                />
              </div>
            )}

            {detailLoading.planReview && <DetailLoadingCard label="計画レビューを取得中…" />}


            {/* 無人実行の計画への計画レビュー（#3554。PCの詳細と同じ条件・同じ送り先） */}
            {!summarize &&
              executionTarget.expectsActionsRun &&
              !planDecisionPending &&
              checkUserReason(issue.labels) === "plan" &&
              pendingPlanReview && (
                <PlanReviewFindings
                  key={pendingPlanReview.commentId}
                  review={pendingPlanReview.review}
                  reviewedAtLabel={pendingPlanReview.createdAtLabel}
                  round={pendingPlanReview.round}
                  repositoryFullName={issue.repositoryFullName}
                  submitLabel="選んだ指摘で修正を依頼"
                  fallbackSubmitLabel="レビューを反映するよう修正を依頼"
                  approveHint="下の承認欄の「承認」を押す"
                  disabled={isSubmitting}
                  isSubmitting={isSubmitting}
                  additional={planReviewAdditional}
                  onAdditionalChange={setPlanReviewAdditional}
                  onSubmit={handleReject}
                />
              )}

            {/* コードレビューの結果（#698）。PC版と同じく本文より上に置く */}
            {codeReview && (
              <CodeReviewPanel
                report={codeReview.report}
                runStatus={codeReviewRun?.runStatus ?? "missing"}
                job={codeReviewRun?.job}
                onRerun={() => void codeReviewRun?.rerun()}
                isRerunning={codeReviewRun?.isRerunning}
                rerunError={codeReviewRun?.rerunError}
                createdFindingIssues={codeReview.createdFindingIssues}
                onRestartReview={() => onStartCodeReview(issue.repositoryFullName)}
                onCreateFindingIssue={(finding) => onCreateCodeReviewFindingIssue(issue, finding)}
                onBulkCreateFindingIssues={(findings) =>
                  onBulkCreateCodeReviewFindingIssues(issue, findings)
                }
              />
            )}


            {/* 実施順序（#2003）。手作業Issueでは上の手作業パネルの中に出しているので、
                ここでは出さない（同じものが2回並ぶ） */}
            {!canCompleteManualStep(issue) && (
              <IssueOrderSection
                prerequisites={manualStepPrerequisites.prerequisites}
                prerequisiteSummary={manualStepPrerequisites.summary}
                dependents={manualStepPrerequisites.dependents}
                repositoryFullName={issue.repositoryFullName}
                idPrefix="mobile"
              />
            )}
            </>
          }
          supplement={
            <>
            {/* 進捗・担当者・ラベル・日付は「変えたいときに触るもの」なので畳んでおく（#1646・#1920） */}
            <MobileIssuePropertiesSection
              issue={issue}
              isSubmitting={isSubmitting}
              onAssigneeChange={handleAssigneeChange}
              onIssueUpdated={onIssueUpdated}
            />
            </>
          }
          overview={
            <>
            {/* 見出しの重さを持つのは説明とコメントだけにする（#1577・#1646）。補助情報は
                折りたたみの小さなラベルになっており、形だけで主従が読み取れる */}
            <div>
              <div className="mb-2 flex items-center justify-between gap-2">
                <h2 className="text-base font-semibold">説明</h2>
                {/* 本文にタスクリストがあるときだけ進捗を出す（#1486） */}
                {taskList.progress.total > 0 && (
                  <span className="shrink-0 text-xs text-muted-foreground">
                    タスク {taskList.progress.completed} / {taskList.progress.total} 完了
                  </span>
                )}
              </div>
              <ApiErrorMessage message={taskList.error} />
              {issue.bodyOmitted ? (
                <IssueBodyPending failed={Boolean(issue.bodyLoadFailed)} />
              ) : (
                <MarkdownBody
                  content={taskList.body}
                  repositoryFullName={issue.repositoryFullName}
                  onToggleTask={taskList.toggleTask}
                  isTaskToggling={taskList.isToggling}
                />
              )}
            </div>
            </>
          }
          related={
            <>
              {/* 子イシューの進捗（#1340）。畳んでいても完了率は行に残す（#1646） */}
              {/* 親Issueの自動実行（#4536）。出すかどうかは計画（#4535）の有無で決まる（パネル自身が計画の無い親では何も描かない） */}
              <DelayedLoadingNote
                key={issue.id}
                loading={isSubIssuesLoading || isPullRequestLinksLoading || isParentRunLoading}
                label="関連情報を読み込み中"
              />
              <ParentRunSection
                onLoadingChange={setIsParentRunLoading}
                repositoryFullName={issue.repositoryFullName}
                issueNumber={issue.number}
                hosts={dispatch.hosts}
                idPrefix="m-"
              />
              {hasSubIssueRelations && (
                <IssueSubIssuesSection
                  relations={subIssueRelations}
                  summary={subIssueSummary}
                  baseRepositoryFullName={issue.repositoryFullName}
                />
              )}

            {/* アーティファクト（#2926）の本来の置き場所——対応PRの並びの上側。承認待ちの間は
                上記（計画パネルの上）に出しているので、ここでは非承認待ちのときだけ出す。
                承認材料としての役目は終えているので、対応PRと同じ畳めるセクション様式にする */}
            {!planDecisionPending && !questionAnswerPending && (
              <IssueArtifactPanel artifacts={artifacts} isFailed={isArtifactsFailed} onReload={reloadArtifacts} variant="section" />
            )}
            </>
          }
          /* 対応PR（#1288・#1339・#4440）。PCと同じく、マージ待ち・PR失敗のときだけ判断材料の末尾へ上がる */
          pullRequests={
            visiblePullRequestLinks.length > 0 ? (
              <IssuePullRequestsSection
                summary={pullRequestSummary}
                mergeApprovalPending={mergeApprovalPending}
                mergeChecksRunning={mergeChecksRunning}
                hasFailingPullRequest={hasFailingPullRequest}
                mergeCheckReasons={mergeCheckReasons}
                links={pullRequestLinks}
                pullRequests={pullRequests}
                checking={isPullRequestsChecking}
                loadFailed={isPullRequestsFailed}
              />
            ) : null
          }
          promotePullRequests={mergeApprovalPending || mergeChecksRunning || hasFailingPullRequest}
          activity={
            <>
            <div>
              <h2 className="mb-3 text-base font-semibold">
                コメント <span className="text-muted-foreground">{issue.commentCount}</span>
              </h2>
              {isCommentsStale && (
                <p className="mb-2 text-xs text-muted-foreground">
                  最新のコメントを取得できませんでした。保存した内容を表示しています。
                </p>
              )}
              {renderCommentThread({ approval: !summarize })}

              <div className="mt-4 flex flex-col gap-2">
                {/* PC側と同じ理由でここにも出す（#1287）。外出先から書く経路こそ、
                    届いていないことに気づきにくい */}
                {!executionTarget.expectsActionsRun && (
                  <LocalSessionCommentNotice session={issueSession} />
                )}
                <MentionTextarea
                  placeholder="コメントを追加..."
                  className="min-h-20"
                  value={newCommentBody}
                  onChange={setNewCommentBody}
                  issueSuggestions={issueSuggestions}
                  disabled={isCommentSubmitting}
                  onUploadingChange={setIsImageUploading}
                  repositoryFullName={issue.repositoryFullName}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                      e.preventDefault();
                      handleCreateComment().catch(console.error);
                    }
                  }}
                />
                <BodyCleanupButton value={newCommentBody} onCleaned={setNewCommentBody} repository={issue.repositoryFullName} />
                <div className="flex flex-wrap justify-end gap-2">
                  {canCreateFollowupFromComment(issue) && (
                    <Button variant="outline" onClick={() => onCreateFollowupIssue(issue)}>
                      <FilePlus2 />
                      引き継いでIssueを作成
                    </Button>
                  )}
                  {/* 廃止した「質問する」（#5047）の代わり。PC側と同じ */}
                  <Button variant="outline" onClick={handleOpenRemoteSession}>
                    <TerminalSquare />
                    リモートセッションで聞く
                  </Button>
                  {/* PC側と同じ理由で、回答を確認してクローズが主のときは「コメント」を
                      枠なしまで沈める（#1770・#2345） */}
                  <Button
                    variant={composerPrimaryAction === "comment" ? "default" : "ghost"}
                    onClick={handleCreateComment}
                    disabled={!newCommentBody.trim() || isCommentSubmitting || isImageUploading}
                  >
                    {isCommentSubmitting && <Loader2 className="animate-spin" />}
                    {isCommentSubmitting ? "送信中..." : "コメント"}
                  </Button>
                  {/* 回答を読み終えた位置に出口を置く（#1770）。スマホでは同じ操作が⋯メニューの
                      奥にしかなく、開き直さないと終えられなかった。書きかけがあるときは主ボタンを
                      「コメント」へ譲る（#2345） */}
                  {canCloseQuestion && (
                    <Button
                      variant={composerPrimaryAction === "close" ? "default" : "outline"}
                      disabled={isSubmitting}
                      onClick={handleCloseQuestion}
                    >
                      <XCircle />
                      回答を確認してクローズ
                    </Button>
                  )}
                </div>
                <ApiErrorMessage message={commentMutationError} />
              </div>
            </div>
            </>
          }
        />
      </div>

      <CloseIssueDialog
        open={isCloseDialogOpen}
        onOpenChange={setIsCloseDialogOpen}
        issue={issue}
        onIssueUpdated={onIssueUpdated}
        onCommentCreated={(comment) => setComments((prev) => [...prev, comment])}
      />
      <DeleteIssueDialog
        open={isDeleteDialogOpen}
        onOpenChange={setIsDeleteDialogOpen}
        onConfirm={handleDelete}
        isDeleting={isSubmitting}
        error={deleteError}
      />

      <MoveIssueDialog
        open={isMoveDialogOpen}
        onOpenChange={setIsMoveDialogOpen}
        issue={issue}
        repositories={repositories}
        onMoved={(moved) => onIssueMoved(issue, moved)}
      />

      <IssueSummaryDialog
        issue={issue}
        open={isSummaryDialogOpen}
        onOpenChange={setIsSummaryDialogOpen}
      />
    </div>
    </ArtifactPreviewProvider>
  );
}
