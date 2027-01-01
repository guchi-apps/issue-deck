"use client";

import { useState } from "react";
import { Check, ChevronLeft, CircleAlert, ExternalLink, Loader2, RotateCcw } from "lucide-react";

import { ReferenceText } from "@/components/dashboard/publish/publish-reference-text";
import { Button } from "@/components/ui/button";
import type { PostReleaseChecklistActions } from "@/hooks/use-post-release-checklists";
import { formatMonthDayTime } from "@/lib/format-date-time";
import type {
  PostReleaseCheckItemView,
  PostReleaseChecklistSummary,
} from "@/lib/publish-flow/post-release-check";
import { cn } from "@/lib/utils";

function defaultIssueTitle(checklist: PostReleaseChecklistSummary, item: PostReleaseCheckItemView): string {
  const releaseLabel = checklist.version ? `v${checklist.version}` : checklist.branch;
  return `${releaseLabel} 公開後の確認で要対応: ${item.title}`.slice(0, 200);
}

function StatusChip({ item }: { item: PostReleaseCheckItemView }) {
  if (item.status === "issue_created") {
    return (
      <span className="inline-flex shrink-0 items-center gap-1 rounded border border-sky-500/50 bg-sky-50 px-1.5 py-0.5 text-[10.5px] font-bold text-sky-700 dark:bg-sky-950/40 dark:text-sky-300">
        Issue起案済み
      </span>
    );
  }
  if (item.status === "passed") {
    return (
      <span className="inline-flex shrink-0 items-center gap-1 rounded border border-emerald-500/50 bg-emerald-50 px-1.5 py-0.5 text-[10.5px] font-bold text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300">
        <Check className="size-3" aria-hidden />
        {item.checkedBy === "auto" ? "自動確認済み" : "確認済み"}
      </span>
    );
  }
  return (
    <span className="inline-flex shrink-0 items-center gap-1 rounded border border-amber-500/50 bg-amber-50 px-1.5 py-0.5 text-[10.5px] font-bold text-amber-700 dark:bg-amber-950/40 dark:text-amber-300">
      <CircleAlert className="size-3" aria-hidden />
      未確認
    </span>
  );
}

