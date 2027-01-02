"use client";

import { Button } from "@/components/ui/button";
import { useNow } from "@/hooks/use-now";
import { formatRelativeDate } from "@/lib/format-relative-date";
import type { PostReleaseChecklistSummary } from "@/lib/publish-flow/post-release-check";
import { cn } from "@/lib/utils";
import { describePullRequestTodo, type PublishEntry } from "@/lib/your-turn";
import type { PullRequestSummary } from "@/types/pull-request";

export type YourTurnKind = "approval" | "work";

export const YOUR_TURN_LABEL: Record<YourTurnKind, string> = {
  approval: "承認待ち",
  work: "作業待ち",
};

/** 一覧の下に残す、区分に入らないもの（実行中・前提待ちなど）まで見られる従来の一覧 */
export type YourTurnOtherList = "check-user" | "merge" | "manual-step" | "release-leftover";

const OTHER_LISTS: Record<YourTurnKind, { id: YourTurnOtherList; label: string }[]> = {
  approval: [
    { id: "check-user", label: "確認待ちの一覧" },
    { id: "merge", label: "マージ待ちの一覧" },
  ],
  work: [
    { id: "manual-step", label: "手作業の一覧" },
    { id: "release-leftover", label: "公開済み・残作業" },
  ],
};

export function YourTurnOtherLists({
  kind,
  onSelect,
}: {
  kind: YourTurnKind;
  onSelect: (list: YourTurnOtherList) => void;
}) {
  return (
    <div className="flex flex-wrap gap-x-3 border-b px-4 py-1.5 text-xs">
      {OTHER_LISTS[kind].map((list) => (
        <button
          key={list.id}
          type="button"
          onClick={() => onSelect(list.id)}
          className="text-muted-foreground underline-offset-2 hover:underline"
        >
          {list.label}
        </button>
      ))}
    </div>
  );
}

const PUBLISH_TODO: Record<PublishEntry["target"], { text: string; button: string }> = {
  publication: { text: "公開の確認に答える", button: "公開を確認" },
  "pull-request": { text: "公開を承認するかを決める", button: "PRを確認" },
  screen: { text: "公開の状況を確かめる", button: "公開画面を開く" },
};

function Row({
  chip,
  chipClassName,
  repositoryFullName,
  time,
  title,
  sub,
  todo,
  selected,
  onSelect,
  onOpen,
  label,
}: {
  chip: string;
  chipClassName: string;
  repositoryFullName: string;
  time: string | null;
  title: string;
  sub?: string | null;
  todo: { text: string; button: string };
  selected: boolean;
  onSelect: () => void;
  onOpen: () => void;
  label: string;
}) {
  return (
    <div className={cn("relative isolate border-b", selected ? "bg-accent" : "hover:bg-accent/60")}>
      {/* 行全体の当たり判定。Issueの行（`IssueList`）と同じ作りで、主ボタンだけを上に重ねる */}
      <button type="button" aria-label={label} onClick={onSelect} className="absolute inset-0 z-0" />
      <div className="pointer-events-none relative z-10 flex flex-col gap-1 px-4 py-2 text-left">
        <div className="flex items-center gap-1 text-xs text-muted-foreground">
          <span className={cn("shrink-0 rounded border px-1 text-[10px] font-bold", chipClassName)}>
            {chip}
          </span>
          <span className="truncate">{repositoryFullName.split("/")[1]}</span>
          {time && <span className="ml-auto shrink-0">{time}</span>}
        </div>
        <p className="line-clamp-2 text-sm font-medium break-words">{title}</p>
        {sub && <p className="text-xs text-muted-foreground">{sub}</p>}
        <div className="flex items-center gap-2 rounded-md bg-muted/60 px-2 py-1.5">
          <p className="min-w-0 flex-1 text-xs">
            <span className="block text-[10px] text-muted-foreground">やること</span>
            <span className="break-words text-foreground">{todo.text}</span>
          </p>
          <Button
            size="xs"
            className="pointer-events-auto shrink-0 bg-amber-600 text-white hover:bg-amber-700"
            onClick={onOpen}
          >
            {todo.button}
          </Button>
        </div>
      </div>
    </div>
  );
}

