"use client";

import { useState } from "react";
import { Check, Circle, Loader2, TriangleAlert, X, type LucideIcon } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useNow } from "@/hooks/use-now";
import { AUTO_PUBLISH_STEPS, describeAutoPublishView, type AutoPublishStepState, type AutoPublishView } from "@/lib/release-autopilot-view";
import type { AutoPublishDetail, AutoPublishDetailState } from "@/lib/release-autopilot-details";
import type { RcFinalizationOverview } from "@/lib/release-finalize-run";
import type { RcCandidateView } from "@/lib/release-rc-run";
import type { ReleaseVerificationSummary } from "@/lib/release-verification-summary";
import { cn } from "@/lib/utils";

export function autoPublishViewOf(
  candidate: RcCandidateView | null,
  verification: ReleaseVerificationSummary | null,
  /** 現在時刻（`useNow`）。全体レビューが進まないことの判定に使う（#5695） */
  nowMs: number | null = null,
  /** 公開準備の記録。未取得はnull（内訳は読み込み中になる） */
  finalization: RcFinalizationOverview | null = null,
  /** 今の工程の内訳へ添える行（#5782） */
  pullRequestDetails: AutoPublishDetail[] = [],
): AutoPublishView | null {
  if (!candidate) return null;
  return describeAutoPublishView({
    phase: candidate.phase,
    autoPublish: candidate.autoPublish,
    publishApproved: candidate.publishApproved === true,
    importing: candidate.revisions.some((revision) => revision.status === "requested"),
    productionStopped: Boolean(candidate.production?.stopReason),
    stalledFix: candidate.stalledFix,
    waiverAvailable: candidate.finalizeContract?.requiresAiReviewWaiver === true,
    productionStopReason: candidate.production?.stopReason ?? null,
    verification,
    nowMs,
    revisions: candidate.revisions,
    candidateCreatedAt: candidate.createdAt,
    finalization,
    pullRequestDetails,
  });
}

const CHIP = {
  running: { text: "自動実行中", className: "border border-purple-500/60 text-purple-700 dark:text-purple-300", frame: "border-purple-500/60" },
  stopped: { text: "停止・あなたの番", className: "bg-amber-500 text-amber-950", frame: "border-amber-500" },
  completed: { text: "公開完了", className: "border border-green-600/60 text-green-700 dark:text-green-400", frame: "border-green-600/60" },
} as const;

const MARK: Record<AutoPublishStepState, { mark: string; className: string }> = {
  done: { mark: "✓", className: "text-green-600 dark:text-green-500" },
  current: { mark: "●", className: "text-purple-600 dark:text-purple-400" },
  failed: { mark: "■", className: "text-destructive" },
  todo: { mark: "○", className: "text-muted-foreground" },
};

const BAR: Record<AutoPublishStepState, string> = {
  done: "bg-green-600 dark:bg-green-500",
  current: "bg-purple-600 dark:bg-purple-500",
  failed: "bg-destructive",
  todo: "bg-muted-foreground/20",
};

/** 候補の記録を読むまでの表示。読み込みの前後で形式が変わらないよう、進捗カードと同じ形にする（#5782） */
export function ReleaseAutoPublishCardSkeleton() {
  return (
    <section aria-label="候補の状態を読み込み中" aria-busy="true" className="flex flex-col gap-3 rounded-[10px] border-[1.5px] bg-card p-3.5 text-sm" data-testid="release-rc-loading">
      <Skeleton className="h-5 w-24 rounded-full" />
      <Skeleton className="h-4 w-3/5" />
      <div className="grid grid-cols-6 gap-[3px]" aria-hidden="true">
        {AUTO_PUBLISH_STEPS.map((label) => (
          <span key={label} className={cn("h-1.5 rounded-sm", BAR.todo)} />
        ))}
      </div>
      <div className="flex flex-col gap-2.5" aria-hidden="true">
        {AUTO_PUBLISH_STEPS.map((label) => (
          <Skeleton key={label} className="h-3.5 w-28" />
        ))}
      </div>
      <p className="flex items-center gap-1.5 text-xs text-muted-foreground" role="status">
        <Loader2 className="size-3.5 shrink-0 animate-spin motion-reduce:animate-none" aria-hidden />
        候補の状態を読み込み中... 確認できるまで本番公開の操作は出しません。
      </p>
    </section>
  );
}

