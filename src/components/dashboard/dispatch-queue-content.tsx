"use client";

import { AlertTriangle, ArrowRightLeft, ArrowUp, Loader2, X } from "lucide-react";
import { useState } from "react";

import { AgentBulkControlPanel } from "@/components/dashboard/agent-bulk-control-panel";
import { DispatchHostPanel } from "@/components/dashboard/dispatch-host-panel";
import { DispatchMetaLine } from "@/components/dashboard/dispatch-meta-line";
import { DispatchIssueTitle } from "@/components/dashboard/dispatch-issue-title";
import { DispatchReleaseSection } from "@/components/dashboard/dispatch-release-section";
import { ModelDot, ModelDotLegend } from "@/components/dashboard/model-dot";
import { RefreshIndicatorButton } from "@/components/dashboard/refresh-indicator-button";
import { Button } from "@/components/ui/button";
import type { DispatchStateHandle } from "@/hooks/use-dispatch-state";
import {
  describePlanReviewAssignee,
  describeDispatchJobKind,
  describeDispatchJobStatus,
  isCancelableDispatchJobStatus,
  type DispatchJobView,
  dispatchJobAgentModel,
} from "@/lib/dispatch/dispatch-job";
import { formatDispatchHostName } from "@/lib/dispatch/host-label";
import {
  planReviewRunningHost,
  selectPlanReviewsWithoutHost,
} from "@/lib/dispatch/plan-review-host-rows";
import {
  describeDispatchJobWaitReason,
  resolveJobReassignOptions,
  type JobReassignOptions,
  selectHostQueuedJobs,
  selectQueuedJobsWithoutHost,
  cancelableDispatchJobs,
  countDispatchQueueBadge,
  describeDispatchQueueLoad,
  describeDispatchSessionLoad,
  summarizeDispatchQueue,
  type DispatchQueueSummary,
} from "@/lib/dispatch/queue-summary";
import {
  EMPTY_DISPATCH_RELEASE_STATE,
  selectReleaseJobRows,
} from "@/lib/dispatch/release-activity-rows";
import { formatRelativeDate } from "@/lib/format-relative-date";
import { cn } from "@/lib/utils";

/**
 * 実行キューの中身（#1266・#1638）。
 *
 * **PCのポップオーバー（`dispatch-queue-button.tsx`）とスマホのボトムシート
 * （`mobile/mobile-dispatch-status-button.tsx`）が同じものを出す。** 出し方（ポップオーバーか
 * シートか）と置き場所だけが違い、中身が食い違う理由が無いため共通化してある（#1638）。
 *
 * **並びは払い出し（`claimDispatchJob`）と同じ。** `queuePriority`の降順 → `createdAt`の昇順で、
 * 画面の順番と実際に走る順番が一致する。
 *
 * **先頭にホストの様子を出す**（#1567・`dispatch-host-panel.tsx`）。従来はセッションの本数
 * （`サブPCのセッション 6/12`）しか出ておらず、その6本が何なのかとホストの余力を見るには
 * `tmux ls`かops-dashboardを開くしかなかった。
 *
 * **「順番待ち」の2行目以降の↑は先頭へ上げる操作**（#1541）。夜にまとめて積んだあと
 * 「これを次に流したい」が出てくるが、キューは積んだ順で固定されていて、取り消して積み直すと
 * 最後尾へ回るだけだった。先頭の行に出さないのは、押しても何も変わらないため。
 *
 * 取り消せるのは`QUEUED`と`CLAIMED`まで。`RUNNING`はworktreeの作成や依存インストールの最中で、
 * 途中で止めると中途半端なworktreeとブランチが残る（#1179の取り決めをそのまま守る）。
 *
 * **「直近の失敗」の×は取り消しではなく表示を消す操作**（#1479）。終了したジョブは24時間
 * 出続けるため、対処が済んだ失敗を畳めないと、新しい失敗が古いものに埋もれる。消しても
 * DBの行と失敗理由は残る（`dismissDispatchJob`）。
 *
 * **行はIssueのタイトルと種別を主役にする**（#1519）。従来は`issue-deck #1519`と番号しか
 * 出ておらず、何のジョブが積まれているのかがGitHubを開くまで分からなかった。種別チップは
 * 全種別に出す（`実装`／`横断質問`ほか）。**`QUEUED`のときは状態ラベルがどちらも「順番待ち」**に
 * なるため、状態だけでは起動と横断質問を見分けられない。
 *
 * **行のタイトルはIssue詳細への導線でもある**（#1625）。ここに出ているIssueを開くのに一覧へ
 * 戻って探し直す必要があった。**`onOpenIssue`を渡さなければ従来どおり文字列のまま**
 * （呼び出し側がポップオーバー・シートを閉じてから遷移するかどうかを決められるよう、
 * ここでは閉じる操作をせずそのまま呼ぶ）。
 *
 * **先頭に更新インジケーターを出す**（#1773・`QueueRefreshRow`）。この中身は開いている間ずっと
 * 自動で取り直しているが、その形跡が画面に無く、最新なのか取得が止まって固まっているのかを
 * 見分けられなかった。PCとスマホで同じものを出す都合上、置き場所もここ1か所にする。
 *
 * **手作業アシスタントの自動実行はここに出さない**（#2073で#1882の節を撤去した）。ここは
 * 「積んだジョブがいつ流れるか」を見る場所で、順に流れて消えていくものしか並ばない。
 * 自動実行は**人が手順を実行するまで`PAUSED`のまま無期限に残る**ため、Issueの数だけ
 * 積み上がってジョブの並びを押し出し、完了済みが混ざっているようにしか読めなくなっていた
 * （#2064）。進み具合と中断は手作業アシスタントと「ユーザーの作業待ち」ビューの入口バッジ
 * （`issue-list.tsx`）が持つ。
 */
