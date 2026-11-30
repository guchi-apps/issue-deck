"use client";

import { useState, type ReactNode } from "react";
import { Check, CircleCheckBig, Rocket, X, Loader2 } from "lucide-react";

import { PublishQuestionForm } from "@/components/dashboard/publish-question-form";
import { Button } from "@/components/ui/button";
import type { PublishFlow } from "@/hooks/use-publish-flow";
import { formatMonthDayTime } from "@/lib/format-date-time";
import type { PublishPendingChange } from "@/lib/publish-flow/pending";
import {
  PUBLISH_BUMP_LABELS,
  PUBLISH_CHECK_LABELS,
  PUBLISH_STEP_LABELS,
  type PublicationView,
} from "@/lib/publish-flow/types";
import { BUMP_KINDS, nextVersion, type BumpKind } from "@/lib/semver-bump";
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
        state === "running" && "border-transparent bg-primary/10 text-primary",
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

function Steps({ publication }: { publication: PublicationView }) {
  const current = PUBLISH_STEP_LABELS.findIndex((s) => s.key === publication.step);
  const stopped = publication.status === "your_turn";
  return (
    <ol className="flex min-w-0 flex-wrap items-center gap-1" aria-label="公開の工程">
      {PUBLISH_STEP_LABELS.map((step, index) => {
        const done = publication.status === "done" || index < current;
        const now = publication.status !== "done" && index === current;
        // 自動修正は直すものがあるときだけ通る。1度も直していなければ薄く出す
        const skipped = step.key === "fix" && !now && publication.fix.rounds === 0 && publication.fix.costUsd === 0;
        return (
          <li
            key={step.key}
            aria-current={now ? "step" : undefined}
            className={cn(
              "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px]",
              now && !stopped && "border-primary bg-primary/10 font-semibold text-primary",
              now && stopped && "border-amber-500/60 bg-amber-500/10 font-semibold text-amber-700 dark:text-amber-400",
              skipped && "border-dashed text-muted-foreground/60",
              !now && !skipped && !done && "text-muted-foreground",
            )}
          >
            {done && !skipped && <Check className="size-3 text-green-600 dark:text-green-400" aria-hidden />}
            {step.label}
          </li>
        );
      })}
    </ol>
  );
}

const CHECK_STATE_LABEL = { passed: "合格", waiting: "実行中", failed: "失敗" } as const;

function Checks({ publication }: { publication: PublicationView }) {
  if (publication.checks.length === 0) return null;
  return (
    <ul className="flex flex-wrap gap-x-3 gap-y-1" aria-label="点検結果">
      {publication.checks.map((c) => (
        <li
          key={c.kind}
          className={cn("inline-flex items-center gap-1", c.state === "failed" ? "text-destructive" : "text-muted-foreground")}
        >
          {c.state === "passed" && <Check className="size-3" aria-hidden />}
          {c.state === "failed" && <X className="size-3" aria-hidden />}
          {PUBLISH_CHECK_LABELS[c.kind]}: {CHECK_STATE_LABEL[c.state]}
        </li>
      ))}
    </ul>
  );
}

/** 版の上げ方（#5715）。既定は自動判定（版上げworkflowが差分から決める） */
function BumpSelect({
  value,
  onChange,
  currentVersion,
  disabled,
}: {
  value: BumpKind | null;
  onChange: (value: BumpKind | null) => void;
  currentVersion: string | null;
  disabled: boolean;
}) {
  const options: { key: BumpKind | null; label: string }[] = [
    { key: null, label: "自動" },
    ...[...BUMP_KINDS].reverse().map((kind) => {
      const next = nextVersion(currentVersion, kind);
      return { key: kind, label: `${PUBLISH_BUMP_LABELS[kind]}${next ? ` ${next}` : ""}` };
    }),
  ];
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      <span className="text-muted-foreground">版の上げ方</span>
      <div role="radiogroup" aria-label="版の上げ方" className="inline-flex flex-wrap overflow-hidden rounded-md border">
        {options.map((option) => (
          <button
            key={option.key ?? "auto"}
            type="button"
            role="radio"
            aria-checked={value === option.key}
            disabled={disabled}
            onClick={() => onChange(option.key)}
            className={cn(
              "border-r px-2.5 py-1 tabular-nums last:border-r-0 disabled:opacity-60",
              value === option.key ? "bg-primary/10 font-semibold text-primary" : "hover:bg-accent/50",
            )}
          >
            {option.label}
          </button>
        ))}
      </div>
      {value === null && <span className="text-muted-foreground">変更の内容から決めます</span>}
    </div>
  );
}

