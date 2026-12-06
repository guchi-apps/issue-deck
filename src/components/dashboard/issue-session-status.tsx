"use client";

import { useId, useState } from "react";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  Copy,
  ExternalLink,
  HandHelping,
  Loader2,
  MessageSquarePlus,
  Monitor,
  OctagonX,
  SendHorizonal,
  Square,
  TimerReset,
} from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { CodexPairingControl } from "@/components/dashboard/codex-pairing-control";
import { SessionCloseDialog } from "@/components/dashboard/session-close-dialog";
import { SESSION_INSTRUCTION_PRESETS, SessionDetail } from "@/components/dashboard/session-detail";
import type { DispatchStateHandle } from "@/hooks/use-dispatch-state";
import {
  describeDispatchJobStatus,
  describeSessionControlRejection,
  findSessionControlJobForIssue,
  isActiveDispatchJobStatus,
  parseSessionInstruction,
  resolveSessionControlRejection,
  SESSION_CONTROL_LABELS,
  SESSION_INSTRUCTION_MAX_LENGTH,
  type DispatchJobView,
} from "@/lib/dispatch/dispatch-job";
import { formatDispatchHostName } from "@/lib/dispatch/host-label";
import {
  compactIssueSessionLabel,
  describeSessionPermission,
  describeSessionReap,
  describeSessionStep,
  describeSessionTime,
  summarizeIssueSession,
  type IssueSessionTone,
} from "@/lib/dispatch/issue-session";
import {
  buildCodexResumeCommand,
  buildSessionOpenTarget,
} from "@/lib/dispatch/session-open-target";
import { selectHostCodexPairingJob } from "@/lib/dispatch/queue-summary";
import type { DispatchSessionView } from "@/lib/dispatch/session-state";
import { formatDateTime, formatDateTimeFull } from "@/lib/format-date-time";
import { cn } from "@/lib/utils";
import { ALIGN_CLASS, type Align } from "@/lib/align-class";

/**
 * 起動したセッションの様子を出す（#1264）と、そこから止める（#1332）。
 *
 * **`DispatchJob`の状態表示（`dispatch-job-status.tsx`）が終わるところから先を担当する。**
 * ジョブの寿命は「tmuxセッションが立った」までで、その後セッションが生きているのか・人の入力を
 * 待っているのか・落ちたのかは画面のどこにも出ていなかった。
 *
 * **入力待ちのときはRemote ControlのURLを出す。** これが承認の唯一の出口で、かつてはSignalyの
 * 通知の中にしか無かった（#2280でその通知は削除し、URLはここと確認待ちのPush通知から辿る）。
 *
 * **人が書いた1行だけを「追加指示」として送れる**（#1012）。pollerが3段階プロトコル
 * （状態確認 → 本文のみ送出 → 反映の再確認 → 確定キーを別送）で送り、承認プロンプトや
 * 選択フォームが出ている間は送らずに見送る。`docs/multi-agent/gates.md`が禁じているのは
 * **実行体が判断して内容のある入力を送ること**で、ここで本文を決めるのは人。プリセットも
 * 押すのは人という点は変わらない。答えを選ばせる操作（選択肢の確定）は引き続きRemote Control側。
 *
 * 実行はサブPCのpollerが次の巡（既定30秒間隔）で行うため、押した直後は「送信しました」を出す。
 *
 * 配色は`dispatch-job-status.tsx`に揃えている。
 *
 * **既定では1行に畳む**（#1676）。畳む前は、起動ジョブの行（「サブPCで起動しました」）とこの行が
 * 同じ「サブPCで動いている」ことを2行で言い、その下に停止・追加指示・閉じるの3ボタンと、
 * 停止と終了の違いの説明（#1557）が常時並んでいた。スマホのIssue詳細ではこのカードだけで
 * 14行を占め、Issue本文が初期表示から押し出されていた。
 *
 * **畳むのは「押す気になったときだけ要るもの」に限る。** 次のものは畳まない。
 *
 * - アプリで開く・開発環境を開く（入力待ちのときの唯一の出口。畳むと画面から承認できない）
 * - 状態の1行（#6031）。モデル・「アプリで答える」はこの行から開くセッション詳細に置き、
 *   「アプリで答える」がONのときだけ注記を出す
 * - Codexに繋ぐ（#2537。CodexのセッションではURLが出ないため、ここが同じ役目を果たす）
 * - セッションの補足（`summary.detail`。「`tmux attach -t …`で答えてください」など次の操作そのもの）
 * - 押した操作の結果（`controlJob`の状態・pollerが見送った理由・送信の失敗）。届くまで最大1分
 *   あり、送り直してよいかの判断がここにしかない
 */

