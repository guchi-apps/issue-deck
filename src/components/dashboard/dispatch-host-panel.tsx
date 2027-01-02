"use client";

import {
  ChevronRight,
  ExternalLink,
  Loader2,
  Monitor,
  Power,
  RefreshCw,
  TerminalSquare,
  X,
} from "lucide-react";
import { useState, type ReactNode } from "react";

import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";

import { DispatchIssueTitle } from "@/components/dashboard/dispatch-issue-title";
import { ReleaseJobRowItem } from "@/components/dashboard/dispatch-release-section";
import { DispatchMetaLine } from "@/components/dashboard/dispatch-meta-line";
import { ModelDot } from "@/components/dashboard/model-dot";
import { SessionCloseDialog } from "@/components/dashboard/session-close-dialog";
import { pickPrimaryModel } from "@/lib/agent-model-color";
import {
  describePlanReviewAssignee,
  type DispatchHostView,
  type DispatchJobView,
  dispatchJobAgentModel,
} from "@/lib/dispatch/dispatch-job";
import {
  describePlanReviewMovedFrom,
  describePlanReviewTakeover,
  describePlanReviewWaitReason,
  selectHostPlanReviewRows,
  type PlanReviewHostRow,
} from "@/lib/dispatch/plan-review-host-rows";
import {
  findSessionControlJobForIssue,
  isActiveDispatchJobStatus,
  isDispatchHostAtSessionCapacity,
  resolveSessionControlRejection,
} from "@/lib/dispatch/dispatch-job";
import {
  describeDispatchHostCheckout,
  describeDispatchHostSelfUpdate,
  shouldShowDispatchHostSelfUpdateButton,
  type DispatchHostCheckoutRow,
  type DispatchHostCheckoutTone,
  type DispatchHostSelfUpdateRow,
} from "@/lib/dispatch/host-checkout";
import { formatDispatchHostName } from "@/lib/dispatch/host-label";
import {
  REMOTE_SESSION_MAX_PER_HOST,
  describeRemoteSessionStatus,
  selectHostRemoteSessions,
  type RemoteSessionView,
} from "@/lib/dispatch/remote-session-rules";
import {
  describeDispatchHostLaunchHold,
  describeDispatchHostMetrics,
  formatHostMetricPercent,
  type DispatchHostMetricRow,
  type DispatchHostMetricTone,
} from "@/lib/dispatch/host-metrics";
import {
  describeDispatchHostReboot,
  describeDispatchHostRebootJob,
  describeRebootRejection,
  resolveRebootRejection,
  type DispatchHostRebootJobRow,
  type DispatchHostRebootRow,
} from "@/lib/dispatch/host-reboot";
import {
  describeSessionReap,
  resolveIssueImplementationAgent,
  summarizeIssueSession,
  type IssueSessionTone,
} from "@/lib/dispatch/issue-session";
import {
  selectHostRebootJob,
  selectHostSelfUpdateJob,
  selectHostSessions,
} from "@/lib/dispatch/queue-summary";
import { describeAgentModelText, type ReleaseJobRow } from "@/lib/dispatch/release-activity-rows";
import type { DispatchSessionView } from "@/lib/dispatch/session-state";
import { formatRelativeDate } from "@/lib/format-relative-date";
import { cn } from "@/lib/utils";

/**
 * ホストの様子（セッション本数・リソース使用率・動いているセッション）を1枚にまとめる（#1567）。
 *
 * **従来はセッションの本数（`サブPCのセッション 6/12`）しか出ていなかった。** その6本が何なのかは
 * `tmux ls`かops-dashboardを開くまで分からず、CPU・メモリも同様だったため、「もう1本起こして
 * よいか」を判断するたびにアプリを移ることになっていた。
 *
 * **PCの実行キュー（`dispatch-queue-button.tsx`）とスマホのホーム画面
 * （`mobile/mobile-home-screen.tsx`）が同じものを使う。** 片方だけに置くと、外出先で見たときに
 * 何が動いているのか分からないという元の状態がスマホ側に残る。
 * スマホ側は#1638でいったんヘッダーの実行状況シートへ移したが、ホームを開いても「いま何が
 * 動いているか」が分からなくなったため#1690で戻した。**同じ部品を2か所に置く代わりに、
 * ホームは`compact`で縮めたホストの様子（#1933）、ヘッダーのシートはそれに加えて動いている
 * セッションとキュー全体（順番待ち・失敗・停止操作）**という切り分けにしてある。
 *
 * **`compact`はスマホのホーム専用**（#1933）。使用率を横並びにし、セッションの一覧・
 * スクリプトの版（遅れているときを除く）・「更新して再起動」を落として、カード全体を
 * 実行状況シートを開くボタンにする。#1690で戻した時点のカードは縦242pxあり、それだけで
 * メニューの1行目を画面の外へ押し出していた。**#1638の「ホームから消えて分からなくなる」が
 * 再発しないのは、動いているセッションが消えるのではなく1タップ先へ移るだけだから**で、
 * 入力待ちのセッションがあることは縮めた側の見出しにも残す（`waitingCount`）。
 *
 * **セッションの行の文言・配色は`summarizeIssueSession`をそのまま使う**（Issue詳細の
 * `issue-session-status.tsx`と同じ）。ここで独自の言い方を作ると、同じセッションが画面に
 * よって違う状態に見える。
 *
 * **使用率で何かを止めることはしない。** 起動を止めているのはセッション本数の上限（#1361）と
 * 同時実行数だけで、ここは人が判断するための計器（`docs/multi-agent/gates.md`）。
 */

const METRIC_TONE_CLASS: Record<DispatchHostMetricTone, { bar: string; text: string }> = {
  normal: { bar: "bg-muted-foreground/60", text: "text-muted-foreground" },
  warn: { bar: "bg-amber-500", text: "text-amber-700 dark:text-amber-400" },
  critical: { bar: "bg-destructive", text: "text-destructive" },
};

/**
 * チェックアウトの鮮度（#1612）の配色。**使用率と同じ3段階の同じ色**にして、画面の中で
 * 同じ色が違う重さを指さないようにする。
 */
const CHECKOUT_TONE_CLASS: Record<DispatchHostCheckoutTone, string> = {
  normal: "text-muted-foreground",
  warn: "text-amber-700 dark:text-amber-400",
  critical: "text-destructive",
};

const SESSION_TEXT_CLASS: Record<IssueSessionTone, string> = {
  running: "text-muted-foreground",
  waiting: "text-amber-700 dark:text-amber-400",
  done: "text-muted-foreground",
  error: "text-destructive",
};

