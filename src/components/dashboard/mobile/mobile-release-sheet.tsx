"use client";

import { isAutoPublishRunning } from "@/lib/release-autopilot-view";
import { useMemo, useState } from "react";
import { isLegacyReleaseCandidateHeadRef, isRcReleaseCandidateHeadRef } from "@/lib/release-branch";
import { useReleaseRc } from "@/hooks/use-release-rc";
import { ReleaseBlockNotice } from "@/components/dashboard/release-block-notice";
import { useReleaseStartMode } from "@/hooks/use-release-start-mode";
import { ReleaseRcNextStep } from "@/components/dashboard/release-rc-next-step";
import { ConnectedReleaseAutoProceedPanel } from "@/components/dashboard/release-auto-proceed-panel";
import { ReleaseRcCancel } from "@/components/dashboard/release-rc-cancel";
import { autoPublishViewOf, ReleaseAutoPublishCard, ReleaseAutoPublishCardSkeleton } from "@/components/dashboard/release-auto-publish-card";
import { ReleaseReadOnlyContext, ReleaseWaiverPlacementContext } from "@/components/dashboard/release-read-only";
import { ConnectedReleaseRcBlocker } from "@/components/dashboard/release-rc-blocker-card";
import { decideAiReviewWaiverPlacement } from "@/lib/release-rc-action";
import { useReleaseVerification } from "@/hooks/use-release-verification";
import { useNow } from "@/hooks/use-now";
import { ReleaseRcFinalizePanel } from "@/components/dashboard/release-rc-finalize";
import { ReleaseRcVerificationEvidence } from "@/components/dashboard/release-rc-evidence";
import { ReleaseRcIdentity, ReleaseRcLegacyNotice } from "@/components/dashboard/release-rc-identity";

import { Loader2, Rocket } from "lucide-react";

import { DeviceBuildInstructions } from "@/components/dashboard/device-build-instructions";
import { GithubReferenceLink } from "@/components/dashboard/github-reference-link";
import { ReleaseChangeList } from "@/components/dashboard/release-change-list";
import { ReleaseProgress } from "@/components/dashboard/release-progress";
import { ConnectedReleaseReviewSections } from "@/components/dashboard/release-review-sections";
import { PublishRepositoryScreen } from "@/components/dashboard/publish/publish-repository-screen";
import { usePublishFlow } from "@/hooks/use-publish-flow";
import { publishScreenHref } from "@/lib/publish-flow/branch";
import { useReleasePreparation } from "@/hooks/use-release-preparation";
import { PREP_OVERRIDE_CONFIRM_TEXT } from "@/lib/release-prep-state";
import { productionKindNotice } from "@/lib/release-production-stop";
import { ReleasePreparationAlert } from "@/components/dashboard/release-preparation-alert";
import { ReleaseRebuildHistoryPanel } from "@/components/dashboard/release-rebuild-history-panel";
import { ReleaseRebuildButton } from "@/components/dashboard/release-rebuild-button";
import { IosTestflightStatus } from "@/components/dashboard/ios-testflight-status";
import { WebviewIosInstructions } from "@/components/dashboard/webview-ios-instructions";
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
import { Checkbox } from "@/components/ui/checkbox";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { getDeviceBuildRepository } from "@/lib/device-build-repos";
import type { ReleaseStatus } from "@/hooks/use-release-status";
import {
  formatDevelopVersionDisplay,
  formatMainVersionDisplay,
} from "@/lib/github/release-version-display";
import { getWebviewIosRepository } from "@/lib/webview-ios-repos";
import type { Issue } from "@/types/issue";
import type { ConnectedRepository } from "@/types/repository";

const POST_MERGE_PHASES = new Set(["deploying", "verifying_production", "completed"]);

type MobileReleaseSheetProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  repository: ConnectedRepository;
  issues: Issue[];
  releaseStatus: ReleaseStatus | null;
  releaseStatusLoading: boolean;
  releaseStatusError: string | null;
  triggerRelease: (bumpKind?: undefined, allowFailedDeploy?: boolean) => Promise<boolean>;
  isTriggeringRelease: boolean;
};

