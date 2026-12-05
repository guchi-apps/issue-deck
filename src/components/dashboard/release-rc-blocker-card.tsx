"use client";

import { ExternalLink, Loader2 } from "lucide-react";
import { useState, type ReactNode } from "react";

import { InternalResumeControls, rcBlockerOf, ReleaseFixInternalReview, ReleaseFixStartButton, useReleaseFixOverview, type ReleaseFixOverviewState } from "@/components/dashboard/release-fix-panel";
import { useReleaseReadOnly } from "@/components/dashboard/release-read-only";
import { Button } from "@/components/ui/button";
import { useReleaseChanges } from "@/hooks/use-release-changes";
import { useReleaseVerification } from "@/hooks/use-release-verification";
import type { RcBlocker, RcBlockerAction } from "@/lib/release-rc-blocker";

const PRIMARY_CLASS = "h-auto min-h-11 max-w-full whitespace-normal py-1.5 text-left";

/**
 * 画面の最上部に出す「止まっている理由・次の操作・ほかの解除方法」（#5864）。
 * 案内する操作は、すべてこのカード（指摘の判断だけは下の全体レビュー欄への移動）に置く
 */
export function ReleaseRcBlockerCard({
  state,
  blocker,
  findingsHref = "#release-candidate-verification",
  footer,
}: {
  state: ReleaseFixOverviewState;
  blocker: RcBlocker;
  findingsHref?: string;
  /** 「状態を取り直す」など、工程の枠が持っていた操作 */
  footer?: ReactNode;
}) {
  const readOnly = useReleaseReadOnly();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const { repositoryFullName, current } = state;
  const [showInternal, setShowInternal] = useState(false);
  const blockedSeries = state.list?.find((s) => s.id === blocker.seriesId) ?? null;

  const stop = async () => {
    if (!window.confirm(`修正Issue #${blocker.issueNumber} の修正系列を止めますか？この修正は候補へ取り込まなくなります（Issue・PRは残ります）。`)) return;
    setBusy(true);
    setMessage(null);
    const [owner, repo] = repositoryFullName.split("/");
    try {
      const res = await fetch("/api/repositories/release/fix-series", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "stop_series", owner, repo, seriesId: blocker.seriesId }),
      });
      const body: { message?: string } | null = await res.json().catch(() => null);
      if (!res.ok) setMessage(body?.message ?? `止められませんでした (${res.status})`);
      else {
        setMessage("修正系列を止めました。候補の状態を取り直すと反映されます");
        state.reload();
      }
    } catch {
      setMessage("通信に失敗しました");
    } finally {
      setBusy(false);
    }
  };

  const link = (href: string, label: string, external: boolean) => (
    <a
      href={href}
      {...(external ? { target: "_blank", rel: "noreferrer" } : {})}
      className="inline-flex min-h-9 items-center gap-1 text-[13px] text-primary underline"
    >
      {label}
      {external && <ExternalLink aria-hidden className="size-3" />}
    </a>
  );

  const control = (action: RcBlockerAction, primary: boolean): ReactNode => {
    switch (action.kind) {
      case "view_progress":
        return link(
          `https://github.com/${repositoryFullName}/${blocker.fixPrNumber ? `pull/${blocker.fixPrNumber}` : `issues/${blocker.issueNumber}`}`,
          action.label,
          true,
        );
      case "accept_findings":
        return link(findingsHref, action.label, false);
      case "accept_internal":
        // 下の内部確認の欄はスマホのシートに無いので、カードの中に開く
        return blockedSeries ? (
          <>
            <Button type="button" size="sm" variant="outline" aria-expanded={showInternal} onClick={() => setShowInternal((v) => !v)}>
              {action.label}
            </Button>
            {showInternal && (
              <div className="w-full min-w-0">
                <ReleaseFixInternalReview current={blockedSeries} repositoryFullName={repositoryFullName} onChanged={state.reload} hideResume />
              </div>
            )}
          </>
        ) : null;
      case "resume_internal":
        return current?.internal ? (
          <InternalResumeControls repositoryFullName={repositoryFullName} issueNumber={blocker.issueNumber} internal={current.internal} onChanged={state.reload} />
        ) : null;
      case "start_fix":
        return current ? <ReleaseFixStartButton repositoryFullName={repositoryFullName} seriesId={blocker.seriesId} startState={current.startState} /> : null;
      case "accept_extra":
      case "stop_series":
        return (
          <Button
            type="button"
            size="sm"
            variant={primary ? "default" : "outline"}
            className={primary ? PRIMARY_CLASS : "h-auto max-w-full whitespace-normal py-1.5 text-left"}
            disabled={busy}
            onClick={() => void (action.kind === "stop_series" ? stop() : state.acceptExtra(blocker.seriesId))}
          >
            {busy && action.kind === "stop_series" && <Loader2 className="animate-spin" aria-hidden />}
            {action.label}
          </Button>
        );
    }
  };

  return (
    <div className="flex min-w-0 flex-col gap-2 rounded-md border-2 border-amber-500/60 px-2.5 py-2 text-xs" data-testid="release-rc-blocker">
      <div className="flex min-w-0 flex-col gap-0.5">
        <p className="text-muted-foreground">止まっている理由</p>
        <p className="break-words text-sm font-semibold" data-testid="release-rc-blocker-reason">
          {blocker.reason}
        </p>
      </div>
      {!readOnly && (
        <div className="flex min-w-0 flex-col items-start gap-1" data-testid="release-rc-blocker-primary">
          <p className="text-muted-foreground">{blocker.needsUser ? "次の操作" : "操作は不要です。自動で進みます"}</p>
          {control(blocker.primary, true)}
          <p className="break-words text-muted-foreground">{blocker.primary.effect}</p>
        </div>
      )}
      {!readOnly && blocker.others.length > 0 && (
        <details data-testid="release-rc-blocker-others">
          <summary className="cursor-pointer text-muted-foreground hover:text-foreground">ほかの解除方法（{blocker.others.length}）</summary>
          <ul className="mt-1.5 flex flex-col gap-2">
            {blocker.others.map((action) => (
              <li key={action.kind} className="flex min-w-0 flex-col items-start gap-0.5">
                {control(action, false)}
                <span className="break-words text-muted-foreground">{action.effect}</span>
              </li>
            ))}
          </ul>
        </details>
      )}
      {message && (
        <p role="status" className="break-words">
          {message}
        </p>
      )}
      {blocker.detail && (
        <details>
          <summary className="cursor-pointer text-muted-foreground hover:text-foreground">記録されている理由</summary>
          <p className="mt-1 whitespace-pre-wrap break-words text-muted-foreground">{blocker.detail}</p>
        </details>
      )}
      {footer && <div className="flex min-w-0 flex-wrap items-center gap-2">{footer}</div>}
    </div>
  );
}

/** 状態を自分で取得する版（スマホのリリースシート）。止まっていなければ`fallback`を出す */
export function ConnectedReleaseRcBlocker({
  repositoryFullName,
  pullRequestNumber,
  headRef,
  phase,
  findingsHref,
  fallback,
}: {
  repositoryFullName: string;
  pullRequestNumber: number;
  headRef: string;
  phase: string;
  findingsHref: string;
  fallback: ReactNode;
}) {
  const changes = useReleaseChanges(repositoryFullName, true, pullRequestNumber, 0, false);
  const { verification, error } = useReleaseVerification(repositoryFullName, pullRequestNumber, true, 0);
  const state = useReleaseFixOverview({ repositoryFullName, pullRequestNumber, headRef, verification, verificationError: error, changes });
  const blocker = rcBlockerOf(state, phase, verification);
  return blocker ? <ReleaseRcBlockerCard state={state} blocker={blocker} findingsHref={findingsHref} /> : <>{fallback}</>;
}
