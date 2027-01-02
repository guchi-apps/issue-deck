"use client";

import { useEffect, useState } from "react";
import { ChevronRight, Copy, ExternalLink, Loader2, SendHorizonal, Square, X } from "lucide-react";

import { Button } from "@/components/ui/button";
import { CodexPairingControl } from "@/components/dashboard/codex-pairing-control";
import { InputStashList, StashConfirmDialog } from "@/components/dashboard/input-stash";
import { SessionCloseDialog } from "@/components/dashboard/session-close-dialog";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { agentToolLabel } from "@/lib/agents/registry";
import type { DispatchStateHandle } from "@/hooks/use-dispatch-state";
import {
  describeDispatchJobStatus,
  describeSessionControlRejection,
  findSessionControlJobForIssue,
  isActiveDispatchJobStatus,
  parseSessionInstruction,
  resolveSessionControlRejection,
  SESSION_INSTRUCTION_MAX_LENGTH,
} from "@/lib/dispatch/dispatch-job";
import { classifyInstructionSkip } from "@/lib/dispatch/input-stash";
import { formatDispatchHostName } from "@/lib/dispatch/host-label";
import {
  describeSessionPermission,
  describeSessionReap,
  describeSessionStep,
  describeTimelineStep,
  resolveIssueImplementationAgent,
  summarizeIssueSession,
  type IssueSessionTone,
} from "@/lib/dispatch/issue-session";
import {
  buildAgentPitSessionUrl,
  buildCodexResumeCommand,
  buildSessionOpenTarget,
} from "@/lib/dispatch/session-open-target";
import { describeSessionModelLabel } from "@/lib/dispatch/release-activity-rows";
import { selectHostCodexPairingJob } from "@/lib/dispatch/queue-summary";
import { buildSessionTerminalCommands } from "@/lib/dispatch/session-terminal-command";
import type { DispatchSessionView } from "@/lib/dispatch/session-state";
import type { SessionTimelineEventView } from "@/lib/dispatch/session-timeline";
import { formatDateTime, formatDateTimeFull, formatTimeOfDay } from "@/lib/format-date-time";
import { formatRelativeDate } from "@/lib/format-relative-date";
import { cn } from "@/lib/utils";

/**
 * 追加指示の定型文（#1012）。**押すのは人**で、入力欄へ差し込むだけにして送らない
 * （送る前に手直しできる形にしておくため）。状況を見て自動で選ぶ実行体は作らない
 * （`docs/multi-agent/gates.md`）。カードの「操作」欄とこのモーダルが共有する。
 */
export const SESSION_INSTRUCTION_PRESETS = [
  "計画を承認します。実装に進んでください。",
  "CIが失敗しています。ログを確認して直してください。",
] as const;

/** タイムラインの種別を日本語の短い印にする。未知の種別は出さない（取り込み時に弾かれる） */
const EVENT_KIND_LABEL: Record<string, string> = {
  assistant: "AI",
  user: "あなた",
  event: "出来事",
  step: "作業",
  waiting: "入力待ち",
  error: "エラー",
};

const TONE_PILL_CLASS: Record<IssueSessionTone, string> = {
  running: "bg-primary/15 text-primary",
  waiting: "bg-amber-500/15 text-amber-700 dark:text-amber-400",
  done: "bg-muted text-muted-foreground",
  error: "bg-destructive/15 text-destructive",
};

