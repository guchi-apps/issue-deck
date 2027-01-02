"use client";

import { useState, type ReactNode } from "react";
import { ChevronDown, ChevronRight, CircleCheckBig, History, Rocket, Loader2, UserRound } from "lucide-react";

import { CiWorkflowProgress } from "@/components/dashboard/ci-workflow-progress";
import { GithubReferenceLink } from "@/components/dashboard/github-reference-link";
import { ATTENTION_ICONS, ATTENTION_TONE_CLASS } from "@/components/dashboard/issue-attention-line";
import { PublishQuestionForm } from "@/components/dashboard/publish-question-form";
import { ReferenceText } from "@/components/dashboard/publish/publish-reference-text";
import { PublishConfirmDialog } from "@/components/dashboard/publish/publish-confirm-dialog";
import {
  PUBLISH_REVIEW_AI_SETTING,
  PublishReviewAiSelect,
  publishReviewModelOption,
} from "@/components/dashboard/publish/publish-review-ai-select";
import {
  CheckChips,
  JourneyMoreActions,
  NowBox,
  segmentClass,
  StepBar,
  TONE_CLASS,
  ToneIcon,
} from "@/components/dashboard/release-step-parts";
import { useRememberedDetails, useRememberedState } from "@/components/dashboard/screen-memory";
import { Button } from "@/components/ui/button";
import type { PublishFlow } from "@/hooks/use-publish-flow";
import { usePullRequestChecks } from "@/hooks/use-pull-request-checks";
import { formatMonthDayTime } from "@/lib/format-date-time";
import { formatTimeOfDay } from "@/lib/format-date-time";
import type { AutoPublishResult } from "@/lib/publish-flow/auto-start";
import type { PublishIntent } from "@/lib/publish-flow/publish-intent";
import type { PublishPendingChange } from "@/lib/publish-flow/pending";
import { buildPublishJourney, type PublishJourney } from "@/lib/publish-flow/journey";
import type { PublishTaskState, PublishTaskTone } from "@/lib/publish-flow/task-state";
import { PUBLISH_BUMP_LABELS, PUBLISH_CHECK_LABELS, PUBLISH_MAC_LABEL, type PublicationView } from "@/lib/publish-flow/types";
import { MAC_STATE_DISPLAY } from "@/lib/release-mac-display";
import { JOURNEY_STATE_TEXT } from "@/lib/release-step-state";
import { cn } from "@/lib/utils";

/** 利用者から見た公開の状態（#5712の4つ＋公開前） */
export type PublishScreenState = "idle" | "running" | "your_turn" | "done";

export const PUBLISH_STATE_LABEL: Record<PublishScreenState, string> = {
  idle: "公開前",
  running: "進行中",
  your_turn: "あなたの番",
  done: "完了",
};

/**
 * 一覧の行・画面の見出しに出す状態。進行中・あなたの番はその公開、そうでなければ
 * 未公開の変更が残っていれば「公開前」、無くて前回が完了なら「完了」
 */
export function publishScreenState(
  publication: PublicationView | null,
  pendingCount: number,
): PublishScreenState {
  if (publication?.status === "running") return "running";
  if (publication?.status === "your_turn") return "your_turn";
  if (publication?.status === "done" && pendingCount === 0) return "done";
  return "idle";
}

export function PublishStatePill({ state, className }: { state: PublishScreenState; className?: string }) {
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center rounded-full border px-2 py-0.5 text-[11px] whitespace-nowrap",
        state === "idle" && "text-muted-foreground",
        state === "running" && "border-purple-500/50 text-purple-700 dark:text-purple-300",
        state === "your_turn" &&
          "border-amber-500/60 bg-amber-500/10 font-semibold text-amber-700 dark:text-amber-400",
        state === "done" && "border-transparent bg-green-500/10 text-green-700 dark:text-green-400",
        className,
      )}
    >
      {PUBLISH_STATE_LABEL[state]}
    </span>
  );
}

/**
 * 一覧の畳んだ行の2行目に出す、動いている公開の進捗（#5892）。
 *
 * 状態ピルを1行目に置くとスマホ幅でリポジトリ名が削られていたため、名前の行から外し、
 * 工程の区切りバー・いまの工程・n/全工程と一緒にここへ出す。公開が動いていないときは出さない
 */