export function DispatchHostPanel({
  hosts,
  sessions,
  remoteSessions = [],
  jobs = [],
  onOpenIssue,
  onOpenRemoteSessions,
  onStopRemoteSession,
  onCloseSession,
  onRequestSelfUpdate,
  onRequestReboot,
  compact = false,
  onOpenDetail,
  renderHostQueue,
  queuedCounts,
  onCancelPlanReview,
  releaseRows = [],
}: {
  hosts: readonly DispatchHostView[];
  sessions: readonly DispatchSessionView[];
  /**
   * 要求者の稼働中のリモートセッション（#4836）。右下の丸ボタンや左メニューから立てたものも
   * サブPCのtmuxで動いているので、Issueのセッションと同じカードに並べる。起動はリモート
   * セッション画面が持つ。渡さなければ従来どおり出さない
   */
  remoteSessions?: readonly RemoteSessionView[];
  /**
   * 積まれているジョブ（#1927）。**チェックアウトの更新（`SELF_UPDATE`）の結果を出すためだけに
   * 受け取る。** 渡さなければ従来どおり、押した後は何も出ない。
   */
  jobs?: readonly DispatchJobView[];
  /**
   * セッションの行のタイトルから、そのIssueの詳細を開く（#1625）。渡さなければタイトルは
   * ただの文字列のまま（従来の表示）。**Issueのidが引けている行にだけリンクを出す**ので、
   * 押しても何も起きない行は生まれない。
   */
  onOpenIssue?: (issueId: string) => void;
  /** リモートセッションの小見出しから、リモートセッション画面を開く（#4836）。渡さなければ導線を出さない */
  onOpenRemoteSessions?: () => void;
  /**
   * リモートセッションを終了する（#4845）。渡さなければ行に終了ボタンを出さない
   * （`onRequestReboot`と同じ形）
   */
  onStopRemoteSession?: (id: string) => Promise<{ ok: true } | { ok: false; message: string }>;
  /**
   * Issueのセッションを終了する（#4881。Issue詳細の「セッション終了」と同じ`KILL`）。
   * 渡さなければ行に終了ボタンを出さない（`onStopRemoteSession`と同じ形）。押せるかどうかは
   * `jobs`に積まれている未処理の操作とホストの申告から決める
   */
  onCloseSession?: (
    session: DispatchSessionView,
  ) => Promise<{ ok: true } | { ok: false; message: string }>;
  /**
   * チェックアウトの更新を積む（#1875）。渡さなければボタンを出さない（`onOpenIssue`と同じ形）。
   *
   * これが無かった頃は`ssh`して`git pull && systemctl restart`する手作業Issueが、共有
   * ワークフローやpollerを直すたびに起票されていた（#1858・#1867）。
   */
  onRequestSelfUpdate?: (
    hostName: string,
  ) => Promise<{ ok: true } | { ok: false; message: string }>;
  /**
   * ホストごと再起動する（#2496）。渡さなければボタンを出さない（`onRequestSelfUpdate`と同じ形）。
   *
   * **「更新して再起動」とは別物。** あちらが畳むのはpollerのプロセスだけで走っているセッションは
   * 残るが、こちらはOSごと落ちる。これが無かった頃は、カーネル更新を当てるたびにsshして
   * `tmux ls`でセッションの有無を数えてから`sudo reboot`する手作業が要っていた
   * （guchi-apps/question#52・guchi-apps/subpc#68）。
   */
  onRequestReboot?: (
    hostName: string,
  ) => Promise<{ ok: true } | { ok: false; message: string }>;
  /**
   * 縮めた版で出す（#1933）。スマホのホーム専用で、使用率を横並びにしてセッションの一覧・
   * スクリプトの版（遅れているときを除く）・「更新して再起動」を落とす。
   * **`jobs`・`onRequestSelfUpdate`は渡さなくてよい**——押した結果を出す先はシート側になる。
   */
  compact?: boolean;
  /**
   * カード全体を押したときの受け取り手（#1933）。渡すとカードがボタンになる。
   * **`compact`と組にして使う**——縮めていない版はセッションの行にリンクを、更新の行に
   * ボタンを持っており、ボタンで包むとその中にボタンが入る。
   */
  onOpenDetail?: () => void;
  /**
   * そのホストの順番待ちをカードの下側へ差し込む（#5589）。どのホストで待っているかが分かるよう、
   * 全ホスト共通の枠ではなくカードの中に置く。渡さなければ出さない。`compact`では使わない
   * （件数だけを`queuedCount`で出す）。
   */
  renderHostQueue?: (host: DispatchHostView) => React.ReactNode;
  /** `compact`のカードに出す、ホスト別の順番待ち件数（#5589） */
  queuedCounts?: Readonly<Record<string, number>>;
  /**
   * 起動待ちの計画レビューを取り消す（#5655）。渡さなければ行に×を出さない
   * （`onStopRemoteSession`と同じ形）
   */
  onCancelPlanReview?: (jobId: string) => void | Promise<unknown>;
  /** 本番リリースの未完了ジョブ（#5830）。宛先ホストのカードに出す。`compact`では件数だけ */
  releaseRows?: readonly ReleaseJobRow[];
}) {
  if (hosts.length === 0) return null;

  return (
    <div className="flex flex-col gap-2">
      {hosts.map((host) => (
        <HostCard
          key={host.name}
          host={host}
          hosts={hosts}
          sessions={selectHostSessions(sessions, host.name)}
          remoteSessions={selectHostRemoteSessions(remoteSessions, host.name)}
          selfUpdateJob={selectHostSelfUpdateJob(jobs, host.name)}
          rebootJob={selectHostRebootJob(jobs, host.name)}
          onOpenIssue={onOpenIssue}
          onOpenRemoteSessions={onOpenRemoteSessions}
          onStopRemoteSession={onStopRemoteSession}
          jobs={jobs}
          onCloseSession={onCloseSession}
          onRequestSelfUpdate={onRequestSelfUpdate}
          onRequestReboot={onRequestReboot}
          compact={compact}
          onOpenDetail={onOpenDetail}
          queueSlot={renderHostQueue?.(host) ?? null}
          queuedCount={queuedCounts?.[host.name] ?? 0}
          onCancelPlanReview={onCancelPlanReview}
          releaseRows={releaseRows.filter((row) => row.host === host.name)}
        />
      ))}
    </div>
  );
}

