"use client";

import { ClaudeUsageGauge } from "@/components/dashboard/claude-usage-gauge";
import { BranchFlowView, type BranchFlowReleaseHistory } from "@/components/dashboard/branch-flow-view";
import { MobileDispatchStatusButton } from "@/components/dashboard/mobile/mobile-dispatch-status-button";
import { MobileSettingsButton } from "@/components/dashboard/mobile/mobile-settings-button";
import { MobileNotificationButton } from "@/components/dashboard/mobile/mobile-notification-button";
import type { IosFixIssueOrigin } from "@/components/dashboard/ios-release-group-panel";
import type { IosDistributionFixIssueDraft } from "@/lib/ios-distribution-failure";
import type { AutoRefreshIntervalMs } from "@/lib/auto-refresh";
import type { BranchFlow } from "@/lib/branch-flow";
import type { BranchViewMode } from "@/lib/branch-view-visibility";
import type { PullRequestSummary } from "@/types/pull-request";

type MobileFlowScreenProps = {
  /** 「表示リポジトリを編集」（#5452）。`BranchFlowView`へそのまま渡す */
  onEditBranchView?: () => void;
  flow: BranchFlow;
  /** ブランチ画面でのリポジトリ表示（#5087）。`BranchFlowView`へそのまま渡す */
  branchViewModes?: Record<string, BranchViewMode>;
  fetchedAt: string | null;
  isLoading: boolean;
  /** 自動更新も含めて取得中か（#1767）。`BranchFlowView`へそのまま渡す */
  isRefreshing: boolean;
  error: string | null;
  failedRepositories: string[];
  /** PR一覧の取得に失敗したリポジトリ（#5774） */
  pullRequestFailedRepositories?: string[];
  /** マージ済みPRまで取得できているか（#1711）。`BranchFlowView`へそのまま渡す */
  mergedPullRequestsLoaded: boolean;
  /** 先に届いたリポジトリ（#6700）。`BranchFlowView`へそのまま渡す */
  loadedPullRequestRepositories?: ReadonlySet<string>;
  /** 自動更新の間隔（#1767）。`BranchFlowView`へそのまま渡す */
  autoRefreshIntervalMs: AutoRefreshIntervalMs;
  /** デプロイ状況だけが回っている間隔（#1797）。`BranchFlowView`へそのまま渡す */
  deployAutoRefreshIntervalMs: AutoRefreshIntervalMs;
  onChangeAutoRefreshInterval: (intervalMs: AutoRefreshIntervalMs) => void;
  onRefresh: () => void;
  /** PRをこの画面からマージできたとき（#1756）。`BranchFlowView`へそのまま渡す */
  onMerged: (pullRequest: PullRequestSummary) => void;
  /** iOS配布失敗の「修正Issueを起案」（#3784）。`BranchFlowView`へそのまま渡す */
  onDraftIosFixIssue?: (draft: IosDistributionFixIssueDraft, origin: IosFixIssueOrigin) => void;
  /** 「過去のリリース」の追加取得（#4844）。`BranchFlowView`へそのまま渡す */
  releaseHistory?: BranchFlowReleaseHistory;
};

/**
 * スマホの「ブランチ」画面（#1455）。
 *
 * PC版と同じ`BranchFlowView`をそのまま使い、ヘッダー右の実行状況とボトムナビぶんの余白だけを
 * 差し込む（`mobile-pull-requests-screen.tsx`と同じ形）。
 *
 * **#1638でボトムナビのタブになった**（旧「設定」の枠）。タブから直接開く画面になったため、
 * 戻るボタンは出さない——出しても戻り先が「さっきまで見ていたタブ」で、フッターを押すのと
 * 変わらないため。
 */
export function MobileFlowScreen({
  flow,
  branchViewModes,
  fetchedAt,
  isLoading,
  isRefreshing,
  error,
  failedRepositories,
  pullRequestFailedRepositories,
  mergedPullRequestsLoaded,
  loadedPullRequestRepositories,
  autoRefreshIntervalMs,
  deployAutoRefreshIntervalMs,
  onChangeAutoRefreshInterval,
  onRefresh,
  onMerged,
  onDraftIosFixIssue,
  onEditBranchView,
  releaseHistory,
}: MobileFlowScreenProps) {
  return (
    <BranchFlowView
      flow={flow}
      branchViewModes={branchViewModes}
      fetchedAt={fetchedAt}
      isLoading={isLoading}
      isRefreshing={isRefreshing}
      error={error}
      failedRepositories={failedRepositories}
      pullRequestFailedRepositories={pullRequestFailedRepositories}
      mergedPullRequestsLoaded={mergedPullRequestsLoaded}
      loadedPullRequestRepositories={loadedPullRequestRepositories}
      autoRefreshIntervalMs={autoRefreshIntervalMs}
      deployAutoRefreshIntervalMs={deployAutoRefreshIntervalMs}
      onChangeAutoRefreshInterval={onChangeAutoRefreshInterval}
      onRefresh={onRefresh}
      onMerged={onMerged}
      onDraftIosFixIssue={onDraftIosFixIssue}
      onEditBranchView={onEditBranchView}
      releaseHistory={releaseHistory}
      /* 引っ張って更新（#1958）。ブランチ状況・PR一覧・デプロイ状況の取り直しをまとめて
         起こす`onRefresh`をそのまま渡す。**完了は待てない**（取り直しのきっかけを作る
         同期関数のため）ので、「更新中…」の表示は`isRefreshing`で保つ */
      onPullToRefresh={onRefresh}
      /* 引っ張って更新できるぶん、ヘッダーの更新は文字を出さずアイコンだけにする（#1958） */
      refreshIconOnly
      className="h-full"
      footerSpacing
      headerActions={
        <>
          <ClaudeUsageGauge variant="mobile" />
          <MobileDispatchStatusButton />
          {/* 通知ベル（#1772）。実行状況の右隣で全画面そろえる */}
          <MobileNotificationButton />
          <MobileSettingsButton />
        </>
      }
    />
  );
}
