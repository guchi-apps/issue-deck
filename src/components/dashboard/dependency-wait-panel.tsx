"use client";

import { useEffect, useState } from "react";
import { AlertTriangle, CheckCircle2, Clock, ExternalLink, Hourglass, CircleHelp, RefreshCw, Send, XCircle } from "lucide-react";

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
import { InputStashList, StashConfirmDialog } from "@/components/dashboard/input-stash";
import { DependencyScheduleForm } from "@/components/dashboard/dependency-schedule-form";
import { Button } from "@/components/ui/button";
import type { DispatchStateHandle } from "@/hooks/use-dispatch-state";
import {
  describeDependencySchedule,
  describeDependencyWait,
  describeResumeNotStarted,
  isDateOnlyDependencyWait,
  isScheduledSelfCheckResume,
  describeWaitTarget,
  isClosedWaitReviewCandidate,
  formatDependencyRef,
  type DependencyWaitNotice,
  type DependencyWaitView,
} from "@/lib/dispatch/dependency-wait";
import { buildDependencyResumeInstruction } from "@/lib/dispatch/dependency-wait";
import { resolveSessionControlRejection, describeSessionControlRejection } from "@/lib/dispatch/dispatch-job";
import { classifyInstructionSkip } from "@/lib/dispatch/input-stash";
import { formatDateTime, formatDateTimeFull } from "@/lib/format-date-time";
import { cn } from "@/lib/utils";

import { clientErrorMessage } from "@/lib/client-error-message";
/**
 * 実装セッションの依存待ち（#4321）の表示と、スマホからもできる再確認・再開。
 *
 * **待機中に回転するアイコンは出さない**（待っているだけで動いてはいない）。`11.local`が付いて
 * いても「ローカルで対応中」とは別に、何を待っているのかをここで言う。ユーザー操作が要るのは
 * 「人の確認が必要」「再開に失敗」のときだけで、その2つだけ橙にする。
 */

const TONE_CLASS: Record<DependencyWaitNotice["tone"], string> = {
  pending: "bg-sky-500/10 text-sky-700 ring-sky-500/40 dark:text-sky-300",
  attention: "bg-amber-500/15 text-amber-700 ring-amber-500 dark:text-amber-400",
  progress: "bg-primary/10 text-primary ring-primary/40",
  done: "bg-muted text-muted-foreground ring-border",
};

function ToneIcon({ tone }: { tone: DependencyWaitNotice["tone"] }) {
  const className = "size-3.5";
  if (tone === "attention") return <AlertTriangle className={className} />;
  if (tone === "done") return <CheckCircle2 className={className} />;
  if (tone === "progress") return <Send className={className} />;
  return <Hourglass className={className} />;
}

/** 一覧の行に出す小さなバッジ。アニメーションは付けない */
export function DependencyWaitBadge({ wait }: { wait: DependencyWaitView }) {
  const notice = describeDependencyWait(wait);
  return (
    <span
      data-testid="dependency-wait-badge"
      title={wait.dependency ? `${wait.reason}（${formatDependencyRef(wait.dependency)}）` : wait.reason}
      className={cn(
        "inline-flex w-fit shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium ring-1 ring-inset",
        TONE_CLASS[notice.tone],
      )}
    >
      <ToneIcon tone={notice.tone} />
      {notice.shortLabel}
    </span>
  );
}