function HostCard({
  host,
  hosts,
  sessions,
  remoteSessions,
  selfUpdateJob,
  rebootJob,
  onOpenIssue,
  onOpenRemoteSessions,
  onStopRemoteSession,
  jobs,
  onCloseSession,
  onRequestSelfUpdate,
  onRequestReboot,
  compact,
  onOpenDetail,
  queueSlot,
  queuedCount,
  onCancelPlanReview,
  releaseRows,
}: {
  host: DispatchHostView;
  releaseRows: readonly ReleaseJobRow[];
  /** 全ホスト（#5722）。起動待ちの計画レビューを別のホストが引き取れるかの表示に使う */
  hosts: readonly DispatchHostView[];
  queueSlot: React.ReactNode;
  queuedCount: number;
  onCancelPlanReview?: (jobId: string) => void | Promise<unknown>;
  sessions: DispatchSessionView[];
  remoteSessions: RemoteSessionView[];
  selfUpdateJob: DispatchJobView | null;
  rebootJob: DispatchJobView | null;
  onOpenIssue?: (issueId: string) => void;
  onOpenRemoteSessions?: () => void;
  onStopRemoteSession?: (id: string) => Promise<{ ok: true } | { ok: false; message: string }>;
  jobs: readonly DispatchJobView[];
  onCloseSession?: (
    session: DispatchSessionView,
  ) => Promise<{ ok: true } | { ok: false; message: string }>;
  onRequestSelfUpdate?: (
    hostName: string,
  ) => Promise<{ ok: true } | { ok: false; message: string }>;
  onRequestReboot?: (
    hostName: string,
  ) => Promise<{ ok: true } | { ok: false; message: string }>;
  compact?: boolean;
  onOpenDetail?: () => void;
}) {
  const metrics = describeDispatchHostMetrics(host);
  // メモリ・SWAPの逼迫で新しいセッションの起動を見送っているか（#2095）。**出さないと
  // 「順番待ちのまま進まない」としか見えず、pollerが落ちている状態と区別が付かない**（#1394と同じ）
  const launchHold = describeDispatchHostLaunchHold(host);
  // いま動いているスクリプトがどの版か（#1612）。**pollerは自分と同じチェックアウトの
  // 回収スクリプト・ランチャーを動かすため、developへマージしただけでは効かない。**
  // ここに出しておかないと、効いていないことに気付く手掛かりがどこにも無い
  const checkout = describeDispatchHostCheckout(host);
  // 計画レビュー（#5655）。**tmuxの写しだけでなくジョブの状態から組む**——写しはpollerの申告周期
  // でしか更新されず、1分足らずで終わるレビューや起動待ちは一度も載らなかった
  const planReviewRows = selectHostPlanReviewRows({ host, jobs, now: new Date() });
  const atCapacity = isDispatchHostAtSessionCapacity(host);
  // 申告していない古いpollerでは本数そのものが不明。0本と混ぜない（#1394）
  const hasSessionCount = host.maxSessions !== null && host.liveSessions !== null;
  // 押した更新がどうなったか（#1927）。**遅れが解消した後も、結果が出るまでは出し続ける**
  // （成功すれば`behindCount`は0になるが、そこでボタンごと消すと「押しても何も起きなかった」
  // ままに見える）
  const selfUpdate = describeDispatchHostSelfUpdate(selfUpdateJob);
  // **チェックアウトが最新でも、走っているコードが古ければ出す**（#2815）。`git pull`だけでは
  // プロセスの中身が入れ替わらないため、`behindCount`が0に戻った後も古い版が走り続ける。
  // `SELF_UPDATE`は追い付いていても`exec`で入れ替わるので、そのまま押せばこの状態も解ける
  const canSelfUpdate =
    onRequestSelfUpdate !== undefined &&
    host.selfUpdateCapable === true &&
    shouldShowDispatchHostSelfUpdateButton(host.checkout, selfUpdate !== null);
  const canRestartPoller =
    onRequestSelfUpdate !== undefined && host.selfUpdateCapable === true && host.online;
  // ホストごと再起動できるか（#2496）。**「更新して再起動」とは別物**で、こちらはOSごと落ちる
  const reboot = describeDispatchHostReboot(host);
  const rebootResult = describeDispatchHostRebootJob(rebootJob);
  // **出すのは「再起動が要る」ときと、押した結果がまだ読める間だけ**（`canSelfUpdate`と同じ考え方）。
  // 常に置くと、落とす理由が無いときにも取り返しのつかないボタンがカードに並び続ける。
  // 落とすのは`/var/run/reboot-required`があるときだけ、という#52の結論とも揃う
  const canReboot =
    onRequestReboot !== undefined &&
    host.rebootCapable === true &&
    (reboot?.tone === "warn" || rebootResult !== null);
  if (compact) {
    return (
      <CompactHostCard
        host={host}
        metrics={metrics}
        checkout={checkout}
        launchHold={launchHold}
        atCapacity={atCapacity}
        hasSessionCount={hasSessionCount}
        waitingCount={countWaitingSessions(sessions)}
        remoteCount={remoteSessions.length}
        queuedCount={queuedCount}
        planReviewCount={planReviewRows.length}
        releaseCount={releaseRows.length}
        onOpenDetail={onOpenDetail}
      />
    );
  }

  return (
    <div className="rounded-md border p-2">
      {/* **遅れているとき・pollerが古いコードのまま走っているとき（#2815）と、押した更新の
          結果がまだ読める間は「更新して再起動」。** それ以外でも、pollerだけは再起動できる
          （#5557。plist・`dispatch.env`を変えた後の反映や挙動の切り分け用で、中身は同じ
          `SELF_UPDATE`）。対応していないpollerにはどちらも出さない（配っても未知の種別として
          失敗するだけ）。ボタンは見出し行の右端に置き、カードの上2行に収める（#6010） */}
      {(canSelfUpdate || canRestartPoller) && onRequestSelfUpdate ? (
        <SelfUpdateSection
          hostName={host.name}
          selfUpdate={selfUpdate}
          onRequestSelfUpdate={onRequestSelfUpdate}
          restartOnly={!canSelfUpdate}
          liveSessions={host.liveSessions}
          renderHeader={(button) => (
            <>
              <HostHeading
                host={host}
                atCapacity={atCapacity}
                hasSessionCount={hasSessionCount}
                action={button}
              />
              <CheckoutLine checkout={checkout} />
            </>
          )}
        />
      ) : (
        <>
          <HostHeading host={host} atCapacity={atCapacity} hasSessionCount={hasSessionCount} />
          <CheckoutLine checkout={checkout} />
        </>
      )}

      {/* **スクリプトの版の下、使用率の上に置く。** 判断に使うのは「いつから落としていないか」と
          「セッションが何本走っているか」で、後者は見出しに出ている。カードの中で
          「ホストそのものの状態」を上へ、「いま動いているもの」を下へ並べる順に合わせる */}
      {canReboot && reboot && (
        <RebootRow
          hostName={host.name}
          reboot={reboot}
          result={rebootResult}
          rejection={resolveRebootRejection({
            host,
            hasQueuedJob: rebootResult?.pending === true,
          })}
          onRequestReboot={onRequestReboot}
        />
      )}

      {metrics && (
        <div className="mt-1.5 grid grid-cols-[auto_1fr_auto] items-center gap-x-2 gap-y-1">
          {metrics.map((metric) => (
            <MetricRow key={metric.label} {...metric} />
          ))}
        </div>
      )}

      {/* **使用率の直後に置く。** 見送りの理由はその数字そのものなので、離すと何を見て
          止まっているのかが読み取れない（#2095） */}
      {launchHold && <LaunchHoldRow message={launchHold} />}

      {sessions.length > 0 && (
        <ul className="mt-2 flex flex-col gap-1 border-t pt-2">
          {sessions.map((session) => (
            <SessionRow
              key={session.tmuxSessionName}
              session={session}
              host={host}
              jobs={jobs}
              onOpenIssue={onOpenIssue}
              onClose={onCloseSession}
            />
          ))}
        </ul>
      )}
      {planReviewRows.length > 0 && (
        <div className="mt-2 border-t pt-2">
          {/* 実装セッションの本数上限（見出しの「セッション n/m」）には数えない別枠なので、
              リモートセッションと同じく小見出しで分ける（#5655） */}
          <div className="mb-1 flex items-baseline justify-between gap-2 text-[11px] text-muted-foreground">
            <span>計画レビュー {planReviewRows.length}</span>
            <span className="truncate">セッション上限には数えません</span>
          </div>
          <ul className="flex flex-col gap-1">
            {planReviewRows.map((row) => (
              <PlanReviewRow
                key={row.key}
                row={row}
                waitReason={
                  row.state === "queued"
                    ? joinPlanReviewNotes(
                        describePlanReviewWaitReason(host),
                        row.job
                          ? describePlanReviewTakeover({
                              job: row.job,
                              targetHost: host,
                              hosts,
                              now: new Date(),
                            })
                          : null,
                      )
                    : null
                }
                onOpenIssue={onOpenIssue}
                onCancel={onCancelPlanReview}
              />
            ))}
          </ul>
        </div>
      )}
      {/* 本番リリースのジョブ（#5830）。tmuxの名前が実装セッションの形ではないため、
          上の一覧と本数には入らない */}
      {releaseRows.length > 0 && (
        <div className="mt-2 border-t pt-2">
          <div className="mb-1 flex items-baseline justify-between gap-2 text-[11px] text-muted-foreground">
            <span>本番公開 {releaseRows.length}</span>
            <span className="truncate">セッション上限には数えません</span>
          </div>
          <ul className="flex flex-col gap-1">
            {releaseRows.map((row) => (
              <ReleaseJobRowItem key={row.jobId} row={row} />
            ))}
          </ul>
        </div>
      )}
      {/* **最下段に置く**（#4836）。Issueのセッションと違い本数の上限（見出しの
          「セッション n/m」）には数えない別枠なので、小見出しで分けて上限も別に出す */}
      {remoteSessions.length > 0 && (
        <RemoteSessionList
          sessions={remoteSessions}
          onOpenRemoteSessions={onOpenRemoteSessions}
          onStopRemoteSession={onStopRemoteSession}
        />
      )}
      {/* **最下段**（#5589）。順番待ちは「このホストで待っている」ものなので、カードの内側の下に置く */}
      {queueSlot}
    </div>
  );
}

