"use client";

import { ExternalLink, Loader2 } from "lucide-react";
import { useContext, useEffect, useState, type ReactNode } from "react";

import { useReleaseReadOnly } from "@/components/dashboard/release-read-only";
import { Skeleton } from "@/components/ui/skeleton";
import { RcImportPanel } from "@/components/dashboard/release-rc-import-panel";
import { ReleaseCompletionPanel, useReleaseCompletionRun } from "@/components/dashboard/release-completion-panel";
import type { ReleaseCompletionRunView } from "@/lib/release-completion-run";
import { ReleaseFixStartContext } from "@/components/dashboard/release-fix-start-context";
import { useReferenceNavigation } from "@/hooks/use-reference-navigation";
import type { UseReleaseChangesResult } from "@/hooks/use-release-changes";
import { classifyReleaseContents } from "@/lib/release-contents";
import { planFixSelection } from "@/lib/release-finding-similarity";
import {
  describeFixOverview,
  RELEASE_FIX_PHASES,
  releaseFixPhaseIndex,
  type FixOverview,
  type OverviewChecks,
  type OverviewTone,
} from "@/lib/release-fix-overview";
import { isRcReleaseCandidateHeadRef } from "@/lib/release-branch";
import { INTERNAL_ACCEPTABLE_SERIES_STATUSES, isInternalHoldReason } from "@/lib/release-fix-internal";
import { formatDateTime } from "@/lib/format-date-time";
import { RELEASE_REVIEW_SECURITY_CHECK_ID } from "@/lib/release-review-result";
import { decideRcFixBlocker, resumeButtonLabel, type RcBlocker } from "@/lib/release-rc-blocker";
import { RELEASE_FIX_STEPS, type ReleaseFixSourceKind, type ReleaseFixStartState } from "@/lib/release-fix-series";
import type { RebuildEpisode } from "@/lib/release-rebuild-history";
import { isPreviousVerificationResult, type RcPublishNext } from "@/lib/release-rc-action";
import type { ReleaseVerificationSummary } from "@/lib/release-verification-summary";
import type { ReleaseFixSeriesView } from "@/lib/release-fix-series-run";
import type { ReleaseReviewFinding } from "@/lib/release-review-result";
import { cn } from "@/lib/utils";
import type { Issue } from "@/types/issue";

/**
 * リリース候補の修正起案と進捗（#4317）。PC・スマホで同じ部品を使う。
 * 起案は修正Issueを作るだけで、実装の開始・承認は既存のIssueの導線（計画・承認・実装・レビュー）に任せる。
 */

const SEVERITY_LABEL = { high: "重大", medium: "中", low: "軽微" } as const;

/** 作成直後の取り込み確認（#4956）。2秒おきに最大30回（約60秒） */
const SYNC_POLL_INTERVAL_MS = 2000;
const SYNC_POLL_MAX_ATTEMPTS = 30;

const START_STATE_LABEL: Record<Exclude<ReleaseFixStartState, "none">, string> = {
  queued: "受付済み・起動待ち",
  running: "修正を実行中",
};

/**
 * 修正Issueの「修正を開始」（#4396）。押すとサーバーが対象を確かめ、既存の「実装を開始」ダイアログを開く。
 * 作成の成功と実行の開始は別で、失敗しても修正Issueは残り、同じボタンで再試行できる（Issueは作り直さない）。
 * 受付済み・実行中なら重複して開始せず、状態とIssue詳細への導線を出す。
 */
export function ReleaseFixStartButton({
  repositoryFullName,
  seriesId,
  startState,
  waitForIssue = false,
}: {
  repositoryFullName: string;
  seriesId: string;
  startState: ReleaseFixStartState;
  /** 作成直後（#4956）。修正Issueが一覧へ取り込まれるまでボタンを無効にして待つ */
  waitForIssue?: boolean;
}) {
  const readOnly = useReleaseReadOnly();
  const openStart = useContext(ReleaseFixStartContext);
  const { openIssue } = useReferenceNavigation();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [syncState, setSyncState] = useState<"waiting" | "timeout" | "ready">(waitForIssue ? "waiting" : "ready");
  const [syncRound, setSyncRound] = useState(0);
  const hasContext = openStart !== null && openStart !== undefined;

  useEffect(() => {
    if (!waitForIssue || !hasContext) return;
    let cancelled = false;
    let attempts = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      let synced = false;
      try {
        const [owner, repo] = repositoryFullName.split("/");
        const res = await fetch(
          `/api/repositories/release/fix-series?owner=${owner}&repo=${repo}&startCheck=${encodeURIComponent(seriesId)}`,
        );
        const body: { error?: string } = await res.json().catch(() => ({}));
        synced = body.error !== "issue_not_synced";
      } catch {
        synced = false;
      }
      if (cancelled) return;
      if (synced) return setSyncState("ready");
      attempts += 1;
      if (attempts >= SYNC_POLL_MAX_ATTEMPTS) return setSyncState("timeout");
      timer = setTimeout(poll, SYNC_POLL_INTERVAL_MS);
    };
    void poll();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [waitForIssue, hasContext, repositoryFullName, seriesId, syncRound]);

  if (!openStart) return null;

  const check = async (): Promise<{ issue?: Issue; ok: boolean; message?: string }> => {
    const [owner, repo] = repositoryFullName.split("/");
    const res = await fetch(
      `/api/repositories/release/fix-series?owner=${owner}&repo=${repo}&startCheck=${encodeURIComponent(seriesId)}`,
    );
    const body: { ok?: boolean; issue?: Issue; message?: string } = await res.json().catch(() => ({}));
    return { ok: res.ok && body.ok === true, issue: body.issue, message: body.message ?? `開始できませんでした (${res.status})` };
  };

  const onClick = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const result = await check();
      if (result.ok && result.issue) openStart(result.issue);
      else if (startState !== "none" && result.issue) openIssue(result.issue.id);
      else setError(result.message ?? "開始できませんでした");
    } catch {
      setError("開始できませんでした（通信に失敗しました）。もう一度押してください。");
    } finally {
      setBusy(false);
    }
  };

  const started = startState !== "none";
  const syncing = syncState !== "ready";
  if (readOnly) return null;
  return (
    <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1" data-testid="release-fix-start">
      {started && (
        <span className="rounded-full bg-sky-100 px-2 py-0.5 text-[11px] text-sky-900 dark:bg-sky-950 dark:text-sky-300">
          {START_STATE_LABEL[startState]}
        </span>
      )}
      <button
        type="button"
        onClick={onClick}
        disabled={busy || syncing}
        aria-disabled={busy || syncing}
        className={cn(
          "min-h-11 w-full rounded border px-4 py-1.5 text-[14px] sm:w-auto",
          "disabled:cursor-not-allowed disabled:border-border disabled:bg-muted disabled:text-muted-foreground",
          started ? "hover:bg-muted" : "bg-primary font-medium text-primary-foreground hover:opacity-90",
        )}
      >
        {syncing ? (
          <>
            {syncState === "waiting" && <Loader2 className="mr-2 inline size-3.5 animate-spin motion-reduce:animate-none" aria-hidden />}
            {syncState === "waiting" ? "Issueを取り込み中…" : "Issueの取り込み待ち"}
          </>
        ) : busy ? "Issueの状態を確認中…" : started ? "進捗を見る" : error ? "もう一度開始" : "修正を開始"}
      </button>
      {syncState === "timeout" && (
        <button
          type="button"
          onClick={() => {
            setSyncState("waiting");
            setSyncRound((n) => n + 1);
          }}
          className="min-h-11 w-full rounded border px-4 py-1.5 text-[14px] hover:bg-muted sm:w-auto"
        >
          もう一度確認
        </button>
      )}
      {error && (
        <span role="alert" className="break-words text-destructive">
          {error}（修正Issueは作成済みです）
        </span>
      )}
    </span>
  );
}