function Details({ publication }: { publication: PublicationView }) {
  if (publication.events.length === 0 && publication.checks.length === 0) return null;
  return (
    <details>
      <summary className="cursor-pointer text-muted-foreground">詳細（点検結果・出来事の履歴）</summary>
      <div className="mt-1 flex flex-col gap-1.5">
        <Checks publication={publication} />
        <ul className="flex flex-col gap-0.5 text-muted-foreground">
          {publication.events.map((event, index) => (
            <li key={index} className="break-words">
              {formatMonthDayTime(event.createdAt)} {event.message}
            </li>
          ))}
        </ul>
      </div>
    </details>
  );
}

/** 進行中・あなたの番 */
function ActivePublication({ publication, flow }: { publication: PublicationView; flow: PublishFlow }) {
  return (
    <>
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1 text-muted-foreground">
        {publication.version && <span className="font-semibold text-foreground">v{publication.version}</span>}
        <span>
          {publication.branch}
          {publication.pullRequestNumber !== null && `・PR #${publication.pullRequestNumber}`}
        </span>
        {publication.bumpKind && <span>版: {PUBLISH_BUMP_LABELS[publication.bumpKind]}</span>}
        {publication.kind === "hotfix" && (
          <span className="rounded-full border border-amber-500/50 px-1.5 text-amber-700 dark:text-amber-400">修正だけの公開</span>
        )}
      </div>
      {publication.rollbackTag && (
        <p className="text-muted-foreground">
          {publication.rollbackUnconfirmed
            ? `前の版${publication.rollbackTag}へ戻すデプロイの起動を確認しています。起動していなければ数分後にもう一度選べます`
            : `前の版${publication.rollbackTag}へ戻すデプロイを見届けています`}
        </p>
      )}
      <Steps publication={publication} />
      {publication.status === "running" && <Checks publication={publication} />}
      {(publication.fix.rounds > 0 || publication.fix.costUsd > 0) && (
        <p className="text-muted-foreground">
          自動修正 {publication.fix.rounds}/{publication.fix.maxRounds}回・費用 ${publication.fix.costUsd.toFixed(2)}／$
          {publication.fix.costLimitUsd}
        </p>
      )}
      {publication.question ? (
        <PublishQuestionForm key={publication.question.id} question={publication.question} flow={flow} />
      ) : (
        publication.reason && (
          <p
            role="alert"
            className={cn(
              "whitespace-pre-wrap break-words rounded-md px-2.5 py-2",
              publication.status === "your_turn"
                ? "border border-amber-500/50 bg-amber-500/10"
                : "bg-muted/60 text-muted-foreground",
            )}
          >
            {publication.reason}
          </p>
        )
      )}
      {publication.tasks.length > 0 && <Tasks publication={publication} />}
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        {publication.status === "your_turn" && publication.needsConfirm && (
          <Button size="sm" disabled={flow.busy} onClick={() => void flow.run("confirm")}>
            確認して公開を続ける
          </Button>
        )}
        {!publication.merged && (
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
        )}
        {!publication.merged && (
          <span className="text-muted-foreground">中止しても、入れた修正はdevelopへのPRとして残ります</span>
        )}
      </div>
    </>
  );
}

