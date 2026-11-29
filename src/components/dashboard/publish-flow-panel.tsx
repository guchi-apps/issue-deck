"use client";

import { Check, Rocket, X } from "lucide-react";

import { PublishQuestionForm } from "@/components/dashboard/publish-question-form";
import { Button } from "@/components/ui/button";
import type { PublishFlow } from "@/hooks/use-publish-flow";
import { formatMonthDayTime } from "@/lib/format-date-time";
import { PUBLISH_CHECK_LABELS, PUBLISH_STEP_LABELS, type PublicationView } from "@/lib/publish-flow/types";
import { cn } from "@/lib/utils";

const STATUS_LABEL = { running: "進行中", your_turn: "あなたの番", done: "完了", cancelled: "中止" } as const;
const CHECK_STATE_LABEL = { passed: "合格", waiting: "実行中", failed: "失敗" } as const;

function Steps({ publication }: { publication: PublicationView }) {
  const current = PUBLISH_STEP_LABELS.findIndex((s) => s.key === publication.step);
  return (
    <ol className="flex min-w-0 flex-wrap items-center gap-1" aria-label="公開の工程">
      {PUBLISH_STEP_LABELS.map((step, index) => {
        const done = publication.status === "done" || index < current;
        const now = publication.status !== "done" && index === current;
        // 自動修正は直すものがあるときだけ通る。1度も直していなければ薄く出す
        const skipped = step.key === "fix" && !now && publication.fix.rounds === 0 && publication.fix.costUsd === 0;
        return (
          <li
            key={step.key}
            aria-current={now ? "step" : undefined}
            className={cn(
              "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px]",
              now && "border-primary bg-primary/10 font-semibold text-primary",
              skipped && "border-dashed text-muted-foreground/60",
              !now && !skipped && !done && "text-muted-foreground",
            )}
          >
            {done && !skipped && <Check className="size-3" aria-hidden />}
            {step.label}
          </li>
        );
      })}
    </ol>
  );
}

/**
 * 新方式の公開フロー（#5713）の最小の画面。公開前は「公開する」、進行中は5工程と中止、
 * 「あなたの番」は理由を出す。ブランチ画面とスマホのリリースシートが共用する
 */
export function PublishFlowPanel({ flow, className }: { flow: PublishFlow; className?: string }) {
  const view = flow.view;
  if (!view?.available) return null;
  const publication = view.publication;
  const active = publication?.status === "running" || publication?.status === "your_turn";

  if (!view.enabled) {
    return (
      <div className={cn("flex flex-wrap items-center gap-2 text-xs text-muted-foreground", className)}>
        <Button variant="ghost" size="sm" className="h-7 text-xs" disabled={flow.busy} onClick={() => {
          if (window.confirm("このリポジトリのリリースを新方式（「公開する」の1回で本番反映）へ切り替えますか？旧方式の開始操作は使えなくなります。いつでも戻せます。")) void flow.run("enable");
        }}>
          新方式の公開フローに切り替える
        </Button>
        {flow.error && <p role="alert" className="text-destructive">{flow.error}</p>}
      </div>
    );
  }

  return (
    <section aria-label="公開" className={cn("flex min-w-0 flex-col gap-2 rounded-[10px] border bg-card p-3 text-xs", className)} data-testid="publish-flow-panel">
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1">
        <span className="text-xs font-semibold tracking-wide text-primary">公開</span>
        {publication && (
          <>
            <span className={cn("font-semibold", publication.status === "your_turn" && "text-amber-700 dark:text-amber-400")}>
              {active ? "" : "前回: "}
              {STATUS_LABEL[publication.status]}
            </span>
            {publication.version && <span className="font-semibold">v{publication.version}</span>}
            <span className="text-muted-foreground">
              {publication.branch}
              {publication.pullRequestNumber !== null && `・PR #${publication.pullRequestNumber}`}
            </span>
          </>
        )}
      </div>

      {publication && active && (
        <>
          <Steps publication={publication} />
          {publication.checks.length > 0 && (
            <ul className="flex flex-wrap gap-x-3 gap-y-1">
              {publication.checks.map((c) => (
                <li key={c.kind} className={cn("inline-flex items-center gap-1", c.state === "failed" ? "text-destructive" : "text-muted-foreground")}>
                  {c.state === "passed" && <Check className="size-3" aria-hidden />}
                  {c.state === "failed" && <X className="size-3" aria-hidden />}
                  {PUBLISH_CHECK_LABELS[c.kind]}: {CHECK_STATE_LABEL[c.state]}
                </li>
              ))}
            </ul>
          )}
          {(publication.fix.rounds > 0 || publication.fix.costUsd > 0) && (
            <p className="text-muted-foreground">
              自動修正 {publication.fix.rounds}/{publication.fix.maxRounds}回・費用 ${publication.fix.costUsd.toFixed(2)}／$
              {publication.fix.costLimitUsd}
            </p>
          )}
          {publication.question ? (
            <PublishQuestionForm key={publication.question.id} question={publication.question} flow={flow} />
          ) : publication.reason && (
            <p role="alert" className="whitespace-pre-wrap break-words rounded-md border border-amber-500/50 bg-amber-500/10 px-2.5 py-2">
              {publication.reason}
            </p>
          )}
        </>
      )}

      {publication && publication.tasks.length > 0 && (
        <ul aria-label="起票した作業" className="flex flex-col gap-0.5">
          {publication.tasks.map((task) => (
            <li key={task.issueNumber} className="break-words text-muted-foreground">
              {task.kind === "manual" ? "公開前の手作業" : "公開後の作業"}: #{task.issueNumber} {task.title}
            </li>
          ))}
        </ul>
      )}

      <div className="flex min-w-0 flex-wrap items-center gap-2">
        {!active && (
          <Button size="sm" disabled={flow.busy} onClick={() => {
            if (window.confirm("developの現在の内容を本番へ公開しますか？点検に合格すると、そのまま本番へマージします。")) void flow.run("start");
          }}>
            <Rocket className="size-3.5" aria-hidden />
            公開する
          </Button>
        )}
        {publication?.status === "your_turn" && publication.needsConfirm && (
          <Button size="sm" disabled={flow.busy} onClick={() => void flow.run("confirm")}>
            確認して公開を続ける
          </Button>
        )}
        {active && !publication?.merged && (
          <Button variant="outline" size="sm" className="text-destructive" disabled={flow.busy} onClick={() => {
            if (window.confirm("この公開を中止しますか？PRを閉じてリリースブランチを削除します。本番へは反映しません。")) void flow.run("cancel");
          }}>
            中止
          </Button>
        )}
        {!active && (
          <Button variant="ghost" size="sm" className="ml-auto h-7 text-xs text-muted-foreground" disabled={flow.busy} onClick={() => {
            if (window.confirm("旧方式のリリースへ戻しますか？")) void flow.run("disable");
          }}>
            旧方式へ戻す
          </Button>
        )}
      </div>
      {flow.error && <p role="alert" className="text-destructive">{flow.error}</p>}

      {publication && publication.events.length > 0 && (
        <details>
          <summary className="cursor-pointer text-muted-foreground">詳細</summary>
          <ul className="mt-1 flex flex-col gap-0.5 text-muted-foreground">
            {publication.events.map((event, index) => (
              <li key={index} className="break-words">
                {formatMonthDayTime(event.createdAt)} {event.message}
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}