export function PublishProgressInline({ publication }: { publication: PublicationView }) {
  if (publication.status !== "running" && publication.status !== "your_turn") return null;
  const state = publishScreenState(publication, 0);
  const journey = buildPublishJourney(publication);
  const done = journey.steps.filter((step) => step.state === "done").length;
  const total = journey.steps.length;
  const { headline } = journey;
  return (
    <span
      role="img"
      aria-label={`公開 ${PUBLISH_STATE_LABEL[state]} ${done}/${total}${headline ? `：${headline.label}` : ""}`}
      className="flex min-w-0 max-w-full flex-wrap items-center gap-x-2 gap-y-1 text-xs"
      data-testid="publish-progress-inline"
    >
      <PublishStatePill state={state} />
      <span
        className="grid w-28 shrink-0 gap-[3px] sm:w-[168px]"
        style={{ gridTemplateColumns: `repeat(${total}, minmax(0, 1fr))` }}
        aria-hidden="true"
      >
        {journey.steps.map((step) => (
          <span key={step.key} className={cn("h-1.5 rounded-sm", segmentClass(step.state, step.attention))} title={step.label} />
        ))}
      </span>
      {headline && (
        <span className={cn("inline-flex min-w-0 max-w-full items-center gap-1", TONE_CLASS[headline.tone])}>
          <ToneIcon tone={headline.tone} attention={journey.attention} />
          <span className="truncate">{headline.label}</span>
        </span>
      )}
      <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">
        {done}/{total}
      </span>
    </span>
  );
}

const CHECK_STATE_LABEL ={ passed: "合格", waiting: "実行中", failed: "失敗" } as const;

/** 画面が直近の出来事として受け取る上限（`loadPublishFlowView`の`take`と対） */
const EVENT_LIMIT = 20;

/**
 * 調査用の記録。進行中の点検結果は工程の下に出すので、ここには終わった公開のぶんだけ出す。
 * スマホで押しやすいよう、枠全体を開閉の行にし、閉じていても件数と最新の出来事が見える（#5904）
 */
function Details({ publication, repositoryFullName }: { publication: PublicationView; repositoryFullName: string }) {
  const remembered = useRememberedDetails(`publish-history:${publication.id}`);
  const active = publication.status === "running" || publication.status === "your_turn";
  const checks = active && !publication.merged ? [] : publication.checks;
  const { events } = publication;
  if (events.length === 0 && checks.length === 0) return null;
  const latest = events[0];
  return (
    <details {...remembered} className="group min-w-0 overflow-hidden rounded-md border" data-testid="publish-history">
      <summary className="flex min-h-14 cursor-pointer list-none items-center gap-2.5 bg-muted/40 px-3 py-2 select-none hover:bg-muted [&::-webkit-details-marker]:hidden">
        <span className="flex size-8 shrink-0 items-center justify-center rounded-md border bg-background">
          <History className="size-4 text-muted-foreground" aria-hidden />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-[13px] font-semibold">
            {checks.length > 0 ? "点検結果と" : ""}出来事の履歴
            {events.length > 0 && `（${events.length >= EVENT_LIMIT ? "直近" : ""}${events.length}件）`}
          </span>
          {latest && (
            <span className="block truncate text-[11px] text-muted-foreground">
              最新: {formatMonthDayTime(latest.createdAt)} {latest.message}
            </span>
          )}
        </span>
        <ChevronDown
          className="size-5 shrink-0 text-muted-foreground transition-transform group-open:rotate-180 motion-reduce:transition-none"
          aria-hidden
        />
      </summary>
      <div className="flex flex-col gap-2.5 border-t px-3 py-2.5">
        {checks.length > 0 && (
          <ul className="flex flex-wrap gap-x-3 gap-y-1 text-muted-foreground" aria-label="点検結果">
            {checks.map((c) => (
              <li key={c.kind}>
                {PUBLISH_CHECK_LABELS[c.kind]}: {CHECK_STATE_LABEL[c.state]}
              </li>
            ))}
            {publication.mac && (
              <li>
                {PUBLISH_MAC_LABEL}: {MAC_STATE_DISPLAY[publication.mac.state].state}
              </li>
            )}
          </ul>
        )}
        {events.length > 0 && (
          <ol className="ml-1 flex flex-col" aria-label="出来事">
            {events.map((event, index) => (
              <li key={index} className="relative border-l-2 pb-2.5 pl-3.5 break-words last:border-l-transparent last:pb-0">
                <span className="absolute top-1 -left-[5px] size-2 rounded-full bg-muted-foreground/60" aria-hidden />
                <time dateTime={event.createdAt} className="block text-[11px] tabular-nums text-muted-foreground">
                  {formatMonthDayTime(event.createdAt)}
                </time>
                <ReferenceText text={event.message} repositoryFullName={repositoryFullName} />
              </li>
            ))}
          </ol>
        )}
      </div>
    </details>
  );
}

