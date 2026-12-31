"use client";

import { useState } from "react";
import { Loader2, ShieldAlert } from "lucide-react";

import { FlowActions } from "@/components/dashboard/check-flow/flow-actions";
import type { CommandApprovalPanelProps } from "@/components/dashboard/command-approval-panel";
import { formatRemaining, useRemainingMs } from "@/components/dashboard/use-remaining-ms";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  commandApprovalTargetLabel,
  revealHiddenCharacters,
  type CommandApprovalDecision,
} from "@/lib/dispatch/command-approval";
import { formatDispatchHostName } from "@/lib/dispatch/host-label";

/** コマンドの全文。省略・横スクロールにせず折り返し、見えない文字は読める形に置き換える */
export function CommandDisclosure({ command, defaultOpen = false }: { command: string; defaultOpen?: boolean }) {
  return (
    <details open={defaultOpen} className="text-xs">
      <summary className="flex min-h-8 cursor-pointer items-center text-muted-foreground [&::before]:mr-1.5 [&::before]:content-['▶'] [[open]>&]:before:content-['▼']">
        コマンドを見る
      </summary>
      <pre className="max-h-[60vh] overflow-y-auto rounded-md border bg-background p-3 font-mono text-[13px] leading-relaxed break-all whitespace-pre-wrap">
        {revealHiddenCharacters(command)}
      </pre>
    </details>
  );
}

/** 行う条件と回数。どちらも無ければ`null` */
export function commandPlanItemNote(item: { condition: string | null; maxUses: number }): string | null {
  const parts = [
    item.condition && revealHiddenCharacters(item.condition),
    item.maxUses > 1 && `最大${item.maxUses}回`,
  ].filter(Boolean);
  return parts.length > 0 ? parts.join("・") : null;
}

/**
 * これから行う操作の一覧を、まとめて承認する（#6760）。
 *
 * 文章はAIが書くので、IssueDeckが判定した影響を必ず並べる。承認が効くのは一覧のコマンドと
 * 完全に同じ実行だけで、チェックを外した操作と一覧に無い操作は、行うときに1件ずつ聞く。
 */
export function CommandPlanPanel({ approval, waitingCount, dispatch, onCheckUserResolved }: CommandApprovalPanelProps) {
  const [excluded, setExcluded] = useState<ReadonlySet<string>>(new Set());
  const [sending, setSending] = useState<CommandApprovalDecision | null>(null);
  const [decided, setDecided] = useState<CommandApprovalDecision | null>(null);
  const [error, setError] = useState<string | null>(null);
  const remainingMs = useRemainingMs(approval.expiresAt);
  const items = approval.planItems;
  const chosen = items.filter((item) => !excluded.has(item.id));

  async function decide(decision: CommandApprovalDecision) {
    if (sending) return;
    setSending(decision);
    setError(null);
    const result = await dispatch.decideCommandApproval({
      id: approval.id,
      decision,
      ...(decision === "approve" && { itemIds: chosen.map((item) => item.id) }),
    });
    setSending(null);
    if (!result.ok) {
      setError(result.message);
      return;
    }
    setDecided(decision);
    if (waitingCount <= 1) onCheckUserResolved?.();
  }

  if (decided) {
    return (
      <p role="status" className="rounded-md border bg-muted/30 p-3 text-sm">
        {decided === "approve"
          ? `${chosen.length}件を承認しました。セッションが続きを進めます。`
          : "却下しました。一覧の操作は承認されていません。"}
      </p>
    );
  }

  return (
    <section
      aria-label="操作の一覧の承認"
      className="flex flex-col gap-2.5 rounded-md border border-amber-500/50 bg-amber-500/5 p-3"
    >
      <div className="flex items-start gap-2">
        <h3 className="flex items-start gap-1.5 text-sm font-semibold">
          <ShieldAlert className="mt-0.5 size-4 shrink-0 text-amber-700 dark:text-amber-400" aria-hidden />
          これから行う操作（{items.length}件）をまとめて承認しますか
        </h3>
        <span className="ml-auto text-xs leading-5 tabular-nums text-muted-foreground">
          {formatRemaining(remainingMs)}
        </span>
      </div>
      {waitingCount > 1 && <p className="text-xs text-muted-foreground">ほかに{waitingCount - 1}件待っています</p>}
      <p className="text-sm break-words whitespace-pre-wrap">{revealHiddenCharacters(approval.command)}</p>

      <ul className="flex flex-col gap-2">
        {items.map((item) => {
          const note = commandPlanItemNote(item);
          const inputId = `command-plan-${item.id}`;
          return (
            <li key={item.id} className="flex gap-2.5 rounded-md border bg-card p-2.5">
              <Checkbox
                id={inputId}
                className="mt-0.5 size-5"
                checked={!excluded.has(item.id)}
                disabled={sending !== null}
                onCheckedChange={(checked) =>
                  setExcluded((current) => {
                    const next = new Set(current);
                    if (checked) next.delete(item.id);
                    else next.add(item.id);
                    return next;
                  })
                }
              />
              <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                <label htmlFor={inputId} className="cursor-pointer text-sm break-words">
                  {revealHiddenCharacters(item.title)}
                </label>
                {note && <p className="text-xs break-words text-muted-foreground">{note}</p>}
                <p className="text-xs break-words text-muted-foreground">
                  実行先: {commandApprovalTargetLabel(item.target)}
                  {approval.hostName && `（${formatDispatchHostName(approval.hostName)}から）`}
                </p>
                <p className="text-xs break-words text-amber-800 dark:text-amber-300">影響: {item.impact.join("／")}</p>
                {item.undo && (
                  <p className="text-xs break-words text-muted-foreground">
                    戻し方: {revealHiddenCharacters(item.undo)}
                  </p>
                )}
                <CommandDisclosure command={item.command} />
              </div>
            </li>
          );
        })}
      </ul>

      <FlowActions>
        <div className="flex flex-wrap gap-2">
          <Button
            className="min-h-11 flex-1"
            disabled={sending !== null || chosen.length === 0}
            onClick={() => void decide("approve")}
          >
            {sending === "approve" && <Loader2 className="animate-spin" />}
            {chosen.length}件を承認して進める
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
      <p className="text-[11px] text-muted-foreground">
        承認は3時間有効です。チェックを外した操作と、一覧に無い操作は、行うときに改めて確認します。
      </p>
      {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
    </section>
  );
}
