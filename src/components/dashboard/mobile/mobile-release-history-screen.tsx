"use client";

import { ClaudeUsageGauge } from "@/components/dashboard/claude-usage-gauge";
import { MobileDispatchStatusButton } from "@/components/dashboard/mobile/mobile-dispatch-status-button";
import { MobileSettingsButton } from "@/components/dashboard/mobile/mobile-settings-button";
import {
  ReleaseHistoryPanel,
  type CreateFixIssueHandler,
  type ReleaseCheckRepositoryOption,
} from "@/components/dashboard/release-history-panel";
import type { PostReleaseChecklistActions } from "@/hooks/use-post-release-checklists";
import type { ReleaseHistoryItem } from "@/lib/github/release-api";
import type { PostReleaseChecklistSummary } from "@/lib/publish-flow/post-release-check";
import type {
  ReleaseCheckLineRecord,
  ReleaseCheckRecord,
  ReleaseCheckTargetSummary,
  ReleaseLineToggleHandler,
} from "@/lib/release-check";
import type { ReleaseHistoryFreshness } from "@/lib/release-history-cache";

/**
 * スマホの「リリース履歴」画面（#2726）。
 *
 * PC版と**同じ`ReleaseHistoryPanel`**を使う。動作確認のフラグ（#2930）もそのまま同じ部品が扱う。
 *
 * **#2811でボトムナビの3枠目（「リリース」）を持つようになった。** それまではホームのメニュー
 * からのドリルダウンだったのでヘッダーに戻るボタンを出していたが、タブから直接開く画面には
 * 戻り先が無い（「AI使用量」「ブランチ」画面と同じ）ため外した。
 */
export function MobileReleaseHistoryScreen({
  entries,
  isLoading,
  error,
  iosStatusLoading,
  iosStatusError,
  freshness,
  fetchedAt,
  onRefresh,
  checkTargets,
  checkRecords,
  checkLineRecords,
  checkRepositoryOptions,
  onToggleChecked,
  onToggleCheckedLine,
  onToggleCheckTarget,
  onOpenPullRequest,
  onCreateFixIssue,
  postReleaseChecklistByKey,
  postReleaseChecklistActions,
}: {
  entries: ReleaseHistoryItem[] | null;
  isLoading: boolean;
  error: string | null;
  iosStatusLoading: boolean;
  iosStatusError: string | null;
  /** 一覧の鮮度（#5230） */
  freshness: ReleaseHistoryFreshness;
  fetchedAt: string | null;
  onRefresh: () => void;
  checkTargets: ReleaseCheckTargetSummary[];
  checkRecords: ReleaseCheckRecord[];
  checkLineRecords: ReleaseCheckLineRecord[];
  checkRepositoryOptions: ReleaseCheckRepositoryOption[];
  onToggleChecked: (target: { repoFullName: string; tagName: string }, checked: boolean) => void;
  onToggleCheckedLine: ReleaseLineToggleHandler;
  onToggleCheckTarget: (repository: { id: string; fullName: string }, targeted: boolean) => void;
  onOpenPullRequest?: (pullRequestId: string) => void;
  onCreateFixIssue?: CreateFixIssueHandler;
  postReleaseChecklistByKey?: ReadonlyMap<string, PostReleaseChecklistSummary>;
  postReleaseChecklistActions?: PostReleaseChecklistActions;
}) {
  return (
    <div className="flex h-full flex-col overflow-hidden">
      <header className="flex shrink-0 items-center gap-1 border-b py-2 pr-2 pl-4">
        <h1 className="min-w-0 flex-1 truncate text-base font-semibold">リリース履歴</h1>
        <ClaudeUsageGauge variant="mobile" />
        <MobileDispatchStatusButton />
        <MobileSettingsButton />
      </header>

      <div className="flex-1 overflow-x-hidden overflow-y-auto overscroll-contain p-4 pb-(--mobile-nav-space)">
        <ReleaseHistoryPanel
          entries={entries}
          isLoading={isLoading}
          error={error}
          iosStatusLoading={iosStatusLoading}
          iosStatusError={iosStatusError}
          freshness={freshness}
          fetchedAt={fetchedAt}
          onRefresh={onRefresh}
          checkTargets={checkTargets}
          checkRecords={checkRecords}
          checkLineRecords={checkLineRecords}
          checkRepositoryOptions={checkRepositoryOptions}
          onToggleChecked={onToggleChecked}
          onToggleCheckedLine={onToggleCheckedLine}
          onToggleCheckTarget={onToggleCheckTarget}
          onOpenPullRequest={onOpenPullRequest}
          onCreateFixIssue={onCreateFixIssue}
          postReleaseChecklistByKey={postReleaseChecklistByKey}
          postReleaseChecklistActions={postReleaseChecklistActions}
        />
      </div>
    </div>
  );
}