/** 公開画面のPR一覧の1行。押すとPR詳細を重ねて開き、公開画面は移動しない（#6120） */
export function PullRequestRow({
  repositoryFullName,
  number,
  title,
  dropped = false,
  intent = null,
}: {
  repositoryFullName: string;
  number: number;
  title: string;
  /** 公開から外したPRか */
  dropped?: boolean;
  /** 自動公開の判定による公開の扱い（#6252）。判定が無ければnull */
  intent?: PublishIntent | null;
}) {
  return (
    <li className="min-w-0">
      <GithubReferenceLink
        href={`https://github.com/${repositoryFullName}/pull/${number}`}
        reference={{ repositoryFullName, number, kind: "pull" }}
        overlay
        className="flex min-h-11 min-w-0 items-center gap-2 px-3 py-1.5 hover:bg-muted/60"
      >
        <span className="shrink-0 tabular-nums text-muted-foreground">#{number}</span>
        <span className={cn("min-w-0 flex-1 break-words", dropped && "text-muted-foreground line-through")}>{title}</span>
        {dropped && (
          <span className="shrink-0 rounded-full border px-1.5 text-[10px] text-muted-foreground">公開から除外</span>
        )}
        {intent && <PublishIntentBadge intent={intent} />}
        <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      </GithubReferenceLink>
    </li>
  );
}

/** 最初に並べるPRの数。超えるぶんは「残りN件も表示」で出す */
const PULL_LIST_LIMIT = 5;

/**
 * この公開で本番へ出るPR（#5904）。公開の開始時点で固定した対象（`contents`）を出すので、後から
 * developへ入ったPRは含まない。対象がまだ無い間と修正だけの公開では何も出さない
 */
function PublishPullRequests({
  publication,
  repositoryFullName,
  titleOf,
}: {
  publication: PublicationView;
  repositoryFullName: string;
  titleOf: (number: number) => string | null;
}) {
  const [expanded, setExpanded] = useRememberedState(`publish-pulls:${publication.id}`, false);
  const system = new Set(publication.systemPullRequests);
  const numbers = publication.contents.pullRequests.filter((n) => !system.has(n)).sort((a, b) => b - a);
  if (numbers.length === 0) return null;
  const dropped = new Set(publication.droppedPullRequests);
  const shown = expanded ? numbers : numbers.slice(0, PULL_LIST_LIMIT);
  return (
    <div className="min-w-0 overflow-hidden rounded-md border" data-testid="publish-pull-requests">
      <p className="flex items-center justify-between gap-2 border-b bg-muted/40 px-3 py-2 font-semibold">
        <span>公開するPR</span>
        <span className="text-[11px] font-normal tabular-nums text-muted-foreground">
          {numbers.filter((n) => !dropped.has(n)).length}件
        </span>
      </p>
      <ul aria-label="公開するPR" className="flex flex-col divide-y">
        {shown.map((number) => (
          <PullRequestRow
            key={number}
            repositoryFullName={repositoryFullName}
            number={number}
            title={titleOf(number) ?? ""}
            dropped={dropped.has(number)}
          />
        ))}
      </ul>
      {shown.length < numbers.length && (
        <button
          type="button"
          className="min-h-11 w-full cursor-pointer border-t font-semibold text-primary hover:bg-muted/60"
          onClick={() => setExpanded(true)}
        >
          残り{numbers.length - shown.length}件も表示
        </button>
      )}
    </div>
  );
}

/** 点検のチップ。押すとその場に内訳を開く（#6537）。CIだけがGitHub Actionsなので、ほかは状態と説明文 */
function PublishChecks({
  publication,
  checks,
  repositoryFullName,
}: {
  publication: PublicationView;
  checks: PublishJourney["checks"];
  repositoryFullName: string;
}) {
  const [openKey, setOpenKey] = useState<string | null>(null);
  const open = checks.find((check) => check.key === openKey) ?? null;
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <CheckChips
        heading="点検"
        checks={checks}
        testId="publish-checks"
        openKey={openKey}
        onToggle={(key) => setOpenKey(key === openKey ? null : key)}
      />
      {open && (
        <div role="group" aria-label={`${open.label}の詳細`} className="flex min-w-0 flex-col gap-1.5">
          <p className="break-words text-muted-foreground">
            <span className="font-semibold text-foreground">{open.label}</span>：{JOURNEY_STATE_TEXT[open.state]}
            {open.title && (
              <span className="block whitespace-pre-wrap">
                <ReferenceText text={open.title} repositoryFullName={repositoryFullName} />
              </span>
            )}
          </p>
          {open.key === "ci" && publication.pullRequestNumber !== null && (
            <PublishCiBreakdown
              repositoryFullName={repositoryFullName}
              pullRequestNumber={publication.pullRequestNumber}
              // `advance.ts`が版タグ検査を外すのは点検の間だけ。版上げ後の最終確認では外さない
              beforeVersionBump={publication.step !== "final" && publication.step !== "release"}
            />
          )}
        </div>
      )}
    </div>
  );
}