export function DispatchQueueContent({
  dispatch,
  onOpenIssue,
  onOpenRemoteSessions,
  pinTop = false,
}: {
  dispatch: DispatchStateHandle;
  onOpenIssue?: (issueId: string) => void;
  /** ホストカードのリモートセッションから、その画面を開く（#4836）。渡さなければ導線を出さない */
  onOpenRemoteSessions?: () => void;
  /**
   * 更新インジケーターとエージェントの一括操作を上に固定し、それより下だけをスクロールさせる
   * （#3818）。親が高さの決まった縦flex（`flex min-h-0 flex-1 flex-col`）のときだけ渡す。
   * 暴走に気付いてすぐ止めたい操作が、ジョブの一覧を下へ送ると画面外へ流れていたため
   */
  pinTop?: boolean;
}) {
  const summary = summarizeDispatchQueue(dispatch.jobs, dispatch.concurrency, dispatch.hosts);
  const orphanQueued = selectQueuedJobsWithoutHost(summary.queued, dispatch.hosts);
  // 計画レビューは宛先ホストのカードの中に出す（#5655）。ここに残すのはカードに載らないものだけ
  const orphanPlanReviews = selectPlanReviewsWithoutHost(summary.planReviews, dispatch.hosts);
  const cancelable = cancelableDispatchJobs(summary);
  // 本番リリース（#5830）。テストの差し込みでは欠けうる
  const releases = dispatch.releases ?? EMPTY_DISPATCH_RELEASE_STATE;
  const releaseRows = selectReleaseJobRows(dispatch.jobs, releases);
  // ホストカードに載らない行（申告の無いホスト宛て）はホスト以外の欄に出す
  const orphanReleaseRows = releaseRows.filter(
    (row) => !dispatch.hosts.some((host) => host.name === row.host),
  );

  async function cancelAll() {
    // 1件ずつ順に投げる。**まとめて投げると、拒否された理由がどれのものか分からなくなる**
    for (const job of cancelable) {
      await dispatch.cancel(job.id);
    }
  }

  async function dismissAllFailed() {
    // 取り消しと同じく1件ずつ順に投げる（#1479）
    for (const job of summary.failed) {
      await dispatch.dismiss(job.id);
    }
  }

  const pinned = (
    <>
      {/* いつ時点の内容かと、取得中かどうか（#1773） */}
      <QueueRefreshRow dispatch={dispatch} />

      {/*
        エージェントの一括操作（#2994）。Claude Code・Codex CLIそれぞれの状態カード（横2列）。
        押すと開く詳細ダイアログに一括停止・新規実行の一時停止トグルがある（#5293）。**ホストの様子より上に置く**——暴走に気付いてまず止めたいのはここで、
        個々のホストの余力を見るのはその次
      */}
      <AgentBulkControlPanel dispatch={dispatch} />

      {/*
        ホストの様子（#1567）。セッション本数と上限（#1394）・リソース使用率・そのホストで
        動いているセッションを1枚にまとめている。**同時実行数の隣に並べて出す**のは従来と
        同じ理由で、名前が似ていて役割が違う2つの上限を別の場所に置くと、どちらが起動を
        止めているのか読み取れないため
      */}
    </>
  );
  const body = (
    <>
      <DispatchHostPanel
        hosts={dispatch.hosts}
        sessions={dispatch.sessions}
        remoteSessions={dispatch.remoteSessions}
        jobs={dispatch.jobs}
        releaseRows={releaseRows}
        onOpenIssue={onOpenIssue}
        onOpenRemoteSessions={onOpenRemoteSessions}
        onStopRemoteSession={dispatch.stopRemoteSession}
        onCloseSession={(session) =>
          dispatch.sendSessionControl({
            repositoryFullName: session.repositoryFullName,
            issueNumber: session.issueNumber,
            hostName: session.host,
            kind: "kill",
          })
        }
        onRequestSelfUpdate={dispatch.requestSelfUpdate}
        onRequestReboot={dispatch.requestReboot}
        onCancelPlanReview={dispatch.cancel}
        renderHostQueue={(host) => {
          const queued = selectHostQueuedJobs(summary.queued, host.name);
          if (queued.length === 0) return null;
          // 進まない理由はそのホストのカードの中へ出す（#5589。どのホストの話か分かる）
          const reason = describeDispatchJobWaitReason(queued[0], dispatch.hosts);
          return (
            <div className="mt-2 border-t border-dashed pt-1">
              {!host.online && (
                <p className="mt-2 flex items-start gap-1.5 rounded-md bg-destructive/10 p-2 text-xs text-destructive">
                  <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                  <span className="min-w-0 break-words">
                    {formatDispatchHostName(host.name)}が応答していないため、順番待ちは進みません。
                    もう一方のホストへ移せます。
                  </span>
                </p>
              )}
              {reason && (
                <p className="mt-2 flex items-start gap-1.5 rounded-md bg-destructive/10 p-2 text-xs text-destructive">
                  <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                  <span className="min-w-0 break-words">{reason}</span>
                </p>
              )}
              <QueueSection
                title="順番待ち"
                count={queued.length}
                jobs={queued}
                onCancel={dispatch.cancel}
                onPrioritize={dispatch.prioritize}
                onOpenIssue={onOpenIssue}
                renderRowAction={(job) => (
                  <ReassignButton
                    job={job}
                    options={resolveJobReassignOptions(job, dispatch.hosts)}
                    disabled={dispatch.isSubmitting}
                    onReassign={dispatch.reassign}
                  />
                )}
                showOrder
                showModel
                nested
              />
            </div>
          );
        }}
      />

      {/* ホストで動くぶんは各カードの中。ここはそれ以外（#5934） */}
      <DispatchReleaseSection
        releases={releases.active}
        rows={releaseRows}
        orphanRows={orphanReleaseRows}
      />

      {releases.active.length === 0 &&
        releaseRows.length === 0 &&
        summary.activeCount === 0 &&
        summary.planReviews.length === 0 &&
        summary.failed.length === 0 &&
        summary.controls.length === 0 && (
          <p className="mt-2 text-xs text-muted-foreground">
            積まれているジョブはありません。Issueの「実装を開始」から積むと、上限
            {summary.concurrency === null ? "" : `（${summary.concurrency}本）`}
            まで並行し、あとは順番に流れます。
          </p>
        )}

      <QueueSection
        title="実行中"
        jobs={summary.running}
        showModel
        onCancel={dispatch.cancel}
        onOpenIssue={onOpenIssue}
      />
      <QueueSection
        title="順番待ち"
        jobs={orphanQueued}
        onCancel={dispatch.cancel}
        onPrioritize={dispatch.prioritize}
        onOpenIssue={onOpenIssue}
        showOrder
        showModel
      />
      {/*
        計画レビュー（#3785）。**セッション上限（既定12本）に数えないジョブ**なので、実装の
        順番待ちと分ける。「まとめて取り消す」の対象にも入らず、消せるのは行ごとの×だけ。
        宛先ホストがあるものはそのホストのカードに出すので、ここは載らないものだけ（#5655）
      */}
      <QueueSection
        title="計画レビュー"
        note="セッション上限には数えません。まとめて取り消しの対象外です。"
        jobs={orphanPlanReviews}
        onCancel={dispatch.cancel}
        onOpenIssue={onOpenIssue}
        showModel
      />
      {/*
        まだ届いていない停止・セッション終了・追加指示（#1519）。**上の実行中・順番待ちとは
        数え方が違う**（同時実行数の枠を使わず、枠外で先に払い出される）ので、注記を添えて
        別の節にする。ここを混ぜると「実行中 3/2」になる（#1544）
      */}
      <QueueSection
        title="送信中の操作"
        note="同時実行数の枠は使わず、先に届きます。"
        jobs={summary.controls}
        onOpenIssue={onOpenIssue}
      />
      <QueueSection
        title="直近の失敗"
        jobs={summary.failed}
        onDismiss={dispatch.dismiss}
        onOpenIssue={onOpenIssue}
      />

      {cancelable.length > 0 && (
        <Button
          variant="outline"
          size="sm"
          className="mt-3 w-full"
          disabled={dispatch.isSubmitting}
          onClick={() => void cancelAll()}
        >
          {dispatch.isSubmitting ? <Loader2 className="animate-spin" /> : <X />}
          まとめて取り消す（{cancelable.length}件）
        </Button>
      )}
      {/*
        失敗が1件だけなら行の×で足りるので出さない。溜まったときにだけ、1件ずつ押させない
        ための導線として出す
      */}
      {summary.failed.length > 1 && (
        <Button
          variant="ghost"
          size="sm"
          className="mt-2 w-full text-muted-foreground"
          disabled={dispatch.isSubmitting}
          onClick={() => void dismissAllFailed()}
        >
          {dispatch.isSubmitting ? <Loader2 className="animate-spin" /> : <X />}
          失敗の表示をすべて消す（{summary.failed.length}件）
        </Button>
      )}
      {/*
        このキューが何を映しているかの但し書き（#1567）。**GitHub Actionsでの無人実行は
        ここには出ない**（`DispatchJob`を通らずGitHub側で走り、実行中かどうかはIssue一覧の
        バッジ＝`use-issues-workflow-running.ts`が示す）。同じ「実行」でも経路が別なので、
        出ていないことを止まっていると読まれないよう画面上で答えておく
      */}
      <ModelDotLegend className="mt-3 border-t pt-2" />
      <p className="mt-2 text-[11px] text-muted-foreground">
        GitHub Actionsの無人実行は、ここには出ません。
      </p>

      {dispatch.error && <p className="mt-2 text-xs text-destructive">{dispatch.error}</p>}
    </>
  );

  if (pinTop) {
    return (
      <>
        <div className="shrink-0 border-b pb-2">{pinned}</div>
        <div className="min-h-0 flex-1 max-md:overflow-x-hidden overflow-y-auto">{body}</div>
      </>
    );
  }

  return (
    <>
      {pinned}
      {body}
    </>
  );
}

