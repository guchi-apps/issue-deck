"use client";

import { useCallback, useEffect, useMemo, useState, type ComponentProps } from "react";

import { CodeReviewDialog } from "@/components/dashboard/code-review-dialog";
import { NewAppDialog } from "@/components/dashboard/new-app-dialog";
import { BranchFlowView } from "@/components/dashboard/branch-flow-view";
import {
  CheckUserToastViewport,
  type CheckUserToastItem,
} from "@/components/dashboard/check-user-toast-viewport";
import { CreateIssueDialog } from "@/components/dashboard/create-issue-dialog";
import { BulkCreateCodeReviewIssuesDialog } from "@/components/dashboard/bulk-create-code-review-issues-dialog";
import { selectDependencyWaitingIssueIds } from "@/lib/dispatch/dependency-wait";
import type { AppSettingsValues } from "@/components/dashboard/settings/execution-settings-section";
import { SettingsDialog } from "@/components/dashboard/settings/settings-dialog";
import type { SettingsSectionKey } from "@/components/dashboard/settings/settings-sections";
import { EditIssueDialog } from "@/components/dashboard/edit-issue-dialog";
import { DeployFailureFixIssueContext } from "@/components/dashboard/deploy-failure-alert";
import { GithubReferenceNavigationProvider } from "@/components/dashboard/github-reference-navigation";
import { IssueDetail } from "@/components/dashboard/issue-detail";
import { IssueList } from "@/components/dashboard/issue-list";
import { MergePendingPullRequests } from "@/components/dashboard/merge-pending-pull-requests";
import { CheckFlowOverlay } from "@/components/dashboard/check-flow/check-flow-overlay";
import { CheckFlowPublication } from "@/components/dashboard/check-flow/check-flow-publication";
import { CheckFlowPullRequest } from "@/components/dashboard/check-flow/check-flow-pull-request";
import { AppBadgeSync } from "@/components/dashboard/app-badge-sync";
import { NotificationProvider } from "@/components/dashboard/notification-state";
import { IssuePropertiesPanel } from "@/components/dashboard/issue-properties-panel";
import {
  MobileBottomNav,
  type MobileBottomNavTab,
} from "@/components/dashboard/mobile-bottom-nav";
import { MobileFlowScreen } from "@/components/dashboard/mobile/mobile-flow-screen";
import { MobileUsageScreen } from "@/components/dashboard/mobile/mobile-usage-screen";
import { MobileHomeScreen } from "@/components/dashboard/mobile/mobile-home-screen";
import { MobileIssueDetail } from "@/components/dashboard/mobile/mobile-issue-detail";
import { MobileIssuesScreen } from "@/components/dashboard/mobile/mobile-issues-screen";
import { MobileRepoIssuesScreen } from "@/components/dashboard/mobile/mobile-repo-issues-screen";
import { MobileReposScreen } from "@/components/dashboard/mobile/mobile-repos-screen";
import { MobilePullRequestDetailScreen } from "@/components/dashboard/mobile/mobile-pull-request-detail-screen";
import { MobilePullRequestsScreen } from "@/components/dashboard/mobile/mobile-pull-requests-screen";
import { MobileSettingsScreen } from "@/components/dashboard/mobile/mobile-settings-screen";
import { getRepoIssueSuggestions } from "@/components/dashboard/mention-textarea";
import { PullRequestDetail } from "@/components/dashboard/pull-request-detail";
import { PullRequestDetailDialog } from "@/components/dashboard/pull-request-detail-dialog";
import { PullRequestList } from "@/components/dashboard/pull-request-list";
import { ResizeHandle } from "@/components/dashboard/resize-handle";
import { MobilePreviewScreen } from "@/components/dashboard/mobile/mobile-preview-screen";
import { MobileNightlyRunScreen } from "@/components/dashboard/mobile/mobile-nightly-run-screen";
import { MobileReleaseHistoryScreen } from "@/components/dashboard/mobile/mobile-release-history-screen";
import { PreviewOpenProvider } from "@/components/dashboard/preview-open-button";
import { PreviewPanel } from "@/components/dashboard/preview-panel";
import { NightlyRunPanel } from "@/components/dashboard/nightly-run-panel";
import { ClaudeUsageGauge } from "@/components/dashboard/claude-usage-gauge";
import { MobileDispatchStatusButton } from "@/components/dashboard/mobile/mobile-dispatch-status-button";
import { SecretSettingsContext, type SecretSettingsTarget } from "@/components/dashboard/secret-input-link";
import { MobileSettingsButton, MobileSettingsContext } from "@/components/dashboard/mobile/mobile-settings-button";
import { RemoteSessionView } from "@/components/dashboard/remote-session-view";
import { IdeasPanel } from "@/components/dashboard/ideas-panel";
import { IosExtensionsPanel } from "@/components/dashboard/ios-extensions-panel";
import type { IosFixIssueOrigin } from "@/components/dashboard/ios-release-group-panel";
import type { IosDistributionFixIssueDraft } from "@/lib/ios-distribution-failure";
import { useIdeasCount } from "@/hooks/use-ideas";
import { useIosExtensionsCount } from "@/hooks/use-ios-extensions";
import { resolveNavCount } from "@/lib/nav-count-value";
import { ReleaseHistoryPanel } from "@/components/dashboard/release-history-panel";
import {
  SESSION_USAGE_PERIODS,
  SessionUsagePanel,
} from "@/components/dashboard/session-usage-panel";
import { SidebarNav } from "@/components/dashboard/sidebar-nav";
import { TopBar, type TopBarAiSearch } from "@/components/dashboard/topbar";
import { useBranchFlow } from "@/hooks/use-branch-flow";
import { useBranchFlowHistory } from "@/hooks/use-branch-flow-history";
import { useSessionUsage } from "@/hooks/use-session-usage";
import { useNightlyRun } from "@/hooks/use-nightly-run";
import { useCheckUserToastEnabled } from "@/hooks/use-check-user-toast-enabled";
import { useShowReservedIssues } from "@/hooks/use-show-reserved-issues";
import { useReleaseHistory } from "@/hooks/use-release-history";
import { useDeployStatus } from "@/hooks/use-deploy-status";
import { useCheckFlow } from "@/hooks/use-check-flow";
import { useDispatchState } from "@/hooks/use-dispatch-state";
import { useSnoozes } from "@/hooks/use-snoozes";
import { useGroupByRepo } from "@/hooks/use-group-by-repo";
import { useCanGoBackInApp, useHistoryNavigation } from "@/hooks/use-history-navigation";
import { useIssueAiSearch } from "@/hooks/use-issue-ai-search";
import { useIssueBodies } from "@/hooks/use-issue-bodies";
import { useIssueFilters } from "@/hooks/use-issue-filters";
import { useIssuePolling } from "@/hooks/use-issue-polling";
import { useMediaQuery } from "@/hooks/use-media-query";
import { useMobileScreen } from "@/hooks/use-mobile-screen";
import { FULL_SCREEN_SETTINGS_CLASS } from "@/components/dashboard/settings/full-screen-settings";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { useNow } from "@/hooks/use-now";
import { usePullRequests } from "@/hooks/use-pull-requests";
import { usePushDeliveryState } from "@/hooks/use-push-delivery";
import { usePushNotificationCleanup } from "@/hooks/use-push-notification-cleanup";
import { usePullRequestDetail } from "@/hooks/use-pull-request-detail";
import { usePersistedState } from "@/hooks/use-persisted-state";
import { useReferenceNavigation } from "@/hooks/use-reference-navigation";
import { useResizableWidth } from "@/hooks/use-resizable-width";
import type {
  AppAiModel,
  ClaudeLocalModelSetting,
  ClaudeLocalModel,
  ClaudeModel,
  CodexModelSetting,
  CodexLocalModel,
  DefaultDispatchAgent,
  GithubActionsAgent,
  ModelPickEngine,
  PlanReviewAgent,
} from "@/lib/app-settings";
import {
  ISSUE_LIST_PULL_REQUEST_POLL_INTERVAL_MS,
  PULL_REQUEST_POLL_INTERVAL_MS,
  normalizeAutoRefreshInterval,
  shorterAutoRefreshInterval,
  type AutoRefreshIntervalMs,
} from "@/lib/auto-refresh";
import {
  buildBranchFlow,
  latestReleaseMergedAtByRepository,
  orderRepositoriesBySelection,
} from "@/lib/branch-flow";
import { mergeHistoryPullRequests } from "@/lib/branch-flow-history";
import { selectCheckUserRunningIssueIds } from "@/lib/check-user-attention";
import {
  checkFlowKey,
  parseCheckFlowKey,
  type CheckFlowKey,
} from "@/lib/check-flow/queue";
import { selectPlanReviewCreatingIssueIds } from "@/lib/dispatch/plan-review-list-state";
import { summarizeRemoteSessionNav } from "@/lib/dispatch/remote-session-rules";
import { selectReservedIssueIdsToHide, selectScheduledRunQueuedMarks } from "@/lib/nightly-run";
import { findActiveSnooze, selectSnoozedIssueIds } from "@/lib/snooze";
import {
  isMergeCheckUser,
  resolveCheckUserToasts,
  type PendingCheckUserToast,
} from "@/lib/check-user-notification";
import { buildPullRequestId, type GithubReference } from "@/lib/github-reference";
import { subscribeIssueCreated } from "@/lib/issue-broadcast";
import { buildFollowupIssueBodyPrefix, buildFollowupIssueTitlePrefix } from "@/lib/github/followup-issue";
import {
  buildCodeReviewFindingIssueDraft,
  isCodeReviewIssue,
  type CodeReviewFinding,
} from "@/lib/github/code-review";
import { buildPullRequestFixIssueDraft } from "@/lib/github/pull-request-release-fix-issue";
import {
  buildReleaseVerificationFixIssueDraft,
  type ReleaseVerificationRow,
} from "@/lib/github/release-verification";
import {
  buildInfraConfigIssueDraft,
  type InfraConfigTarget,
} from "@/lib/infra-config-repos";
import { appendPrerequisiteReference } from "@/lib/manual-step-prerequisites";
import { ISSUE_SEARCH_CANDIDATE_LIMIT } from "@/lib/claude/limits";
import { buildIssueListScrollKey } from "@/lib/issue-list-scroll";
import { resolveProgressStatus } from "@/lib/issue-progress";
import { isPullRequestWaitingStatus } from "@/lib/issue-pull-request-progress";
import {
  applyIssueFilters,
  computeLabelSummary,
  computeNavCountsForFilters,
  detectNewlyCheckUserIssues,
  filterIssuesByView,
  getAssigneeOptions,
  hasIgnoredIssueFilters,
  reconcileIssues,
  replaceMovedIssue,
  resolveFiltersForView,
  selectNavViewIssues,
  sortIssues,
  UNFILTERED_ISSUE_FILTERS,
  upsertIssue,
} from "@/lib/issue-stats";
import { resolveBottomNavTab } from "@/lib/mobile-nav-tab";
import { extractSearchTokens, parseSearchQuery } from "@/lib/search-query";
import { getPullRequestView } from "@/lib/pull-request-views";
import { getNavViewPcLabel, navViewIgnoresIssueFilters } from "@/lib/nav-views";
import { ActiveLabelChips } from "@/components/dashboard/active-label-chips";
import {
  computeIssuePrerequisiteReadiness,
  computeManualStepReadiness,
} from "@/lib/manual-step-attention";
import { countMergePendingAttention } from "@/lib/merge-pending-attention";
import { computeYourTurn, type PublishEntry, type ReleaseNeed } from "@/lib/your-turn";
import {
  YOUR_TURN_LABEL,
  YourTurnOtherLists,
  YourTurnPinnedRows,
  type YourTurnKind,
  type YourTurnOtherList,
} from "@/components/dashboard/your-turn-list";
import { MobileYourTurnScreen } from "@/components/dashboard/mobile/mobile-your-turn-screen";
import { CountPlaceholder } from "@/components/dashboard/nav-count";
import { publishScreenHref } from "@/lib/publish-flow/branch";
import { recordHistoryPush } from "@/lib/history-stack";
import type { NavCountValue } from "@/lib/nav-count-value";
import type { YourTurnCardData } from "@/components/dashboard/your-turn-card";
import type { BranchViewMode } from "@/lib/branch-view-visibility";
import { selectVisibleIssues } from "@/lib/repository-visibility";
import { buildReleaseCheckIndex, countUncheckedReleases } from "@/lib/release-check";
import { selectVisibleReleaseHistory } from "@/lib/release-history";
import {
  applyOptimisticMerges,
  checkUserIssueKeys,
  computePullRequestNavCounts,
  filterPullRequestsByView,
  resolvePullRequestViewFor,
  pullRequestsAwaitingUserMerge,
  isIssueAwaitingMerge,
  mergePendingIssueKeys,
  pullRequestsCountedAsCheckUser,
  pullRequestsWaitingForMergeChecks,
  splitSnoozedPullRequests,
  resolvePullRequestHeader,
  type OptimisticMerge,
} from "@/lib/pull-request-list";
import type { Issue, NavViewId } from "@/types/issue";

import type { PullRequestSummary, PullRequestViewId } from "@/types/pull-request";
import type { ConnectedRepository } from "@/types/repository";
import type { CurrentUser } from "@/types/user";

// 確認待ちトーストが積み上がりすぎないよう、直近分だけ表示する（#852）
const MAX_CHECK_USER_TOASTS = 4;

type IssueDeckShellProps = {
  currentUser: CurrentUser | null;
  repositories: ConnectedRepository[];
  issues: Issue[];
  autoRetryLimit: number;
  aiExecutionProvider: import("@/lib/app-settings").AiExecutionProvider;
  aiProviderOverrides: import("@/lib/execution-flow-settings").AiProviderOverrides;
  claudeModel: ClaudeModel;
  githubActionsAgent: GithubActionsAgent;
  githubActionsCodexModel: CodexLocalModel;
  claudeModelAssist: ClaudeModel;
  claudeLocalModel: ClaudeLocalModelSetting;
  codexModel: CodexModelSetting;
  defaultDispatchAgent: DefaultDispatchAgent;
  planReviewAgentForClaude: PlanReviewAgent;
  planReviewAgentForCodex: PlanReviewAgent;
  planReviewClaudeModel: ClaudeLocalModel;
  planReviewCodexModel: CodexLocalModel;
  dispatchFailoverEnabled: boolean;
  dispatchFailoverThresholdPercent: number;
  appAiModel: AppAiModel;
  appAiModelReasoning: AppAiModel;
  modelPickEngine: ModelPickEngine;
  dispatchConcurrency: number;
  /** `issues`をサーバー側で取った時刻（#1797）。一覧のヘッダーの「HH:MM時点」の初期値になる */
  issuesFetchedAt: string;
};

/** 承認待ち・作業待ちのタブに出す件数。取得前は0にしない */
function renderTurnCount(value: NavCountValue) {
  return typeof value === "string" ? <CountPlaceholder state={value} /> : value;
}

