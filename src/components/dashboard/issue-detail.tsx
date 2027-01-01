"use client";

import { useEffect, useMemo, useRef, useState } from "react";

import {
  ExternalLink,
  FilePlus2,
  Loader2,
  Clock,
  Link2,
  MoreHorizontal,
  Pencil,
  RotateCcw,
  SlidersHorizontal,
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
import {
  CHECK_FLOW_KIND_EFFECT,
  CHECK_FLOW_KIND_LABEL,
  resolveCheckFlowIssueKind,
} from "@/components/dashboard/check-flow/check-flow-issue-summary";
import { pickFallbackComment, resolveCheckContext } from "@/lib/check-flow/context";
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
import { IssueDetailHeader, IssueDetailTitle } from "@/components/dashboard/issue-detail-header";
import {
  IssueDetailLayout,
  IssuePullRequestsSection,
  IssueSubIssuesSection,
} from "@/components/dashboard/issue-detail-layout";
import { IssuePropertiesPanel } from "@/components/dashboard/issue-properties-panel";
import { areIssueMergeChecksRunning } from "@/lib/check-user-attention";
import {
  isAttentionCoveredByCheckUserBadge,
  resolveIssueDetailAttentionFromState,
  resolveIssueLaunchProgress,
  isAttentionMutedByCheckUser,
} from "@/lib/issue-attention-state";
import { IssueAttentionLine } from "@/components/dashboard/issue-attention-line";
import { resolveLeftoverViewReason } from "@/lib/verification-only-issue";
import { IssueStatusCard } from "@/components/dashboard/issue-status-card";
import { IssueBodyPending } from "@/components/dashboard/issue-body-pending";
import { MarkdownBody } from "@/components/dashboard/markdown-body";
import { NightlyRunNotice } from "@/components/dashboard/nightly-run-marks";
import {
  isPlanReviewPending,
  resolvePendingPlanReview,
  resolvePlanReviewNotice,
} from "@/lib/github/plan-review";
import { PlanReviewFindings } from "@/components/dashboard/plan-review-findings";
import { PlanApprovalPanel } from "@/components/dashboard/plan-approval-panel";
import { QuestionAnswerPanel } from "@/components/dashboard/question-answer-panel";
import { SecretInputLink } from "@/components/dashboard/secret-input-link";
import { SessionStallPanel } from "@/components/dashboard/session-stall-panel";
import { PlanReviewButton } from "@/components/dashboard/plan-review-button";
import { getRepoIssueSuggestions, MentionTextarea } from "@/components/dashboard/mention-textarea";
import { StartImplementationDialog } from "@/components/dashboard/start-implementation-dialog";
import { StartSplitTrigger } from "@/components/dashboard/start-split-trigger";
import { StartLocalSessionButton } from "@/components/dashboard/start-local-session-button";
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
import { findPlanRequestForIssue } from "@/lib/dispatch/session-plan-request";
import { findQuestionPremise } from "@/lib/dispatch/question-premise";
import { findManualStepForQuestion } from "@/lib/manual-step-question";
import { findQuestionRequestForIssue } from "@/lib/dispatch/session-question-request";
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
import { buildDashboardUrl } from "@/lib/share-card";
import { SnoozeMenu } from "@/components/dashboard/snooze-menu";
import { SnoozedItemNotice } from "@/components/dashboard/snoozed-item-notice";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { useScrollToTop } from "@/hooks/use-scroll-to-top";
import { useIssueCommentMutations } from "@/hooks/use-issue-comment-mutations";
import { useIssueCommentSummaries } from "@/hooks/use-issue-comment-summaries";
import { useCodeReviewRun } from "@/hooks/use-code-review-run";
import { useDispatchState } from "@/hooks/use-dispatch-state";
import { useIssueArtifacts } from "@/hooks/use-issue-artifacts";
import { useIssueComments } from "@/hooks/use-issue-comments";
import { useNow } from "@/hooks/use-now";
import { useReferenceNavigation } from "@/hooks/use-reference-navigation";
import { useIssueMutations } from "@/hooks/use-issue-mutations";
import { ParentRunChildBadge, ParentRunSection } from "@/components/dashboard/parent-run-section";
import { useIssueSubIssues } from "@/hooks/use-issue-sub-issues";
import { useIssueTaskList } from "@/hooks/use-issue-task-list";
import { resolveWorkStatus } from "@/lib/issue-work-summary";
import { useManualStepPrerequisites } from "@/hooks/use-manual-step-prerequisites";
import { isUserManualStepTurn } from "@/lib/manual-step-turn";
import { useIssueWorkflowRun } from "@/hooks/use-issue-workflow-run";
import { useIssuePullRequests } from "@/hooks/use-issue-pull-requests";
import { usePullRequestLinks } from "@/hooks/use-pull-request-link";
import { IssueReviewFixBand } from "@/components/dashboard/issue-review-fix-band";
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
import { buildLocalSessionCommand, canStartLocalSession } from "@/lib/local-session";
import { canCreateFollowupFromComment } from "@/lib/github/workflow-status";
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
import {
  selectVisiblePullRequestLinks,
  summarizeIssuePullRequestStates,
} from "@/lib/issue-pull-requests";
import { checkUserTargetProps, focusCheckUserTarget } from "@/lib/check-user-focus";
import type { ClaudeLocalModelSetting, CodexModelSetting, DefaultDispatchAgent } from "@/lib/app-settings";
import { detectInfraConfigTargets, type InfraConfigTarget } from "@/lib/infra-config-repos";
import { resolveMergeCheckReasons } from "@/lib/merge-check-reasons";
import { summarizeSubIssueProgress } from "@/lib/sub-issue-progress";
import {
  findActiveIssueSnooze,
  type SnoozeMap,
  type SnoozeTarget,
} from "@/lib/snooze";
import type { Issue } from "@/types/issue";
import type { ConnectedRepository } from "@/types/repository";

type IssueDetailProps = {
  issue: Issue | null;
  issues: Issue[];
  repositories: ConnectedRepository[];
  /** ログイン中ユーザーのlogin名。コメント欄で自分のコメントを右寄せ表示するために使う */
  currentUserLogin: string | null;
  onEdit: (issue: Issue) => void;
  onIssueUpdated: (issue: Issue) => void;
  /** 「Issueを移動」の成功後（プロパティシート内）。IDが変わるため移動元・移動先を両方渡す（#3145） */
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
   * 「いまは実施しない」（#2398）。一覧の行と同じ引き当て表・同じ操作を受け取る。
   * 渡さない場合はメニュー項目も保留中の帯も出さない。
   */
  snoozes?: SnoozeMap;
  onSnooze?: (target: SnoozeTarget, until: string | null) => void;
  onUnsnooze?: (target: SnoozeTarget) => void;
  /**
   * 予約実行に積まれているIssueの引き当て表（#2866。`selectScheduledRunQueuedMarks`）。
   * 一覧の行のチップと同じ表を受け取り、こちらは開始ボタンの下の注釈に使う。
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
  /** 増えるたびに詳細の表示位置を先頭へ戻す（一覧で同じIssueを押し直したとき。#6736） */
  scrollResetSignal?: number;
};

export function IssueDetail({
  issue,
  issues,
  repositories,
  currentUserLogin,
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
  scrollResetSignal,
}: IssueDetailProps) {
  // 保留の期限判定に使う現在時刻（#2398）。**Issueがnullでも呼ぶ**ため、他のフックと同じ
  // 位置（早期returnより前）に置く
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
  // セッションが公開したアーティファクト（#2154）。本文・コメント中のclaude.aiリンクを
  // アプリ内プレビューへ差し替えるためにも使うので、セクションより外側で取る
  const {
    artifacts,
    isLoaded: isArtifactsLoaded,
    isFailed: isArtifactsFailed,
    reload: reloadArtifacts,
  } = useIssueArtifacts(issue);
  // 手作業Issueが待っている相手の状況（#1705）。スマホの詳細でも同じフックを使う
  const manualStepPrerequisites = useManualStepPrerequisites(issue, issues);
  // 実機のファイル変更を管理リポジトリへ切り出せるか（#2021）。**手作業Issueでしか見ない**
  // ——他のIssueの本文に同じパスが出てきても、それは実行手順ではない
  const infraConfigTargets = useMemo(
    () => (issue && canCompleteManualStep(issue) ? detectInfraConfigTargets(issue.body) : []),
    [issue],
  );
  const taskList = useIssueTaskList(issue, onIssueUpdated);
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
  // ディスパッチ状態はこの画面で1回だけ取得し、起動ボタン・実行先の表示へ配る（#1262）。
  // 子（StartImplementationDialog・StartLocalSessionButton）が各自で取得すると、
  // 同じ画面のためにポーリングが何本も走る
  const dispatch = useDispatchState(true);
  // コードレビューIssue（#698）の実行の状態（#4116）。一覧のバッジと同じ関数で決める
  const codeReviewRun = useCodeReviewRun(issue, comments, dispatch);
  // 未反映の計画レビュー（#3554）。計画承認パネルと、無人実行の計画のカードへ指摘ごとに出す
  const pendingPlanReview = useMemo(() => resolvePendingPlanReview(comments), [comments]);
  const planReviewNotice = useMemo(() => resolvePlanReviewNotice(comments), [comments]);
  // 計画レビューは計画の投稿から3〜6分で届く。開いたままでも「反映」ボタンが出るよう、
  // 承認待ちでレビュー未着のあいだだけ1分おきにコメントを取り直す（#3521）
  const awaitingPlanReview =
    issue !== null &&
    findPlanRequestForIssue(dispatch.planRequests ?? [], issue.repositoryFullName, issue.number)
      ?.status === "WAITING" &&
    !isPlanReviewPending(comments);
  useEffect(() => {
    if (!awaitingPlanReview) return;
    const timer = setInterval(refreshComments, 60_000);
    return () => clearInterval(timer);
  }, [awaitingPlanReview, refreshComments]);
  // 計画が出し直されたら取り直す（#3493）。作成を依頼した後の計画では公開済みになっているため
  const planRequestId = (issue
    ? findPlanRequestForIssue(dispatch.planRequests ?? [], issue.repositoryFullName, issue.number)
    : undefined
  )?.id;
  const planReviewPostedAt = issue
    ? findPlanReviewJobForIssue(dispatch.jobs, issue.repositoryFullName, issue.number)?.reviewPostedAt
    : null;
  // コメントはGitHubから取得するため、DBの計画待ち・レビュー投稿より遅れて届く。
  // 出し直した計画では手元の古いレビューにより定期再取得が止まるので、計画の版が変わった時点と
  // レビューの投稿がDBへ届いた時点に、両方とも取り直す（#3936）。
  useEffect(() => {
    if (planRequestId || planReviewPostedAt) refreshComments();
  }, [planRequestId, planReviewPostedAt, refreshComments]);
  useEffect(() => {
    if (planRequestId) reloadArtifacts();
  }, [planRequestId, reloadArtifacts]);
  const [isPropertiesOpen, setIsPropertiesOpen] = useState(false);
  const [isMoreMenuOpen, setIsMoreMenuOpen] = useState(false);
  const [isLinkCopied, setIsLinkCopied] = useState(false);
  const [isImageUploading, setIsImageUploading] = useState(false);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const scrollToTop = useScrollToTop(scrollContainerRef, issue?.id, scrollResetSignal);
  const issueSuggestions = useMemo(
    () => (issue ? getRepoIssueSuggestions(issues, issue.repositoryFullName) : []),
    [issues, issue],
  );
  const qaAnswerPending = isQaAnswerPending(comments);
  // 進捗ステッパーの計画フェーズをスキップ表示にするか（#2069）。コメントを持っている
  // この層でだけ判定できる
  const planningSkipped = issue ? isPlanningPhaseSkipped(issue, comments, isLoading) : false;
  const { links: pullRequestLinks, isLoading: isPullRequestLinksLoading } = usePullRequestLinks(
    issue?.repositoryFullName ?? null,
    issue?.number ?? null,
    comments,
  );
  const {
    pullRequests,
    isLoadingDetails: isPullRequestsChecking,
    loadFailed: isPullRequestsFailed,
  } = useIssuePullRequests(
    issue?.repositoryFullName ?? null,
    issue?.number ?? null,
    pullRequestLinks,
    // マージ待ちに加えて、PRを待っている段（`Develop PR`・`Release`）でも取り直しを続ける
    // （#2816）。ここを広げないと、CIとClaudeのレビューが動いているあいだ内訳が開いた時点で
    // 固まる。状態が確定すれば`useIssuePullRequests`が自分でポーリングを止める
    issue
      ? isMergeApprovalPending(issue, comments) ||
        isPullRequestWaitingStatus(resolveProgressStatus(issue))
      : false,
    isLoading || isPullRequestLinksLoading,
  );
  /** 回答を確認した質問Issueを完了で閉じる。理由を選ぶクローズは`CloseIssueDialog`が行う */
  async function handleCloseQuestion() {
    if (!issue) return;
    const updated = await updateIssue({
      repositoryFullName: issue.repositoryFullName,
      number: issue.number,
      state: "closed",
      stateReason: "completed",
    });
    if (updated) onIssueUpdated(updated);
  }

  async function handleReopen() {
    if (!issue) return;
    const updated = await updateIssue({
      repositoryFullName: issue.repositoryFullName,
      number: issue.number,
      state: "open",
    });
    if (updated) onIssueUpdated(updated);
  }

  async function handleDelete() {
    if (!issue) return;
    const ok = await deleteIssue({
      repositoryFullName: issue.repositoryFullName,
      number: issue.number,
    });
    if (ok) {
      setIsDeleteDialogOpen(false);
      onIssueDeleted(issue);
    }
  }

  /** コメントを1件投稿し、一覧と件数へ反映する（投稿元の入力欄はそれぞれの呼び出し側が畳む） */
  async function postComment(body: string): Promise<boolean> {
    if (!issue) return false;
    const [owner, repo] = issue.repositoryFullName.split("/");
    const created = await createComment({ owner, repo, number: issue.number, body });
    if (!created) return false;
    setComments((prev) => [...prev, created]);
    onIssueUpdated({ ...issue, commentCount: issue.commentCount + 1 });
    return true;
  }

  async function handleCreateComment() {
    if (!issue || !newCommentBody.trim()) return;
    if (await postComment(newCommentBody)) setNewCommentBody("");
  }

  /**
   * 「リモートセッションで聞く」（#5047）。廃止した「質問する」の代わりに、このIssueのリポジトリを
   * 選んだ状態でリモートセッション画面を開く。起動はせず、稼働中のセッションを使うか新しく
   * 起動するかは画面で選ばせる
   */
  function handleOpenRemoteSession() {
    if (!issue) return;
    openRemoteSessions(issue.repositoryFullName);
  }

  /**
   * ローカルセッションが担当しているIssueの承認欄から押せる3つ（#1903）。
   *
   * **「承認」「修正」をここへ出さないための置き換え。** どちらも`@claude`コメントを投稿するが、
   * `11.local`が付いている間の無人実行は「対応しません」という案内を足して終わるだけで、
   * 走っているセッションにも届かない。
   */
  async function handleApprovalComment(body: string) {
    await postComment(body);
  }

  async function handleDismissCheckUser(text?: string) {
    if (!issue) return;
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
    if (!issue) return;
    // ラベルが既に外れていても、回答した事実は同じなので先に戻す
    scrollToTop(issue.id);
    const labels = withoutCheckUserLabels(issue.labels);
    if (labels.length === issue.labels.length) return;
    onIssueUpdated({ ...issue, labels, checkUserLabeledAt: null });
  }

  async function handleUpdateComment(commentId: string, body: string): Promise<boolean> {
    if (!issue) return false;
    const [owner, repo] = issue.repositoryFullName.split("/");
    const updated = await updateComment({ owner, repo, commentId: Number(commentId), body });
    if (updated) {
      setComments((prev) => prev.map((c) => (c.id === commentId ? updated : c)));
      return true;
    }
    return false;
  }

  async function handleDeleteComment(commentId: string): Promise<boolean> {
    if (!issue) return false;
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
    if (!issue) return false;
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
    if (!issue) return;
    await updateLabelsAndComment(
      labelsAfterApproval(issue.labels),
      approveCommentBody(issue.labels, text),
    );
  }

  async function handleReject(reason: string) {
    setPlanReviewAdditional("");
    if (!issue) return;
    await updateLabelsAndComment(labelsAfterRejection(issue.labels), rejectCommentBody(issue.labels, reason));
  }

  async function handleWithdraw() {
    if (!issue) return;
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
    if (!issue) return;
    await updateLabelsAndComment(labelsAfterRejection(issue.labels), requestContinuationCommentBody());
  }

  if (!issue) {
    return (
      <div className="flex h-full min-w-0 flex-1 items-center justify-center p-8 text-center text-sm text-muted-foreground">
        左の一覧からIssueを選択してください
      </div>
    );
  }

  const currentRepository = repositories.find((repo) => repo.fullName === issue.repositoryFullName);
  // CI・自動マージの判定中は、確認待ちの色・案内を出さない（#6398）。ラベルの操作は`issue`のまま
  const mergeChecksRunning = areIssueMergeChecksRunning(issue.labels, pullRequests);
  const stateLabels = mergeChecksRunning ? withoutCheckUserLabels(issue.labels) : issue.labels;
  const mergeApprovalPending = !mergeChecksRunning && isMergeApprovalPending(issue, comments);
  // 「developへマージ」段の内訳（#2816）。取得済みの対応PRから導くだけなのでGitHub APIは
  // 増えない。**PRを待っている段でだけ**作る（`WorkflowStatusSteps`も同じ確かめ方をするが、
  // 材料を組み立てる手間そのものをここで省く）
  const pullRequestProgress =
    isPullRequestWaitingStatus(resolveProgressStatus(issue))
      ? resolveIssuePullRequestProgress(pullRequests.map(toIssuePullRequestProgressSource))
      : null;
  // 対応PRがまだ分からない間は、内訳の代わりに確認中・取得失敗を出す（#6701）
  const pullRequestFetchState = isPullRequestsChecking
    ? "checking"
    : isPullRequestsFailed
      ? "failed"
      : null;
  // 止まっているPR（CI失敗など）。停止パネルの見出しを原因入りにする（#3144）。
  // ステッパーの内訳と同じPRを指すよう、同じ材料・同じ確かめ方で導く
  const pullRequestStop = isPullRequestWaitingStatus(resolveProgressStatus(issue))
    ? resolvePullRequestStop(pullRequests.map(toIssuePullRequestProgressSource))
    : null;
  // 自動マージされなかった理由（#1631）。マージ待ちのときしか描かないので、ここで常に
  // 解決しておいて上の対応PRセクションとコメント欄のマージ待ちカードへ同じ値を渡す
  const mergeCheckReasons = resolveMergeCheckReasons(comments);
  // 質問Issueをワンボタンで終える導線の表示条件（#1770）。ヘッダーとコメント欄の下の
  // 2か所で同じ値を使い、片方だけ出る状態を作らない
  const canCloseQuestion = canCloseAskRepoQuestion(issue, comments);
  // コメント欄の下の操作列で、どれを主ボタン（塗りつぶし）にするか（#2345）。**入力欄が空か
  // どうかで付け替える**ので、書き始めた時点で強調が「コメント」へ移る
  const composerPrimaryAction = resolveComposerPrimaryAction(
    issue,
    comments,
    newCommentBody.trim().length > 0,
  );
  // コードレビューIssue（#698）の結果。**いちばん新しい結果だけ**をパネルに出す
  const codeReview = isCodeReviewIssue(issue)
    ? {
        report: findLatestCodeReviewReport(comments),
        // 同じ指摘を2回起票しないための照合（#698）。**同じリポジトリの同じタイトル**だけを見る
        // （レビューを回し直すと同じ指摘が返るため、無いと同じIssueが何件も立つ）
        createdFindingIssues: buildCodeReviewFindingIssueIndex(issues, issue.repositoryFullName),
      }
    : null;
  // **トリガーボタンは無効化しない**（#1262）。実行先の選択がダイアログの中にある以上、
  // 押せないとサブPCでの起動まで塞がる。理由はダイアログへ渡し、Actionsの選択肢だけを落とす
  // 押す前に実行先が分かるよう、ボタンの文言を既定の実行先そのものにする（#1262）。
  // 既定の決め方はダイアログ側と同じ関数を使う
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
  // `Ready`のままで、既定の実行先だけがGitHub Actionsへ移るため、「順番待ち」の隣に
  // 押せる「GitHub Actionsで開始」が残っていた。
  // **GitHub Actionsの実行中も同じく出さない**（#2032）。ジョブもセッションも無いまま
  // 「サブPCで開始」だけが残り、Actionsと同じブランチをサブPCが別に進めてしまっていた。
  // 実行状況は既にこの画面が持っている（`useIssueWorkflowRun`）ので、取得口は増やさない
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
  // 主導線（塗りつぶしの「実装を開始」）は`11.local`でも引っ込める（#1815）。ジョブ・セッションが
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
  // 着手後もどちらで動いているかが分かるようにする（#1262）
  // 起動したセッションの様子（#1264）。ジョブの状態表示は「tmuxが立った」までで終わっている
  const issueSession = findSessionForIssue(
    dispatch.sessions,
    issue.repositoryFullName,
    issue.number,
  );
  // 計画への返事待ち（#2061）。**待っている間、端末には承認プロンプトが出ていない**ので、
  // ここが唯一の答える場所になる（切れると従来どおり端末のプロンプトへ戻る）
  // **テストの差し込みや古い応答では欠けうる**ので、無ければ「待っているものは無い」として読む
  // （`use-dispatch-state.ts`の`hasActiveJob`が`manualStepRuns`をこう扱っているのと同じ）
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
  // （`checkUserGuidance`へ渡す同名の式と同じ判定）
  const planDecisionPending = planRequest?.status === "WAITING";
  // 取得が終わるまで「出るはずの欄」の枠を出す（#5471）。該当なしと分かれば消える
  const detailLoading = resolveDetailLoading({
    labels: issue?.labels ?? [],
    dispatchLoaded: dispatch.isLoaded,
    planRequestPresent: Boolean(planRequest),
    artifactsLoaded: isArtifactsLoaded,
    commentsLoading: isLoading,
    planReviewPresent: Boolean(pendingPlanReview),
  });
  // 計画レビュー（G1）が作成中かどうか（#3565）。承認パネルへ表示するのと、
  // `PlanReviewButton`側の状態行が二重にならないよう隠すのとで同じ判定を使う。
  // **`pendingPlanReview`（指摘コメント）が届いた後はfalseにする**——`PlanApprovalPanel`側は
  // 届いた時点で「作成中」の代わりに指摘のカードを出すため、ここも同じ条件でないと
  // 承認パネルには何も出ていないのにボタン側の状態行だけ消える
  const planReviewJob = findPlanReviewJobForIssue(
    dispatch.jobs,
    issue.repositoryFullName,
    issue.number,
  );
  // 指摘コメントの到着では外さない（採否判定中・自動反映中も作成中として扱い、通知・一覧と揃える。#4304）
  const planReviewJobCreating = isPlanReviewAttentionHeld({
    job: planReviewJob,
    now: new Date(),
    isLoaded: dispatch.isLoaded,
    isPlanReason: checkUserReason(issue.labels) === "plan",
  });
  // 質問への回答待ち（#2189）。計画の返事待ちと同じ扱いで、**待っている間、端末には
  // 選択フォームが出ていない**ので、ここが唯一の答える場所になる
  const questionRequest = findQuestionRequestForIssue(
    dispatch.questionRequests ?? [],
    issue.repositoryFullName,
    issue.number,
  );
  // 質問への回答待ちの間だけ（#3686）。回答後3分は結果表示の行が残る（`WAITING`以外）ので、
  // アーティファクトの初期表示位置の出し分けには`WAITING`だけを使う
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
  // 生きているセッションかどうか（#1903）。承認欄の案内を「届かない」と「終了している」で
  // 分けるのに使う（`isSessionWaitingInput`が`ALIVE`でなければfalseを返すのと同じ考え方）
  const sessionAlive = issueSession?.state === "ALIVE";
  // セッションの一覧が届くまでは、確認待ちの案内も承認欄も形を決めない（#1810。#1666と同じ理由）。
  // 取得前の`sessions`は`[]`なので`sessionWaitingInput`は必ずfalseになり、承認欄へ送る案内を
  // 出してからRemote Controlの案内へ書き換わっていた
  const sessionStatePending = !dispatch.isLoaded;
  // 「いまは実施しない」（#2398）。**判定は一覧と同じ`findActiveIssueSnooze`**で、
  // 一覧から消えているのに詳細では保留中と出ない、という食い違いが起きないようにする
  const snoozeTarget: SnoozeTarget | null = snoozes
    ? { kind: "issue", repositoryFullName: issue.repositoryFullName, number: issue.number }
    : null;
  const activeSnooze = snoozes
    ? findActiveIssueSnooze(snoozes, issue, snoozeNow)
    : null;
  const executionTarget = resolveIssueExecutionTarget({
    repositoryFullName: issue.repositoryFullName,
    issueNumber: issue.number,
    labels: issue.labels,
    jobs: dispatch.jobs,
    sessions: dispatch.sessions,
  });
  // 予約実行に積まれているか（#2866）。**判定は一覧のチップと同じ引き当て表**で、
  // 一覧では今夜と出ているのに詳細では何も出ない、という食い違いが起きないようにする
  const nightlyRunMark = findScheduledRunQueuedMark(nightlyRunQueued, issue.id);
  // 手作業が「あなたの作業」か（#6734）。一覧・スマホ詳細と同じ判定
  const manualStepTurn = isUserManualStepTurn({
    issue,
    blocked: (manualStepPrerequisites.summary?.blocking.length ?? 0) > 0,
    sessionAlive: issueSession?.state === "ALIVE",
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
  // 現在状態と次の操作（#4425）。一覧の行・スマホ詳細と同じ`resolveIssueAttention`の結果
  const attention = resolveIssueDetailAttentionFromState({
    issue,
    session: issueSession,
    dependencyWaits: dispatch.dependencyWaits,
    planDecisionPending,
    questionAnswerPending,
    commandApprovalPending: commandApprovals.length > 0,
    mergeApprovalPending,
    planReviewCreating: planReviewJobCreating,
    stateLoaded: dispatch.isLoaded,
    reserved: nightlyRunMark !== null,
    manualStepTurn,
    dispatch,
  });
  // 「起動コマンドをコピー」は、対象リポジトリがローカル起動プロトコルに適合しているときだけ
  // 出す（#1073）。貼った先で受け口が止まるだけの選択肢を並べないため。
  const localSessionCommand = canStartLocalSession(currentRepository?.hasLocalStartScript)
    ? buildLocalSessionCommand(issue.repositoryFullName, issue.number)
    : null;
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
  // 確認待ちのときに、次にどこの何を押せばよいかを上部から案内する（#1663）。行き先の判定に
  // マージ待ちかどうかと対応PRセクションの有無が要るため、解決はここで行う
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
      badgeReason: planReviewJobCreating ? null : checkUserReason(stateLabels),
      noticeShown: isCheckUserNoticeShownInStatus(checkUserGuidance),
    });

  // 確認待ちの種類と背景（#6677・#6815）。スマホの全画面と同じ判定
  const checkKind = resolveCheckFlowIssueKind({
    questionPending: questionAnswerPending,
    planPending: planDecisionPending,
    commandPending: commandApprovals.length > 0,
    secretPending: false,
    permissionPending: issueSession ? describeSessionPermission(issueSession) !== null : false,
    mergePending: mergeApprovalPending,
    reason: checkUserReason(stateLabels),
    leftoverReason: resolveLeftoverViewReason(issue),
  });
  const checkContext = resolveCheckContext([
    questionAnswerPending ? questionRequest.context : null,
    planDecisionPending ? planRequest.plan : null,
    ...comments.slice(-3).reverse().map((comment) => comment.body),
  ]);

  return (
    // 本文・コメントの中のclaude.aiリンクもプレビューへ差し替えるので、詳細の全体を包む（#2154）
    <ArtifactPreviewProvider artifacts={artifacts}>
    <div className="relative flex h-full min-w-0 flex-1 flex-col overflow-hidden">
      <div
        ref={scrollContainerRef}
        data-scroll-container
        className="flex-1 overflow-y-auto overscroll-contain"
      >
        {/* ヘッダーはスクロールしても残る（#1577）。中身の状態はここでは持たず、
            操作ボタンだけを渡す */}
        <IssueDetailHeader
          issue={issue}
          onSelectRepository={onSelectRepository}
          /* 予約実行に積まれている注釈（#2866）。開始ボタンと同じヘッダーの中に
             置き、押す直前に読めるようにする。積まれていなければ何も描かない */
          notice={
            nightlyRunMark ? (
              <NightlyRunNotice
                mark={nightlyRunMark}
                onOpenNightlyRun={onOpenNightlyRun}
                onCancel={onCancelNightlyRun}
              />
            ) : null
          }
          actions={
            <>
              {/* PRのマージ・クローズはPR詳細の操作なので、ここにも対応PR一覧にも置かない
                  （#3333）。対応PR一覧の各行からPR詳細を開く */}
              {showStartDialog && (
                <StartImplementationDialog
                  issue={issue}
                  onIssueUpdated={onIssueUpdated}
                  onCommentCreated={(comment) => setComments((prev) => [...prev, comment])}
                  onNightlyRunQueued={onNightlyRunQueued}
                  includeDispatchTargets
                  dispatch={dispatch}
                  comments={comments}
                  localSessionCommand={localSessionCommand}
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
              {canCloseQuestion && (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={isSubmitting}
                  onClick={handleCloseQuestion}
                >
                  <XCircle />
                  回答を確認してクローズ
                </Button>
              )}
              {/* DeskMiniへ積んだジョブの状態（順番待ち・起動中・失敗）を出す場所（#1248）。
                  起動ボタンは「実装を開始」のトリガーが出ていないときだけ出す（#1349）。
                  あちらの文言は既定の実行先そのもの（#1262）なので、両方出すと
                  「DeskMiniで開始」が2つ並ぶ。もう走っているIssueではどちらも出さない（#1667）。
                  `11.local`だけが付いている状態（#1815）ではここが唯一の起動導線になる
                  ——主導線は引っ込めるが、落ちたセッションの立て直しまで塞がない */}
              <StartLocalSessionButton
                issue={issue}
                onIssueUpdated={onIssueUpdated}
                showStartButton={!showStartDialog && !executionPending}
                showJobStatus={false}
                dispatch={dispatch}
              />
              {/* 主操作（開始・質問）と同じ大きさで並べない（#1577）。常時出る補助的な導線なので
                  アイコンだけにして、主操作の位置が折り返しで動くのを減らす */}
              <Button variant="outline" size="icon" aria-label="GitHubで開く" title="GitHubで開く" asChild>
                <a href={issue.htmlUrl} target="_blank" rel="noreferrer">
                  <ExternalLink />
                </a>
              </Button>
              <Button
                variant="outline"
                size="icon"
                className="xl:hidden"
                aria-label="プロパティ"
                onClick={() => setIsPropertiesOpen(true)}
              >
                <SlidersHorizontal />
              </Button>
              {/* 開閉を持つのは、保留を選んだ時点でこのメニューも閉じるため（#2458）。
                  「いまは実施しない」はメニューを開いたまま選択肢を出すので、選び終えても
                  メニューだけが開きっぱなしで残っていた */}
              <DropdownMenu open={isMoreMenuOpen} onOpenChange={setIsMoreMenuOpen}>
                <DropdownMenuTrigger asChild>
                  <Button variant="outline" size="icon" aria-label="操作メニュー">
                    <MoreHorizontal />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-fit min-w-0">
                  <DropdownMenuItem
                    className="whitespace-nowrap text-xs"
                    onSelect={() => onCreateFollowupIssue(issue)}
                  >
                    <FilePlus2 className="size-3.5" />
                    引き継いでIssueを作成
                  </DropdownMenuItem>
                  {/* このIssueの詳細をIssueDeck内で開くリンク（#5091）。コピー結果を見せるためメニューは閉じない */}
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
                  {/* 「いまは実施しない」（#2398）。**保留中は帯の側に操作があるので出さない**
                      ——同じ画面の2か所に同じ操作を置くと、どちらが効いているのか読めない */}
                  {snoozeTarget && onSnooze && !activeSnooze && (
                    <SnoozeMenu
                      target={snoozeTarget}
                      onSnooze={(target, until) => {
                        setIsMoreMenuOpen(false);
                        onSnooze(target, until);
                      }}
                      now={snoozeNow}
                      align="start"
                    >
                      <DropdownMenuItem
                        className="whitespace-nowrap text-xs"
                        /* メニューを閉じずに保留の選択肢を開く（`onSelect`の既定は閉じる） */
                        onSelect={(event) => event.preventDefault()}
                      >
                        <Clock className="size-3.5" />
                        いまは実施しない
                      </DropdownMenuItem>
                    </SnoozeMenu>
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
            </>
          }
        />

        {/* 保留中であることと、いつ戻るか（#2398）。**一覧から消えた項目を開いたとき、
            なぜ数に入っていないのかが分かるのはここだけ** */}
        {snoozeTarget && onSnooze && onUnsnooze && (
          <SnoozedItemNotice
            entry={activeSnooze}
            target={snoozeTarget}
            onSnooze={onSnooze}
            onUnsnooze={onUnsnooze}
            now={snoozeNow}
          />
        )}

        <div className="flex flex-col gap-3 p-4">
          <IssueDetailLayout
            title={
              <IssueDetailTitle
                mergeChecksRunning={mergeChecksRunning}
                issue={issue}
                implementationAgent={
                  issueSession ? resolveIssueImplementationAgent(issueSession) : null
                }
                checkUserGuidance={checkUserGuidance}
                planReviewCreating={planReviewJobCreating}
              />
            }
            status={
              <>
              {/* 進捗・ジョブ・セッション・回答待ち・実行キャンセルを1枚に集約する（#1577）。
                  走っているものが1つも無いIssueでは何も描かない */}
              {issue.parentRunChild && (
                <div className="rounded-lg border bg-card px-3 py-2 text-sm">
                  <ParentRunChildBadge mark={issue.parentRunChild} showReason />
                </div>
              )}
              {attention && !attentionCovered && !isAttentionMutedByCheckUser(attention, isApprovalPending(stateLabels)) && <IssueAttentionLine attention={attention} className="rounded-lg border bg-card px-3 py-2 text-sm" />}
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
                planReviewCreating={planReviewJobCreating}
                handoff={{
                  comments,
                  claudeLocalModel,
                  codexModel,
                  onCommentCreated: (comment) => setComments((prev) => [...prev, comment]),
                }}
              />

              {/* 停滞したセッションの復旧（#2886）。**質問・計画より上**に置く——停滞している間は
                  質問も計画も進まないので、このIssueで最初に片付ける必要がある操作になる。
                  停滞していなければ`SessionStallPanel`自身が何も描かない */}
              <SessionStallPanel session={issueSession} dispatch={dispatch} />

              {/* PRのレビュー指摘をこのIssueのセッションで直す（#5493）。「作業を再開」は指摘を
                  渡さない再開なので、指摘が残っているPRがあるときだけ、指摘と結びついた入口を別に出す */}
              <IssueReviewFixBand
                repositoryFullName={issue.repositoryFullName}
                issueNumber={issue.number}
                pullRequests={pullRequests}
                session={issueSession}
                comments={comments}
                onRequested={() => void refreshComments()}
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
                  idPrefix="work-pc"
                />
              )}

              {/* 手作業Issueの状態と、あなたの作業・主操作（#1280・#4426）。**状態カードの直後・質問パネルの
                  直前**に置く——いま必要な行動を最初に見せ、確認の依頼はすぐ下の質問パネルで答える */}
              {canCompleteManualStep(issue) && (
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
                />
              )}
              </>
            }
            decision={
              <>
              {/* 確認待ちの背景3項目（#6677）。下の回答・承認の枠と同じ順（背景→中身→操作）にそろえる */}
              {(isApprovalPending(stateLabels) || answerPending || planDecisionPending) && (
                <div className="flex flex-col gap-2">
                  <p className="text-sm font-semibold text-amber-700 dark:text-amber-400">
                    {CHECK_FLOW_KIND_LABEL[checkKind]}
                  </p>
                  <CheckContextCard
                    context={checkContext}
                    defaultEffect={CHECK_FLOW_KIND_EFFECT[checkKind]}
                    fallbackBody={issue.bodyOmitted ? null : issue.body}
                    fallbackComment={pickFallbackComment(comments)}
                  />
                </div>
              )}

              {/* 計画なしの質問待ちのアーティファクト（#3686）。`25.artifact-required`で計画を
                  挟まないときは見た目の承認を質問で待つので、計画承認待ちと同じく**承認する場所の
                  すぐ上**へ独立カードを出す（判断材料を先に見せる。計画承認待ちでは下記の位置） */}
              {questionAnswerPending && !planDecisionPending && (
                <IssueArtifactPanel artifacts={artifacts} isFailed={isArtifactsFailed} onReload={reloadArtifacts} />
              )}

              {/* 質問の回答（#2189）。**セッション表示のすぐ下**に置く——計画パネルよりも上
                  （アーティファクトは、質問待ちのときだけこの上に出る。#3686） */}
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
                  {/* **質問が変われば作り直す**（#2158と同じ理由。Issue詳細はIssueを切り替えても
                      マウントされたままなので、`key`が無いと選んだ内容が次の質問へ持ち越される） */}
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

              {/* アーティファクト（#2154・#2860・#2926）。**計画承認待ちの間だけ計画パネルのすぐ上**に
                  置く——`25.artifact-required`の基本形は「計画と見た目を1回のやり取りで承認する」
                  なので、承認する場所の隣に見た目への入口が要る。承認するかどうかを判断する材料
                  （見た目）が、判断そのもの（計画の承認）より先に目に入るようにする。承認後の本来の
                  置き場所は対応PRの並びの上側（下記）で、ここに出すのは初めて見るときに見逃されない
                  ようにするための一時的な位置。畳めるセクションではなく独立したカード（#2190） */}
              {planDecisionPending && (
                <IssueArtifactPanel artifacts={artifacts} isFailed={isArtifactsFailed} onReload={reloadArtifacts} />
              )}

              {detailLoading.artifacts && <DetailLoadingCard label="アーティファクトを取得中…" tall />}

              {detailLoading.plan && <DetailLoadingCard label="計画を確認中…" />}


              {/* 計画の承認・修正（#2061）。**セッション表示のすぐ下・対応PRより上**に置く。
                  待っている間セッションは止まっているので、このIssueで今いちばん急ぐ操作になる */}
              {planRequest && (
                <div {...checkUserTargetProps("plan")}>
                  {/* **計画が変われば作り直す**（#2158）。Issue詳細はIssueを切り替えても
                      マウントされたままなので、`key`が無いと押した結果や書きかけの修正本文が
                      次の計画へ持ち越される */}
                  <PlanApprovalPanel
                    key={planRequest.id}
                    request={planRequest}
                    session={issueSession}
                    dispatch={dispatch}
                    onCheckUserResolved={handleCheckUserResolved}
                    planReview={pendingPlanReview}
                    planReviewNotice={planReviewNotice}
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


              {/* 無人実行の計画への計画レビュー（#3554）。計画承認パネルが出ない経路なので、同じ
                  位置（対応PRより上）へカードだけを出し、送るのは承認欄の「修正」と同じ`@claude`
                  コメント（`handleReject`）。**ローカルの計画では出さない**——計画承認パネルの中にも
                  同じカードがあり、送信ボタンが2つ並ぶ */}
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
                    approveHint="下の承認欄の「承認」を押す"
                    disabled={isSubmitting}
                    isSubmitting={isSubmitting}
                    additional={planReviewAdditional}
                    onAdditionalChange={setPlanReviewAdditional}
                    onSubmit={handleReject}
                  />
                )}

              {/* コードレビューの結果（#698）。**本文より上に置く**——レビューIssueの本文は
                  「何を見るか」の指定だけで、読みたいのは結果の方 */}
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
                  idPrefix="pc"
                />
              )}
              </>
            }
            overview={
              <>
              {/* 説明とコメントだけが本来の見出しの重さを持つ（#1577）。補助情報（対応PR・
                  子Issue）は畳めるセクションの小さなラベルにしてあり、形で主従が読み取れる */}
              <div>
                <div className="mb-2 flex items-center justify-between gap-2">
                  <h2 className="text-base font-semibold">説明</h2>
                  {/* 本文にタスクリストがあるときだけ進捗を出す。手作業Issueの「やること」を
                      消し込みながら進めるための目印（#1486） */}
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
                {/* 子イシューの進捗（#1340）。畳んでいても完了率は見えるようにする */}
                {/* 親Issueの自動実行（#4536）。出すかどうかは計画（#4535）の有無で決まる（パネル自身が計画の無い親では何も描かない）。
                    GitHubのサブIssue未紐付けは計画登録時の警告で、開始可否の条件にはしない */}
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
            /* 対応PR（#1288・#1339・#4440）。マージ待ち・PR失敗のときだけ判断材料の末尾へ上がる */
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
                <div className="mb-3 flex items-center justify-between">
                  <h2 className="text-base font-semibold">
                    コメント <span className="text-muted-foreground">{issue.commentCount}</span>
                  </h2>
                </div>
                {isCommentsStale && (
                  <p className="mb-2 text-xs text-muted-foreground">
                    最新のコメントを取得できませんでした。保存した内容を表示しています。
                  </p>
                )}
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
                  approvalPending={isApprovalPending(stateLabels)}
                  checkUserReason={checkUserReason(stateLabels)}
                  localSessionNotice={
                    executionTarget.expectsActionsRun ? undefined : sessionWaitingInput ? (
                      <LocalSessionWaitingInputNotice
                        session={issueSession}
                        planDecisionPending={planRequest?.status === "WAITING"}
                        questionAnswerPending={questionAnswerPending}
                      />
                    ) : (
                      <LocalSessionApprovalNotice session={issueSession} />
                    )
                  }
                  planReviewAction={
                    /* 計画の承認待ちのときだけ出す（#1855）。**自動起動が主経路**で、ここは
                       走らなかったとき・計画を直してもう一度かけたいときの入口 */
                    checkUserReason(issue.labels) === "plan" ? (
                      <PlanReviewButton
                        issue={issue}
                        dispatch={dispatch}
                        // 承認パネル側に同じ「作成中」表示が出ているときだけ隠す（#3565）。
                        // 失敗・見送り等の理由はここでしか出ないため消さない
                        hideStatus={planReviewJobCreating}
                      />
                    ) : undefined
                  }
                  sessionWaitingInput={sessionWaitingInput}
                  sessionStatePending={sessionStatePending}
                  localSession={!executionTarget.expectsActionsRun}
                  sessionAlive={sessionAlive}
                  qaAnswerPending={qaAnswerPending}
                  onComment={handleApprovalComment}
                  onOpenRemoteSession={handleOpenRemoteSession}
                  onDismissCheckUser={handleDismissCheckUser}
                  mergeApprovalPending={mergeApprovalPending}
                  hasPullRequestSection={visiblePullRequestLinks.length > 0}
                  pullRequestStop={pullRequestStop}
                  workflowRun={workflowRun}
                  workflowRunCommentId={workflowRunCommentId}
                  onApprove={handleApprove}
                  onReject={handleReject}
                  onWithdraw={handleWithdraw}
                  onRequestContinuation={handleRequestContinuation}
                  isApproving={isSubmitting}
                  isRejecting={isCommentSubmitting}
                  isWithdrawing={isSubmitting}
                  isRequestingContinuation={isCommentSubmitting}
                  commentSummary={commentSummary}
                />

                <div className="mt-4 flex flex-col gap-2">
                  {/* ローカルで走っているIssueでは、ここへ書いたコメントがセッションへ届かない
                      （#1287）。承認欄の案内（#1264）は承認待ちのときしか出ないが、届かないのは
                      承認コメントに限らないため、入力欄そのものにも出す */}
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
                  <div className="flex flex-wrap items-center justify-end gap-2">
                    {/* Ctrl+Enterの宛先は常に「コメント」（クローズには割り当てない・#2345） */}
                    <span className="mr-auto text-xs text-muted-foreground">
                      <kbd className="rounded border bg-muted px-1 py-0.5 font-mono text-[0.7rem]">
                        Ctrl
                      </kbd>
                      <span className="mx-0.5">+</span>
                      <kbd className="rounded border bg-muted px-1 py-0.5 font-mono text-[0.7rem]">
                        Enter
                      </kbd>
                      <span className="ml-1">
                        でコメント
                      </span>
                    </span>
                    {canCreateFollowupFromComment(issue) && (
                      <Button variant="outline" onClick={() => onCreateFollowupIssue(issue)}>
                        <FilePlus2 />
                        引き継いでIssueを作成
                      </Button>
                    )}
                    {/* 廃止した「質問する」（#5047）の代わり。リポジトリについて聞きたいことは、
                        このIssueのリポジトリを選んだリモートセッション画面へ渡す */}
                    <Button
                      variant="outline"
                      onClick={handleOpenRemoteSession}
                    >
                      <TerminalSquare />
                      リモートセッションで聞く
                    </Button>
                    {/* 回答を読み終えた過去の質問Issueでは、主ボタンを「回答を確認してクローズ」へ
                        譲り、「コメント」は枠なしまで沈める（#1770・#2345） */}
                    <Button
                      variant={composerPrimaryAction === "comment" ? "default" : "ghost"}
                      onClick={handleCreateComment}
                      disabled={!newCommentBody.trim() || isCommentSubmitting || isImageUploading}
                    >
                      {isCommentSubmitting && <Loader2 className="animate-spin" />}
                      {isCommentSubmitting ? "送信中..." : "コメント"}
                    </Button>
                    {/* 回答を読み終えた位置に出口を置く（#1770）。ヘッダーにも同じ操作があるが、
                        コメントを読み進めるとそちらは押す対象として遠い。書きかけがあるときは
                        主ボタンを「コメント」へ譲って枠線まで下がる（#2345） */}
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
      </div>

      <Sheet open={isPropertiesOpen} onOpenChange={setIsPropertiesOpen}>
        <SheetContent className="w-80">
          <SheetHeader>
            <SheetTitle>プロパティ</SheetTitle>
          </SheetHeader>
          <IssuePropertiesPanel
            issue={issue}
            repositories={repositories}
            onIssueUpdated={onIssueUpdated}
            onIssueMoved={onIssueMoved}
          />
        </SheetContent>
      </Sheet>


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
    </div>
    </ArtifactPreviewProvider>
  );
}
