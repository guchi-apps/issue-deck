"use client";

import { InfoHint } from "@/components/ui/info-hint";
import { ChevronDown, Loader2, Server } from "lucide-react";

import { DispatchJobStatus } from "@/components/dashboard/dispatch-job-status";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useDispatchState, type DispatchStateHandle } from "@/hooks/use-dispatch-state";
import { useLocalSessionLaunch } from "@/hooks/use-local-session-launch";
import {
  describeDispatchEnqueueRejection,
  findBlockingSession,
  findDispatchJobForIssue,
  isActiveDispatchJobStatus,
  resolveDispatchTargetRejection,
  type AgentPauseReason,
  type DispatchHostView,
  type DispatchJobView,
} from "@/lib/dispatch/dispatch-job";
import { formatDispatchHostName } from "@/lib/dispatch/host-label";
import { describeDispatchJobWaitReason } from "@/lib/dispatch/queue-summary";
import type { DispatchSessionView } from "@/lib/dispatch/session-state";
import { isManualStepIssue } from "@/lib/github/approval-labels";
import { parseRepositoryFullName } from "@/lib/local-session";
import { cn } from "@/lib/utils";
import type { Issue } from "@/types/issue";

type StartLocalSessionButtonProps = {
  issue: Issue;
  onIssueUpdated: (issue: Issue) => void;
  /** 縦積みのレイアウト（スマホの詳細画面）向けに、ボタンを幅いっぱいにする */
  fullWidth?: boolean;
  /**
   * 起動ボタン自体を出すか（#1349・既定は出す）。
   *
   * **「実装を開始」ダイアログのトリガーが同じ画面に出ているときは`false`にする。**
   * あちらのトリガーは既定の実行先を文言にしている（#1262）ため、サブPCが既定なら
   * 「サブPCで開始」というボタンが2つ並ぶ。`false`のときは積んだジョブの状態表示だけを残す。
   *
   * **そのIssueがもう走っているとき（`isIssueExecutionPending`）も`false`にする**（#1667）。
   * 押せない理由を添えたボタンを残すより、開始の導線ごと消す方が誤操作が起きない。
   */
  showStartButton?: boolean;
  /**
   * 積んだジョブの状態表示（`DispatchJobStatus`）をここで出すか（#1468・既定は出す）。
   *
   * **横並びのツールバーへ埋め込む場合は`false`にする。** 状態表示は`w-full`で、`flex-wrap`の
   * ツールバーへ混ぜるとボタン列自体が縦に膨らみ、リポジトリ名の行から押し出される。PCの
   * Issue詳細では親（`issue-detail.tsx`）がツールバーの下の行に自分で描画する。
   */
  showJobStatus?: boolean;
  /**
   * 親が既に取得しているディスパッチ状態（#1262）。渡すと自前で取得しない。
   * **同じ画面に取得口を増やさないため**、Issue詳細では親で1回だけ取得して配る。
   */
  dispatch?: DispatchStateHandle;
};

/**
 * サブPCのClaude Codeセッションを起動するボタン（#1179・#1180）と、積んだジョブの状態表示。
 *
 * **起動先が「このPC」だった経路（`issuedeck://`）は#1263で廃止した。** 手元で作業するときは
 * VS Codeを自分で開いているので、必要なのはセッションを丸ごと立てることではなく開いている
 * セッションへ貼れる文面で、そちらは「実装を開始」ダイアログの実行先に並べている。
 *
 * このコンポーネントが残っているのは、**ダイアログが閉じたあとに積んだ結果を出す場所が要る**
 * ため（順番待ち・起動中・失敗。#1248）。
 *
 * **起動ボタンは、「実装を開始」ダイアログのトリガーが同じ画面に無いときだけ出す**（#1349）。
 * あちらのトリガーは既定の実行先を文言にしている（#1262）ので、両方出すと「サブPCで開始」が
 * 2つ並ぶ。逆に、着手済み・承認待ちでダイアログが消える状態（`canStartImplementation`が
 * `false`）では**ここが唯一のサブPC起動の導線**になるため、消してしまうと落ちたセッションを
 * 立て直せなくなる。ただし**そのIssueがもう走っている間だけは、こちらも出さない**（#1667）。
 * 未完了のジョブ・生きているセッションが無くなれば導線は戻るので、立て直しは塞がない。
 *
 * 起動そのもの（`11.local`を付けてジョブを積む）は`useLocalSessionLaunch`が持ち、終了した
 * セッションを呼び戻す「セッションを復旧」（#1830）と共有している。
 */
