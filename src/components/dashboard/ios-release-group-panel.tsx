"use client";

import { createContext, useContext, useEffect, useState } from "react";
import { ChevronDown, ChevronRight, ExternalLink, Loader2, Plus, RefreshCw, Smartphone } from "lucide-react";

import { GithubReferenceLink } from "@/components/dashboard/github-reference-link";
import { IosDistributionStageBar } from "@/components/dashboard/ios-distribution-stage-bar";
import { IosRunProgressPanel } from "@/components/dashboard/ios-run-progress-panel";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useIosTestflight } from "@/hooks/use-ios-testflight";
import { formatMonthDayTime } from "@/lib/format-date-time";
import { buildIosDistributionFixIssueDraft, type IosDistributionFixIssueDraft } from "@/lib/ios-distribution-failure";
import {
  describeIosDistributionHeadline,
  findActiveIosRun,
  isIosDistributionJudging,
  judgeIosReleasePanel,
  type IosDispatchBlock,
  type IosDistributionHeadline,
} from "@/lib/ios-testflight-status";
import { cn } from "@/lib/utils";

import { clientErrorMessage } from "@/lib/client-error-message";
const DISPATCH_ERROR: Record<IosDispatchBlock | string, string> = {
  not_merged: "このリリースはまだmainへマージされていません。",
  not_main_tip: "このリリースはmainの先端ではないため、ここからは配布できません。",
  deploy_not_succeeded: "Webの本番デプロイが成功していないため、配布できません。",
  already_delivered: "この版はすでにTestFlightへ配布済みです。",
  run_in_progress: "iOS配布がすでに実行中です。",
  ios_workflow_missing: "このリポジトリにはiOS配布のワークフローがありません。",
  force_unsupported: "このアプリのワークフローはまだ手動配布（判定を飛ばす配布）に対応していません。",
  force_not_needed: "この版は更新不要と判定されたものではないため、手動配布はできません。",
};

/** 内訳の自動更新の間隔（#3665） */
const AUTO_REFRESH_MS = 10_000;

/** Webの本番反映待ち・未配布の間の取り直しの間隔（`pollWhileWaiting`。#5960） */
const WAITING_REFRESH_MS = 60_000;

/** 起動直後にrunが一覧へ現れるまで待つ上限（ミリ秒）。この間はボタンを押せなくする */
const LAUNCH_WAIT_MS = 60_000;

/**
 * 「修正Issueを起案」で下書きを開くときに渡す、起案元の失敗した実行（#3784）。
 * 起票されたIssueを追跡Issueとして登録するときに使う。
 */
export type IosFixIssueOrigin = {
  repositoryFullName: string;
  runId: number;
  runUrl: string;
  failedStage: string | null;
};

/**
 * 失敗時の「修正Issueを起案」の送り先（#3784）。**ここでは起票せず**、下書き入りの新規作成ダイアログを
 * 開くのは親（`BranchFlowView`の呼び出し元）の仕事。束の描画の途中に何段もあるため、propsの中継ではなく
 * contextで渡す。提供されなければボタンを出さない。
 */
export const IosFixIssueDraftContext = createContext<
  ((draft: IosDistributionFixIssueDraft, origin: IosFixIssueOrigin) => void) | undefined
>(undefined);

const SUMMARY_TONE_CLASS: Record<IosDistributionHeadline["tone"], { box: string; text: string; icon: string }> = {
  bad: {
    box: "border-destructive/50 bg-destructive/5",
    text: "font-semibold text-destructive",
    icon: "text-destructive",
  },
  run: {
    box: "border-blue-500/40 bg-blue-500/5",
    text: "font-semibold text-blue-700 dark:text-blue-400",
    icon: "text-blue-600 dark:text-blue-400",
  },
  ok: { box: "", text: "font-semibold text-green-700 dark:text-green-400", icon: "text-blue-600 dark:text-blue-400" },
  idle: { box: "", text: "text-muted-foreground", icon: "text-muted-foreground" },
};

/**
 * ブランチ画面のリリース束に置くiOS配布欄（#3644）。Webの本番デプロイとは別の行にし、
 * iOSの成否をWebの成否と混ぜない。対象は`webview-ios-repos.ts`のリポジトリの、mainへマージ済みの束。
 *
 * `variant="summary"`は、リポジトリを開いた先頭（「次のリリース」カード）に置く最新版の要約（#4907）。
 * 過去のリリースを開かなくても、止まった段階・進んでいる段階・配布済みかを段階のバーと1行の見出しで出す。
 * 操作（再実行・修正Issueの起案・手動配布）と確認ダイアログは束の欄と同じものを使う。
 *
 * `pollWhileWaiting`は新方式の「公開」カード用（#5960）。公開直後はiOS配布の実行がまだ無く、
 * 実行中だけの自動更新では「反映待ち」「未配布」の表示が残るため、その間もゆっくり取り直す。
 */