type CreateResponse = { outcome?: string; error?: string; message?: string; series?: ReleaseFixSeriesView };

/** 「修正Issueを作成」。全体レビューの指摘は複数選択でき、統合検証の失敗は1件にまとめて起案する */
export function ReleaseFixCreate({
  repositoryFullName,
  pullRequestNumber,
  target,
  sourceKind,
  findings,
  excludedFindingIds,
  fixNowIds,
  suggestionsFrom,
  onDone,
}: {
  repositoryFullName: string;
  pullRequestNumber: number;
  target: { baseSha: string; headSha: string };
  sourceKind: ReleaseFixSourceKind;
  findings?: ReleaseReviewFinding[];
  /** ユーザーが修正しないと判断した指摘ID（#4657）。選べず、既定でも選ばない（サーバーも起案しない） */
  excludedFindingIds?: readonly string[];
  /** ユーザーが「今回直す」と判断した指摘ID。あれば既定の選択はそれだけにする（#5864） */
  fixNowIds?: readonly string[];
  /** `findings`のうち、この添字以降は改善提案（#5102）。「今回直す」と判断した提案だけを表示し、選べるようにする */
  suggestionsFrom?: number;
  onDone?: () => void;
}) {
  const readOnly = useReleaseReadOnly();
  const excluded = (finding: ReleaseReviewFinding) => Boolean(finding.id && excludedFindingIds?.includes(finding.id));
  // 言い換えの指摘はまとめ、既定では代表の1件だけを選ぶ（#5864）。利用者が触った後は選択を固定する
  const selection = planFixSelection({
    findings: findings ?? [],
    isExcluded: (i) => excluded((findings ?? [])[i]),
    fixNowIds,
    suggestionsFrom,
  });
  const [picked, setSelected] = useState<number[] | null>(null);
  const selected = picked ?? selection.selected;
  const [needsDecision, setNeedsDecision] = useState(false);
  const [question, setQuestion] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [executionWarning, setExecutionWarning] = useState<string | null>(null);
  const [created, setCreated] = useState<ReleaseFixSeriesView | null>(null);

  const submit = async (acknowledgeExecutionFailure: boolean) => {
    setBusy(true);
    setMessage(null);
    try {
      const [owner, repo] = repositoryFullName.split("/");
      const res = await fetch("/api/repositories/release/fix-series", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "create",
          owner,
          repo,
          pullRequestNumber,
          baseSha: target.baseSha,
          headSha: target.headSha,
          sourceKind,
          findingIndexes: selected,
          causeClass: needsDecision ? "decision" : "code",
          decisionQuestion: needsDecision ? question : null,
          acknowledgeExecutionFailure,
        }),
      });
      const body: CreateResponse = await res.json().catch(() => ({}));
      if (res.status === 409 && body.error === "execution_failure") {
        setExecutionWarning(body.message ?? "実行障害の可能性があります");
      } else if (res.status === 409 && body.error === "release_pr_changed") {
        setMessage("リリースPRが更新されています。「更新」で最新の状態を読み込んでください。");
      } else if (!res.ok) {
        setMessage(body.message ?? `起案できませんでした (${res.status})`);
      } else {
        setExecutionWarning(null);
        setCreated(body.series ?? null);
        setMessage(
          body.outcome === "existing"
            ? `すでに起案済みです（Issue #${body.series?.issueNumber}）。重複して作りません。`
            : `修正Issue #${body.series?.issueNumber} を作成しました（実装はまだ始まっていません）。`,
        );
        onDone?.();
      }
    } catch {
      setMessage("起案できませんでした（通信に失敗しました）。");
    } finally {
      setBusy(false);
    }
  };

  const canSubmit = !busy && (sourceKind === "integration_failure" || selected.length > 0) && (!needsDecision || question.trim() !== "");
  if (readOnly) return null;
  return (
    <div id="release-fix-create" className="flex flex-col gap-1.5 rounded border border-dashed px-2 py-1.5" data-testid="release-fix-create">
      <p className="font-medium">修正Issueを作成（このリリースへの修正として追跡します）</p>
      {sourceKind === "review_finding" && findings && findings.length > 1 && (
        <ul className="flex flex-col gap-0.5">
          {selection.groups.map((group) => {
            const row = (index: number) => {
              const finding = findings[index];
              const isSuggestion = suggestionsFrom !== undefined && index >= suggestionsFrom;
              return (
                <label className="flex items-start gap-1.5">
                  <input
                    type="checkbox"
                    checked={selected.includes(index)}
                    disabled={excluded(finding)}
                    onChange={(event) =>
                      setSelected(event.target.checked ? [...selected, index] : selected.filter((n) => n !== index))
                    }
                    className="mt-0.5"
                  />
                  <span className="min-w-0 break-words">
                    [{isSuggestion ? "改善提案・今回直す" : (SEVERITY_LABEL[finding.severity] ?? "中")}] {finding.title}
                    {excluded(finding) && <span className="text-muted-foreground">（修正しない判断済み）</span>}
                  </span>
                </label>
              );
            };
            const [head, ...similar] = group;
            return (
              <li key={`${findings[head].title}-${head}`}>
                {row(head)}
                {similar.length > 0 && (
                  <details className="ml-5">
                    <summary className="cursor-pointer text-muted-foreground">
                      言い換えと見られる指摘 {similar.length}件（{similar.some((i) => selected.includes(i)) ? "一部を選択中" : "既定では選びません"}）
                    </summary>
                    <ul className="mt-0.5 flex flex-col gap-0.5">
                      {similar.map((index) => (
                        <li key={`${findings[index].title}-${index}`}>{row(index)}</li>
                      ))}
                    </ul>
                  </details>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {sourceKind === "review_finding" && findings && findings.length > 1 && (
        <p className="text-muted-foreground">
          {selected.length}件を選んでいます。選んだ指摘は1件の修正Issueにまとめます（共通の原因は分けません）。
          {selection.onlyFixNow && "既定では「今回直す」と判断した指摘だけを選びます。"}
        </p>
      )}
      {suggestionsFrom !== undefined && findings && findings.length > suggestionsFrom && (
        <p className="text-muted-foreground">
          「今回直す」と判断した改善提案も修正Issueにできます。提案は止める指摘にはならず、直しただけで検証合格・公開済みにもなりません。修正をdevelopへ入れて候補を作り直すと、統合検証と全体レビューがやり直されます。
        </p>
      )}
      <label className="flex items-center gap-1.5">
        <input type="checkbox" checked={needsDecision} onChange={(event) => setNeedsDecision(event.target.checked)} />
        仕様の判断が必要（計画の承認を先に求めます）
      </label>
      {needsDecision && (
        <textarea
          value={question}
          onChange={(event) => setQuestion(event.target.value)}
          placeholder="判断してほしい内容（例: AとBのどちらの挙動にするか）"
          className="min-h-16 rounded border bg-background px-2 py-1 text-[12px]"
        />
      )}
      {executionWarning && (
        <div className="flex flex-col gap-1 rounded border border-amber-300 bg-amber-50/60 px-2 py-1 dark:border-amber-800 dark:bg-amber-950/20">
          <p>{executionWarning}</p>
          <button
            type="button"
            onClick={() => submit(true)}
            disabled={busy}
            className="min-h-11 w-fit rounded border px-4 text-[13px] hover:bg-muted disabled:opacity-50 max-sm:w-full"
          >
            コードの修正として起案する
          </button>
        </div>
      )}
      <span className="inline-flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() => submit(false)}
          disabled={!canSubmit}
          className="inline-flex min-h-11 items-center gap-1 rounded border px-4 text-[13px] font-medium text-foreground hover:bg-muted disabled:opacity-50"
        >
          {busy ? "起案中…" : "修正Issueを作成"}
        </button>
        {message && <span role="status">{message}</span>}
      </span>
      {created && (
        <div className="flex flex-col gap-1">
          {created.itemTitles[0] && <p className="break-words text-muted-foreground">{created.itemTitles[0]}</p>}
          <ReleaseFixStartButton
            repositoryFullName={repositoryFullName}
            seriesId={created.id}
            startState={created.startState}
            waitForIssue
          />
        </div>
      )}
    </div>
  );
}

function issueUrl(repositoryFullName: string, number: number, kind: "issues" | "pull") {
  return `https://github.com/${repositoryFullName}/${kind}/${number}`;
}

function shortSha(sha: string | null): string {
  return sha ? sha.slice(0, 7) : "-";
}

const TONE_PILL: Record<OverviewTone, string> = {
  ok: "bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300",
  warn: "bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-300",
  bad: "bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-300",
  progress: "bg-sky-100 text-sky-900 dark:bg-sky-950 dark:text-sky-300",
  muted: "bg-muted text-muted-foreground",
};

/** 色だけで状態を伝えないための記号（#4428） */
const TONE_MARK: Record<OverviewTone, string> = { ok: "✓", warn: "▲", bad: "■", progress: "●", muted: "–" };

function ExtLink({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    <a href={href} target="_blank" rel="noreferrer" className="inline-flex items-center gap-0.5 underline">
      {children}
      <ExternalLink aria-hidden className="size-3" />
    </a>
  );
}

/** 検証の取得結果から、要約帯が使う形（現在のSHAの結果だけ）へ */
export function toOverviewChecks(verification: ReleaseVerificationSummary | null): OverviewChecks | null {
  if (!verification) return null;
  const macState = verification.mac?.state;
  return {
    aiReview: {
      state: verification.aiReview.state,
      findingCount: verification.aiReview.findings.length,
      reason: verification.aiReview.reason,
      reviewedFiles: verification.aiReview.reviewedFiles,
      totalFiles: verification.aiReview.totalFiles,
      updatedAt: verification.aiReview.updatedAt,
      stage: verification.aiReview.stage,
    },
    integration: { state: verification.integration.state, reason: verification.integration.reason, updatedAt: verification.integration.updatedAt },
    mac:
      macState === "passed" || macState === "failed" || macState === "running"
        ? { state: macState }
        : null,
  };
}

/** `useReleaseFixOverview`が返す、要約帯・今回の変更・修正履歴の材料（#4398・#4428） */
export type ReleaseFixOverviewState = {
  repositoryFullName: string;
  pullRequestNumber: number;
  /** 検証の対象（現在のbase・head）。取得前はnull。「修正を自動で続ける」の開始で使う（#4480） */
  target: { baseSha: string; headSha: string } | null;
  /** 新方式の候補（`release-rc/<番号>`）か。「修正を自動で続ける」で範囲を選ばせない（#4981） */
  rcCandidate: boolean;
  overview: FixOverview;
  /** 表示する修正系列（進行中を優先）。修正の記録が無ければnull */
  current: ReleaseFixSeriesView | null;
  /** 修正系列の一覧。取得前はnull */
  list: ReleaseFixSeriesView[] | null;
  error: string | null;
  /** リリース完了系列（#4480）。要約帯とパネルで同じ取得結果を使う（#4498）。取得前はundefined */
  completionRun: ReleaseCompletionRunView | null | undefined;
  setCompletionRun: (run: ReleaseCompletionRunView | null) => void;
  contents: ReturnType<typeof classifyReleaseContents>;
  /** 表示中の検証結果が修正前のリリースのものか */
  previousResults: boolean;
  /** 修正の記録をまだ読めていない。表示中の検証結果が修正前のものか分からない（#5774） */
  seriesPending: boolean;
  acceptExtra: (seriesId: string) => Promise<void>;
  /** 修正系列の記録を取り直す（再開・引き継ぎの後） */
  reload: () => void;
};

/**
 * 修正系列・作り直し履歴を取得し、現在状態（`describeFixOverview`）と「今回リリースする変更」を決める（#4398）。
 * 進行中は10秒おきに取り直し、`reloadToken`の更新でも取り直す。画面の並べ方は呼び出し側が決める（#4428）
 */
export function useReleaseFixOverview({
  repositoryFullName,
  pullRequestNumber,
  verification,
  verificationError,
  changes,
  reloadToken,
  publishBlock,
  autoStopped,
  headRef,
  importedPrs,
}: {
  /** 自動公開が止まっている（#5797） */
  autoStopped?: boolean;
  repositoryFullName: string;
  pullRequestNumber: number;
  /** 候補のheadブランチ。新方式の候補かの判定に使う。不明なら旧方式として扱う */
  headRef?: string;
  verification: ReleaseVerificationSummary | null;
  verificationError: string | null;
  changes: UseReleaseChangesResult;
  reloadToken?: number;
  /** 新方式の候補が公開へ進めない理由（#4635）。旧方式・進めるときはnullか省略 */
  publishBlock?: { next: RcPublishNext; message: string } | null;
  /** 新方式の候補の適用済みrevisionで取り込んだPR（#5469）。「今回リリースする変更」で取り込みの区分に分ける */
  importedPrs?: readonly { number: number; revision: number }[];
}): ReleaseFixOverviewState {
  const [series, setSeries] = useState<{ key: string; list: ReleaseFixSeriesView[] } | null>(null);
  const [episodes, setEpisodes] = useState<{ key: string; list: RebuildEpisode[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  // 取得結果が別のPR・リポジトリのものなら使わない（切替直後に対象を取り違えない）
  const key = `${repositoryFullName}#${pullRequestNumber}`;

  useEffect(() => {
    let cancelled = false;
    const [owner, repo] = repositoryFullName.split("/");
    fetch(`/api/repositories/release/fix-series?owner=${owner}&repo=${repo}&pullRequest=${pullRequestNumber}`)
      .then(async (res) => {
        if (!res.ok) throw new Error(String(res.status));
        return (await res.json()) as { series: ReleaseFixSeriesView[] };
      })
      .then((body) => {
        if (cancelled) return;
        setSeries({ key, list: Array.isArray(body.series) ? body.series : [] });
        setError(null);
      })
      .catch(() => {
        if (!cancelled) setError("修正の進捗を取得できませんでした");
      });
    fetch(`/api/repositories/release/rebuild-history?owner=${owner}&repo=${repo}`)
      .then(async (res) => (res.ok ? ((await res.json()) as { episodes?: RebuildEpisode[] }) : null))
      .then((body) => {
        if (!cancelled && body) setEpisodes({ key, list: Array.isArray(body.episodes) ? body.episodes : [] });
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [repositoryFullName, pullRequestNumber, reloadToken, tick, key]);

  const list = series && series.key === key ? series.list : null;
  const anyActive = list?.some((s) => s.active) ?? false;
  useEffect(() => {
    if (!anyActive) return;
    const timer = setInterval(() => setTick((n) => n + 1), 10_000);
    return () => clearInterval(timer);
  }, [anyActive]);

  const acceptExtra = async (seriesId: string) => {
    const [owner, repo] = repositoryFullName.split("/");
    await fetch("/api/repositories/release/fix-series", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "accept_extra", owner, repo, seriesId }),
    }).catch(() => undefined);
    setTick((n) => n + 1);
  };

  const { run: completionRun, setRun: setCompletionRun } = useReleaseCompletionRun(repositoryFullName, pullRequestNumber);
  const current = list?.find((s) => s.active) ?? list?.[0] ?? null;
  // 修正の記録を読み終えるまでは、修正前の指摘を現在状態として見せない
  const seriesPending = list === null && error === null;
  // 作り直し・修正後のチェック中に、作り直し前のリリースPRを見ている間、その検証結果は修正前のもの
  // 候補（RC）は同じPRのheadが進むだけなので、PR番号でなく表示中の結果の対象SHAで判定する（#4635）
  const previousResults = isPreviousVerificationResult({
    series: current,
    pullRequestNumber,
    targetHeadSha: verification?.target.headSha ?? null,
  });
  const overview = seriesPending
    ? describeFixOverview({ series: null, checks: null })
    : describeFixOverview({
        series: current ? { ...current, internalPause: current.internal?.pause ?? null } : null,
        checks: toOverviewChecks(verification),
        checksError: verification === null && verificationError !== null,
        previousResults,
        publishBlock,
        autoStopped,
        completion: completionRun?.active
          ? { status: completionRun.status, active: true, candidatePrNumber: completionRun.candidatePrNumber }
          : null,
      });
  const episode = (episodes && episodes.key === key ? episodes.list : []).find(
    (e) => e.successor?.number === pullRequestNumber,
  );
  const contents = classifyReleaseContents({
    changes: changes.data,
    isLoading: changes.isLoading,
    error: changes.error,
    addedPrNumbers: episode?.selectedPrs.map((p) => p.number) ?? [],
    excludedPrNumbers: episode?.excludedPrs ?? [],
    importedPrs,
  });
  return {
    repositoryFullName,
    pullRequestNumber,
    target: verification?.target ?? null,
    rcCandidate: headRef !== undefined && isRcReleaseCandidateHeadRef(headRef),
    overview,
    current,
    list,
    error,
    completionRun,
    setCompletionRun,
    contents,
    previousResults,
    seriesPending,
    acceptExtra,
    reload: () => setTick((n) => n + 1),
  };
}

/** 修正系列の状態と現在の指摘から、止まっている理由と操作を決める（#5864。判定は`decideRcFixBlocker`） */
export function rcBlockerOf(
  state: ReleaseFixOverviewState,
  phase: string | null,
  verification: ReleaseVerificationSummary | null,
): RcBlocker | null {
  if (phase === null || state.list === null) return null;
  const review = state.previousResults ? null : (verification?.aiReview ?? null);
  return decideRcFixBlocker({
    phase,
    series: state.list.map((s) => ({
      ...s,
      // 内部確認の欄と再開の操作は、確認を求める系列にだけある
      pause: s.internal?.required ? (s.internal.pause ?? null) : null,
      openInternalFindings: s.internal?.required ? s.internal.findings.filter((f) => f.status === "open").length : 0,
    })),
    currentFindingTitles: review?.decisions ? [...review.findings, ...(review.suggestions ?? [])].map((f) => f.title) : null,
  });
}

/**
 * 修正の工程（修正→取り込み→再検証→公開。#4428）。**修正の記録がある候補にだけ**出し、
 * 修正の無い通常リリースには架空の工程を出さない（呼び出し側は`current`が無ければ描かない）
 */
export function ReleaseFixPhases({ current, className }: { current: ReleaseFixSeriesView; className?: string }) {
  const phase = releaseFixPhaseIndex(current.stepIndex);
  return (
    <ol className={cn("flex flex-wrap gap-1.5 text-xs", className)} aria-label="修正の工程" data-testid="release-fix-phases">
      {RELEASE_FIX_PHASES.map((label, index) => (
        <li
          key={label}
          className={cn(
            "rounded-full px-2.5 py-0.5",
            index < phase && "bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300",
            index === phase && "bg-sky-100 font-semibold text-sky-900 dark:bg-sky-950 dark:text-sky-300",
            index > phase && "bg-muted text-muted-foreground",
          )}
          aria-current={index === phase ? "step" : undefined}
        >
          <span aria-hidden="true">{index < phase ? "✓ " : ""}</span>
          {label}
        </li>
      ))}
    </ol>
  );
}

/** 現在状態の主操作（修正Issueの作成・修正の開始・判断・再試行・進捗）。操作が無ければ何も出さない */
export function ReleaseFixPrimaryAction({ state }: { state: ReleaseFixOverviewState }) {
  const { overview, current, repositoryFullName, acceptExtra } = state;
  const action = overview.action;
  if (action.kind === "none") return null;
  return (
    <div className="flex flex-wrap items-center gap-2" data-testid="release-fix-primary-action">
      {action.kind === "create_issue" && (
        <button
          type="button"
          onClick={() => document.getElementById("release-fix-create")?.scrollIntoView({ block: "center" })}
          className="min-h-11 rounded border border-primary bg-primary px-4 py-1 text-[13px] font-semibold text-primary-foreground"
        >
          {action.label}
        </button>
      )}
      {action.kind === "rerun_review" && (
        <button
          type="button"
          onClick={() => document.querySelector('[data-testid="review-rerun-panel"]')?.scrollIntoView({ block: "center" })}
          className="min-h-11 rounded border border-primary bg-primary px-4 py-1 text-[13px] font-semibold text-primary-foreground"
        >
          {action.label}
        </button>
      )}
      {action.kind === "accept_extra" && current && (
        <button
          type="button"
          onClick={() => acceptExtra(current.id)}
          className="min-h-11 rounded border border-primary bg-primary px-4 py-1 text-[13px] font-semibold text-primary-foreground"
        >
          {action.label}
        </button>
      )}
      {action.kind === "start_fix" && current && (
        <ReleaseFixStartButton
          repositoryFullName={repositoryFullName}
          seriesId={current.id}
          startState={current.startState}
        />
      )}
      {action.kind === "retry_rebuild" && (
        <>
          <span className="break-words font-medium">{action.label}</span>
          {current && <ExtLink href={issueUrl(repositoryFullName, current.issueNumber, "issues")}>修正Issue #{current.issueNumber}（作成済み）</ExtLink>}
        </>
      )}
      {(action.kind === "start_fix" || action.kind === "view_progress") && current && (
        <ExtLink href={issueUrl(repositoryFullName, current.fixPrNumber && action.kind === "view_progress" ? current.fixPrNumber : current.issueNumber, current.fixPrNumber && action.kind === "view_progress" ? "pull" : "issues")}>
          {action.kind === "start_fix" ? `${action.label}（修正Issue #${current.issueNumber}）` : action.label}
        </ExtLink>
      )}
    </div>
  );
}

/** 一時停止の再開と担当の引き継ぎ（#4587）。主操作は原因ごとに必要な入力だけを求める。PC・スマホで同じ部品を使う */
export function InternalResumeControls({
  repositoryFullName,
  issueNumber,
  internal,
  onChanged,
}: {
  repositoryFullName: string;
  issueNumber: number;
  internal: NonNullable<ReleaseFixSeriesView["internal"]>;
  onChanged?: () => void;
}) {
  const { pause } = internal;
  const [addMinutes, setAddMinutes] = useState("60");
  const [direction, setDirection] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const resume = async () => {
    const [owner, repo] = repositoryFullName.split("/");
    setBusy(true);
    setMessage(null);
    try {
      const res = await fetch("/api/repositories/release/fix-series", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "resume_internal",
          owner,
          repo,
          issueNumber,
          addMinutes: pause?.resumeNeed === "budget" ? Number(addMinutes) : undefined,
          direction: direction || undefined,
        }),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) setMessage(body?.message ?? "操作できませんでした");
      else {
        setMessage("再開しました");
        onChanged?.();
      }
    } catch {
      setMessage("通信に失敗しました");
    } finally {
      setBusy(false);
    }
  };
  const inputClass = "min-h-9 w-full rounded border bg-background px-2 text-[13px]";
  return (
    <div className="flex flex-col gap-1.5" data-testid="release-fix-internal-controls">
      {pause && pause.resumeNeed === "budget" && (
        <label className="flex flex-col gap-0.5 text-[11px]">
          追加する稼働時間（分）
          <input className={inputClass} inputMode="numeric" value={addMinutes} onChange={(e) => setAddMinutes(e.target.value)} />
        </label>
      )}
      {pause && pause.resumeNeed === "direction" && (
        <label className="flex flex-col gap-0.5 text-[11px]">
          進め方の方針
          <textarea className={cn(inputClass, "min-h-16 py-1")} value={direction} onChange={(e) => setDirection(e.target.value)} />
        </label>
      )}
      <div className="flex flex-wrap gap-1.5">
        {pause && (
          <button type="button" disabled={busy} onClick={() => void resume()} className="min-h-9 rounded bg-primary px-3 text-[13px] font-semibold text-primary-foreground disabled:opacity-60" data-testid="release-fix-internal-resume">
            {resumeButtonLabel(pause)}
          </button>
        )}
      </div>
      {message && <p className="break-words text-muted-foreground">{message}</p>}
    </div>
  );
}

type InternalFindingItem = NonNullable<ReleaseFixSeriesView["internal"]>["findings"][number];

/**
 * 指摘1件の「受け入れて進める」と取り消し（#5863）。受け入れは理由が必須で、認証・認可の指摘は追加の確認を挟む。
 */
function InternalFindingAcceptance({
  repositoryFullName,
  issueNumber,
  finding,
  onChanged,
}: {
  repositoryFullName: string;
  issueNumber: number;
  finding: InternalFindingItem;
  onChanged?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const security = finding.checkId === RELEASE_REVIEW_SECURITY_CHECK_ID;
  const accepted = finding.status === "accepted";
  const send = async (action: "accept_finding" | "withdraw_finding") => {
    const [owner, repo] = repositoryFullName.split("/");
    setBusy(true);
    setMessage(null);
    try {
      const res = await fetch("/api/repositories/release/fix-series", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, owner, repo, issueNumber, key: finding.key, reason: reason || undefined, confirmSecurity: confirmed || undefined }),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) setMessage(body?.message ?? "操作できませんでした");
      else {
        setOpen(false);
        setReason("");
        setConfirmed(false);
        setMessage(body?.commentPosted === false ? "記録しましたが、修正Issueへのコメントに失敗しました" : null);
        onChanged?.();
      }
    } catch {
      setMessage("通信に失敗しました");
    } finally {
      setBusy(false);
    }
  };
  const buttonClass = "min-h-11 w-full rounded border px-3 text-[13px] hover:bg-muted disabled:opacity-50 sm:min-h-8 sm:w-fit";
  return (
    <div className="flex flex-col gap-1">
      {accepted ? (
        <button type="button" disabled={busy} onClick={() => void send("withdraw_finding")} className={buttonClass}>
          受け入れを取り消す
        </button>
      ) : !open ? (
        <button type="button" onClick={() => setOpen(true)} className={buttonClass}>
          受け入れて進める
        </button>
      ) : (
        <div className="flex flex-col gap-1 rounded border bg-background px-2 py-1.5">
          <label className="flex flex-col gap-0.5 text-[11px]">
            {finding.key} を直さずに受け入れる理由（必須・修正Issueにも残ります）
            <textarea className="min-h-16 w-full rounded border bg-background px-2 py-1 text-[13px]" value={reason} onChange={(e) => setReason(e.target.value)} />
          </label>
          {security && (
            <label className="flex items-start gap-1.5 text-[11px] text-destructive">
              <input type="checkbox" className="mt-0.5" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} />
              認証・認可・データ境界の指摘です。影響を確かめたうえで受け入れます
            </label>
          )}
          <div className="flex flex-wrap gap-1.5">
            <button type="button" disabled={busy || reason.trim() === "" || (security && !confirmed)} onClick={() => void send("accept_finding")} className={cn(buttonClass, "font-semibold")}>
              受け入れを記録する
            </button>
            <button type="button" disabled={busy} onClick={() => setOpen(false)} className={buttonClass}>
              やめる
            </button>
          </div>
        </div>
      )}
      {message && <p role="alert" className="break-words text-destructive">{message}</p>}
    </div>
  );
}

/**
 * 内部確認（#4410）。実装・独立レビュー・テストの状態と未解決の指摘、上限の消費を1つの修正作業として出す。
 * 求めない系列（旧い系列）には何も出さない。レビュー・テストの結果は確認した内容に紐付いており、
 * ここに出る状態は最後に報告された内容のもの。
 */
export function ReleaseFixInternalReview({
  current,
  repositoryFullName,
  onChanged,
  hideResume = false,
}: {
  current: ReleaseFixSeriesView;
  /** 再開・引き継ぎ・指摘の受け入れの操作を出すときに渡す。省くと表示だけ */
  repositoryFullName?: string;
  onChanged?: () => void;
  /** 再開の操作を別の場所（`ReleaseRcBlockerCard`）が持つとき */
  hideResume?: boolean;
}) {
  const readOnly = useReleaseReadOnly();
  const internal = current.internal;
  if (!internal || !internal.required) return null;
  const latest = internal.rounds[internal.rounds.length - 1] ?? null;
  const open = internal.findings.filter((f) => f.status === "open");
  const resolved = internal.findings.filter((f) => f.status === "resolved");
  const accepted = internal.findings.filter((f) => f.status === "accepted");
  const reviewWord = !latest || latest.reviewVerdict === null ? "未実施" : latest.reviewVerdict === "pass" ? "指摘なし" : open.length === 0 && accepted.length > 0 ? `指摘は受け入れ済み${accepted.length}件` : `指摘${open.length}件`;
  const testWord = !latest || latest.testState === null ? "未実施" : latest.testState === "passed" ? "合格" : "失敗";
  const { limits, pause } = internal;
  const readOnlyActions = readOnly || !repositoryFullName || !INTERNAL_ACCEPTABLE_SERIES_STATUSES.includes(current.status);
  // 受け入れは、保留している（内部確認の保留・一時停止）ときだけ出す。取り消しは作り直しが始まるまで出す
  const held = pause !== null || (current.status === "awaiting_decision" && isInternalHoldReason(current.stopReason));
  return (
    <div className="flex flex-col gap-1 rounded border bg-muted/30 px-2 py-1.5" data-testid="release-fix-internal">
      <p className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
        <span className="font-semibold">内部確認</span>
        <span
          className={cn(
            "rounded px-1.5 py-0.5 text-[10.5px] font-bold",
            pause
              ? "bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-300"
              : internal.stopReason
              ? "bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-300"
              : internal.gate.complete
                ? "bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300"
                : "bg-sky-100 text-sky-900 dark:bg-sky-950 dark:text-sky-300",
          )}
        >
          {pause ? (pause.autoResumable ? "一時停止（再開可）" : "一時停止") : internal.stopReason ? "要判断" : internal.gate.complete ? "完了（PR作成可）" : "検証・レビューの結果待ち"}
        </span>
        <span className="text-muted-foreground">
          修正Issue #{current.issueNumber}
          {current.continuedFromParent ? "（追加の修正）" : ""}
        </span>
      </p>
      <p className="break-words text-muted-foreground" data-testid="release-fix-internal-lanes">
        <span className="mr-3">独立レビュー: {reviewWord}</span>テスト: {testWord}
        {latest && latest.reviewTargetSha && (
          <>
            <span className="ml-3">確認した内容</span> <span className="font-mono">{shortSha(latest.reviewTargetSha)}</span>
          </>
        )}
      </p>
      {!internal.gate.complete && !internal.stopReason && <p className="break-words text-muted-foreground">{internal.gate.message}</p>}
      {pause && (
        <div className="flex flex-col gap-0.5" data-testid="release-fix-internal-pause">
          <p className="break-words text-amber-900 dark:text-amber-300">{pause.message}</p>
          <p className="break-words">
            <span className="font-semibold">次の操作: </span>
            {pause.nextAction}
          </p>
        </div>
      )}
      {!pause && internal.pendingPause && <p className="break-words text-amber-900 dark:text-amber-300">次の報告で一時停止する見込み: {internal.pendingPause.message}</p>}
      {!pause && internal.stopReason && <p className="break-words text-destructive">{internal.stopReason}</p>}
      {internal.findings.length > 0 && (
        <ul className="flex flex-col gap-0.5" data-testid="release-fix-internal-findings">
          {[...open, ...accepted, ...resolved].map((f) => (
            <li key={f.key} className="flex min-w-0 flex-col gap-0.5" data-testid="release-fix-internal-finding">
              <div className="flex min-w-0 gap-1.5">
                <span className="shrink-0 font-mono text-[10.5px] text-muted-foreground">{f.key}</span>
                <span
                  className={cn(
                    "shrink-0 text-[10.5px] font-semibold",
                    f.status === "open" ? "text-amber-800 dark:text-amber-300" : f.status === "accepted" ? "text-sky-800 dark:text-sky-300" : "text-emerald-800 dark:text-emerald-300",
                  )}
                >
                  {f.status === "open" ? "未解決" : f.status === "accepted" ? "受け入れ（未修正）" : "対応済み"}
                </span>
                <span className="min-w-0 break-words">
                  {f.title}
                  {f.status === "open" && f.reopenCount > 0 ? `（未解消のまま再指摘${f.reopenCount}回）` : ""}
                  {f.regressionCount > 0 ? `（解消後の再発${f.regressionCount}回）` : ""}
                </span>
              </div>
              {f.acceptance && (
                <p className="break-words text-muted-foreground">
                  {f.acceptance.by}が受け入れ{f.acceptance.at ? `（${formatDateTime(f.acceptance.at)}）` : ""}。理由: {f.acceptance.reason}
                </p>
              )}
              {!readOnlyActions && ((f.status === "open" && held) || f.status === "accepted") && (
                <InternalFindingAcceptance repositoryFullName={repositoryFullName as string} issueNumber={current.issueNumber} finding={f} onChanged={onChanged} />
              )}
            </li>
          ))}
        </ul>
      )}
      <p className="text-[10.5px] tabular-nums text-muted-foreground">
        <span className="mr-3">独立レビュー {limits.round}回</span>稼働 {limits.activeMinutes}分 / 予算 {limits.budgetMinutes}分（待機と中断は含みません）
      </p>
      <p className="break-words text-[10.5px] text-muted-foreground" data-testid="release-fix-internal-assignee">
        担当: {internal.assignee.name ? `${internal.assignee.name}${internal.assignee.leaseActive ? "" : "（応答なし）"}` : "なし"}
      </p>
      {!hideResume && repositoryFullName && (pause || internal.assignee.name) && (
        <InternalResumeControls repositoryFullName={repositoryFullName} issueNumber={current.issueNumber} internal={internal} onChanged={onChanged} />
      )}
    </div>
  );
}

/** 現在状態の要約（状態ラベル・見出し・理由・検証の要約）。理由は現在の操作に必要なので折りたたまない */
export function ReleaseFixSummary({
  state,
  showPhases = false,
  extraAction,
  completionAsSecondary = false,
  primaryAsSecondary = false,
  hideSummary = false,
  hideFixEntry = false,
  blockerShown = false,
  className,
}: {
  state: ReleaseFixOverviewState;
  /** 修正の工程を出すか（本番PR詳細。修正の記録があるときだけ実際に出る） */
  showPhases?: boolean;
  /** 「修正を自動で続ける」を「その他の操作」へ下げるか（#5076。いまの主な次の手が修正でないとき） */
  completionAsSecondary?: boolean;
  /**
   * 修正の主操作（修正Issueの作成など）を「その他の操作」へ下げるか（#5138）。「次の操作」に指摘の一括判定と
   * 「おまかせで公開承認まで進める」が出ている間は、そちらを主操作にして1つに保つ
   */
  primaryAsSecondary?: boolean;
  /**
   * 状態ラベル・見出し・検証の要約を出さない（#5290。停止・判断の理由は残す）。新方式の候補の本番PR詳細では、
   * 同じ内容を工程の「いま・担当・次」と「現在候補の検証」が持つため
   */
  hideSummary?: boolean;
  /**
   * 「修正を自動で続ける」の開始と修正の主操作（修正Issueの作成など）を出さない（#5290）。
   * 「おまかせで公開承認まで進める」が同じ系列を始め、「自分で1件ずつ判断する」が同じ指摘へ案内している間に使う。
   * 動いている系列・修正の表示は残す
   */
  hideFixEntry?: boolean;
  /**
   * 上部に「止まっている理由」（`ReleaseRcBlockerCard`。#5864）を出している間。状態・理由・操作はそちらが持つので出さず、
   * 内部確認の詳細は折りたたむ
   */
  blockerShown?: boolean;
  /** 修正の操作が無いときに置く主操作（本番PR詳細の「本番公開へ進む」） */
  extraAction?: ReactNode;
  className?: string;
}) {
  const { overview, current, error } = state;
  return (
    <div className={cn("flex flex-col gap-1.5", className)} data-testid="release-fix-summary">
      {!hideSummary && !blockerShown && (
        <>
          <span className={cn("w-fit rounded px-1.5 py-0.5 text-[11px] font-bold", TONE_PILL[overview.tone])}>
            <span aria-hidden="true">{TONE_MARK[overview.tone]} </span>
            {overview.pill}
          </span>
          <p className="break-words text-[13.5px] font-semibold" data-testid="release-fix-headline">
            {overview.headline}
          </p>
          {/* 停止・判断の理由は現在の操作に必要なので、行数で切らない（#4428） */}
          {overview.detail && <p className="break-words text-xs text-muted-foreground">{overview.detail}</p>}
          {overview.autoProgress && <p className="text-muted-foreground" data-testid="release-fix-auto">操作は不要です。自動で進みます。</p>}
          {overview.checksLine && <p className="break-words text-muted-foreground">{overview.checksLine}</p>}
        </>
      )}
      {/* 要約を隠すときも、停止・判断の理由は残す（#5290） */}
      {hideSummary && !blockerShown && overview.detail && <p className="break-words text-xs text-muted-foreground">{overview.detail}</p>}
      {showPhases && current && current.status !== "superseded" && <ReleaseFixPhases current={current} className="mt-0.5" />}
      {current && current.status !== "superseded" &&
        (blockerShown ? (
          current.internal?.required && (
            <details data-testid="release-fix-internal-collapsed">
              <summary className="cursor-pointer text-muted-foreground hover:text-foreground">
                内部確認の詳細{current.internal.findings.some((f) => f.status !== "resolved") ? "・指摘の受け入れ" : ""}（修正Issue #{current.issueNumber}）
              </summary>
              <div className="mt-1.5">
                {/* 再開の操作は上部のカードが持つので出さない。指摘の受け入れ・取り消しはカードに無いのでここに出す */}
                <ReleaseFixInternalReview current={current} repositoryFullName={state.repositoryFullName} onChanged={state.reload} hideResume />
              </div>
            </details>
          )
        ) : (
          <ReleaseFixInternalReview current={current} repositoryFullName={state.repositoryFullName} onChanged={state.reload} />
        ))}
      <ReleaseCompletionPanel
        runState={{ run: state.completionRun, setRun: state.setCompletionRun }}
        repositoryFullName={state.repositoryFullName}
        pullRequestNumber={state.pullRequestNumber}
        target={state.target}
        // 新方式の候補は、開始の入口を「おまかせで公開承認まで進める」1つにする（#5369）。系列の表示・停止は残す
        canStart={!hideFixEntry && !blockerShown && !state.rcCandidate && (overview.tone === "bad" || current !== null)}
        rcCandidate={state.rcCandidate}
        startAsSecondary={completionAsSecondary}
      />
      {error && <p className="text-destructive">{error}</p>}
      {blockerShown ? null : overview.action.kind === "none" ? (
        extraAction
      ) : hideFixEntry ? null : primaryAsSecondary ? (
        <details className="text-xs" data-testid="release-fix-primary-secondary">
          <summary className="cursor-pointer text-muted-foreground hover:text-foreground">その他の操作（修正を1回ずつ手で進める）</summary>
          <div className="mt-1.5">
            <ReleaseFixPrimaryAction state={state} />
          </div>
        </details>
      ) : (
        <ReleaseFixPrimaryAction state={state} />
      )}
    </div>
  );
}

/** 「今回リリースする変更」。元から含む・今回の修正で追加・今回は含めないを分け、不明なものは不明と出す */
export function ReleaseContentsList({
  state,
  className,
  rcPhase = null,
  onRcChanged,
}: {
  state: ReleaseFixOverviewState;
  className?: string;
  /** 新方式の候補の段階。取り込みの入口（`review`）と案内（公開準備以降）の出し分けに使う（#5323） */
  rcPhase?: string | null;
  onRcChanged?: () => void;
}) {
  const { contents, repositoryFullName } = state;
  const readOnly = useReleaseReadOnly();
  const [importOpen, setImportOpen] = useState(false);
  const prUrl = (n: number) => issueUrl(repositoryFullName, n, "pull");
  return (
    <div className={cn("flex flex-col gap-1", className)} data-testid="release-contents">
      <p className="font-semibold">今回リリースする変更</p>
      {contents.kind === "loading" && (
        <div className="flex flex-col gap-1" aria-busy="true" data-testid="release-contents-loading">
          <p className="text-muted-foreground">リリースPRに含まれる変更を取得中です…</p>
          <Skeleton className="h-4 w-full" />
          <Skeleton className="h-4 w-5/6" />
        </div>
      )}
      {contents.kind === "error" && (
        <p className="text-destructive">変更の一覧を取得できません（{contents.message}）。変更なしとは扱いません</p>
      )}
      {contents.kind === "ready" && (
        <>
          <ul className="flex flex-col gap-0.5">
            {contents.original.map((pr) => (
              <li key={pr.number} className="flex min-w-0 gap-1.5">
                <span className="shrink-0 rounded bg-muted px-1 text-[10.5px] text-muted-foreground">元から含む</span>
                <span className="min-w-0 break-words">
                  <ExtLink href={prUrl(pr.number)}>#{pr.number}</ExtLink> {pr.title}
                </span>
              </li>
            ))}
            {contents.added.map((pr) => (
              <li key={pr.number} className="flex min-w-0 gap-1.5">
                <span className="shrink-0 rounded bg-sky-100 px-1 text-[10.5px] text-sky-900 dark:bg-sky-950 dark:text-sky-300">
                  {pr.importedRevision !== undefined ? `取り込みで追加（更新${pr.importedRevision}）` : "今回の修正で追加"}
                </span>
                <span className="min-w-0 break-words">
                  <ExtLink href={prUrl(pr.number)}>#{pr.number}</ExtLink> {pr.title}
                </span>
              </li>
            ))}
          </ul>
          {contents.original.length + contents.added.length === 0 && contents.unknownCommits.length === 0 && (
            <p className="text-muted-foreground">PRに紐づく変更は見つかりませんでした</p>
          )}
          {contents.unknownCommits.length > 0 && (
            <p className="text-muted-foreground">PRを特定できない変更が{contents.unknownCommits.length}件あります（PRに紐づかないコミット）</p>
          )}
          {contents.releasedByPick.length > 0 && (
            <p className="break-words text-muted-foreground" data-testid="release-contents-released-by-pick">
              前のリリースで取り込み済みのため除外:{" "}
              {contents.releasedByPick.map((n) => (
                <span key={n} className="mr-1">
                  <ExtLink href={prUrl(n)}>#{n}</ExtLink>
                </span>
              ))}
              （developの元のマージがこの範囲に残っていますが、変更はすでに本番に入っています）
            </p>
          )}
          {contents.truncated && (
            <p className="text-amber-800 dark:text-amber-300">一覧は先頭だけです。残りはGitHubのリリースPRで確認してください（全件ではありません）</p>
          )}
          {!readOnly && state.rcCandidate && rcPhase === "review" && (
            <details className="mt-1" data-testid="release-contents-import" onToggle={(e) => setImportOpen(e.currentTarget.open)}>
              <summary className="w-fit cursor-pointer text-primary hover:underline">＋ 取り込むPRを追加</summary>
              {importOpen && (
                <div className="mt-1.5">
                  <RcImportPanel repositoryFullName={repositoryFullName} pullRequestNumber={state.pullRequestNumber} onImported={onRcChanged} />
                </div>
              )}
            </details>
          )}
          {!readOnly && state.rcCandidate && (rcPhase === "preparing" || rcPhase === "awaiting_approval") && (
            <p className="text-muted-foreground" data-testid="release-contents-locked">
              公開準備以降は取り込むPRを追加できません。変えるときは候補を取り消して、新しい候補を作り直してください。
            </p>
          )}
          {contents.excluded.length > 0 && (
            <p className="break-words text-muted-foreground">
              今回は含めない変更（developにありますが、このリリースには入りません）:{" "}
              {contents.excluded.map((n) => (
                <span key={n} className="mr-1">
                  <ExtLink href={prUrl(n)}>#{n}</ExtLink>
                </span>
              ))}
            </p>
          )}
        </>
      )}
    </div>
  );
}

/** 修正履歴と技術的な詳細（世代・SHA・番号・工程）。記録は消さず折りたたみに置く。修正の記録が無ければ何も出さない */
export function ReleaseFixHistory({ state }: { state: ReleaseFixOverviewState }) {
  const { list, repositoryFullName } = state;
  if (!list || list.length === 0) return null;
  const prUrl = (n: number) => issueUrl(repositoryFullName, n, "pull");
  return (
    <>
      <details className="border-b px-3 py-1.5" data-testid="release-fix-history">
        <summary className="cursor-pointer text-muted-foreground">修正履歴（{list.length}件）</summary>
        <ul className="mt-1 flex flex-col gap-1">
          {list.map((item) => (
            <li key={item.id} className="flex flex-col rounded bg-muted/40 px-2 py-1" data-testid="release-fix-series">
              <span className="font-medium">{item.statusLabel}</span>
              <span className="break-words text-muted-foreground">
                {item.itemTitles.slice(0, 3).join("、")}
                {item.itemTitles.length > 3 ? ` ほか${item.itemTitles.length - 3}件` : ""}
              </span>
            </li>
          ))}
        </ul>
      </details>
      <details className="px-3 py-1.5" data-testid="release-fix-technical">
        <summary className="cursor-pointer text-muted-foreground">技術的な詳細</summary>
        <ul className="mt-1 flex flex-col gap-1.5">
          {list.map((item) => (
            <li key={item.id} className="flex flex-col gap-1 rounded bg-muted/40 px-2 py-1.5">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                <span className="text-muted-foreground">
                  <span className="mr-3">{item.generation}回目の修正</span>元のリリースPR #{item.releasePrNumber}
                </span>
                <ExtLink href={issueUrl(repositoryFullName, item.issueNumber, "issues")}>修正Issue #{item.issueNumber}</ExtLink>
                {item.fixPrNumber !== null && (
                  <ExtLink href={prUrl(item.fixPrNumber)}>指摘への修正内容 #{item.fixPrNumber}</ExtLink>
                )}
                {item.successorPrNumber !== null && (
                  <ExtLink href={prUrl(item.successorPrNumber)}>修正を反映したリリース #{item.successorPrNumber}</ExtLink>
                )}
              </div>
              <ol className="flex flex-wrap gap-x-1 gap-y-0.5 text-[10.5px]" aria-label="工程">
                {RELEASE_FIX_STEPS.map((step, index) => (
                  <li
                    key={step}
                    className={cn(
                      "rounded px-1.5 py-0.5",
                      index < item.stepIndex && "bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300",
                      index === item.stepIndex && "bg-sky-100 font-semibold text-sky-900 dark:bg-sky-950 dark:text-sky-300",
                      index > item.stepIndex && "text-muted-foreground",
                    )}
                    aria-current={index === item.stepIndex ? "step" : undefined}
                  >
                    {step}
                  </li>
                ))}
              </ol>
              <p className="font-mono text-[10.5px] text-muted-foreground">
                <span className="mr-3">起案時: 本番 {shortSha(item.originBaseSha)}、内容 {shortSha(item.originHeadSha)}</span>
                {item.successorHeadSha && <span>反映後: 本番 {shortSha(item.successorBaseSha)}、内容 {shortSha(item.successorHeadSha)}</span>}
              </p>
              {item.stopReason && <p className="break-words text-muted-foreground">停止の理由: {item.stopReason}</p>}
            </li>
          ))}
        </ul>
      </details>
    </>
  );
}

/**
 * リリースの検証・修正画面の上部（#4398）。現在の状態を一文で出し、検証の要約・残件・主操作を隣に置く。
 * 世代・SHA・番号・工程は折りたたんだ「修正履歴」「技術的な詳細」へ移す（記録は消さない）。
 * スマホのリリースシート・本番マージの確認ダイアログが使う。本番PR詳細は部品を並べ替えて使う（#4428）
 */
export function ReleaseFixOverviewPanel({
  repositoryFullName,
  pullRequestNumber,
  verification,
  verificationError,
  changes,
  reloadToken,
  onPreviousResultsChange,
  headRef,
  publishBlock,
  autoStopped,
  blockerPhase,
}: {
  /** 画面の上部に「止まっている理由」を出している候補の段階（#5864）。同じ理由・操作を重ねない */
  blockerPhase?: string;
  autoStopped?: boolean;
  /** 候補の状態が分からない間は「公開操作待ち」にしないための理由（#5774） */
  publishBlock?: { next: RcPublishNext; message: string } | null;
  repositoryFullName: string;
  pullRequestNumber: number;
  headRef?: string;
  verification: ReleaseVerificationSummary | null;
  verificationError: string | null;
  changes: UseReleaseChangesResult;
  reloadToken?: number;
  /**
   * 表示中の検証結果が修正前のリリースのものか。trueの間、呼び出し側は結果を履歴の折りたたみへ移す。
   * `null`は修正の記録の読み込み中で、結果をまだ現在のものとして出さない（#5774）
   */
  onPreviousResultsChange?: (previous: boolean | null) => void;
}) {
  const state = useReleaseFixOverview({ repositoryFullName, pullRequestNumber, verification, verificationError, changes, reloadToken, headRef, publishBlock, autoStopped });
  const { previousResults, seriesPending } = state;
  useEffect(() => {
    onPreviousResultsChange?.(seriesPending ? null : previousResults);
  }, [previousResults, seriesPending, onPreviousResultsChange]);

  return (
    <div className="flex flex-col text-xs" data-testid="release-fix-overview">
      <ReleaseFixSummary state={state} blockerShown={rcBlockerOf(state, blockerPhase ?? null, verification) !== null} className="border-b px-3 py-2.5" />
      <ReleaseContentsList state={state} className="border-b px-3 py-2" />
      <ReleaseFixHistory state={state} />
    </div>
  );
}