/** カードの2行目。いま動いているスクリプトの版と、遅れの状態 */
function CheckoutLine({ checkout }: { checkout: ReturnType<typeof describeDispatchHostCheckout> }) {
  if (!checkout) return null;
  return (
    <div className="mt-1 flex items-baseline justify-between gap-2 text-[11px]">
      <span className="truncate text-muted-foreground">スクリプト {checkout.version}</span>
      <span className={cn("shrink-0", CHECKOUT_TONE_CLASS[checkout.tone])}>
        {checkout.status}
        {checkout.detail ? `（${checkout.detail}）` : ""}
      </span>
    </div>
  );
}

/**
 * チェックアウトの更新を積むボタンと、その結果（#1875・#1927）。
 *
 * **押した結果を必ずこの場に出す。** 以前は`void dispatch.requestSelfUpdate(...)`で戻り値を
 * 捨てており、積めなかった場合（未処理の更新がある・pollerが対応していない）も、届いた後に
 * pollerが失敗を返した場合も画面には何も出なかった。`SELF_UPDATE`は実行キューの一覧にも
 * 出ないため、「押しても反応しない」以外の見え方が無かった（#1927）。
 *
 * 押せない状態にするのは**届くのを待っている間だけ**。連打しても
 * `activeKey`のunique制約で弾かれるが、その拒否を見せても押した人にできることは無い。
 */
function SelfUpdateSection({
  hostName,
  selfUpdate,
  onRequestSelfUpdate,
  restartOnly = false,
  liveSessions = null,
  renderHeader,
}: {
  hostName: string;
  selfUpdate: DispatchHostSelfUpdateRow | null;
  /** 更新が要らないホストの「poller を再起動」（#5557）。押す前に確認を挟む */
  restartOnly?: boolean;
  liveSessions?: number | null;
  onRequestSelfUpdate: (
    hostName: string,
  ) => Promise<{ ok: true } | { ok: false; message: string }>;
  /** ボタンを差し込んでカードの上2行を描く。確認と結果はその下に出る（#6010） */
  renderHeader: (button: ReactNode) => ReactNode;
}) {
  const [sending, setSending] = useState(false);
  // 積めなかった理由（#1927）。**次に押すまで残す**（消えると押した結果が無かったことになる）
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const pending = sending || (selfUpdate?.pending ?? false);
  const notice = error
    ? { label: error, tone: "critical" as DispatchHostCheckoutTone }
    : selfUpdate;

  async function request() {
    setConfirming(false);
    setSending(true);
    setError(null);
    try {
      const result = await onRequestSelfUpdate(hostName);
      if (!result.ok) setError(result.message);
    } finally {
      setSending(false);
    }
  }

  const button = (
    <Button
      variant="outline"
      size="sm"
      className="h-6 shrink-0 px-2 text-[11px]"
      // 確認を出している間も消さない（見出し行の並びが跳ねないように）
      disabled={pending || (restartOnly && confirming)}
      onClick={() => (restartOnly ? setConfirming(true) : void request())}
    >
      {pending ? <Loader2 className="size-3 animate-spin" /> : <RefreshCw className="size-3" />}
      {restartOnly ? "常駐プログラムを再起動" : "更新して再起動"}
    </Button>
  );

  return (
    <>
      {renderHeader(button)}
      {restartOnly && confirming && (
        <div className="mt-1.5 flex flex-col items-end gap-1 rounded-md border p-2">
          <span className="w-full text-left text-[11px] text-muted-foreground">
            <span className="font-medium text-foreground">{hostName}</span>{" "}
            の常駐プログラム（このホストに常駐し、画面の操作を受け取ってセッションを起動するプログラム）を再起動します。
            {liveSessions !== null ? `走っているセッション（${liveSessions}本）` : "走っているセッション"}
            は止まりません（同じプロセスのまま入れ替わります）。
          </span>
          <span className="flex gap-1.5">
            <Button
              variant="ghost"
              size="sm"
              className="h-7 text-[11px]"
              onClick={() => setConfirming(false)}
            >
              やめる
            </Button>
            <Button size="sm" className="h-7 text-[11px]" onClick={() => void request()}>
              再起動する
            </Button>
          </span>
        </div>
      )}
      {notice && (
        <p className={cn("mt-1 text-right text-[11px]", CHECKOUT_TONE_CLASS[notice.tone])}>
          {notice.label}
        </p>
      )}
    </>
  );
}

/**
 * ホストごと再起動するボタンと、その状態（#2496）。
 *
 * **右寄せのボタン＋その下に1行の組み立て**。隣り合う2つの
 * 「再起動」が違う顔をしていると、押す前にどちらがどちらか読み取れない。
 *
 * **違うのは押せない理由を出すこと。** 「更新して再起動」は押せるかどうかがチェックアウトの
 * 状態（遅れ・pollerの再起動待ち）だけで決まるが、こちらはセッションが0本であることが要る。
 * 理由を出さずに押せなくすると、「なぜ押せないのか」が画面のどこにも無い状態になる。
 *
 * **押した結果もここに出す。** `REBOOT`は起動ジョブでも制御ジョブでもないため実行キューの
 * 一覧に出ず、pollerが返した失敗（「セッションが3本走っています」）が画面に現れないまま
 * 24時間で消える（#1927で`SELF_UPDATE`が踏んだのと同じ罠）。
 */
function RebootRow({
  hostName,
  reboot,
  result,
  rejection,
  onRequestReboot,
}: {
  hostName: string;
  reboot: DispatchHostRebootRow;
  result: DispatchHostRebootJobRow | null;
  rejection: ReturnType<typeof resolveRebootRejection>;
  onRequestReboot: (
    hostName: string,
  ) => Promise<{ ok: true } | { ok: false; message: string }>;
}) {
  const [sending, setSending] = useState(false);
  // 積めなかった理由（#1927と同じ）。**次に押すまで残す**（消えると押した結果が無かったことになる）
  const [error, setError] = useState<string | null>(null);
  // **確認を1枚挟む。** 押し間違えても戻せない（GUIが無いホストなので、上がってこなければ
  // 物理コンソールが要る）操作で、ここだけは`C-c`のような取り消せる操作と同じ重さにしない
  const [confirming, setConfirming] = useState(false);

  const pending = sending || (result?.pending ?? false);
  const disabled = pending || rejection !== null;
  const notice = error
    ? { label: error, tone: "critical" as DispatchHostCheckoutTone }
    : result
      ? { label: result.label, tone: result.tone }
      : rejection
        ? { label: describeRebootRejection(rejection, hostName), tone: "warn" as const }
        : null;

  async function request() {
    setConfirming(false);
    setSending(true);
    setError(null);
    try {
      const res = await onRequestReboot(hostName);
      if (!res.ok) setError(res.message);
    } finally {
      setSending(false);
    }
  }

  return (
    <>
      <div className="mt-1 flex items-baseline justify-between gap-2 text-[11px]">
        <span className="truncate text-muted-foreground">再起動 {reboot.uptime}</span>
        <span className={cn("shrink-0", CHECKOUT_TONE_CLASS[reboot.tone])}>
          {reboot.status}
          {reboot.detail ? `（${reboot.detail}）` : ""}
        </span>
      </div>

      <div className="mt-1.5 flex flex-col items-end gap-1">
        {confirming ? (
          // **確認はその場で出す。** ダイアログにすると、押した本人がどのホストのカードから
          // 押したのかを確認の中でもう一度読み直すことになる
          <div className="flex w-full flex-col items-end gap-1 rounded-md border border-destructive/40 bg-destructive/5 p-2">
            <span className="w-full text-left text-[11px] text-muted-foreground">
              <span className="font-medium text-foreground">{hostName}</span>{" "}
              をOSごと落とします。走っているセッションは戻らず、開発サーバーも止まります
              （常駐サービスは起動後に自分で戻ります）。
            </span>
            <span className="flex gap-1.5">
              <Button
                variant="ghost"
                size="sm"
                className="h-7 text-[11px]"
                onClick={() => setConfirming(false)}
              >
                やめる
              </Button>
              <Button
                variant="destructive"
                size="sm"
                className="h-7 text-[11px]"
                onClick={() => void request()}
              >
                再起動する
              </Button>
            </span>
          </div>
        ) : (
          <Button
            variant="outline"
            size="sm"
            className="h-7 text-[11px]"
            disabled={disabled}
            onClick={() => setConfirming(true)}
          >
            {pending ? (
              <Loader2 className="size-3 animate-spin" />
            ) : (
              <Power className="size-3" />
            )}
            再起動する
          </Button>
        )}
        {notice && (
          <span className={cn("text-right text-[11px]", CHECKOUT_TONE_CLASS[notice.tone])}>
            {notice.label}
          </span>
        )}
      </div>
    </>
  );
}