function Tasks({ publication }: { publication: PublicationView }) {
  return (
    <div className="flex flex-col gap-0.5">
      <p className="font-semibold text-muted-foreground">起票した作業</p>
      <ul aria-label="起票した作業" className="flex flex-col gap-0.5">
        {publication.tasks.map((task) => (
          <li key={task.issueNumber} className="break-words">
            <span className="text-muted-foreground">#{task.issueNumber}</span> {task.title}
            <span className="ml-1.5 text-muted-foreground">
              （{task.kind === "manual" ? "公開前の手作業" : "公開後の作業"}）
            </span>
          </li>
        ))}
      </ul>
    </div>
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
    <div role="alert" className="flex min-w-0 flex-col gap-1.5 rounded-md border border-amber-500/50 bg-amber-500/10 px-2.5 py-2">
      <p className="font-semibold">本番デプロイが失敗しています</p>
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

/** 前回の公開（完了・中止）。公開前の画面の上に結果を出す */
function LastPublication({
  publication,
  titleOf,
}: {
  publication: PublicationView;
  titleOf: (number: number) => string | null;
}) {
  const done = publication.status === "done";
  const pulls = publication.contents.pullRequests;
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
      <p className="text-muted-foreground">
        {publication.finishedAt && formatMonthDayTime(publication.finishedAt)}
        {done ? "・稼働版を確認済み" : publication.reason ? `・${publication.reason.split("\n")[0]}` : ""}
      </p>
      {done && pulls.length > 0 && (
        <details>
          <summary className="cursor-pointer text-muted-foreground">公開した内容（{pulls.length}件）</summary>
          <ul className="mt-1 flex flex-col gap-0.5">
            {pulls.map((number) => (
              <li key={number} className="break-words">
                <span className="text-muted-foreground">#{number}</span> {titleOf(number) ?? ""}
              </li>
            ))}
          </ul>
        </details>
      )}
      {publication.tasks.length > 0 && <Tasks publication={publication} />}
    </div>
  );
}

/**
 * 新方式の公開フロー（#5713・#5715）のリポジトリごとの1画面。公開前・進行中・あなたの番・完了を
 * 同じ場所に出す（PC・スマホで同じ構成。#5712「画面」）。調査用の記録は「詳細」に畳む。
 *
 * 新方式に切り替えていないリポジトリでは切り替えのボタンだけを出し、従来のブランチ画面の節は
 * 呼び出し側がそのまま出す。
 */
export function PublishRepositoryScreen({
  flow,
  productionVersion,
  pendingChanges,
  pendingFailed = false,
  titleOf,
  deployFailure = null,
  deployButton,
  className,
}: {
  flow: PublishFlow;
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
  /** PR番号からタイトルを引く（完了画面の「公開した内容」用） */
  titleOf: (number: number) => string | null;
  className?: string;
}) {
  const [bump, setBump] = useState<BumpKind | null>(null);
  const view = flow.view;
  // 新旧の判定が取れるまでは、どちらの操作も出さない（#5774）
  if (flow.loadState === "loading") {
    return (
      <p className={cn("flex items-center gap-1.5 text-xs text-muted-foreground", className)} role="status" data-testid="publish-flow-loading">
        <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" aria-hidden />
        公開方式を読み込み中...
      </p>
    );
  }
  if (flow.loadState === "failed") {
    return (
      <div className={cn("flex flex-wrap items-center gap-2 text-xs", className)} data-testid="publish-flow-failed">
        <p role="alert" className="text-destructive">公開方式を取得できませんでした。確認できるまで公開の操作は出しません。</p>
        <Button type="button" variant="outline" size="sm" className="h-7 text-xs" onClick={flow.retry}>
          もう一度取得
        </Button>
      </div>
    );
  }
  if (!view?.available) return null;

  if (!view.enabled) {
    return (
      <div className={cn("flex flex-wrap items-center gap-2 text-xs text-muted-foreground", className)}>
        <Button
          variant="ghost"
          size="sm"
          className="h-7 text-xs"
          disabled={flow.busy}
          onClick={() => {
            if (
              window.confirm(
                "このリポジトリのリリースを新方式（「公開する」の1回で本番反映）へ切り替えますか？旧方式の開始操作は使えなくなります。いつでも戻せます。",
              )
            )
              void flow.run("enable");
          }}
        >
          新方式の公開フローに切り替える
        </Button>
        {flow.error && <p role="alert" className="text-destructive">{flow.error}</p>}
      </div>
    );
  }

  const publication = view.publication;
  const active = publication?.status === "running" || publication?.status === "your_turn";
  const pendingCount = pendingChanges?.length ?? 0;
  const state = publishScreenState(publication, pendingCount);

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
          {!active && pendingChanges !== null && `・未公開の変更 ${pendingCount}件`}
        </span>
      </div>

      {publication && active && <ActivePublication publication={publication} flow={flow} />}

      {!active && (
        <>
          {deployFailure && <DeployFailureBlock flow={flow} runUrl={deployFailure.runUrl} deployButton={deployButton} />}
          {publication && (publication.status === "done" || publication.status === "cancelled") && (
            <LastPublication publication={publication} titleOf={titleOf} />
          )}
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
              <ul aria-label="未公開の変更" className="flex flex-col divide-y rounded-md border">
                {pendingChanges.map((change) => (
                  <li key={change.number} className="flex min-w-0 gap-2 px-2.5 py-1.5">
                    <span className="shrink-0 text-muted-foreground">#{change.number}</span>
                    <span className="min-w-0 break-words">{change.title}</span>
                  </li>
                ))}
              </ul>
              <BumpSelect value={bump} onChange={setBump} currentVersion={productionVersion} disabled={flow.busy} />
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <Button
                  size="sm"
                  disabled={flow.busy}
                  onClick={() => {
                    if (
                      window.confirm(
                        "developの現在の内容を本番へ公開しますか？点検に合格すると、そのまま本番反映と稼働確認まで進みます。",
                      )
                    )
                      void flow.run("start", { bump });
                  }}
                >
                  <Rocket className="size-3.5" aria-hidden />
                  公開する
                </Button>
                <span className="text-muted-foreground">押した時点がただ1回の承認です</span>
              </div>
            </>
          )}
        </>
      )}

      {flow.error && <p role="alert" className="text-destructive">{flow.error}</p>}

      {publication && <Details publication={publication} />}

      {!active && (
        <div className="flex justify-end">
          <Button
            variant="ghost"
            size="sm"
            className="h-7 text-xs text-muted-foreground"
            disabled={flow.busy}
            onClick={() => {
              if (window.confirm("旧方式のリリースへ戻しますか？")) void flow.run("disable");
            }}
          >
            旧方式へ戻す
          </Button>
        </div>
      )}
    </section>
  );
}
