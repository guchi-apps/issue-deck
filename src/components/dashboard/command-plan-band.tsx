"use client";

import { useState } from "react";
import { Check, Loader2, Minus } from "lucide-react";

import { CommandDisclosure, commandPlanItemNote } from "@/components/dashboard/command-plan-panel";
import { useRemainingMs } from "@/components/dashboard/use-remaining-ms";
import { Button } from "@/components/ui/button";
import type { DispatchStateHandle } from "@/hooks/use-dispatch-state";
import {
  findCommandApprovalsForIssue,
  revealHiddenCharacters,
  type ActiveCommandPlanView,
} from "@/lib/dispatch/command-approval";
import { formatTimeOfDay } from "@/lib/format-date-time";

type BandDispatch = Pick<DispatchStateHandle, "decideCommandApproval"> &
  Partial<Pick<DispatchStateHandle, "commandPlans">>;

/** まとめて承認した操作（#6760）が、どこまで進んだか。残りの承認はここから取り消せる */
export function CommandPlanBands({
  repositoryFullName,
  issueNumber,
  dispatch,
}: {
  repositoryFullName: string;
  issueNumber: number;
  dispatch: BandDispatch;
}) {
  return findCommandApprovalsForIssue(dispatch.commandPlans ?? [], repositoryFullName, issueNumber).map((plan) => (
    <CommandPlanBand key={plan.id} plan={plan} dispatch={dispatch} />
  ));
}

function formatValidFor(ms: number): string {
  const minutes = Math.ceil(ms / 60_000);
  return minutes >= 60 ? `${Math.floor(minutes / 60)}時間${minutes % 60}分` : `${minutes}分`;
}

function CommandPlanBand({ plan, dispatch }: { plan: ActiveCommandPlanView; dispatch: BandDispatch }) {
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const remainingMs = useRemainingMs(plan.validUntil);
  const started = plan.items.filter((item) => item.uses > 0).length;
  const hasRemaining = plan.items.some((item) => item.uses < item.maxUses);
  if (remainingMs === 0) return null;

  async function revoke() {
    setSending(true);
    setError(null);
    const result = await dispatch.decideCommandApproval({ id: plan.id, decision: "revoke" });
    setSending(false);
    if (!result.ok) setError(result.message);
  }

  return (
    <section
      aria-label="承認済みの操作"
      className="flex flex-col gap-2 rounded-md border border-emerald-600/40 bg-emerald-500/5 p-3"
    >
      <div className="flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <p className="text-sm">
            承認済みの操作 {started} / {plan.items.length} 件を実行へ進めました
          </p>
          {hasRemaining && (
            <p className="text-xs text-muted-foreground">残りの承認は{formatValidFor(remainingMs)}で切れます</p>
          )}
        </div>
        {hasRemaining && (
          <Button variant="outline" className="min-h-11" disabled={sending} onClick={() => void revoke()}>
            {sending && <Loader2 className="animate-spin" />}
            残りを取り消す
          </Button>
        )}
      </div>
      <ul className="flex flex-col divide-y text-xs">
        {plan.items.map((item) => {
          const note = commandPlanItemNote(item);
          const Icon = item.uses > 0 ? Check : Minus;
          return (
            <li key={item.id} className="flex gap-2 py-1.5">
              <Icon
                className="mt-0.5 size-3.5 shrink-0 text-emerald-700 dark:text-emerald-400"
                aria-label={item.uses > 0 ? "実行へ進んだ" : "まだ"}
              />
              <div className="min-w-0 flex-1 break-words">
                {item.lastUsedAt && (
                  <span className="mr-2 tabular-nums text-muted-foreground">{formatTimeOfDay(item.lastUsedAt)}</span>
                )}
                {revealHiddenCharacters(item.title)}
                {note && <span className="text-muted-foreground">（{note}）</span>}
                <CommandDisclosure command={item.command} />
              </div>
            </li>
          );
        })}
      </ul>
      {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
    </section>
  );
}
