"use client";

import { ChevronLeft } from "lucide-react";

import { CHECK_FLOW_KIND_LABEL } from "@/components/dashboard/check-flow/check-flow-issue-summary";
import type { IssueSuggestion } from "@/components/dashboard/mention-textarea";
import { MobileSettingsButton } from "@/components/dashboard/mobile/mobile-settings-button";
import { PullRequestDetail } from "@/components/dashboard/pull-request-detail";
import { Button } from "@/components/ui/button";
import type { ReleaseVerificationRow } from "@/lib/github/release-verification";
import type { PullRequestSummary, PullRequestDetail as PullRequestDetailData } from "@/types/pull-request";

type MobilePullRequestDetailScreenProps = {
  /** 一覧に無いPRをリンクから開いた場合、summaryが届くまではnull（#1260） */
  pullRequest: PullRequestSummary | null;
  detail: PullRequestDetailData | null;
  isLoading: boolean;
  error: string | null;
  onRefresh: () => void;
  onMerged: () => void;
  /** ヘッダーの「…」メニュー（#3161）。`PullRequestDetail`へそのまま中継する */
  onClosed?: () => void;
  onUpdated?: () => void;
  onBack: () => void;
  /** あなたのマージ待ちのPRだけ渡す。全画面の確認待ちへ進む（#6734） */
  onOpenCheckFlow?: () => void;
  /** 検証結果の「修正をIssueにする」ボタン（#2838）。`PullRequestDetail`へそのまま中継する */
  onCreateFixIssue?: (row: ReleaseVerificationRow, pullRequest: PullRequestSummary) => void;
  onDraftFixIssue?: (pullRequest: PullRequestSummary) => void;
  issueSuggestions?: IssueSuggestion[];
};

/**
 * スマホのPR詳細画面（#1087）。PC版と同じ`PullRequestDetail`をそのまま使い、
 * ヘッダー左に一覧へ戻る導線を差し込むだけにしている（`MobilePullRequestsScreen`と同じ方針）。
 */
export function MobilePullRequestDetailScreen({
  pullRequest,
  detail,
  isLoading,
  error,
  onRefresh,
  onMerged,
  onClosed,
  onUpdated,
  onBack,
  onOpenCheckFlow,
  onCreateFixIssue,
  onDraftFixIssue,
  issueSuggestions = [],
}: MobilePullRequestDetailScreenProps) {
  return (
    <PullRequestDetail
      pullRequest={pullRequest}
      detail={detail}
      isLoading={isLoading}
      error={error}
      onRefresh={onRefresh}
      onMerged={onMerged}
      onClosed={onClosed}
      onUpdated={onUpdated}
      onCreateFixIssue={onCreateFixIssue}
      onDraftFixIssue={onDraftFixIssue}
      issueSuggestions={issueSuggestions}
      className="h-full"
      footerSpacing
      checkFlowEntry={
        onOpenCheckFlow && (
          <section
            data-testid="check-flow-entry"
            className="flex flex-col gap-2 rounded-lg border border-amber-500/50 p-3"
          >
            <p className="text-sm font-semibold text-amber-700 dark:text-amber-400">
              {CHECK_FLOW_KIND_LABEL.merge}
            </p>
            <Button className="min-h-11 w-full" onClick={onOpenCheckFlow}>
              開いて確認する
            </Button>
          </section>
        )
      }
      headerTrailing={<MobileSettingsButton />}
      headerLeading={
        <button
          type="button"
          onClick={onBack}
          className="-ml-2 flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent"
          aria-label="戻る"
        >
          <ChevronLeft className="size-5" />
        </button>
      }
    />
  );
}