export function MobileReleaseSheet({
  open,
  onOpenChange,
  repository,
  issues,
  releaseStatus,
  releaseStatusLoading,
  releaseStatusError,
  triggerRelease,
  isTriggeringRelease,
}: MobileReleaseSheetProps) {
  const [releaseConfirmOpen, setReleaseConfirmOpen] = useState(false);
  const [allowFailedDeploy, setAllowFailedDeploy] = useState(false);
  // 準備中・準備失敗は灰色に見せるが、確認のうえ起動できる（#4421。PCの個別ボタンと同じ挙動）
  const preparation = useReleasePreparation(repository.fullName, open);
  // 新方式の公開フロー（#5713）を使うリポジトリでは、旧方式の開始操作を出さない
  const publishFlow = usePublishFlow(repository.fullName, open);
  const prepUnknown = preparation.prepState === "unknown";
  const prepBlocked = preparation.prepState === "running" || preparation.prepState === "failed";
  const [allowPrepOverride, setAllowPrepOverride] = useState(false);
  // 新方式（候補を作成して検証）か旧方式かはcallerの対応で決まる（#4604。PCの個別ボタンと同じ判定）
  // 既存候補の確認・終了のあとに取り直す（#4628）
  const [startModeRefresh, setStartModeRefresh] = useState(0);
  const refreshStartMode = () => setStartModeRefresh((n) => n + 1);
  const startMode = useReleaseStartMode(repository.fullName, open, startModeRefresh);
  const startLoading = startMode === null;
  // リリース候補（#4495）の識別・公開準備。PCの本番PR詳細と同じ並びで出す（#4560）
  const releasePr = releaseStatus?.available && releaseStatus.phase === "release_pr_open" ? releaseStatus.releasePullRequest : null;
  // mainマージ後はリリースPRが一覧から消える（#5765）。見ていた候補のPR番号を覚えて完了まで追い、
  // 開き直したときは進行中の候補を読む。シートを閉じたら忘れる
  const [tracked, setTracked] = useState<{ repository: string; prNumber: number } | null>(null);
  const trackedPrNumber = open && tracked?.repository === repository.fullName ? tracked.prNumber : null;
  const rc = useReleaseRc(repository.fullName, releasePr?.number ?? trackedPrNumber, open && Boolean(releaseStatus?.available));
  const loadedCandidate = rc.overview?.candidate ?? null;
  // 候補の記録がまだ無い（読み込み中・取得失敗）間は、手動の操作を出さない（#5774）
  const rcUnknown = Boolean(releaseStatus?.available) && rc.overview === null;
  const rcReleasePrUnknown = rcUnknown && releasePr !== null && isRcReleaseCandidateHeadRef(releasePr.headRef ?? "");
  // 公開方式（新旧）が分かるまでは、旧方式の操作を出さない（#5774）
  const hideLegacyOperations = publishFlow.hidesLegacy || publishFlow.loadState !== "ready" || rcUnknown;
  const rcCandidate = releasePr
    ? isRcReleaseCandidateHeadRef(releasePr.headRef ?? "")
      ? loadedCandidate
      : null
    : loadedCandidate?.autoPublish && (loadedCandidate.phase === "creating" || POST_MERGE_PHASES.has(loadedCandidate.phase) || (trackedPrNumber !== null && loadedCandidate.prNumber === trackedPrNumber))
      ? loadedCandidate
      : null;
  const nextTrackedPrNumber = rcCandidate?.autoPublish ? rcCandidate.prNumber : null;
  if (!open && tracked !== null) setTracked(null);
  else if (open && nextTrackedPrNumber !== null && nextTrackedPrNumber !== trackedPrNumber) {
    setTracked({ repository: repository.fullName, prNumber: nextTrackedPrNumber });
  } else if (releasePr && trackedPrNumber !== null && releasePr.number !== trackedPrNumber) {
    // 別のリリースPRが開いたら、前の候補は忘れる
    setTracked(null);
  }
  // 本番公開の全自動の候補は、工程と操作をカードにまとめる（PCの本番PR詳細と同じ判定）
  const autoVerification = useReleaseVerification(repository.fullName, releasePr?.number ?? 0, open && Boolean(rcCandidate?.autoPublish), 0, isAutoPublishRunning(rcCandidate)).verification;
  const autoNow = useNow(30_000, Boolean(rcCandidate?.autoPublish));
  const autoView = autoPublishViewOf(rcCandidate, autoVerification, autoNow);
  const hideManual = autoView?.hideManual === true;
  // 自動公開が順調な間は、状態の表示を進捗カード1つにする（#5782。PCの本番PR詳細と同じ）
  const autoRunning = autoView?.mode === "running";
  // 公開承認のボタンがこの画面にあるか（#5864）。無いボタンは案内しない
  const canStartPublish =
    !hideManual && rcCandidate?.phase === "review" && rcCandidate.finalizeContract != null && rc.overview?.finalization?.caller.supported === true;
  const waiverPlacement = decideAiReviewWaiverPlacement({
    candidate: rcCandidate,
    finalization: rc.overview?.finalization ?? null,
    mergeable: null,
    hidden: hideManual || rcReleasePrUnknown,
    placement: "panel",
  });
  const rcLegacy = releasePr && rc.overview?.legacy?.prNumber === releasePr.number ? rc.overview.legacy : null;
  const deployRun = releaseStatus?.available ? releaseStatus.deployWorkflowRun : null;
  const deployFailed = deployRun?.status === "completed" &&
    (deployRun.conclusion === "failure" || deployRun.conclusion === "timed_out");
  // 本番デプロイ失敗中の「修正リリース」だけは確認のうえ旧方式で起動する。未対応・判定不能は止める（#4623）
  const candidateMode = startMode?.mode === "candidate" && !deployFailed;
  const startUnknown = (startMode !== null && startMode.mode !== "candidate" && !deployFailed);
  // 進捗カードの候補を理由に開始できない間は、無効のボタンと黄色い枠を重ねない（#5782）
  const startCoveredByProgress =
    autoRunning && !deployFailed && !prepBlocked && !isTriggeringRelease && !releaseConfirmOpen &&
    (startMode === null ||
      (startMode.mode === "blocked" && startMode.block.kind === "in_progress" && startMode.block.label === rcCandidate?.label));

  // iOSアプリを持つリポジトリだけの「iOSへの反映」欄（#3579）。対象リポジトリの固定リストは
  // `lib/device-build-repos.ts`（Xcodeで実機ビルド。mainへのマージもMacのスクリプトが行う）と
  // `lib/webview-ios-repos.ts`（WebView型。Web側はdeploy.ymlがそのまま反映する）の2種類で、
  // 同じリポジトリが両方に載ることは無い。
  const deviceBuild = getDeviceBuildRepository(repository.fullName);
  const webviewIos = getWebviewIosRepository(repository.fullName);

  // Issueを起票せず直接developへ作られたPRの見落としに気づけるよう、develop向けの
  // その他のオープンPR（バンプPR自身を除く）を、参照Issue番号から画面に読み込み済みのIssueと
  // 突き合わせて一覧表示する(#977)。突き合わせはこの画面側で行うため追加のAPI呼び出しは無い。
  const otherPullRequestsWithIssue = useMemo(() => {
    const otherPullRequests =
      releaseStatus?.available && releaseStatus.otherPullRequests ? releaseStatus.otherPullRequests : [];
    const repoIssues = issues.filter((issue) => issue.repositoryFullName === repository.fullName);
    return otherPullRequests.map((pr) => ({
      ...pr,
      linkedIssue: repoIssues.find((issue) => pr.issueNumbers.includes(issue.number)) ?? null,
    }));
  }, [releaseStatus, issues, repository.fullName]);

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="bottom" className="max-h-[80vh] overflow-y-auto overscroll-contain">
        <SheetHeader>
          <SheetTitle>リリース（{repository.fullName}）</SheetTitle>
        </SheetHeader>

        <div className="flex flex-col gap-4 p-4 pt-0">
          {/* 新方式の公開（#5715）では、操作は「公開」画面だけで行う。ここには案内だけを出す */}
          {publishFlow.hidesLegacy ? (
            <p className="rounded-md border bg-muted/40 px-3 py-2 text-sm">
              このリポジトリは「公開する」の1回で本番へ出す新方式です。
              <a
                href={publishScreenHref(repository.fullName)}
                className="ml-1 font-semibold text-primary underline-offset-2 hover:underline"
              >
                公開画面を開く
              </a>
            </p>
          ) : (
            <PublishRepositoryScreen
              flow={publishFlow}
              repositoryFullName={repository.fullName}
              productionVersion={null}
              pendingChanges={null}
              titleOf={() => null}
            />
          )}
          {releaseStatusLoading && <p className="text-sm text-muted-foreground">読み込み中...</p>}
          {releaseStatusError && <p className="text-sm text-destructive">{releaseStatusError}</p>}
          {releaseStatus && !releaseStatus.available && (
            <p className="text-sm text-muted-foreground">
              このリポジトリにはリリース用のworkflowが見つかりませんでした
            </p>
          )}
          {releaseStatus?.available && (
            <div className="flex flex-col gap-3">
              {rcReleasePrUnknown && !rc.error ? (
                <ReleaseAutoPublishCardSkeleton />
              ) : rcUnknown &&
                (rc.error ? (
                  <div className="flex flex-wrap items-center gap-2 text-sm">
                    <p role="alert" className="break-words text-destructive">
                      {rc.error}。確認できるまで本番公開の操作は出しません。
                    </p>
                    <Button type="button" variant="outline" size="sm" onClick={rc.reload}>
                      もう一度取得
                    </Button>
                  </div>
                ) : (
                  <p className="text-sm text-muted-foreground" role="status">
                    候補の状態を読み込み中... 確認できるまで本番公開の操作は出しません。
                  </p>
                ))}
              {rcCandidate && <ReleaseRcIdentity candidate={rcCandidate} />}
              {rcCandidate && !autoRunning && (releasePr?.headRef ? (
                // 修正系列のために公開承認へ進めないときは、理由と次の操作を1つだけ出す（#5864）
                <ConnectedReleaseRcBlocker
                  repositoryFullName={repository.fullName}
                  pullRequestNumber={releasePr.number}
                  headRef={releasePr.headRef}
                  phase={rcCandidate.phase}
                  findingsHref="#mobile-release-verification"
                  fallback={autoView ? null : <ReleaseRcNextStep candidate={rcCandidate} canStart={canStartPublish} waiverPlacement={waiverPlacement} />}
                />
              ) : (
                !autoView && <ReleaseRcNextStep candidate={rcCandidate} canStart={canStartPublish} waiverPlacement={waiverPlacement} />
              ))}
              {/* 未判断の止める指摘があるときの一括判定と「おまかせで公開承認まで進める」（#5138） */}
              {rcCandidate && autoView && (
                <ReleaseAutoPublishCard
                  candidate={rcCandidate}
                  repositoryFullName={repository.fullName}
                  verification={autoVerification}
                  finalization={rc.overview?.finalization ?? null}
                  onChanged={rc.reload}
                />
              )}
              {/* 黄色い枠を出さない間も、取り消しは進捗カードの下から行える（#5782） */}
              {rcCandidate && autoRunning && (
                <ReleaseRcCancel
                  candidate={rcCandidate}
                  repositoryFullName={repository.fullName}
                  onChanged={() => {
                    rc.reload();
                    refreshStartMode();
                  }}
                  inline
                />
              )}
              {rcCandidate && !autoView && releaseStatus.phase === "release_pr_open" && releaseStatus.releasePullRequest && (
                <ConnectedReleaseAutoProceedPanel
                  repositoryFullName={repository.fullName}
                  pullRequestNumber={releaseStatus.releasePullRequest.number}
                />
              )}
              {rcCandidate && !hideManual && rc.overview?.finalization && (
                <ReleaseRcFinalizePanel
                  candidate={rcCandidate}
                  finalization={rc.overview.finalization}
                  repositoryFullName={repository.fullName}
                  onChanged={rc.reload}
                  resumeInCard={autoView?.mode === "stopped" && autoView.resume !== null}
                />
              )}
              <ReleasePreparationAlert repositoryFullName={repository.fullName} preparation={preparation} />
              {rc.overview && rcLegacy && (
                <ReleaseRcLegacyNotice overview={rc.overview} legacy={rcLegacy} repositoryFullName={repository.fullName} onChanged={rc.reload} />
              )}
              {/* 新方式の候補は記録を読むまで、旧方式の「タップしてmainへマージ」を出さない（#5774） */}
              {/* 進捗カードが出ている間と記録を読むまでは、4段の進捗（手動マージの案内を含む）を出さない（#5782） */}
              {!rcReleasePrUnknown && !autoRunning && !(rcUnknown && !rc.error) && (
                <ReleaseProgress
                  status={releaseStatus}
                  repoFullName={repository.fullName}
                  isDeviceBuild={deviceBuild !== null}
                />
              )}
              {/* リリースPRの3区分（個別PRレビュー／統合検証／全体レビュー。#4238・#4277）。進捗を追うため
                  シートのポーリングとは別に、区分の状態は部品自身が短い間隔で取り直す */}
              {releaseStatus.phase === "release_pr_open" && releaseStatus.releasePullRequest?.headRef && (
                <ReleaseReadOnlyContext.Provider value={hideManual || rcReleasePrUnknown}>
                <ReleaseWaiverPlacementContext.Provider value={waiverPlacement}>
                <div id="mobile-release-verification">
                <ConnectedReleaseReviewSections
                  hideGuidance={rcReleasePrUnknown}
                  autoRunning={autoRunning}
                  autoStopped={autoView?.mode === "stopped"}
                  blockerPhase={autoRunning ? undefined : rcCandidate?.phase}
                  publishBlock={rcReleasePrUnknown ? { next: "recheck", message: "候補の状態を確認しています" } : null}
                  repositoryFullName={repository.fullName}
                  pullRequestNumber={releaseStatus.releasePullRequest.number}
                  headRef={releaseStatus.releasePullRequest.headRef}
                />
                </div>
                </ReleaseWaiverPlacementContext.Provider>
                </ReleaseReadOnlyContext.Provider>
              )}
              {rcCandidate && rcCandidate.phase !== "creating" && (
                <ReleaseRcVerificationEvidence candidate={rcCandidate} finalization={rc.overview?.finalization?.current ?? null} />
              )}
              {/* リリースPRを出した後の修正は、凍結ブランチへ足さずバンプから作り直す（#3014）。
                  状態はこのシートのポーリングが拾うので、押した後の再取得は要らない */}
              {!hideLegacyOperations && releaseStatus.phase === "release_pr_open" &&
                isLegacyReleaseCandidateHeadRef(releaseStatus.releasePullRequest?.headRef ?? "") && (
                  <ReleaseRebuildButton
                    repositoryFullName={repository.fullName}
                    mainVersion={releaseStatus.mainVersion}
                    className="h-8 self-start"
                  />
                )}
              {(hideLegacyOperations && !deviceBuild) || (!deviceBuild && startCoveredByProgress) ? null : deviceBuild ? (
                // Xcodeで実機へ反映するリポジトリでは「リリースする」を出さない（#3468と同じ理由。
                // バンプは`gh workflow run`で行う運用で、下の手順にも同じコマンドを出している）
                <DeviceBuildInstructions deviceBuild={deviceBuild} />
              ) : (
                <Button
                  variant="outline"
                  disabled={isTriggeringRelease || prepUnknown || startUnknown || startLoading}
                  onClick={() => setReleaseConfirmOpen(true)}
                  className={prepBlocked || prepUnknown ? "mt-1 bg-muted text-muted-foreground" : "mt-1"}
                >
                  {isTriggeringRelease ? <Loader2 className="animate-spin motion-reduce:animate-none" /> : <Rocket />}
                  {isTriggeringRelease
                    ? "起動中..."
                    : prepUnknown
                      ? "準備状態を確認中"
                    : startLoading
                      ? "開始方式を確認中"
                      : preparation.prepState === "running"
                      ? "リリース準備中"
                      : preparation.prepState === "failed"
                        ? "準備に失敗"
                        : deployFailed
                          ? "修正リリース"
                          : "本番公開を開始"}
                </Button>
              )}
              {!hideLegacyOperations && !deviceBuild && !startCoveredByProgress && (startUnknown || (startMode?.mode === "candidate" && (startMode.successorOf || startMode.lastCreationFailure || productionKindNotice(startMode.productionKind)))) && (
                <ReleaseBlockNotice
                  repositoryFullName={repository.fullName}
                  startMode={startMode}
                  onChanged={refreshStartMode}
                />
              )}
              {!deviceBuild && preparation.prepState === "running" && (
                <p className="text-xs text-muted-foreground">CIとバージョン更新が自動で実行されます。操作せずお待ちください</p>
              )}
              {!deviceBuild && preparation.prepState === "failed" && (
                <p className="text-xs text-muted-foreground">リリース準備に失敗しています。上の赤い帯で原因を確認し、「再開」してください</p>
              )}
              {webviewIos && (
                <IosTestflightStatus
                  owner={repository.fullName.split("/")[0]}
                  repo={repository.fullName.split("/")[1]}
                />
              )}
              {webviewIos && <WebviewIosInstructions repo={webviewIos} />}
              {/* 現在の本番版・developの版は補足として後方へ置く（#4635） */}
              <div className="flex items-center justify-between text-sm">
                <span className="text-muted-foreground">main</span>
                <span>
                  {formatMainVersionDisplay(
                    releaseStatus.mainVersion,
                    releaseStatus.developVersion,
                    releaseStatus.phase,
                  )}
                </span>
              </div>
              <div className="flex items-center justify-between text-sm">
                <span className="text-muted-foreground">develop</span>
                <span>
                  {formatDevelopVersionDisplay(
                    releaseStatus.developVersion,
                    releaseStatus.bumpPullRequest?.version ?? null,
                    releaseStatus.phase,
                  )}
                </span>
              </div>
              {/* 作り直しの履歴（#4359）は、現在の検証と操作の後ろに置く（#4428） */}
              <ReleaseRebuildHistoryPanel repositoryFullName={repository.fullName} />
            </div>
          )}
        </div>
      </SheetContent>

      <AlertDialog open={releaseConfirmOpen} onOpenChange={(open) => {
        setReleaseConfirmOpen(open);
        if (!open) {
          setAllowFailedDeploy(false);
          setAllowPrepOverride(false);
        }
      }}>
        <AlertDialogContent className="flex flex-col gap-4 overflow-hidden">
          <AlertDialogHeader>
            <AlertDialogTitle>{candidateMode ? "本番公開を開始しますか？" : "修正リリースを起動しますか？"}</AlertDialogTitle>
            {!candidateMode && (
              <AlertDialogDescription>
                {`${repository.fullName}のdevelopをmainへ反映する修正リリースを起動します（本番デプロイ失敗中の例外操作）。`}
              </AlertDialogDescription>
            )}
          </AlertDialogHeader>
          <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-x-hidden overflow-y-auto">
          <ReleaseChangeList
            repositoryFullName={repository.fullName}
            enabled={releaseConfirmOpen}
            releasePullRequestNumber={
              releaseStatus?.available && releaseStatus.phase === "release_pr_open"
                ? (releaseStatus.releasePullRequest?.number ?? null)
                : null
            }
          />
          {deployFailed && (
            <label className="flex items-start gap-2 rounded-md border border-destructive/40 p-3 text-sm">
              <Checkbox
                checked={allowFailedDeploy}
                onCheckedChange={(checked) => setAllowFailedDeploy(checked === true)}
                disabled={isTriggeringRelease}
              />
              <span>本番デプロイの失敗を確認しました。developに取り込んだ修正をリリースするため、失敗中の起動を許可します。</span>
            </label>
          )}
          {prepBlocked && (
            <label className="flex items-start gap-2 rounded-md border border-amber-500/40 p-3 text-sm">
              <Checkbox
                checked={allowPrepOverride}
                onCheckedChange={(checked) => setAllowPrepOverride(checked === true)}
                disabled={isTriggeringRelease}
              />
              <span>{PREP_OVERRIDE_CONFIRM_TEXT[preparation.prepState]}</span>
            </label>
          )}
          {otherPullRequestsWithIssue.length > 0 && (
            <div className="flex flex-col gap-1.5 rounded-md border p-2">
              <p className="text-xs font-medium text-muted-foreground">
                developへの未マージPR（今回のリリースには含まれません）
              </p>
              <ul className="flex flex-col gap-1 text-xs">
                {otherPullRequestsWithIssue.map((pr) => (
                  <li key={pr.number} className="flex flex-col gap-0.5">
                    <GithubReferenceLink href={pr.url} className="hover:underline">
                      #{pr.number} {pr.title}
                    </GithubReferenceLink>
                    {pr.linkedIssue ? (
                      <GithubReferenceLink
                        href={pr.linkedIssue.htmlUrl}
                        className="pl-3 text-muted-foreground hover:underline"
                      >
                        → #{pr.linkedIssue.number} {pr.linkedIssue.title}
                      </GithubReferenceLink>
                    ) : (
                      <span className="pl-3 text-muted-foreground">
                        紐づくIssueが見つかりませんでした（未起票の可能性があります）
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )}
          </div>
          <AlertDialogFooter>
            <AlertDialogCancel>キャンセル</AlertDialogCancel>
            {/* 起動できたことは、閉じた先のこのシートの進捗（`ReleaseProgress`）で分かるため、
                「リリースを起動しました」のダイアログは出さない（#1590） */}
            <AlertDialogAction
              disabled={isTriggeringRelease || prepUnknown || startLoading || startUnknown || (deployFailed && !allowFailedDeploy) || (prepBlocked && !allowPrepOverride)}
              onClick={() =>
                // 起動できなかったときは、表示後に作られた既存候補などを取り直して理由と次の操作を出す（#4628）
                void triggerRelease(undefined, deployFailed && allowFailedDeploy).then((ok) => {
                  if (ok) setTracked(null);
                  else refreshStartMode();
                })
              }
            >{candidateMode ? "本番公開を開始する" : "起動する"}</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Sheet>
  );
}
