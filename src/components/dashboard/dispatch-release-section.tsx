"use client";

import { DispatchMetaLine } from "@/components/dashboard/dispatch-meta-line";
import { ModelDot } from "@/components/dashboard/model-dot";
import { formatDispatchHostName } from "@/lib/dispatch/host-label";
import {
  describeOffHostRelease,
  selectOffHostReleases,
  type ActiveReleaseView,
  type ReleaseJobRow,
} from "@/lib/dispatch/release-activity-rows";
import { formatRelativeDate } from "@/lib/format-relative-date";
import { cn } from "@/lib/utils";

/**
 * ホストの枠の下に出す「ホスト以外の本番リリース」（#5934）。どのホストのジョブでも伝わらない
 * もの（GitHub Actionsで進行中・あなたの番など）と、枠の無いホスト宛てのジョブを1件2行で出す。
 * **表示だけで操作は持たない**（工程・点検結果・公開PRはリリースの画面が持つ）。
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
  const offHost = selectOffHostReleases(releases, rows);
  if (offHost.length === 0 && orphanRows.length === 0) return null;

  return (
    <div className="mt-2 rounded-md border p-2">
      <p className="mb-1 text-[11px] text-muted-foreground">
        ホスト以外の本番公開 {offHost.length + orphanRows.length}
      </p>
      <ul className="flex flex-col gap-1">
        {offHost.map((release) => (
          <OffHostReleaseItem key={release.id} release={release} />
        ))}
        {orphanRows.map((row) => (
          <ReleaseJobRowItem key={row.jobId} row={row} showHost />
        ))}
      </ul>
    </div>
  );
}

function OffHostReleaseItem({ release }: { release: ActiveReleaseView }) {
  const { title, detail } = describeOffHostRelease(release);
  const waiting = release.status !== "running";

  return (
    <li className="flex items-start gap-1.5 text-xs">
      <span
        aria-hidden
        className={cn(
          "mt-1 size-2 shrink-0 rounded-full",
          waiting ? "bg-amber-500" : "border-[1.5px] border-muted-foreground",
        )}
      />
      <span className="min-w-0 flex-1">
        <span className="block break-words">{title}</span>
        <span
          className={cn(
            "line-clamp-2 break-words",
            waiting ? "text-amber-700 dark:text-amber-400" : "text-muted-foreground",
          )}
        >
          {detail}
        </span>
      </span>
    </li>
  );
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

/** ホストカード内の2行（#5830・#5934）。`showHost`はカードの外に出すとき */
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
        {/* 件名が長くても、何をしているかは切らない */}
        <span className="flex gap-2">
          <span className="truncate">{row.title}</span>
          <span className="shrink-0">
            {row.stage}
            {row.queued ? "の起動待ち" : "中"}
          </span>
        </span>
        <DispatchMetaLine className="text-muted-foreground" time={formatRelativeDate(row.since)}>
          {showHost && `${formatDispatchHostName(row.host)}　`}
          <span className="text-foreground">{row.assignee}</span>
        </DispatchMetaLine>
      </span>
    </li>
  );
}
