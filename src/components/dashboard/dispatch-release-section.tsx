"use client";

import { ModelDot } from "@/components/dashboard/model-dot";
import { formatDispatchHostName } from "@/lib/dispatch/host-label";
import {
  describeReleaseActionsStage,
  releaseStepStates,
  selectRowsForRelease,
  type ActiveReleaseView,
  type ReleaseJobRow,
} from "@/lib/dispatch/release-activity-rows";
import { formatRelativeDate } from "@/lib/format-relative-date";
import { cn } from "@/lib/utils";

const STEP_CLASS = {
  done: "border-emerald-500 text-muted-foreground",
  current: "border-sky-500 font-semibold text-foreground",
  waiting: "border-amber-500 font-semibold text-amber-700 dark:text-amber-400",
  todo: "border-border text-muted-foreground",
} as const;

/**
 * 実行状況の「本番リリース」の節（#5830）。ホストの稼働状況の下に、進行中の公開を
 * リポジトリごとに1枚出す。**表示だけで操作は持たない**（公開の操作はリリースの画面が持つ）。
 * 進行中が無ければ節ごと出さない。
 */
export function DispatchReleaseSection({
  releases,
  rows,
  orphanRows,
}: {
  releases: readonly ActiveReleaseView[];
  rows: readonly ReleaseJobRow[];
  /** 宛先ホストのカードが無いジョブ。取りこぼさないようにここへ出す */
  orphanRows: readonly ReleaseJobRow[];
}) {
  if (releases.length === 0 && orphanRows.length === 0) return null;

  return (
    <div className="mt-3">
      <p className="text-xs font-medium text-muted-foreground">
        本番リリース{releases.length > 0 && ` ${releases.length}`}
      </p>
      <ul className="mt-1 flex flex-col gap-2">
        {releases.map((release) => (
          <ReleaseCard key={release.id} release={release} rows={selectRowsForRelease(release, rows)} />
        ))}
      </ul>
      {orphanRows.length > 0 && (
        <ul className="mt-1 flex flex-col gap-1">
          {orphanRows.map((row) => (
            <ReleaseJobRowItem key={row.jobId} row={row} showHost />
          ))}
        </ul>
      )}
    </div>
  );
}

function ReleaseCard({
  release,
  rows,
}: {
  release: ActiveReleaseView;
  rows: readonly ReleaseJobRow[];
}) {
  const repoName = release.repositoryFullName.split("/")[1] ?? release.repositoryFullName;
  const steps = releaseStepStates(release);
  const actionsStage = describeReleaseActionsStage(release);

  return (
    <li className="rounded-md border p-2 text-xs">
      <div className="flex items-baseline justify-between gap-2">
        <span className="min-w-0 truncate font-semibold">
          {repoName}　{release.label}
        </span>
        <span
          className={cn(
            "shrink-0 rounded-full px-2 text-[11px]",
            release.status === "your_turn"
              ? "bg-amber-500/15 text-amber-700 dark:text-amber-400"
              : "bg-sky-500/15 text-sky-700 dark:text-sky-300",
          )}
        >
          {release.statusLabel}
        </span>
      </div>
      {steps && (
        <ol className="mt-1.5 grid grid-cols-5 gap-1">
          {steps.map((step) => (
            <li
              key={step.label}
              aria-current={step.state === "current" || step.state === "waiting" ? "step" : undefined}
              className={cn(
                "border-t-[3px] pt-0.5 text-center text-[10px] whitespace-nowrap",
                STEP_CLASS[step.state],
              )}
            >
              {step.label}
            </li>
          ))}
        </ol>
      )}
      {release.note && (
        <p className="mt-1 break-words text-amber-700 dark:text-amber-400">{release.note}</p>
      )}
      {rows.map((row) => (
        <div key={row.jobId} className="mt-1 flex items-start gap-1.5">
          <AssigneeDot row={row} />
          <span className="min-w-0 break-words">
            <HostChip name={formatDispatchHostName(row.host)} /> {row.stage}
            {row.queued ? "の起動待ち" : "中"}・{row.assignee}・{formatRelativeDate(row.since)}
          </span>
        </div>
      ))}
      {rows.length === 0 && actionsStage && (
        <div className="mt-1 flex items-start gap-1.5">
          <span aria-hidden className="mt-1 size-2 shrink-0 rounded-full border-[1.5px] border-muted-foreground" />
          <span className="min-w-0">
            <HostChip name="GitHub Actions" /> {actionsStage}・AIなし
          </span>
        </div>
      )}
      {(release.checks.length > 0 || release.pullRequestNumber !== null) && (
        <p className="mt-1 flex flex-wrap gap-x-2 text-[11px] text-muted-foreground">
          {release.checks.length > 0 && <span>{release.checks.join("・")}</span>}
          {release.pullRequestNumber !== null && (
            <a
              href={`https://github.com/${release.repositoryFullName}/pull/${release.pullRequestNumber}`}
              target="_blank"
              rel="noopener noreferrer"
              className="underline underline-offset-2 hover:text-foreground"
            >
              公開PR #{release.pullRequestNumber}
            </a>
          )}
        </p>
      )}
    </li>
  );
}

function HostChip({ name }: { name: string }) {
  return <span className="rounded border bg-muted px-1 text-[11px] whitespace-nowrap">{name}</span>;
}

function AssigneeDot({ row }: { row: ReleaseJobRow }) {
  if (row.agent) return <ModelDot agent={row.agent} model={row.model} className="mt-1" />;
  return (
    <span
      aria-hidden
      className="mt-1 size-2 shrink-0 rounded-full border-[1.5px] border-muted-foreground"
    />
  );
}

/** ホストカード内の1行（#5830）。`showHost`はカードの外に出すとき */
export function ReleaseJobRowItem({
  row,
  showHost = false,
}: {
  row: ReleaseJobRow;
  showHost?: boolean;
}) {
  return (
    <li className="flex items-start gap-1.5 text-xs">
      <AssigneeDot row={row} />
      <span className="min-w-0 flex-1">
        <span className="block truncate">
          {row.title}　{row.stage}
        </span>
        <span className="block break-words text-muted-foreground">
          {showHost && `${formatDispatchHostName(row.host)}・`}
          {row.queued ? "起動待ち" : "実行中"}・<span className="text-foreground">{row.assignee}</span>・
          {formatRelativeDate(row.since)}
        </span>
      </span>
    </li>
  );
}
