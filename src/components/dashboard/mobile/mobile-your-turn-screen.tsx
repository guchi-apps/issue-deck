"use client";

import type { ComponentProps, ReactNode } from "react";
import { ChevronLeft } from "lucide-react";

import { IssueList } from "@/components/dashboard/issue-list";
import { PostReleaseChecklistPanel } from "@/components/dashboard/post-release-checklist-panel";
import { Button } from "@/components/ui/button";
import { YOUR_TURN_LABEL, type YourTurnKind } from "@/components/dashboard/your-turn-list";
import type { PostReleaseChecklistActions } from "@/hooks/use-post-release-checklists";
import type { PostReleaseChecklistSummary } from "@/lib/publish-flow/post-release-check";
import { cn } from "@/lib/utils";

const KINDS: YourTurnKind[] = ["approval", "work"];

/** スマホの承認待ち・作業待ち（#6789・#6815）。1つの画面をタブで切り替える */
export function MobileYourTurnScreen({
  kind,
  counts,
  onChangeKind,
  onBack,
  list,
  selectedChecklist = null,
  checklistActions,
  onCloseChecklist,
}: {
  kind: YourTurnKind;
  counts: Record<YourTurnKind, ReactNode>;
  onChangeKind: (kind: YourTurnKind) => void;
  onBack: () => void;
  list: ComponentProps<typeof IssueList>;
  selectedChecklist?: PostReleaseChecklistSummary | null;
  checklistActions?: PostReleaseChecklistActions;
  onCloseChecklist?: () => void;
}) {
  if (selectedChecklist) {
    return (
      <PostReleaseChecklistPanel
        checklist={selectedChecklist}
        actions={checklistActions}
        onBack={onCloseChecklist ?? onBack}
      />
    );
  }
  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-1 border-b px-2 py-2">
        <Button variant="ghost" size="icon" aria-label="戻る" onClick={onBack}>
          <ChevronLeft />
        </Button>
        <h2 className="text-base font-semibold">あなたの番</h2>
      </div>
      <div role="tablist" className="mx-3 my-2 flex gap-1 rounded-lg bg-muted p-1">
        {KINDS.map((item) => (
          <button
            key={item}
            type="button"
            role="tab"
            aria-selected={item === kind}
            onClick={() => onChangeKind(item)}
            className={cn(
              "min-h-10 flex-1 rounded-md text-sm",
              item === kind ? "bg-background font-semibold shadow-sm" : "text-muted-foreground",
            )}
          >
            {YOUR_TURN_LABEL[item]} {counts[item]}
          </button>
        ))}
      </div>
      <div className="min-h-0 flex-1">
        <IssueList {...list} showHeader={false} showSearch={false} footerSpacing />
      </div>
    </div>
  );
}
