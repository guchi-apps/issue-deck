"use client";

import { isAutoPublishRunning } from "@/lib/release-autopilot-view";
import type { AutoPublishDetail } from "@/lib/release-autopilot-details";
import { useEffect, useMemo, useState } from "react";
import { Loader2, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { formatMonthDayTime, formatTimeOfDay } from "@/lib/format-date-time";
import { isRcReleaseCandidateHeadRef, isReleaseCandidateHeadRef } from "@/lib/release-branch";
import { useReleaseRc } from "@/hooks/use-release-rc";
import { ReleaseRcVerificationEvidence } from "@/components/dashboard/release-rc-evidence";
import { autoPublishViewOf, ReleaseAutoPublishCard, ReleaseAutoPublishCardSkeleton } from "@/components/dashboard/release-auto-publish-card";
import { ReleaseReadOnlyContext, ReleaseWaiverPlacementContext } from "@/components/dashboard/release-read-only";
import { ReleaseRcBlockerCard } from "@/components/dashboard/release-rc-blocker-card";
import { ReleaseRcFinalizePanel } from "@/components/dashboard/release-rc-finalize";
import { canShowRcCancel, ReleaseRcCancel } from "@/components/dashboard/release-rc-cancel";
import { ReleaseDevelopSyncNotice } from "@/components/dashboard/release-develop-sync";
import { ReleaseRcIdentity, ReleaseRcLegacyNotice, ReleaseRcRevisionHistory } from "@/components/dashboard/release-rc-identity";

import { decidePublishForPullRequest, ReleasePublishAction } from "@/components/dashboard/release-publish-action";
import { JourneyMoreActions, ReleaseJourneyNow, ReleaseJourneySteps } from "@/components/dashboard/release-journey";
import {
  rcBlockerOf,
  ReleaseContentsList,
  ReleaseFixHistory,
  ReleaseFixSummary,
  useReleaseFixOverview,
} from "@/components/dashboard/release-fix-panel";
import { ReleaseReviewSections } from "@/components/dashboard/release-review-sections";
import { decideAutoProceedMode, ReleaseAutoProceedPanel } from "@/components/dashboard/release-auto-proceed-panel";
import { useNow } from "@/hooks/use-now";
import { useReferenceNavigation } from "@/hooks/use-reference-navigation";
import { useReleaseCandidates } from "@/hooks/use-release-candidates";
import { useReleaseChanges } from "@/hooks/use-release-changes";
import { useReleaseVerification } from "@/hooks/use-release-verification";
import { buildMergeChecks, cellsFromSummary, type MergeCheckItem, type MergeCheckTone } from "@/lib/pull-request-merge-checks";
import { buildReleaseCheckCells } from "@/lib/release-candidate-checks";
import { resolvePullRequestJourney } from "@/lib/release-journey";
import { decideAiReviewWaiverPlacement, shouldSurfaceAiReviewWaiver } from "@/lib/release-rc-action";
import { importedRevisionByPr } from "@/lib/release-contents";
import { PENDING_CONFLICT_PUBLISH_NOTE } from "@/lib/release-finalize";
import { cn } from "@/lib/utils";
import { Skeleton } from "@/components/ui/skeleton";
import type { PullRequestSummary } from "@/types/pull-request";

/**
 * 本番PR詳細の上部に出すか（#4428）。開いている固定済みのリリース候補（旧方式`release-main/…`・新方式`release-rc/…`。#4495）だけ。
 * マージ済み・クローズ済み・旧世代（head=develop）は従来の詳細のまま
 */
export function isOpenReleaseCandidate(pullRequest: PullRequestSummary): boolean {
  return (
    pullRequest.kind === "release" &&
    !pullRequest.merged &&
    pullRequest.state === "open" &&
    isReleaseCandidateHeadRef(pullRequest.headRef)
  );
}

const TONE_TEXT: Record<MergeCheckTone, string> = {
  ok: "text-green-700 dark:text-green-400",
  warn: "text-amber-700 dark:text-amber-400",
  bad: "text-destructive",
  run: "text-blue-700 dark:text-blue-400",
  muted: "text-muted-foreground",
};

/** この画面で出す名前。「競合」「iOS」だけでは何の確認か分からないため言い換える（#5782。PR一覧の短い表示は変えない） */
const CHECK_LABEL: Partial<Record<MergeCheckItem["key"], string>> = {
  conflict: "mainとのコンフリクト",
  mac: "iOSアプリのビルド確認",
};

const DETAIL_STATE: Record<MergeCheckTone, AutoPublishDetail["state"]> = {
  ok: "done",
  warn: "warn",
  bad: "failed",
  run: "running",
  muted: "waiting",
};

/** 4つの枠を出さない間に、進捗カードの内訳へ移す行（統合・全体はカードが持っている。#5782） */
function pullRequestDetailsOf(checks: MergeCheckItem[]): AutoPublishDetail[] {
  return checks
    .filter((check) => check.key === "conflict" || check.key === "mac")
    .map((check) => ({
      label: check.shortLabel,
      state: DETAIL_STATE[check.tone],
      value: check.state,
      note: check.tone === "warn" || check.tone === "bad" ? check.reason : null,
    }));
}

/**
 * 本番PR詳細の「現在候補の検証」（4チェック（統合・全体・競合・iOS）。#4366の判定をそのまま使う）。
 *
 * 一覧・通常PR詳細の並び（`PullRequestMergeChecks`）とは別に、**利用できる幅で列数を変える**。
 * スマホ・狭い詳細ペインは2列×3段、中くらいは3列×2段、十分な幅では6列（コンテナ幅で判定するので、
 * PCで詳細ペインが狭いときも詰め込まない）。各項目を押すと理由・対象・根拠を開く。
 * 共通結果（統合・全体・iOS）は**このリリースPR自身**を候補として読み、別の候補の結果で代用しない。
 */
function useReleaseCandidateChecks(pullRequest: PullRequestSummary): MergeCheckItem[] {
  const source = useReleaseCandidates(pullRequest.repositoryFullName);
  const now = useNow(5_000, source.status === "loaded" && source.candidates.length > 0);
  const release = buildReleaseCheckCells({
    source,
    pullRequestNumber: pullRequest.number,
    selectedNumber: pullRequest.number,
    nowMs: now ?? 0,
  });
  // 自分自身が候補として見つからないとき、別の候補（古い候補など）の結果を現在値として出さない。
  // 読み込み中・取得失敗は、その表示（取得中・取得不可）をそのまま出す（#5774）
  const useAsIs = source.status !== "loaded" || release.candidate?.number === pullRequest.number;
  // リリースPR自身にはCI・コードレビューが無く常に未実施になるため出さない（#4859）
  return buildMergeChecks({ ...cellsFromSummary(pullRequest), release })
    .filter((c) => c.key !== "ci" && c.key !== "code")
    .map(withPublishNoteOnPendingConflict)
    .map((check) => (useAsIs || !check.common ? check : unavailable(check)))
    .map((check) => ({ ...check, shortLabel: CHECK_LABEL[check.key] ?? check.shortLabel }));
}

function ReleaseCandidateChecks({ checks }: { checks: MergeCheckItem[] }) {
  const [openKey, setOpenKey] = useState<string | null>(null);
  const open = checks.find((check) => check.key === openKey) ?? null;

  return (
    <div className="@container" data-testid="release-candidate-checks">
      <div className="grid grid-cols-2 gap-1.5 @3xl:grid-cols-4">
        {checks.map((check) => (
          <CheckButton
            key={check.key}
            check={check}
            expanded={openKey === check.key}
            onToggle={() => setOpenKey(openKey === check.key ? null : check.key)}
          />
        ))}
      </div>
      {open && <CheckDetail check={open} />}
    </div>
  );
}

export { PENDING_CONFLICT_PUBLISH_NOTE };

/**
 * 競合が「確認中」のとき、公開承認が判定待ちで押せないことが分かる理由文に差し替える（#5178・#5305）
 */
function withPublishNoteOnPendingConflict(check: MergeCheckItem): MergeCheckItem {
  if (check.key !== "conflict" || check.state !== "確認中") return check;
  return { ...check, reason: PENDING_CONFLICT_PUBLISH_NOTE };
}

/** 候補の取得結果にこのPRが無いときの共通結果。成功・失敗のどちらとも扱わない */
function unavailable(check: MergeCheckItem): MergeCheckItem {
  return {
    ...check,
    mark: "–",
    state: "結果なし",
    tone: "muted",
    reason: "このPRの検証結果がありません（別の候補の結果は使いません）",
    evidence: null,
  };
}

function CheckButton({ check, expanded, onToggle }: { check: MergeCheckItem; expanded: boolean; onToggle: () => void }) {
  return (
    <button
      type="button"
      aria-expanded={expanded}
      aria-label={`${check.fullName}: ${check.state}`}
      onClick={onToggle}
      className={cn(
        "flex min-h-12 min-w-0 flex-col items-start justify-center rounded-md border px-2.5 py-1 text-left hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
        expanded && "bg-muted",
      )}
    >
      <span className="text-sm leading-5 text-muted-foreground">{check.shortLabel.replace("〔共通〕", "")}</span>
      <span className={cn("text-sm leading-5 font-bold", TONE_TEXT[check.tone])}>
        <span aria-hidden="true">{check.mark}</span> {check.state}
      </span>
    </button>
  );
}

function CheckDetail({ check }: { check: MergeCheckItem }) {
  return (
    <div role="group" aria-label={`${check.fullName}の詳細`} className="mt-1.5 rounded-md border bg-muted/30 px-3 py-2 text-xs">
      <p className="font-semibold">{check.fullName}</p>
      <dl className="mt-1 grid grid-cols-[5rem_1fr] gap-x-2 gap-y-0.5">
        <dt className="text-muted-foreground">状態</dt>
        <dd className={cn("font-bold", TONE_TEXT[check.tone])}>
          <span aria-hidden="true">{check.mark}</span> {check.state}
        </dd>
        <dt className="text-muted-foreground">判定対象</dt>
        <dd className="min-w-0 break-words">{check.target}</dd>
        <dt className="text-muted-foreground">理由・指摘</dt>
        <dd className="min-w-0 break-words">{check.reason ?? "なし"}</dd>
      </dl>
      {check.common && <p className="mt-1 text-muted-foreground">根拠（指摘本文・ログ・再実行）は下の「リリースの検証」の各区分で確認できます。</p>}
    </div>
  );
}

/**
 * 本番PR詳細の上部（#4428）。**現在状態＋次の主操作 → 現在候補の検証 → 今回リリースする変更 → 詳細・履歴**
 * の順に並べる。状態の判定は#4398の`describeFixOverview`、マージの可否は#4390の判定を持つ
 * `PullRequestMergeButton`をそのまま使い、ここでは並べ方だけを持つ。
 *
 * 修正の操作が要る間（指摘あり・修正の開始・判断待ちなど）は修正の操作を主操作にし、マージのボタンは出さない。
 * 修正の操作が無いときだけ「本番公開へ進む」を置く（押すと既存の本番マージ確認を必ず通る）。
 * 検証中・準備中はボタン自身が理由付きで押せなくなる。
 */
export function ReleasePullRequestOverview({
  pullRequest,
  onMerged,
}: {
  pullRequest: PullRequestSummary;
  onMerged: () => void;
}) {
  const [reloadToken, setReloadToken] = useState(0);
  const { repositoryFullName, number, headRef } = pullRequest;
  const changes = useReleaseChanges(repositoryFullName, true, number, reloadToken, false);
  // リリース候補（#4495）。新方式は候補ID・revision、旧方式は識別と移行の導線を出す
  const rc = useReleaseRc(repositoryFullName, number, true, reloadToken);
  const rcCandidate = isRcReleaseCandidateHeadRef(headRef) ? (rc.overview?.candidate ?? null) : null;
  const { verification, error, settledToken: verificationSettled } = useReleaseVerification(
    repositoryFullName,
    number,
    true,
    reloadToken,
    isAutoPublishRunning(rcCandidate),
  );
  const legacy = rc.overview?.legacy?.prNumber === number ? rc.overview.legacy : null;
  // 新方式の候補のブランチなのに、候補の取得結果がまだ届いていない間（失敗は含めない）
  const rcPending = isRcReleaseCandidateHeadRef(headRef) && rc.overview === null && rc.error === null;
  // 新方式の候補で、候補の記録がまだ無い（読み込み中・取得失敗）。新旧・工程が決まらないので操作を出さない（#5774）
  const rcUnknown = isRcReleaseCandidateHeadRef(headRef) && rc.overview === null;
  // 公開できる工程か（#4635）。サーバーのマージAPIと同じ判定。旧方式はundefined、取得前はnull（推測で公開可にしない）
  const publishDecision = decidePublishForPullRequest(pullRequest, rc.overview);
  const publishBlock = publishDecision && !publishDecision.ok ? { next: publishDecision.next, message: publishDecision.message } : null;
  // 候補へ取り込んだPR（#5469）。cherry-pickで足すので、差分に載っていても「元から含む」と分けて出す
  const importedPrs = useMemo(
    () => [...importedRevisionByPr(rcCandidate?.revisions ?? [])].map(([prNumber, revision]) => ({ number: prNumber, revision })),
    [rcCandidate],
  );
  const state = useReleaseFixOverview({
    repositoryFullName,
    pullRequestNumber: number,
    verification,
    verificationError: error,
    changes,
    reloadToken,
    publishBlock,
    autoStopped: rcCandidate?.autoPublish?.active === false || Boolean(rc.overview?.finalization?.current?.ciFailure),
    headRef,
    importedPrs,
  });
  const { openPullRequest } = useReferenceNavigation();
  // 修正の記録を読むまでは、表示中の結果が修正前のものか分からないので現在の結果として使わない（#5774）
  const currentVerification = state.previousResults || state.seriesPending ? null : verification;
  // 工程はPR一覧と同じ入力（`releaseChecks`）から作る（#5076）。候補の記録だけは、操作後・進行中に取り直す
  // 候補の状況（`useReleaseRc`）の新しい値で置き換え、承認の直後に古い「公開承認待ち」が残らないようにする
  const journey = resolvePullRequestJourney(
    rc.overview && pullRequest.releaseChecks
      ? {
          ...pullRequest,
          releaseChecks: {
            ...pullRequest.releaseChecks,
            rc: rc.overview.journeyFacts !== undefined ? rc.overview.journeyFacts : (pullRequest.releaseChecks.rc ?? null),
            unavailableParts: [
              ...(pullRequest.releaseChecks.unavailableParts ?? []).filter((part) => part !== "rc"),
              ...(rc.overview.journeyFactsUnavailable ? (["rc"] as const) : []),
            ],
          },
        }
      : pullRequest,
    rc.error ? { failed: true } : null,
  );
  const manualPublish =
    journey && publishDecision?.ok ? (
      <ReleasePublishAction pullRequest={pullRequest} decision={publishDecision} onMerged={onMerged} variant="outline" label="承認せずに本番公開へ進む" />
    ) : null;
  const reload = () => setReloadToken((n) => n + 1);
  // 「状態を取り直す」の反応と結果（#5478）。押した回の取得（候補・検証・反映内容）がそろって終わるまで「取得中」にする
  const [refresh, setRefresh] = useState<{ token: number; before: string } | null>(null);
  const [refreshResult, setRefreshResult] = useState<{ kind: "changed" | "same" | "failed"; at: string; message?: string } | null>(null);
  const snapshot = JSON.stringify([rc.overview, verification]);
  const refreshError = rc.error ?? error ?? changes.error;
  useEffect(() => {
    if (!refresh) return;
    if (rc.settledToken < refresh.token || verificationSettled < refresh.token || changes.isLoading) return;
    // 完了の知らせは取得側の状態（トークン・読み込み中）から届くので、ここで結果へ確定する
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setRefresh(null);
    setRefreshResult(
      refreshError
        ? { kind: "failed", at: new Date().toISOString(), message: refreshError }
        : { kind: snapshot === refresh.before ? "same" : "changed", at: new Date().toISOString() },
    );
  }, [refresh, snapshot, rc.settledToken, verificationSettled, changes.isLoading, refreshError]);
  const refreshing = refresh !== null;
  const startRefresh = () => {
    if (refreshing) return;
    setRefreshResult(null);
    setRefresh({ token: reloadToken + 1, before: snapshot });
    reload();
  };
  // 本番公開の全自動の候補は、工程と操作をカードにまとめる。動いている間（mainマージ前）は手動の操作を出さない
  const autoNow = useNow(30_000, Boolean(rcCandidate?.autoPublish));
  const autoView = autoPublishViewOf(rcCandidate, currentVerification, autoNow);
  const hideManual = autoView?.hideManual === true;
  // 自動公開が順調な間は、状態の表示を進捗カード1つにする（#5782）
  const autoRunning = autoView?.mode === "running";
  const candidateChecks = useReleaseCandidateChecks(pullRequest);
  // 新方式の候補では、修正の自動継続の入口を「おまかせで公開承認まで進める」1つにする（#5138・#5369）。
  // 自動修正で解消できない要確認（指摘0件）のときは、ボタンでなく再実行・判断への案内を出す
  const autoProceedMode =
    rcCandidate !== null && autoView === null && currentVerification !== null
      ? decideAutoProceedMode(currentVerification, state.completionRun?.active ?? false)
      : null;
  const autoProceed = autoProceedMode === "table" || autoProceedMode === "start";
  // 新方式の候補で工程が出ている間は、状態・次の手を「いま・担当・次」に一本化する（#5290）
  const unified = rcCandidate !== null && journey !== null && autoView === null;
  const finalization = rc.overview?.finalization ?? null;
  // 全体レビューが合格していない候補の「結果を承知で公開へ進む」は、主操作ではないので「その他の操作」へ置く（#5290）
  const waiverStart =
    unified && finalization !== null && rcCandidate.phase === "review" && rcCandidate.finalizeContract?.requiresAiReviewWaiver === true &&
    finalization.caller.supported &&
    // 公開準備の失敗で戻った候補は、その理由を公開準備の欄で見せるため従来どおりに出す
    finalization.current === null &&
    finalization.approval == null;
  // 全体レビューが最後まで行えなかった・指摘0件で未確認のまま止まったときは、折りたたみに隠さず表に出す（#5709）。
  // 直す対象が無く、再実行で解消しなければ待つ以外に道が無いと読まれていたため。指摘があるときは修正を優先して従来どおり
  const waiverSurfaced =
    waiverStart &&
    verification !== null &&
    shouldSurfaceAiReviewWaiver({ state: verification.aiReview.state, findingsCount: verification.aiReview.findings.length });
  const waiverInMore = waiverStart && !waiverSurfaced;
  const cancelInMore = unified && canShowRcCancel(rcCandidate);
  const moreCount = (manualPublish ? 1 : 0) + (waiverInMore ? 1 : 0) + (cancelInMore ? 1 : 0);
  // 修正系列のために公開承認へ進めないときは、理由と次の操作を最上部のカード1つにする（#5864）
  const blocker = !hideManual && !rcUnknown && !autoRunning ? rcBlockerOf(state, rcCandidate?.phase ?? null, verification) : null;
  // 承知で公開へ進むボタンが画面のどこにあるか。無ければ全体レビュー欄でも案内しない（#5864）
  const waiverPlacement = decideAiReviewWaiverPlacement({
    candidate: rcCandidate,
    finalization,
    mergeable: pullRequest.mergeable,
    hidden: hideManual || rcUnknown,
    placement: waiverSurfaced && autoView === null ? "top" : waiverStart && autoView === null ? "more" : "panel",
  });
  const refreshControls = journey && (
    <>
      <Button type="button" variant="outline" size="sm" disabled={refreshing} aria-busy={refreshing} onClick={startRefresh} data-testid="release-journey-refresh">
        {refreshing ? <Loader2 className="animate-spin" aria-hidden /> : <RefreshCw aria-hidden />}
        {refreshing ? "取得中…" : refreshResult?.kind === "failed" ? "もう一度取り直す" : "状態を取り直す"}
      </Button>
      {refreshResult && (
        <span
          role="status"
          className={cn("basis-full break-words text-[11px]", refreshResult.kind === "failed" ? "text-destructive" : "text-muted-foreground")}
          data-testid="release-journey-refresh-result"
        >
          {refreshResult.kind === "failed"
            ? `取得に失敗しました: ${refreshResult.message}。表示は前回の取得のままです`
            : refreshResult.kind === "same"
              ? `変更はありません${journey.updatedAt ? `（記録の更新 ${formatMonthDayTime(journey.updatedAt)}）` : ""}`
              : `最新の状態を取得しました（${formatTimeOfDay(refreshResult.at)}）`}
        </span>
      )}
    </>
  );
  const moreActions = (
    <JourneyMoreActions count={moreCount}>
      {waiverInMore && finalization && rcCandidate && (
        <ReleaseRcFinalizePanel
          candidate={rcCandidate}
          finalization={finalization}
          repositoryFullName={repositoryFullName}
          onChanged={rc.reload}
          mergeable={pullRequest.mergeable}
          variant="action"
        />
      )}
      {manualPublish}
      {cancelInMore && rcCandidate && <ReleaseRcCancel candidate={rcCandidate} repositoryFullName={repositoryFullName} onChanged={rc.reload} inline />}
    </JourneyMoreActions>
  );
  const autoProceedPanel = autoProceedMode !== null && currentVerification && (
    <ReleaseAutoProceedPanel
      repositoryFullName={repositoryFullName}
      pullRequestNumber={number}
      verification={currentVerification}
      onRunStarted={state.setCompletionRun}
      onReload={reload}
      manualHref="#release-candidate-verification"
    />
  );

  return (
    <ReleaseReadOnlyContext.Provider value={hideManual || rcUnknown}>
    <ReleaseWaiverPlacementContext.Provider value={waiverPlacement}>
    <div className="-mx-4 flex flex-col gap-3 border-b px-4 py-4 text-xs" data-testid="release-pull-request-overview">
      {/* 正式タイトルとリポジトリ名は共通詳細の見出しが持つ（#4463）。ここはブランチ情報だけを出す */}
      {rcCandidate ? (
        <ReleaseRcIdentity candidate={rcCandidate} compact={journey !== null} />
      ) : rcPending ? (
        <div className="flex flex-col gap-1" data-testid="release-rc-identity-skeleton" aria-busy="true">
          <Skeleton className="h-5 w-40" />
          <Skeleton className="h-3.5 w-3/4" />
        </div>
      ) : (
        <p className="break-words text-xs text-muted-foreground">
          {headRef} → {pullRequest.baseRef}
        </p>
      )}
      {rc.overview && legacy && (
        <ReleaseRcLegacyNotice overview={rc.overview} legacy={legacy} repositoryFullName={repositoryFullName} onChanged={rc.reload} />
      )}

      <section aria-label="現在の状態と次の操作" className="flex flex-col gap-3 rounded-[10px] border bg-card p-3.5 text-xs">
        {/* 新方式の候補は、ブランチ画面・PR一覧と同じ工程と「いま・担当・次」を先頭に出す（#5076）。主操作は1つで、
            承認を経ない手動の公開は「その他の操作」へ下げる（承認そのもののボタンは下の「公開準備」にある） */}
        {blocker && (
          <ReleaseRcBlockerCard
            state={state}
            blocker={blocker}
            footer={
              journey && autoView === null ? (
                <>
                  {refreshControls}
                  {moreActions}
                </>
              ) : null
            }
          />
        )}
        {journey && autoView === null && !rcUnknown && (
          <div className="flex flex-col gap-2 text-xs" data-testid="release-pull-request-journey">
            <ReleaseJourneySteps journey={journey} hideChecks={rcCandidate !== null} />
            {/* 止まっている間は、状態と次の手を上のカードに一本化する（#5864） */}
            {!blocker && (
              <ReleaseJourneyNow
                journey={journey}
                action={refreshControls}
                link={
                  journey.headline?.key === "approve" && journey.owner === "user" && rc.overview?.finalization ? (
                    <a href="#release-rc-finalize" className="text-primary hover:underline">
                      下の「公開準備」で{journey.headline.label === "公開承認待ち" ? "公開承認する" : "承認し直す"} ↓
                    </a>
                  ) : null
                }
                more={moreActions}
              />
            )}
            {waiverSurfaced && finalization && (
              // 開始できないとき（`canStart`でない）は部品がnullを返すので、枠は部品の側に持たせず空の枠を出さない
              <ReleaseRcFinalizePanel
                candidate={rcCandidate}
                finalization={finalization}
                repositoryFullName={repositoryFullName}
                onChanged={rc.reload}
                mergeable={pullRequest.mergeable}
                variant="action"
              />
            )}
          </div>
        )}
        {rcUnknown &&
          (rc.error ? (
            <div className="flex flex-wrap items-center gap-2" data-testid="release-rc-unavailable">
              <p role="alert" className="break-words text-destructive">
                {rc.error}。確認できるまで本番公開の操作は出しません。
              </p>
              <Button type="button" variant="outline" size="sm" onClick={rc.reload}>
                もう一度取得
              </Button>
            </div>
          ) : (
            <ReleaseAutoPublishCardSkeleton />
          ))}
        {rcCandidate && autoView && (
          <>
            <ReleaseAutoPublishCard
              candidate={rcCandidate}
              repositoryFullName={repositoryFullName}
              verification={currentVerification}
              finalization={rc.overview?.finalization ?? null}
              onChanged={rc.reload}
              pullRequestDetails={pullRequestDetailsOf(candidateChecks)}
            />
            <Button type="button" variant="outline" size="sm" className="w-fit" disabled={refreshing} aria-busy={refreshing} onClick={startRefresh}>
              {refreshing ? <Loader2 className="animate-spin" aria-hidden /> : <RefreshCw aria-hidden />}
              {refreshing ? "取得中…" : "状態を取り直す"}
            </Button>
          </>
        )}
        {autoProceedPanel &&
          (blocker ? (
            <details data-testid="release-rc-blocker-auto-proceed">
              <summary className="cursor-pointer text-muted-foreground hover:text-foreground">指摘の一括判定・自動で進める</summary>
              <div className="mt-1.5">{autoProceedPanel}</div>
            </details>
          ) : (
            autoProceedPanel
          ))}
        {!hideManual && !rcUnknown && (
        <ReleaseFixSummary
          state={state}
          showPhases
          primaryAsSecondary={autoProceed || autoView !== null}
          hideSummary={unified}
          blockerShown={blocker !== null}
          hideFixEntry={unified && autoProceed}
          completionAsSecondary={autoView !== null || autoProceed || (journey !== null && !(journey.headline?.key === "verify" && journey.owner === "user"))}
          extraAction={
            journey ? null : (
              <div className="pt-1">
                <ReleasePublishAction pullRequest={pullRequest} decision={publishDecision} onMerged={onMerged} />
              </div>
            )
          }
        />
        )}
      </section>

      {/* 公開準備は状態と主操作の直後に置く（合格後の主操作は「公開準備へ進む」。#4635） */}
      {/* 結果を承知で進む開始だけの間は「その他の操作」に置いたので、ここには出さない（#5290） */}
      {rcCandidate && finalization && !waiverStart && !hideManual && (
        <ReleaseRcFinalizePanel
          candidate={rcCandidate}
          finalization={finalization}
          repositoryFullName={repositoryFullName}
          onChanged={rc.reload}
          mergeable={pullRequest.mergeable}
          deferUntilStarted={unified}
          resumeInCard={autoView?.mode === "stopped" && autoView.resume !== null}
        />
      )}

      {/* 取得前は、取得後に挿入される公開準備の欄と同じ高さの枠を先に置き、下の欄が跳ねないようにする（#5403） */}
      {rcPending && (
        <section aria-label="公開準備を読み込み中" aria-busy="true" className="flex flex-col gap-2 rounded-[10px] border bg-card p-3.5" data-testid="release-rc-finalize-skeleton">
          <Skeleton className="h-4 w-24" />
          <Skeleton className="h-3 w-3/4" />
          <Skeleton className="h-14 w-full" />
          <Skeleton className="h-8 w-48" />
        </section>
      )}

      {/* 公開後のdevelop同期は、本番公開の結果とは別の欄として出す（#4641） */}
      {rcCandidate && !cancelInMore && <ReleaseRcCancel candidate={rcCandidate} repositoryFullName={repositoryFullName} onChanged={rc.reload} />}
      {rcCandidate && rc.overview?.developSync && (
        <ReleaseDevelopSyncNotice repositoryFullName={repositoryFullName} sync={rc.overview.developSync} onChanged={rc.reload} />
      )}

      <section id="release-candidate-verification" aria-label="現在候補の検証" className="flex scroll-mt-4 flex-col gap-2 rounded-[10px] border bg-card p-3.5">
        <h3 className="text-sm font-semibold">現在候補の検証</h3>
        {state.seriesPending ? (
          <p className="text-muted-foreground">検証結果を読み込み中...</p>
        ) : state.previousResults ? (
          // 修正後の候補が未作成・取得中の間は、旧候補の成功や指摘を現在値として代用しない（#4428）
          <p className="text-muted-foreground">
            修正を反映したリリース候補はまだできていません（修正前の結果は下の履歴にあります）。
          </p>
        ) : autoRunning || rcPending ? null : (
          <ReleaseCandidateChecks checks={candidateChecks} />
        )}
        <ReleaseReviewSections
          repositoryFullName={repositoryFullName}
          pullRequestNumber={number}
          headRef={headRef}
          verification={state.seriesPending ? null : verification}
          verificationError={error}
          changes={changes}
          onReload={reload}
          onOpenPullRequest={(n) => openPullRequest(`${repositoryFullName}#${n}`)}
          hideOverview
          hideGuidance={unified || rcPending}
          autoRunning={autoRunning}
          previousResults={state.previousResults}
        />
        {/* バンプ前の対象は見出しのbase/headと同じなので、バンプ後の記録ができてから出す（#5290） */}
        {rcCandidate && finalization?.current?.status === "applied" && (
          <ReleaseRcVerificationEvidence candidate={rcCandidate} finalization={finalization.current} />
        )}
      </section>

      <section aria-label="今回リリースする変更" className="rounded-[10px] border bg-card p-3.5">
        <ReleaseContentsList state={state} rcPhase={rcCandidate?.phase ?? null} onRcChanged={rc.reload} />
      </section>

      {/* 並びは 状態と次の操作 → 候補共通検証 → 公開対象 → 履歴（#4560） */}
      {/* 最初のrevisionだけの間は見出しの内容と同じなので出さない（#5290） */}
      {rcCandidate && rcCandidate.revisions.length > 1 && <ReleaseRcRevisionHistory candidate={rcCandidate} />}

      {state.list && state.list.length > 0 && (
        <section aria-label="修正の履歴" className="overflow-hidden rounded-[10px] border bg-card">
          <ReleaseFixHistory state={state} />
        </section>
      )}
    </div>
    </ReleaseWaiverPlacementContext.Provider>
    </ReleaseReadOnlyContext.Provider>
  );
}
