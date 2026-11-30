"use client";

import { useState } from "react";
import { Loader2, Rocket } from "lucide-react";

import { ReleaseChangeList } from "@/components/dashboard/release-change-list";
import { ReleaseBumpKindSelect } from "@/components/dashboard/release-bump-kind-select";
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
import { isPrepBlockedReason, PREP_OVERRIDE_CONFIRM_TEXT } from "@/lib/release-prep-state";
import { useReleaseStartMode } from "@/hooks/use-release-start-mode";
import { ReleaseBlockNotice } from "@/components/dashboard/release-block-notice";
import type { RcBlockSummary } from "@/lib/release-rc";
import { productionKindNotice } from "@/lib/release-production-stop";
import { newRequestKey, ReleaseBlockedError, requestReleaseStart } from "@/lib/release-request";
import type { BumpKind } from "@/lib/semver-bump";
import type { ReleaseBlockedReason } from "@/types/branch-flow";

import { clientErrorMessage } from "@/lib/client-error-message";
/**
 * 押せないときにボタンへ添える文言（#2711）。**「押せない」と「操作が無い」を区別させる**ため、
 * ボタンを消さずに理由だけを添える。
 */
const BLOCKED_REASON_LABEL: Record<ReleaseBlockedReason, string> = {
  "branches-unloaded": "ブランチ状況を取得できず",
  "branches-loading": "ブランチ状況を読み込み中です",
  "deploy-loading": "デプロイ状況を読み込み中です",
  "deploy-unknown": "デプロイ状況を取得できず",
  "no-workflow": "リリース用ワークフローがありません",
  "release-in-progress": "リリース中",
  "nothing-to-release": "出す変更がありません",
  "deploy-failed": "本番デプロイ失敗中。修正を取り込んだ場合は手動で起動できます",
  "production-suspended": "公開停止中のため本番へ出しません。再公開するときは公開停止の台帳から外してください",
  "release-preparing": "CIとバージョン更新が自動で実行されます。操作せずお待ちください",
  "preparation-failed": "リリース準備に失敗しています。上の赤い帯で原因を確認し、「再開」してください",
  "preparation-unknown": "リリース準備の状態を確認しています",
};

/** 無効のボタンに書く文字。準備の状態は、押せない理由そのものをボタンに出す（#4421） */
const BLOCKED_BUTTON_LABEL: Partial<Record<ReleaseBlockedReason, string>> = {
  "production-suspended": "公開停止中",
  "release-preparing": "リリース準備中",
  "preparation-failed": "準備に失敗",
  "preparation-unknown": "準備状態を確認中",
  "branches-loading": "読み込み中",
  "deploy-loading": "読み込み中",
};

type RepositoryReleaseButtonProps = {
  repositoryFullName: string;
  /** 直近で本番へ出た版（`3.21.0`）。上げ幅の選択肢に「3.21.0 → 3.22.0」の目安を出すのに使う */
  currentVersion?: string | null;
  /** すでに起動済みで、バンプPRが現れるのを待っている最中か（#1955） */
  isPending: boolean;
  /**
   * 押せない理由（#2711）。通常は無効のボタンと理由だけを出す。
   * `deploy-failed`だけは、明示的な上書きを選ぶ確認ダイアログを開ける（#3912）。
   */
  blockedReason?: ReleaseBlockedReason | null;
  /** 起動に成功したあと。起動中の記録とバンプPRの出現を反映させるための再取得を親が行う */
  onTriggered: () => void;
  /**
   * 進捗カードが出していて、自動で順調に進んでいる候補の名前（`RC-102`。#5782）。同じ候補を理由に
   * 開始できない間は、無効のボタンと黄色い枠を重ねない。無ければnull
   */
  progressCandidateLabel?: string | null;
};

