"use client";

import { Loader2, Server } from "lucide-react";
import { useState } from "react";

import { CancelWorkflowRunButton } from "@/components/dashboard/cancel-workflow-run-button";
import {
  DateWaitScheduleControl,
  DependencyWaitPanel,
  LegacyHoldNotice,
} from "@/components/dashboard/dependency-wait-panel";
import { CheckUserReasonNotice } from "@/components/dashboard/check-user-reason-notice";
import { CodeReviewJobStatus } from "@/components/dashboard/code-review-job-status";
import { DispatchJobStatus } from "@/components/dashboard/dispatch-job-status";
import { IssueSessionStatus } from "@/components/dashboard/issue-session-status";
import { SessionHandoffButton } from "@/components/dashboard/session-handoff-dialog";
import { SessionRecoveryButton } from "@/components/dashboard/session-recovery-button";
import {
  type PullRequestFetchState,
  WorkflowStatusSteps,
} from "@/components/dashboard/workflow-status-steps";
import type { DispatchStateHandle } from "@/hooks/use-dispatch-state";
import type { WorkflowRunInfo } from "@/hooks/use-issue-workflow-run";
import { findDispatchJobForIssue } from "@/lib/dispatch/dispatch-job";
import type { IssueExecutionTarget } from "@/lib/dispatch/issue-execution-target";
import { describeDispatchJobWaitReason } from "@/lib/dispatch/queue-summary";
import type { DispatchSessionView } from "@/lib/dispatch/session-state";
import { checkUserReason, isApprovalPending, withoutCheckUserLabels } from "@/lib/github/approval-labels";
import {
  isCheckUserNoticeShownInStatus,
  type CheckUserGuidance,
} from "@/lib/github/check-user-guidance";
import { getWorkflowStepIndex } from "@/lib/github/workflow-status";
import { resolveReleaseLeftover } from "@/lib/issue-progress";
import type { IssuePullRequestProgress } from "@/lib/issue-pull-request-progress";
import type { ClaudeLocalModelSetting, CodexModelSetting } from "@/lib/app-settings";
import { resolveIssueImplementationAgent } from "@/lib/dispatch/issue-session";
import type { Issue, IssueComment } from "@/types/issue";

type IssueStatusCardProps = {
  issue: Issue;
  /** ラベルを更新したときに親へ返す（セッションの復旧が`11.local`を付け直す。#1830） */
  onIssueUpdated: (issue: Issue) => void;
  /** 画面で1回だけ取ったディスパッチの状態（#1262）。取り消し・停止もこの経路で積む */
  dispatch: DispatchStateHandle;
  /** このIssueへ積んだ実装ジョブ（`findDispatchJobForIssue`の結果） */
  dispatchJob: ReturnType<typeof findDispatchJobForIssue>;
  /** 起動済みセッション（`findSessionForIssue`の結果） */
  issueSession: DispatchSessionView | null;
  executionTarget: IssueExecutionTarget;
  workflowRun: WorkflowRunInfo | null;
  workflowRunId: number | null;
  /** Claudeへの質問が回答待ちか（`isQaAnswerPending`の結果） */
  qaAnswerPending: boolean;
  /**
   * 次にどこの何を押せばよいかの案内（#1663・`resolveCheckUserGuidance`の結果）。
   *
   * 解決を親（Issue詳細）に任せているのは、行き先の判定に**このカードが持っていない材料**
   * （マージ待ちかどうか・対応PRのセクションが描かれているか）が要るため。理由ラベルが
   * 読めないリポジトリではnullで、案内パネルは出ず、タイトル欄のバッジだけになる。
   *
   * **表示するのは行き先が「承認欄」（コメント欄末尾）のときだけ**（#2924）。行き先が
   * このカードのすぐ下にある本体パネル（計画パネル・質問パネル・対応PRセクション）を
   * 指す場合は、案内は「もう1段上から下を指すだけ」になるため出さない。
   */
  checkUserGuidance?: CheckUserGuidance | null;
  /**
   * 計画フェーズを通らずに実装へ入ったIssueかどうか（#2069・`isPlanningPhaseSkipped`の結果）。
   *
   * 判定にIssueのコメントが要るため、解決は親（Issue詳細）に任せている。このカードは
   * コメントを持っておらず、ここで取り直すと同じ取得が2本走る。
   */
  planningSkipped?: boolean;
  /**
   * 「developへマージ」段の内訳（#2816・`resolveIssuePullRequestProgress`の結果）。
   *
   * 判定材料が対応PRの取得結果なので、解決は親（Issue詳細）に任せている。このカードは
   * 対応PRを持っておらず、ここで取り直すと同じ取得が2本走る（`planningSkipped`と同じ形）。
   */
  pullRequestProgress?: IssuePullRequestProgress | null;
  /** 対応PRを取得中・取得失敗のとき（#6701） */
  pullRequestFetchState?: PullRequestFetchState | null;
  /** 計画レビューを作成中か（#4160）。作成中は進捗ステッパーを確認待ちの橙にしない */
  planReviewCreating?: boolean;
  /** マージ前のチェックが動いている間は確認待ちにしない（#6398） */
  mergeChecksRunning?: boolean;
  /**
   * 「別のAIで続ける」（#3496）に必要な材料。**渡されたときだけ、導線を出す**（稼働中はセッション詳細、終了後は再開メニュー）。
   *
   * 承認済みの計画（「おまかせ」の判定に渡す）とモデルの初期値は、親（Issue詳細）が
   * すでに持っている。このカードで取り直すと同じ取得が2本走る（`planningSkipped`と同じ形）。
   */
  handoff?: {
    comments: readonly IssueComment[];
    claudeLocalModel: ClaudeLocalModelSetting;
    codexModel: CodexModelSetting;
    onCommentCreated: (comment: IssueComment) => void;
  };
};