/** 承認待ち・作業待ちの一覧の先頭に並ぶ行（#6789・#6815）。Issueの行と同じ形にする */
export function YourTurnPinnedRows({
  publishEntries = [],
  pullRequests = [],
  selectedPullRequestId = null,
  onOpenPublish,
  onSelectPullRequest,
  onOpenPullRequest,
  checklists = [],
  selectedChecklistId = null,
  onSelectChecklist,
}: {
  publishEntries?: PublishEntry[];
  pullRequests?: PullRequestSummary[];
  selectedPullRequestId?: string | null;
  onOpenPublish?: (entry: PublishEntry) => void;
  /** 行を押した（詳細だけを開く） */
  onSelectPullRequest?: (pullRequest: PullRequestSummary) => void;
  /** 主ボタンを押した（スマホは詳細の上にモーダルを重ねる） */
  onOpenPullRequest?: (pullRequest: PullRequestSummary) => void;
  /** 未確認項目が残るリリースごとのチェックリスト（作業待ちに1リリース1件。#6815） */
  checklists?: PostReleaseChecklistSummary[];
  selectedChecklistId?: string | null;
  onSelectChecklist?: (checklist: PostReleaseChecklistSummary) => void;
}) {
  const now = useNow();
  return (
    <div data-testid="your-turn-pinned">
      {publishEntries.map((entry) => (
        <Row
          key={entry.repositoryFullName}
          chip="公開"
          chipClassName="border-sky-500/50 text-sky-700 dark:text-sky-400"
          repositoryFullName={entry.repositoryFullName}
          time={null}
          title={`${entry.repositoryFullName.split("/")[1]}の公開`}
          todo={PUBLISH_TODO[entry.target]}
          selected={false}
          onSelect={() => onOpenPublish?.(entry)}
          onOpen={() => onOpenPublish?.(entry)}
          label={`${entry.repositoryFullName}の公開`}
        />
      ))}
      {pullRequests.map((pullRequest) => (
        <Row
          key={pullRequest.id}
          chip="PR"
          chipClassName="border-violet-500/50 text-violet-700 dark:text-violet-400"
          repositoryFullName={pullRequest.repositoryFullName}
          time={now === null ? null : formatRelativeDate(pullRequest.updatedAt, now)}
          title={`#${pullRequest.number} ${pullRequest.title}`}
          sub={
            pullRequest.linkedIssueNumber === null
              ? null
              : `Issue #${pullRequest.linkedIssueNumber} に対応`
          }
          todo={describePullRequestTodo(pullRequest)}
          selected={selectedPullRequestId === pullRequest.id}
          onSelect={() => onSelectPullRequest?.(pullRequest)}
          onOpen={() => onOpenPullRequest?.(pullRequest)}
          label={`#${pullRequest.number} ${pullRequest.title}`}
        />
      ))}
      {checklists.map((checklist) => {
        const releaseLabel = checklist.version ? `v${checklist.version}` : checklist.branch;
        const autoSuffix =
          checklist.autoPassedCount > 0 ? `（自動確認済み ${checklist.autoPassedCount}件）` : "";
        return (
          <Row
            key={checklist.publicationId}
            chip="公開後の確認"
            chipClassName="border-sky-500/50 text-sky-700 dark:text-sky-400"
            repositoryFullName={checklist.repositoryFullName}
            time={
              now === null || !checklist.finishedAt
                ? null
                : formatRelativeDate(checklist.finishedAt, now)
            }
            title={`${releaseLabel} 公開後の確認（${checklist.branch}）`}
            sub={`未確認 ${checklist.pendingCount} / ${checklist.totalCount}件${autoSuffix}`}
            todo={{ text: "残りの確認項目を確かめる", button: "確認を開く" }}
            selected={selectedChecklistId === checklist.publicationId}
            onSelect={() => onSelectChecklist?.(checklist)}
            onOpen={() => onSelectChecklist?.(checklist)}
            label={`${checklist.repositoryFullName} ${releaseLabel} 公開後の確認`}
          />
        );
      })}
    </div>
  );
}