function PublishCiBreakdown({
  repositoryFullName,
  pullRequestNumber,
  beforeVersionBump,
}: {
  repositoryFullName: string;
  pullRequestNumber: number;
  beforeVersionBump: boolean;
}) {
  const { checks, error } = usePullRequestChecks(repositoryFullName, pullRequestNumber);
  if (checks === null) {
    return <p className="text-muted-foreground">{error ?? "CIの内訳を取得しています…"}</p>;
  }
  if (checks.length === 0) {
    return (
      <p className="text-muted-foreground">
        内訳を作れるチェックがありません。
        <ReferenceText text={`PR #${pullRequestNumber}`} repositoryFullName={repositoryFullName} />
        で確認してください。
      </p>
    );
  }
  return (
    <>
      {error && <p className="text-destructive">{error}</p>}
      <CiWorkflowProgress
        repositoryFullName={repositoryFullName}
        checks={checks}
        beforeVersionBump={beforeVersionBump}
      />
    </>
  );
}

/** 進行中・あなたの番 */
export function ActivePublication({
  publication,
  flow,
  repositoryFullName,
  titleOf,
  iosStatus,
}: {
  publication: PublicationView;
  flow: PublishFlow;
  repositoryFullName: string;
  titleOf: (number: number) => string | null;
  iosStatus?: ReactNode;
}) {
  const journey = buildPublishJourney(publication);
  const confirmable = publication.status === "your_turn" && publication.needsConfirm;
  const confirm = confirmable ? (
    <Button size="sm" disabled={flow.busy} onClick={() => void flow.run("confirm")}>
      確認して公開を続ける
    </Button>
  ) : null;
  const more = (
    <JourneyMoreActions count={publication.merged ? 0 : 1}>
      <Button
        variant="outline"
        size="sm"
        className="text-destructive"
        disabled={flow.busy}
        onClick={() => {
          if (
            window.confirm(
              "この公開を中止しますか？PRを閉じてリリースブランチを削除します。本番へは反映しません。入れた修正はdevelopへのPRとして残します。",
            )
          )
            void flow.run("cancel");
        }}
      >
        中止
      </Button>
      <span className="text-muted-foreground">中止しても、入れた修正はdevelopへのPRとして残ります</span>
    </JourneyMoreActions>
  );
  return (
    <>
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1 text-muted-foreground">
        {publication.version && <span className="font-semibold text-foreground">v{publication.version}</span>}
        <span>
          {publication.branch}
          {publication.pullRequestNumber !== null && (
            <>
              （
              <GithubReferenceLink
                href={`https://github.com/${repositoryFullName}/pull/${publication.pullRequestNumber}`}
                reference={{ repositoryFullName, number: publication.pullRequestNumber, kind: "pull" }}
                overlay
                className="text-primary underline underline-offset-2"
              >
                PR #{publication.pullRequestNumber}
              </GithubReferenceLink>
              ）
            </>
          )}
        </span>
        {publication.bumpKind && <span>版: {PUBLISH_BUMP_LABELS[publication.bumpKind]}</span>}
        {publication.kind === "hotfix" && (
          <span className="rounded-full border border-amber-500/50 px-1.5 text-amber-700 dark:text-amber-400">修正だけの公開</span>
        )}
      </div>
      <StepBar steps={journey.steps} ariaLabel="公開の工程" testId="publish-steps" />
      {journey.checks.length > 0 && (
        <PublishChecks publication={publication} checks={journey.checks} repositoryFullName={repositoryFullName} />
      )}
      <NowBox
        testId="publish-now"
        headline={journey.headline}
        note={journey.note}
        noteRole={publication.status === "your_turn" ? "alert" : undefined}
        owner={journey.owner}
        attention={journey.attention}
        next={journey.next}
        link={
          publication.pullRequestNumber === null
            ? undefined
            : {
                href: `https://github.com/${repositoryFullName}/pull/${publication.pullRequestNumber}`,
                reference: { repositoryFullName, number: publication.pullRequestNumber, kind: "pull" },
                label: `本番PR #${publication.pullRequestNumber}の詳細を開く`,
              }
        }
        actions={
          (confirm || !publication.merged) && (
            <>
              {confirm}
              {more}
            </>
          )
        }
      />
      {/* 手作業をAIが進めている間は聞くことが無い（#6838） */}
      {publication.question && !(publication.question.kind === "manual" && publication.status === "running") && (
        <PublishQuestionForm
          key={publication.question.id}
          question={publication.question}
          flow={flow}
          repositoryFullName={repositoryFullName}
        />
      )}
      {(publication.fix.rounds > 0 || publication.fix.costUsd > 0) && (
        <p className="text-muted-foreground">
          <span className="mr-3">自動修正 {publication.fix.rounds}/{publication.fix.maxRounds}回</span>
          <span>費用 ${publication.fix.costUsd.toFixed(2)}（上限 ${publication.fix.costLimitUsd}）</span>
        </p>
      )}
      {publication.tasks.length > 0 && <Tasks publication={publication} repositoryFullName={repositoryFullName} />}
      {iosStatus}
      <PublishPullRequests
        key={publication.id}
        publication={publication}
        repositoryFullName={repositoryFullName}
        titleOf={titleOf}
      />
    </>
  );
}