/**
 * いつ時点の内容かを出し、押すと取り直す1行（#1773）。
 *
 * **ボタン本体は`refresh-indicator-button.tsx`**（#1909）。ここが持つのは
 * 右端へ寄せる置き方と、何を更新するのかを表す名前だけ。
 */
function QueueRefreshRow({ dispatch }: { dispatch: DispatchStateHandle }) {
  return (
    <div className="mb-1 flex justify-end">
      <RefreshIndicatorButton
        fetchedAt={dispatch.fetchedAt}
        isFetching={dispatch.isFetching}
        pollIntervalMs={dispatch.pollIntervalMs}
        onRefresh={dispatch.refresh}
        label="実行キューを今すぐ更新"
      />
    </div>
  );
}

/**
 * 実行キューを開くボタンに重ねる印（#1519・#1638）。PCのトップバーとスマホのヘッダーで
 * 同じ規則にする。
 *
 * - **数字はサブPCで生きているセッション本数**（#2265・`countDispatchQueueBadge`）。上限
 *   （`DISPATCH_MAX_SESSIONS`・既定12）まで出る。従来はジョブの件数（実行中＋順番待ち）を
 *   出していたが、**ジョブはtmuxセッションが立った時点で`succeeded`になる**ため、10本走っていても
 *   数字は0〜1にしかならず、サブPCの混み具合はポップオーバーを開くまで分からなかった
 * - **見るべき失敗が残っていれば、その数字を赤くする**（#1519・#2265）。**数字と失敗の印を
 *   排他にしない。** 元は「動いていなければ赤いドット」だったが、数字がセッション本数になると
 *   走っている間はずっと数字側が出るため、そのままでは失敗が閉じたボタンから読めなくなる。
 *   色を変える形は下のナビのバッジ（`NotificationBadge`）と同じ規則
 * - **セッションが0本でジョブだけ積まれているときは数字ではなく点**。数字の意味を
 *   「セッション本数」に固定するためで、この状態（起動待ちの数十秒か、pollerが取りに来ていない）は
 *   開いて理由（`describeDispatchQueueStall`）を読むべきものなので、件数より合図の方が合う
 * - **何も動いていないのに失敗が残っているときは赤いドット**（#1519のまま）。件数ではなく
 *   ドットにしているのは、押して確かめてほしいのが「何件あるか」ではなく「何が失敗したか」のため
 */