export function DependencyWaitPanel({
  wait,
  dispatch,
}: {
  wait: DependencyWaitView;
  dispatch: DispatchStateHandle;
}) {
  const notice = describeDependencyWait(wait);
  const dateOnly = isDateOnlyDependencyWait(wait);
  const [message, setMessage] = useState<string | null>(null);
  const active = wait.status !== "RESUMED" && wait.status !== "CANCELLED";
  const canResume =
    wait.status === "WAITING" || wait.status === "NEEDS_CONFIRM" || wait.status === "RESUME_FAILED";

  const [confirmingCancel, setConfirmingCancel] = useState(false);
  const [confirmingStash, setConfirmingStash] = useState(false);
  const [scheduling, setScheduling] = useState(false);
  const schedule = describeDependencySchedule(wait);
  // 未送信入力が理由で再開の指示が見送られたときだけ、確認付きの退避で再開できる（#4383）
  const canStash =
    wait.status === "RESUME_FAILED" && classifyInstructionSkip(wait.failureReason).canStash;
  const session = (dispatch.sessions ?? []).find(
    (s) => s.repositoryFullName === wait.repositoryFullName && s.issueNumber === wait.issueNumber,
  );

  const host = (dispatch.hosts ?? []).find((h) => h.name === session?.host);
  const stashRejection = resolveSessionControlRejection({ host, session, kind: "INSTRUCTION", stashInput: true, hasActiveControlJob: false });

  const canRevise = isClosedWaitReviewCandidate(wait);
  const history = wait.conditionHistory ?? [];

  async function run(
    action: "recheck" | "resume" | "cancel" | "revise" | "resolve-date",
    options?: { stashInput?: boolean },
  ) {
    setMessage(null);
    const result = await dispatch.controlDependencyWait({ id: wait.id, action, ...options });
    if (!result.ok) setMessage(result.message);
    else if (action === "resume") setMessage(describeResumeNotStarted(result.wait));
  }

  const details = (
    <>
      <p className="text-sm">{wait.reason}</p>

      {wait.results.length > 0 && (
        <ul className="flex flex-col gap-0.5 text-xs">
          {wait.results.map((r) => (
            <li key={r.condition} className="flex items-start gap-1.5">
              {r.satisfied === true ? (
                <CheckCircle2 aria-hidden className="mt-0.5 size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
              ) : r.satisfied === false ? (
                <Hourglass aria-hidden className="mt-0.5 size-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
              ) : (
                <CircleHelp aria-hidden className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
              )}
              <span>
                <span className="font-medium">
                  {wait.dependency ? describeWaitTarget(wait.dependency, r.condition) : r.detail}
                </span>
                {wait.dependency && <span className="text-muted-foreground">: {r.detail}</span>}
              </span>
            </li>
          ))}
        </ul>
      )}

      {wait.status === "RESUME_FAILED" && classifyInstructionSkip(wait.failureReason).kind === "unsent_input" && (
        <p data-testid="dependency-wait-unsent-input" className="rounded-md bg-amber-500/10 px-2 py-1 text-xs font-medium text-amber-700 ring-1 ring-inset ring-amber-500/30 dark:text-amber-300">
          セッションの入力欄に未送信の文字が残っているため、再開の指示を送れていません。
        </p>
      )}

      <p className="text-xs text-muted-foreground">次に起きること: {notice.nextStep}</p>

      {wait.status === "RESUME_FAILED" && wait.nextAutoRetryAt && (
        <p className="text-xs text-muted-foreground">
          次の自動再試行:{" "}
          <time dateTime={wait.nextAutoRetryAt} title={formatDateTimeFull(wait.nextAutoRetryAt)}>
            {formatDateTime(wait.nextAutoRetryAt)}
          </time>
        </p>
      )}

      {wait.lastError && (
        <p className="text-xs text-destructive">依存先の状態を取得できませんでした: {wait.lastError}</p>
      )}

      <p className="text-xs text-muted-foreground">
        最終確認:{" "}
        {wait.lastCheckedAt ? (
          <time dateTime={wait.lastCheckedAt} title={formatDateTimeFull(wait.lastCheckedAt)}>
            {formatDateTime(wait.lastCheckedAt)}
          </time>
        ) : (
          "未確認"
        )}
      </p>
    </>
  );

  return (
    <div
      data-testid="dependency-wait-panel"
      className="flex flex-col gap-2 rounded-md border bg-card p-3 text-sm"
    >
      <div className="flex flex-wrap items-center gap-2">
        <span
          className={cn(
            "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium ring-1 ring-inset",
            TONE_CLASS[notice.tone],
          )}
        >
          <ToneIcon tone={notice.tone} />
          {notice.label}
        </span>
        {wait.dependency && (
          <a
            href={wait.dependencyUrl}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 text-xs text-primary underline-offset-2 hover:underline"
          >
            {formatDependencyRef(wait.dependency)}
            <ExternalLink className="size-3" />
          </a>
        )}
      </div>

      {active ? (
        details
      ) : (
        // 終わった待ちは過去の記録。開いたままだと、いま起きていることに読める
        <details className="text-xs">
          <summary className="cursor-pointer text-muted-foreground">過去の記録を見る</summary>
          <div className="mt-2 flex flex-col gap-2">{details}</div>
        </details>
      )}

      {active && (
        <div className="flex flex-wrap gap-2">
          {!dateOnly && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={dispatch.isSubmitting}
              onClick={() => void run("recheck")}
            >
              <RefreshCw className="size-3.5" />
              条件を再確認
            </Button>
          )}
          {canResume && !dateOnly && (
            <Button
              type="button"
              size="sm"
              disabled={dispatch.isSubmitting}
              onClick={() => void run("resume")}
            >
              <Send className="size-3.5" />
              {schedule ? "今すぐ再開" : "作業を再開"}
            </Button>
          )}
          {canResume && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              aria-expanded={scheduling}
              disabled={dispatch.isSubmitting}
              onClick={() => setScheduling((open) => !open)}
            >
              <Clock className="size-3.5" />
              {schedule ? "日時を変える" : "日時を決めて待つ"}
            </Button>
          )}
          {canStash && session && stashRejection && <p className="text-muted-foreground">{describeSessionControlRejection(stashRejection, { hostName: session.host, kind: "INSTRUCTION" })}</p>}
          {canStash && session && (
            <Button
              type="button"
              size="sm"
              disabled={dispatch.isSubmitting || stashRejection !== null}
              onClick={() => setConfirmingStash(true)}
            >
              <Send className="size-3.5" />
              未送信の入力を退避して、再開指示を送信
            </Button>
          )}
          {canRevise && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={dispatch.isSubmitting}
              title="通常の実装の取り込み待ちなら、本番マージを待たずdevelopマージで再開できます"
              onClick={() => void run("revise")}
            >
              developマージ待ちへ見直す
            </Button>
          )}
          {dateOnly ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={dispatch.isSubmitting}
              onClick={() => void run("resolve-date")}
            >
              <XCircle className="size-3.5" />
              今すぐ確認待ちに戻す
            </Button>
          ) : (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={dispatch.isSubmitting}
              onClick={() => setConfirmingCancel(true)}
            >
              <XCircle className="size-3.5" />
              待機を解除
            </Button>
          )}
        </div>
      )}
      {active && canResume && scheduling && (
        <DependencyScheduleForm
          busy={dispatch.isSubmitting}
          allowResume={!dateOnly}
          onCancel={() => setScheduling(false)}
          onSubmit={async (until, then) => {
            setMessage(null);
            const result = dateOnly
              ? await dispatch.registerDateWait({
                  repositoryFullName: wait.repositoryFullName,
                  issueNumber: wait.issueNumber,
                  until,
                  then: then === "resume" ? "confirm" : then,
                })
              : await dispatch.controlDependencyWait({ id: wait.id, action: "schedule", until, then });
            if (result.ok) setScheduling(false);
            else setMessage(result.message);
          }}
        />
      )}
      {message && <p className="text-xs text-destructive">{message}</p>}
      {history.length > 0 && (
        <ul className="flex flex-col gap-0.5 text-xs text-muted-foreground" data-testid="dependency-wait-history">
          {history.map((h) => (
            <li key={h.at}>
              条件を見直しました（{h.before.join("+")} → {h.after.join("+")}）: {h.reason}
            </li>
          ))}
        </ul>
      )}

      <InputStashList
        repositoryFullName={wait.repositoryFullName}
        issueNumber={wait.issueNumber}
        reloadKey={wait.status}
      />
      {session && stashRejection === null && wait.dependency && (
        <StashConfirmDialog
          open={confirmingStash}
          onOpenChange={setConfirmingStash}
          target={{
            repositoryFullName: wait.repositoryFullName,
            issueNumber: wait.issueNumber,
            host: session.host,
            tmuxSessionName: session.tmuxSessionName,
          }}
          instruction={buildDependencyResumeInstruction(wait.dependency, {
            selfCheck: isScheduledSelfCheckResume(wait),
          })}
          busy={dispatch.isSubmitting}
          onConfirm={async () => {
            await run("resume", { stashInput: true });
          }}
        />
      )}
      <AlertDialog open={confirmingCancel} onOpenChange={setConfirmingCancel}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>依存待ちを解除しますか？</AlertDialogTitle>
            <AlertDialogDescription>
              {wait.dependency ? `${formatDependencyRef(wait.dependency)}の待機を取り消します。` : ""}条件が成立しても、このセッションへ
              再開の指示は送られなくなります。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={dispatch.isSubmitting}>キャンセル</AlertDialogCancel>
            <AlertDialogAction
              disabled={dispatch.isSubmitting}
              onClick={(event) => {
                event.preventDefault();
                void run("cancel").finally(() => setConfirmingCancel(false));
              }}
            >
              解除する
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