const TASK_TONE_CLASS: Record<PublishTaskTone, string> = {
  ...ATTENTION_TONE_CLASS,
  done: "bg-green-500/10 text-green-700 dark:text-green-400",
};

function TaskStateChip({ state }: { state: PublishTaskState }) {
  const Icon = state.kind === "done" ? CircleCheckBig : state.kind === "check-user" ? UserRound : ATTENTION_ICONS[state.kind];
  return (
    <span
      data-task-state={state.kind}
      className={cn(
        "ml-1.5 inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 align-middle text-xs font-semibold",
        TASK_TONE_CLASS[state.tone],
      )}
    >
      <Icon className={cn("size-3", state.kind === "running" && "animate-spin motion-reduce:animate-none")} aria-hidden />
      {state.label}
    </span>
  );
}

/** 起票した作業。各行にIssueのいまの状態（質問待ちなど）を出し、行を押すとIssueを開く（#6100・#6839） */
function Tasks({ publication, repositoryFullName }: { publication: PublicationView; repositoryFullName: string }) {
  return (
    <div className="flex flex-col gap-0.5">
      <p className="font-semibold text-muted-foreground">起票した作業</p>
      <ul aria-label="起票した作業" className="flex flex-col divide-y overflow-hidden rounded-md border">
        {publication.tasks.map((task) => (
          <li key={task.issueNumber} className="min-w-0">
            <GithubReferenceLink
              href={`https://github.com/${repositoryFullName}/issues/${task.issueNumber}`}
              reference={{ repositoryFullName, number: task.issueNumber, kind: "issue" }}
              className="flex min-h-11 min-w-0 items-center gap-2 px-3 py-1.5 hover:bg-muted/60"
            >
              <span className="shrink-0 tabular-nums text-muted-foreground">#{task.issueNumber}</span>
              <span className="min-w-0 flex-1 break-words">
                {task.title}
                <span className="ml-1.5 text-muted-foreground">
                  （{task.kind === "manual" ? "公開前の手作業" : "公開後の作業"}）
                </span>
                {task.state && <TaskStateChip state={task.state} />}
              </span>
              <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            </GithubReferenceLink>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** 公開を終えた後も、起票した作業が人を待っていれば完了の枠で知らせる（#6100） */
function TasksWaitingNotice({
  publication,
  repositoryFullName,
}: {
  publication: PublicationView;
  repositoryFullName: string;
}) {
  const waiting = publication.tasks.filter((task) => task.state?.needsUser);
  if (waiting.length === 0) return null;
  return (
    <p role="status" className="flex items-start gap-1.5 font-semibold text-amber-800 dark:text-amber-300" data-testid="publish-tasks-waiting">
      <UserRound className="mt-0.5 size-3.5 shrink-0" aria-hidden />
      <span className="min-w-0 break-words">
        起票した作業があなたの対応を待っています（
        <ReferenceText
          text={waiting.map((task) => `#${task.issueNumber} ${task.state?.label}`).join("、")}
          repositoryFullName={repositoryFullName}
        />
        ）
      </span>
    </p>
  );
}

/**
 * 公開の外で起きた本番デプロイの失敗（#5715）。旧方式の「デプロイ失敗の帯」の代わりに、修正だけの公開として
 * 同じ流れで直す入口を出す。再デプロイのボタンは呼び出し側から受け取る
 */
function DeployFailureBlock({
  flow,
  runUrl,
  deployButton,
}: {
  flow: PublishFlow;
  runUrl: string | null;
  deployButton?: ReactNode;
}) {
  const [text, setText] = useState("");
  return (
    <div role="alert" className="flex min-w-0 flex-col gap-1.5 rounded-md border border-destructive/50 bg-destructive/5 px-2.5 py-2">
      <p className="font-semibold text-destructive">本番デプロイが失敗しています</p>
      <p className="text-muted-foreground">
        直すと、失敗したジョブのログを渡して修正だけの公開を作り、点検から本番反映まで同じ流れで出し直します。
        {runUrl && (
          <a href={runUrl} target="_blank" rel="noreferrer" className="ml-1 text-primary underline-offset-2 hover:underline">
            失敗したログ
          </a>
        )}
      </p>
      <textarea
        aria-label="直し方の指示（任意）"
        placeholder="直し方の指示（任意）"
        rows={2}
        maxLength={2000}
        value={text}
        onChange={(event) => setText(event.target.value)}
        className="w-full rounded-md border bg-background px-2 py-1.5 text-base sm:text-xs"
      />
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <Button
          size="sm"
          disabled={flow.busy}
          onClick={() => {
            if (window.confirm("本番デプロイの失敗を、修正だけの公開として直しますか？点検に合格すると、そのまま本番へ出し直します。"))
              void flow.run("hotfix", { text: text.trim() || null });
          }}
        >
          自動で直して公開
        </Button>
        {deployButton}
      </div>
    </div>
  );
}

/** 「公開する」。押すと確認のモーダルを開き、そこで確定した時点で公開を始める（#5908） */
function StartPublicationButton({
  flow,
  repositoryFullName,
  productionVersion,
  pendingCount,
  variant,
  blocked,
}: {
  flow: PublishFlow;
  repositoryFullName: string;
  productionVersion: string | null;
  pendingCount: number;
  variant: "default" | "outline";
  /** 版上げの準備が足りない（理由はボタンの上に出す） */
  blocked: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [reviewModel, setReviewModel] = useState(PUBLISH_REVIEW_AI_SETTING);
  return (
    <>
      <Button
        size="sm"
        variant={variant}
        disabled={flow.busy || blocked}
        onClick={() => {
          // 前に選んだAIは持ち越さない（指定はその1回だけ）
          setReviewModel(PUBLISH_REVIEW_AI_SETTING);
          setOpen(true);
        }}
      >
        <Rocket className="size-3.5" aria-hidden />
        公開する
      </Button>
      <PublishConfirmDialog
        open={open}
        onOpenChange={setOpen}
        title="公開しますか？"
        description="developの現在の内容を本番へ公開します。点検に合格すると、そのまま本番反映と稼働確認まで進みます。"
        rows={[
          { label: "リポジトリ", value: repositoryFullName },
          { label: "いまの本番", value: productionVersion ? `v${productionVersion}` : "版を特定できません" },
          { label: "公開する変更", value: `${pendingCount}件` },
          { label: "版", value: "変更の内容から自動で決定" },
        ]}
        disabled={flow.busy}
        onConfirm={() => void flow.run("start", { bump: null, reviewModel: publishReviewModelOption(reviewModel) })}
      >
        <PublishReviewAiSelect repositoryFullNames={[repositoryFullName]} value={reviewModel} onChange={setReviewModel} />
      </PublishConfirmDialog>
    </>
  );
}

/** 前回の公開（完了・中止）。公開前の画面の上に結果を出す */
function LastPublication({
  publication,
  repositoryFullName,
  titleOf,
}: {
  publication: PublicationView;
  repositoryFullName: string;
  titleOf: (number: number) => string | null;
}) {
  const done = publication.status === "done";
  const rememberedContents = useRememberedDetails(`publish-contents:${publication.id}`);
  // 進行中の「公開するPR」と同じく、リリース用ブランチのPRは出さず、外したPRは件数に数えない（#5922）
  const system = new Set(publication.systemPullRequests);
  const pulls = publication.contents.pullRequests.filter((n) => !system.has(n));
  const dropped = new Set(publication.droppedPullRequests);
  return (
    <div
      className={cn(
        "flex min-w-0 flex-col gap-1.5 rounded-md border px-2.5 py-2",
        done ? "border-green-500/40 bg-green-500/5" : "bg-muted/40",
      )}
      data-testid="publish-last"
    >
      <p className="flex items-center gap-1.5 font-semibold">
        {done && <CircleCheckBig className="size-3.5 text-green-600 dark:text-green-400" aria-hidden />}
        {done ? `${publication.version ? `v${publication.version} ` : ""}を公開しました` : "前回の公開は中止しました"}
      </p>
      <TasksWaitingNotice publication={publication} repositoryFullName={repositoryFullName} />
      {done && <StepBar steps={buildPublishJourney(publication).steps} ariaLabel="公開の工程" testId="publish-steps" />}
      <p className="text-muted-foreground">
        {publication.finishedAt && formatMonthDayTime(publication.finishedAt)}
        {done ? (
          "（本番反映を確認済み）"
        ) : publication.reason ? (
          <ReferenceText text={`（${publication.reason.split("\n")[0]}）`} repositoryFullName={repositoryFullName} />
        ) : null}
      </p>
      {done && pulls.length > 0 && (
        <details {...rememberedContents}>
          <summary className="cursor-pointer text-muted-foreground">公開した内容（{pulls.filter((n) => !dropped.has(n)).length}件）</summary>
          <ul aria-label="公開した内容" className="mt-1 flex flex-col divide-y overflow-hidden rounded-md border">
            {pulls.map((number) => (
              <PullRequestRow
                key={number}
                repositoryFullName={repositoryFullName}
                number={number}
                title={titleOf(number) ?? ""}
                dropped={dropped.has(number)}
              />
            ))}
          </ul>
        </details>
      )}
      {publication.tasks.length > 0 && <Tasks publication={publication} repositoryFullName={repositoryFullName} />}
      {publication.checkList && publication.checkList.totalCount > 0 && (
        <div
          data-testid="publish-post-release-checklist-summary"
          className="flex flex-wrap items-center gap-2 rounded-md border bg-background px-2.5 py-2 text-xs"
        >
          <span className="font-semibold">公開後の確認チェックリスト</span>
          {publication.checkList.pendingCount > 0 ? (
            <span className="rounded border border-amber-500/50 bg-amber-50 px-1.5 py-0.5 font-bold text-amber-700 dark:bg-amber-950/40 dark:text-amber-300">
              未確認 {publication.checkList.pendingCount}/{publication.checkList.totalCount}件
            </span>
          ) : (
            <span className="rounded border border-emerald-500/50 bg-emerald-50 px-1.5 py-0.5 font-bold text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300">
              すべて対応済み（{publication.checkList.totalCount}件）
            </span>
          )}
          <span className="text-muted-foreground">
            自動 {publication.checkList.autoPassedCount} / 手動 {publication.checkList.manualPassedCount} / Issue{" "}
            {publication.checkList.issueCreatedCount}（作業待ち・リリース履歴で確認できます）
          </span>
        </div>
      )}
    </div>
  );
}

/**
 * 公開フロー（#5713・#5715）のリポジトリごとの1画面。公開前・進行中・あなたの番・完了を
 * 同じ場所に出す（PC・スマホで同じ構成。#5712「画面」）。調査用の記録は「詳細」に畳む。
 */
/**
 * 自動公開の判定によるPRの公開の扱い（#6252）。「公開を進める」は件数を待たずに自動公開を始められるPR、
 * 「まとめて公開」は件数・待ち時間の条件で他とまとめて公開するPR
 */
export function PublishIntentBadge({ intent }: { intent: PublishIntent }) {
  return intent === "now" ? (
    <span
      className="shrink-0 rounded px-1.5 text-[10px] bg-blue-100 text-blue-800 dark:bg-blue-950 dark:text-blue-300"
      data-testid="publish-intent-badge"
    >
      公開を進める
    </span>
  ) : (
    <span className="shrink-0 rounded bg-muted px-1.5 text-[10px] text-muted-foreground" data-testid="publish-intent-badge">
      まとめて公開
    </span>
  );
}

/** 自動公開（#6229）の直近の判定。設定は歯車の「自動化」にだけ置き、ここは表示だけ */
export function AutoPublishLine({ result }: { result: AutoPublishResult }) {
  const time = formatTimeOfDay(result.at);
  return (
    <p
      className={cn("text-xs", result.kind === "blocked" ? "text-amber-700 dark:text-amber-400" : "text-muted-foreground")}
      data-testid="auto-publish-line"
      {...(result.kind === "blocked" ? { role: "status" } : {})}
    >
      自動公開の判定（{time}）: {result.message}
    </p>
  );
}

export function PublishRepositoryScreen({
  flow,
  repositoryFullName,
  productionVersion,
  pendingChanges,
  pendingFailed = false,
  titleOf,
  deployFailure = null,
  deployButton,
  iosStatus,
  className,
}: {
  flow: PublishFlow;
  /** PR一覧の行を開く先（#5904・#6120） */
  repositoryFullName: string;
  /** 公開の外で起きた本番デプロイの失敗（失敗した実行のURL）。無ければnull（#5715） */
  deployFailure?: { runUrl: string | null } | null;
  /** 失敗の欄に並べる「本番へ再デプロイ」 */
  deployButton?: ReactNode;
  /** いま本番に出ている版。分からなければnull */
  productionVersion: string | null;
  /** 未公開の変更。読み込み中・取得失敗はnull */
  pendingChanges: PublishPendingChange[] | null;
  /** 未公開の変更を取得できなかったか（#5774。読み込み中と区別する） */
  pendingFailed?: boolean;
  /** PR番号からタイトルを引く（「公開するPR」と完了画面の「公開した内容」） */
  titleOf: (number: number) => string | null;
  /** 最新のマージ済みの版のiOS配布の状況（#5960）。Webの公開の成否とは別の欄にする */
  iosStatus?: ReactNode;
  className?: string;
}) {
  const view = flow.view;
  // 状態が取れるまでは公開の操作を出さない（#5774）
  if (flow.loadState === "loading") {
    return (
      <p className={cn("flex items-center gap-1.5 text-xs text-muted-foreground", className)} role="status" data-testid="publish-flow-loading">
        <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" aria-hidden />
        公開の状態を読み込み中...
      </p>
    );
  }
  if (flow.loadState === "failed") {
    return (
      <div className={cn("flex flex-wrap items-center gap-2 text-xs", className)} data-testid="publish-flow-failed">
        <p role="alert" className="text-destructive">公開の状態を取得できませんでした。確認できるまで公開の操作は出しません。</p>
        <Button type="button" variant="outline" size="sm" className="h-7 text-xs" onClick={flow.retry}>
          もう一度取得
        </Button>
      </div>
    );
  }
  if (!view?.available) return null;

  const publication = view.publication;
  const active = publication?.status === "running" || publication?.status === "your_turn";
  const pendingCount = pendingChanges?.length ?? 0;
  const state = publishScreenState(publication, pendingCount);
  // 自動公開がONで判定が残っているときだけ、PRごとの公開の扱いを出す（#6252）
  const intents = new Map((view.autoPublish?.intents ?? []).map((item) => [item.number, item.intent]));
  const intentOf = (number: number) => intents.get(number) ?? null;

  return (
    <section
      aria-label="公開"
      className={cn("flex min-w-0 flex-col gap-2.5 rounded-[10px] border bg-card p-3 text-xs", className)}
      data-testid="publish-repository-screen"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <span className="text-sm font-semibold">公開</span>
        {/* 未公開の変更が分からない間は「完了」「公開前」を言い切らない（#5774） */}
        {(active || pendingChanges !== null) && <PublishStatePill state={state} />}
        <span className="text-muted-foreground">
          {productionVersion
            ? `本番 v${productionVersion}`
            : pendingChanges !== null
              ? "本番の版は不明"
              : pendingFailed
                ? "本番の版を取得できません"
                : "本番の版を読み込み中"}
          {!active && pendingChanges !== null && `、未公開の変更 ${pendingCount}件`}
        </span>
      </div>

      {view.autoPublish && !active && <AutoPublishLine result={view.autoPublish} />}

      {publication && active && (
        <ActivePublication
          publication={publication}
          flow={flow}
          repositoryFullName={repositoryFullName}
          titleOf={titleOf}
          iosStatus={iosStatus}
        />
      )}

      {publication && active && <Details publication={publication} repositoryFullName={repositoryFullName} />}

      {!active && (
        <>
          {deployFailure && <DeployFailureBlock flow={flow} runUrl={deployFailure.runUrl} deployButton={deployButton} />}
          {publication && (publication.status === "done" || publication.status === "cancelled") && (
            <LastPublication publication={publication} repositoryFullName={repositoryFullName} titleOf={titleOf} />
          )}
          {iosStatus}
          {publication && <Details publication={publication} repositoryFullName={repositoryFullName} />}
          {pendingChanges === null ? (
            pendingFailed ? (
              <p role="alert" className="text-destructive">未公開の変更を取得できませんでした。「更新」で取り直してください。</p>
            ) : (
              <p className="text-muted-foreground">未公開の変更を読み込み中...</p>
            )
          ) : pendingCount === 0 ? (
            <p className="text-muted-foreground">公開する変更はありません。</p>
          ) : (
            <>
              <ul aria-label="未公開の変更" className="flex flex-col divide-y overflow-hidden rounded-md border">
                {pendingChanges.map((change) => (
                  <PullRequestRow
                    key={change.number}
                    repositoryFullName={repositoryFullName}
                    number={change.number}
                    title={change.title}
                    intent={intentOf(change.number)}
                  />
                ))}
              </ul>
              {view.blocked && (
                <p role="alert" className="rounded-md bg-amber-50 p-2 break-words text-amber-900 dark:bg-amber-950/40 dark:text-amber-200">
                  {view.blocked}
                </p>
              )}
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <StartPublicationButton
                  flow={flow}
                  repositoryFullName={repositoryFullName}
                  productionVersion={productionVersion}
                  pendingCount={pendingCount}
                  // デプロイ失敗の間は、直す操作を主操作にする
                  variant={deployFailure ? "outline" : "default"}
                  blocked={Boolean(view.blocked)}
                />
              </div>
            </>
          )}
        </>
      )}

      {flow.error && <p role="alert" className="text-destructive">{flow.error}</p>}

    </section>
  );
}