export function StartLocalSessionButton({
  issue,
  onIssueUpdated,
  fullWidth,
  showStartButton = true,
  showJobStatus = true,
  dispatch: injectedDispatch,
}: StartLocalSessionButtonProps) {
  // closedなIssueは起動しても実装対象が無い。リポジトリ名が壊れている場合は起動先へ渡せない。
  // 手作業Issue（`71.manual-step`）も同じく起動先が無い（実行者が人）ので出さない（#1280）
  const isAvailable =
    parseRepositoryFullName(issue.repositoryFullName) !== null &&
    issue.state === "open" &&
    !isManualStepIssue(issue.labels);
  // フックは早期returnより前に、常に同じ順で呼ぶ必要がある。導線を出さない場合は取得もしない。
  // 親から渡されている場合はそちらを使い、自前の取得は止める（#1262）
  const ownDispatch = useDispatchState(injectedDispatch === undefined && isAvailable);
  const dispatch = injectedDispatch ?? ownDispatch;
  // 起動の手順（`11.local`を付けてからジョブを積む）は「セッションを復旧」（#1830）と共有する
  const { launch, isSubmitting: isBusy, error } = useLocalSessionLaunch({
    issue,
    dispatch,
    onIssueUpdated,
  });

  if (!isAvailable) return null;

  const job = findDispatchJobForIssue(dispatch.jobs, issue.repositoryFullName, issue.number);
  const hasActiveJob = job !== null && isActiveDispatchJobStatus(job.status);
  // 起動済み（セッション生存中）のIssueは積ませない（#1311）
  const blockingSession = findBlockingSession({
    sessions: dispatch.sessions,
    hosts: dispatch.hosts,
    repositoryFullName: issue.repositoryFullName,
    issueNumber: issue.number,
  });
  // 起動先が1つしか無いならメニューを開かせない。選択肢が1つのメニューを開かせる意味が無い
  const onlyHost = dispatch.hosts.length === 1 ? (dispatch.hosts[0] ?? null) : null;
  const onlyHostRejection = onlyHost
    ? resolveDispatchTargetRejection({
        host: onlyHost,
        repositoryFullName: issue.repositoryFullName,
        hasActiveJob,
        blockingSession,
        // このボタンは既定エージェント（claude）でしか起動しない（#2994）
        agentPauseReason: dispatch.agentPause.claude,
      })
    : null;

  // 申告しているサブPCが1台も無ければ導線を出さない（起動を届ける先が無い）
  if (dispatch.hosts.length === 0) return null;

  // 横並びのツールバー（PC）では右寄せ、縦積み（スマホ）では左寄せに揃える
  const textClassName = cn(
    "w-full break-words text-sm",
    fullWidth ? "text-left" : "text-right",
    "text-muted-foreground",
  );

  const rejectionMessage =
    showStartButton && onlyHostRejection
      ? describeDispatchEnqueueRejection(onlyHostRejection, {
          hostName: onlyHost?.name ?? "",
          repositoryFullName: issue.repositoryFullName,
          session: blockingSession,
          agentPauseReason: dispatch.agentPause.claude,
        })
      : null;

  const startButton = onlyHost ? (
    <Button
      variant="outline"
      size={fullWidth ? "default" : "sm"}
      className={fullWidth ? "w-full" : undefined}
      onClick={() => void launch(onlyHost.name)}
      disabled={isBusy || onlyHostRejection !== null}
    >
      {isBusy ? <Loader2 className="animate-spin" /> : <Server />}
      {formatDispatchHostName(onlyHost.name)}で開始
    </Button>
  ) : null;

  return (
    <>
      {!showStartButton ? null : onlyHost ? (
        // disabledなボタンは押せず理由を読めないので、横の情報アイコンで開く（#6485）
        rejectionMessage && !fullWidth ? (
          <span className="inline-flex items-center gap-1" title={rejectionMessage}>
            {startButton}
            <InfoHint label="開始できない理由">{rejectionMessage}</InfoHint>
          </span>
        ) : (
          startButton
        )
      ) : (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="outline"
              size={fullWidth ? "default" : "sm"}
              className={fullWidth ? "w-full" : undefined}
              disabled={isBusy}
            >
              {isBusy ? <Loader2 className="animate-spin" /> : <Server />}
              DeskMiniで開始
              <ChevronDown />
            </Button>
          </DropdownMenuTrigger>
          {/* スマホの画面幅（DeskMini起動の主な用途）でも収まるよう、幅は画面からはみ出さない */}
          <DropdownMenuContent align="end" className="w-72 max-w-[calc(100vw-2rem)]">
            <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">
              起動先を選ぶ
            </DropdownMenuLabel>
            {dispatch.hosts.map((host) => (
              <DispatchHostMenuItem
                key={host.name}
                host={host}
                jobs={dispatch.jobs}
                concurrency={dispatch.concurrency}
                repositoryFullName={issue.repositoryFullName}
                hasActiveJob={hasActiveJob}
                blockingSession={blockingSession}
                agentPauseReason={dispatch.agentPause.claude}
                onSelect={() => void launch(host.name)}
              />
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      {/* 押せない理由は、ホバーの無いスマホ（`fullWidth`）でだけ本文で出す。PCのツールバーでは
          `w-full`の本文がボタン列を縦に膨らませてしまうのでtitleへ寄せた（#1468）。
          ボタンを出していないときは「押せない理由」を出す相手がいないので添えない */}
      {rejectionMessage && fullWidth && <p className={textClassName}>{rejectionMessage}</p>}
      {showJobStatus && job && (
        <DispatchJobStatus
          job={job}
          align={fullWidth ? "start" : "end"}
          isSubmitting={dispatch.isSubmitting}
          onCancel={() => void dispatch.cancel(job.id)}
          // 「順番待ち」のまま進まないときの理由（#1394）。上限で待っているのか、
          // pollerが落ちているのかを、押した本人が見ている場所で区別できるようにする
          waitReason={describeDispatchJobWaitReason(job, dispatch.hosts)}
        />
      )}
      {(error || dispatch.error) && (
        <p className={cn(textClassName, "text-destructive")}>{error ?? dispatch.error}</p>
      )}
    </>
  );
}

/**
 * 起動先1件ぶんのメニュー項目。**選べない場合は理由を添えて押せなくする**（#1180）。
 * 理由の判定と文言はAPI側（`enqueueDispatchJob`）と同じものを使う。
 */
function DispatchHostMenuItem({
  host,
  jobs,
  concurrency,
  repositoryFullName,
  hasActiveJob,
  blockingSession,
  agentPauseReason,
  onSelect,
}: {
  host: DispatchHostView;
  jobs: DispatchJobView[];
  concurrency: number | null;
  repositoryFullName: string;
  hasActiveJob: boolean;
  blockingSession: DispatchSessionView | null;
  agentPauseReason: AgentPauseReason | null;
  onSelect: () => void;
}) {
  const rejection = resolveDispatchTargetRejection({
    host,
    repositoryFullName,
    hasActiveJob,
    blockingSession,
    agentPauseReason,
  });
  const hostJobs = jobs.filter((job) => job.targetHost === host.name);
  const running = hostJobs.filter(
    (job) => job.status === "CLAIMED" || job.status === "RUNNING",
  ).length;
  const queued = hostJobs.filter((job) => job.status === "QUEUED").length;

  // 積めるときは滞留具合を出す。上限に達していれば、押しても順番待ちになると分かる
  const load = [
    concurrency === null ? `実行中 ${running}` : `実行中 ${running}/${concurrency}`,
    queued > 0 ? `待機 ${queued}` : null,
  ]
    .filter(Boolean)
    .join("、");

  const description = rejection
    ? describeDispatchEnqueueRejection(rejection, {
        hostName: host.name,
        repositoryFullName,
        session: blockingSession,
      })
    : `ジョブを積みます。${formatDispatchHostName(host.name)}が取りに来た時点で起動します（${load}）`;

  return (
    <DropdownMenuItem
      className="flex-col items-start gap-0.5"
      disabled={rejection !== null}
      onSelect={onSelect}
    >
      <span className="flex items-center gap-2 font-medium">
        <Server className="size-3.5" />
        {formatDispatchHostName(host.name)}
      </span>
      <span className="whitespace-normal text-xs text-muted-foreground">{description}</span>
    </DropdownMenuItem>
  );
}