/**
 * カードの1行目（ホスト名とセッション本数）。**縮めた版と従来の版で同じものを出す**——
 * ここだけ別々に書くと、片方の上限の色や応答なしの文言が古いまま残る。
 *
 * **縮めた版は左から詰めて折り返す**（#5675）。ホスト名・本数（「稼働 n/m」）・件数の印を
 * 右寄せの1行（縮まない）に並べると、種類が重なった時点で画面外へはみ出した。
 */
function HostHeading({
  host,
  atCapacity,
  hasSessionCount,
  compact,
  badges,
  trailing,
  action,
}: {
  host: DispatchHostView;
  atCapacity: boolean;
  hasSessionCount: boolean;
  compact?: boolean;
  /** 本数の後ろに並べる件数の印（縮めた版だけ） */
  badges?: ReactNode;
  /** 右端に固定するもの（縮めた版の山括弧）。折り返しても右に残る */
  trailing?: ReactNode;
  /** 右端に置く操作（従来の版だけ）。あるときは本数を名前の隣へ寄せる（#6010） */
  action?: ReactNode;
}) {
  const name = (
    <span className="flex items-center gap-1.5 text-xs font-medium">
      <span
        aria-hidden
        className={cn(
          "size-1.5 shrink-0 rounded-full",
          host.online ? "bg-primary" : "bg-muted-foreground",
        )}
      />
      {formatDispatchHostName(host.name)}
    </span>
  );
  const status = host.online ? (
    hasSessionCount && (
      <span className={cn("text-[11px] text-muted-foreground", atCapacity && "text-destructive")}>
        {compact ? "稼働" : "セッション"} {host.liveSessions}/{host.maxSessions}
      </span>
    )
  ) : (
    // 応答していないホストは本数も使用率も出さない。最後の申告の時刻だけを出して、
    // 「動いていない」と「見えていない」を取り違えないようにする
    <span className="text-[11px] text-muted-foreground">
      応答していません<span className="ml-3">{formatRelativeDate(host.lastSeenAt)}</span>
    </span>
  );

  if (compact) {
    return (
      <div className="flex items-start justify-between gap-1.5">
        <span className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 whitespace-nowrap">
          {name}
          {status}
          {badges}
        </span>
        {trailing}
      </div>
    );
  }

  if (action) {
    return (
      <div className="flex items-center justify-between gap-2">
        <span className="flex min-w-0 flex-wrap items-baseline gap-x-2 whitespace-nowrap">
          {name}
          {status}
        </span>
        {action}
      </div>
    );
  }

  return (
    <div className="flex items-baseline justify-between gap-2">
      {name}
      <span className="flex shrink-0 items-center gap-1.5">{status}</span>
    </div>
  );
}

/**
 * 人の入力を待っているセッションの本数（#1933）。**縮めた版の見出しに残す唯一のセッションの
 * 情報**で、これが無いと変更後のホームには「シートを開くべきとき」を示すものが何も無くなる
 * （「稼働 6/12」は本数でしかなく、ホームの「実行中」はIssueの進捗の件数）。
 *
 * 数えるのは`summarizeIssueSession`の`waiting`で、入力待ち（`WAITING_INPUT`）とまだ開始して
 * いない（`NOT_STARTED`）の両方が入る。**どちらも人が答えるまで進まない**ので、ホームでは
 * 分けない（違いはシートの行に出る）。
 */
function countWaitingSessions(sessions: DispatchSessionView[]): number {
  return sessions.filter((session) => summarizeIssueSession(session).tone === "waiting").length;
}

/**
 * 縮めた版のカード（#1933）。スマホのホームだけがこれを使う。
 *
 * **使用率は横並びにして、実数（`7.6 / 15.6 GB`）を落とす。** 4列に入れると読める字幅に
 * ならないためで、実数は押した先の実行状況シートに従来どおり出る。SWAPを申告していない
 * ホストでは`describeDispatchHostMetrics`が行ごと返さないので、その場合は3列になる。
 *
 * **スクリプトの版は遅れているときだけ出す。** 常に出すと縮めた意味が無くなる一方、
 * 遅れは「developへマージしたのに効いていない」ことに気付く唯一の手掛かり（#1612）なので、
 * ここだけは残す。「更新して再起動」（#1875・#1927）は押した結果を出す先ごとシート側にあり、
 * ここには置かない（カード全体が開くボタンなので、中にボタンを重ねられない）。
 *
 * **文字サイズ・余白を変えるときは`CompactHostCardSkeleton`も直す**（#2090）。取得できるまでの
 * 場所取りが同じ高さでなくなると、差し替わった瞬間に下のメニューが動く。ずれたことは
 * `dispatch-host-panel.test.tsx`の「高さを決めるクラスが実物と一致する」が落ちて分かる。
 */
function CompactHostCard({
  host,
  metrics,
  checkout,
  launchHold,
  atCapacity,
  hasSessionCount,
  waitingCount,
  remoteCount,
  queuedCount,
  planReviewCount,
  releaseCount,
  onOpenDetail,
}: {
  host: DispatchHostView;
  queuedCount: number;
  /** そのホストの計画レビュー（起動待ち・レビュー中。#5655）の件数。0なら出さない */
  planReviewCount: number;
  /** そのホストの本番リリースのジョブ（#5934）の件数。0なら出さない */
  releaseCount: number;
  metrics: DispatchHostMetricRow[] | null;
  checkout: DispatchHostCheckoutRow | null;
  launchHold: string | null;
  atCapacity: boolean;
  hasSessionCount: boolean;
  waitingCount: number;
  /** そのホストで動いているリモートセッションの本数（#4836）。0なら出さない */
  remoteCount: number;
  onOpenDetail?: () => void;
}) {
  const body = (
    <>
      <HostHeading
        host={host}
        atCapacity={atCapacity}
        hasSessionCount={hasSessionCount}
        compact
        badges={
          <>
            {releaseCount > 0 && (
              <span className="text-[11px] text-sky-700 dark:text-sky-400">
                リリース {releaseCount}
              </span>
            )}
            {planReviewCount > 0 && (
              <span className="text-[11px] text-violet-700 dark:text-violet-400">
                レビュー {planReviewCount}
              </span>
            )}
            {remoteCount > 0 && (
              <span className="text-[11px] text-teal-700 dark:text-teal-400">
                リモート {remoteCount}
              </span>
            )}
            {queuedCount > 0 && (
              <span className="text-[11px] text-muted-foreground">順番 {queuedCount}</span>
            )}
            {waitingCount > 0 && (
              <span className="text-[11px] text-amber-700 dark:text-amber-400">
                入力 {waitingCount}
              </span>
            )}
          </>
        }
        trailing={
          onOpenDetail && (
            <ChevronRight aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
          )
        }
      />

      {checkout && checkout.tone !== "normal" && (
        <div className="mt-1 flex items-baseline justify-between gap-2 text-[11px]">
          <span className="truncate text-muted-foreground">スクリプト {checkout.version}</span>
          <span className={cn("shrink-0", CHECKOUT_TONE_CLASS[checkout.tone])}>
            {checkout.status}
          </span>
        </div>
      )}

      {metrics && (
        <div
          className={cn("mt-1 grid gap-2", metrics.length === 4 ? "grid-cols-4" : "grid-cols-3")}
        >
          {metrics.map((metric) => (
            <CompactMetric key={metric.label} {...metric} />
          ))}
        </div>
      )}

      {/* **縮めた版でも落とさない**（#2095）。ホームで「実行中」が増えないことに気付くのが
          いちばん早く、そこに理由が無いと結局DeskMiniを見に行くことになる */}
      {launchHold && <LaunchHoldRow message={launchHold} />}
    </>
  );

  if (!onOpenDetail) return <div className="rounded-md border p-2">{body}</div>;

  return (
    <button
      type="button"
      onClick={onOpenDetail}
      aria-label={`${formatDispatchHostName(host.name)}の実行状況を開く`}
      className="w-full rounded-md border p-2 text-left hover:bg-accent active:bg-accent"
    >
      {body}
    </button>
  );
}

