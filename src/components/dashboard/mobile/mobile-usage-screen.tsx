"use client";

import { ArrowLeft } from "lucide-react";

import { ClaudeUsageGauge } from "@/components/dashboard/claude-usage-gauge";
import { MobileDispatchStatusButton } from "@/components/dashboard/mobile/mobile-dispatch-status-button";
import { MobileSettingsButton } from "@/components/dashboard/mobile/mobile-settings-button";
import { MobileNotificationButton } from "@/components/dashboard/mobile/mobile-notification-button";
import { SessionUsagePanel } from "@/components/dashboard/session-usage-panel";
import { Button } from "@/components/ui/button";
import type { SessionUsagePlanState, SessionUsageResponse } from "@/hooks/use-session-usage";

/**
 * スマホの「AI使用量」画面（#2504）。
 *
 * PC版と**同じ`SessionUsagePanel`**を`compact`で縮めて使う（`mobile-preview-screen.tsx`と
 * 同じ切り分け）。器（全画面かペインか）だけがPCと違う。
 *
 * **下部メニューのタブは持たず、ヘッダーの使用量メーターから開く（#6249）。** 戻り先が
 * あるので、ヘッダーに戻るボタンを出す。
 */
export function MobileUsageScreen({
  data,
  plan,
  isLoading,
  error,
  days,
  onChangeDays,
  onRefresh,
  onOpenIssue,
  onBack,
}: {
  data: SessionUsageResponse | null;
  plan: SessionUsagePlanState;
  isLoading: boolean;
  error: string | null;
  days: number;
  onChangeDays: (days: number) => void;
  onRefresh: () => void;
  onOpenIssue?: (repository: string, issueNumber: number | null, prNumber: number | null) => void;
  onBack: () => void;
}) {
  return (
    <div className="flex h-full flex-col overflow-hidden">
      <header className="flex shrink-0 items-center gap-1 border-b py-2 pr-2 pl-2">
        <Button variant="ghost" size="icon" onClick={onBack} aria-label="戻る">
          <ArrowLeft className="size-5" />
        </Button>
        <h1 className="min-w-0 flex-1 truncate text-base font-semibold">AI使用量</h1>
        <ClaudeUsageGauge variant="mobile" />
        <MobileDispatchStatusButton />
        <MobileNotificationButton />
        <MobileSettingsButton />
      </header>

      {/* ボトムナビぶんの余白を最後に足す（他のスマホ画面と同じ`--mobile-nav-space`） */}
      <div className="flex-1 overflow-x-hidden overflow-y-auto overscroll-contain p-4 pb-(--mobile-nav-space)">
        <SessionUsagePanel
          data={data}
          plan={plan}
          isLoading={isLoading}
          error={error}
          days={days}
          onChangeDays={onChangeDays}
          onRefresh={onRefresh}
          onOpenIssue={onOpenIssue}
          compact
        />
      </div>
    </div>
  );
}