export function DispatchQueueBadge({ summary }: { summary: DispatchQueueSummary }) {
  const count = countDispatchQueueBadge(summary);
  const hasFailure = summary.failed.length > 0;

  if (count > 0) {
    return (
      <span
        className={cn(
          "absolute -top-0.5 -right-0.5 flex size-4 items-center justify-center rounded-full text-[10px] font-semibold",
          hasFailure ? "bg-destructive text-white" : "bg-primary text-primary-foreground",
        )}
      >
        {count}
      </span>
    );
  }

  // 失敗は「まだ立っていないジョブがある」より先に出す。押して確かめてほしいのはこちら
  if (hasFailure) {
    return (
      <span
        aria-hidden
        className="absolute -top-0.5 -right-0.5 size-2 rounded-full bg-destructive"
      />
    );
  }

  if (summary.activeCount > 0 || summary.planReviews.length > 0) {
    return (
      <span aria-hidden className="absolute -top-0.5 -right-0.5 size-2 rounded-full bg-primary" />
    );
  }

  return null;
}

/**
 * ボタンのtitle・シートの見出しに添える負荷の要約（#1519）。失敗も文言に出す。
 *
 * **先頭はセッション本数**（#2265）。バッジに出ている数字がこれなので、押さずに確かめられる
 * ようにする。続く「実行中 n/m」はジョブと同時実行数の話で、**セッションが立った時点で
 * 数から外れる**ため別の項として並べる。
 */