const isStalled = (step: AutoPublishView["steps"][number]) => step.details.some((detail) => detail.state === "stalled");

const DETAIL_ICON: Record<AutoPublishDetailState, { Icon: LucideIcon; className: string }> = {
  done: { Icon: Check, className: "text-green-600 dark:text-green-500" },
  running: { Icon: Loader2, className: "animate-spin motion-reduce:animate-none text-purple-600 dark:text-purple-400" },
  waiting: { Icon: Circle, className: "text-muted-foreground" },
  stalled: { Icon: TriangleAlert, className: "text-amber-600 dark:text-amber-400" },
  warn: { Icon: TriangleAlert, className: "text-amber-600 dark:text-amber-400" },
  failed: { Icon: X, className: "text-destructive" },
};

function DetailList({ details, nested = false }: { details: AutoPublishDetail[]; nested?: boolean }) {
  return (
    <ul className={cn("flex flex-col gap-1.5", nested && "ml-1.5 mt-1 gap-1 border-l pl-3 text-[11px]")}>
      {details.map((detail, i) => {
        const { Icon, className } = DETAIL_ICON[detail.state];
        return (
          <li key={`${detail.label}-${i}`} data-state={detail.state}>
            <div className="flex items-center gap-2">
              <Icon className={cn("size-3.5 shrink-0", className)} aria-hidden />
              <span className="min-w-0 flex-1 break-words">
                {detail.href ? (
                  <a href={detail.href} target="_blank" rel="noreferrer" className="underline-offset-2 hover:underline">{detail.label} ↗</a>
                ) : detail.label}
              </span>
              <span className="text-right tabular-nums text-muted-foreground">{detail.value}</span>
            </div>
            {detail.note && <p className="break-words pl-[22px] text-[11px] text-muted-foreground">{detail.note}</p>}
            {detail.children && detail.children.length > 0 && <DetailList details={detail.children} nested />}
          </li>
        );
      })}
    </ul>
  );
}