/**
 * 「ブランチ」画面からリリースworkflowを起動するボタン（#1510）。
 *
 * この画面は未リリースのコミット数もリリースPRの有無も既に持っているのに、実際に流すには
 * ヘッダーのロケットボタンへ移る必要があった。**持つのは起動だけ**で、4段の進捗と
 * mainへのマージ導線はヘッダー側（`ReleaseProgress`）に残す——ここで状態まで追うと、
 * 「追加のGitHub API取得をしない」というこの画面の前提が崩れるため。
 * （#1548でmainへのマージだけはこの画面にも置いたが、それも取得済みのPR一覧だけで成立する。）
 *
 * そのぶん、状態取得のポーリングを持つ`useReleaseStatus`ではなく`requestRelease`だけを使う。
 * 押してよいかの判定（`canTriggerRelease`）は`lib/branch-flow.ts`が済ませている。
 *
 * **押せない状態でもボタンを消さない**（#2711）。`blockedReason`を受け取ったときは、無効の
 * ボタンと理由（「出す変更がありません」など）だけを出す。以前は押せないときに親が描画ごと
 * 落としていたため、「次のリリース（本番未反映）」の束から本番へ出す手段が画面のどこにも
 * 無くなり、押せないのか操作が存在しないのかを見分けられなかった。
 *
 * **一度起動したら、バンプPRが現れるまで押せない**（#1548）。起動からPRが現れるまでの数十秒は
 * `canTriggerRelease`がtrueのまま残るため、その間の連打がそのままworkflowの多重起動になっていた。
 * 起動時刻は端末のlocalStorageへ置き、判定は`useReleaseTriggerPending`が持つ——**同じ状態を
 * 畳んだ1行のピルも見るため、保持はこのボタンではなくリポジトリの節に置いてある**（#1955）。
 */
