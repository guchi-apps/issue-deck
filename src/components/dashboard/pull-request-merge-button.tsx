"use client";

import { InfoHint } from "@/components/ui/info-hint";
import { useState } from "react";

import { ApiErrorMessage } from "@/components/dashboard/api-error-message";
import { PullRequestMergeFailure } from "@/components/dashboard/pull-request-merge-failure";
import { PullRequestMergeProduction } from "@/components/dashboard/pull-request-merge-production";
import { PullRequestMergeReviewGate } from "@/components/dashboard/pull-request-merge-review-gate";
import { PullRequestMergeReview } from "@/components/dashboard/pull-request-merge-review";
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
import { usePullRequestMergeMutation } from "@/hooks/use-pull-request-merge-mutation";
import {
  ciWarning,
  isMergeJudgementPending,
  isProductionMerge,
  MERGE_JUDGEMENT_PENDING_LABEL,
  mergeJudgementReason,
  mergeWarnings,
} from "@/lib/pull-request-list";
import { needsReviewMergeConfirmation } from "@/lib/pull-request-merge-hold";
import {
  describeReleaseVerificationWait,
  resolvePullRequestReleaseVerification,
} from "@/lib/release-candidate-status";
import { cn } from "@/lib/utils";
import type { PullRequestSummary } from "@/types/pull-request";

type PullRequestMergeButtonProps = {
  pullRequest: PullRequestSummary;
  onMerged: () => void;
  className?: string;
  /** 詳細ペインでは主要な操作なので塗りつぶし、一覧では控えめな枠線にする */
  variant?: "default" | "outline";
  /** 押せる状態のボタンの文言（本番PR詳細の「本番公開へ進む」。#4428）。押した後の確認・判定は変わらない */
  label?: string;
  /** ボタン本体のクラス。隣のボタンと高さをそろえたいときに既定の`h-7`を上書きする */
  buttonClassName?: string;
  /**
   * GitHubにマージを拒まれたときの出し方（#4878）。`block`は理由・チェックの状態・次の操作を
   * ボタンの下へ折り返して出す（詳細ペイン）。`inline`はボタンの横に見出し1行だけ（一覧の行など）
   */
  failureLayout?: "inline" | "block";
  /** 「対応済み」の記録（#5159）。マージ確認のコードレビュー欄に出す */
  reviewAcknowledgement?: { recordedBy: string | null } | null;
};

/**
 * mainへのマージ（本番デプロイが走る）だけを、developへのマージと見分けるためのオレンジ（#4328）。
 * 詳細ペインの塗りつぶしと、一覧・流れ図の枠線のどちらでも同じ色味に揃える。
 */
export const PRODUCTION_MERGE_FILLED =
  "border-orange-600 bg-orange-600 text-white hover:bg-orange-700 hover:text-white dark:border-orange-500 dark:bg-orange-500 dark:text-orange-950 dark:hover:bg-orange-400";
const PRODUCTION_MERGE_OUTLINE =
  "border-orange-600 text-orange-700 hover:bg-orange-500/10 hover:text-orange-700 dark:border-orange-500 dark:text-orange-400 dark:hover:text-orange-300";

/**
 * PRをissue-deckの画面からマージするボタン（#1058・#1087）。
 *
 * CIが落ちている・実行中・Auto-merge待ちといった「そのまま押すと意図とずれうる」状態では
 * 確認ダイアログを挟む（`mergeWarnings`）。CI通過済みで待ちが無いPRは1クリックでマージする。
 * **mainへのPRは常に確認を挟む**——`mergeWarnings`が本番デプロイが走る旨の警告を必ず返すため（#1548）。
 *
 * マージが通ったあとは「マージ済み」で無効のまま残す（#1548）。`onMerged`で再取得を促しても、
 * 一覧が入れ替わるまでの数秒はボタンが押せる状態で残り、そこを押すと2回目のマージ要求が飛ぶ
 * （GitHubは405で弾くが、画面にはエラーだけが出る）。
 *
 * **mainへのPRでは、確認ダイアログに「マージ前の確認」と「このリリースに含まれる変更」を
 * 並べる**（#2080・#3093。`PullRequestMergeProduction`）。本番デプロイが走るマージなのに、
 * ダイアログにはPR番号とブランチ名しか出ておらず、何を出そうとしているのかも、出してよいのかも
 * その場では分からなかった。CI・コンフリクト・Claudeのレビューは「マージ前の確認」が出すので、
 * 警告リストからはCIの1件だけを外す（同じ内容が二重に並ぶため。`mergeWarnings`自体は変えない
 * ——確認ダイアログを開くかどうかの判定に使っている）。
 *
 * **mainへのPR以外では、そのPR1本ぶんのレビュー判定を出す**（#2843。`PullRequestMergeReview`）。
 * `mergeWarnings`が「要修正」「要確認」でも警告を返すようになったため、CIが通っていて待ちの
 * 無いPRでも、指摘が残っていればここを通る。
 *
 * **自動マージ可否の判定中は「判定中」で無効にする**（#1968。`isMergeJudgementPending`）。
 * 判定のcheck-runはCI状態の集約から外れている（#1799）ため、そこを塞がないと判定より先に
 * 確認なしでマージできてしまう。
 *
 * **リリース候補の統合検証・全体レビューが実行中・待機中のあいだも無効にする**（#4390）。サーバーは
 * 同じ条件で409を返す（#4354の完了待ち）ので、押せるように見せて弾かれるより、待っている検証の名前を
 * 出して押せなくする。失敗・要確認などの結果ではここで止めない（既存のゲートと確認画面が扱う）。
 */