/**
 * 起動を見送っていることの1行（#2095）。**PCの実行キューとスマホのホームで同じものを使う。**
 *
 * 配色は使用率が振り切れたときと同じ`destructive`。セッション本数の上限（見出しの
 * 「セッション 12/12」）と同じ重さで、どちらも「押しても今は起動しない」ことを指す。
 */
function LaunchHoldRow({ message }: { message: string }) {
  return <p className="mt-1.5 text-[11px] text-destructive">{message}</p>;
}

/**
 * 縮めた版のカードを取得できるまでの間、同じ高さで置いておくスケルトン（#2090）。
 *
 * **`hosts`は取得前も`[]`なので、`hosts.length > 0`で出し分けている呼び出し側からは
 * 「まだ届いていない」と「1台も申告していない」の区別が付かず、届くまでカードごと消えていた。**
 * スマホのホームではこのカードの下にメニューが並んでいるため、届いた瞬間に押したい行が
 * カード1枚ぶん下へ落ちる。開いてすぐ押した指が別の行に当たるのはこれが理由（#2090の再現画面）。
 *
 * **高さは`CompactHostCard`と同じ組み方から取る。** 固定の`min-h-*`を置くと、カード側の
 * 字の大きさや行数を変えたときに黙ってずれる。ここでは実物と同じ入れ子・同じ文字サイズの
 * クラスを並べ、**文字だけ`text-transparent`にして背景を敷く**ので、行の高さは実物と一致する
 * （`text-[10px]`のような任意値のクラスは行の高さを継承の`1.5`から計算するため、
 * 同じクラスを置くこと自体が高さの一致になる）。**`CompactHostCard`を直すときはここも直す。**
 *
 * 使用率は実物が4列（SWAPを申告していないホストでは3列）だが、**列数は高さに影響しない**ので
 * ここは4列で固定してよい。
 *
 * **合わせているのは「応答していて使用率を申告している」1通りだけ**（#2090の計画レビュー指摘1）。
 * 実物の高さは3通りある。取得するまでどれになるかは分からないので、いちばん普通の1通りに
 * 合わせ、残りは差ぶんだけ動くのを許す（`min-h-*`を実物とスケルトンに揃えて置く手もあるが、
 * いちばん高い状態に合わせることになり、普通の状態のカードに常に空きができる）。
 *
 * - 応答していて最新: 見出し＋使用率。**ここに合わせている**（ずれ0）
 * - 応答していて遅れている・遅れ不明・pollerが再起動待ち（#2815）: 上にスクリプトの版が1行
 *   増える（`mt-1`＋16.5px＝約21pxぶん下へ動く）。`describeDispatchHostCheckout`は
 *   `behindCount`が0以外か`null`なら`tone`を`normal`以外にするため、developが進んで
 *   「更新して再起動」を押すまでの間はこちら
 * - 応答していない: `describeDispatchHostMetrics`が`null`を返して使用率ごと消え、見出しだけの
 *   カードになる（約27px縮む）。pollerが止まっているときだけなので、そのときは縮むに任せる
 * - メモリ・SWAPの逼迫で起動を見送っている（#2095）: 使用率の下に1行増える。逼迫している
 *   間だけなので、遅れているときと同じく差ぶんだけ動くのを許す
 */
export function CompactHostCardSkeleton({ count = 1 }: { count?: number }) {
  // 実物（`DispatchHostPanel`）は複数枚を`flex flex-col gap-2`で積むので、同じ組み方にする
  return (
    <div className="flex flex-col gap-2">
      {/* 中身のない飾りなので読み上げからは外し、代わりに状況を1行だけ渡す（枚数によらず1つ） */}
      <span className="sr-only" role="status">
        ホストの状態を読み込み中
      </span>
      {Array.from({ length: count }, (_, index) => (
        <CompactHostCardSkeletonItem key={index} />
      ))}
    </div>
  );
}

function CompactHostCardSkeletonItem() {
  return (
    <div className="rounded-md border p-2" data-testid="dispatch-host-skeleton">
      <div aria-hidden>
        <div className="flex items-start justify-between gap-1.5">
          <span className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 whitespace-nowrap">
            <span className="flex items-center gap-1.5 text-xs font-medium">
              <Skeleton className="size-1.5 shrink-0 rounded-full" />
              <Skeleton className="rounded-sm text-transparent">DeskMini</Skeleton>
            </span>
            <Skeleton className="rounded-sm text-[11px] text-transparent">稼働 0/0</Skeleton>
          </span>
        </div>

        <div className="mt-1 grid grid-cols-4 gap-2">
          {SKELETON_METRIC_LABELS.map((label) => (
            <span key={label} className="flex min-w-0 flex-col gap-0.5">
              <span className="flex items-baseline justify-between gap-0.5 whitespace-nowrap">
                <Skeleton className="truncate rounded-sm text-[10px] text-transparent">
                  {label}
                </Skeleton>
                <Skeleton className="rounded-sm text-[11px] font-semibold text-transparent tabular-nums">
                  00%
                </Skeleton>
              </span>
              <Skeleton className="h-1 rounded-full" />
            </span>
          ))}
        </div>
      </div>
    </div>
  );
}

/**
 * スケルトンの4列に敷く見出し。**実物と同じ文字列を使う**（`text-transparent`で見えないが、
 * 帯の幅が実物と同じになるので、差し替わったときに横方向も動かない）。
 */
const SKELETON_METRIC_LABELS = ["CPU", "メモリ", "SWAP", "ディスク"] as const;

/** 縮めた版の1つぶん。見出しと割合を1行に並べ（#5675）、目盛りはその下に細く敷く */
function CompactMetric({ label, percent, tone }: DispatchHostMetricRow) {
  const toneClass = METRIC_TONE_CLASS[tone];
  return (
    <span className="flex min-w-0 flex-col gap-0.5">
      <span className="flex items-baseline justify-between gap-0.5 whitespace-nowrap">
        <span className="truncate text-[10px] text-muted-foreground">{label}</span>
        <span className={cn("text-[11px] font-semibold tabular-nums", toneClass.text)}>
          {formatHostMetricPercent(percent)}
        </span>
      </span>
      <span className="h-1 rounded-full bg-muted" aria-hidden>
        <span
          className={cn("block h-full rounded-full", toneClass.bar)}
          style={{ width: `${Math.min(100, Math.max(0, percent))}%` }}
        />
      </span>
    </span>
  );
}