export function describeDispatchQueueTitle(
  summary: DispatchQueueSummary,
  releaseCount = 0,
): string {
  return [
    describeDispatchSessionLoad(summary),
    describeDispatchQueueLoad(summary),
    releaseCount > 0 ? `本番公開 ${releaseCount}` : null,
    summary.failed.length > 0 ? `失敗 ${summary.failed.length}` : null,
  ]
    .filter(Boolean)
    .join("、");
}

function QueueSection({
  title,
  note = null,
  jobs,
  onCancel = null,
  onDismiss = null,
  onPrioritize = null,
  onOpenIssue,
  showOrder = false,
  showModel = false,
  renderRowAction = null,
  nested = false,
  count = null,
}: {
  title: string;
  /** 見出しの横に出す件数（ホストカード内の順番待ち。#5589） */
  count?: number | null;
  /** 節の見出しの下に出す補足（#1519）。「送信中の操作」が枠を使わないことの説明に使う */
  note?: string | null;
  jobs: DispatchJobView[];
  /**
   * 省略すると取り消しボタンを出さない（終わったジョブ）。渡した場合も、**取り消せる状態の
   * 行にだけ**ボタンを出す（`RUNNING`はworktreeの作成途中で、止めると中途半端な状態が残る）。
   */
  onCancel?: ((jobId: string) => Promise<boolean>) | null;
  /**
   * 表示を消す操作（#1479）。**`onCancel`とpropsを分けている。** 同じ×印でも、片方は走る前の
   * ジョブを止める操作、もう片方は終わったジョブの表示を畳むだけの操作で、取り違えると
   * 実行中のものを消せてしまう。渡すのは「直近の失敗」だけ。
   */
  onDismiss?: ((jobId: string) => Promise<boolean>) | null;
  /**
   * 先頭へ上げる操作（#1541）。渡すのは「順番待ち」だけで、**先頭の行には出さない**
   * （押しても何も変わらない）。`onCancel`・`onDismiss`とpropsを分けているのと同じ理由で
   * 独立させている。
   */
  onPrioritize?: ((jobId: string) => Promise<boolean>) | null;
  /**
   * 行のタイトルからIssue詳細を開く（#1625）。**すべての節へ渡す**（実行中・順番待ち・
   * 送信中の操作・直近の失敗）。失敗した行こそIssueを開いて経緯を見たいので、節によって
   * 押せたり押せなかったりしないようにする。
   */
  onOpenIssue?: (issueId: string) => void;
  showOrder?: boolean;
  /**
   * 行頭にエージェント×モデルの●を出す（#3075）。渡すのは「実行中」「順番待ち」だけ——
   * 送信中の操作・失敗はどのモデルで立つかを見る場面ではない
   */
  showModel?: boolean;
  /** 行の操作ボタンの手前へ差し込む操作（順番待ちの「別のホストへ移す」。#5589） */
  renderRowAction?: ((job: DispatchJobView) => React.ReactNode) | null;
  /** ホストカードの中に置く（上の余白を詰める。#5589） */
  nested?: boolean;
}) {
  if (jobs.length === 0) return null;

  return (
    <div className={nested ? "mt-2" : "mt-3"}>
      <p className="text-xs font-medium text-muted-foreground">
        {title}
        {count !== null && <span className="ml-1 text-amber-700 dark:text-amber-400">{count}件</span>}
      </p>
      {note && <p className="text-[11px] text-muted-foreground/80">{note}</p>}
      <ul className="mt-1 flex flex-col gap-1">
        {jobs.map((job, index) => {
          // 種別を必ず渡す（#1294。省略すると種別が増えたときに文言が黙って「起動しました」になる）
          const status = describeDispatchJobStatus(job.status, job.kind);
          return (
            <li key={job.id} className="flex items-start gap-2 text-xs">
              {showOrder && (
                <span className="mt-0.5 w-4 shrink-0 text-right text-muted-foreground">
                  {index + 1}
                </span>
              )}
              {/*
                指定が無いジョブ（`null`＝設定の既定）は中抜きになる。設定の既定から推定しない
                （起動までに設定が変わると食い違う）。Codexのジョブも、画面で選んだモデル
                （`codexModel`）があれば濃さで示す（#3192）
              */}
              {showModel && (
                <ModelDot
                  agent={job.agent}
                  model={dispatchJobAgentModel(job)}
                  className="mt-1"
                />
              )}
              <span className="min-w-0 flex-1">
                {/*
                  1行目は**種別・番号・タイトル**（#1519）。番号だけでは何のジョブか分からず、
                  タイトルは行の中で最も幅が要るのでここへ置く。**引けなければ番号だけ**に戻す
                  （「（タイトル不明）」のような穴埋めを出すと、実際のタイトルと紛らわしい）
                */}
                <span className="flex min-w-0 items-baseline gap-1">
                  <span className="shrink-0 rounded bg-muted px-1 text-[10px] leading-4 text-muted-foreground">
                    {describeDispatchJobKind(job.kind)}
                  </span>
                  {/*
                    幅が決まった器（ポップオーバー・シート）に出すので、長いタイトルは
                    ホバーで補う。タイトルはそのIssueの詳細への導線でもある（#1625）
                  */}
                  <DispatchIssueTitle
                    className="min-w-0"
                    issueNumber={job.issueNumber}
                    issueTitle={job.issueTitle}
                    issueId={job.issueId}
                    onOpenIssue={onOpenIssue}
                  />
                </span>
                <DispatchMetaLine
                  className={cn(
                    "text-muted-foreground",
                    status.tone === "error" && "text-destructive",
                  )}
                  time={formatRelativeDate(job.createdAt)}
                >
                  {job.repositoryFullName.split("/")[1]}<span className="mr-3" />{/* 計画レビューは別のホストが引き取ることがある（#5722）。実際に動いた方を出す */}
                  {formatDispatchHostName(
                    job.kind === "PLAN_REVIEW" ? planReviewRunningHost(job) : job.targetHost,
                  )}
                  <span className="mr-3" />{status.label}
                  {/* 計画レビューは誰が見ているかを文字でも出す（点の色だけでは判別しづらい。#5648） */}
                  {job.kind === "PLAN_REVIEW" && <span className="ml-3">{describePlanReviewAssignee(job)}</span>}
                </DispatchMetaLine>
                {/* 失敗理由はホバーではなく本文で出す（主な用途が外出先のスマホ） */}
                {job.message && (
                  <span className="block whitespace-normal text-muted-foreground">{job.message}</span>
                )}
                {/*
                  追加指示の本文（#1012）。**届くまで最大1分あるので、何を送ったのかが見えないと
                  送り直してよいか判断できない。** Issue詳細のセッション表示と同じ書式で出す
                  （`issue-session-status.tsx`）
                */}
                {job.instruction && (
                  <span className="block whitespace-normal text-muted-foreground">
                    「{job.instruction}」
                  </span>
                )}
              </span>
              {renderRowAction?.(job)}
              {onPrioritize && index > 0 && (
                <button
                  type="button"
                  aria-label={`#${job.issueNumber}のジョブを先頭へ上げる`}
                  title="先頭へ上げる（次に実行されます）"
                  className="mt-0.5 rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
                  onClick={() => void onPrioritize(job.id)}
                >
                  <ArrowUp className="size-3.5" />
                </button>
              )}
              {onCancel && isCancelableDispatchJobStatus(job.status) && (
                <button
                  type="button"
                  aria-label={`#${job.issueNumber}のジョブを取り消す`}
                  className="mt-0.5 rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
                  onClick={() => void onCancel(job.id)}
                >
                  <X className="size-3.5" />
                </button>
              )}
              {onDismiss && (
                <button
                  type="button"
                  aria-label={`#${job.issueNumber}の失敗の表示を消す`}
                  title="表示を消す（失敗の記録は残ります）"
                  className="mt-0.5 rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
                  onClick={() => void onDismiss(job.id)}
                >
                  <X className="size-3.5" />
                </button>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/**
 * 順番待ちの起動ジョブを別のホストへ移すボタン（#5589）。**押すのは人で、自動では移さない。**
 * 移せない行（起動以外・引き継ぎ起動）には出さない。移し先が使えないときは押せない状態にして
 * 理由をツールチップへ出し、押した結果の失敗は行のそばへ本文で出す。
 */
function ReassignButton({
  job,
  options,
  disabled,
  onReassign,
}: {
  job: DispatchJobView;
  options: JobReassignOptions;
  disabled: boolean;
  onReassign: (
    jobId: string,
    toHostName: string,
  ) => Promise<{ ok: true } | { ok: false; message: string }>;
}) {
  const [error, setError] = useState<string | null>(null);
  if (options.blockedReason !== null || options.targets.length === 0) return null;

  return (
    <span className="flex shrink-0 flex-col items-end gap-0.5">
      {options.targets.map((target) => (
        <button
          key={target.hostName}
          type="button"
          disabled={disabled || target.blockedReason !== null}
          aria-label={`#${job.issueNumber}のジョブを${target.label}へ移す`}
          title={`${target.label}の順番待ちへ移します`}
          className="mt-0.5 flex items-center gap-0.5 rounded border px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50"
          onClick={async () => {
            setError(null);
            const result = await onReassign(job.id, target.hostName);
            if (!result.ok) setError(result.message);
          }}
        >
          <ArrowRightLeft className="size-3" />
          {target.label}へ移す
        </button>
      ))}
      {options.targets.map(
        (target) =>
          target.blockedReason !== null && (
            <span key={target.hostName} className="max-w-[12rem] text-right text-[11px] text-muted-foreground">
              {target.label}: {target.blockedReason}
            </span>
          ),
      )}
      {error && <span className="max-w-[12rem] text-right text-[11px] text-destructive">{error}</span>}
    </span>
  );
}