export function RepositoryReleaseButton({
  repositoryFullName,
  currentVersion = null,
  isPending,
  blockedReason = null,
  onTriggered,
  progressCandidateLabel = null,
}: RepositoryReleaseButtonProps) {
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [isTriggering, setIsTriggering] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [allowFailedDeploy, setAllowFailedDeploy] = useState(false);
  // 既定は自動判定（null）。選ばなければ起動の挙動は今までと変わらない（#1548）
  const [bumpKind, setBumpKind] = useState<BumpKind | null>(null);
  const deployFailed = blockedReason === "deploy-failed";
  // 準備中・準備失敗は灰色に見せるが、確認のうえ押せる（#4421。判定が外れても人が抜けられる）
  const prepBlocked = isPrepBlockedReason(blockedReason);
  const needsOverride = deployFailed || prepBlocked;
  const [allowPrepOverride, setAllowPrepOverride] = useState(false);
  // 新方式（候補を作成して検証）か旧方式かはcallerの対応で決まる（#4604）。取得中は操作を無効にし、確認表示と実行方式を一致させる
  // 既存候補の確認・終了のあとに取り直す。起動の直前に見つかった既存候補は`blockOverride`に持つ（#4628）
  const [startModeRefresh, setStartModeRefresh] = useState(0);
  const [blockOverride, setBlockOverride] = useState<RcBlockSummary | null>(null);
  const refreshStartMode = () => {
    setBlockOverride(null);
    setStartModeRefresh((n) => n + 1);
  };
  const startMode = useReleaseStartMode(repositoryFullName, blockedReason === null || deployFailed || prepBlocked, startModeRefresh);
  // 本番デプロイ失敗中の「修正リリース」だけは新方式の候補作成が扱えず、確認のうえ旧方式で起動する（#4623）
  const candidateMode = startMode?.mode === "candidate" && !deployFailed;
  // 未対応・判定不能は旧方式へ落とさず、通常開始を止めて理由と更新手順を出す（#4623）
  const startUnknown = (startMode !== null && startMode.mode !== "candidate" && !deployFailed) || blockOverride !== null;
  const startLoading = startMode === null;
  // 要求キーはダイアログを開くたびに作り、失敗後の再送では使い回す（二重候補を作らない）
  const [requestKey, setRequestKey] = useState<string>(() => newRequestKey());

  async function handleTrigger() {
    setIsTriggering(true);
    setError(null);
    try {
      // 判定は起動の直前にサーバーで取り直す。新方式なら候補を作り、未対応は起動しない
      await requestReleaseStart(repositoryFullName, {
        bumpKind: bumpKind ?? undefined,
        allowFailedDeploy: deployFailed && allowFailedDeploy,
        requestKey,
      });
      setRequestKey(newRequestKey());
      setAllowPrepOverride(false);
      // 起動できたら確認ダイアログを閉じるだけにする（#1590）。以前は「リリースを起動しました」の
      // ダイアログを続けて出していたが、閉じた先のボタンが「リリース起動中…」へ変わることで
      // 起動できたことは分かるため、OKを押させるだけの一手間だった。
      setConfirmOpen(false);
      setAllowFailedDeploy(false);
      onTriggered();
    } catch (err) {
      if (err instanceof ReleaseBlockedError) {
        // 表示後に別の候補が作られた。エラー文で終えず、既存候補と次の操作を出す
        setBlockOverride(err.block);
        setConfirmOpen(false);
      } else {
        setError(clientErrorMessage(err));
      }
    } finally {
      setIsTriggering(false);
    }
  }

  // 進捗カードが同じ状態を出している間は何も出さない（#5782）。稼働確認の停止・状態不整合・表示後に作られた
  // 別の候補・起動エラー・前回の作成失敗は、理由と操作が要るので出す
  const coveredByProgress =
    progressCandidateLabel !== null &&
    !blockOverride &&
    !error &&
    !confirmOpen &&
    !isTriggering &&
    (blockedReason === "release-in-progress" ||
      (blockedReason === null &&
        (startMode === null ||
          (startMode.mode === "blocked" && startMode.block.kind === "in_progress" && startMode.block.label === progressCandidateLabel) ||
          (isPending && startMode.mode === "candidate" && !startMode.lastCreationFailure))));
  if (coveredByProgress) return null;

  // 押せないときは、無効のボタンと理由だけを出す（#2711）。**ボタンごと消さない**——
  // 「次のリリース（本番未反映）」と出ている束から本番へ出す手段が画面から無くなり、
  // 押せないのか操作が存在しないのかを区別できなくなるため。
  if (blockedReason && !deployFailed && !prepBlocked) {
    return (
      <span className="flex items-center gap-1.5" title={BLOCKED_REASON_LABEL[blockedReason]}>
        <Button size="sm" variant="outline" className="h-6 gap-1 px-2 text-xs" disabled>
          <Rocket className="size-3" />
          {BLOCKED_BUTTON_LABEL[blockedReason] ?? "リリースする"}
        </Button>
        <span className="text-xs text-muted-foreground">{BLOCKED_REASON_LABEL[blockedReason]}</span>
      </span>
    );
  }

  return (
    <>
      <Button
        size="sm"
        variant="outline"
        className={prepBlocked ? "h-6 gap-1 bg-muted px-2 text-xs text-muted-foreground" : "h-6 gap-1 px-2 text-xs"}
        disabled={isTriggering || isPending || startUnknown || startLoading}
        title={startUnknown && startMode && startMode.mode !== "candidate" ? startMode.label : undefined}
        onClick={() => setConfirmOpen(true)}
      >
        <Rocket className={isTriggering || isPending ? "size-3 animate-pulse" : "size-3"} />
        {isTriggering ? "起動中..." : isPending ? "リリース起動中…" : startLoading ? "開始方式を確認中" : startMode?.mode === "blocked" || startMode?.mode === "develop_sync" || blockOverride ? "開始できません" : deployFailed ? "修正リリース" : prepBlocked ? BLOCKED_BUTTON_LABEL[blockedReason] : "本番公開を開始"}
      </Button>
      {needsOverride && blockedReason && <span className="text-xs text-muted-foreground">{BLOCKED_REASON_LABEL[blockedReason]}</span>}
      {(startUnknown || (startMode?.mode === "candidate" && (startMode.successorOf || startMode.lastCreationFailure || productionKindNotice(startMode.productionKind)))) && (
        <ReleaseBlockNotice
          repositoryFullName={repositoryFullName}
          startMode={startMode}
          blockOverride={blockOverride}
          onChanged={refreshStartMode}
          className="basis-full"
        />
      )}
      {error && <span className="text-xs text-destructive">{error}</span>}

      {/* 誤タップでの起動を防ぐため確認を挟む。文面はヘッダーのロケットボタンと揃えている */}
      <AlertDialog open={confirmOpen} onOpenChange={(open) => {
        setConfirmOpen(open);
        if (!open) {
          setAllowFailedDeploy(false);
          setAllowPrepOverride(false);
          setBumpKind(null);
        }
      }}>
        <AlertDialogContent className="flex flex-col gap-4 overflow-hidden">
          <AlertDialogHeader>
            <AlertDialogTitle>{candidateMode ? "本番公開を開始しますか？" : "修正リリースを起動しますか？"}</AlertDialogTitle>
            <AlertDialogDescription>
              {candidateMode
                ? `${repositoryFullName}のdevelopの先端を候補（release-rc/*）として固定し、全体レビュー・統合検証から本番mainへのマージ・稼働確認まで自動で進めます。この操作が公開承認になります。指摘はAIの推奨で確定して自動で修正し、進められないときは止めて通知します。`
                : `${repositoryFullName}のdevelopをmainへ反映する修正リリースを起動します（本番デプロイ失敗中の例外操作）。`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto">
          {!candidateMode && (
          <ReleaseBumpKindSelect
            value={bumpKind}
            onChange={setBumpKind}
            currentVersion={currentVersion}
            disabled={isTriggering}
          />
          )}
          {deployFailed && (
            <label className="flex items-start gap-2 rounded-md border border-destructive/40 p-3 text-sm">
              <Checkbox
                checked={allowFailedDeploy}
                onCheckedChange={(checked) => setAllowFailedDeploy(checked === true)}
                disabled={isTriggering}
              />
              <span>本番デプロイの失敗を確認しました。developに取り込んだ修正をリリースするため、失敗中の起動を許可します。</span>
            </label>
          )}
          {prepBlocked && (
            <label className="flex items-start gap-2 rounded-md border border-amber-500/40 p-3 text-sm">
              <Checkbox
                checked={allowPrepOverride}
                onCheckedChange={(checked) => setAllowPrepOverride(checked === true)}
                disabled={isTriggering}
              />
              <span>{PREP_OVERRIDE_CONFIRM_TEXT[blockedReason === "preparation-failed" ? "failed" : "running"]}</span>
            </label>
          )}
          <ReleaseChangeList repositoryFullName={repositoryFullName} enabled={confirmOpen} />
          </div>
          {/* 送信中の帯とエラーはスクロール領域の外（ボタンの真上）に固定する。領域内に置くと
              PR一覧が高さを占めて下へ押し出され、見切れる（#5599）。一覧の枠はその分だけ縮む */}
          {error && <p className="shrink-0 text-xs text-destructive">{error}</p>}
          {isTriggering && (
            <div className="flex shrink-0 flex-col gap-1.5 rounded-md border bg-muted/50 px-3 py-2 text-xs" role="status" data-testid="release-start-pending">
              <p className="flex items-center gap-2">
                <Loader2 className="size-3.5 shrink-0 animate-spin text-primary" aria-hidden />
                {candidateMode ? "候補の作成を送信しています…" : "起動を送信しています…"}
              </p>
              <p className="text-muted-foreground">閉じても処理は続きます。結果は画面のボタン付近に表示されます。</p>
            </div>
          )}
          <AlertDialogFooter>
            {/* 送信中でも閉じられる。処理は続き、結果は画面のボタン・エラー表示へ出る（公開承認モーダルと同じ） */}
            <AlertDialogCancel>{isTriggering ? "閉じる" : "キャンセル"}</AlertDialogCancel>
            <AlertDialogAction
              disabled={isTriggering || startLoading || startUnknown || (deployFailed && !allowFailedDeploy) || (prepBlocked && !allowPrepOverride)}
              onClick={(event) => {
                // 起動の結果を待たずに閉じないよう既定の閉じる動作を止める。閉じてしまうと
                // 連打で複数回dispatchできてしまい、失敗しても文言が出ない（#1548）。
                event.preventDefault();
                void handleTrigger();
              }}
            >
              {isTriggering ? "起動中..." : candidateMode ? "本番公開を開始する" : "起動する"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