function MetricRow({
  label,
  percent,
  detail,
  tone,
}: {
  label: string;
  percent: number;
  detail: string | null;
  tone: DispatchHostMetricTone;
}) {
  const toneClass = METRIC_TONE_CLASS[tone];
  return (
    <>
      <span className="text-[11px] text-muted-foreground">{label}</span>
      <span
        className="h-1.5 rounded-full bg-muted"
        // 数字は右のラベルが読み上げる。目盛りは装飾なので読み上げ対象から外す
        aria-hidden
      >
        <span
          className={cn("block h-full rounded-full", toneClass.bar)}
          style={{ width: `${Math.min(100, Math.max(0, percent))}%` }}
        />
      </span>
      <span className={cn("text-[11px] tabular-nums", toneClass.text)}>
        {formatHostMetricPercent(percent)}
        {detail ? `（${detail}）` : ""}
      </span>
    </>
  );
}

function SessionRow({
  session,
  host,
  jobs,
  onOpenIssue,
  onClose,
}: {
  session: DispatchSessionView;
  host: DispatchHostView;
  jobs: readonly DispatchJobView[];
  onOpenIssue?: (issueId: string) => void;
  onClose?: (session: DispatchSessionView) => Promise<{ ok: true } | { ok: false; message: string }>;
}) {
  const summary = summarizeIssueSession(session);
  const [confirmingClose, setConfirmingClose] = useState(false);
  const [closing, setClosing] = useState(false);
  const [closeError, setCloseError] = useState<string | null>(null);
  // 終了できるか（#4881）。**Issue詳細のボタンと同じ判定**（`resolveSessionControlRejection`）。
  // 押せない行にはボタンを出さない——理由まで1行に収める場所が無く、詳しくはIssueを開けば出る
  const controlJob = findSessionControlJobForIssue(jobs, session.repositoryFullName, session.issueNumber);
  const closeRejection = resolveSessionControlRejection({
    host,
    session,
    kind: "KILL",
    hasActiveControlJob: controlJob !== null && isActiveDispatchJobStatus(controlJob.status),
  });
  const canClose = onClose !== undefined && closeRejection === null;

  async function close() {
    if (!onClose) return;
    setClosing(true);
    setCloseError(null);
    try {
      const result = await onClose(session);
      if (!result.ok) setCloseError(result.message);
    } finally {
      setClosing(false);
    }
  }
  const repoName = session.repositoryFullName.split("/")[1] ?? session.repositoryFullName;
  // 自動終了までの残り時間（#1817）。**文言は`describeSessionReap`をそのまま使う**（Issue詳細と
  // 同じ状態が、画面によって違う言い方にならないようにする）。理由の1行はここには出さない
  // （行が2倍になるので、詳しくはIssueを開いてもらう）
  const reapNotice = describeSessionReap(session);
  // モデルは●の濃さに加えて文字でも出す（#5830・#6864）。集計前でも起動時モデル・エージェント名を先に出す
  const agent = resolveIssueImplementationAgent(session);
  const model = pickPrimaryModel(session.models);
  const requestedModel =
    model || !session.requestedModel || session.requestedModel === "auto"
      ? null
      : session.requestedModel;
  const modelText = model
    ? describeAgentModelText(agent, model)
    : requestedModel
      ? `${describeAgentModelText(agent, requestedModel)}${agent === "gemini" ? "" : "（確認中）"}`
      : describeAgentModelText(agent, null);

  return (
    <li className="flex items-start gap-1.5 text-xs">
      {/*
        ●はエージェントとモデルの重さ（#3075）。以前は状態（実行中・入力待ち・失敗）の色だった
        が、状態は2行目の文字色（`SESSION_TEXT_CLASS`）でも出ているのでそちらへ任せた
      */}
      <ModelDot agent={agent} model={model} className="mt-1" />
      <span className="min-w-0 flex-1">
        {/*
          タイトルはそのIssueの詳細への導線（#1625）。右のアイコンがRemote Control・開発サーバー
          という**issue-deckの外**へ出る導線なのに対し、こちらはこの画面の中で開く
        */}
        <DispatchIssueTitle
          issueNumber={session.issueNumber}
          issueTitle={session.issueTitle}
          issueId={session.issueId}
          onOpenIssue={onOpenIssue}
        />
        <DispatchMetaLine
          className={SESSION_TEXT_CLASS[summary.tone]}
          time={formatRelativeDate(summary.at)}
        >
          {repoName}<span className="ml-3">{summary.shortLabel}</span>
          {/* 予告は省略されないよう、長くなりがちなモデル名より前に置く（#6752） */}
          {reapNotice && (
            <>
              <span className="ml-3 text-amber-700 dark:text-amber-400">{reapNotice.label}</span>
            </>
          )}
          <span className="ml-3 text-foreground">{modelText}</span>
        </DispatchMetaLine>
        {closeError && <span className="block break-words text-destructive">{closeError}</span>}
      </span>
      {/*
        入力待ちのときに答える唯一の出口（#1264）。ここに出しておくと、Issueを開かずに
        キューからそのまま答えに行ける
      */}
      {summary.remoteControlUrl && (
        <a
          href={summary.remoteControlUrl}
          target="_blank"
          rel="noopener noreferrer"
          title="Remote Controlを開く"
          aria-label={`#${session.issueNumber}のRemote Controlを開く`}
          className="mt-0.5 rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <ExternalLink className="size-3.5" />
        </a>
      )}
      {/* tailnetへ出した開発サーバー（#1265）。生きているセッションでだけ出る */}
      {summary.previewUrl && (
        <a
          href={summary.previewUrl}
          target="_blank"
          rel="noopener noreferrer"
          title="開発サーバーを開く"
          aria-label={`#${session.issueNumber}の開発サーバーを開く`}
          className="mt-0.5 rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <Monitor className="size-3.5" />
        </a>
      )}
      {/* セッション終了（#4881）。リモートセッションの終了と同じ赤枠の四角。押しても確認が出るだけ */}
      {canClose && (
        <button
          type="button"
          title="セッションを終了する"
          aria-label={`#${session.issueNumber}のセッションを終了する`}
          disabled={closing}
          onClick={() => setConfirmingClose(true)}
          className="mt-0.5 grid size-5 shrink-0 place-items-center rounded border border-destructive/45 text-destructive hover:bg-destructive/10 disabled:pointer-events-none disabled:opacity-35"
        >
          {closing ? (
            <Loader2 aria-hidden className="size-3 animate-spin" />
          ) : (
            <span aria-hidden className="size-2 rounded-[1.5px] bg-current" />
          )}
        </button>
      )}
      {canClose && (
        <SessionCloseDialog
          session={session}
          open={confirmingClose}
          onOpenChange={setConfirmingClose}
          submitting={closing}
          onConfirm={close}
        />
      )}
    </li>
  );
}

/** 起動待ちの理由と引き取りの見込み（#5722）を「、」でつなぐ。どちらも無ければ`null` */
function joinPlanReviewNotes(...notes: (string | null)[]): string | null {
  const present = notes.filter((note): note is string => note !== null);
  return present.length > 0 ? present.join("、") : null;
}

/**
 * 実装セッションと別枠で動く計画レビュー（G1）の、実行状況用の1行（#3924・#5655）。
 * 起動待ちは中抜きの点と待ち時間・理由、レビュー中は担当エージェントの色の点で出す。
 */