export function IosReleaseGroupPanel({
  owner,
  repo,
  prNumber,
  version,
  variant = "group",
  pollWhileWaiting = false,
  className,
}: {
  owner: string;
  repo: string;
  prNumber: number;
  version: string | null;
  variant?: "group" | "summary";
  pollWhileWaiting?: boolean;
  className?: string;
}) {
  const summary = variant === "summary";
  const onDraftFixIssue = useContext(IosFixIssueDraftContext);
  // null=自動（実行中・失敗のときだけ開く）。人が開閉したらその値を優先する
  const [detailToggle, setDetailToggle] = useState<boolean | null>(null);
  const [tipKnown, setTipKnown] = useState<boolean | null>(null);
  const [waiting, setWaiting] = useState(false);
  const { data, error, isLoading, refresh, lastFetchedAt } = useIosTestflight(owner, repo, true, prNumber, {
    pollIntervalMs: waiting && detailToggle !== true ? WAITING_REFRESH_MS : AUTO_REFRESH_MS,
    pollWhileActive: detailToggle === true || (pollWhileWaiting && waiting),
    // 過去の版（mainの先端でない束）は追わない
    pollPaused: tipKnown === false,
  });
  const [open, setOpen] = useState(false);
  // 更新不要の判定を飛ばす手動配布（#3840）
  const [forceOpen, setForceOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [launchedAt, setLaunchedAt] = useState<number | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const release = data?.available ? data.release : undefined;
  const isMainTip = release?.isMainTip ?? null;
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setTipKnown(isMainTip);
  }, [isMainTip]);
  const hasRun = data?.available === true && data.runs.some((run) => run.status !== "completed");
  const state =
    data?.available && release?.merged && release.sha !== null
      ? judgeIosReleasePanel({
          webDeploy: release.webDeploy,
          isMainTip: release.isMainTip,
          deliveredBuild: release.deliveredBuild,
          runs: data.runs,
          sha: release.sha,
        })
      : null;
  const isWaiting = state?.kind === "awaiting-web" || state?.kind === "ready";
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setWaiting(isWaiting);
  }, [isWaiting]);

  // 起動直後はrunが一覧に出るまで数秒かかる。出るか上限に達するまで取り直し、その間は再起動できない
  useEffect(() => {
    if (launchedAt === null) return;
    if (hasRun || Date.now() - launchedAt > LAUNCH_WAIT_MS) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setLaunchedAt(null);
      return;
    }
    const timer = window.setInterval(refresh, 8_000);
    const stop = window.setTimeout(() => setLaunchedAt(null), LAUNCH_WAIT_MS);
    return () => {
      window.clearInterval(timer);
      window.clearTimeout(stop);
    };
  }, [launchedAt, hasRun, refresh]);

  // 取得前は何も出さず、取得後に大きなパネルが挿入されて下が押し下げられるため、枠だけ先に確保する（#5406）
  if (!data && isLoading && !error) {
    return (
      <section
        aria-label="iOS配布（取得中）"
        aria-busy="true"
        className={cn("flex min-w-0 flex-col gap-1.5 rounded-md border px-2.5 py-1.5 text-xs", className)}
        data-testid="ios-distribution-skeleton"
      >
        <div className="flex items-center gap-2">
          <Smartphone className="size-3.5 text-muted-foreground" aria-hidden="true" />
          <span className="font-medium">iOS配布</span>
          <span className="text-muted-foreground">TestFlightへの配布状況を取得中…</span>
        </div>
        <Skeleton className="h-3 w-full" />
      </section>
    );
  }

  if (!data || !data.available || !release || !release.merged || release.sha === null || !state) return null;

  const sha = release.sha;
  const launching = launchedAt !== null;
  const canDispatch = (state.kind === "ready" || state.kind === "failed") && !launching;
  // サーバーはWebの本番デプロイが成功していないと起動を断るので、押せる形では出さない
  const canForceDispatch = state.kind === "not-needed" && release.webDeploy === "success" && !launching;

  async function dispatch(force = false) {
    setSubmitting(true);
    setActionError(null);
    try {
      const res = await fetch("/api/repositories/ios-testflight", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ owner, repo, prNumber, ...(force ? { force: true } : {}) }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: string; message?: string } | null;
        throw new Error(DISPATCH_ERROR[body?.error ?? ""] ?? body?.message ?? `起動に失敗しました (${res.status})`);
      }
      setOpen(false);
      setForceOpen(false);
      setLaunchedAt(Date.now());
      refresh();
    } catch (err) {
      setActionError(clientErrorMessage(err));
    } finally {
      setSubmitting(false);
    }
  }

  let label: React.ReactNode;
  switch (state.kind) {
    case "awaiting-web":
      label = (
        <span className="text-muted-foreground">
          {state.failed ? "Webの本番デプロイが失敗しているため、iOSは操作できません" : "Webの本番反映後に操作できます"}
        </span>
      );
      break;
    case "not-needed":
      label = <span className="text-muted-foreground">iOS更新不要</span>;
      break;
    case "delivered":
      label = (
        <span className="text-green-700 dark:text-green-400">
          TestFlightへ配布済み{state.buildNumber !== null ? ` #${state.buildNumber}` : ""}
        </span>
      );
      break;
    case "running":
      label = isIosDistributionJudging(state.stages) ? (
        <span className="text-muted-foreground">iOS更新の要否を判定中</span>
      ) : (
        <span className="text-blue-700 dark:text-blue-400">TestFlightへ配布中</span>
      );
      break;
    case "failed":
      label = (
        <span className="text-destructive font-semibold">
          {state.failedStage ? `iOS配布に失敗（${state.failedStage}）` : "iOS配布に失敗"}
        </span>
      );
      break;
    case "stale":
      label = <span className="text-muted-foreground">最新のmainではないため、ここからは配布できません</span>;
      break;
    default:
      label = <span>iOS未配布（更新の要否は起動後に判定されます）</span>;
  }

  // この版の実行。内訳に出すのはこれと実行中のものだけで、前の版の結果は出さない（見出しと食い違う。#5788）
  const shaRun = data.runs.find((run) => run.headSha === sha);
  const detailRun = state.kind === "running" ? findActiveIosRun(data.runs) : shaRun;
  const trackedIssue = data.trackedIssue ?? null;
  const failedRun = state.kind === "failed" ? shaRun : undefined;
  function draftFixIssue() {
    if (!onDraftFixIssue || !failedRun) return;
    const failedStage = failedRun.stages.find((stage) => stage.state === "failure")?.label ?? null;
    onDraftFixIssue(
      buildIosDistributionFixIssueDraft({
        repositoryFullName: `${owner}/${repo}`,
        version,
        sha,
        runUrl: failedRun.htmlUrl,
        failedStage,
        notes: failedRun.notes,
      }),
      { repositoryFullName: `${owner}/${repo}`, runId: failedRun.id, runUrl: failedRun.htmlUrl, failedStage },
    );
  }
  // 先頭の要約は段階のバーで足りるので、内訳は人が開いたときだけ出す
  const autoOpen = !summary && (state.kind === "running" || state.kind === "failed");
  const detailOpen = detailToggle ?? autoOpen;
  // 内訳を開いている、または実行中のrunがあるあいだだけ自動更新する（フック側の条件と同じ）
  const autoRefreshing = tipKnown !== false && (detailOpen || data.runs.some((run) => run.status !== "completed"));

  const dispatchButtons = (
    <>
      {launching && <span className="text-muted-foreground">起動しています…</span>}
      {canDispatch && (
        <Button size="sm" variant="outline" className="h-6 px-2 text-xs" onClick={() => setOpen(true)}>
          {state.kind === "failed" ? "再実行" : "iOSへ配布"}
        </Button>
      )}
      {canForceDispatch && (
        <Button size="sm" variant="outline" className="h-6 px-2 text-xs" onClick={() => setForceOpen(true)}>
          手動で配布
        </Button>
      )}
      {state.kind === "failed" && trackedIssue && (
        <Button asChild size="sm" variant="outline" className="h-6 px-2 text-xs">
          <GithubReferenceLink
            href={trackedIssue.htmlUrl}
            reference={{ repositoryFullName: `${owner}/${repo}`, number: trackedIssue.number, kind: "issue" }}
          >
            <ExternalLink aria-hidden="true" />
            起票済み（#{trackedIssue.number}）
          </GithubReferenceLink>
        </Button>
      )}
      {state.kind === "failed" && !trackedIssue && failedRun && onDraftFixIssue && (
        <Button size="sm" variant="outline" className="h-6 px-2 text-xs" onClick={draftFixIssue}>
          <Plus aria-hidden="true" />
          修正Issueを起案
        </Button>
      )}
    </>
  );
  const dialogs = (
    <>
      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{version ? `v${version} をiOSへ配布しますか？` : "iOSへ配布しますか？"}</AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="flex flex-col gap-1">
                <span>対象のmainコミット：{sha.slice(0, 7)}</span>
                <span>
                  iOS変更の判定：
                  {state.kind === "failed"
                    ? "前回の実行で判定済み。失敗した段階から通しでやり直します"
                    : "起動後に判定されます（更新が不要なら、ビルドせず終わります）"}
                </span>
                <span>iOS更新が必要な場合、署名・ビルド・アップロードの後、TestFlightの内部グループへ配布されます。</span>
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          {actionError && <p className="text-destructive text-sm">{actionError}</p>}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={submitting}>キャンセル</AlertDialogCancel>
            <AlertDialogAction
              disabled={submitting}
              onClick={(event) => {
                event.preventDefault();
                void dispatch();
              }}
            >
              {submitting && <Loader2 className="size-4 animate-spin" aria-hidden="true" />}
              配布する
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={forceOpen} onOpenChange={setForceOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {version ? `v${version} を手動でiOSへ配布しますか？` : "手動でiOSへ配布しますか？"}
            </AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="flex flex-col gap-1">
                <span>対象のmainコミット：{sha.slice(0, 7)}</span>
                <span className="text-amber-700 dark:text-amber-400">
                  この版は「iOS更新不要」と判定されています。判定を飛ばして、署名・ビルド・アップロードを行います。
                </span>
                <span>完了後、TestFlightの内部グループへ配布されます。</span>
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          {actionError && <p className="text-destructive text-sm">{actionError}</p>}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={submitting}>キャンセル</AlertDialogCancel>
            <AlertDialogAction
              disabled={submitting}
              onClick={(event) => {
                event.preventDefault();
                void dispatch(true);
              }}
            >
              {submitting && <Loader2 className="size-4 animate-spin" aria-hidden="true" />}
              手動で配布する
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
  const detail = detailRun && detailOpen && (
    <IosRunProgressPanel
      run={detailRun}
      lastFetchedAt={lastFetchedAt}
      autoRefreshLabel={autoRefreshing ? `自動更新中（${AUTO_REFRESH_MS / 1000}秒）` : undefined}
    />
  );

  if (summary) {
    // この版の実行（失敗・完了の時刻と、失敗時の段階・理由を読む）。実行中は版を問わず走っているもの
    const versionRun = detailRun;
    const headline = describeIosDistributionHeadline(
      state,
      versionRun?.stages ?? null,
      data.latestDeliveredBuild
        ? { buildNumber: data.latestDeliveredBuild.buildNumber, version: data.latestDeliveredBuild.version ?? null }
        : null,
    );
    const tone = SUMMARY_TONE_CLASS[headline.tone];
    const reason = state.kind === "failed" ? versionRun?.notes[0] : undefined;
    const finishedAt =
      versionRun && versionRun.status === "completed" && (state.kind === "failed" || state.kind === "delivered")
        ? versionRun.updatedAt
        : null;
    // 内訳を開ける版は、見出し行と段階のバーのどこを押しても開閉する（#4929）。小さな「›」だけでは押しにくいため。
    // キーボード・読み上げは「›」のボタンで開閉し、ここは指・マウス向けの広い当たり判定として足す
    const expandable = Boolean(detailRun) && state.kind !== "not-needed";
    function toggleFromCard(event: React.MouseEvent<HTMLDivElement>) {
      const target = event.target as Element;
      // ダイアログはポータル越しにクリックが伝わるので、カードの外のDOMからのクリックは数えない。
      // 中のボタン・リンクは、それぞれの動作だけをさせる
      if (!event.currentTarget.contains(target) || target.closest("button, a")) return;
      setDetailToggle(!detailOpen);
    }
    return (
      <section
        aria-label="iOS配布"
        className={cn("flex min-w-0 flex-col rounded-md border text-xs", tone.box, className)}
        data-testid="ios-distribution-summary"
        data-tone={headline.tone}
      >
        <div
          className={cn(
            "flex min-w-0 flex-col gap-1 rounded-md px-2.5 py-1",
            expandable && "cursor-pointer hover:bg-muted/50",
          )}
          onClick={expandable ? toggleFromCard : undefined}
          data-testid="ios-distribution-summary-head"
        >
          <div className="flex min-w-0 items-center gap-x-2 whitespace-nowrap">
            <span className="inline-flex shrink-0 items-center gap-1 font-medium">
              <Smartphone className={cn("size-3.5", tone.icon)} aria-hidden="true" />
              iOS配布
            </span>
            <span className={cn("min-w-0 truncate", tone.text)} title={headline.text}>
              {headline.text}
            </span>
            <span className="shrink-0 text-muted-foreground">
              {[
                state.kind === "not-needed" && data.latestDeliveredBuild?.version
                  ? `v${data.latestDeliveredBuild.version.replace(/^v/, "")}`
                  : version
                    ? `v${version}`
                    : null, finishedAt ? formatMonthDayTime(finishedAt) : null]
                .filter(Boolean)
                .map((item, index) => (
                  <span key={index} className="mr-3">
                    {item}
                  </span>
                ))}
            </span>
            <span className="ml-auto flex shrink-0 items-center">
              {expandable && (
                <button
                  type="button"
                  onClick={() => setDetailToggle(!detailOpen)}
                  aria-expanded={detailOpen}
                  className="inline-flex size-6 items-center justify-center rounded text-muted-foreground hover:text-foreground"
                  title={detailOpen ? "実行の内訳を閉じる" : "実行の内訳を開く"}
                  aria-label={detailOpen ? "実行の内訳を閉じる" : "実行の内訳を開く"}
                >
                  {detailOpen ? (
                    <ChevronDown className="size-3.5" aria-hidden="true" />
                  ) : (
                    <ChevronRight className="size-3.5" aria-hidden="true" />
                  )}
                </button>
              )}
              <Button
                size="sm"
                variant="ghost"
                className="h-6 px-1.5 text-xs"
                onClick={refresh}
                disabled={isLoading}
                aria-label="iOS配布の状態を更新"
              >
                <RefreshCw className={isLoading ? "size-3 animate-spin" : "size-3"} aria-hidden="true" />
              </Button>
            </span>
          </div>
          {headline.stages && (
            <IosDistributionStageBar stages={headline.stages} notDistributed={headline.notDistributed} thin />
          )}
        </div>
        {/* 操作や理由があるときだけ足す行。実行ログへのリンクは開いた内訳の中にある */}
        <div className="hidden min-w-0 flex-col gap-1 px-2.5 pb-1.5 has-[>:not(:empty)]:flex">
          {reason && <p className="min-w-0 break-words">{reason}</p>}
          {(error || actionError) && <p className="text-destructive">{error ?? actionError}</p>}
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 empty:hidden">
            {dispatchButtons}
            {versionRun && state.kind === "not-needed" && (
              <GithubReferenceLink
                href={versionRun.htmlUrl}
                className="text-muted-foreground underline underline-offset-2 hover:text-foreground"
              >
                判定の詳細
              </GithubReferenceLink>
            )}
          </div>
          {detail}
        </div>
        {dialogs}
      </section>
    );
  }

  return (
    <div className="mt-1 flex max-w-2xl flex-col gap-1 rounded border border-dashed px-2 py-1.5 text-xs">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <Smartphone className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        <span className="font-medium">iOS配布</span>
        {label}
        {dispatchButtons}
        {detailRun && (
          <button
            type="button"
            onClick={() => setDetailToggle(!detailOpen)}
            aria-expanded={detailOpen}
            className="inline-flex shrink-0 items-center rounded p-0.5 text-muted-foreground hover:text-foreground"
            title={detailOpen ? "実行の内訳を閉じる" : "実行の内訳を開く"}
            aria-label={detailOpen ? "実行の内訳を閉じる" : "実行の内訳を開く"}
          >
            {detailOpen ? (
              <ChevronDown className="size-3.5" aria-hidden="true" />
            ) : (
              <ChevronRight className="size-3.5" aria-hidden="true" />
            )}
          </button>
        )}
        <Button
          size="sm"
          variant="ghost"
          className="ml-auto h-6 px-1.5 text-xs"
          onClick={refresh}
          disabled={isLoading}
          aria-label="iOS配布の状態を更新"
        >
          <RefreshCw className={isLoading ? "size-3 animate-spin" : "size-3"} aria-hidden="true" />
        </Button>
      </div>
      {(error || actionError) && <p className="text-destructive">{error ?? actionError}</p>}
      {detail}
      {state.kind === "not-needed" && shaRun && (
        <GithubReferenceLink href={shaRun.htmlUrl} className="self-start underline underline-offset-2">
          判定の詳細を開く
        </GithubReferenceLink>
      )}

      {dialogs}
    </div>
  );
}
