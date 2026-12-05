"use client";

import { ClaudeUsageGauge } from "@/components/dashboard/claude-usage-gauge";
import { MobileDispatchStatusButton } from "@/components/dashboard/mobile/mobile-dispatch-status-button";
import { MobileNotificationButton } from "@/components/dashboard/mobile/mobile-notification-button";
import { SessionUsagePanel } from "@/components/dashboard/session-usage-panel";
import type { SessionUsagePlanState, SessionUsageResponse } from "@/hooks/use-session-usage";

/**
 * スマホの「AI使用量」画面（#2504）。
 *
 * PC版と**同じ`SessionUsagePanel`**を`compact`で縮めて使う（`mobile-preview-screen.tsx`と
 * 同じ切り分け）。器（全画面かペインか）だけがPCと違う。
 *
 * **#2631でボトムナビの5枠目を持つようになった。** それまではホームのメニューからの
 * ドリルダウンだったのでヘッダーに戻るボタンを出していたが、タブから直接開く画面には
 * 戻り先が無い（「ブランチ」画面と同じ）ため外した。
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
}: {
  data: SessionUsageResponse | null;
  plan: SessionUsagePlanState;
  isLoading: boolean;
  error: string | null;
  days: number;
  onChangeDays: (days: number) => void;
  onRefresh: () => void;
  onOpenIssue?: (repository: string, issueNumber: number | null, prNumber: number | null) => void;
}) {
  return (
    <div className="flex h-full flex-col overflow-hidden">
      <header className="flex shrink-0 items-center gap-2 border-b py-2 pr-2 pl-4">
        <h1 className="flex-1 text-base font-semibold">AI使用量</h1>
        <ClaudeUsageGauge variant="mobile" />
        <MobileDispatchStatusButton />
        <MobileNotificationButton />
      </header>

      {/* ボトムナビぶんの余白を最後に足す（他のスマホ画面と同じ`--mobile-nav-space`） */}
      <div className="flex-1 overflow-y-auto overscroll-contain p-4 pb-(--mobile-nav-space)">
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