function CheckItemCard({
  checklist,
  item,
  actions,
}: {
  checklist: PostReleaseChecklistSummary;
  item: PostReleaseCheckItemView;
  actions?: PostReleaseChecklistActions;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [issueFormOpen, setIssueFormOpen] = useState(false);
  const [issueTitle, setIssueTitle] = useState(() => defaultIssueTitle(checklist, item));
  const [issueNote, setIssueNote] = useState("");

  async function handleStatus(next: "passed" | "pending") {
    if (!actions || busy) return;
    setBusy(true);
    setError(null);
    const result = await actions.markStatus(item.id, next);
    setBusy(false);
    if (!result.ok) setError(result.message);
  }

  async function handleCreateIssue() {
    if (!actions || busy) return;
    setBusy(true);
    setError(null);
    const result = await actions.createIssue(item.id, {
      title: issueTitle.trim() || undefined,
      note: issueNote.trim() || undefined,
    });
    setBusy(false);
    if (!result.ok) {
      setError(result.message);
      return;
    }
    setIssueFormOpen(false);
    setIssueNote("");
  }

  return (
    <li
      data-testid={`post-release-check-item-${item.itemKey}`}
      className={cn(
        "flex flex-col gap-2 rounded-md border p-3",
        item.status === "pending" ? "border-amber-500/50 bg-card" : "bg-muted/30",
      )}
    >
      <div className="flex flex-wrap items-center gap-2">
        <StatusChip item={item} />
        <p className="min-w-0 flex-1 text-sm font-semibold break-words">{item.title}</p>
        {item.resolvedAt && (
          <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">
            {item.checkedBy === "auto" ? "自動 " : ""}
            {formatMonthDayTime(item.resolvedAt)}
          </span>
        )}
      </div>

      <div className="text-xs leading-relaxed whitespace-pre-wrap break-words text-muted-foreground">
        <ReferenceText text={item.detail} repositoryFullName={checklist.repositoryFullName} />
      </div>

      {item.evidence && (
        <div
          className={cn(
            "rounded border px-2.5 py-1.5 text-xs leading-relaxed break-words",
            item.status === "passed" && item.checkedBy === "auto"
              ? "border-emerald-500/30 bg-emerald-50/70 text-emerald-900 dark:bg-emerald-950/30 dark:text-emerald-200"
              : "bg-muted/60 text-foreground/90",
          )}
        >
          <span className="font-semibold">
            {item.status === "passed" && item.checkedBy === "auto" ? "自動確認の根拠: " : "根拠・メモ: "}
          </span>
          <ReferenceText text={item.evidence} repositoryFullName={checklist.repositoryFullName} />
        </div>
      )}

      {item.autoCheckNote && item.status === "pending" && (
        <div className="rounded border border-sky-500/30 bg-sky-50/60 px-2.5 py-1.5 text-xs leading-relaxed break-words text-sky-900 dark:bg-sky-950/30 dark:text-sky-200">
          <span className="font-semibold">自動確認の結果: </span>
          {item.autoCheckNote}
        </div>
      )}

      {item.status === "issue_created" && item.linkedIssueNumber !== null && (
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <a
            href={
              item.linkedIssueUrl ??
              `https://github.com/${checklist.repositoryFullName}/issues/${item.linkedIssueNumber}`
            }
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 rounded border border-sky-500/40 bg-background px-2 py-1 font-semibold text-sky-700 hover:bg-sky-50 dark:text-sky-300 dark:hover:bg-sky-950/40"
          >
            起案先を開く: #{item.linkedIssueNumber}
            <ExternalLink className="size-3" aria-hidden />
          </a>
          <span className="text-muted-foreground">以後の作業はこのIssueで追跡します</span>
        </div>
      )}

      {error && <p className="text-xs font-medium text-destructive">{error}</p>}

      {actions && item.status === "pending" && !issueFormOpen && (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            disabled={busy}
            className="bg-amber-600 text-white hover:bg-amber-700"
            onClick={() => void handleStatus("passed")}
          >
            {busy ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : <Check className="size-3.5" aria-hidden />}
            確認済みにする
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => {
              setIssueTitle(defaultIssueTitle(checklist, item));
              setIssueFormOpen(true);
            }}
          >
            不具合・追加作業をIssue起案
          </Button>
        </div>
      )}

      {actions && item.status === "pending" && issueFormOpen && (
        <div className="flex flex-col gap-2 rounded-md border bg-muted/40 p-2.5 text-xs">
          <label className="flex flex-col gap-1">
            <span className="font-semibold text-muted-foreground">起案タイトル（対象リリースを引き継ぎ）</span>
            <input
              type="text"
              value={issueTitle}
              onChange={(event) => setIssueTitle(event.target.value)}
              maxLength={200}
              className="w-full rounded-md border bg-background px-2.5 py-1.5 text-base sm:text-xs"
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="font-semibold text-muted-foreground">見つかった不具合・追加作業のメモ（任意）</span>
            <textarea
              rows={3}
              value={issueNote}
              onChange={(event) => setIssueNote(event.target.value)}
              maxLength={4000}
              placeholder="確認内容と根拠は自動で本文に引き継がれます"
              className="w-full rounded-md border bg-background px-2.5 py-1.5 text-base sm:text-xs"
            />
          </label>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              disabled={busy}
              className="bg-amber-600 text-white hover:bg-amber-700"
              onClick={() => void handleCreateIssue()}
            >
              {busy && <Loader2 className="size-3.5 animate-spin" aria-hidden />}
              Issueを起案して項目へ紐付ける
            </Button>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => setIssueFormOpen(false)}>
              キャンセル
            </Button>
          </div>
        </div>
      )}

      {actions && item.status === "passed" && (
        <div className="flex items-center">
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleStatus("pending")}
            className="inline-flex items-center gap-1 text-[11px] text-muted-foreground underline underline-offset-2 hover:text-foreground disabled:opacity-50"
          >
            <RotateCcw className="size-3" aria-hidden />
            未確認に戻す
          </button>
        </div>
      )}
    </li>
  );
}

/**
 * 公開後の確認チェックリスト詳細（#6815）。
 * PCの右カラム・スマホの詳細画面・リリース履歴の展開領域で同じ部品を使う。
 */