export function PullRequestMergeButton({
  pullRequest,
  onMerged,
  className,
  variant = "outline",
  label = "マージする",
  buttonClassName,
  failureLayout = "inline",
  reviewAcknowledgement = null,
}: PullRequestMergeButtonProps) {
  const { mergePullRequest, isSubmitting, error, failure, reviewConfirmation, clearReviewConfirmation } =
    usePullRequestMergeMutation();
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [isMerged, setIsMerged] = useState(false);
  const warnings = mergeWarnings(pullRequest);
  // 本番デプロイが走るマージだけ、何を出そうとしているのかをダイアログの中で出す（#2080）
  const productionMerge = isProductionMerge(pullRequest);
  // 「マージ前の確認」がCIの状態を出すので、mainのときは警告リストのCIの項目を外す（#3093）
  const ciWarningText = productionMerge ? ciWarning(pullRequest) : null;
  const shownWarnings = warnings.filter((warning) => warning !== ciWarningText);
  const judgementPending = isMergeJudgementPending(pullRequest.mergeJudgement);
  const verificationWait = describeReleaseVerificationWait(resolvePullRequestReleaseVerification(pullRequest));
  const [owner, repo] = pullRequest.repositoryFullName.split("/");
  // 要修正・要確認の判定が残るPRは、確認画面（修正が主操作）を必ず通す（#4377）。
  // サーバーが確認を求め直した（HEADが動いた等）ときも、同じ画面で確認し直させる
  const reviewGate = needsReviewMergeConfirmation(pullRequest) || reviewConfirmation !== null;

  async function runMerge(acknowledgeReviewSha?: string) {
    const merged = await mergePullRequest({
      owner,
      repo,
      number: pullRequest.number,
      ...(acknowledgeReviewSha ? { acknowledgeReviewSha } : {}),
    });
    // サーバーに確認を求め直されたときは閉じない（更新後の内容を同じ画面で再提示する）
    if (!merged && reviewGate) return;
    setConfirmOpen(false);
    if (merged) {
      setIsMerged(true);
      onMerged();
    }
  }

  return (
    // 理由を全文で出すときは外枠を`contents`にし、説明を親の折り返し行の末尾へ全幅で並べる（#4878）。
    // 外枠の幅のままだと、隣のボタン群に押されて説明が細い列に押し込まれる
    <div className={cn("flex min-w-0 items-center gap-2", className, failureLayout === "block" && failure && "contents")}>
      {error && !(failureLayout === "block" && failure) && (
        // 狭い場所では見出しだけを1行で出し、全文（理由・次の操作）は押して開く（#4878・#6485）
        <span className="flex min-w-0 items-center gap-1 text-xs text-destructive">
          <span
            className="truncate"
            title={failure ? [failure.title, failure.reason, failure.next].filter(Boolean).join("\n") : error}
          >
            {error}
          </span>
          <InfoHint label="マージできなかった理由">
            {failure ? [failure.title, failure.reason, failure.next].filter(Boolean).join("\n") : error}
          </InfoHint>
        </span>
      )}
      <Button
        size="sm"
        variant={variant}
        className={cn(
          "h-7 shrink-0",
          buttonClassName,
          productionMerge && (variant === "default" ? PRODUCTION_MERGE_FILLED : PRODUCTION_MERGE_OUTLINE),
        )}
        disabled={isSubmitting || isMerged || judgementPending || verificationWait !== null}
        title={
          judgementPending
            ? mergeJudgementReason(pullRequest.mergeJudgement.step)
            : (verificationWait ?? undefined)
        }
        onClick={() => (warnings.length > 0 || reviewGate ? setConfirmOpen(true) : runMerge())}
      >
        {isMerged
          ? "マージ済み"
          : isSubmitting
            ? "マージ中..."
            : judgementPending
              ? MERGE_JUDGEMENT_PENDING_LABEL
              : verificationWait !== null
                ? "検証の完了待ち"
                : label}
      </Button>
      {!isMerged && (judgementPending || verificationWait !== null) && (
        <InfoHint label="まだマージできない理由">
          {judgementPending ? mergeJudgementReason(pullRequest.mergeJudgement.step) : verificationWait}
        </InfoHint>
      )}
      {failureLayout === "block" && failure && !confirmOpen && (
        <PullRequestMergeFailure failure={failure} className="order-last basis-full" />
      )}

      <AlertDialog
        open={confirmOpen}
        onOpenChange={(open) => {
          setConfirmOpen(open);
          if (!open) clearReviewConfirmation();
        }}
      >
        {/* 変更点を並べるぶん、mainへのPRのときだけ広げる。**ボタンは下端に固定し、スクロールするのは
            本文だけ**（#3260）。判定や変更一覧が長くなっても、押す場所を探して下までスクロールしなくて
            よい。高さの上限はどちらの幅でも付ける（スマホで下端が切れる） */}
        <AlertDialogContent
          className={cn(
            "flex max-h-[90dvh] flex-col gap-0 overflow-hidden p-0",
            productionMerge && "sm:max-w-lg",
          )}
        >
          <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto overscroll-contain p-4 sm:p-6 [&>*]:shrink-0">
            <AlertDialogHeader className="text-center sm:text-center">
              <AlertDialogTitle>このPRをマージしますか？</AlertDialogTitle>
              <AlertDialogDescription>
                {pullRequest.repositoryFullName} #{pullRequest.number}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <ul className="space-y-1 text-center text-sm text-destructive">
              {shownWarnings.map((warning) => (
                <li key={warning}>{warning}</li>
              ))}
            </ul>
            {reviewGate ? (
              <>
              {/* 本番マージでも、要修正・要確認の判定が残るなら確認SHA付きの確認画面を通す（#4389） */}
              {productionMerge && (
                <PullRequestMergeProduction
                  pullRequest={pullRequest}
                  open={confirmOpen}
                  onNavigate={() => setConfirmOpen(false)}
                />
              )}
              <PullRequestMergeReview
                verdict={pullRequest.reviewVerdict}
                htmlUrl={pullRequest.htmlUrl}
                headSha={pullRequest.headSha}
                isReviewing={judgementPending}
                acknowledgement={reviewAcknowledgement}
              />
              <PullRequestMergeReviewGate
                pullRequest={pullRequest}
                open={confirmOpen}
                isMerging={isSubmitting}
                serverRequestedHeadSha={reviewConfirmation?.headSha || null}
                onMergeWithoutFix={(sha) => void runMerge(sha)}
                onClose={() => setConfirmOpen(false)}
              />
              </>
            ) : productionMerge ? (
              <PullRequestMergeProduction
                pullRequest={pullRequest}
                open={confirmOpen}
                onNavigate={() => setConfirmOpen(false)}
              />
            ) : (
              <PullRequestMergeReview
                verdict={pullRequest.reviewVerdict}
                htmlUrl={pullRequest.htmlUrl}
                headSha={pullRequest.headSha}
                isReviewing={judgementPending}
                acknowledgement={reviewAcknowledgement}
              />
            )}
            {failure ? <PullRequestMergeFailure failure={failure} /> : <ApiErrorMessage message={error} />}
          </div>
          {!reviewGate && (
          <AlertDialogFooter className="flex-row gap-2.5 border-t px-4 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:justify-stretch sm:px-6 sm:pt-4 sm:pb-4">
            <AlertDialogCancel className="flex-1" disabled={isSubmitting}>
              キャンセル
            </AlertDialogCancel>
            <AlertDialogAction
              variant="default"
              className={cn("flex-1", productionMerge && PRODUCTION_MERGE_FILLED)}
              onClick={(event) => {
                // 確認結果を待たずに閉じないよう、既定の閉じる動作を止めてから実行する。
                event.preventDefault();
                void runMerge();
              }}
              disabled={isSubmitting}
            >
              {isSubmitting ? "マージ中..." : "マージする"}
            </AlertDialogAction>
          </AlertDialogFooter>
          )}
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