/**
 * 依存先を持たない日付待ち（#6742）の登録口。確認待ちのIssueに日時を決めて待たせ、
 * 日時まで確認待ちの一覧と件数から外す（「待機として辿れる」のは登録後に`DependencyWaitPanel`が
 * 出す）。扱いは「確認待ちに戻す」か「未着手に戻す」だけで、「自動で再開」は無い。
 */
export function DateWaitScheduleControl({
  repositoryFullName,
  issueNumber,
  dispatch,
}: {
  repositoryFullName: string;
  issueNumber: number;
  dispatch: DispatchStateHandle;
}) {
  const [scheduling, setScheduling] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  return (
    <div data-testid="date-wait-schedule-control" className="flex flex-col gap-2">
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          aria-expanded={scheduling}
          disabled={dispatch.isSubmitting}
          onClick={() => setScheduling((open) => !open)}
        >
          <Clock className="size-3.5" />
          日時を決めて待つ
        </Button>
      </div>
      {scheduling && (
        <DependencyScheduleForm
          busy={dispatch.isSubmitting}
          allowResume={false}
          onCancel={() => setScheduling(false)}
          onSubmit={async (until, then) => {
            setMessage(null);
            const result = await dispatch.registerDateWait({
              repositoryFullName,
              issueNumber,
              until,
              then: then === "resume" ? "confirm" : then,
            });
            if (result.ok) setScheduling(false);
            else setMessage(result.message);
          }}
        />
      )}
      {message && <p className="text-xs text-destructive">{message}</p>}
    </div>
  );
}