const TONE_CLASS: Record<IssueSessionTone, string> = {
  running: "text-foreground",
  waiting: "text-amber-700 dark:text-amber-400",
  done: "text-muted-foreground",
  error: "text-destructive",
};

/**
 * 操作の3ボタン（停止・追加指示・セッション終了）を1行に収めるための幅の割り振り（#3108）。
 * スマホ（幅393px）では余白を詰めて幅いっぱいに、PC・iPad（`md`以上）では中身の幅のまま。
 */
const CONTROL_BUTTON_CLASS = "flex-auto px-2 md:flex-none md:px-2.5";

function ToneIcon({ tone }: { tone: IssueSessionTone }) {
  const className = "size-4 shrink-0";
  switch (tone) {
    case "running":
      return <Loader2 className={cn(className, "animate-spin")} />;
    case "waiting":
      return <HandHelping className={className} />;
    case "done":
      return <CheckCircle2 className={className} />;
    case "error":
      return <AlertTriangle className={className} />;
  }
}

export function IssueSessionStatus({
  session,
  dispatch,
  align = "end",
  launchJob = null,
  hideControls = false,
  detailActions,
}: {
  session: DispatchSessionView;
  /** 画面で1回だけ取ったディスパッチの状態（#1262）。停止・終了もこの経路で積む */
  dispatch: DispatchStateHandle;
  /** 横並びのツールバー（PC）では右寄せ、縦積み（スマホ）では左寄せ */
  align?: Align;
  /**
   * このセッションを立てた起動ジョブ（#1676）。**渡されたときは、その行をここへ畳む。**
   *
   * 渡すかどうかを決めるのは`IssueStatusCard`で、起動が成功しているとき（＝もう
   * 「順番待ち」「失敗理由」「取り消し」を出す必要が無いとき）だけ渡す。ここでは起動時刻を
   * 展開側に添えるためだけに使う。
   */
  launchJob?: DispatchJobView | null;
  /**
   * 停止・追加指示・セッション終了の操作欄を出さない（#3991）。Issue詳細ではこれらを
   * 「セッション詳細」のモーダルへ一本化したため、カード側では重複させない。
   */
  hideControls?: boolean;
  /** セッション詳細の中に足す操作（「別のAIで続ける」。#6031） */
  detailActions?: React.ReactNode;
}) {
  const summary = summarizeIssueSession(session);
  // 自動終了までの残り時間（#1817）。**猶予待ちのセッションでだけ返る。**
  // 画面の更新（`use-dispatch-state`のポーリング）のたびに計算し直す
  const reapNotice = describeSessionReap(session);
  // いま何をしているか（#2705）。走っていて、かつ申告があるときだけ返る。
  // 経過時間は残り時間と同じくポーリングのたびに計算し直す
  const stepNotice = describeSessionStep(session);
  // 何の許可を待っているか（#2971）。承認ダイアログで止まっているときだけ返る
  const permissionNotice = describeSessionPermission(session);
  const [confirmingKill, setConfirmingKill] = useState(false);
  // 停止の失敗は押した場所に出す（`dispatch.error`は起動ボタンの下に出るため、そちらへ流さない）
  const [controlError, setControlError] = useState<string | null>(null);
  // 追加指示（#1012）。入力欄は押されるまで畳んでおく（常時出すと、停止・終了より
  // 使う機会の少ないものが場所を取る）
  const [instructionOpen, setInstructionOpen] = useState(false);
  const [instruction, setInstruction] = useState("");
  /**
   * 操作の開閉（#1676）。**`null`は「まだ人が触っていない」**で、そのあいだは未処理の
   * 制御ジョブがあるかどうかに従う（押した直後に自分の操作が畳まれて見えなくなるのを防ぐ）。
   * 一度押されたらその指示に従う（自動で開き直さない）。
   */
  const [controlsOpen, setControlsOpen] = useState<boolean | null>(null);
  const controlsId = useId();
  const [copiedAttach, setCopiedAttach] = useState(false);
  const [copiedCodexResume, setCopiedCodexResume] = useState(false);

  const host = dispatch.hosts.find((candidate) => candidate.name === session.host) ?? null;
  const controlJob = findSessionControlJobForIssue(
    dispatch.jobs,
    session.repositoryFullName,
    session.issueNumber,
  );
  const hasActiveControlJob = controlJob !== null && isActiveDispatchJobStatus(controlJob.status);
  const interruptRejection = resolveSessionControlRejection({
    host,
    session,
    kind: "INTERRUPT",
    hasActiveControlJob,
  });
  const killRejection = resolveSessionControlRejection({
    host,
    session,
    kind: "KILL",
    hasActiveControlJob,
  });
  const instructionRejection = resolveSessionControlRejection({
    host,
    session,
    kind: "INSTRUCTION",
    hasActiveControlJob,
  });
  // Codexで動いているセッションか（#2519）。**pollerが申告したときだけ分かる**（`null`は
  // Claude Codeか、申告しない古いpoller）。追加指示の届き方の説明がここで変わる——Codexは
  // `codex queue`で積むので、承認プロンプト・選択フォームの表示中かどうかに左右されない
  const isCodexSession = session.codexThreadKnown !== null;
  const sessionOpenTarget = buildSessionOpenTarget(session);
  const codexResumeCommand =
    sessionOpenTarget?.kind === "codex"
      ? buildCodexResumeCommand(sessionOpenTarget.threadId)
      : null;
  // 送れる本文かどうかは受け口（`POST /api/dispatch`）と同じ関数で判定する。
  // 画面だけ緩いと、押せたのに400で弾かれる
  const instructionBody = parseSessionInstruction(instruction);
  /**
   * CodexのRemote Control相当（#2537）。**Codexのセッションでは`remoteControlUrl`が
   * 空になる**——Claude Codeは`--remote-control`がURLを出すのに対し、Codexが出すのは
   * 10分で切れるペアリングコードだけで、セッションの報告には載らない（#2524）。そのため
   * ここが空欄になり、入力待ちのときに画面から答える出口が1つも無いように見えていた。
   *
   * **出すのは走っているCodexのセッションだけ。** 終わったセッションはCodexのデーモンにも
   * 載っておらず、繋いでも見る相手がいない。
   *
   * **押せないホストでもボタンごと消さない**（ホストのカードとはここが違う）。あちらは
   * Codexと関係の無いホストにも並ぶため申告のあるホストにだけ出すが、ここは既にCodexで
   * 動いていると分かっている行で、押せない理由（standalone installのCodexが要る）を
   * 出さずに消すと「Codexだけ対応していない」としか読めない（#1332の「停止」と同じ扱い）。
   */
  const showCodexPairing =
    isCodexSession && session.state === "ALIVE" && host !== null;
  // 消えたセッションには操作する相手がいない。`EXITED`/`FAILED`（ペインが残っている）は
  // 「閉じる」で片付けられるため、そちらは出したままにする
  const canControl = session.state !== "GONE";
  const showInterrupt = canControl && session.state === "ALIVE";
  // 追加指示は生きているセッションにしか送る相手がいない。**対応していないホストでも
  // ボタンは出したまま無効にし、理由を下に出す**（#1332の「停止」と同じ扱い。導線ごと
  // 消すと、なぜ送れないのかが画面から分からなくなる）
  const showInstruction = canControl && session.state === "ALIVE";
  // 出口の行（アプリで開く・開発環境を開く）が出ているか。操作との間の線に使う
  const hasExitRow = Boolean(sessionOpenTarget || summary.previewUrl);
  // 状態の行に添える時刻（#6031）。走っていて報告が届いている間はnull
  const timeNotice = describeSessionTime(session);
  // 「アプリで答える」がONのときだけ、パネルが出ない理由をカードに残す（切り替えは詳細の中）
  const showAnswerInAppNote =
    session.answerInApp && session.state === "ALIVE" && !isCodexSession;
  // 起動できたセッションの中身を見る唯一の手掛かり（#1468）。畳んだ行のピルはセッションの
  // 状態を表すものに変わったため、コピーは展開側の明示的なボタンにする
  const attachCommand =
    session.state === "ALIVE" ? `tmux attach -t ${session.tmuxSessionName}` : null;
  // 畳む相手が1つも無ければトグルも出さない（消えたセッションには操作する相手がいない）
  const hasControls = !hideControls && (canControl || attachCommand !== null);
  const controlsExpanded = controlsOpen ?? hasActiveControlJob;

  async function handleCopyAttachCommand() {
    if (!attachCommand) return;
    try {
      await navigator.clipboard.writeText(attachCommand);
    } catch {
      // コピーできていないのに成功表示を出さない（`dispatch-job-status.tsx`と同じ扱い）
      return;
    }
    setCopiedAttach(true);
    window.setTimeout(() => setCopiedAttach(false), 1500);
  }

  async function handleCopyCodexResumeCommand() {
    if (!codexResumeCommand) return;
    try {
      await navigator.clipboard.writeText(codexResumeCommand);
    } catch {
      return;
    }
    setCopiedCodexResume(true);
    window.setTimeout(() => setCopiedCodexResume(false), 1500);
  }

  async function send(kind: "interrupt" | "kill" | "instruction", body?: string) {
    setControlError(null);
    const result = await dispatch.sendSessionControl({
      repositoryFullName: session.repositoryFullName,
      issueNumber: session.issueNumber,
      hostName: session.host,
      kind,
      instruction: body,
    });
    if (!result.ok) {
      setControlError(result.message);
      return;
    }
    // 積めたときだけ入力欄を空にして畳む。失敗時に消すと、書き直すのに打ち直しになる
    if (kind === "instruction") {
      setInstruction("");
      setInstructionOpen(false);
    }
  }

  return (
    <div className="flex w-full flex-col gap-1">
      {/* 状態の1行（#6031）。押すとセッション詳細が開く。起動ジョブの行はここへ畳んでいる（#1676）。
          モデル・「アプリで答える」は詳細の中に置く */}
      <div className="flex w-full items-center gap-2">
        <SessionDetail session={session} dispatch={dispatch} extraActions={detailActions}>
          <span className={cn("flex min-w-0 items-center gap-2", TONE_CLASS[summary.tone])}>
            <ToneIcon tone={summary.tone} />
            <span className="flex min-w-0 flex-wrap items-baseline gap-x-2.5">
              <span className="text-sm font-semibold">{compactIssueSessionLabel(session)}</span>
              {/* いま何をしているか（#2705） */}
              {stepNotice && (
                <span className="text-xs text-muted-foreground">
                  {stepNotice.label}
                  {stepNotice.since && <span className="ml-1 tabular-nums">{stepNotice.since}</span>}
                </span>
              )}
              {timeNotice && <span className="text-xs text-muted-foreground">{timeNotice}</span>}
              {/* 自動終了までの残り時間（#1817）。配色は入力待ちと同じ琥珀色で、押す操作は無い */}
              {reapNotice && (
                <span
                  className={cn(
                    "inline-flex items-center gap-1 text-xs tabular-nums",
                    TONE_CLASS.waiting,
                    reapNotice.imminent && "font-medium",
                  )}
                >
                  <TimerReset className="size-3.5" />
                  {reapNotice.label}
                </span>
              )}
            </span>
          </span>
        </SessionDetail>
        {hasControls && (
          <Button
            variant="ghost"
            size="sm"
            aria-expanded={controlsExpanded}
            aria-controls={controlsId}
            onClick={() => setControlsOpen(!controlsExpanded)}
          >
            操作
            <ChevronDown className={cn("transition-transform", controlsExpanded && "rotate-180")} />
          </Button>
        )}
      </div>
      {/* 理由・案内はホバーではなく本文として出す（主な用途が外出先のスマホでホバーが無い）。
          **畳まない。** 「`tmux attach -t …`で答えてください」のように、次にやることそのもの */}
      {summary.detail && (
        <p className="w-full break-words text-xs text-muted-foreground">{summary.detail}</p>
      )}
      {/* 何の許可を待っているか（#2971）。**畳まない。** 開いた先で許可してよいかを決める材料で、
          Claude Codeアプリを開く前にここで読めるようにする。対象はリンクにしない（表示専用） */}
      {permissionNotice && (
        <dl
          className={cn(
            "grid w-full grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5 rounded-md bg-amber-500/15 px-2.5 py-1.5 text-xs",
            TONE_CLASS.waiting,
          )}
        >
          <dt className="font-medium">ツール</dt>
          <dd className="break-words text-foreground">{permissionNotice.toolLabel}</dd>
          {permissionNotice.target && (
            <>
              <dt className="font-medium">対象</dt>
              <dd className="break-all font-mono text-foreground">{permissionNotice.target}</dd>
            </>
          )}
        </dl>
      )}
      {/* なぜ終わるのか・畳まれた後どうなるか（#1817）。**畳まない。** 理由の無い終了予告は
          「勝手に消される」としか読めず、続けたい場合に何をすればよいかも分からない */}
      {reapNotice && (
        <p className="w-full break-words text-xs text-muted-foreground">{reapNotice.detail}</p>
      )}
      {showAnswerInAppNote && (
        <p className="w-full break-words text-xs text-blue-600 dark:text-blue-400">
          質問・計画の承認はアプリで受け取ります（詳細で変更）
        </p>
      )}
      {/* 出口は畳まない（#1676）。入力待ちのときRemote Controlが唯一の答える手段で、
          畳むと画面から`00.check-user`を外せなくなる */}
      {hasExitRow && (
        <div className={cn("flex w-full flex-wrap gap-2 pt-1", ALIGN_CLASS[align].justify)}>
          {sessionOpenTarget && (
            <Button variant="outline" size="sm" className="flex-1 md:flex-none" asChild>
              <a href={sessionOpenTarget.url} target="_blank" rel="noreferrer">
                セッションを開く
                <ExternalLink />
              </a>
            </Button>
          )}
          {sessionOpenTarget?.kind === "codex" && codexResumeCommand && (
            <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
              <span>{formatDispatchHostName(sessionOpenTarget.host)}上のCodexセッションです。</span>
              <Button variant="ghost" size="sm" onClick={() => void handleCopyCodexResumeCommand()}>
                <Copy />
                {copiedCodexResume ? "コピーしました" : "再開コマンドをコピー"}
              </Button>
            </div>
          )}
          {/* tailnet内からしか開けない（#1265）。スマホがtailnetにいれば押せる */}
          {summary.previewUrl && (
            <Button variant="outline" size="sm" className="flex-1 md:flex-none" asChild>
              <a href={summary.previewUrl} target="_blank" rel="noreferrer">
                <Monitor />
                開発環境を開く
              </a>
            </Button>
          )}
        </div>
      )}
      {/* CodexのRemote Control相当（#2537）。**出口は畳まない**——入力待ちのCodexの
          セッションでは、これが画面から答えるための唯一の出口になる */}
      {showCodexPairing && host && (
        <CodexPairingControl
          host={host}
          job={selectHostCodexPairingJob(dispatch.jobs, session.host)}
          onRequestCodexPairing={dispatch.requestCodexPairing}
          context="issue"
          align={align}
        />
      )}
      {hasControls && controlsExpanded && (
        <div
          id={controlsId}
          className={cn(
            "flex w-full flex-col gap-1",
            ALIGN_CLASS[align].items,
            // 出口（アプリで開く等）と操作を線で分ける（#3108）。出口の行が無いときは
            // すぐ上が状態の行なので、線は引かない
            hasExitRow && "mt-1 border-t pt-2.5",
          )}
        >
          {/* 停止・追加指示・セッション終了は1行に収める（#3108）。**折り返さない**——スマホ幅
              （393px）でも3つ並ぶよう、狭い幅ではボタンの余白を詰めて幅いっぱいに割り振る */}
          <div
            className={cn(
              "flex w-full flex-nowrap gap-2",
              ALIGN_CLASS[align].justify,
            )}
          >
            {showInterrupt && (
              <Button
                variant="outline"
                size="sm"
                className={CONTROL_BUTTON_CLASS}
                disabled={interruptRejection !== null || dispatch.isSubmitting}
                onClick={() => void send("interrupt")}
              >
                <Square />
                {SESSION_CONTROL_LABELS.INTERRUPT.action}
              </Button>
            )}
            {/* 追加指示（#1012）。生きているセッションにしか送る相手がいない */}
            {showInstruction && (
              <Button
                variant="outline"
                size="sm"
                className={CONTROL_BUTTON_CLASS}
                disabled={instructionRejection !== null || dispatch.isSubmitting}
                onClick={() => setInstructionOpen((open) => !open)}
              >
                <MessageSquarePlus />
                {SESSION_CONTROL_LABELS.INSTRUCTION.action}
              </Button>
            )}
            {canControl && (
              <Button
                variant="outline"
                size="sm"
                className={CONTROL_BUTTON_CLASS}
                disabled={killRejection !== null || dispatch.isSubmitting}
                onClick={() => setConfirmingKill(true)}
              >
                <OctagonX />
                {SESSION_CONTROL_LABELS.KILL.action}
              </Button>
            )}
          </div>
          {/* 本文を書く場所。**押した人が書いた1行だけを送る**（実行体が組み立てる経路は無い） */}
          {showInstruction && instructionOpen && (
            <div className="flex w-full flex-col gap-1.5">
              <div className="flex w-full gap-2">
                <Input
                  value={instruction}
                  onChange={(event) => setInstruction(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
                    event.preventDefault();
                    if (!instructionBody || instructionRejection !== null) return;
                    void send("instruction", instructionBody);
                  }}
                  maxLength={SESSION_INSTRUCTION_MAX_LENGTH}
                  placeholder="セッションへ送る指示（1行）"
                  aria-label="追加指示の本文"
                  disabled={dispatch.isSubmitting}
                />
                <Button
                  size="sm"
                  disabled={
                    instructionBody === null ||
                    instructionRejection !== null ||
                    dispatch.isSubmitting
                  }
                  onClick={() => {
                    if (!instructionBody) return;
                    void send("instruction", instructionBody);
                  }}
                >
                  <SendHorizonal />
                  送信
                </Button>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {SESSION_INSTRUCTION_PRESETS.map((preset) => (
                  <Button
                    key={preset}
                    variant="ghost"
                    size="sm"
                    className="h-auto px-2 py-1 text-xs"
                    disabled={dispatch.isSubmitting}
                    // **差し込むだけで送らない。** 押した勢いでそのまま届くと、書き直す機会が無い
                    onClick={() => setInstruction(preset)}
                  >
                    {preset}
                  </Button>
                ))}
              </div>
              <p className="w-full break-words text-left text-xs text-muted-foreground">
                改行は送れません（{SESSION_INSTRUCTION_MAX_LENGTH}
                文字まで）。長い指示はIssueにコメントし、ここには「コメントを読んでから続けて」と送ってください。
                届くまで最大1分ほどかかり、
                {isCodexSession
                  ? "いま走っているターンは止まらず、次のターンの頭に届きます。"
                  : "承認プロンプトや選択フォームが出ている間は送らずに見送ります。"}
              </p>
            </div>
          )}
          {/* 押せない理由は押す前に出す。未処理の操作がある場合は、下のジョブの状態表示が
              同じことを言うので出さない（`killRejection`と同じ扱い） */}
          {showInstruction &&
            instructionRejection !== null &&
            instructionRejection !== "already_queued" &&
            instructionRejection !== killRejection && (
              <p
                className={cn(
                  "w-full break-words text-xs text-muted-foreground",
                  ALIGN_CLASS[align].text,
                )}
              >
                {describeSessionControlRejection(instructionRejection, {
                  hostName: session.host,
                  kind: "INSTRUCTION",
                })}
              </p>
            )}
          {/* 押せない理由は押す前に出す（#1180の「選べない理由は押す前に出す」と同じ立場）。
              未処理の操作がある場合は、下のジョブの状態表示が同じことを言うので出さない */}
          {canControl && killRejection !== null && killRejection !== "already_queued" && (
            <p
              className={cn(
                "w-full break-words text-xs text-muted-foreground",
                ALIGN_CLASS[align].text,
              )}
            >
              {describeSessionControlRejection(killRejection, {
                hostName: session.host,
                kind: "KILL",
              })}
            </p>
          )}
          {/* 起動ジョブの行から畳んできたもの（#1676）。時刻は相対表現ではなく具体的な日時で出す
              （#1468。「3時間前」では手元のtmuxで動いているセッションと突き合わせられない） */}
          {(launchJob || attachCommand) && (
            <div
              className={cn(
                "flex w-full flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground",
                ALIGN_CLASS[align].justify,
              )}
            >
              {launchJob && (
                <span title={formatDateTimeFull(launchJob.finishedAt ?? launchJob.createdAt)}>
                  {formatDateTime(launchJob.finishedAt ?? launchJob.createdAt)}に起動
                </span>
              )}
              {attachCommand && (
                <Button variant="outline" size="sm" onClick={() => void handleCopyAttachCommand()}>
                  {copiedAttach ? <Check /> : <Copy />}
                  {copiedAttach ? "コピーしました" : "tmuxのコマンドをコピー"}
                </Button>
              )}
            </div>
          )}
        </div>
      )}
      {/* 押した操作がどこまで進んだか。pull型なので届くまで最大1分ほど何も起きない。
          **畳まない**（#1676）。届くまで最大1分あり、送り直してよいかの判断がここにしかない */}
      {controlJob && (
        <p
          className={cn(
            "w-full break-words text-xs",
            ALIGN_CLASS[align].text,
            describeDispatchJobStatus(controlJob.status, controlJob.kind).tone === "error"
              ? "text-destructive"
              : "text-muted-foreground",
          )}
        >
          {describeDispatchJobStatus(controlJob.status, controlJob.kind).label}
          {/* 何を送った（送ろうとしている）のかを出す（#1012）。届くまで間があるため、
              これが無いと送り直してよいのか判断できない */}
          {controlJob.instruction && `「${controlJob.instruction}」`}
          {isActiveDispatchJobStatus(controlJob.status) && "（反映まで最大1分ほどかかります）"}
        </p>
      )}
      {/* poller側が返した理由（#1012）。追加指示の見送りは「なぜ送らなかったか」がここにしか
          残らない（承認プロンプト表示中・作業中・入力欄に打ちかけがある、など）。
          終わったジョブにだけ出す（送信中に前回の理由が残っていると読み違える） */}
      {controlJob?.message && !isActiveDispatchJobStatus(controlJob.status) && (
        <p
          className={cn(
            "w-full break-words text-xs text-muted-foreground",
            ALIGN_CLASS[align].text,
          )}
        >
          {controlJob.message}
        </p>
      )}
      {controlError && (
        <p
          className={cn(
            "w-full break-words text-xs text-destructive",
            ALIGN_CLASS[align].text,
          )}
        >
          {controlError}
        </p>
      )}

      <SessionCloseDialog
        session={session}
        open={confirmingKill}
        onOpenChange={setConfirmingKill}
        submitting={dispatch.isSubmitting}
        onConfirm={() => send("kill")}
      />
    </div>
  );
}