export function IssueDeckShell({
  currentUser,
  repositories: initialRepositories,
  issues: initialIssues,
  issuesFetchedAt,
  autoRetryLimit: initialAutoRetryLimit,
  aiExecutionProvider: initialAiExecutionProvider,
  aiProviderOverrides: initialAiProviderOverrides,
  claudeModel: initialClaudeModel,
  githubActionsAgent: initialGithubActionsAgent,
  githubActionsCodexModel: initialGithubActionsCodexModel,
  claudeModelAssist: initialClaudeModelAssist,
  claudeLocalModel: initialClaudeLocalModel,
  codexModel: initialCodexModel,
  defaultDispatchAgent: initialDefaultDispatchAgent,
  planReviewAgentForClaude: initialPlanReviewAgentForClaude,
  planReviewAgentForCodex: initialPlanReviewAgentForCodex,
  planReviewClaudeModel: initialPlanReviewClaudeModel,
  planReviewCodexModel: initialPlanReviewCodexModel,
  dispatchFailoverEnabled: initialDispatchFailoverEnabled,
  dispatchFailoverThresholdPercent: initialDispatchFailoverThresholdPercent,
  appAiModel: initialAppAiModel,
  appAiModelReasoning: initialAppAiModelReasoning,
  modelPickEngine: initialModelPickEngine,
  dispatchConcurrency: initialDispatchConcurrency,
}: IssueDeckShellProps) {
  const {
    filters,
    isPullRequestViewExplicit,
    setFilter,
    setFilters,
    selectView,
    selectPullRequestView,
    selectFlowPane,
    selectPreviewPane,
    selectUsagePane,
    selectReleaseHistoryPane,
    selectNightlyRunPane,
    selectIdeasPane,
    selectRemoteSessionsPane,
    selectIosExtensionsPane,
    selectTurnPane,
    selectPullRequest,
    selectPullRequestModal,
    toggleLabel,
    toggleRepo,
  } = useIssueFilters();
  const {
    openIssue: openIssueUrl,
    openPullRequest: openPullRequestUrl,
    openRemoteSessions,
  } = useReferenceNavigation();
  const { goBackOrFallback } = useHistoryNavigation();
  // PC版ヘッダーの戻るボタンが押せるかどうか（#1771）
  const canGoBack = useCanGoBackInApp();
  const [groupByRepo, setGroupByRepo] = useGroupByRepo(filters.view);
  const [rawIssues, setAllIssues] = useState<Issue[]>(initialIssues);
  /**
   * closedのIssueは一覧で本文を外して届く（`bodyOmitted`。#3390）。開いたIssueのぶんだけ
   * 取って差し込んだものを`allIssues`とし、**以降はすべてこちらを使う**——詳細・編集・要約が
   * 本文を後から取ったことを意識しなくて済むようにするため。取得を頼むのは下の
   * `displayedIssueId`・`editingIssue`の効果
   */
  const issueBodies = useIssueBodies(rawIssues);
  const allIssues = issueBodies.issues;
  const [repositories, setRepositories] = useState<ConnectedRepository[]>(initialRepositories);
  /**
   * 一覧・件数・横断ビューの母集団（#2279）。左メニューで非表示にしたリポジトリのIssueを外す。
   *
   * **以降で`issues`と書いたらこの絞り込み済みの集合**で、生の取得結果（`allIssues`）を使うのは
   * 「選択中・表示中のIssueを解決する」「参照リンクを解決する」「ポーリングの結果と突き合わせる」
   * のように、画面に出すかどうかと関係のない場所だけにする。非表示のリポジトリのIssueも、
   * リンクやURLから開いたときには従来どおり見えるようにするため。
   *
   * 子コンポーネントへ配るときも同じ線引きで、**横断で並べる・数える先には`issues`、
   * リポジトリ1件ぶん／Issue1件ぶんの解決に使う先には`allIssues`**を渡す（前提条件の参照先や
   * 本文の補完候補が、非表示にした瞬間に解決できなくなるのを避ける）。
   */
  const issues = useMemo(
    () => selectVisibleIssues(allIssues, repositories, filters.repos),
    [allIssues, repositories, filters.repos],
  );
  // PC版の選択中Issueは`issue`クエリ（missueと同じ識別子＝String(githubIssueId)）が正で、
  // 表示するIssueはそこからの派生値（#1396）。stateで持つとIssueを開く操作が履歴に載らず、
  // 戻る操作でアプリの外へ出てしまうため移した。ポーリングや編集でissuesが更新されれば
  // ここも自動で追従する。
  // `?issue=<id>`付きで直接開けるのは以前から（#688）。
  const selectedIssue = useMemo<Issue | null>(
    () => (filters.issue ? (allIssues.find((item) => item.id === filters.issue) ?? null) : null),
    [allIssues, filters.issue],
  );
  /**
   * いま画面に出ているIssue（#1884）。PR・ブランチのペインでは詳細を描かないため、
   * `selectedIssue`が残っていても「開いている画面のIssue」ではない。
   */
  const visibleIssue =
    filters.pane === "issues" || filters.pane === "approval" || filters.pane === "work"
      ? selectedIssue
      : null;
  const [autoRetryLimit, setAutoRetryLimit] = useState(initialAutoRetryLimit);
  const [aiExecutionProvider, setAiExecutionProvider] = useState(initialAiExecutionProvider);
  const [aiProviderOverrides, setAiProviderOverrides] = useState(initialAiProviderOverrides);
  const [claudeModel, setClaudeModel] = useState<ClaudeModel>(initialClaudeModel);
  const [githubActionsAgent, setGithubActionsAgent] = useState<GithubActionsAgent>(initialGithubActionsAgent);
  const [githubActionsCodexModel, setGithubActionsCodexModel] = useState<CodexLocalModel>(initialGithubActionsCodexModel);
  const [claudeModelAssist, setClaudeModelAssist] =
    useState<ClaudeModel>(initialClaudeModelAssist);
  const [claudeLocalModel, setClaudeLocalModel] =
    useState<ClaudeLocalModelSetting>(initialClaudeLocalModel);
  const [codexModel, setCodexModel] = useState<CodexModelSetting>(initialCodexModel);
  /** 「修正を開始」で開いている修正Issue（#4396） */
  const [defaultDispatchAgent, setDefaultDispatchAgent] = useState<DefaultDispatchAgent>(
    initialDefaultDispatchAgent,
  );
  const [planReviewAgentForClaude, setPlanReviewAgentForClaude] = useState<PlanReviewAgent>(
    initialPlanReviewAgentForClaude,
  );
  const [planReviewAgentForCodex, setPlanReviewAgentForCodex] = useState<PlanReviewAgent>(
    initialPlanReviewAgentForCodex,
  );
  const [planReviewClaudeModel, setPlanReviewClaudeModel] = useState<ClaudeLocalModel>(
    initialPlanReviewClaudeModel,
  );
  const [planReviewCodexModel, setPlanReviewCodexModel] = useState<CodexLocalModel>(
    initialPlanReviewCodexModel,
  );
  const [dispatchFailoverEnabled, setDispatchFailoverEnabled] = useState(initialDispatchFailoverEnabled);
  const [dispatchFailoverThresholdPercent, setDispatchFailoverThresholdPercent] = useState(
    initialDispatchFailoverThresholdPercent,
  );
  const [appAiModel, setAppAiModel] = useState<AppAiModel>(initialAppAiModel);
  const [appAiModelReasoning, setAppAiModelReasoning] =
    useState<AppAiModel>(initialAppAiModelReasoning);
  const [modelPickEngine, setModelPickEngine] =
    useState<ModelPickEngine>(initialModelPickEngine);
  const [dispatchConcurrency, setDispatchConcurrency] = useState(initialDispatchConcurrency);
  const [settingsDialogOpen, setSettingsDialogOpen] = useState(false);
  // 設定を特定の区分から開く（#5452。ブランチ画面の「表示リポジトリを編集」）。区分は開いたときの
  // 初期値にしか効かないため、`key`を変えて作り直す
  const [settingsInitialSection, setSettingsInitialSection] = useState<SettingsSectionKey | undefined>(undefined);
  const [settingsOpenCount, setSettingsOpenCount] = useState(0);
  // 設定の「秘密値」で最初に見せる枠（#6500）
  const [secretSettingsFocus, setSecretSettingsFocus] = useState<SecretSettingsTarget | null>(null);
  function prepareSettings(section?: SettingsSectionKey, secretFocus: SecretSettingsTarget | null = null) {
    setSecretSettingsFocus(secretFocus);
    setSettingsInitialSection(section);
    setSettingsOpenCount((count) => count + 1);
  }

  // PC（SettingsDialog）とスマホ（MobileSettingsScreen）のどちらから保存されても
  // 同じstateへ反映する（#1539）
  function handleAppSettingsUpdated(next: AppSettingsValues) {
    setAutoRetryLimit(next.autoRetryLimit);
    setAiExecutionProvider(next.aiExecutionProvider);
    setAiProviderOverrides(next.aiProviderOverrides);
    setClaudeModel(next.claudeModel);
    setGithubActionsAgent(next.githubActionsAgent);
    setGithubActionsCodexModel(next.githubActionsCodexModel);
    setClaudeModelAssist(next.claudeModelAssist);
    setClaudeLocalModel(next.claudeLocalModel);
    setCodexModel(next.codexModel);
    setDefaultDispatchAgent(next.defaultDispatchAgent);
    setPlanReviewAgentForClaude(next.planReviewAgentForClaude);
    setPlanReviewAgentForCodex(next.planReviewAgentForCodex);
    setPlanReviewClaudeModel(next.planReviewClaudeModel);
    setPlanReviewCodexModel(next.planReviewCodexModel);
    setDispatchFailoverEnabled(next.dispatchFailoverEnabled);
    setDispatchFailoverThresholdPercent(next.dispatchFailoverThresholdPercent);
    setAppAiModel(next.appAiModel);
    setAppAiModelReasoning(next.appAiModelReasoning);
    setModelPickEngine(next.modelPickEngine);
    setDispatchConcurrency(next.dispatchConcurrency);
  }

  // スマホの設定シートはポータルで`md:hidden`の外へ出るため、幅でも出し分ける（#3744）
  const isMobileViewport = !useMediaQuery("(min-width: 768px)");
  const {
    mobileScreen,
    isSettingsOpen: isMobileSettingsOpen,
    selectTab,
    selectRepos,
    selectPullRequests,
    // PC側（useIssueFilters）にも同名の関数があるため別名にする。こちらはスマホのPR画面内の
    // タブ切り替えで、履歴を積まない（#1436）
    selectPullRequestView: selectMobilePullRequestView,
    selectSettings: selectMobileSettings,
    selectPreview,
    selectNightlyRun,
    selectIdeas,
    selectRemoteSessions,
    selectIosExtensions,
    selectYourTurn: selectMobileYourTurn,
    selectRepository,
    selectRepositoryByFullName,
    selectIssue,
    selectQuickView,
    selectAllIssues,
    updateListFilters,
    goBack,
  } = useMobileScreen(allIssues, repositories);
  const [createDialogOpen, setCreateDialogOpen] = useState(false);
  // 一覧で同じIssueを押し直したときも、詳細を先頭へ戻すための通し番号（#6736）
  const [detailScrollResetSignal, setDetailScrollResetSignal] = useState(0);
  const [createDialogRepo, setCreateDialogRepo] = useState<string | null>(null);
  const [createDialogBodyPrefix, setCreateDialogBodyPrefix] = useState<string | null>(null);
  const [createDialogTitlePrefix, setCreateDialogTitlePrefix] = useState<string | null>(null);
  const [createDialogTitle, setCreateDialogTitle] = useState<string | null>(null);
  const [createDialogBody, setCreateDialogBody] = useState<string | null>(null);
  /**
   * コードレビューの指摘をまとめて起票する確認ダイアログの対象（#2859）。
   * 起点のレビューIssueと、未起票の指摘（呼び出し時点のスナップショット）を持つ。
   */
  const [bulkCreateCodeReviewState, setBulkCreateCodeReviewState] = useState<{
    reviewIssue: Issue;
    findings: CodeReviewFinding[];
  } | null>(null);
  /**
   * 設定変更Issueの切り出し元（#2021）。作成できた時点で、この手作業Issueの`## 前提条件`へ
   * 「作った方が先」と書き足すために覚えておく
   */
  const [configIssueOrigin, setConfigIssueOrigin] = useState<Issue | null>(null);
  /**
   * iOS配布失敗の「修正Issueを起案」の起案元（#3784）。作成できた時点で、そのIssueを追跡Issueとして
   * 登録し、巡回が重ねて自動起票しないようにするために覚えておく。**他の入口はすべて`null`へ戻す**
   */
  const [iosFixOrigin, setIosFixOrigin] = useState<IosFixIssueOrigin | null>(null);
  /** 新規アプリの立ち上げ（#2188）。入口はPCの左メニューとスマホのホームの最下部の1行だけ */
  const [newAppDialogOpen, setNewAppDialogOpen] = useState(false);
  // 右下ボタンから開くリモートセッションのモーダル（#4835）。左メニューの入口は従来どおり全画面ペイン
  const [remoteSessionModalOpen, setRemoteSessionModalOpen] = useState(false);
  const [codeReviewDialogOpen, setCodeReviewDialogOpen] = useState(false);
  const [codeReviewDialogRepo, setCodeReviewDialogRepo] = useState<string | null>(null);
  const [editingIssue, setEditingIssue] = useState<Issue | null>(null);
  const [checkUserToasts, setCheckUserToasts] = useState<CheckUserToastItem[]>([]);
  // 対応PRのCIが確定するまで出さずに持っておく確認待ち（#1709）。判定は
  // `resolveCheckUserToasts`が行い、ここは検知した順に積むだけ。
  const [pendingCheckUserToasts, setPendingCheckUserToasts] = useState<PendingCheckUserToast[]>(
    [],
  );
  // この端末に確認待ちがOSの通知として届いているか（#2196）。届いているあいだはトーストを
  // 出さない——Service Workerは表示中でも必ず通知を出すため、両方出すと同じ知らせが2つになる
  const pushDeliveryState = usePushDeliveryState();
  // 確認待ちトーストを出すか（#4262）。端末ごとの設定で、標準は出さない
  const [checkUserToastEnabled] = useCheckUserToastEnabled();

  // PC向け4カラムレイアウトの表示調整（#381）。左メニューは手動で開閉でき、
  // サイドバー・Issue一覧・プロパティパネルの3カラムはドラッグで幅を調整できる。
  // いずれもlocalStorageに永続化し、次回アクセス時に復元する。
  const [isSidebarCollapsed, setIsSidebarCollapsed] = usePersistedState(
    "issue-deck:sidebar-collapsed",
    false,
  );
  const sidebarWidth = useResizableWidth({
    storageKey: "issue-deck:sidebar-width",
    defaultWidth: 240,
    minWidth: 180,
    maxWidth: 400,
    handleSide: "right",
  });
  const issueListWidth = useResizableWidth({
    storageKey: "issue-deck:issue-list-width",
    defaultWidth: 384,
    minWidth: 280,
    maxWidth: 600,
    handleSide: "right",
  });
  const pullRequestListWidth = useResizableWidth({
    storageKey: "issue-deck:pull-request-list-width",
    defaultWidth: 420,
    minWidth: 320,
    maxWidth: 640,
    handleSide: "right",
  });
  const propertiesPanelWidth = useResizableWidth({
    storageKey: "issue-deck:properties-panel-width",
    defaultWidth: 288,
    minWidth: 220,
    maxWidth: 480,
    handleSide: "left",
  });

  const currentUserLogin = currentUser?.login ?? null;

  function openCreateDialog(defaultRepositoryFullName?: string | null) {
    setCreateDialogRepo(defaultRepositoryFullName ?? null);
    setCreateDialogBodyPrefix(null);
    setCreateDialogTitlePrefix(null);
    clearConfigIssuePrefill();
    setCreateDialogOpen(true);
  }

  /** 前回の切り出し（#2021）の埋め込みを持ち越さない。他の入口から開くたびに落とす */
  function clearConfigIssuePrefill() {
    setCreateDialogTitle(null);
    setCreateDialogBody(null);
    setConfigIssueOrigin(null);
    setIosFixOrigin(null);
  }

  /**
   * 手作業の中の実機ファイル変更を、管理リポジトリのIssueとして切り出す（#2021）。
   *
   * **ここでは起票しない。** 対象リポジトリ・タイトル・本文を埋めた新規作成ダイアログを
   * 開くだけで、他リポジトリへ書くかどうかは中身を読んだ人が決める。
   */
  function openConfigChangeIssueDialog(issue: Issue, target: InfraConfigTarget) {
    const draft = buildInfraConfigIssueDraft({
      target,
      originRepositoryFullName: issue.repositoryFullName,
      originNumber: issue.number,
      originTitle: issue.title,
    });
    setCreateDialogRepo(draft.repositoryFullName);
    setCreateDialogTitle(draft.title);
    setCreateDialogBody(draft.body);
    setCreateDialogBodyPrefix(null);
    setCreateDialogTitlePrefix(null);
    setConfigIssueOrigin(issue);
    setIosFixOrigin(null);
    setCreateDialogOpen(true);
  }

  /** リポジトリ全体のコードレビュー（#698）。対象は開く時点で決まっており、ダイアログでは選び直さない（#3125） */
  function openCodeReviewDialog(repositoryFullName: string) {
    setCodeReviewDialogRepo(repositoryFullName);
    setCodeReviewDialogOpen(true);
  }

  /**
   * レビューの指摘を、対象リポジトリのIssueとして起票する（#698）。
   *
   * **ここでは起票しない**（`openConfigChangeIssueDialog`と同じ立場）。埋めた新規作成
   * ダイアログを開くだけで、立てるかどうかは指摘を読んだ人が決める。
   */
  function openCodeReviewFindingIssueDialog(issue: Issue, finding: CodeReviewFinding) {
    const draft = buildCodeReviewFindingIssueDraft({
      finding,
      repositoryFullName: issue.repositoryFullName,
      reviewNumber: issue.number,
    });
    setCreateDialogRepo(draft.repositoryFullName);
    setCreateDialogTitle(draft.title);
    setCreateDialogBody(draft.body);
    setCreateDialogBodyPrefix(null);
    setCreateDialogTitlePrefix(null);
    setConfigIssueOrigin(null);
    setIosFixOrigin(null);
    setCreateDialogOpen(true);
  }

  /**
   * レビューの指摘を、選んだ分だけまとめて起票する確認ダイアログを開く（#2859）。
   *
   * **ここでも起票しない。** 開くのは選択用のダイアログ（`BulkCreateCodeReviewIssuesDialog`）で、
   * 実際にIssueを作るのはその中で「作成」を押した時点。渡す指摘は呼び出し時点の未起票分の
   * スナップショットで、ダイアログを開いている間にレビューを回し直しても中身は変わらない。
   */
  function openBulkCreateCodeReviewIssuesDialog(issue: Issue, findings: CodeReviewFinding[]) {
    setBulkCreateCodeReviewState({ reviewIssue: issue, findings });
  }

  /**
   * リリースPRの検証結果で「要修正」「要確認」となった指摘を、対象リポジトリのIssueとして
   * 起票する（#2838）。対象issueへ直接`@claude`コメントで再開する形にはできない
   * （`delete_branch_on_merge=true`によりブランチは既に削除済みで、無人実行は
   * `mode=implement`として元Issue本文から実装し直してしまう。詳細は
   * `buildReleaseVerificationFixIssueDraft`のコメントを参照）。**ここでも起票しない**
   * （`openCodeReviewFindingIssueDialog`と同じ立場。新規作成ダイアログの「作成+実装開始」で
   * 起票の先まで一続きに進められる）。
   */
  function openReleaseVerificationFixIssueDialog(
    row: ReleaseVerificationRow,
    pullRequest: PullRequestSummary,
  ) {
    const draft = buildReleaseVerificationFixIssueDraft({
      row,
      repositoryFullName: pullRequest.repositoryFullName,
      releasePullRequestNumber: pullRequest.number,
    });
    setCreateDialogRepo(draft.repositoryFullName);
    setCreateDialogTitle(draft.title);
    setCreateDialogBody(draft.body);
    setCreateDialogBodyPrefix(null);
    setCreateDialogTitlePrefix(null);
    setConfigIssueOrigin(null);
    setIosFixOrigin(null);
    setCreateDialogOpen(true);
  }

  /** 下書き入りの新規Issue作成ダイアログを開く。ここでは起票しない。 */
  function openIssueDraftDialog(draft: {
    repositoryFullName: string;
    title: string;
    body: string;
    /** 本文の先頭に固定で付く編集不可の文面（入力欄には入れない） */
    bodyPrefix?: string;
  }) {
    setCreateDialogRepo(draft.repositoryFullName);
    setCreateDialogTitle(draft.title);
    setCreateDialogBody(draft.body);
    setCreateDialogBodyPrefix(draft.bodyPrefix ?? null);
    setCreateDialogTitlePrefix(null);
    setConfigIssueOrigin(null);
    setIosFixOrigin(null);
    setCreateDialogOpen(true);
  }

  /**
   * ブランチ画面のiOS配布欄の「修正Issueを起案」（#3784）。**ここでは起票しない**
   * （`openIssueDraftDialog`と同じ立場）。起案元は覚えておき、作成後に追跡Issueへ登録する。
   */
  function openIosFixIssueDialog(draft: IosDistributionFixIssueDraft, origin: IosFixIssueOrigin) {
    openIssueDraftDialog(draft);
    setIosFixOrigin(origin);
  }

  /**
   * 設定＞フリート運用の「条件変更のIssueを起案」（#3590）。設定を閉じてから下書き入りの
   * 新規作成ダイアログを開く（ダイアログの重なりを避ける）。**ここでも起票しない。**
   */
  function openReviewGateIssueDialog(draft: { repositoryFullName: string; title: string; body: string }) {
    setSettingsDialogOpen(false);
    openIssueDraftDialog(draft);
  }

  // 既にマージ・クローズ済みのIssueは本文を直接編集できないため、続きの対応が必要な場合は
  // 元Issue番号を本文に記入した状態で新規Issueを作成できるようにする（#169）。
  // 元Issueの情報は入力欄ではなく固定接頭辞として渡し、入力欄は空のまま始める（#1322）。
  function openFollowupIssueDialog(issue: Issue) {
    setCreateDialogRepo(issue.repositoryFullName);
    setCreateDialogBodyPrefix(buildFollowupIssueBodyPrefix(issue));
    setCreateDialogTitlePrefix(buildFollowupIssueTitlePrefix(issue));
    clearConfigIssuePrefill();
    setCreateDialogOpen(true);
  }

  function registerCreatedIssue(issue: Issue) {
    // 作成直後にポーリングが先に反映済みの場合があり、単純な先頭追加だと
    // 同じIssueが重複表示される（#449）。既存分があれば更新、なければ先頭に追加する。
    setAllIssues((prev) => upsertIssue(prev, issue));
    // 設定変更Issueとして切り出したものは、手作業がそのPRのマージを待つ（#2021）
    if (configIssueOrigin) {
      void linkConfigIssueToManualStep(configIssueOrigin, issue);
      clearConfigIssuePrefill();
    }
    // iOS配布失敗の修正Issue（#3784）。起票先を変えていたら登録しない（別リポジトリの同じ番号を
    // 巡回が閉じてしまうため）
    if (iosFixOrigin) {
      if (issue.repositoryFullName === iosFixOrigin.repositoryFullName) {
        void registerIosFixIssueAsTracked(iosFixOrigin, issue);
      }
      setIosFixOrigin(null);
    }
  }

  /**
   * 起票した修正Issueを、iOS配布失敗の追跡Issueとして登録する（#3784）。失敗しても起票は済んでいるので
   * 握りつぶしてログだけ残す（巡回が重ねて起票しうるだけで、画面の操作は止めない）。
   */
  async function registerIosFixIssueAsTracked(origin: IosFixIssueOrigin, created: Issue) {
    const [owner, repo] = origin.repositoryFullName.split("/");
    try {
      await fetch("/api/repositories/ios-testflight/tracked-issue", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          owner,
          repo,
          runId: origin.runId,
          runUrl: origin.runUrl,
          failedStage: origin.failedStage,
          issueNumber: created.number,
        }),
      });
    } catch (error) {
      console.error("[ios-fix-issue] 追跡Issueの登録に失敗しました:", error);
    }
  }

  /**
   * iOS拡張画面から起票したIssueの詳細を開く（#3743）。`handleIssueCreated`の`selectIssue`は
   * `pane`を消さず、PCではiOS拡張パネルが残るため、`pane`を消す`openIssueUrl`で開く。
   */
  function handleIosExtensionIssueCreated(issue: Issue) {
    setAllIssues((prev) => upsertIssue(prev, issue));
    openIssueUrl(issue.id);
  }

  /**
   * 作れたIssueを一覧へ反映し、そのまま詳細画面へ進む。**行き先を選ばせない入口**
   * （一括作成・コードレビュー・横断質問）が使う。新規作成ダイアログは
   * `registerCreatedIssue`と`selectIssue`を別々に受け取る。
   */
  function handleIssueCreated(issue: Issue) {
    registerCreatedIssue(issue);
    // PC・スマホのどちらの現在地も1回のURL更新で詳細画面へ進める（#192・#1396）。
    selectIssue(issue);
  }

  /**
   * 切り出した設定変更Issueを、手作業Issueの`## 前提条件`へ書き足す（#2021）。
   *
   * **実施順序を表す場所は本文の`## 前提条件`だけ**（docs/multi-agent/labels.md）。ここへ
   * 書いておくと、画面の「実施順序」にも一覧の橙の時計にも出て、PRがマージされるまで
   * 手作業が実行できないことが伝わる。
   *
   * 失敗しても切り出し自体は済んでいるので、握りつぶしてログだけ残す（作成し直させない）。
   */
  async function linkConfigIssueToManualStep(origin: Issue, created: Issue) {
    const reference = `${created.repositoryFullName}#${created.number}`;
    const body = appendPrerequisiteReference(origin.body, reference);
    if (body === origin.body) return;

    try {
      const response = await fetch("/api/issues", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          repositoryFullName: origin.repositoryFullName,
          number: origin.number,
          body,
        }),
      });
      if (!response.ok) throw new Error("failed to update manual step prerequisites");
      const data = (await response.json()) as { issue?: Issue };
      if (data.issue) handleIssueUpdated(data.issue);
    } catch (error) {
      console.error("[issue-deck-shell] failed to link config issue", error);
    }
  }

  function handleIssueUpdated(issue: Issue) {
    setAllIssues((prev) => prev.map((item) => (item.id === issue.id ? issue : item)));
  }

  /**
   * 「Issueを移動」の成功後（#3145）。**`handleIssueUpdated`では足りない**——移動でIssueのGitHub IDが
   * 変わり`id`が別物になるため、置換は何にも当たらず、移動元が残ったまま移動先も一覧に入らない。
   * 移動元を外して移動先を入れ、そのまま移動先の詳細を開く。履歴は積まず置き換える
   * （積むと「戻る」が、もう解決できない移動元のURLへ着く）。
   */
  function handleIssueMoved(source: Issue, moved: Issue) {
    setAllIssues((prev) => replaceMovedIssue(prev, source, moved));
    selectIssue(moved, { history: "replace" });
  }

  // 別ウィンドウ（`/issues/new`）で作られたIssueを一覧へ加える（#1728）。
  // **選択中のIssueは動かさない**——別ウィンドウで書いているのはこの画面を見ながら書くためで、
  // 作成のたびに見ていた画面が切り替わると目的と逆になる。
  useEffect(() => subscribeIssueCreated((issue) => setAllIssues((prev) => upsertIssue(prev, issue))), []);

  // 削除したIssueはissuesから消えた時点で選択中Issueの解決に失敗するため、URLは触らない。
  // 触ると、スマホの削除直後の戻る操作（MobileIssueDetailがonBackを続けて呼ぶ）と
  // 遷移が二重になる。
  function handleIssueDeleted(issue: Issue) {
    setAllIssues((prev) => prev.filter((item) => item.id !== issue.id));
  }

  const checkFlow = useCheckFlow();
  // 全画面の確認待ちはスマホ幅だけで描く。下の画面より手前に出ているので優先する（#6759）
  const checkFlowItem =
    isMobileViewport && checkFlow.value ? parseCheckFlowKey(checkFlow.value) : null;

  // PC・スマホどちらで開いていても、現在表示中のIssueを検知して既読化する
  // （URLの`missue`クエリを直接開いた場合＝リロード・共有リンクもmobileScreen経由でカバーされる）
  const displayedIssueId =
    checkFlowItem?.kind === "issue"
      ? checkFlowItem.id
      : (selectedIssue?.id ??
        (mobileScreen.kind === "issue-detail" ? mobileScreen.issue.id : null));

  // 開いたIssueと編集中のIssueの本文を取る（#3390）。本文を持っているIssueでは何もしない
  const requestIssueBody = issueBodies.request;
  useEffect(() => requestIssueBody(displayedIssueId), [requestIssueBody, displayedIssueId]);
  useEffect(() => requestIssueBody(editingIssue?.id), [requestIssueBody, editingIssue?.id]);
  // 編集ダイアログは開いた時点のIssueを持ち続ける（ポーリングで入力中の内容が巻き戻らない
  // ように）。本文が届く前に開いた場合だけ、届いた版へ差し替える。効果ではなく描画中に
  // 合わせる（差し替えれば`bodyOmitted`が外れるので1回で止まる）
  if (editingIssue?.bodyOmitted) {
    const hydrated = allIssues.find((item) => item.id === editingIssue.id);
    if (hydrated && !hydrated.bodyOmitted) setEditingIssue(hydrated);
  }

  useEffect(() => {
    if (!displayedIssueId) return;
    const issue = allIssues.find((item) => item.id === displayedIssueId);
    if (!issue || !issue.hasUnreadComments) return;

    let cancelled = false;

    fetch("/api/issues/read", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ issueId: issue.id, readCommentCount: issue.commentCount }),
    })
      .then((response) => {
        if (!response.ok || cancelled) return;
        setAllIssues((prev) =>
          prev.map((item) =>
            item.id === issue.id ? { ...item, hasUnreadComments: false } : item,
          ),
        );
      })
      .catch((error) => {
        console.error("[issue-deck-shell] failed to mark issue comments as read", error);
      });

    return () => {
      cancelled = true;
    };
  }, [displayedIssueId, allIssues]);

  // PR一覧（#1058）。Issue一覧と違いDBキャッシュを持たず都度GitHub APIから取得するが、
  // 左メニューに件数を出すため（#1389）PRペイン（PC）・PR画面（スマホ）を開いていなくても
  // 取得する（マウント時と明示的な更新操作、およびPR画面を開いている間の自動更新のときだけ）。
  // **Issue一覧のポーリングより前に置く。** 確認待ちトーストの保留（#1709）が、検知した時点の
  // 取得時刻と再取得の要求のためにこの結果を読むため。
  const isPullRequestPaneActive =
    filters.pane === "pull-requests" ||
    mobileScreen.kind === "pull-requests" ||
    // 承認待ちはPRの行も並ぶ（#6789）
    filters.pane === "approval" ||
    mobileScreen.kind === "approval";
  // 「ブランチ」画面（#1455）。マージ済みPRとブランチの突き合わせ（削除漏れの検出）に
  // クローズ済みまで要るため、この画面を開いている間はPR一覧の母集団を`all`にする。
  const isFlowPaneActive = filters.pane === "flow" || mobileScreen.kind === "flow";
  // Issue一覧を見ているか（#2816）。行に出すPR待ちの内訳のためにPR一覧を取り直す条件で、
  // **ペインを見ていない間は回さない**——`useAutoRefresh`が止めるのは裏に回ったタブだけで、
  // 「PR待ちのIssueがある」だけを条件にすると、AI使用量や設定を開いている間も回り続ける
  const isIssuePaneActive =
    filters.pane === "issues" ||
    mobileScreen.kind === "issues" ||
    filters.pane === "approval" ||
    filters.pane === "work" ||
    mobileScreen.kind === "approval" ||
    mobileScreen.kind === "work";
  // 「AI使用量」画面（#2504）。開いている間だけ取得する（材料はサブPCのpollerが5分ごとに
  // 押し込む記録で、開いていない間に取りに行っても新しくならない）。
  const isUsagePaneActive = filters.pane === "usage" || mobileScreen.kind === "usage";
  // 「リリース履歴」画面（#2726）。開いている間だけ取得する（GitHub Releaseは頻繁に増えない）。
  const isReleaseHistoryPaneActive =
    filters.pane === "releases" || mobileScreen.kind === "release-history";
  // 「予約実行」画面（#2995）。開いている間は巡回の間隔で、閉じている間は左メニューの件数の
  // ためにゆっくり取り直す（フック側が間隔を切り替える）
  const isNightlyRunPaneActive = filters.pane === "nightly" || mobileScreen.kind === "nightly-run";
  const nightlyRun = useNightlyRun(isNightlyRunPaneActive);
  /**
   * 予約実行に積まれているIssueの引き当て表（#2866・#2995）。**取得口は増やさず、
   * 左メニューの件数と同じ`useNightlyRun`の結果から作る。**
   *
   * 予約実行の画面を開いていない間の取り直しは5分間隔なので、他の端末で積んだぶんの反映は
   * 最大5分遅れる。積んだ端末では「実装を開始」の成功時に`refresh`を呼んで即時に出す。
   */
  const nightlyRunQueued = useMemo(
    () => selectScheduledRunQueuedMarks(nightlyRun.state),
    [nightlyRun.state],
  );
  // 未着手ビューに予約実行中のIssueも出すか（#3822）。標準は伏せる
  const [showReservedIssues, setShowReservedIssues] = useShowReservedIssues();
  const reservedIssueIdsToHide = useMemo(
    () => selectReservedIssueIdsToHide(nightlyRunQueued, showReservedIssues),
    [nightlyRunQueued, showReservedIssues],
  );
  // **PR画面（PCのペイン・スマホの画面）を開いている間は、ビューによらず10秒ごとに取り直す**
  // （#1531・#1947）。元は「マージ待ち」ビューだけだったが、ヘッダーの「更新」ボタンを外した
  // ため、開いている間ずっと新しくなり続けることが一覧の唯一の前提になった（Issue一覧と同じ）。
  //
  // **コストは「消費0」ではない。** 1巡は「リポジトリ数のREST（ETagの条件付きGETを通すので
  // 変化が無い間は304＝消費0）＋ draft以外のopen PRのCI状態（GraphQL。installationごとに
  // まとめて数回で、条件付きGETは効かないため毎回消費するが、PR件数には比例しない。#1962）」で、
  // 10秒間隔でもPR件数の増減に消費が引きずられにくい（上限5,000ポイント/時）。
  // 設定の「GitHub API使用量」（`pull_request_list`）で実際の消費を見られる。
  //
  // 歯止めは従来どおりで、**ペイン・画面を開いている間だけ**・裏に回ったタブでは取りに行かない
  // （`use-auto-refresh.ts`）。
  // 保留中の確認待ちトーストがある間も自動更新する（#1709）。CIが確定したかどうかは
  // PR一覧の`ciState`でしか分からないため、取り直さないと保留を解けない。
  // 重ね表示のPR詳細（`prmodal`）も一覧の取り直しで先頭コミットの変化を拾う。詳細は自動更新しないため、
  // 止めたままだとpush後も修正前の判定が「最新」に見え続ける（#5210）
  const autoRefreshPullRequests =
    isPullRequestPaneActive || pendingCheckUserToasts.length > 0 || filters.prmodal !== null;
  /**
   * Issue一覧に「PR待ち」の行（`Develop PR`・`Release`）が並んでいるか（#2816）。
   *
   * その行の添える字はPR一覧から作るため、取り直さないと開いた時点で固まる。**行が1つも
   * 無ければ取り直さない**——PRを待っているIssueが無い状態でPR一覧を回しても、増えるのは
   * GitHub APIの消費だけになる。
   */
  const hasPullRequestWaitingIssues = useMemo(
    () =>
      allIssues.some(
        (issue) =>
          issue.state === "open" && isPullRequestWaitingStatus(resolveProgressStatus(issue)),
      ),
    [allIssues],
  );
  // ブランチ画面の自動更新の間隔（#1767）。**既定は「自動更新しない」**で、選んだ間隔は
  // 端末のlocalStorageに残す。1巡でリポジトリ数ぶんのGraphQL（ブランチ状況）とPR一覧の
  // 取得をまとめて使うため、既定で回すとレート制限の消費が常時上がる。
  // 保存済みの値は選択肢のいずれかへ正規化する（`normalizeAutoRefreshInterval`）。
  const [storedFlowAutoRefreshIntervalMs, setFlowAutoRefreshIntervalMs] =
    usePersistedState<AutoRefreshIntervalMs>("issue-deck:flow-auto-refresh-interval", null);
  const flowAutoRefreshIntervalMs = normalizeAutoRefreshInterval(storedFlowAutoRefreshIntervalMs);
  // 母集団は「ブランチとPRの流れ」を開いている間だけ`all`。PRの状態別ビューはどれも
  // openなPRしか出さなくなったため（#1613）、PRペインでも`open`で足りる。
  // 自動更新の間隔は「PR画面（10秒）」と「ブランチ画面（ユーザーが選んだ間隔）」の
  // 短い方（#1767）。どちらの要求も無ければnull＝自動更新しない。
  const pullRequestAutoRefreshIntervalMs = shorterAutoRefreshInterval(
    shorterAutoRefreshInterval(
      autoRefreshPullRequests ? PULL_REQUEST_POLL_INTERVAL_MS : null,
      // Issue一覧を開いていて、そこに「PR待ち」の行がある間だけ、添える字（「CI実行中」
      // 「Claudeがレビュー中」）のために粗く取り直す（#2816）。どちらか一方でも
      // 欠けていれば従来どおり止める
      isIssuePaneActive && hasPullRequestWaitingIssues
        ? ISSUE_LIST_PULL_REQUEST_POLL_INTERVAL_MS
        : null,
    ),
    isFlowPaneActive ? flowAutoRefreshIntervalMs : null,
  );
  const openPullRequests = usePullRequests(
    isFlowPaneActive ? "all" : "open",
    pullRequestAutoRefreshIntervalMs,
    // **コンフリクト表示が出る画面を開いている間は、コンフリクトが残っているあいだ粗く
    // 取り直す**（#2915）。「コンフリクトあり」はこの一覧の`mergeable`だけを見て描いており、
    // Issue一覧の行の添え字（`issue-pull-request-progress.ts`）・確認待ちのマージ待ちカード・
    // Issueから重ねて開くPR詳細（#2149。`filters.pane`は`issues`のままなので上の10秒には
    // 掛からない）が同じ材料を使う。**コンフリクトが残っているかはフック側が判断する**ので、
    // ここで渡すのは「その画面を開いているか」だけ。間隔をIssue一覧向けと同じ1分にするのは、
    // 解消は自動でも数分かかるもので、それより細かく見ても消費が増えるだけのため
    isIssuePaneActive || isPullRequestPaneActive
      ? ISSUE_LIST_PULL_REQUEST_POLL_INTERVAL_MS
      : null,
  );

  // サブPCのディスパッチ状態（#1262の取り決めどおり**親で1回だけ呼んで配る**）。
  // ここで持つのは「確認待ちのIssueでエージェントがまだ動いているか」を判定するため（#2174）で、
  // 同じものをIssue一覧へも渡す——一覧が自前で持つと、同じ画面のために取得が2本走る。
  const dispatch = useDispatchState(true);
  /**
   * 確認環境（#2444）が動いているか。**左メニューの行に丸を出すためだけ**に持つ。
   * 押し忘れて置きっぱなしになっているのは自動で片付かない（60分は動き続け、その間
   * サブPCのメモリを占める）ので、確認環境の画面を開いていなくても気付けるようにする。
   */
  // 依存待ち中のIssue（#6254）。件数と一覧が同じ集合を読み、「未着手」から除いて
  // 「依存待ち」へ出す。非表示リポジトリの一覧からも引くので全Issueから求める
  const dependencyWaitingIssueIds = useMemo(
    () => selectDependencyWaitingIssueIds(allIssues, dispatch.dependencyWaits),
    [allIssues, dispatch.dependencyWaits],
  );
  const previewRunning = dispatch.hosts.some((host) => host.preview !== null);
  // セッションの報告がどれだけ古いかを見るための現在時刻（`isSessionActivelyWorking`）。
  // **間隔は既定より粗い1分**——判定の境目は5分（`SESSION_ACTIVITY_STALE_MS`）なので分解能は
  // これで足り、時計が進むたびにこの画面全体が描き直されるのを抑える。
  // **`dispatch.fetchedAt`では代用しない。** 取得が失敗している間は進まないため、落ちた
  // セッションのIssueが確認待ちの件数から外れたまま戻らなくなる（数え漏らす側へは倒さない）。
  const now = useNow(60_000);
  // 「いまは実施しない」（#2398）。**画面で1回だけ取り、件数・一覧・トーストへ配る**
  const { snoozes, snooze, unsnooze } = useSnoozes();

  const issuePolling = useIssuePolling((polledIssues) => {
    // 突き合わせる相手は本文を差し込む前の一覧。差し込んだ後と比べると、本文を外した
    // closedのIssueが毎回「変わった」と判定され、参照が保たれなくなる（#3390）
    const reconciledIssues = reconcileIssues(rawIssues, polledIssues);

    // 画面を開いている間に、新たに00.check-userラベルが付与されたIssueをトーストで知らせる
    // （画面下部にポコッと表示する方式。#852）。初回マウント時の直前状態（initialIssues）
    // との比較にも同じロジックが使えるため、既に付与済みの確認待ちで毎回通知される問題は
    // 特別分岐なしに回避できる。
    //
    // **検知しても即座には出さず、いったん保留の列へ積む**（#1709）。マージを求める確認待ちは
    // 対応PRのCIが確定するまで出さない（判定は`resolveCheckUserToasts`）。積むと同時に
    // PR一覧を取り直すのは、作られたばかりのPRが手元の取得結果にまだ載っていないため。
    //
    // **OSの通知が届いている端末では、そもそも積まない**（#2196）。確認待ちの知らせの出口を
    // 1つにするための分岐はここだけで、届いていない端末（未購読・許可なし・失効中・判定前）は
    // 従来どおりトーストが出る——通知とトーストの両方が消える状態を作らない。
    // 設定でトーストをOFFにした端末（標準）も積まない（#4262）。
    const newlyCheckUserIssues =
      pushDeliveryState === "delivering" || !checkUserToastEnabled
        ? []
        : detectNewlyCheckUserIssues(
            // **非表示リポジトリぶんはトーストも出さない**（#2279）。逃げ道（選択中の
            // リポジトリ）は効かせない——確認待ちビューはリポジトリの選択を捨てるため、
            // 一覧に出ないIssueの知らせだけが出る状態になる
            selectVisibleIssues(allIssues, repositories),
            selectVisibleIssues(reconciledIssues, repositories),
          );
    // 取り直すのはマージ待ちになりうるものが現れたときだけ（1回の取得でリポジトリ数ぶん
    // GitHub APIを消費するため）。計画の承認・質問への回答は待たせない。
    if (newlyCheckUserIssues.some(isMergeCheckUser)) openPullRequests.refresh();
    const detectedAt = Date.now();
    const pending = [
      ...pendingCheckUserToasts,
      ...newlyCheckUserIssues.map((issue) => ({
        id: `${issue.id}:${issue.checkUserLabeledAt}`,
        issue,
        pullRequestsFetchedAt: openPullRequests.fetchedAt,
        detectedAt,
      })),
    ].slice(-MAX_CHECK_USER_TOASTS);

    // 保留の振り分けはこのポーリング（10秒ごと）でだけ行う。効果（useEffect）に置くと
    // 効果の中でのsetStateになるため、外から来た変化を受け取るこの場所へまとめている。
    // PR一覧の自動更新もこの間隔なので、CIが確定してから最大でも次の周回には出る。
    if (pending.length > 0) {
      const { ready, held } = resolveCheckUserToasts(pending, {
        issues: reconciledIssues,
        pullRequests: openPullRequests.pullRequests,
        pullRequestsFetchedAt: openPullRequests.fetchedAt,
        // エージェントがまだ動いている間は出さずに持つ（#2174）。左メニューの件数から
        // 外しているのと同じ判定で、**この場で求める**——`useMemo`の結果はこの周回より
        // 前の描画で作られたもので、いま届いた`reconciledIssues`を見ていない
        runningIssueIds: selectCheckUserRunningIssueIds(reconciledIssues, {
          pullRequests: openPullRequests.pullRequests,
          sessions: dispatch.sessions,
          planRequests: dispatch.planRequests,
          questionRequests: dispatch.questionRequests,
          now: detectedAt,
        }),
        // 保留中の確認待ちはトーストも出さない（#2398）
        snoozes,
        now: detectedAt,
      });
      if (ready.length > 0) {
        setCheckUserToasts((prev) =>
          [...prev, ...ready.map(({ id, issue }) => ({ id, issue }))].slice(
            -MAX_CHECK_USER_TOASTS,
          ),
        );
      }
      setPendingCheckUserToasts(held);
    }

    setAllIssues(reconciledIssues);
  }, issuesFetchedAt);

  function handleSelectCheckUserToastIssue(issue: Issue) {
    // PC・スマホのどちらの現在地も1回のURL更新で詳細画面へ進める（#192・#1396）。PCで
    // PR・ブランチ画面を見ている間に押しても右にIssue詳細が出るよう、`pane`を落とす経路で開く（#5024）
    openIssueFromLink(issue.id);
  }

  function handleDismissCheckUserToast(id: string) {
    setCheckUserToasts((prev) => prev.filter((toast) => toast.id !== id));
  }

  // AIあいまい検索（#1788）。押したときだけClaudeを呼び、選ばれたIssueのidをここへ持つ。
  // **URLへは載せない**——プラン枠を使って得た結果で、リロードや共有で勝手に再現されるものでは
  // ないため（`IssueFilters`はクエリパラメータと同期している）。
  const aiSearch = useIssueAiSearch();
  const { search: requestAiSearch, clearError: clearAiSearchError } = aiSearch;
  const [aiSearchResult, setAiSearchResult] = useState<{
    query: string;
    issueIds: string[];
    /** 候補の上限を超えて対象外にした件数（画面に注記を出すため） */
    droppedCandidateCount: number;
  } | null>(null);
  // 検索語を変えたら通常の検索へ戻す。レンダー中に比較して捨てるのはTopBarの入力同期と同じ形
  // （effectで消すと、1フレームだけ古いAI結果で絞られた一覧が出る）。
  const [aiSearchSyncedQuery, setAiSearchSyncedQuery] = useState(filters.q);
  if (filters.q !== aiSearchSyncedQuery) {
    setAiSearchSyncedQuery(filters.q);
    if (aiSearchResult) setAiSearchResult(null);
    clearAiSearchError();
  }

  const aiMatchedIds = useMemo(
    () => (aiSearchResult ? new Set(aiSearchResult.issueIds) : null),
    [aiSearchResult],
  );
  // 一覧・左メニューの件数・ラベルの件数がすべて同じ条件を通るよう、AI検索の結果もここで混ぜる
  // （#1689・#1750と同じ理由で、片方だけ素のfiltersを使うと数字が食い違う）。
  const filtersWithAiSearch = useMemo(
    () => ({ ...filters, aiMatchedIds }),
    [filters, aiMatchedIds],
  );

  // 表示中のビューで実際に適用する絞り込み（#1750）。「ユーザーの確認待ち」「ユーザーの
  // 作業待ち」「質問」はリポジトリ横断で全体を見る場所なので、ここで条件が空へ解決される。
  const viewFilters = useMemo(
    () => resolveFiltersForView(filtersWithAiSearch, filters.view),
    [filtersWithAiSearch, filters.view],
  );

  // TopBarの絞り込み（キーワード・リポジトリ・状態・ラベル・担当者）を適用した集合。
  const viewFilteredIssues = useMemo(
    () => applyIssueFilters(issues, viewFilters),
    [issues, viewFilters],
  );

  // 計画レビューを作成中のIssue（#3701）。「ユーザーの確認待ち」の一覧からは外す
  const planReviewCreatingIssueIds = useMemo(
    () => selectPlanReviewCreatingIssueIds(issues, dispatch.jobs, new Date(now ?? Date.now())),
    [issues, dispatch.jobs, now],
  );

  const filteredIssues = useMemo(() => {
    const byView = filterIssuesByView(
      viewFilteredIssues,
      filters.view,
      currentUserLogin,
      issues,
      dependencyWaitingIssueIds,
    );
    const scoped =
      filters.view === "not-started" && reservedIssueIdsToHide
        ? byView.filter((issue) => !reservedIssueIdsToHide.has(issue.id))
        : byView;
    return sortIssues(
      // 「最新リリース」の基準時刻は絞り込み前の全Issueから求める（キーワード検索などで
      // 基準がずれて古いリリース分が現れないようにする）。
      filters.view === "check-user"
        ? scoped.filter((issue) => !planReviewCreatingIssueIds.has(issue.id))
        : scoped,
      filters.sort,
      filters.view,
    );
  }, [
    viewFilteredIssues,
    issues,
    filters.view,
    filters.sort,
    currentUserLogin,
    planReviewCreatingIssueIds,
    reservedIssueIdsToHide,
    dependencyWaitingIssueIds,
  ]);

  // AI検索へ渡す自由語（`label:`等のトークンを除いた残り）。これが空ならボタンを出さない。
  const aiSearchKeyword = useMemo(() => parseSearchQuery(filters.q).keyword, [filters.q]);

  const runAiSearch = useCallback(async () => {
    if (!aiSearchKeyword) return;
    // **候補は「自由語以外の条件を満たすIssue」**。自由語で先に文字列一致をかけてしまうと、
    // AIに探させたいIssueが候補から落ちる（文字列一致で0件のときに押す機能のため、
    // 候補まで0件になる）。トークン（label:等）とビューの絞り込みはそのまま効かせる。
    const baseFilters = resolveFiltersForView(
      { ...filters, q: extractSearchTokens(filters.q), aiMatchedIds: null },
      filters.view,
    );
    const candidates = sortIssues(
      filterIssuesByView(
        applyIssueFilters(issues, baseFilters),
        filters.view,
        currentUserLogin,
        issues,
        dependencyWaitingIssueIds,
      ),
      filters.sort,
      filters.view,
    );
    // 上限を超える分は新しい順に切る（プロンプトが膨らむため。切った件数は画面に出す）
    const targets = candidates.slice(0, ISSUE_SEARCH_CANDIDATE_LIMIT);
    const issueIds = await requestAiSearch(aiSearchKeyword, targets);
    if (!issueIds) return;
    setAiSearchResult({
      query: filters.q,
      issueIds,
      droppedCandidateCount: candidates.length - targets.length,
    });
  }, [
    aiSearchKeyword,
    filters,
    issues,
    currentUserLogin,
    requestAiSearch,
    dependencyWaitingIssueIds,
  ]);

  const clearAiSearch = useCallback(() => {
    setAiSearchResult(null);
    clearAiSearchError();
  }, [clearAiSearchError]);

  const topBarAiSearch = useMemo<TopBarAiSearch>(
    () => ({
      canRun: aiSearchKeyword !== "",
      isSearching: aiSearch.isSearching,
      notConfigured: aiSearch.notConfigured,
      error: aiSearch.error,
      // 件数は一覧と同じ集合から数える（AIが返した件数ではない。ビューやラベルの絞り込みで
      // さらに減ることがあり、左メニューの数字と食い違わせないため）
      matchedCount: aiSearchResult ? filteredIssues.length : null,
      droppedCandidateCount: aiSearchResult?.droppedCandidateCount ?? 0,
      run: () => {
        void runAiSearch();
      },
      clear: clearAiSearch,
    }),
    [
      aiSearchKeyword,
      aiSearch.isSearching,
      aiSearch.notConfigured,
      aiSearch.error,
      aiSearchResult,
      filteredIssues,
      runAiSearch,
      clearAiSearch,
    ],
  );

  // 絞り込みを指定しているのに、いま見ているビューでは効かない状態か（#1750）。
  // 黙って無視すると件数が変わらない理由が読めないため、一覧のヘッダーに注記を出す。
  const filtersIgnored = useMemo(
    () => hasIgnoredIssueFilters(filters, filters.view),
    [filters],
  );

  // ユーザーが「いまは実施しない」として伏せたIssue（#2398）。**件数・一覧・トースト・
  // 合図（オレンジの丸・スピナー）が同じ集合を読む**ので、`checkUserRunningIssueIds`と同じく
  // ここで1回だけ求めて配る。**下の合図の判定より前に置く**——合図の母集団からも引くため。
  const snoozedIssueIds = useMemo(
    () => selectSnoozedIssueIds(issues, snoozes, now ?? Date.now()),
    [issues, snoozes, now],
  );

  // 「ユーザーの確認待ち」に並ぶIssue（#1613）。マージ待ちPRの重複除去に使うため、
  // どのビューを表示していても求める。絞り込みを適用しないビュー（#1750）なので、
  // 母集団は絞り込み前の全Issue。
  const checkUserIssues = useMemo(
    () =>
      filterIssuesByView(
        applyIssueFilters(issues, resolveFiltersForView(filters, "check-user")),
        "check-user",
        currentUserLogin,
        issues,
      ),
    [issues, filters, currentUserLogin],
  );
  // 一覧の行に出す前提待ちの印は、手作業Issue以外にも広げる（#2003）。
  const prerequisiteReadiness = useMemo(
    () => computeIssuePrerequisiteReadiness(issues),
    [issues],
  );
  // スマホの絞り込みシートに出すラベルの選択肢。スマホはPC側の絞り込み（filters）とは別の
  // クエリ（mview/mlabels等）で動くため、絞り込み前の全Issueから求める。
  const labelSummary = useMemo(() => computeLabelSummary(issues), [issues]);
  const assigneeOptions = useMemo(() => getAssigneeOptions(issues), [issues]);

  // PC版Issue一覧のスクロール位置を保存・復元する単位（#773）。絞り込み条件が変われば
  // 別の一覧として扱い、先頭から表示する。
  const issueListScrollKey = useMemo(
    () =>
      buildIssueListScrollKey([
        "pc",
        filters.view,
        filters.q,
        filters.repos.join(","),
        filters.state,
        filters.labels.join(","),
        filters.assignee,
        filters.sort,
        // AI検索の結果で絞り込むと並ぶ行が変わるため、別の一覧として扱う（#1788）
        aiSearchResult ? "ai" : "",
      ]),
    [filters, aiSearchResult],
  );

  // Issue作成ダイアログのリポジトリ選択肢は、サイドメニューで非表示にしたリポジトリを
  // 除いたもの（メニューに表示中のリポジトリ一覧）に揃える（#367）。
  const visibleRepositories = useMemo(
    () => repositories.filter((repo) => !repo.hidden),
    [repositories],
  );
  /**
   * 「コードレビュー」ビューのリポジトリ別の枠（#3092）の材料。レビューIssueは状態で絞る前の全件
   * （一覧に並ぶのはopenだけ。#3141）で、非表示にしたリポジトリのものは`issues`の時点で外れている。
   */
  const codeReviewIssues = useMemo(() => issues.filter(isCodeReviewIssue), [issues]);
  const codeReviewRepositoryFullNames = useMemo(
    () => visibleRepositories.map((repo) => repo.fullName),
    [visibleRepositories],
  );

  // 「Issueを作成」ダイアログのリポジトリ選択肢は、上の`visibleRepositories`からさらに
  // `excludedFromIssueCreation`を除いたもの（#2760）。左メニュー等の表示（`visibleRepositories`）
  // には影響させない、Issue作成の選択欄だけを絞るための独立した集合。
  const creatableRepositories = useMemo(
    () => visibleRepositories.filter((repo) => !repo.excludedFromIssueCreation),
    [visibleRepositories],
  );
  // 設定の「条件変更のIssueを起案」が、作成ダイアログで選べない行を無効にするための名前の集合（#3590）
  const creatableRepositoryNames = useMemo(
    () => creatableRepositories.map((repo) => repo.fullName),
    [creatableRepositories],
  );

  // マージ直後はGitHub側の反映を待たずにマージ済みとして描く（#1756）。反映するのは
  // 「マージした時点の取得結果」に対してだけで、再取得（fetchedAtの更新）後は取得できた内容を
  // 正とする（マージできていなければまた一覧に現れる）。
  //
  // **以前はここで一覧から伏せていたが、伏せるのはPR一覧にとってしか正しくない**——同じ集合を
  // ブランチ画面がレーンの組み立てに使っているため、PRが消えるとレーンが「PR未作成」に化けていた。
  const [mergedPullRequests, setMergedPullRequests] = useState<{
    merges: OptimisticMerge[];
    fetchedAt: string | null;
  }>({ merges: [], fetchedAt: null });
  const optimisticMerges = useMemo(
    () =>
      mergedPullRequests.fetchedAt === openPullRequests.fetchedAt ? mergedPullRequests.merges : [],
    [mergedPullRequests, openPullRequests.fetchedAt],
  );

  // マージ済みとして反映したうえで、左メニューでリポジトリを絞り込んでいるときはPR一覧も同じ
  // 絞り込みに従わせた集合。状態別ビュー（#1312）を掛ける前のこれを、一覧と左メニューの件数
  // （#1389）の共通の母集団にする。Issue側のnavCountsと同じで、ここを揃えておかないと
  // メニューの件数と一覧に並ぶ件数が食い違う。
  const visiblePullRequests = useMemo(() => {
    const visible = applyOptimisticMerges(openPullRequests.pullRequests, optimisticMerges);
    return filters.repos.length === 0
      ? visible
      : visible.filter((pullRequest) => filters.repos.includes(pullRequest.repositoryFullName));
  }, [openPullRequests.pullRequests, filters.repos, optimisticMerges]);

  // リポジトリ横断で見る場所へ渡す母集団。**TopBarのリポジトリ絞り込みには従わせない。**
  // 渡す先は「ユーザーの確認待ち」に並ぶマージ待ちPR・
  // ブランチ画面（#1750）の3つで、どれもリポジトリ横断で「いま人が動かないと止まるもの」を
  // 見る場所。Issue側（絞り込みを適用しないビュー）と揃えないと、絞り込んだ瞬間にPRだけ消えて
  // 件数の意味が変わる。マージ済みとして先に反映したぶん（#1756）だけは、こちらにも効かせる
  // ——ブランチ画面のマージボタンが消えるのはこの集合を通ってのことなので、外すと二度押せる。
  const crossRepositoryPullRequests = useMemo(
    () => applyOptimisticMerges(openPullRequests.pullRequests, optimisticMerges),
    [openPullRequests.pullRequests, optimisticMerges],
  );

  // 確認待ちのうち、まだエージェントが動いていて押せる操作が無いもの（#2174）。
  // **左メニューの件数・一覧のヘッダーが同じ集合を読む**ので、ここで1回だけ求めて配る。
  const checkUserRunningIssueIds = useMemo(
    () =>
      selectCheckUserRunningIssueIds(checkUserIssues, {
        pullRequests: crossRepositoryPullRequests,
        sessions: dispatch.sessions,
        // 計画・質問の待ちは`activity`に現れないので、待ちそのものを材料に足す（#2238）
        planRequests: dispatch.planRequests,
        questionRequests: dispatch.questionRequests,
        // 計画レビューの作成中は確認待ちに数えない（#3625）
        jobs: dispatch.jobs,
        now,
      }),
    [
      dispatch.jobs,
      checkUserIssues,
      crossRepositoryPullRequests,
      dispatch.sessions,
      dispatch.planRequests,
      dispatch.questionRequests,
      now,
    ],
  );

  // 左メニューの件数（#1689・#1750）。ビューごとに適用する絞り込みが違うため、
  // 絞り込み前の全Issueと条件を渡して中で解決させる（一覧と同じ関数を通す）。
  // 「ユーザーの確認待ち」だけは実行中のIssueを外した数にする（#2174）。
  // 保留中はどのビューの数からも外す（#2398・#2456）。
  const navCounts = useMemo(
    () =>
      computeNavCountsForFilters(
        issues,
        filtersWithAiSearch,
        currentUserLogin,
        issues,
        checkUserRunningIssueIds,
        snoozedIssueIds,
        reservedIssueIdsToHide,
        dependencyWaitingIssueIds,
      ),
    [
      issues,
      filtersWithAiSearch,
      currentUserLogin,
      checkUserRunningIssueIds,
      snoozedIssueIds,
      reservedIssueIdsToHide,
      dependencyWaitingIssueIds,
    ],
  );

  // スマホの件数（#5972）。**PC側の絞り込み（`filtersWithAiSearch`）は適用しない。** スマホの一覧は
  // 適用せず、画面から解除もできないため、掛けるとホームの数字だけが一覧と食い違う
  const mobileNavCounts = useMemo(
    () =>
      computeNavCountsForFilters(
        issues,
        UNFILTERED_ISSUE_FILTERS,
        currentUserLogin,
        issues,
        checkUserRunningIssueIds,
        snoozedIssueIds,
        reservedIssueIdsToHide,
        dependencyWaitingIssueIds,
      ),
    [
      issues,
      currentUserLogin,
      checkUserRunningIssueIds,
      snoozedIssueIds,
      reservedIssueIdsToHide,
      dependencyWaitingIssueIds,
    ],
  );

  const pullRequestDetail = usePullRequestDetail(filters.pr);

  // 一覧・左メニュー・見出しに使うPRのビュー（#5024）。一覧の外から開いた経路（ブランチ画面・
  // 通知・本文中のリンク・プッシュ通知のURL）は`prview`を持たないので、開いたPRが載るビューを
  // 選ぶ。既定の`all`のままだと、本番リリースPRは一覧から外してある（#4542）ため左に出ない。
  // 材料はリポジトリ絞り込み前の一覧、無ければ詳細APIの結果（マージ済みなど一覧外のPR）。
  const effectivePullRequestView = useMemo<PullRequestViewId>(() => {
    if (isPullRequestViewExplicit || !filters.pr) return filters.prview;
    const opened =
      crossRepositoryPullRequests.find((pullRequest) => pullRequest.id === filters.pr) ??
      (pullRequestDetail.detail?.id === filters.pr ? pullRequestDetail.detail.summary : null);
    return opened ? resolvePullRequestViewFor(opened) : filters.prview;
  }, [
    isPullRequestViewExplicit,
    filters.pr,
    filters.prview,
    crossRepositoryPullRequests,
    pullRequestDetail.detail,
  ]);

  const filteredPullRequests = useMemo(
    () => filterPullRequestsByView(visiblePullRequests, effectivePullRequestView),
    [visiblePullRequests, effectivePullRequestView],
  );

  // 左メニュー「Pull Request」セクションの件数（#1389）。取得前に0を出さないよう、
  // 1度でも取得できたか（fetchedAt）を渡す。
  const pullRequestNavCounts = useMemo(
    () =>
      computePullRequestNavCounts(
        visiblePullRequests,
        openPullRequests.fetchedAt !== null,
        openPullRequests.error !== null,
      ),
    [visiblePullRequests, openPullRequests.fetchedAt, openPullRequests.error],
  );

  // スマホのPRの一覧・件数・丸（#5972）。Issueと同じ理由で、リポジトリ絞り込みを掛けない集合を読む
  const mobileFilteredPullRequests = useMemo(
    () => filterPullRequestsByView(crossRepositoryPullRequests, effectivePullRequestView),
    [crossRepositoryPullRequests, effectivePullRequestView],
  );
  const mobilePullRequestNavCounts = useMemo(
    () =>
      computePullRequestNavCounts(
        crossRepositoryPullRequests,
        openPullRequests.fetchedAt !== null,
        openPullRequests.error !== null,
      ),
    [crossRepositoryPullRequests, openPullRequests.fetchedAt, openPullRequests.error],
  );
  const mobileMergePendingAttention = useMemo(
    () =>
      countMergePendingAttention(crossRepositoryPullRequests, openPullRequests.fetchedAt !== null),
    [crossRepositoryPullRequests, openPullRequests.fetchedAt],
  );

  // 「ユーザーの確認待ち」へ一緒に出すマージ待ちPR（#1613）。対応Issueが同じ一覧に並ぶものも
  // 並べる（#3345）——件数だけは下の`checkUserPullRequestCount`で二重に数えないようにする。
  // **リポジトリ絞り込みは掛けない**
  // （#1750）——並ぶ先が絞り込みを適用しないビューなので、掛けると同じ一覧の中でIssueだけ
  // 全体・PRだけ絞られた状態になる。
  // 保留中（#2398）は一覧から外し、「保留中N件」の1行へ合流させる。**外すのは押せる状態の
  // ものだけ**で、CI・判定の完了待ちの件数はそのまま（`splitSnoozedPullRequests`）
  const { listed: mergePendingPullRequests, snoozed: snoozedMergePendingPullRequests } = useMemo(
    () =>
      splitSnoozedPullRequests(
        pullRequestsAwaitingUserMerge(crossRepositoryPullRequests),
        snoozes,
        now ?? Date.now(),
      ),
    [crossRepositoryPullRequests, snoozes, now],
  );

  // 確認待ちに並んでいるIssue（#3345）。枠のカードに「対応Issue」の印を付けるのと、
  // 件数から対応Issueが並んでいるPRを外すのに使う
  const listedCheckUserIssueKeys = useMemo(
    () => checkUserIssueKeys(checkUserIssues),
    [checkUserIssues],
  );

  // 確認待ちの件数へ足すPRの数（#1713・#3345）。対応Issueが同じ一覧に並んでいるPRは
  // そのIssueとして既に数えているため足さない。左メニュー・一覧ヘッダー・スマホホームの
  // 「要対応」・下タブが同じ数を読む
  const checkUserPullRequestIds = useMemo(
    () =>
      pullRequestsCountedAsCheckUser(mergePendingPullRequests, listedCheckUserIssueKeys).map(
        (pullRequest) => pullRequest.id,
      ),
    [mergePendingPullRequests, listedCheckUserIssueKeys],
  );
  const checkUserPullRequestCount = checkUserPullRequestIds.length;

  // 伏せたPRの期限。一覧の1行が「最短でいつ戻るか」を出すのに使う
  const snoozedMergePendingEntries = useMemo(
    () =>
      snoozedMergePendingPullRequests.flatMap((pullRequest) => {
        const entry = findActiveSnooze(
          snoozes,
          {
            kind: "pull-request",
            repositoryFullName: pullRequest.repositoryFullName,
            number: pullRequest.number,
          },
          now ?? Date.now(),
        );
        return entry ? [entry] : [];
      }),
    [snoozedMergePendingPullRequests, snoozes, now],
  );

  // 上の一覧から外した「CI・判定の完了待ち」の件数（#2081）。**件数には足さず**、枠の下の
  // 1行にだけ出す。押せないPRを並べないぶん、あと何件来るのかは読めるようにしておく。
  const mergeCheckWaitingCount = useMemo(
    () => pullRequestsWaitingForMergeChecks(crossRepositoryPullRequests).length,
    [crossRepositoryPullRequests],
  );

  // 「ユーザーの確認待ち」に並ぶマージ待ちPRの取り直し（#2175）。PCの「更新」ボタンと、
  // スマホで一覧を下へ引っ張る操作が同じ入口を使う。**`refreshFromPull`を通す**のは、
  // 飛んでいる取得の完了を待って返し、失敗を画面に出すのがこのフックではこれだけのため
  // （#1947。`refresh`は同期の合図で、待っても取得の完了とは無関係に返る）。
  const refreshCheckUserPullRequests = openPullRequests.refreshFromPull;

  // 「あなたの番」（#6679）。ホーム・左メニュー・全画面の順送り・スマホのホームタブが同じ結果を読む。
  // どのビューもリポジトリ横断で数え、TopBarの絞り込みには従わせない
  const [releaseNeeds, setReleaseNeeds] = useState<ReleaseNeed[] | null>(null);
  const [isReleaseNeedsFailed, setReleaseNeedsFailed] = useState(false);
  const handleReleaseNeedsChange = useCallback((needs: ReleaseNeed[] | null, failed: boolean) => {
    setReleaseNeeds(needs);
    setReleaseNeedsFailed(failed);
  }, []);
  const yourTurn = useMemo(() => {
    const select = (view: NavViewId) =>
      selectNavViewIssues(view, issues, UNFILTERED_ISSUE_FILTERS, currentUserLogin, issues, snoozedIssueIds);
    const manualSteps = select("manual-step");
    const manualReadiness = computeManualStepReadiness(manualSteps, issues);
    return computeYourTurn({
      publicationRepositories: dispatch.releases.active
        .filter((release) => release.status === "your_turn")
        .map((release) => release.repositoryFullName),
      releaseNeeds: releaseNeeds ?? [],
      pullRequests: crossRepositoryPullRequests,
      snoozes,
      now: now ?? Date.now(),
      snoozedIssues: issues.filter((issue) => snoozedIssueIds.has(issue.id)),
      checkUserIssues: sortIssues(
        select("check-user").filter((issue) => !checkUserRunningIssueIds.has(issue.id)),
        "created",
        "check-user",
      ),
      manualStepIssues: manualSteps.filter((issue) => manualReadiness.get(issue.id)?.ready),
      leftoverIssues: select("release-leftover"),
    });
  }, [
    issues,
    currentUserLogin,
    snoozedIssueIds,
    dispatch.releases.active,
    releaseNeeds,
    crossRepositoryPullRequests,
    snoozes,
    now,
    checkUserRunningIssueIds,
  ]);
  const yourTurnCard = useMemo<YourTurnCardData>(() => {
    // PRと公開の材料がそろう前に数字を出さない（少ない数を「これで全部」と読ませない）
    const prFailed = openPullRequests.fetchedAt === null && openPullRequests.error !== null;
    const prCount = resolveNavCount(
      openPullRequests.fetchedAt === null ? null : yourTurn.mergePullRequestIds.length,
      prFailed,
    );
    const publishCount = resolveNavCount(
      releaseNeeds === null || isReleaseNeedsFailed ? null : yourTurn.publishRepositories.length,
      isReleaseNeedsFailed,
    );
    return {
      total:
        typeof prCount === "string" ? prCount : typeof publishCount === "string" ? publishCount : yourTurn.total,
      counts: {
        approval:
          typeof prCount === "string"
            ? prCount
            : typeof publishCount === "string"
              ? publishCount
              : (prCount ?? 0) + (publishCount ?? 0) + yourTurn.checkUserIssueIds.length,
        work: yourTurn.manualStepIssueIds.length + yourTurn.leftoverIssueIds.length,
      },
    };
  }, [yourTurn, releaseNeeds, isReleaseNeedsFailed, openPullRequests.fetchedAt, openPullRequests.error]);

  // スマホの「マージ待ち」には、「あなたの番」で数えたPRを必ず並べる（#6765）。通常の一覧は
  // 本番リリース系のPRを除くが、PCと違って上部の枠が無いため、ここで足さないと開けない
  const mobileExtraMergePullRequests = useMemo(() => {
    const listed = new Set(
      filterPullRequestsByView(crossRepositoryPullRequests, "completed").map((pullRequest) => pullRequest.id),
    );
    return crossRepositoryPullRequests.filter(
      (pullRequest) =>
        yourTurn.mergePullRequestIds.includes(pullRequest.id) && !listed.has(pullRequest.id),
    );
  }, [crossRepositoryPullRequests, yourTurn]);

  // 承認待ち・作業待ちの一覧（#6789）。並びは「あなたの番」の数え方のまま
  const yourTurnLists = useMemo(() => {
    const issueById = new Map(issues.map((issue) => [issue.id, issue]));
    const pullRequestById = new Map(crossRepositoryPullRequests.map((pr) => [pr.id, pr]));
    const pickIssues = (ids: readonly string[]) =>
      ids.flatMap((id) => issueById.get(id) ?? []);
    return {
      approval: pickIssues(yourTurn.checkUserIssueIds),
      work: pickIssues([...yourTurn.manualStepIssueIds, ...yourTurn.leftoverIssueIds]),
      pullRequests: yourTurn.mergePullRequestIds.flatMap((id) => pullRequestById.get(id) ?? []),
    };
  }, [issues, crossRepositoryPullRequests, yourTurn]);

  // モーダル（#6677）で処理できる対象は「あなたの番」と同じ
  const checkFlowKeys = yourTurn.flowKeys;
  const checkFlowReady =
    dispatch.isLoaded &&
    releaseNeeds !== null &&
    (openPullRequests.fetchedAt !== null || openPullRequests.error !== null);

  // 確認待ちの一覧からは、ユーザーのマージを待っているPRの対応Issueを外し「マージ待ち」へ寄せる
  // （#3650・#6679）。対応するopenなPRが無い`01.check-merge`のIssue（事後の確認）は残す
  const mobileMergePendingIssueKeys = useMemo(
    () => mergePendingIssueKeys(crossRepositoryPullRequests),
    [crossRepositoryPullRequests],
  );

  // PCの「マージ待ち」一覧の上部に置く枠（#6679）。一覧はリポジトリ絞り込みに従うので合わせる
  const mergeBoxPullRequests = mergePendingPullRequests.filter(
    (pullRequest) => filters.repos.length === 0 || filters.repos.includes(pullRequest.repositoryFullName),
  );
  const mergeBoxHiddenIds = new Set(
    [...mergeBoxPullRequests, ...snoozedMergePendingPullRequests].map((pullRequest) => pullRequest.id),
  );

  // ブランチ画面のリリースの束が組み立てられる状態か（#1711）。**要求した`scope`ではなく、
  // 手元にある取得結果の母集団で判断する。** ブランチ画面を開いた直後は`open`のときの結果が
  // 残っており、そこにはマージ済みのPRが1件も無いため、揃ったものとして描くと直前に本番へ
  // 出した版ごと画面から消える。
  const mergedPullRequestsLoaded = openPullRequests.loadedScope === "all";

  // 公開画面は、`all`が揃う前でも届いたリポジトリから描く（#6700）。途中の一覧はこの画面の
  // 中だけで使い、他の画面の件数や通知の判定には混ぜない
  const pullRequestProgress = mergedPullRequestsLoaded ? null : openPullRequests.progress;
  const flowPullRequests = useMemo(
    () =>
      pullRequestProgress === null
        ? crossRepositoryPullRequests
        : [
            ...crossRepositoryPullRequests.filter(
              (pullRequest) =>
                !pullRequestProgress.loadedRepositories.has(pullRequest.repositoryFullName),
            ),
            ...applyOptimisticMerges(pullRequestProgress.pullRequests, optimisticMerges),
          ],
    [crossRepositoryPullRequests, pullRequestProgress, optimisticMerges],
  );
  const flowPullRequestFailedRepositories = pullRequestProgress
    ? [...openPullRequests.failedRepositories, ...pullRequestProgress.failedRepositories]
    : openPullRequests.failedRepositories;

  // ブランチ状況（#1455）。取得はこの画面を開いている間だけ。自動更新はユーザーが間隔を
  // 選んだときだけ回る（#1767。既定は自動更新しない）。
  const branchFlowStatus = useBranchFlow(isFlowPaneActive, flowAutoRefreshIntervalMs);
  // 「過去のリリース」で遡ったときだけ取り足す古いPR（#4844）。母集団へ足すのはブランチ画面だけ
  const branchFlowHistory = useBranchFlowHistory();

  // AI使用量の期間（#2504）。選んだ期間は端末のlocalStorageに残す（画面を開き直すたびに
  // 30日へ戻ると、毎回選び直すことになる）。
  const [storedUsageDays, setUsageDays] = usePersistedState<number>("issue-deck:usage-days", 7);
  const usageDays = SESSION_USAGE_PERIODS.some((period) => period.days === storedUsageDays)
    ? storedUsageDays
    : 7;
  const sessionUsage = useSessionUsage(isUsagePaneActive, usageDays);

  // リリース履歴（#2726）。取得はこの画面を開いている間だけ。非表示リポジトリぶんは
  // クライアント側で除く（#2279「Issueとリリース状況はクライアント側で除く」と同じ方針）。
  const releaseHistory = useReleaseHistory(isReleaseHistoryPaneActive);

  // 用の済んだPush通知を、この端末の通知センターから閉じる（#2407）。`public/sw.js`が
  // 通知を閉じるのはタップされたときだけなので、片付いたぶんはここで閉じる。
  // **渡すのは絞り込み前の全Issue**——いま見ているリポジトリに関係なく
  // 届いた通知を対象にする。Issue一覧はサーバー側の取得結果から始まるので常にあるが、
  // PR一覧はマウント後の取得を待つ（`fetchedAt`がnullのうちは判断させない）
  usePushNotificationCleanup({
    issues: allIssues,
    pullRequests: openPullRequests.fetchedAt === null ? null : openPullRequests.pullRequests,
    failedRepositories: openPullRequests.failedRepositories,
    // 公開完了の通知はリリース履歴を見たら閉じる（#6241）。`pane`はスマホで別の画面へ移っても
    // 残りうるので、画面幅で実際に見えている側を見る
    releaseHistoryViewed:
      releaseHistory.entries !== null &&
      (isMobileViewport ? mobileScreen.kind === "release-history" : filters.pane === "releases"),
  });


  const iosExtensionStartProps = {
    repositories,
    issues: allIssues,
    onIssueUpdated: registerCreatedIssue,
    onNightlyRunQueued: nightlyRun.refresh,
    claudeLocalModel,
    codexModel,
    defaultDispatchAgent,
    dispatchFailoverEnabled,
    dispatchFailoverThresholdPercent,
  };
  // 左メニュー「構想」の件数（#3639）
  const { count: ideasCount, refresh: refreshIdeasCount } = useIdeasCount();
  // 「iOS拡張」のカード・左メニューの件数（#6015）
  const { count: iosExtensionsCount, update: updateIosExtensionsCount } = useIosExtensionsCount();
  // リモートセッション（#4743）で起動先に並べるリポジトリ。一覧と同じく見えているものだけ
  const remoteSessionRepositories = useMemo(
    () => repositories.filter((repo) => !repo.hidden && !repo.archived),
    [repositories],
  );
  /** 左メニューの件数。次の5時間枠に積んである予定の総数 */
  const nightlyRunQueuedCount = resolveNavCount(
    nightlyRun.state?.nextWindow.queued.length ?? null,
    nightlyRun.error !== null,
  );
  // 左メニューの「リモートセッション」に出す起動数（#4948）。実行状況と同じ取得結果を数える
  const remoteSessionNav = summarizeRemoteSessionNav(dispatch.remoteSessions, dispatch.isLoaded);
  const visibleReleaseHistoryEntries = useMemo(
    () =>
      releaseHistory.entries ? selectVisibleReleaseHistory(releaseHistory.entries, repositories) : null,
    [releaseHistory.entries, repositories],
  );
  // 動作確認の対象に選べるリポジトリ（#2930）。**一覧と同じ母集団**（アーカイブ済みと
  // 左メニューで非表示にしたぶんを除く）にする——リリース履歴に出てこないリポジトリを
  // 選べても、その未確認はどこにも現れない。
  const releaseCheckRepositoryOptions = useMemo(
    () =>
      repositories
        .filter((repository) => !repository.archived && !repository.hidden)
        .map((repository) => ({
          id: repository.id,
          name: repository.name,
          fullName: repository.fullName,
        })),
    [repositories],
  );
  // 対象の材料は`ConnectedRepository`（サーバーが描いた時点で入っている）から作る。
  // リリース履歴APIの応答に相乗りさせると、選択欄が重い取得の完了まで全部オフに見える。
  const releaseCheckTargets = useMemo(
    () =>
      repositories
        .filter((repository) => repository.releaseCheckSince !== null)
        .map((repository) => ({
          repoFullName: repository.fullName,
          since: repository.releaseCheckSince as string,
        })),
    [repositories],
  );
  /**
   * 左メニュー・フッタータブへ渡す未確認件数（#2951）。**「リリース履歴」画面を開いていて
   * 取得済みのあいだだけ値を持つ**（`visibleReleaseHistoryEntries`が`null`なら`null`のまま
   * `NotificationProvider`へ渡し、常時ポーリングの値にフォールバックさせる）。
   *
   * 画面で「確認済みにする」を押すと`releaseHistory.checkRecords`が楽観的更新されるため、
   * ここも即座に再計算され、左メニュー・フッタータブのバッジがポーリングを待たずに動く
   * （計画レビューの指摘。ポーリングだけだと最大5分バッジが古いまま残っていた）。
   * 母集団は画面のヘッダー「未確認 N件」と同じ`visibleReleaseHistoryEntries`（非表示
   * リポジトリを除いたもの）に揃える。
   */
  const releaseHistoryUncheckedCountOverride = useMemo(() => {
    if (visibleReleaseHistoryEntries === null) return null;
    const checkIndex = buildReleaseCheckIndex(releaseCheckTargets, releaseHistory.checkRecords);
    return countUncheckedReleases(visibleReleaseHistoryEntries, checkIndex);
  }, [visibleReleaseHistoryEntries, releaseCheckTargets, releaseHistory.checkRecords]);

  /**
   * 使用量の明細からIssueまたはPRを開く（#2504・#2650）。**記録はリポジトリ名（ownerを除く）
   * しか持たない**ので、接続済みリポジトリの一覧でフルネームへ戻す。
   *
   * issueNumberがあればIssueとして扱い、一覧に載っていれば画面の詳細を開き、載っていなければ
   * （既にcloseされて取得の対象から外れているものなど）GitHubのIssueページを開く。**使用量に
   * 出るIssueの多くは完了済み**なので、画面で開けないものを押せないままにすると、明細から
   * 辿れない行のほうが多くなる。issueNumberが無くprNumberだけの行（developへのPRレビュー等、
   * Issueに一意に紐づかない実行）はGitHubのPRページを直接開く。
   */
  function openUsageIssue(repositoryName: string, issueNumber: number | null, prNumber: number | null) {
    const repository = repositories.find(
      (item) => item.fullName === repositoryName || item.fullName.endsWith(`/${repositoryName}`),
    );
    if (!repository) return;
    if (issueNumber !== null) {
      const issue = allIssues.find(
        (item) => item.repositoryFullName === repository.fullName && item.number === issueNumber,
      );
      if (issue) {
        openIssueFromLink(issue.id);
        return;
      }
      window.open(`https://github.com/${repository.fullName}/issues/${issueNumber}`, "_blank", "noopener");
      return;
    }
    if (prNumber !== null) {
      window.open(`https://github.com/${repository.fullName}/pull/${prNumber}`, "_blank", "noopener");
    }
  }

  // 本番デプロイ状況（#1579）。**デプロイが動いている間だけ**30秒ごとに取り直す。
  // まだ本番へ出ていないかの判定には直近のリリースのマージ時刻が要るので、PR一覧から
  // その1点だけを渡す（フック側が自分でポーリングの要否を決める）。
  // 母集団はブランチ画面と揃える（#1750）。全リポジトリを出す画面なのにデプロイ状況だけ
  // 絞られると、行によって出たり出なかったりする。
  const latestReleaseMergedAt = useMemo(
    () => latestReleaseMergedAtByRepository(crossRepositoryPullRequests),
    [crossRepositoryPullRequests],
  );
  const deployStatus = useDeployStatus(isFlowPaneActive, latestReleaseMergedAt);

  // ブランチ画面でのリポジトリ表示（#5087）。絞り込みは`BranchFlowView`が取得済みの一覧に対して
  // 行うので、ここでは設定値をリポジトリ名で引けるようにするだけ（取得・一括リリースの対象は変えない）
  const branchViewModes = useMemo(
    () =>
      Object.fromEntries(
        repositories.map((repo) => [repo.fullName, repo.branchViewMode ?? "always"]),
      ) as Record<string, BranchViewMode>,
    [repositories],
  );

  // Issue・ブランチ・PRを1本の流れへ束ねたモデル（#1455）。PRとIssueは既存の取得結果を
  // そのまま使い、新しくGitHubへ問い合わせるのはブランチ状況だけにしている。
  const branchFlow = useMemo(
    () =>
      buildBranchFlow({
        // **リポジトリ絞り込みは適用しない**（#1750）。この画面はリポジトリ横断で流れを俯瞰
        // する場所なので、選択中のリポジトリは絞り込む代わりに先頭へ寄せ、展開して見せる。
        repositories: orderRepositoriesBySelection(
          visibleRepositories.filter((repo) => !repo.archived),
          filters.repos,
        ),
        // マージ直後のPRをマージ済みとして反映した集合（リポジトリ絞り込みは掛けない）。
        // 「過去のリリース」で取り足した古いPRは重複を除いて後ろへ足す（#4844）
        pullRequests: mergeHistoryPullRequests(flowPullRequests, branchFlowHistory.pullRequests),
        // 本文とラベルは手作業Issue（71.manual-step）の紐づけに使う（#1510）。
        // どちらもDBキャッシュ由来で、渡すのに追加の取得は要らない
        issues: issues.map((issue) => ({
          ...issue,
          labels: issue.labels.map((label) => label.name),
          dependencyWaiting: dependencyWaitingIssueIds.has(issue.id),
        })),
        branchStatuses: branchFlowStatus.branchStatuses,
        deployStatuses: deployStatus.deployStatuses,
        // 未取得・取得失敗を「本番反映」と読まないための取得状態（#5774）
        deployLoad: {
          loaded: deployStatus.fetchedAt !== null,
          failed: deployStatus.hasFailed,
          failedRepositories: deployStatus.failedRepositories,
        },
        // 前提待ちの判定は一覧・詳細と同じ結果を使う（#4748）
        prerequisiteReadiness,
      }),
    [
      visibleRepositories,
      filters.repos,
      flowPullRequests,
      branchFlowHistory.pullRequests,
      issues,
      branchFlowStatus.branchStatuses,
      deployStatus.deployStatuses,
      deployStatus.fetchedAt,
      deployStatus.hasFailed,
      deployStatus.failedRepositories,
      prerequisiteReadiness,
      dependencyWaitingIssueIds,
    ],
  );

  // 詳細を開いているPR（#1087）。ヘッダーの材料を一覧と詳細のどちらから採るかは
  // `resolvePullRequestHeader`（#1578・#2149。確認待ちのモーダルと共用する）。
  const selectedPullRequest = useMemo(
    () =>
      resolvePullRequestHeader(
        filters.pr,
        // 表示中のビューから外れているPRでも一覧の新しい値を使う（#5210）。絞り込み後から探すと、
        // 詳細を開いた時点の値で固まり、push後も修正前の判定が「最新」に見え続ける
        crossRepositoryPullRequests,
        openPullRequests.fetchedAt,
        pullRequestDetail.detail,
      ),
    [crossRepositoryPullRequests, filters.pr, openPullRequests.fetchedAt, pullRequestDetail.detail],
  );

  // 「ユーザーの確認待ち」に並ぶマージ待ちPRを、その場に重ねて開く（#2149）。**PR一覧画面へ
  // 遷移しない**——確認待ちは上から順に片付ける場所で、1件開くたびに画面ごと移ると続きを
  // 見るのに毎回戻る操作が要る。開いているかどうかは`prmodal`クエリが正（`pr`と分ける理由と
  // 重ね表示をstateで持たない理由は`pull-request-detail-dialog.tsx`）。
  const modalPullRequestDetail = usePullRequestDetail(filters.prmodal);
  // ヘッダーの材料は、一覧に並んでいるものと同じ母集団（リポジトリ絞り込みを掛けない
  // `crossRepositoryPullRequests`）から引く。押した直後にヘッダーを描けるので、詳細の
  // 取得を待つのは本文とコメントだけになる。
  const modalPullRequest = useMemo(
    () =>
      resolvePullRequestHeader(
        filters.prmodal,
        crossRepositoryPullRequests,
        openPullRequests.fetchedAt,
        modalPullRequestDetail.detail,
      ),
    [
      filters.prmodal,
      crossRepositoryPullRequests,
      openPullRequests.fetchedAt,
      modalPullRequestDetail.detail,
    ],
  );
  const pullRequestIssueSuggestions = useMemo(
    () =>
      selectedPullRequest
        ? getRepoIssueSuggestions(allIssues, selectedPullRequest.repositoryFullName)
        : [],
    [allIssues, selectedPullRequest],
  );
  const modalPullRequestIssueSuggestions = useMemo(
    () =>
      modalPullRequest
        ? getRepoIssueSuggestions(allIssues, modalPullRequest.repositoryFullName)
        : [],
    [allIssues, modalPullRequest],
  );


  function handlePullRequestMerged(pullRequest: PullRequestSummary) {
    const merge: OptimisticMerge = { id: pullRequest.id, mergedAt: new Date().toISOString() };
    setMergedPullRequests((prev) => ({
      merges: prev.fetchedAt === openPullRequests.fetchedAt ? [...prev.merges, merge] : [merge],
      fetchedAt: openPullRequests.fetchedAt,
    }));
    // マージしたPRの詳細は用済みなので閉じて一覧へ戻す（スマホでは一覧画面へ戻る）。
    if (filters.pr === pullRequest.id) selectPullRequest(null);
    // 確認待ちの一覧から重ねて開いていた場合も同じ（#2149）。マージすると一覧から外れるため、
    // 閉じないと「押せるものが無い詳細」が残る。
    if (filters.prmodal === pullRequest.id) selectPullRequestModal(null);
    openPullRequests.refresh();
  }

  /**
   * PR詳細の「…」メニューからクローズできたとき（#3161）。`handlePullRequestMerged`から
   * 楽観反映（「マージ済み」の上書き）だけを除いた形——閉じたPRをマージ済みとして出すと嘘になる。
   * 詳細を閉じるのは`pr`・`prmodal`の両方を見る（確認待ちの重ね表示から閉じた場合も、
   * 操作できない詳細を残さないため）。
   */
  function handlePullRequestClosed(pullRequest: PullRequestSummary) {
    if (filters.pr === pullRequest.id) selectPullRequest(null);
    if (filters.prmodal === pullRequest.id) selectPullRequestModal(null);
    openPullRequests.refresh();
  }

  /**
   * ブランチ画面からマージできたとき（#1756）。
   *
   * マージ済みとしての反映（＝同じPRを二度マージできないこと）は`handlePullRequestMerged`が
   * 担い、ここではこの画面が持つ他の2つの取得——ブランチ状況と本番デプロイ状況——も
   * 取り直す。ヘッダーの「更新」が3つまとめて取り直しているのと同じ組み合わせ。
   */
  function handleBranchFlowMerged(pullRequest: PullRequestSummary) {
    handlePullRequestMerged(pullRequest);
    branchFlowStatus.refresh();
    deployStatus.refresh();
  }

  /**
   * 画面内のIssue・PRリンクをIssueDeckの中で開く（#1260）。
   *
   * GitHubは`/issues/<番号>`でPRも開けるため（Issueとの番号空間が共通）、`kind`が`issue`でも
   * 実際はPRのことがある。まずDBキャッシュのIssueから探し、見つからない場合はPRとして
   * 開き直す。連携していないリポジトリなど本当に開けない参照は、PR詳細がエラーを出す。
   */
  function openReference(reference: GithubReference) {
    if (reference.kind === "issue") {
      const issue = allIssues.find(
        (item) =>
          item.repositoryFullName === reference.repositoryFullName &&
          item.number === reference.number,
      );
      if (issue) {
        openIssueFromLink(issue.id);
        return;
      }
    }
    openPullRequestUrl(buildPullRequestId(reference.repositoryFullName, reference.number));
  }

  /**
   * 一覧の外（通知・本文中のリンク・使用量の明細など）からIssueを開く（#5024）。
   *
   * 開くIssueが今の左の一覧に含まれなければ、一覧の絞り込みを「すべて」へ戻してから開く。
   * 含まれていれば今の絞り込みを保つ（一覧の行を押したのと同じ）。function宣言にしてあるのは、
   * `filteredIssues`より前に定義した関数（`handleIosExtensionIssueCreated`など）からも呼ぶため。
   */
  function openIssueFromLink(issueId: string) {
    if (filteredIssues.some((issue) => issue.id === issueId)) {
      openIssueUrl(issueId);
      return;
    }
    const issue = allIssues.find((item) => item.id === issueId);
    openIssueUrl(
      issueId,
      issue ? { resetList: { includeClosed: issue.state === "closed" } } : undefined,
    );
  }

  /** Issue詳細と設定の「秘密値」の行き来（#6500） */
  const secretSettingsNavigation = {
    focus: secretSettingsFocus,
    openSecretSettings(target: SecretSettingsTarget) {
      prepareSettings("secrets", target);
      if (isMobileViewport) selectMobileSettings();
      else setSettingsDialogOpen(true);
    },
    openIssue(target: SecretSettingsTarget) {
      setSettingsDialogOpen(false);
      const issue = allIssues.find(
        (item) => item.repositoryFullName === target.repositoryFullName && item.number === target.issueNumber,
      );
      if (issue) openIssueFromLink(issue.id);
      else window.open(`https://github.com/${target.repositoryFullName}/issues/${target.issueNumber}`, "_blank", "noopener");
    },
  };

  /**
   * リリース後の動作確認の対象リポジトリを切り替える（#2930）。
   *
   * **表示・非表示のトグルと同じ形**（楽観的に`repositories`を書き換え、失敗したら戻す）。
   * 基準時刻（`releaseCheckSince`）はサーバーが持つ値が正で、すでに対象なら押し直しても
   * 動かない——動かすと、未確認のまま残っていたリリースが黙って対象外になる。
   */
  async function handleSetReleaseCheckTarget(
    repository: { id: string; fullName: string },
    targeted: boolean,
  ) {
    const optimisticSince = targeted ? new Date().toISOString() : null;
    setRepositories((prev) =>
      prev.map((repo) =>
        repo.id === repository.id ? { ...repo, releaseCheckSince: optimisticSince } : repo,
      ),
    );

    const previousSince =
      repositories.find((repo) => repo.id === repository.id)?.releaseCheckSince ?? null;

    try {
      const response = await fetch("/api/repositories/release-checks/targets", {
        method: targeted ? "POST" : "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ repositoryId: repository.id }),
      });
      if (!response.ok) throw new Error("failed to update release check target");
      const json = (await response.json()) as { since?: string };
      if (targeted && json.since) {
        setRepositories((prev) =>
          prev.map((repo) =>
            repo.id === repository.id ? { ...repo, releaseCheckSince: json.since ?? null } : repo,
          ),
        );
      }
      // 対象を増やすと、まだ取っていない古いリリースまで未確認の対象になりうるので取り直す
      // （APIは対象リポジトリだけ`since`まで遡ってページを足す）。
      releaseHistory.refresh();
    } catch (error) {
      console.error("[issue-deck-shell] failed to update release check target", error);
      setRepositories((prev) =>
        prev.map((repo) =>
          repo.id === repository.id ? { ...repo, releaseCheckSince: previousSince } : repo,
        ),
      );
    }
  }

  async function handleSetRepositoryHidden(repository: ConnectedRepository, hidden: boolean): Promise<boolean> {
    setRepositories((prev) =>
      prev.map((repo) => (repo.id === repository.id ? { ...repo, hidden } : repo)),
    );

    try {
      const response = await fetch("/api/repositories/hidden", {
        method: hidden ? "POST" : "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ repositoryId: repository.id }),
      });
      if (!response.ok) throw new Error("failed to update hidden repository");
      return true;
    } catch (error) {
      console.error("[issue-deck-shell] failed to update hidden repository", error);
      setRepositories((prev) =>
        prev.map((repo) => (repo.id === repository.id ? { ...repo, hidden: !hidden } : repo)),
      );
      return false;
    }
  }

  /**
   * 設定の「表示」区分の「すべて表示」「すべて非表示」（#1552）。
   *
   * 1件ずつのトグルを人数分投げると連携数ぶんのリクエストになるため、一括専用の`PUT`へ
   * まとめる。渡ってくるのは`selectRepositoriesToToggle`が絞った**実際に変わる行だけ**。
   */
  async function handleSetRepositoriesHidden(targets: ConnectedRepository[], hidden: boolean) {
    if (targets.length === 0) return;
    const targetIds = targets.map((repository) => repository.id);

    setRepositories((prev) =>
      prev.map((repo) => (targetIds.includes(repo.id) ? { ...repo, hidden } : repo)),
    );

    try {
      const response = await fetch("/api/repositories/hidden", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ repositoryIds: targetIds, hidden }),
      });
      if (!response.ok) throw new Error("failed to update hidden repositories");
    } catch (error) {
      console.error("[issue-deck-shell] failed to update hidden repositories", error);
      setRepositories((prev) =>
        prev.map((repo) => (targetIds.includes(repo.id) ? { ...repo, hidden: !hidden } : repo)),
      );
    }
  }

  async function handleSetRepositoryFavorite(repository: ConnectedRepository, favorite: boolean) {
    setRepositories((prev) =>
      prev.map((repo) => (repo.id === repository.id ? { ...repo, favorite } : repo)),
    );

    try {
      const response = await fetch("/api/repositories/favorites", {
        method: favorite ? "POST" : "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ repositoryId: repository.id }),
      });
      if (!response.ok) throw new Error("failed to update favorite repository");
    } catch (error) {
      console.error("[issue-deck-shell] failed to update favorite repository", error);
      setRepositories((prev) =>
        prev.map((repo) => (repo.id === repository.id ? { ...repo, favorite: !favorite } : repo)),
      );
    }
  }

  /**
   * 「Issueを作成」ダイアログのリポジトリ選択欄からの除外（#2760）。`hidden`とは独立の設定で、
   * 左メニュー・Issue一覧などの表示には影響しない。
   */
  async function handleSetRepositoryIssueCreationExcluded(
    repository: ConnectedRepository,
    excluded: boolean,
  ): Promise<boolean> {
    setRepositories((prev) =>
      prev.map((repo) =>
        repo.id === repository.id ? { ...repo, excludedFromIssueCreation: excluded } : repo,
      ),
    );

    try {
      const response = await fetch("/api/repositories/issue-creation-excluded", {
        method: excluded ? "POST" : "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ repositoryId: repository.id }),
      });
      if (!response.ok) throw new Error("failed to update issue-creation-excluded repository");
      return true;
    } catch (error) {
      console.error(
        "[issue-deck-shell] failed to update issue-creation-excluded repository",
        error,
      );
      setRepositories((prev) =>
        prev.map((repo) =>
          repo.id === repository.id ? { ...repo, excludedFromIssueCreation: !excluded } : repo,
        ),
      );
      return false;
    }
  }

  /**
   * ブランチ画面でのリポジトリ表示（#5087）。`hidden`・`excludedFromIssueCreation`とは独立で、
   * ブランチ画面の並べ方だけを変える。失敗したら元の値へ戻し、呼び出し側が理由を出せるよう
   * falseを返す。
   */
  async function handleSetRepositoryBranchViewMode(
    repository: ConnectedRepository,
    mode: BranchViewMode,
  ): Promise<boolean> {
    const previous = repository.branchViewMode ?? "always";
    setRepositories((prev) =>
      prev.map((repo) => (repo.id === repository.id ? { ...repo, branchViewMode: mode } : repo)),
    );

    try {
      const response = await fetch("/api/repositories/branch-view", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ repositoryId: repository.id, mode }),
      });
      if (!response.ok) throw new Error("failed to update branch view mode");
      return true;
    } catch (error) {
      console.error("[issue-deck-shell] failed to update branch view mode", error);
      setRepositories((prev) =>
        prev.map((repo) =>
          repo.id === repository.id ? { ...repo, branchViewMode: previous } : repo,
        ),
      );
      return false;
    }
  }

  // 設定画面のように、フッターに対応するタブが無い画面ではnullになる（#1638）
  const activeBottomNavTab: MobileBottomNavTab | null = resolveBottomNavTab(mobileScreen);

  // フッター中央の「+」（#5990）。リポジトリ別Issue一覧・Issue詳細では
  // そのリポジトリへの作成にする（PC/一覧と同じ挙動）。それ以外はリポジトリ横断
  const mobileCreateRepositoryFullName =
    mobileScreen.kind === "repo-detail"
      ? mobileScreen.repository.fullName
      : mobileScreen.kind === "issue-detail"
        ? mobileScreen.issue.repositoryFullName
        : undefined;

  /** モーダルで処理できる対象なら、詳細の上に重ねる（#6789。スマホのみ） */
  function openCheckFlowFor(key: CheckFlowKey) {
    if (isMobileViewport && checkFlowKeys.includes(key)) checkFlow.open(key);
  }

  function selectYourTurnIssue(issue: Issue) {
    if (isMobileViewport) {
      selectIssue(issue);
      return;
    }
    setDetailScrollResetSignal((signal) => signal + 1);
    setFilters({ issue: issue.id, pr: null });
  }

  function selectYourTurnPullRequest(pullRequest: PullRequestSummary) {
    if (isMobileViewport) selectPullRequest(pullRequest.id);
    else setFilters({ pr: pullRequest.id, issue: null });
  }

  function openYourTurnPublish(entry: PublishEntry) {
    if (entry.target === "pull-request") {
      const pullRequest = crossRepositoryPullRequests.find((pr) => pr.id === entry.pullRequestId);
      if (pullRequest) selectYourTurnPullRequest(pullRequest);
      openCheckFlowFor(checkFlowKey("pr", entry.pullRequestId));
      return;
    }
    if (entry.target === "publication" && isMobileViewport) {
      checkFlow.open(checkFlowKey("publish", entry.repositoryFullName));
      return;
    }
    recordHistoryPush();
    window.history.pushState(null, "", publishScreenHref(entry.repositoryFullName));
  }

  function openYourTurnOtherList(list: YourTurnOtherList) {
    if (list === "merge") {
      if (isMobileViewport) selectPullRequests("completed");
      else selectPullRequestView("completed");
    } else if (isMobileViewport) {
      selectQuickView(list);
    } else {
      selectView(list);
    }
  }

  /** 承認待ち・作業待ちの一覧に渡すもの。PCとスマホで共有する */
  function yourTurnListProps(kind: YourTurnKind): ComponentProps<typeof IssueList> {
    const pinnedCount =
      kind === "approval" ? yourTurn.publishEntries.length + yourTurnLists.pullRequests.length : 0;
    return {
      title: YOUR_TURN_LABEL[kind],
      issues: yourTurnLists[kind],
      showTodo: true,
      selectedIssueId: selectedIssue?.id ?? null,
      onSelectIssue: selectYourTurnIssue,
      onOpenTodo: (issue: Issue) => {
        selectYourTurnIssue(issue);
        openCheckFlowFor(checkFlowKey("issue", issue.id));
      },
      headerExtra: <YourTurnOtherLists kind={kind} onSelect={openYourTurnOtherList} />,
      pinnedCount,
      pinnedSection:
        pinnedCount > 0 ? (
          <YourTurnPinnedRows
            publishEntries={yourTurn.publishEntries}
            pullRequests={yourTurnLists.pullRequests}
            selectedPullRequestId={filters.pr}
            onOpenPublish={openYourTurnPublish}
            onSelectPullRequest={selectYourTurnPullRequest}
            onOpenPullRequest={(pullRequest) => {
              selectYourTurnPullRequest(pullRequest);
              openCheckFlowFor(checkFlowKey("pr", pullRequest.id));
            }}
          />
        ) : undefined,
      dispatch,
      snoozes,
      onSnooze: snooze,
      onUnsnooze: unsnooze,
      prerequisiteReadiness,
      pullRequests: crossRepositoryPullRequests,
      checkUserRunningIssueIds,
      nightlyRunQueued,
      scrollKey: `your-turn:${kind}`,
    };
  }

  function renderCheckFlowItem(key: CheckFlowKey) {
    const item = parseCheckFlowKey(key);
    if (!item) return null;
    if (item.kind === "publish") return <CheckFlowPublication repositoryFullName={item.id} />;
    if (item.kind === "pr") {
      return <CheckFlowPullRequest pullRequestId={item.id} onMerged={openPullRequests.refresh} />;
    }
    const issue = allIssues.find((candidate) => candidate.id === item.id);
    if (!issue) {
      return <p className="text-sm text-muted-foreground">このIssueは見つかりませんでした。</p>;
    }
    return (
      <MobileIssueDetail
        checkFlow
        issue={issue}
        issues={allIssues}
        repositories={visibleRepositories}
        currentUserLogin={currentUserLogin}
        onBack={checkFlow.close}
        onEdit={setEditingIssue}
        onIssueUpdated={handleIssueUpdated}
        onIssueMoved={handleIssueMoved}
        onIssueDeleted={handleIssueDeleted}
        onCreateFollowupIssue={openFollowupIssueDialog}
        onCreateConfigIssue={openConfigChangeIssueDialog}
        onCreateCodeReviewFindingIssue={openCodeReviewFindingIssueDialog}
        onBulkCreateCodeReviewFindingIssues={openBulkCreateCodeReviewIssuesDialog}
        onStartCodeReview={openCodeReviewDialog}
        onSelectRepository={selectRepositoryByFullName}
        claudeLocalModel={claudeLocalModel}
        codexModel={codexModel}
      />
    );
  }

  /** PCの右カラム（Issue詳細とプロパティ）。Issue一覧と承認待ち・作業待ちで共有する */
  function renderPcIssueDetail() {
    return (
      <>
              {/* PC: 右カラム（Issue詳細 + プロパティパネル） */}
              <div className="hidden flex-1 overflow-hidden md:flex">
                <IssueDetail
                  issue={selectedIssue}
                  scrollResetSignal={detailScrollResetSignal}
                  issues={allIssues}
                  repositories={visibleRepositories}
                  currentUserLogin={currentUserLogin}
                  onEdit={setEditingIssue}
                  onIssueUpdated={handleIssueUpdated}
                  onIssueMoved={handleIssueMoved}
                  onIssueDeleted={handleIssueDeleted}
                  onCreateFollowupIssue={openFollowupIssueDialog}
                  onCreateConfigIssue={openConfigChangeIssueDialog}
                  onCreateCodeReviewFindingIssue={openCodeReviewFindingIssueDialog}
                  onBulkCreateCodeReviewFindingIssues={openBulkCreateCodeReviewIssuesDialog}
                  onStartCodeReview={openCodeReviewDialog}
                  onSelectRepository={(repositoryFullName) =>
                    setFilters({ repos: [repositoryFullName] })
                  }
                  /* 「いまは実施しない」（#2398）。一覧と同じ引き当て表・同じ操作 */
                  snoozes={snoozes}
                  onSnooze={snooze}
                  onUnsnooze={unsnooze}
                  /* 予約実行に積まれている印（#2866・#2995）。取り消しは予約実行の画面と同じAPI */
                  nightlyRunQueued={nightlyRunQueued}
                  onOpenNightlyRun={selectNightlyRunPane}
                  onCancelNightlyRun={(entryId) => void nightlyRun.cancel(entryId)}
                  onNightlyRunQueued={nightlyRun.refresh}
                  claudeLocalModel={claudeLocalModel}
                  codexModel={codexModel}
                  defaultDispatchAgent={defaultDispatchAgent}
                  dispatchFailoverEnabled={dispatchFailoverEnabled}
                  dispatchFailoverThresholdPercent={dispatchFailoverThresholdPercent}
                />
              </div>
              {selectedIssue && (
                <>
                  <ResizeHandle
                    onDragStart={propertiesPanelWidth.handleDragStart}
                    className="hidden xl:block"
                  />
                  <div
                    className="hidden shrink-0 border-l xl:block"
                    style={{ width: propertiesPanelWidth.width, maxWidth: "50vw" }}
                  >
                    <IssuePropertiesPanel
                      issue={selectedIssue}
                      repositories={visibleRepositories}
                      onIssueUpdated={handleIssueUpdated}
                      onIssueMoved={handleIssueMoved}
                    />
                  </div>
                </>
              )}
      </>
    );
  }

  /** PCのPR詳細。PR一覧と承認待ちで共有する */
  function renderPcPullRequestDetail() {
    return (
      <>
              <PullRequestDetail
                pullRequest={selectedPullRequest}
                detail={pullRequestDetail.detail}
                isLoading={pullRequestDetail.isLoading}
                error={pullRequestDetail.error}
                onRefresh={pullRequestDetail.refresh}
                onMerged={() =>
                  selectedPullRequest && handlePullRequestMerged(selectedPullRequest)
                }
                onClosed={() =>
                  selectedPullRequest && handlePullRequestClosed(selectedPullRequest)
                }
                onUpdated={openPullRequests.refresh}
                onCreateFixIssue={openReleaseVerificationFixIssueDialog}
                onDraftFixIssue={(pr) => openIssueDraftDialog(buildPullRequestFixIssueDraft(pr))}
                issueSuggestions={pullRequestIssueSuggestions}
                className="hidden flex-1 md:flex"
              />
      </>
    );
  }

  return (
    <SecretSettingsContext.Provider value={secretSettingsNavigation}>
    <DeployFailureFixIssueContext.Provider value={openIssueDraftDialog}>
    <PreviewOpenProvider
      value={{
        hosts: dispatch.hosts,
        jobs: dispatch.jobs,
        isLoaded: dispatch.isLoaded,
        onRequestPreview: dispatch.requestPreview,
      }}
    >
    <GithubReferenceNavigationProvider
      openReference={openReference}
      openPullRequestOverlay={(reference) =>
        selectPullRequestModal(buildPullRequestId(reference.repositoryFullName, reference.number))
      }
    >
      {/* リリース状況の件数とまとめての取り直し（#1772）。取得を1本に保つため、ここで1回だけ
          用意して配る。取り直しは既存の取得口を使い回す（#1909） */}
      <NotificationProvider
        repositories={repositories}
        onRefreshIssues={issuePolling.refresh}
        onRefreshPullRequests={openPullRequests.refreshInBackground}
        isRefreshingPullRequests={openPullRequests.isRefreshing}
        releaseHistoryUncheckedCountOverride={releaseHistoryUncheckedCountOverride}
        onReleaseNeedsChange={handleReleaseNeedsChange}
      >
      <div className="flex h-full flex-col">
        <TopBar
          currentUser={currentUser}
          filters={filters}
          setFilter={setFilter}
          groupByRepo={groupByRepo}
          onChangeGroupByRepo={setGroupByRepo}
          showReservedIssues={showReservedIssues}
          onChangeShowReservedIssues={setShowReservedIssues}
          reservedIssueCount={nightlyRunQueued.size}
          assigneeOptions={assigneeOptions}
          /* 開いている画面に関連するリポジトリを初期値にする（#1884）。1つに絞り込んでいれば
             そのリポジトリ、絞り込んでいなければ**いま画面に出ている**Issueのリポジトリ。
             どちらも分からなければ渡さず、フォームで選ばせる。
             **`selectedIssue`だけを見てはいけない。** PR・ブランチのペインへ移っても
             `?issue=`は残るため（`use-issue-filters.ts`は`pr`しか畳まない）、Issue詳細が
             どこにも出ていない状態で「表示中のリポジトリ」と書くことになる */
          onCreateIssue={() =>
            openCreateDialog(
              filters.repos.length === 1
                ? filters.repos[0]
                : (visibleIssue?.repositoryFullName ?? null),
            )
          }
          remoteSessionRepositories={remoteSessionRepositories}
          /* 実行キューの行のタイトルからIssue詳細を開く（#1625） */
          onOpenIssue={openIssueFromLink}
          isSidebarCollapsed={isSidebarCollapsed}
          onToggleSidebar={() => setIsSidebarCollapsed((prev) => !prev)}
          onOpenSettings={() => {
            prepareSettings();
            setSettingsDialogOpen(true);
          }}
          /* パソコンでアプリとして起動するとブラウザの戻る矢印が無くなるため、ヘッダーに
             戻る導線を置く（#1771）。戻り先の判断はスマホと同じ`goBackOrFallback`。
             巻き戻せる履歴が無いときはボタンを押せないのでフォールバックは実際には走らないが、
             万一走ったときに開いている詳細を閉じる（＝一覧へ戻る）ようにしておく。
             閉じる側は履歴を積まない（積むと戻る操作のたびに履歴が伸びる。#1396）。 */
          aiSearch={topBarAiSearch}
          /* iPad横向きなどPC用レイアウトの手動更新（#5618）。Issueの取得完了までを待たせる */
          onRefresh={async () => {
            openPullRequests.refreshInBackground();
            await issuePolling.refresh();
          }}
          canGoBack={canGoBack}
          onBack={() =>
            goBackOrFallback(() => {
              if (filters.pr) {
                selectPullRequest(null);
                return;
              }
              setFilter("issue", null, { history: "replace" });
            })
          }
        />

        <div className="flex flex-1 flex-col overflow-hidden md:flex-row">
          {/* スマホ: 画面遷移型（4タブ + ドリルダウン） */}
          <MobileSettingsContext.Provider value={() => { prepareSettings(); selectMobileSettings(); }}>
          <div className="relative flex flex-1 flex-col overflow-hidden md:hidden">
            <div className="relative flex-1 overflow-hidden">
              {/* 旧設定URLではホームを背後に表示する。通常は現在の画面に設定を重ねる。 */}
              {(mobileScreen.kind === "home" || mobileScreen.kind === "settings") && (
                <MobileHomeScreen
                  navCounts={mobileNavCounts}
                  yourTurn={yourTurnCard}
                  onSelectYourTurn={selectMobileYourTurn}
                  pullRequestNavCounts={mobilePullRequestNavCounts}
                  onSelectQuickView={selectQuickView}
                  onSelectPullRequests={selectPullRequests}
                  onSelectPreview={selectPreview}
                  previewRunning={previewRunning}
                  onSelectNightlyRun={selectNightlyRun}
                  onSelectIdeas={selectIdeas}
                  onSelectRemoteSessions={selectRemoteSessions}
                  onSelectIosExtensions={selectIosExtensions}
                  nightlyRunQueuedCount={nightlyRunQueuedCount}
                  ideasCount={ideasCount}
                  iosExtensionsCount={iosExtensionsCount}
                  onSelectRepos={selectRepos}
                  /* 「リポジトリ」の行に出す件数（#2724）。**非表示にしたリポジトリは数えない**
                     ——開いた先の一覧が既定で非表示ぶんを畳むため、含めるとホームの数字と
                     並んでいる行数が食い違う */
                  repositoryCount={repositories.filter((repo) => !repo.hidden).length}
                  favoriteRepositories={repositories.filter((repo) => repo.favorite)}
                  onSelectRepository={selectRepository}
                  onLaunchNewApp={() => setNewAppDialogOpen(true)}
                  onOpenSettings={() => {
                    prepareSettings();
                    selectMobileSettings();
                  }}
                />
              )}

              {mobileScreen.kind === "preview" && (
                <MobilePreviewScreen
                  hosts={dispatch.hosts}
                  jobs={dispatch.jobs}
                  isLoaded={dispatch.isLoaded}
                  onRequestPreview={dispatch.requestPreview}
                  onBack={goBack}
                />
              )}

              {mobileScreen.kind === "release-history" && (
                <MobileReleaseHistoryScreen
                  entries={visibleReleaseHistoryEntries}
                  isLoading={releaseHistory.isLoading}
                  error={releaseHistory.error}
                  iosStatusLoading={releaseHistory.iosStatusLoading}
                  iosStatusError={releaseHistory.iosStatusError}
                  freshness={releaseHistory.freshness}
                  fetchedAt={releaseHistory.fetchedAt}
                  onRefresh={releaseHistory.refresh}
                  checkTargets={releaseCheckTargets}
                  checkRecords={releaseHistory.checkRecords}
                  checkLineRecords={releaseHistory.checkLineRecords}
                  checkRepositoryOptions={releaseCheckRepositoryOptions}
                  onToggleChecked={releaseHistory.setReleaseChecked}
                  onToggleCheckedLine={releaseHistory.setReleaseLineChecked}
                  onToggleCheckTarget={handleSetReleaseCheckTarget}
                  onOpenPullRequest={selectPullRequestModal}
                  onCreateFixIssue={openIssueDraftDialog}
                />
              )}

              {mobileScreen.kind === "remote-sessions" && (
                <div className="h-full pb-(--mobile-nav-space)">
                  <RemoteSessionView
                    onBack={goBack}
                    repositories={remoteSessionRepositories}
                    pinActiveList
                    headerActions={
                      <>
                        <ClaudeUsageGauge variant="mobile" />
                        <MobileDispatchStatusButton />
                        <MobileSettingsButton />
                      </>
                    }
                  />
                </div>
              )}

              {mobileScreen.kind === "ideas" && (
                <div className="h-full max-md:overflow-x-hidden overflow-y-auto p-4 pb-(--mobile-nav-space)">
                  <IdeasPanel onBack={goBack} onChanged={refreshIdeasCount} />
                </div>
              )}

              {mobileScreen.kind === "ios-extensions" && (
                <div className="h-full max-md:overflow-x-hidden overflow-y-auto p-4 pb-(--mobile-nav-space)">
                  <IosExtensionsPanel onBack={goBack} onLoaded={updateIosExtensionsCount} onIssueCreated={handleIosExtensionIssueCreated} start={iosExtensionStartProps} />
                </div>
              )}

              {mobileScreen.kind === "nightly-run" && (
                <MobileNightlyRunScreen
                  nightlyRun={nightlyRun}
                  onOpenIssue={(repositoryFullName, issueNumber) =>
                    openUsageIssue(repositoryFullName, issueNumber, null)
                  }
                  onBack={goBack}
                />
              )}

              {mobileScreen.kind === "usage" && (
                <MobileUsageScreen
                  data={sessionUsage.data}
                  plan={sessionUsage.plan}
                  isLoading={sessionUsage.isLoading}
                  error={sessionUsage.error}
                  days={usageDays}
                  onChangeDays={setUsageDays}
                  onRefresh={sessionUsage.refresh}
                  onOpenIssue={openUsageIssue}
                  onBack={goBack}
                />
              )}

              {mobileScreen.kind === "flow" && (
                <MobileFlowScreen
                  flow={branchFlow}
                  branchViewModes={branchViewModes}
                  fetchedAt={branchFlowStatus.fetchedAt}
                  isLoading={branchFlowStatus.isLoading || openPullRequests.isLoading}
                  isRefreshing={branchFlowStatus.isRefreshing || openPullRequests.isRefreshing}
                  error={branchFlowStatus.error ?? openPullRequests.error}
                  failedRepositories={branchFlowStatus.failedRepositories}
                  pullRequestFailedRepositories={flowPullRequestFailedRepositories}
                  loadedPullRequestRepositories={pullRequestProgress?.loadedRepositories}
                  mergedPullRequestsLoaded={mergedPullRequestsLoaded}
                  autoRefreshIntervalMs={flowAutoRefreshIntervalMs}
                  deployAutoRefreshIntervalMs={
                    deployStatus.autoRefresh ? deployStatus.pollIntervalMs : null
                  }
                  onChangeAutoRefreshInterval={setFlowAutoRefreshIntervalMs}
                  onRefresh={() => {
                    branchFlowStatus.refresh();
                    openPullRequests.refresh();
                    deployStatus.refresh();
                  }}
                  onMerged={handleBranchFlowMerged}
                  onDraftIosFixIssue={openIosFixIssueDialog}
                  onEditBranchView={() => {
                    prepareSettings("repositories");
                    selectMobileSettings();
                  }}
                  releaseHistory={branchFlowHistory}
                />
              )}

              {(mobileScreen.kind === "approval" || mobileScreen.kind === "work") && !filters.pr && (
                <MobileYourTurnScreen
                  kind={mobileScreen.kind}
                  counts={{
                    approval: renderTurnCount(yourTurnCard.counts.approval),
                    work: renderTurnCount(yourTurnCard.counts.work),
                  }}
                  onChangeKind={(kind) => selectMobileYourTurn(kind, { history: "replace" })}
                  onBack={goBack}
                  list={yourTurnListProps(mobileScreen.kind)}
                />
              )}

              {(mobileScreen.kind === "pull-requests" ||
                (filters.pr && (mobileScreen.kind === "approval" || mobileScreen.kind === "work"))) &&
                // PRを選んでいる間は同じ画面枠をPR詳細に差し替える。PR一覧はスマホの
                // ボトムナビにタブを持たないドリルダウン画面のため、一覧→詳細も
                // mscreenを増やさず選択状態（prクエリ）だけで切り替える（#1087）。
                // 判定に使うのは選択中PRそのものではなくprクエリ。一覧に無いPRを
                // リンクから開いた場合、summaryが届くまで一覧へ戻ってしまうため（#1260）。
                (filters.pr ? (
                  <MobilePullRequestDetailScreen
                    pullRequest={selectedPullRequest}
                    detail={pullRequestDetail.detail}
                    isLoading={pullRequestDetail.isLoading}
                    error={pullRequestDetail.error}
                    onRefresh={pullRequestDetail.refresh}
                    onMerged={() =>
                      selectedPullRequest && handlePullRequestMerged(selectedPullRequest)
                    }
                    onClosed={() =>
                      selectedPullRequest && handlePullRequestClosed(selectedPullRequest)
                    }
                    onUpdated={openPullRequests.refresh}
                    onCreateFixIssue={openReleaseVerificationFixIssueDialog}
                    onDraftFixIssue={(pr) => openIssueDraftDialog(buildPullRequestFixIssueDraft(pr))}
                    // 積んだ履歴があれば巻き戻す。無ければPRの選択を解除して一覧へ戻す（#1396）。
                    onBack={() => goBackOrFallback(() => selectPullRequest(null))}
                    onOpenCheckFlow={
                      selectedPullRequest &&
                      checkFlowKeys.includes(checkFlowKey("pr", selectedPullRequest.id))
                        ? () => checkFlow.open(checkFlowKey("pr", selectedPullRequest.id))
                        : undefined
                    }
                  />
                ) : mobileScreen.kind === "pull-requests" ? (
                  <MobilePullRequestsScreen
                    view={effectivePullRequestView}
                    navCounts={{
                      ...mobilePullRequestNavCounts,
                      completed:
                        typeof mobilePullRequestNavCounts.completed === "number"
                          ? mobilePullRequestNavCounts.completed + mobileExtraMergePullRequests.length
                          : mobilePullRequestNavCounts.completed,
                    }}
                    mergePendingAttention={mobileMergePendingAttention}
                    origin={mobileScreen.origin}
                    onChangeView={selectMobilePullRequestView}
                    pullRequests={
                      effectivePullRequestView === "completed"
                        ? [...mobileExtraMergePullRequests, ...mobileFilteredPullRequests]
                        : mobileFilteredPullRequests
                    }
                    failedRepositories={openPullRequests.failedRepositories}
                    fetchedAt={openPullRequests.fetchedAt}
                    isLoading={openPullRequests.isLoading}
                    autoRefreshIntervalMs={pullRequestAutoRefreshIntervalMs}
                    error={openPullRequests.error}
                    /* 引っ張って更新（#1947）。**`refresh`でも`refreshInBackground`でもなく
                       `refreshFromPull`。** `refresh`は取得effectを張り直すため引っ張った直後に
                       一覧が「読み込み中...」へ戻り、`refreshInBackground`は自動更新と重なると
                       空振りするうえ失敗も画面に出ない（`use-pull-requests.ts`） */
                    onRefresh={openPullRequests.refreshFromPull}
                    onBack={goBack}
                    onSelectPullRequest={(pullRequest) => selectPullRequest(pullRequest.id)}
                    onMerged={handlePullRequestMerged}
                  />
                ) : null)}

              {mobileScreen.kind === "issues" && (
                <MobileIssuesScreen
                  dependencyWaitingIssueIds={dependencyWaitingIssueIds}
                  issues={issues}
                  currentUserLogin={currentUserLogin}
                  labelSummary={labelSummary}
                  assigneeOptions={assigneeOptions}
                  selectedIssueId={mobileScreen.returnToIssueId}
                  view={mobileScreen.view}
                  labels={mobileScreen.labels}
                  state={mobileScreen.state}
                  assignee={mobileScreen.assignee}
                  sort={mobileScreen.sort}
                  /* 確認待ちからマージ待ちPRの対応Issueを外す（#3650） */
                  mergePendingIssueKeys={mobileMergePendingIssueKeys}
                  /* 計画レビュー作成中のIssueも確認待ちから外す（#3701） */
                  planReviewCreatingIssueIds={planReviewCreatingIssueIds}
                  /* 「developへマージ」の行に、いまPRの何を待っているかを出す（#2816）。
                     PCの一覧と同じ集合を渡す */
                  pullRequests={crossRepositoryPullRequests}
                  /* 「いまは実施しない」（#2398）。PCの一覧と同じ集合・同じ導線 */
                  snoozes={snoozes}
                  onSnooze={snooze}
                  onUnsnooze={unsnooze}
                  /* 予約実行に積まれている印（#2866・#2995）。一覧の行と詳細の注釈が同じ表を読む */
                  nightlyRunQueued={nightlyRunQueued}
                  /* 一覧から予約実行へまとめて積む（#3284）。積めたら件数・行のチップを取り直す */
                  onNightlyRunQueued={nightlyRun.refresh}
                  onOpenNightlyRun={selectNightlyRun}
                  /* 確認待ちのうちエージェントがまだ動いているもの（#2174）。ヘッダーの
                     件数の内訳に使う（左メニュー・ホームの数字からは外してある） */
                  checkUserRunningIssueIds={checkUserRunningIssueIds}
                  onChangeView={(view) => updateListFilters({ view })}
                  onChangeFilters={(filters) => updateListFilters(filters)}
                  onSelectIssue={selectIssue}
                  // 確認待ちのカードの主ボタンは、詳細の上にモーダルを重ねる（#6789）
                  onOpenTodo={(issue: Issue) => {
                    selectIssue(issue);
                    openCheckFlowFor(checkFlowKey("issue", issue.id));
                  }}
                  /* タブから直接開いたとき以外は戻る導線を出す（#525・#1951） */
                  onBack={mobileScreen.origin === "tab" ? undefined : goBack}
                  /* 一覧を下へ引っ張ったときの取り直し（#1893）。ポーリングと同じ
                     経路（reconcileIssues・確認待ちトーストの判定）を通す */
                  onRefresh={issuePolling.refresh}
                  fetchedAt={issuePolling.fetchedAt}
                  autoRefreshIntervalMs={issuePolling.pollIntervalMs}
                  onStartCodeReview={openCodeReviewDialog}
                  codeReviewIssues={codeReviewIssues}
                  codeReviewRepositoryFullNames={codeReviewRepositoryFullNames}
                />
              )}

              {mobileScreen.kind === "repos" && (
                <MobileReposScreen
                  repositories={repositories}
                  /* 検索窓の下の「すべてのリポジトリのIssue」の件数（#1951）。
                     ホームと同じ数え方にするため`mobileNavCounts`から引く */
                  allIssueCount={mobileNavCounts.all}
                  onSelectRepository={selectRepository}
                  onSelectAllIssues={selectAllIssues}
                  onSetRepositoryFavorite={handleSetRepositoryFavorite}
                  onBack={goBack}
                />
              )}

              {/* URLの`mscreen=settings`がPC幅で開かれても設定を出さない（ポータルは`md:hidden`の外へ出る） */}
              <Dialog
                open={isMobileSettingsOpen && isMobileViewport}
                onOpenChange={(open) => {
                  if (!open) goBack();
                }}
              >
                <DialogContent
                  showCloseButton={false}
                  className={FULL_SCREEN_SETTINGS_CLASS}
                >
                  <DialogTitle className="sr-only">設定</DialogTitle>
                  <MobileSettingsScreen
                    key={settingsOpenCount}
                    initialSection={settingsInitialSection}
                    onBack={() => {
                      // 次に別の入口から開いたとき、前回の区分で始まらないようにする
                      setSettingsInitialSection(undefined);
                      goBack();
                    }}
                    currentUser={currentUser}
                    autoRetryLimit={autoRetryLimit}
                    aiExecutionProvider={aiExecutionProvider}
                    aiProviderOverrides={aiProviderOverrides}
                    claudeModel={claudeModel}
                    githubActionsAgent={githubActionsAgent}
                    githubActionsCodexModel={githubActionsCodexModel}
                    claudeModelAssist={claudeModelAssist}
                    claudeLocalModel={claudeLocalModel}
                    codexModel={codexModel}
                    defaultDispatchAgent={defaultDispatchAgent}
                    planReviewAgentForClaude={planReviewAgentForClaude}
                    planReviewAgentForCodex={planReviewAgentForCodex}
                    planReviewClaudeModel={planReviewClaudeModel}
                    planReviewCodexModel={planReviewCodexModel}
                    dispatchFailoverEnabled={dispatchFailoverEnabled}
                    dispatchFailoverThresholdPercent={dispatchFailoverThresholdPercent}
                    appAiModel={appAiModel}
                    appAiModelReasoning={appAiModelReasoning}
                    modelPickEngine={modelPickEngine}
                    dispatchConcurrency={dispatchConcurrency}
                    repositories={repositories}
                    onSetRepositoryHidden={handleSetRepositoryHidden}
                    onSetRepositoriesHidden={handleSetRepositoriesHidden}
                    onSetRepositoryIssueCreationExcluded={handleSetRepositoryIssueCreationExcluded}
                    onSetRepositoryBranchViewMode={handleSetRepositoryBranchViewMode}
                    onUpdated={handleAppSettingsUpdated}
                    onDraftReviewGateIssue={openReviewGateIssueDialog}
                    creatableRepositoryNames={creatableRepositoryNames}
                  />
                </DialogContent>
              </Dialog>

              {mobileScreen.kind === "repo-detail" && (
                <MobileRepoIssuesScreen
                  dependencyWaitingIssueIds={dependencyWaitingIssueIds}
                  repository={mobileScreen.repository}
                  /* リポジトリ画面はそのリポジトリで絞った一覧なので、非表示にしていても
                     開いた以上は出す（#2279。PCの左メニューで選んだときと同じ扱い） */
                  issues={allIssues}
                  currentUserLogin={currentUserLogin}
                  selectedIssueId={mobileScreen.returnToIssueId}
                  view={mobileScreen.view}
                  labels={mobileScreen.labels}
                  state={mobileScreen.state}
                  assignee={mobileScreen.assignee}
                  sort={mobileScreen.sort}
                  onChangeView={(view) => updateListFilters({ view })}
                  onChangeFilters={(filters) => updateListFilters(filters)}
                  onSelectIssue={selectIssue}
                  onBack={goBack}
                  onRefresh={issuePolling.refresh}
                  fetchedAt={issuePolling.fetchedAt}
                  autoRefreshIntervalMs={issuePolling.pollIntervalMs}
                  /* 「いまは実施しない」（#2398・#2456）。リポジトリ別の一覧も他の一覧と
                     同じように伏せる */
                  snoozes={snoozes}
                  onSnooze={snooze}
                  onUnsnooze={unsnooze}
                  /* 予約実行に積まれている印（#2866・#2995）。一覧の行と詳細の注釈が同じ表を読む */
                  nightlyRunQueued={nightlyRunQueued}
                  onNightlyRunQueued={nightlyRun.refresh}
                  onOpenNightlyRun={selectNightlyRun}
                />
              )}

              {mobileScreen.kind === "issue-detail" && (
                <MobileIssueDetail
                  issue={mobileScreen.issue}
                  issues={allIssues}
                  repositories={visibleRepositories}
                  currentUserLogin={currentUserLogin}
                  onBack={goBack}
                  onEdit={setEditingIssue}
                  onIssueUpdated={handleIssueUpdated}
                  onIssueMoved={handleIssueMoved}
                  onIssueDeleted={handleIssueDeleted}
                  onCreateFollowupIssue={openFollowupIssueDialog}
                  onCreateConfigIssue={openConfigChangeIssueDialog}
                  onCreateCodeReviewFindingIssue={openCodeReviewFindingIssueDialog}
                  onBulkCreateCodeReviewFindingIssues={openBulkCreateCodeReviewIssuesDialog}
                  onStartCodeReview={openCodeReviewDialog}
                  onSelectRepository={selectRepositoryByFullName}
                  /* 「いまは実施しない」（#2398）。一覧と同じ引き当て表・同じ操作 */
                  snoozes={snoozes}
                  onSnooze={snooze}
                  onUnsnooze={unsnooze}
                  /* 予約実行に積まれている印（#2866・#2995）。取り消しは予約実行の画面と同じAPI */
                  nightlyRunQueued={nightlyRunQueued}
                  onOpenNightlyRun={selectNightlyRun}
                  onCancelNightlyRun={(entryId) => void nightlyRun.cancel(entryId)}
                  onNightlyRunQueued={nightlyRun.refresh}
                  claudeLocalModel={claudeLocalModel}
                  codexModel={codexModel}
                  defaultDispatchAgent={defaultDispatchAgent}
                  dispatchFailoverEnabled={dispatchFailoverEnabled}
                  dispatchFailoverThresholdPercent={dispatchFailoverThresholdPercent}
                  onOpenCheckFlow={() =>
                    checkFlow.open(checkFlowKey("issue", mobileScreen.issue.id))
                  }
                />
              )}

              {isMobileViewport && checkFlow.value && (
                <CheckFlowOverlay
                  value={checkFlow.value}
                  liveKeys={checkFlowKeys}
                  ready={checkFlowReady}
                  renderItem={renderCheckFlowItem}
                          onClose={checkFlow.close}
                />
              )}

              <Dialog open={remoteSessionModalOpen} onOpenChange={setRemoteSessionModalOpen}>
                <DialogContent
                  className="flex h-[min(46rem,calc(100%-2rem))] max-w-[calc(100%-2rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-5xl"
                  // 開いた直後に検索欄へフォーカスが当たるとスマホでキーボードが勝手に出るため止める（#5345）
                  onOpenAutoFocus={(event) => event.preventDefault()}
                >
                  <DialogTitle className="sr-only">リモートセッション</DialogTitle>
                  <RemoteSessionView
                    repositories={remoteSessionRepositories}
                    active={remoteSessionModalOpen}
                    hideHeader
                    pinActiveList
                    ignoreRequestedRepository
                  />
                </DialogContent>
              </Dialog>
            </div>

            {/* PWAのアプリアイコンのバッジ（#3433）。確認待ち・反映待ち・リリース未確認の合計で、
                共通するPRは1件。「ホーム」タブの「あなたの番」とは数え方が違う（docs/check-flow.md） */}
            <AppBadgeSync
              checkUserCount={navCounts["check-user"] + checkUserPullRequestCount}
              checkUserPullRequestIds={checkUserPullRequestIds}
            />

            {/* 「ホーム」タブの件数（#3080・#6679）。ホームの「あなたの番」と同じ数。公開の承認待ち・
                デプロイ失敗は「ブランチ」タブにも出る（重ねて数える） */}
            <MobileBottomNav
              active={activeBottomNavTab}
              onSelect={selectTab}
              checkUserCount={typeof yourTurnCard.total === "number" ? yourTurnCard.total : null}
              onCreateIssue={() => openCreateDialog(mobileCreateRepositoryFullName)}
              onOpenRemoteSessions={() => setRemoteSessionModalOpen(true)}
              remoteSessionCount={remoteSessionNav.count}
              createDisabled={isMobileSettingsOpen}
            />
          </div>

          </MobileSettingsContext.Provider>

          {/* PC: 左カラム（ナビゲーション）。手動で開閉・幅調整ができる（#381） */}
          {!isSidebarCollapsed && (
            <>
              <SidebarNav
                activeView={filters.view}
                onSelectView={selectView}
                activePane={filters.pane}
                activePullRequestView={effectivePullRequestView}
                onSelectPullRequestView={selectPullRequestView}
                onSelectFlow={selectFlowPane}
                onSelectTurn={selectTurnPane}
                onSelectPreview={selectPreviewPane}
                previewRunning={previewRunning}
                onSelectUsage={selectUsagePane}
                onSelectReleaseHistory={selectReleaseHistoryPane}
                onSelectNightlyRun={selectNightlyRunPane}
                onSelectIdeas={selectIdeasPane}
                onSelectRemoteSessions={selectRemoteSessionsPane}
                onSelectIosExtensions={selectIosExtensionsPane}
                nightlyRunQueuedCount={nightlyRunQueuedCount}
                  ideasCount={ideasCount}
                  iosExtensionsCount={iosExtensionsCount}
                remoteSessionCount={resolveNavCount(
                  dispatch.fetchedAt === null ? null : remoteSessionNav.count,
                  dispatch.isLoaded,
                )}
                remoteSessionStarting={remoteSessionNav.starting}
                repoFilterApplies={
                  filters.pane === "pull-requests" ||
                  (filters.pane === "issues" && !navViewIgnoresIssueFilters(filters.view))
                }
                navCounts={navCounts}
                yourTurn={yourTurnCard}
                pullRequestNavCounts={pullRequestNavCounts}
                repositories={repositories}
                selectedRepoFullNames={filters.repos}
                onSelectRepository={(repo) => toggleRepo(repo.fullName)}
                onClearRepository={() => setFilter("repos", [])}
                onHideRepository={(repo) => handleSetRepositoryHidden(repo, true)}
                onShowRepository={(repo) => handleSetRepositoryHidden(repo, false)}
                onSetRepositoryFavorite={handleSetRepositoryFavorite}
                className="hidden shrink-0 border-r md:flex"
                style={{ width: sidebarWidth.width, maxWidth: "50vw" }}
              />
              <ResizeHandle onDragStart={sidebarWidth.handleDragStart} className="hidden md:block" />
            </>
          )}

          {filters.pane === "approval" || filters.pane === "work" ? (
            /* PC: 承認待ち・作業待ち（#6789）。中央に混在一覧、右に選んだものの詳細 */
            <>
              <IssueList
                {...yourTurnListProps(filters.pane)}
                showSearch={false}
                className="hidden shrink-0 border-r md:flex"
                style={{ width: issueListWidth.width, maxWidth: "50vw" }}
              />
              <ResizeHandle onDragStart={issueListWidth.handleDragStart} className="hidden md:block" />
              {filters.pr ? renderPcPullRequestDetail() : renderPcIssueDetail()}
            </>
          ) : filters.pane === "remote-sessions" ? (
            <div className="hidden min-w-0 flex-1 overflow-hidden md:block">
              <div className="h-full">
                {/* スマホ幅では描かない（#5399）。この欄は`hidden`でもマウントされ、スマホ幅ではリポジトリの
                    詳細を下端のシート（ポータル）で開くため、`pane`と`rsrepo`がURLに残っている間は
                    スマホの画面へ戻った後もシートだけが画面の上に出続けていた */}
                {!isMobileViewport && (
                  <RemoteSessionView repositories={remoteSessionRepositories} active={filters.pane === "remote-sessions"} />
                )}
              </div>
            </div>
          ) : filters.pane === "ios-extensions" ? (
            <div className="hidden flex-1 overflow-y-auto p-4 md:block">
              <div className="mx-auto max-w-5xl"><IosExtensionsPanel onLoaded={updateIosExtensionsCount} onIssueCreated={handleIosExtensionIssueCreated} start={iosExtensionStartProps} /></div>
            </div>
          ) : filters.pane === "ideas" ? (
            <div className="hidden flex-1 overflow-y-auto p-4 md:block">
              <div className="mx-auto max-w-5xl"><IdeasPanel onChanged={refreshIdeasCount} onLaunchNewApp={() => setNewAppDialogOpen(true)} /></div>
            </div>
          ) : filters.pane === "usage" ? (
            /* PC: AI使用量（#2504）。「確認環境」と同じく中央〜右を1カラムで使う */
            <div className="hidden flex-1 overflow-y-auto p-4 md:block">
              <div className="mx-auto max-w-4xl">
                <SessionUsagePanel
                  data={sessionUsage.data}
                  plan={sessionUsage.plan}
                  isLoading={sessionUsage.isLoading}
                  error={sessionUsage.error}
                  days={usageDays}
                  onChangeDays={setUsageDays}
                  onRefresh={sessionUsage.refresh}
                  onOpenIssue={openUsageIssue}
                />
              </div>
            </div>
          ) : filters.pane === "nightly" ? (
            /* PC: 予約実行（#2772・#2995）。「AI使用量」と同じく中央〜右を1カラムで使う */
            <div className="hidden flex-1 overflow-y-auto p-4 md:block">
              <div className="mx-auto max-w-3xl">
                <NightlyRunPanel
                  state={nightlyRun.state}
                  isLoading={nightlyRun.isLoading}
                  error={nightlyRun.error}
                  isSubmitting={nightlyRun.isSubmitting}
                  onRefresh={nightlyRun.refresh}
                  onCancel={(id) => void nightlyRun.cancel(id)}
                  onUpdateSettings={(patch) => void nightlyRun.updateSettings(patch)}
                  onOpenIssue={(repositoryFullName, issueNumber) =>
                    openUsageIssue(repositoryFullName, issueNumber, null)
                  }
                />
              </div>
            </div>
          ) : filters.pane === "releases" ? (
            /* PC: リリース履歴（#2726）。「AI使用量」と同じく中央〜右を1カラムで使う */
            <div className="hidden flex-1 overflow-y-auto p-4 md:block">
              <div className="mx-auto max-w-3xl">
                <ReleaseHistoryPanel
                  entries={visibleReleaseHistoryEntries}
                  isLoading={releaseHistory.isLoading}
                  error={releaseHistory.error}
                  iosStatusLoading={releaseHistory.iosStatusLoading}
                  iosStatusError={releaseHistory.iosStatusError}
                  freshness={releaseHistory.freshness}
                  fetchedAt={releaseHistory.fetchedAt}
                  onRefresh={releaseHistory.refresh}
                  checkTargets={releaseCheckTargets}
                  checkRecords={releaseHistory.checkRecords}
                  checkLineRecords={releaseHistory.checkLineRecords}
                  checkRepositoryOptions={releaseCheckRepositoryOptions}
                  onToggleChecked={releaseHistory.setReleaseChecked}
                  onToggleCheckedLine={releaseHistory.setReleaseLineChecked}
                  onToggleCheckTarget={handleSetReleaseCheckTarget}
                  onOpenPullRequest={selectPullRequestModal}
                  onCreateFixIssue={openIssueDraftDialog}
                />
              </div>
            </div>
          ) : filters.pane === "preview" ? (
            /* PC: 確認環境（#2444）。「ブランチ」と同じく中央〜右を1カラムで使う */
            <div className="hidden flex-1 overflow-y-auto p-4 md:block">
              <div className="mx-auto max-w-3xl">
                <PreviewPanel
                  hosts={dispatch.hosts}
                  jobs={dispatch.jobs}
                  isLoaded={dispatch.isLoaded}
                  onRequestPreview={dispatch.requestPreview}
                />
              </div>
            </div>
          ) : filters.pane === "flow" ? (
            /* PC: ブランチ（#1455）。中央〜右をこの画面だけで使い、その中を
               左（リポジトリ一覧）と右（選んだリポジトリの流れ図）に分ける（#2157）。
               IssueやPRを選ぶとそれぞれのペインへ遷移する */
            <BranchFlowView
              flow={branchFlow}
              branchViewModes={branchViewModes}
              fetchedAt={branchFlowStatus.fetchedAt}
              isLoading={branchFlowStatus.isLoading || openPullRequests.isLoading}
              /* 自動更新のぶんも回す（#1767）。ブランチ状況とPR一覧のどちらかが飛んでいれば回る */
              isRefreshing={branchFlowStatus.isRefreshing || openPullRequests.isRefreshing}
              error={branchFlowStatus.error ?? openPullRequests.error}
              failedRepositories={branchFlowStatus.failedRepositories}
              pullRequestFailedRepositories={flowPullRequestFailedRepositories}
              loadedPullRequestRepositories={pullRequestProgress?.loadedRepositories}
              mergedPullRequestsLoaded={mergedPullRequestsLoaded}
              /* 絞り込みでは無く「展開して見せる」形にする（#1750） */
              expandedRepositoryFullNames={filters.repos}
              autoRefreshIntervalMs={flowAutoRefreshIntervalMs}
              /* デプロイが動いている間だけ回っているぶん（#1797）。既定が「自動更新しない」の
                 この画面で、デプロイの表示だけが勝手に進む理由を出す */
              deployAutoRefreshIntervalMs={
                deployStatus.autoRefresh ? deployStatus.pollIntervalMs : null
              }
              onChangeAutoRefreshInterval={setFlowAutoRefreshIntervalMs}
              onRefresh={() => {
                branchFlowStatus.refresh();
                openPullRequests.refresh();
                deployStatus.refresh();
              }}
              onMerged={handleBranchFlowMerged}
              onDraftIosFixIssue={openIosFixIssueDialog}
              /* 設定の「リポジトリ」を開く（#5452） */
              onEditBranchView={() => {
                prepareSettings("repositories");
                setSettingsDialogOpen(true);
              }}
              /* 「過去のリリース」の続きをGitHubから取り足す（#4844） */
              releaseHistory={branchFlowHistory}
              /* 左右2ペイン（#2157）。幅が足りるかどうかは`BranchFlowView`が実測して決める */
              splitLayout
              className="hidden flex-1 md:flex"
            />
          ) : filters.pane === "pull-requests" ? (
            /* PC: PR一覧（中央）とPR詳細（右）。Issue一覧・詳細と同じ2カラム構成に
               揃えている（#1058・#1087） */
            <>
              <PullRequestList
                view={effectivePullRequestView}
                heading={getPullRequestView(effectivePullRequestView).pcLabel}
                pullRequests={
                  effectivePullRequestView === "completed"
                    ? filteredPullRequests.filter((pullRequest) => !mergeBoxHiddenIds.has(pullRequest.id))
                    : filteredPullRequests
                }
                pinnedCount={effectivePullRequestView === "completed" ? mergeBoxPullRequests.length : 0}
                pinnedSection={
                  effectivePullRequestView === "completed" ? (
                    <>
                      <MergePendingPullRequests
                        pullRequests={mergeBoxPullRequests}
                        waitingForChecksCount={mergeCheckWaitingCount}
                        /* 「いまは実施しない」（#2398） */
                        onSnooze={snooze}
                        now={now}
                        onSelectPullRequest={(pullRequest) => selectPullRequest(pullRequest.id)}
                        /* PCは一覧を指で引けないため、ここから取り直す（#2175） */
                        onRefresh={() => void refreshCheckUserPullRequests()}
                        isRefreshing={openPullRequests.isRefreshing}
                      />
                      {snoozedMergePendingPullRequests.length > 0 && (
                        <details className="border-b text-xs text-muted-foreground">
                          <summary className="cursor-pointer px-4 py-2">
                            保留中のPRが{snoozedMergePendingPullRequests.length}件あります
                          </summary>
                          <MergePendingPullRequests
                            pullRequests={snoozedMergePendingPullRequests}
                            onSelectPullRequest={(pullRequest) => selectPullRequest(pullRequest.id)}
                            snoozed={{ snoozes, now, onUnsnooze: unsnooze }}
                          />
                        </details>
                      )}
                    </>
                  ) : undefined
                }
                failedRepositories={openPullRequests.failedRepositories}
                fetchedAt={openPullRequests.fetchedAt}
                isLoading={openPullRequests.isLoading}
                autoRefreshIntervalMs={pullRequestAutoRefreshIntervalMs}
                error={openPullRequests.error}
                selectedPullRequestId={filters.pr}
                onSelectPullRequest={(pullRequest) => selectPullRequest(pullRequest.id)}
                onMerged={handlePullRequestMerged}
                className="hidden shrink-0 border-r md:flex"
                style={{ width: pullRequestListWidth.width, maxWidth: "50vw" }}
              />
              <ResizeHandle
                onDragStart={pullRequestListWidth.handleDragStart}
                className="hidden md:block"
              />
              {renderPcPullRequestDetail()}
            </>
          ) : (
            <>
              {/* PC: 中央カラム（Issue一覧）。幅は手動で調整できる（#381） */}
              <IssueList
                title={getNavViewPcLabel(filters.view)}
                headerExtra={
                  navViewIgnoresIssueFilters(filters.view) ? null : (
                    <ActiveLabelChips
                      labels={filters.labels}
                      onRemove={toggleLabel}
                      onClear={() => setFilter("labels", [])}
                    />
                  )
                }
                // 確認待ちはマージ待ちPRの対応Issueを含めない（#6679。「マージ待ち」で見る）
                issues={
                  filters.view === "check-user"
                    ? filteredIssues.filter(
                        (issue) => !isIssueAwaitingMerge(issue, mobileMergePendingIssueKeys),
                      )
                    : filteredIssues
                }
                selectedIssueId={selectedIssue?.id ?? null}
                // Issueを開く操作も履歴に積み、戻る操作で1つ前のIssue・画面へ戻れるように
                // する（#1396）。PC・スマホ両方の現在地を1回のURL更新で進める（#1260）。
                onSelectIssue={(issue) => {
                  setDetailScrollResetSignal((signal) => signal + 1);
                  openIssueUrl(issue.id);
                }}
                showSearch={false}
                scrollKey={issueListScrollKey}
                groupByRepo={groupByRepo}
                view={filters.view}
                // 「いまは実施しない」（#2398）。件数・一覧・通知が同じ集合を読む
                snoozes={snoozes}
                onSnooze={snooze}
                onUnsnooze={unsnooze}
                /* 予約実行に積まれている印（#2866・#2995）。一覧の行と詳細の注釈が同じ表を読む */
                nightlyRunQueued={nightlyRunQueued}
                /* 一覧から予約実行へまとめて積む（#3284）。積めたら件数・行のチップを取り直す */
                onNightlyRunQueued={nightlyRun.refresh}
                onOpenNightlyRun={selectNightlyRunPane}
                // いつ時点の内容かと自動更新の状態（#1797）。PR一覧・ブランチ画面と同じ並びで出す
                fetchedAt={issuePolling.fetchedAt}
                autoRefreshIntervalMs={issuePolling.pollIntervalMs}
                // 前提条件がそろっているかを行に出す（#1763・#2003）
                prerequisiteReadiness={prerequisiteReadiness}
                codeReviewFindingIssues={allIssues}
                // 「developへマージ」の行に、いまPRの何を待っているかを出す（#2816）。
                // 取得は左メニューの件数のために既に走っているものへ相乗りする
                pullRequests={crossRepositoryPullRequests}
                // 確認待ちのうちエージェントがまだ動いているもの（#2174）。左メニューの件数から
                // 外したぶんを、ヘッダーの内訳（`2件・実行中1件`）で説明する
                checkUserRunningIssueIds={checkUserRunningIssueIds}
                // ディスパッチの取得はこの画面で1本にまとめる（#1262の取り決め）
                dispatch={dispatch}
                // 溜まった手作業を1件ずつ案内する入口（#1826）
                // リポジトリ全体のコードレビューを実行する入口（#698）
                // リポジトリ別の枠（#3092）の「コードレビューを実行」モーダルで選んだリポジトリを渡す
                onStartCodeReview={openCodeReviewDialog}
                codeReviewIssues={codeReviewIssues}
                codeReviewRepositoryFullNames={codeReviewRepositoryFullNames}
                // 絞り込みを指定していても効かないビューであることを件数の隣に出す（#1750）
                filtersIgnored={filtersIgnored}
                className="hidden shrink-0 border-r md:flex"
                style={{ width: issueListWidth.width, maxWidth: "50vw" }}
              />
              <ResizeHandle onDragStart={issueListWidth.handleDragStart} className="hidden md:block" />

              {renderPcIssueDetail()}
            </>
          )}
        </div>

        {/* 「ユーザーの確認待ち」から重ねて開くPR詳細（#2149）。PC・スマホの入口が同じ1つを開く */}
        <PullRequestDetailDialog
          pullRequestId={filters.prmodal}
          pullRequest={modalPullRequest}
          detail={modalPullRequestDetail.detail}
          isLoading={modalPullRequestDetail.isLoading}
          error={modalPullRequestDetail.error}
          onRefresh={modalPullRequestDetail.refresh}
          onMerged={() => modalPullRequest && handlePullRequestMerged(modalPullRequest)}
          onPullRequestClosed={() => modalPullRequest && handlePullRequestClosed(modalPullRequest)}
          onUpdated={openPullRequests.refresh}
          onCreateFixIssue={openReleaseVerificationFixIssueDialog}
          onDraftFixIssue={(pr) => openIssueDraftDialog(buildPullRequestFixIssueDraft(pr))}
          /* 開くときに履歴を積んでいるので、閉じるのは巻き戻し。共有URLで直接開いた場合だけ
             クエリを落とす（`goBackOrFallback`。他の閉じる導線と同じ扱い） */
          onClose={() => goBackOrFallback(() => selectPullRequestModal(null))}
          issueSuggestions={modalPullRequestIssueSuggestions}
        />

        <CreateIssueDialog
          open={createDialogOpen}
          onOpenChange={setCreateDialogOpen}
          repositories={creatableRepositories}
          defaultRepositoryFullName={createDialogRepo}
          defaultTitle={createDialogTitle}
          defaultBody={createDialogBody}
          bodyPrefix={createDialogBodyPrefix}
          titlePrefix={createDialogTitlePrefix}
          issues={allIssues}
          // 作った直後に詳細へ進むかどうかは、このダイアログが出す選択画面で決まる（#2862）
          onCreated={registerCreatedIssue}
          onNavigateToIssue={selectIssue}
          onOpenRemoteSession={openRemoteSessions}
          /* 「作成+実装開始」から次の5時間枠へ積んだぶんも即時に目印を出す（#2866・計画レビューG1）。
             別ウィンドウ（`/issues/new`）から積んだぶんはこの経路を通らず、取り直しで出る */
          onNightlyRunQueued={nightlyRun.refresh}
          claudeLocalModel={claudeLocalModel}
          codexModel={codexModel}
          defaultDispatchAgent={defaultDispatchAgent}
          dispatchFailoverEnabled={dispatchFailoverEnabled}
          dispatchFailoverThresholdPercent={dispatchFailoverThresholdPercent}
        />
        <BulkCreateCodeReviewIssuesDialog
          open={bulkCreateCodeReviewState !== null}
          onOpenChange={(open) => {
            if (!open) setBulkCreateCodeReviewState(null);
          }}
          findings={bulkCreateCodeReviewState?.findings ?? []}
          repositoryFullName={bulkCreateCodeReviewState?.reviewIssue.repositoryFullName ?? ""}
          reviewNumber={bulkCreateCodeReviewState?.reviewIssue.number ?? 0}
          onCreated={handleIssueCreated}
          hosts={dispatch.hosts}
          onNightlyRunQueued={nightlyRun.refresh}
        />
        <CodeReviewDialog
          open={codeReviewDialogOpen}
          onOpenChange={setCodeReviewDialogOpen}
          repositoryFullName={codeReviewDialogRepo}
          onCreated={handleIssueCreated}
        />
        <NewAppDialog open={newAppDialogOpen} onOpenChange={setNewAppDialogOpen} />
        <SettingsDialog
          key={settingsOpenCount}
          initialSection={settingsInitialSection}
          open={settingsDialogOpen}
          onOpenChange={(open) => {
            if (!open) setSettingsInitialSection(undefined);
            setSettingsDialogOpen(open);
          }}
          currentUser={currentUser}
          autoRetryLimit={autoRetryLimit}
          aiExecutionProvider={aiExecutionProvider}
          aiProviderOverrides={aiProviderOverrides}
          claudeModel={claudeModel}
          githubActionsAgent={githubActionsAgent}
          githubActionsCodexModel={githubActionsCodexModel}
          claudeModelAssist={claudeModelAssist}
          claudeLocalModel={claudeLocalModel}
          codexModel={codexModel}
          defaultDispatchAgent={defaultDispatchAgent}
          planReviewAgentForClaude={planReviewAgentForClaude}
          planReviewAgentForCodex={planReviewAgentForCodex}
          planReviewClaudeModel={planReviewClaudeModel}
          planReviewCodexModel={planReviewCodexModel}
          dispatchFailoverEnabled={dispatchFailoverEnabled}
          dispatchFailoverThresholdPercent={dispatchFailoverThresholdPercent}
          appAiModel={appAiModel}
          appAiModelReasoning={appAiModelReasoning}
          modelPickEngine={modelPickEngine}
          dispatchConcurrency={dispatchConcurrency}
          repositories={repositories}
          onSetRepositoryHidden={handleSetRepositoryHidden}
          onSetRepositoriesHidden={handleSetRepositoriesHidden}
          onSetRepositoryIssueCreationExcluded={handleSetRepositoryIssueCreationExcluded}
                    onSetRepositoryBranchViewMode={handleSetRepositoryBranchViewMode}
          onUpdated={handleAppSettingsUpdated}
          onDraftReviewGateIssue={openReviewGateIssueDialog}
          creatableRepositoryNames={creatableRepositoryNames}
        />
        <EditIssueDialog
          open={editingIssue !== null}
          onOpenChange={(open) => {
            if (!open) setEditingIssue(null);
          }}
          issue={editingIssue}
          issues={allIssues}
          onUpdated={handleIssueUpdated}
        />
        <CheckUserToastViewport
          toasts={checkUserToasts}
          onSelectIssue={handleSelectCheckUserToastIssue}
          onDismiss={handleDismissCheckUserToast}
        />
      </div>
      </NotificationProvider>
    </GithubReferenceNavigationProvider>
    </PreviewOpenProvider>
    </DeployFailureFixIssueContext.Provider>
    </SecretSettingsContext.Provider>
  );
}