/**
 * 「保留コメントと`11.local`だけが残る」既存の保留（#687相当）の回収口。コメントから依存先の
 * **候補**を拾って見せるだけで、人が条件を選んで確定するまで登録も再開もしない。
 * 依存先を特定できなければ何も出さない（推定で待機を作らない）。
 */
export function LegacyHoldNotice({
  repositoryFullName,
  issueNumber,
  dispatch,
}: {
  repositoryFullName: string;
  issueNumber: number;
  dispatch: DispatchStateHandle;
}) {
  const [candidate, setCandidate] = useState<{
    dependency: { repository: string; number: number; kind: "issue" | "pr" };
    excerpt: string;
  } | null>(null);
  const [kind, setKind] = useState<"closed" | "released">("closed");
  const [message, setMessage] = useState<string | null>(null);
  // 「待っていない」と答えた依存先は、この端末では同じIssueに出し直さない
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const params = new URLSearchParams({ repository: repositoryFullName, issue: String(issueNumber) });
    void fetch(`/api/dispatch/dependency-wait?${params}`)
      .then((res) => (res.ok ? res.json() : null))
      .then((json: { candidate?: typeof candidate } | null) => {
        if (!cancelled) setCandidate(json?.candidate ?? null);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [repositoryFullName, issueNumber]);

  if (!candidate) return null;
  const dismissKey = `legacy-hold-dismissed:${repositoryFullName}#${issueNumber}:${formatDependencyRef(candidate.dependency)}`;
  if (dismissed || window.localStorage.getItem(dismissKey)) return null;

  function dismiss() {
    window.localStorage.setItem(dismissKey, "1");
    setDismissed(true);
  }

  async function register() {
    if (!candidate) return;
    setMessage(null);
    try {
      const res = await fetch("/api/dispatch/dependency-wait", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "register",
          repository: repositoryFullName,
          issue: issueNumber,
          dependency: candidate.dependency,
          conditions: [kind],
          reason: `${formatDependencyRef(candidate.dependency)}の完了待ち（保留コメントから登録）`,
        }),
      });
      if (!res.ok) throw new Error(`登録に失敗しました (${res.status})`);
      setCandidate(null);
      dispatch.refresh();
    } catch (error) {
      setMessage(clientErrorMessage(error));
    }
  }

  return (
    <div data-testid="legacy-hold-notice" className="flex flex-col gap-2 rounded-md border bg-card p-3 text-sm">
      <p className="font-medium">{formatDependencyRef(candidate.dependency)} の完了を待っていますか？</p>
      <p className="text-xs text-muted-foreground">
        コメントにこの番号が出てきたので確認しています。待っていなければ、何もしなくて大丈夫です。
      </p>
      <div>
        <Button type="button" size="sm" variant="outline" onClick={dismiss}>
          待っていない
        </Button>
      </div>
      <details className="text-xs">
        <summary className="cursor-pointer text-muted-foreground">待っている場合はこちら</summary>
        <div className="mt-2 flex flex-col gap-2">
          <p className="break-words text-muted-foreground">該当のコメント:「{candidate.excerpt}」</p>
          <label className="flex items-center gap-1">
            いつ再開する
            <select
              className="rounded border bg-background px-1 py-0.5"
              value={kind}
              onChange={(e) => setKind(e.target.value === "released" ? "released" : "closed")}
            >
              <option value="closed">相手が完了（クローズ）したら</option>
              <option value="released">相手が本番に反映されたら</option>
            </select>
          </label>
          <div>
            <Button type="button" size="sm" disabled={dispatch.isSubmitting} onClick={() => void register()}>
              待つように登録する
            </Button>
          </div>
        </div>
      </details>
      {message && <p className="text-xs text-destructive">{message}</p>}
    </div>
  );
}