/** 本番公開の全自動の状態・工程と、止める／再開する操作。本番PR詳細とスマホのリリースシートで共有する */
export function ReleaseAutoPublishCard({ candidate, repositoryFullName, verification, finalization = null, onChanged, pullRequestDetails }: {
  candidate: RcCandidateView;
  repositoryFullName: string;
  verification: ReleaseVerificationSummary | null;
  finalization?: RcFinalizationOverview | null;
  onChanged: () => void;
  pullRequestDetails?: AutoPublishDetail[];
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // 動いている間は経過時間を毎秒進める（止まっている画面と区別できるようにする）
  const ticking = candidate.autoPublish?.active === true && candidate.phase !== "completed";
  const nowMs = useNow(ticking ? 1_000 : 30_000, Boolean(candidate.autoPublish));
  const view = autoPublishViewOf(candidate, verification, nowMs, finalization, pullRequestDetails);
  if (!view) return null;
  const [owner, repo] = repositoryFullName.split("/");

  const post = async (url: string, body: object): Promise<boolean> => {
    const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    if (response.ok) return true;
    const failed = (await response.json().catch(() => null)) as { error?: string; message?: string } | null;
    setError(
      failed?.error === "already_publishing"
        ? "本番へのマージを始めているため止められません"
        : (failed?.message ?? "操作できませんでした。状態を取り直してください"),
    );
    return false;
  };

  const act = async (run: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await run();
    } catch {
      setError("通信に失敗しました");
    } finally {
      setBusy(false);
      onChanged();
    }
  };

  const stop = () => {
    if (!window.confirm(`${repositoryFullName}の${candidate.label}の自動公開を止めますか？候補と検証結果は残ります。`)) return;
    void act(() => post("/api/repositories/release/rc", { owner, repo, action: "stop_auto", candidateId: candidate.id }));
  };

  const resume = () =>
    void act(async () => {
      const rerun = view.resume?.rerun;
      const target = verification?.target;
      // やり直せなければ再開しない（同じ理由で止まり直すだけになる）
      if (rerun && target && candidate.prNumber !== null) {
        const accepted = await post(`/api/repositories/release/${rerun === "integration" ? "integration-rerun" : "review-rerun"}`, {
          owner,
          repo,
          pullRequestNumber: candidate.prNumber,
          baseSha: target.baseSha,
          headSha: target.headSha,
        });
        if (!accepted) return;
      }
      await post("/api/repositories/release/rc", { owner, repo, action: "resume_auto", candidateId: candidate.id });
    });

  const chip = CHIP[view.mode];
  return (
    <section aria-label="本番公開の自動実行" className={cn("flex flex-col gap-3 rounded-[10px] border-[1.5px] bg-card p-3.5 text-sm", chip.frame)} data-testid="release-auto-publish-card" data-mode={view.mode}>
      <div className="flex items-center justify-between gap-2 text-xs">
        <span className={cn("rounded-full px-2.5 py-0.5 font-bold", chip.className)}>{chip.text}</span>
        <span className="text-muted-foreground">{candidate.label}</span>
      </div>
      <h3 className="text-[15px] font-semibold text-balance">{view.headline}</h3>
      {view.note && <p className="break-words text-xs text-muted-foreground">{view.note}</p>}
      <div className="grid grid-cols-6 gap-[3px]" aria-hidden="true">
        {view.steps.map((step) => (
          <span
            key={step.label}
            className={cn("h-1.5 rounded-sm", BAR[step.state], view.mode === "running" && step.state === "current" && !isStalled(step) && "animate-pulse motion-reduce:animate-none")}
          />
        ))}
      </div>
      <ol className="flex flex-col" aria-label="本番公開の工程">
        {view.steps.map((step) => {
          const active = view.mode === "running" && step.state === "current";
          const spinning = active && !isStalled(step);
          return (
            <li key={step.label} className="flex gap-2.5 py-1.5" aria-current={step.state === "current" || step.state === "failed" ? "step" : undefined}>
              <span className={cn("flex h-5 w-4 shrink-0 items-center", MARK[step.state].className, active && !spinning && "text-amber-600 dark:text-amber-400")} aria-hidden="true">
                {spinning ? <Loader2 className="size-4 animate-spin motion-reduce:animate-none" data-testid="auto-publish-spinner" /> : MARK[step.state].mark}
              </span>
              <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                <div className="flex items-baseline justify-between gap-2">
                  <span className={cn(step.state === "current" || step.state === "failed" ? "font-semibold" : step.state === "todo" && "text-muted-foreground")}>
                    {step.label}
                  </span>
                  {step.elapsed && <span className="text-xs tabular-nums text-muted-foreground">経過 {step.elapsed}</span>}
                </div>
                {(step.details.length > 0 || step.loading) && (
                  <div className="flex flex-col gap-1.5 rounded-md bg-muted/50 p-2.5 text-xs">
                    {step.details.length > 0 && <DetailList details={step.details} />}
                    {step.loading && (
                      <div className="flex flex-col gap-1.5" role="status">
                        <span className="flex items-center gap-2 text-muted-foreground">
                          <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" aria-hidden />
                          状況を取得しています…
                        </span>
                        <Skeleton className="ml-[22px] h-2.5" />
                        <Skeleton className="ml-[22px] h-2.5 w-3/5" />
                      </div>
                    )}
                  </div>
                )}
              </div>
            </li>
          );
        })}
      </ol>
      {view.resume && (
        <Button className="min-h-11 w-full gap-1.5 font-bold sm:w-fit sm:px-4" disabled={busy} onClick={resume}>
          {busy && <Loader2 className="animate-spin" aria-hidden />}
          {view.resume.label}
        </Button>
      )}
      {view.canStop && (
        <Button variant="outline" className="min-h-11 w-full gap-1.5 font-bold sm:w-fit sm:px-4" disabled={busy} onClick={stop}>
          {busy && <Loader2 className="animate-spin" aria-hidden />}
          自動公開を止める
        </Button>
      )}
      {view.mode === "running" && <p className="text-center text-[11px] text-muted-foreground">自動で更新中</p>}
      {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
    </section>
  );
}