/**
 * 「いま何が起きているか」を1枚にまとめたカード（#1577）。
 *
 * 進捗ステップ・積んだジョブ・セッションの様子・横断質問・Claudeの回答待ち・実行のキャンセルは
 * どれも同じ問いへの答えなのに、それぞれ独立したブロックとして縦に5段積まれていた。ここで
 * 1枚に収め、**中身が1つも無いIssueではカードごと描かない**（大多数のIssueはむしろ短くなる）。
 *
 * 各子コンポーネントの判定・文言・押せる条件は変えていない。入れ物と並べ方だけを変えている。
 */
export function IssueStatusCard({
  issue,
  onIssueUpdated,
  dispatch,
  dispatchJob,
  issueSession,
  executionTarget,
  workflowRun,
  workflowRunId,
  qaAnswerPending,
  checkUserGuidance = null,
  planningSkipped = false,
  pullRequestProgress = null,
  pullRequestFetchState = null,
  planReviewCreating = false,
  mergeChecksRunning = false,
  handoff,
}: IssueStatusCardProps) {
  // 「別のAIで続ける」を再開メニューの項目から開くための状態（#3516）。終了したセッションだけが使う
  const [handoffOpen, setHandoffOpen] = useState(false);
  const handoffInMenu =
    handoff !== undefined &&
    issueSession !== null &&
    issueSession.state !== "ALIVE" &&
    resolveIssueImplementationAgent(issueSession) !== "gemini";
  // ステップはProject Statusを持たないIssueでは何も描かない（`WorkflowStatusSteps`と同じ判定）
  const hasSteps = getWorkflowStepIndex({ projectStatus: issue.projectStatus }) !== null;
  // キャンセルボタンが出る条件（`CancelWorkflowRunButton`と同じ判定）
  const hasCancelableRun =
    workflowRun !== null && workflowRun.status !== "completed" && workflowRunId !== null;
  /**
   * ジョブもセッションも届いていないのに、ローカルで動いていることだけが分かっている状態（#1815）。
   *
   * 実行を開始した直後・端末から`start-issue.sh`で起こした場合・記録が24時間で落ちた後が
   * これにあたる。**開始の主導線（塗りつぶしのボタン）はこの状態でも引っ込める**ため、
   * 代わりに何が起きているのかを1行出す。出さないとカードごと描かれず、押した結果が
   * 画面から消えるだけになる。判定・文言はコメント欄の案内（`LocalSessionCommentNotice`）と
   * 同じく`11.local`を根拠にする（`resolveIssueExecutionTarget`）。
   */
  const localOnly =
    !executionTarget.expectsActionsRun && dispatchJob === null && issueSession === null;
  // 実装セッションの依存待ち（#4321）。待ち中のものと、直近に終わったもの（再開失敗を含む）
  const dependencyWait =
    (dispatch.dependencyWaits ?? []).find(
      (w) => w.repositoryFullName === issue.repositoryFullName && w.issueNumber === issue.number,
    ) ?? null;
  // 依存先を持たない日付待ち（#6742）。確認待ち（質問・停止）で、走っているセッションが無い
  // Issueにだけ「日時を決めて待つ」を出す
  const canScheduleDateWait =
    dependencyWait === null &&
    isApprovalPending(issue.labels) &&
    (checkUserReason(issue.labels) === "blocked" || checkUserReason(issue.labels) === "input") &&
    issueSession?.state !== "ALIVE";
  const hasActivity =
    dependencyWait !== null ||
    dispatchJob !== null ||
    issueSession !== null ||
    localOnly ||
    qaAnswerPending ||
    hasCancelableRun ||
    canScheduleDateWait;
  /**
   * 起動ジョブの行をセッションの行へ畳むか（#1676）。
   *
   * 起動が成功していてセッションが立っていれば、2つは同じ「サブPCで動いている」ことを
   * 2行で言っているだけになる。**起動が終わっていないあいだは畳まない**（「順番待ちの理由」
   * 「失敗理由」「取り消し」は`DispatchJobStatus`にしか無い）。
   */
  const foldedLaunchJob =
    issueSession !== null && dispatchJob?.status === "SUCCEEDED" ? dispatchJob : null;
  // 案内パネル（`CheckUserReasonNotice`）を出すか（#2924）
  const showGuidanceNotice = isCheckUserNoticeShownInStatus(checkUserGuidance);

  if (!hasSteps && !hasActivity && !showGuidanceNotice) return null;

  return (
    <div className="flex flex-col gap-3 rounded-lg border bg-muted/40 p-3">
      {/* 同じことを2回言わせない（#2057）。実行先（「DeskMiniで実行中」）は下のセッションの行が
          言うので、行が出ないときだけステッパーが受け持つ。確認待ちの文言はタイトル欄の
          バッジが受け持つ（#6021） */}
      {hasSteps && (
        <WorkflowStatusSteps
          labels={mergeChecksRunning ? withoutCheckUserLabels(issue.labels) : issue.labels}
          projectStatus={issue.projectStatus}
          executionTarget={executionTarget}
          showExecutionTarget={issueSession === null}
          planningSkipped={planningSkipped}
          pullRequestProgress={pullRequestProgress}
          pullRequestFetchState={pullRequestFetchState}
          planReviewCreating={planReviewCreating}
          releaseLeftover={resolveReleaseLeftover(issue)}
        />
      )}

      {/* 確認待ちのIssueを開いた直後に、次に押すものが分かるようにする（#1663）。行き先が
          このカードのすぐ下（計画・質問・対応PR）ならその本体パネルが既に見えているので
          出さず、行き先がコメント欄末尾（承認欄）やRemote Controlのときだけ出す（#2924） */}
      {showGuidanceNotice && checkUserGuidance && (
        <CheckUserReasonNotice guidance={checkUserGuidance} />
      )}

      {hasActivity && (
        <div className="flex flex-col gap-2 border-t pt-3 empty:hidden">
          {dispatchJob && !foldedLaunchJob && (
            <DispatchJobStatus
              job={dispatchJob}
              isSubmitting={dispatch.isSubmitting}
              onCancel={() => void dispatch.cancel(dispatchJob.id)}
              waitReason={describeDispatchJobWaitReason(dispatchJob, dispatch.hosts)}
            />
          )}
          {dependencyWait && <DependencyWaitPanel wait={dependencyWait} dispatch={dispatch} />}
          {!dependencyWait && issue.labels.some((l) => l.name === "11.local") && (
            <LegacyHoldNotice
              repositoryFullName={issue.repositoryFullName}
              issueNumber={issue.number}
              dispatch={dispatch}
            />
          )}
          {canScheduleDateWait && (
            <DateWaitScheduleControl
              repositoryFullName={issue.repositoryFullName}
              issueNumber={issue.number}
              dispatch={dispatch}
            />
          )}
          {issueSession && (
            <IssueSessionStatus
              session={issueSession}
              dispatch={dispatch}
              align="responsive"
              launchJob={foldedLaunchJob}
              hideControls
              // 稼働中の「別のAIで続ける」はセッション詳細の中に置く（#6031）
              detailActions={
                handoff && issueSession.state === "ALIVE" ? (
                  <SessionHandoffButton
                    issue={issue}
                    session={issueSession}
                    dispatch={dispatch}
                    comments={handoff.comments}
                    claudeLocalModel={handoff.claudeLocalModel}
                    codexModel={handoff.codexModel}
                    onCommentCreated={handoff.onCommentCreated}
                  />
                ) : undefined
              }
            />
          )}
          {/* 終了したセッションを呼び戻す（#1830）。**終了した行のすぐ下に置く。**
              押す人が見ているのは「終了しました」と出ている場所で、そこから別の場所にある
              起動ボタンを探させると、会話の続きから戻れること自体に気づけない */}
          {issueSession && (
            <SessionRecoveryButton
              issue={issue}
              session={issueSession}
              dispatch={dispatch}
              actionsRun={workflowRun}
              onIssueUpdated={onIssueUpdated}
              align="responsive"
              onHandoff={handoffInMenu ? () => setHandoffOpen(true) : undefined}
            />
          )}
          {/* 別のAIで続ける（#3496）。**終了したセッションでは、再開メニューの項目から開く**
              （#3516。同じ行に「別のAIを選んで起動し直す」導線を2つ並べない）。生きている
              セッションの分はセッション詳細の中にある（上の`detailActions`） */}
          {issueSession && handoff && handoffInMenu && (
            <SessionHandoffButton
              issue={issue}
              session={issueSession}
              dispatch={dispatch}
              comments={handoff.comments}
              claudeLocalModel={handoff.claudeLocalModel}
              codexModel={handoff.codexModel}
              onCommentCreated={handoff.onCommentCreated}
              open={handoffOpen}
              onOpenChange={setHandoffOpen}
            />
          )}
          {localOnly && (
            <div className="flex w-full flex-wrap items-center justify-end gap-x-2 gap-y-1 text-xs md:justify-start">
              <span className="inline-flex w-fit items-center gap-1 rounded-full bg-muted px-2 py-0.5 font-medium text-muted-foreground ring-1 ring-inset ring-border">
                <Server className="size-3.5" />
                ローカルで対応中
              </span>
              <span className="text-muted-foreground">
                無人実行（GitHub Actions）はこのIssueに反応しません
              </span>
            </div>
          )}
          <CodeReviewJobStatus issue={issue} dispatch={dispatch} align="responsive" />
          {(qaAnswerPending || hasCancelableRun) && (
            <div className="flex flex-wrap items-center justify-end gap-2 md:justify-start">
              {qaAnswerPending && (
                <span className="inline-flex min-h-11 w-fit items-center gap-1.5 rounded-full bg-blue-500/15 px-3 py-1 text-xs font-medium text-blue-600 ring-1 ring-inset ring-blue-500 md:min-h-0 md:px-2.5 dark:text-blue-400">
                  {/* 待っているのは処理なのでアイコンを回す（#2309）。一覧の行・コメント欄の
                      吹き出しと同じ表現にそろえる。**承認待ち（琥珀）は人待ちなので回さない** */}
                  <Loader2 className="size-3 animate-spin" />
                  Claudeの回答待ち
                </span>
              )}
              <CancelWorkflowRunButton
                run={workflowRun}
                runId={workflowRunId}
                repositoryFullName={issue.repositoryFullName}
              />
            </div>
          )}
        </div>
      )}
    </div>
  );
}
