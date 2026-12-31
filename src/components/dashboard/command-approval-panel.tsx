"use client";

import { useState } from "react";
import { CircleCheck, Loader2, ShieldAlert } from "lucide-react";

import { CommandDisclosure, CommandPlanPanel } from "@/components/dashboard/command-plan-panel";
import { FlowActions } from "@/components/dashboard/check-flow/flow-actions";
import { Button } from "@/components/ui/button";
import { formatRemaining, useRemainingMs } from "@/components/dashboard/use-remaining-ms";
import type { DispatchStateHandle } from "@/hooks/use-dispatch-state";
import {
  commandApprovalTargetLabel,
  revealHiddenCharacters,
  type CommandApprovalDecision,
  type CommandApprovalView,
} from "@/lib/dispatch/command-approval";
import { formatDispatchHostName } from "@/lib/dispatch/host-label";
import { formatTimeOfDay } from "@/lib/format-date-time";

/**
 * 手作業セッションが実行しようとしているコマンドの承認（#6678）。
 *
 * 許可で通るのは**表示しているこの1件だけ**。同じコマンドでも次の実行はもう一度聞く。
 * 何をするかの文章（AIの説明）を主にし、コマンドは畳む（#6760）。文章はAIが書いたものなので、
 * IssueDeckが判定した影響は必ず開いたまま並べ、説明が無いときはコマンドを開いて出す。
 *
 * これから行う操作の一覧（#6760）は`CommandPlanPanel`が出す。
 *
 * 呼び出し側は`key`に依頼のidを渡す（押した結果を次の依頼へ持ち越さないため）。
 */
export function CommandApprovalPanel(props: CommandApprovalPanelProps) {
  return props.approval.planItems.length > 0 ? <CommandPlanPanel {...props} /> : <SingleCommandPanel {...props} />;
}

export type CommandApprovalPanelProps = {
  approval: CommandApprovalView;
  /** このIssueで待っている依頼の数（この1件を含む） */
  waitingCount: number;
  dispatch: Pick<DispatchStateHandle, "decideCommandApproval">;
  /** 最後の1件に答えたとき、手元のIssueから確認待ちの表示を外す */
  onCheckUserResolved?: () => void;
};

function SingleCommandPanel({ approval, waitingCount, dispatch, onCheckUserResolved }: CommandApprovalPanelProps) {
  const [sending, setSending] = useState<CommandApprovalDecision | null>(null);
  const [decided, setDecided] = useState<CommandApprovalDecision | null>(null);
  const [error, setError] = useState<string | null>(null);
  const remainingMs = useRemainingMs(approval.expiresAt);

  async function decide(decision: CommandApprovalDecision) {
    if (sending) return;
    setSending(decision);
    setError(null);
    const result = await dispatch.decideCommandApproval({ id: approval.id, decision });
    setSending(null);
    if (!result.ok) {
      setError(result.message);
      return;
    }
    setDecided(decision);
    if (waitingCount <= 1) onCheckUserResolved?.();
  }

  const { previous } = approval;
  const repeated = previous?.command === approval.command && previous.toolName === approval.toolName;

  if (decided) {
    return (
      <p role="status" className="rounded-md border bg-muted/30 p-3 text-sm">
        {decided === "approve"
          ? "許可しました。セッションがこの操作を実行して続けます。"
          : "却下しました。この操作は実行されません。"}
      </p>
    );
  }

  return (
    <section
      aria-label="コマンドの承認"
      className="flex flex-col gap-2.5 rounded-md border border-amber-500/50 bg-amber-500/5 p-3"
    >
      {previous && (
        <div className="flex flex-col gap-1 rounded-md border bg-muted/40 p-2 text-xs">
          <p className="flex items-start gap-1.5">
            <CircleCheck className="mt-0.5 size-3.5 shrink-0 text-emerald-700 dark:text-emerald-400" aria-hidden />
            <span>
              直前の操作は{formatTimeOfDay(previous.decidedAt)}に許可済みです（
              {previous.delivered ? "実行へ進みました" : "セッションの受け取り待ちです"}）
            </span>
          </p>
          <p className="line-clamp-2 font-mono break-all whitespace-pre-wrap text-muted-foreground">
            {revealHiddenCharacters(previous.command)}
          </p>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <h3 className="flex items-center gap-1.5 text-sm font-semibold">
          <ShieldAlert className="size-4 shrink-0 text-amber-700 dark:text-amber-400" aria-hidden />
          {!previous
            ? "この操作を実行してよいですか"
            : repeated
              ? "同じ操作をもう一度実行してよいですか"
              : "次の別の操作を実行してよいですか"}
        </h3>
        {waitingCount > 1 && (
          <span className="text-xs text-muted-foreground">ほかに{waitingCount - 1}件待っています</span>
        )}
        <span className="ml-auto text-xs tabular-nums text-muted-foreground">
          {formatRemaining(remainingMs)}
        </span>
      </div>

      {approval.description && (
        <p className="text-sm break-words whitespace-pre-wrap">{revealHiddenCharacters(approval.description)}</p>
      )}

      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
        <dt className="text-muted-foreground">実行先</dt>
        <dd className="min-w-0 break-all">
          {commandApprovalTargetLabel(approval.target)}
          {approval.hostName && `（${formatDispatchHostName(approval.hostName)}から）`}
        </dd>
        {approval.cwd && (
          <>
            <dt className="text-muted-foreground">場所</dt>
            <dd className="min-w-0 font-mono break-all">{revealHiddenCharacters(approval.cwd)}</dd>
          </>
        )}
        <dt className="text-muted-foreground">影響</dt>
        <dd className="min-w-0">
          <ul className="flex flex-col gap-0.5">
            {approval.impact.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </dd>
      </dl>

      <CommandDisclosure command={approval.command} defaultOpen={!approval.description} />

      <FlowActions>
<div className="flex flex-wrap gap-2">
        <Button className="min-h-11 flex-1" disabled={sending !== null} onClick={() => void decide("approve")}>
          {sending === "approve" && <Loader2 className="animate-spin" />}
          許可して実行
        </Button>
        <Button
          variant="outline"
          className="min-h-11"
          disabled={sending !== null}
          onClick={() => void decide("reject")}
        >
          {sending === "reject" && <Loader2 className="animate-spin" />}
          却下
        </Button>
      </div>
</FlowActions>
      <p className="text-[11px] text-muted-foreground">許可されるのは、この1回だけです。</p>
      {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
    </section>
  );
}
