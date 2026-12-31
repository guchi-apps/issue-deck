"use client";

import {
  Toast,
  ToastClose,
  ToastDescription,
  ToastProvider,
  ToastTitle,
  ToastViewport,
} from "@/components/ui/toast";
import { checkUserReason, checkUserReasonText } from "@/lib/github/approval-labels";
import type { Issue } from "@/types/issue";

export type CheckUserToastItem = {
  // issue.idだけだとラベル解除→再付与で同じキーになり、直前のトーストと区別できないため
  // 検知時刻を含めて一意にする
  id: string;
  issue: Issue;
};

type CheckUserToastViewportProps = {
  toasts: CheckUserToastItem[];
  onSelectIssue: (issue: Issue) => void;
  onDismiss: (id: string) => void;
};

const TOAST_DURATION_MS = 6000;

export function CheckUserToastViewport({
  toasts,
  onSelectIssue,
  onDismiss,
}: CheckUserToastViewportProps) {
  return (
    <ToastProvider duration={TOAST_DURATION_MS} swipeDirection="right">
      {toasts.map(({ id, issue }) => {
        // 何を求められているかを添える（#1490）。理由ラベルが配られていないリポジトリでは
        // nullになり、従来どおり「確認待ちになりました」だけを出す
        const reasonText = checkUserReasonText(checkUserReason(issue.labels), issue.commandApprovalPending);
        return (
          <Toast
            key={id}
            onOpenChange={(open) => {
              if (!open) onDismiss(id);
            }}
          >
            <button
              type="button"
              onClick={() => {
                onSelectIssue(issue);
                onDismiss(id);
              }}
              className="flex min-w-0 flex-1 flex-col items-start gap-0.5 text-left"
            >
              <ToastTitle className="line-clamp-2">{issue.title}</ToastTitle>
              <ToastDescription>
                {issue.repositoryFullName.split("/")[1]} が確認待ちになりました
                {reasonText ? `（${reasonText}）` : ""}
              </ToastDescription>
            </button>
            <ToastClose />
          </Toast>
        );
      })}
      {/* スマホは浮かせたフッターと重ならないよう底上げする（#5990） */}
      <ToastViewport className="bottom-(--mobile-nav-space) md:bottom-0" />
    </ToastProvider>
  );
}