function PlanReviewRow({
  row,
  waitReason,
  onOpenIssue,
  onCancel,
}: {
  row: PlanReviewHostRow;
  /** 起動待ちの行が進まない理由（`describePlanReviewWaitReason`）。分からなければ`null` */
  waitReason: string | null;
  onOpenIssue?: (issueId: string) => void;
  onCancel?: (jobId: string) => void | Promise<unknown>;
}) {
  const [canceling, setCanceling] = useState(false);
  const repoName = row.repositoryFullName.split("/")[1] ?? row.repositoryFullName;
  const job = row.job;
  const model = job ? dispatchJobAgentModel(job) : null;
  const queued = row.state === "queued";
  const elapsed = row.since ? formatRelativeDate(row.since) : null;
  // 経過時間は行の右端に出すので、ここには含めない（#6752）
  const detail = queued
    ? ["起動待ち", waitReason].filter(Boolean).join("、")
    : [
        "計画レビュー中",
        job ? describePlanReviewAssignee(job) : null,
        // 別のホストが引き取ったもの（#5722）。計画を出したセッションと別のホストで動いている
        job ? describePlanReviewMovedFrom(job) : null,
      ]
        .filter(Boolean)
        .join("、");
  const canCancel = queued && job !== null && onCancel !== undefined;

  async function cancel() {
    if (!job || !onCancel) return;
    setCanceling(true);
    try {
      await onCancel(job.id);
    } finally {
      setCanceling(false);
    }
  }

  return (
    <li className="flex items-start gap-1.5 text-xs">
      {queued ? (
        <span
          aria-hidden
          className="mt-1 size-1.5 shrink-0 rounded-full border border-violet-500"
        />
      ) : job ? (
        // 色でエージェントを示す（他の実行状況の行と同じ`ModelDot`）
        <ModelDot agent={job.agent} model={model ?? null} className="mt-1" />
      ) : (
        <span aria-hidden className="mt-1 size-1.5 shrink-0 rounded-full bg-violet-500" />
      )}
      <span className="min-w-0 flex-1">
        <DispatchIssueTitle
          issueNumber={row.issueNumber}
          issueTitle={row.issueTitle}
          issueId={row.issueId}
          onOpenIssue={onOpenIssue}
        />
        <DispatchMetaLine
          className={
            queued && waitReason ? "text-amber-700 dark:text-amber-400" : "text-muted-foreground"
          }
          time={elapsed}
        >
          {repoName}<span className="ml-3">{detail}</span>
        </DispatchMetaLine>
      </span>
      {canCancel && (
        <button
          type="button"
          aria-label={`#${row.issueNumber}の計画レビューを取り消す`}
          title="取り消す"
          disabled={canceling}
          onClick={() => void cancel()}
          className="mt-0.5 grid size-5 shrink-0 place-items-center rounded text-muted-foreground hover:bg-accent disabled:pointer-events-none disabled:opacity-35"
        >
          {canceling ? (
            <Loader2 aria-hidden className="size-3 animate-spin" />
          ) : (
            <X aria-hidden className="size-3.5" />
          )}
        </button>
      )}
    </li>
  );
}

/**
 * リモートセッション（#4836）の小見出しと一覧。行の終了ボタン（#4845）は`onStopRemoteSession`を
 * 渡したときだけ出す。起動と履歴（終了・失敗）はリモートセッション画面（`remote-session-view.tsx`）に任せる。
 */
function RemoteSessionList({
  sessions,
  onOpenRemoteSessions,
  onStopRemoteSession,
}: {
  sessions: RemoteSessionView[];
  onOpenRemoteSessions?: () => void;
  onStopRemoteSession?: (id: string) => Promise<{ ok: true } | { ok: false; message: string }>;
}) {
  return (
    <div className="mt-2 border-t pt-2">
      <div className="flex items-baseline justify-between gap-2 text-[11px] text-muted-foreground">
        <span>
          リモートセッション {sessions.length}/{REMOTE_SESSION_MAX_PER_HOST}
        </span>
        {onOpenRemoteSessions && (
          <button
            type="button"
            onClick={onOpenRemoteSessions}
            className="shrink-0 text-primary hover:underline"
          >
            画面を開く
          </button>
        )}
      </div>
      <ul className="mt-1 flex flex-col gap-1">
        {sessions.map((session) => (
          <RemoteSessionRow key={session.id} session={session} onStop={onStopRemoteSession} />
        ))}
      </ul>
    </div>
  );
}

function RemoteSessionRow({
  session,
  onStop,
}: {
  session: RemoteSessionView;
  onStop?: (id: string) => Promise<{ ok: true } | { ok: false; message: string }>;
}) {
  const repoName = session.repositoryFullName.split("/")[1] ?? session.repositoryFullName;
  const label = session.stopping ? "終了中" : describeRemoteSessionStatus(session.status);
  // **確認を1枚挟む**（#4845）。会話中のセッションを押し間違えで落とさないため。
  // 「再起動」（`RebootRow`）と同じく、どの行から押したかをその場で読めるインラインの確認にする
  const [confirming, setConfirming] = useState(false);
  const [sending, setSending] = useState(false);
  // 積めなかった理由。**次に押すまで残す**（`RebootRow`と同じ）
  const [error, setError] = useState<string | null>(null);
  const stopDisabled = sending || session.stopping;

  async function stop() {
    if (!onStop) return;
    setConfirming(false);
    setSending(true);
    setError(null);
    try {
      const res = await onStop(session.id);
      if (!res.ok) setError(res.message);
    } finally {
      setSending(false);
    }
  }

  return (
    <li className="flex flex-col gap-1">
      <div className="flex items-start gap-1.5 text-xs">
        <TerminalSquare
          aria-hidden
          className="mt-0.5 size-3.5 shrink-0 text-teal-700 dark:text-teal-400"
        />
        <span className="min-w-0 flex-1">
          <span className="block truncate font-medium">{repoName}</span>
          <span
            className={cn(
              "block truncate text-muted-foreground",
              session.status === "starting" && !session.stopping && "text-amber-700 dark:text-amber-400",
            )}
          >
            {label}<span className="ml-3">{formatRelativeDate(session.createdAt)}に起動</span>
          </span>
        </span>
        {/* 会話の続きへの出口。リモートセッション画面の「Claude Codeアプリで開く」と同じURL */}
        {session.remoteControlUrl && (
          <a
            href={session.remoteControlUrl}
            title="Claude Codeアプリで開く"
            aria-label={`${repoName}のリモートセッションをClaude Codeアプリで開く`}
            className="mt-0.5 rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <ExternalLink className="size-3.5" />
          </a>
        )}
        {/* 一括操作の停止ボタンと同じ赤枠の四角。押しても確認が出るだけで、まだ何も送らない */}
        {onStop && (
          <button
            type="button"
            title={session.stopping ? "終了中" : "終了する"}
            aria-label={`${repoName}のリモートセッションを終了する`}
            disabled={stopDisabled}
            onClick={() => setConfirming((value) => !value)}
            className={cn(
              "mt-0.5 grid size-5 shrink-0 place-items-center rounded border border-destructive/45 text-destructive hover:bg-destructive/10 disabled:pointer-events-none disabled:opacity-35",
              confirming && "bg-destructive/10",
            )}
          >
            {sending ? (
              <Loader2 aria-hidden className="size-3 animate-spin" />
            ) : (
              <span aria-hidden className="size-2 rounded-[1.5px] bg-current" />
            )}
          </button>
        )}
      </div>
      {confirming && !session.stopping && (
        <div className="ml-5 flex flex-col items-end gap-1 rounded-md border border-destructive/40 bg-destructive/5 p-2">
          <span className="w-full text-left text-[11px] text-muted-foreground">
            <span className="font-medium text-foreground">{repoName}</span>{" "}
            のリモートセッションを終了します。Claude Codeアプリでの会話は続けられなくなります。
            作業が残っていない作業用ディレクトリは片付けます。
          </span>
          <span className="flex gap-1.5">
            <Button
              variant="ghost"
              size="sm"
              className="h-7 text-[11px]"
              onClick={() => setConfirming(false)}
            >
              やめる
            </Button>
            <Button
              variant="destructive"
              size="sm"
              className="h-7 text-[11px]"
              onClick={() => void stop()}
            >
              終了する
            </Button>
          </span>
        </div>
      )}
      {error && <p className="ml-5 text-[11px] text-destructive">{error}</p>}
    </li>
  );
}