function Timeline({ sessionId }: { sessionId: string | undefined }) {
  const [events, setEvents] = useState<SessionTimelineEventView[]>([]);
  const [loading, setLoading] = useState(Boolean(sessionId));
  useEffect(() => {
    if (!sessionId) return;

    let cancelled = false;
    const load = async () => {
      try {
        const response = await fetch(`/api/dispatch/sessions/${sessionId}/timeline`);
        if (!response.ok || cancelled) return;
        const json = (await response.json()) as { events: SessionTimelineEventView[] };
        setEvents(json.events);
      } catch {
        // 取得できないときは既存のイベントを保持し、次の定期取得で回復を試みる。
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    void load();
    const timer = window.setInterval(() => void load(), 20_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [sessionId]);
  if (!sessionId) {
    return <p className="text-sm text-muted-foreground">このセッションは詳細ログを取得できません。</p>;
  }
  if (loading) return <Loader2 className="size-4 animate-spin text-muted-foreground" />;
  if (events.length === 0) {
    return <p className="text-sm text-muted-foreground">表示できる会話・作業ログはまだありません。</p>;
  }

  return (
    <ol>
      {events.map((event) => {
        // 「作業」行はステップのコード（`作業: EXPLORING`）で届くため、日本語の状態名と1行説明へ言い換える（#4124）
        const step = event.kind === "step" ? describeTimelineStep(event.title) : null;
        return (
          <li
            key={event.id}
            className="grid grid-cols-[3rem_minmax(0,1fr)] gap-2 border-t py-2.5 first:border-t-0 first:pt-0"
          >
            <time
              className="text-xs tabular-nums text-muted-foreground"
              title={formatDateTimeFull(event.occurredAt)}
            >
              {formatTimeOfDay(event.occurredAt)}
            </time>
            <div className="min-w-0">
              <p className="break-words font-medium">
                {EVENT_KIND_LABEL[event.kind] && (
                  <span className="mr-1.5 rounded bg-muted px-1.5 py-0.5 text-xs font-normal text-muted-foreground">
                    {EVENT_KIND_LABEL[event.kind]}
                  </span>
                )}
                {step ? step.label : event.title}
                {step?.description && (
                  <span className="ml-1.5 font-normal text-muted-foreground">— {step.description}</span>
                )}
              </p>
              {event.body && (
                <p className="mt-1 whitespace-pre-wrap break-words text-sm text-muted-foreground">{event.body}</p>
              )}
            </div>
          </li>
        );
      })}
    </ol>
  );
}

/**
 * 「ターミナルで開く」（#5574）。tmuxへ入るコマンドを表示してコピーさせる。既定は
 * ホスト上のターミナルで直接実行する形で、別の端末からはSSH経由のタブに切り替える。
 */
function TerminalAccess({ session }: { session: DispatchSessionView }) {
  const [tab, setTab] = useState<"host" | "ssh">("host");
  const [note, setNote] = useState<string | null>(null);
  const commands = buildSessionTerminalCommands({
    hostName: session.host,
    tmuxSessionName: session.tmuxSessionName,
  });
  if (!commands) return null;
  const command = tab === "host" ? commands.onHost : commands.viaSsh;
  const hostLabel = formatDispatchHostName(session.host);
  const select = (next: "host" | "ssh") => {
    setTab(next);
    setNote(null);
  };
  return (
    <div className="rounded-md border p-3">
      <h3 className="mb-2 text-sm font-semibold">ターミナルで開く</h3>
      <div className="mb-2 flex flex-wrap gap-1.5" role="group" aria-label="接続方法">
        {(
          [
            ["host", "そのホスト上で"],
            ["ssh", "別の端末から（SSH）"],
          ] as const
        ).map(([key, label]) => (
          <Button
            key={key}
            type="button"
            size="sm"
            variant={tab === key ? "default" : "outline"}
            className="h-auto rounded-full px-3 py-0.5 text-xs"
            aria-pressed={tab === key}
            onClick={() => select(key)}
          >
            {label}
          </Button>
        ))}
      </div>
      <code className="block break-all rounded bg-muted px-2.5 py-2 font-mono text-xs" data-testid="terminal-command">
        {command}
      </code>
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="mt-2 max-sm:h-11 max-sm:w-full"
        onClick={() => {
          void navigator.clipboard
            ?.writeText(command)
            .then(() => setNote("コピーしました。"))
            .catch(() => setNote("コピーできませんでした。コマンドを選択してコピーしてください。"));
        }}
      >
        <Copy />
        コピー
      </Button>
      <p className="mt-2 text-xs text-muted-foreground" role="status">
        {note ??
          (tab === "host"
            ? `${hostLabel}のターミナルで実行します。抜けるときは Ctrl+b → d。`
            : "Tailscale接続済みの端末から実行します。抜けるときは Ctrl+b → d。")}
      </p>
    </div>
  );
}

function InfoRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words">{children}</dd>
    </>
  );
}

/**
 * セッション詳細（#3991）。右から出るシートをやめ、画面中央のモーダルにした
 * （スマホは下から出るほぼ全画面）。状態・ステップ・ホスト・モデル・起動時刻などを日本語の
 * 一覧で出し、操作は下部に「指示を送る（主）／作業を止める（副）／セッションを終了（危険・右端）」で並べる。
 * Issue詳細のカードに常時は要らないもの（モデル・「アプリで答える」・「別のAIで続ける」）もここに置く（#6031）。
 */
export function SessionDetail({
  session,
  dispatch,
  children,
  extraActions,
}: {
  session: DispatchSessionView;
  dispatch: DispatchStateHandle;
  /** モーダルを開く行の中身（状態の表示）。行全体が押せて、末尾に「詳細」が付く（#6031） */
  children?: React.ReactNode;
  /** 「アプリで開く」の並びに足す操作（「別のAIで続ける」） */
  extraActions?: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [instruction, setInstruction] = useState("");
  const [message, setMessage] = useState<string | null>(null);
  const [confirmingKill, setConfirmingKill] = useState(false);
  const [confirmingStash, setConfirmingStash] = useState(false);
  const [resumeNote, setResumeNote] = useState<string | null>(null);
  const summary = summarizeIssueSession(session);
  const controlJob = findSessionControlJobForIssue(
    dispatch.jobs,
    session.repositoryFullName,
    session.issueNumber,
  );
  const controlStatus = controlJob
    ? describeDispatchJobStatus(controlJob.status, controlJob.kind)
    : null;
  // 未送信入力が理由で見送られた追加指示は、確認付きの退避で同じ指示を送り直せる（#4383）
  const stashRetry =
    controlJob !== null &&
    controlJob.kind === "INSTRUCTION" &&
    controlJob.status === "SKIPPED" &&
    controlJob.instruction !== null &&
    classifyInstructionSkip(controlJob.message).canStash &&
    session.state === "ALIVE" &&
    !controlJob.stashInput
      ? controlJob.instruction
      : null;
  const step = describeSessionStep(session);
  const reap = describeSessionReap(session);
  const permission = describeSessionPermission(session);
  const openTarget = buildSessionOpenTarget(session);
  const resumeCommand = openTarget?.kind === "codex" ? buildCodexResumeCommand(openTarget.threadId) : null;
  const modelLabel =
    session.models.length > 0
      ? session.models.map(describeSessionModelLabel).join("、")
      : session.requestedModel && session.requestedModel !== "auto"
        ? `${describeSessionModelLabel(session.requestedModel)}（指定）`
        : null;
  const agent = resolveIssueImplementationAgent(session);
  const effort = session.effort ?? null;
  // どの端末・エージェント・モデル・エフォートで動いているか（#6845）。分からない項目は出さない
  const environment = [
    formatDispatchHostName(session.host),
    agentToolLabel(agent),
    modelLabel,
    effort && `エフォート ${effort}`,
  ].filter((item): item is string => Boolean(item));
  const host = dispatch.hosts.find((candidate) => candidate.name === session.host) ?? null;
  const stashRejection = resolveSessionControlRejection({ host, session, kind: "INSTRUCTION", stashInput: true, hasActiveControlJob: false });
  const hasActiveControlJob = controlJob !== null && isActiveDispatchJobStatus(controlJob.status);
  const rejection = (kind: "INTERRUPT" | "KILL" | "INSTRUCTION") =>
    resolveSessionControlRejection({ host, session, kind, hasActiveControlJob });
  const interruptRejection = rejection("INTERRUPT");
  const killRejection = rejection("KILL");
  const instructionRejection = rejection("INSTRUCTION");
  // 消えたセッションには操作する相手がいない。停止と追加指示は生きているセッションにだけ出す
  const canControl = session.state !== "GONE";
  const alive = session.state === "ALIVE";
  const instructionBody = parseSessionInstruction(instruction);
  /**
   * 質問・計画をClaude Codeアプリ側で受け取るトグル（#2822）。**生きているClaude Codeの
   * セッションにだけ出す。** Codex・GeminiにはRemote Controlが無く、切り替えた先が存在しない。
   */
  const showAnswerModeToggle = alive && agent === "claude";
  const toggleAnswerMode = async () => {
    setMessage(null);
    const result = await dispatch.setSessionAnswerMode({
      repositoryFullName: session.repositoryFullName,
      issueNumber: session.issueNumber,
      hostName: session.host,
      tmuxSessionName: session.tmuxSessionName,
      answerInApp: !session.answerInApp,
    });
    if (!result.ok) setMessage(result.message);
  };
  const submit = async (kind: "instruction" | "interrupt" | "kill") => {
    const parsed = kind === "instruction" ? parseSessionInstruction(instruction) : null;
    if (kind === "instruction" && !parsed) {
      setMessage("追加指示は1行で入力してください。");
      return;
    }
    const result = await dispatch.sendSessionControl({
      repositoryFullName: session.repositoryFullName,
      issueNumber: session.issueNumber,
      hostName: session.host,
      kind,
      ...(parsed ? { instruction: parsed } : {}),
    });
    setMessage(result.ok ? "操作を送信しました。反映まで最大1分ほどかかります。" : result.message);
    if (result.ok && kind === "instruction") setInstruction("");
  };
  // 押せない理由は押す前に出す。未処理の操作があるときは下のジョブ表示が同じことを言うので出さない
  const visibleRejection = [instructionRejection, interruptRejection, killRejection].find(
    (reason) => reason !== null && reason !== "already_queued",
  );

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-md text-left hover:bg-muted"
      >
        {children}
        <span className="ml-auto inline-flex shrink-0 items-center text-xs text-muted-foreground">
          詳細
          <ChevronRight className="size-4" />
        </span>
      </button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent
          className={cn(
            "flex h-[min(46rem,calc(100%-2rem))] flex-col gap-0 overflow-hidden p-0 sm:max-w-4xl",
            // スマホは下から出るほぼ全画面
            "max-sm:top-auto max-sm:bottom-0 max-sm:h-[92%] max-sm:max-w-full max-sm:translate-y-0 max-sm:rounded-b-none",
          )}
        >
          {/* スマホは見出しから本文までを1つのスクロールにする（#6845）。上に残るのは
              リポジトリと実行環境の帯だけ。`isolate`は右上の閉じるボタンより帯を前に出さないため */}
          <div className="isolate flex min-h-0 flex-1 flex-col max-sm:overflow-x-hidden max-sm:overflow-y-auto">
            <div className="shrink-0 bg-popover px-4 pt-3 pr-12 max-sm:sticky max-sm:top-0 max-sm:z-[1] max-sm:border-b max-sm:pb-2 sm:px-5 sm:pr-12">
              <p className="text-xs text-muted-foreground">
                {session.repositoryFullName} #{session.issueNumber}
              </p>
              <ul className="mt-1.5 flex flex-wrap gap-1 text-xs" aria-label="実行環境">
                {environment.map((item) => (
                  <li key={item} className="rounded-md bg-primary/15 px-2 py-0.5 text-primary">
                    {item}
                  </li>
                ))}
              </ul>
            </div>
            <DialogHeader className="shrink-0 gap-1.5 border-b px-4 pt-2 pb-3 sm:px-5 sm:pr-12">
              <DialogTitle className="break-words text-base leading-snug">
                {session.issueTitle ?? `Issue #${session.issueNumber}`}
              </DialogTitle>
              <DialogDescription className="sr-only">
                セッションの状態・詳細情報・作業ログと、追加指示・停止・終了の操作を表示します。
              </DialogDescription>
              <div className="flex flex-wrap gap-1.5 text-xs">
                <span className={cn("rounded-full px-2.5 py-0.5 font-medium", TONE_PILL_CLASS[summary.tone])}>
                  {summary.label}
                </span>
                {step && (
                  <span className="rounded-full border px-2.5 py-0.5">
                    {step.label}
                    {step.since && <span className="ml-1 tabular-nums opacity-70">{step.since}</span>}
                  </span>
                )}
                <span className="rounded-full border px-2.5 py-0.5 text-muted-foreground">
                  最終報告 {formatRelativeDate(summary.at)}
                </span>
              </div>
              {summary.detail && <p className="text-sm text-muted-foreground">{summary.detail}</p>}
            </DialogHeader>

            <div className="grid grid-cols-1 max-sm:shrink-0 sm:min-h-0 sm:flex-1 sm:overflow-y-auto sm:max-md:overflow-x-hidden md:grid-cols-[minmax(0,1fr)_18.5rem] md:overflow-hidden">
              <section className="min-w-0 px-4 py-4 sm:px-5 md:overflow-y-auto max-md:order-2">
                <h3 className="mb-3 text-sm font-semibold">会話・作業ログ</h3>
                <Timeline key={session.id} sessionId={session.id} />
              </section>
              <aside className="flex min-w-0 flex-col gap-4 border-t px-4 py-4 sm:px-5 md:overflow-y-auto md:border-t-0 md:border-l max-md:order-1">
                {permission && (
                  <div className="rounded-md bg-amber-500/15 px-3 py-2 text-sm text-amber-800 dark:text-amber-300">
                    <p className="font-medium">承認を待っています</p>
                    <p className="mt-0.5 break-words">
                      ツール: {permission.toolLabel}
                      {permission.target && (
                        <>
                          <br />
                          対象: <span className="break-all font-mono text-xs">{permission.target}</span>
                        </>
                      )}
                    </p>
                  </div>
                )}
                {alive && (
                  <div className={cn("flex flex-col items-start gap-1.5", !showAnswerModeToggle && "sm:hidden")}>
                    {/* Agent Pit（iPhoneアプリ）はスマホ幅でだけ出す。Codex・Geminiは1つで横幅いっぱい */}
                    <div className="flex w-full gap-2">
                      <Button variant="outline" size="sm" className="h-11 flex-1 sm:hidden" asChild>
                        <a href={buildAgentPitSessionUrl(session)}>
                          Agent Pitで開く
                          <ExternalLink />
                        </a>
                      </Button>
                      {/* **押した見た目を先に変えない**——効いたかどうかの正はサーバー側で、次の取得で
                          `session.answerInApp`が変わる */}
                      {showAnswerModeToggle && (
                        <div className="max-sm:flex-1">
                          <Button
                            variant={session.answerInApp ? "default" : "outline"}
                            size="sm"
                            className="max-sm:h-11 max-sm:w-full"
                            aria-pressed={session.answerInApp}
                            disabled={dispatch.isSubmitting}
                            onClick={() => void toggleAnswerMode()}
                          >
                            <span
                              aria-hidden
                              className={cn(
                                "relative h-[15px] w-[26px] shrink-0 rounded-full transition-colors",
                                session.answerInApp ? "bg-primary-foreground/60" : "bg-muted-foreground/45",
                              )}
                            >
                              <span
                                className={cn(
                                  "absolute top-0.5 size-[11px] rounded-full transition-all",
                                  session.answerInApp ? "left-[13px] bg-primary" : "left-0.5 bg-background",
                                )}
                              />
                            </span>
                            アプリで答える
                          </Button>
                        </div>
                      )}
                    </div>
                    {showAnswerModeToggle && (
                      <p className="text-xs text-muted-foreground">
                        ONにすると、質問と計画の承認はこの画面のパネルではなくClaude Codeアプリ（端末）に出ます。
                      </p>
                    )}
                  </div>
                )}
                <div>
                  <h3 className="mb-2 text-sm font-semibold">セッションの情報</h3>
                  <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-sm">
                    <InfoRow label="ホスト">{formatDispatchHostName(session.host)}</InfoRow>
                    <InfoRow label="エージェント">{agentToolLabel(agent)}</InfoRow>
                    {modelLabel && <InfoRow label="モデル">{modelLabel}</InfoRow>}
                    {effort && <InfoRow label="エフォート">{effort}</InfoRow>}
                    <InfoRow label="起動">{formatDateTime(session.firstSeenAt)}</InfoRow>
                    <InfoRow label="最終報告">{formatDateTime(session.lastReportedAt)}</InfoRow>
                    {reap && <InfoRow label="自動終了">{reap.label}</InfoRow>}
                    {session.exitStatus !== null && <InfoRow label="終了コード">{session.exitStatus}</InfoRow>}
                    <InfoRow label="セッション名">
                      <span className="break-all font-mono text-xs">{session.tmuxSessionName}</span>
                    </InfoRow>
                  </dl>
                </div>
                {session.state !== "GONE" && <TerminalAccess key={session.id} session={session} />}
                {resumeCommand && (
                  <div>
                    <Button variant="outline" size="sm" onClick={async () => {
                      try {
                        await navigator.clipboard.writeText(resumeCommand);
                        setResumeNote("コピーしました。");
                      } catch {
                        setResumeNote("コピーできませんでした。");
                      }
                    }}>
                      <Copy />
                      再開コマンドをコピー
                    </Button>
                    {resumeNote && <p className="mt-1 text-xs text-muted-foreground" role="status">{resumeNote}</p>}
                  </div>
                )}
                {session.codexThreadKnown !== null && alive && host && (
                  <CodexPairingControl
                    host={host}
                    job={selectHostCodexPairingJob(dispatch.jobs, session.host)}
                    onRequestCodexPairing={dispatch.requestCodexPairing}
                    context="issue"
                    align="start"
                  />
                )}
                {session.codexThreadKnown !== null && alive && (
                  <p className="text-xs text-muted-foreground">
                    このセッションは実行中はChatGPTアプリから開けません。状況の確認や追加指示はIssueDeckかターミナルから行えます。
                  </p>
                )}
                {(openTarget || summary.previewUrl || extraActions) && (
                  <div className="flex flex-wrap gap-2">
                    {openTarget && (
                      <Button variant="outline" size="sm" asChild>
                        <a href={openTarget.url} target="_blank" rel="noreferrer">
                          {openTarget.label}
                          <ExternalLink />
                        </a>
                      </Button>
                    )}
                    {summary.previewUrl && (
                      <Button variant="outline" size="sm" asChild>
                        <a href={summary.previewUrl} target="_blank" rel="noreferrer">
                          開発環境を開く
                          <ExternalLink />
                        </a>
                      </Button>
                    )}
                    {extraActions}
                  </div>
                )}
                {canControl && (
                <InputStashList
                  repositoryFullName={session.repositoryFullName}
                  issueNumber={session.issueNumber}
                  reloadKey={controlJob?.status ?? null}
                />
                )}
              </aside>
            </div>
          </div>

          {canControl && (
            <div className="flex flex-col gap-2.5 border-t px-4 py-3 sm:px-5">
              {alive && (
                <>
                  <div className="flex gap-2">
                    <Input
                      value={instruction}
                      onChange={(event) => setInstruction(event.target.value.replaceAll(/[\r\n]+/g, " "))}
                      onKeyDown={(event) => {
                        if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
                        event.preventDefault();
                        if (instructionBody && instructionRejection === null) void submit("instruction");
                      }}
                      maxLength={SESSION_INSTRUCTION_MAX_LENGTH}
                      placeholder="セッションへ送る指示（1行）"
                      aria-label="追加指示の本文"
                      disabled={dispatch.isSubmitting}
                    />
                    <Button
                      onClick={() => void submit("instruction")}
                      disabled={instructionBody === null || instructionRejection !== null || dispatch.isSubmitting}
                    >
                      <SendHorizonal />
                      指示を送る
                    </Button>
                  </div>
                  <div className="flex flex-wrap gap-1.5 max-sm:flex-nowrap max-sm:overflow-x-auto">
                    {SESSION_INSTRUCTION_PRESETS.map((preset) => (
                      <Button
                        key={preset}
                        variant="ghost"
                        size="sm"
                        className="h-auto px-2 py-1 text-xs max-sm:max-w-[60%] max-sm:shrink-0 max-sm:rounded-full max-sm:border-border max-sm:py-1.5"
                        disabled={dispatch.isSubmitting}
                        onClick={() => setInstruction(preset)}
                      >
                        <span className="truncate">{preset}</span>
                      </Button>
                    ))}
                  </div>
                </>
              )}
              <div className="flex flex-wrap items-center gap-2">
                {alive && (
                  <Button
                    variant="outline"
                    onClick={() => void submit("interrupt")}
                    disabled={interruptRejection !== null || dispatch.isSubmitting}
                  >
                    <Square />
                    作業を止める
                  </Button>
                )}
                <Button
                  variant="destructive"
                  className="ml-auto"
                  onClick={() => setConfirmingKill(true)}
                  disabled={killRejection !== null || dispatch.isSubmitting}
                >
                  <X />
                  セッションを終了
                </Button>
              </div>
              {visibleRejection && (
                <p className="text-xs text-muted-foreground">
                  {describeSessionControlRejection(visibleRejection, {
                    hostName: session.host,
                    kind: visibleRejection === instructionRejection ? "INSTRUCTION" : "KILL",
                  })}
                </p>
              )}
              {message && (
                <p className="text-xs text-muted-foreground" role="status">
                  {message}
                </p>
              )}
              {controlJob && controlStatus && (
                <div className="space-y-1 text-xs" role="status">
                  <p className={controlStatus.tone === "error" ? "text-destructive" : "text-muted-foreground"}>
                    {controlStatus.label}
                    {controlJob.instruction && `「${controlJob.instruction}」`}
                    {isActiveDispatchJobStatus(controlJob.status) && "（反映まで最大1分ほどかかります）"}
                  </p>
                  {controlJob.message && !isActiveDispatchJobStatus(controlJob.status) && (
                    <p className="text-muted-foreground">{controlJob.message}</p>
                  )}
                  {stashRetry && stashRejection && <p className="text-muted-foreground">{describeSessionControlRejection(stashRejection, { hostName: session.host, kind: "INSTRUCTION" })}</p>}
                  {stashRetry && (
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={dispatch.isSubmitting || stashRejection !== null}
                      onClick={() => setConfirmingStash(true)}
                    >
                      <SendHorizonal />
                      未送信の入力を退避して、指示を送信
                    </Button>
                  )}
                </div>
              )}
            </div>
          )}
        </DialogContent>
      </Dialog>
      {stashRetry && stashRejection === null && (
        <StashConfirmDialog
          open={confirmingStash}
          onOpenChange={setConfirmingStash}
          target={{
            repositoryFullName: session.repositoryFullName,
            issueNumber: session.issueNumber,
            host: session.host,
            tmuxSessionName: session.tmuxSessionName,
          }}
          instruction={stashRetry}
          busy={dispatch.isSubmitting}
          onConfirm={async () => {
            const result = await dispatch.sendSessionControl({
              repositoryFullName: session.repositoryFullName,
              issueNumber: session.issueNumber,
              hostName: session.host,
              kind: "instruction",
              instruction: stashRetry,
              stashInput: true,
            });
            setMessage(result.ok ? "退避と指示の送信を依頼しました。反映まで最大1分ほどかかります。" : result.message);
          }}
        />
      )}
      <SessionCloseDialog
        session={session}
        open={confirmingKill}
        onOpenChange={setConfirmingKill}
        submitting={dispatch.isSubmitting}
        onConfirm={() => submit("kill")}
      />
    </>
  );
}