export function PostReleaseChecklistPanel({
  checklist,
  actions,
  onBack,
  compact = false,
  className,
}: {
  checklist: PostReleaseChecklistSummary;
  actions?: PostReleaseChecklistActions;
  onBack?: () => void;
  compact?: boolean;
  className?: string;
}) {
  const releaseLabel = checklist.version ? `v${checklist.version}` : checklist.branch;
  const doneCount = checklist.totalCount - checklist.pendingCount;
  const greenPct = checklist.totalCount > 0 ? ((checklist.autoPassedCount + checklist.manualPassedCount) / checklist.totalCount) * 100 : 0;
  const skyPct = checklist.totalCount > 0 ? (checklist.issueCreatedCount / checklist.totalCount) * 100 : 0;

  return (
    <div
      data-testid="post-release-checklist-panel"
      className={cn("flex min-w-0 flex-col", compact ? "gap-2" : "h-full overflow-hidden", className)}
    >
      {!compact && (
        <div className="shrink-0 border-b px-4 py-3">
          <div className="flex items-center gap-2">
            {onBack && (
              <Button variant="ghost" size="icon" aria-label="戻る" onClick={onBack} className="-ml-2">
                <ChevronLeft />
              </Button>
            )}
            <div className="min-w-0 flex-1">
              <h2 className="truncate text-base font-bold">{releaseLabel} 公開後の確認</h2>
              <p className="flex flex-wrap gap-x-2 text-xs text-muted-foreground">
                <span>{checklist.repositoryFullName}</span>
                <span>
                  {checklist.branch}
                  {checklist.pullRequestNumber !== null ? `（PR #${checklist.pullRequestNumber}）` : ""}
                </span>
                {checklist.finishedAt && <span>本番反映: {formatMonthDayTime(checklist.finishedAt)}</span>}
              </p>
            </div>
          </div>
        </div>
      )}

      <div
        className={cn(
          "flex flex-wrap items-center gap-2 text-xs",
          compact ? "rounded-md border bg-muted/40 px-2.5 py-1.5" : "shrink-0 border-b bg-muted/30 px-4 py-2",
        )}
      >
        {checklist.pendingCount > 0 ? (
          <span className="rounded border border-amber-500/50 bg-amber-50 px-1.5 py-0.5 font-bold text-amber-700 dark:bg-amber-950/40 dark:text-amber-300">
            未確認 {checklist.pendingCount}件
          </span>
        ) : (
          <span className="rounded border border-emerald-500/50 bg-emerald-50 px-1.5 py-0.5 font-bold text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300">
            すべて対応済み（{doneCount}/{checklist.totalCount}）
          </span>
        )}
        {checklist.autoPassedCount > 0 && (
          <span className="rounded border border-emerald-500/40 bg-emerald-50/70 px-1.5 py-0.5 font-medium text-emerald-700 dark:bg-emerald-950/30 dark:text-emerald-300">
            自動確認 {checklist.autoPassedCount}件
          </span>
        )}
        {checklist.manualPassedCount > 0 && (
          <span className="rounded border border-emerald-500/40 bg-emerald-50/70 px-1.5 py-0.5 font-medium text-emerald-700 dark:bg-emerald-950/30 dark:text-emerald-300">
            手動確認 {checklist.manualPassedCount}件
          </span>
        )}
        {checklist.issueCreatedCount > 0 && (
          <span className="rounded border border-sky-500/40 bg-sky-50/70 px-1.5 py-0.5 font-medium text-sky-700 dark:bg-sky-950/30 dark:text-sky-300">
            Issue起案 {checklist.issueCreatedCount}件
          </span>
        )}
        <div
          className="flex h-1.5 min-w-20 flex-1 overflow-hidden rounded-full bg-muted"
          aria-label={`進捗 ${doneCount}/${checklist.totalCount}`}
        >
          {greenPct > 0 && <div className="h-full bg-emerald-500" style={{ width: `${greenPct}%` }} />}
          {skyPct > 0 && <div className="h-full bg-sky-500" style={{ width: `${skyPct}%` }} />}
        </div>
        {checklist.pendingCount > 0 && !compact && (
          <span className="text-[11px] text-muted-foreground">すべて対応すると作業待ちから消えます</span>
        )}
      </div>

      <div className={cn(compact ? "" : "min-h-0 flex-1 overflow-y-auto px-4 py-3 pb-(--mobile-nav-space) md:pb-3")}>
        <ul aria-label="公開後の確認項目" className="flex flex-col gap-2.5">
          {checklist.items.map((item) => (
            <CheckItemCard key={item.id} checklist={checklist} item={item} actions={actions} />
          ))}
        </ul>
      </div>
    </div>
  );
}
