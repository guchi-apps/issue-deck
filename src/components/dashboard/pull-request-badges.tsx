"use client";

import { useEffect, useState } from "react";
import {
  Bot,
  BotOff,
  ChevronRight,
  Clock,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  GitPullRequestDraft,
  Loader2,
  Rocket,
  TriangleAlert,
  Wrench,
  type LucideIcon,
} from "lucide-react";

import type { AiReview, MergeJudgement } from "@/lib/github/check-rollup";
import {
  REPAIR_KIND_RUNNING_LABEL,
  REPAIR_KIND_RUNNING_SHORT_LABEL,
} from "@/lib/github/pull-request-repair";
import type { PullRequestRepairRunSummary } from "@/lib/github/pull-request-repair-run";
import type { PullRequestReviewVerdict } from "@/lib/github/pull-request-review-verdict";
import {
  resolveReviewVerdictFreshness,
  staleVerdictLabel,
  type ReviewRunProgress,
  isReviewNotRun,
  type ReviewStopped,
} from "@/lib/github/review-verdict-freshness";
import type { CiState } from "@/lib/github/release-api";
import {
  AI_REVIEW_SETTLED_LABEL,
  AI_REVIEW_VERDICT_LABEL,
  CI_STATE_LABEL,
  AI_REVIEW_SETTLED_REASON,
  aiReviewSettledState,
  mergeJudgementLabel,
  mergeJudgementReason,
  resolveAiReviewVerdictState,
  type AiReviewSettledState,
} from "@/lib/pull-request-list";
import { cn } from "@/lib/utils";
import type {
  PullRequestDeployStatus,
  PullRequestDeployStatusKind,
  PullRequestKind,
  PullRequestSummary,
} from "@/types/pull-request";

const KIND_LABEL: Record<Exclude<PullRequestKind, "other">, string> = {
  release: "リリース（develop→main）",
  "version-bump": "バージョンバンプ",
  issue: "Issue対応",
};

/** 種別のラベル。`other`（規約から外れたPR）はラベルを出さないためnull */
export function pullRequestKindLabel(kind: PullRequestKind): string | null {
  return kind === "other" ? null : KIND_LABEL[kind];
}

/**
 * CI状態のピル。**CI状態の呼び名と見た目を持つのはこの1か所だけ**（#2150）。
 *
 * かつては同じラベル表と同じピルがPR画面・Issue画面・リリース進捗の3ファイルに複製されており、
 * 「CI通過」と「CI成功」が画面によって食い違っていた（#2145で文言だけ揃えたが、複製は残っていた）。
 * Issue画面は`PullRequestCiStatusBadge`、リリース進捗はこのコンポーネントを直接使う。
 *
 * `null`・`undefined`（そもそも取りに行っていない）では何も出さない。取りに行ったうえで
 * 決まらなかった`unknown`（「CI状態は不明」）とは別物で、リリース進捗のように段によって
 * CI状態を持たない呼び出し元がこの形を使う。
 */
export function CiStateBadge({ ciState }: { ciState: CiState | null | undefined }) {
  if (!ciState) return null;

  return (
    <span
      className={cn(
        "inline-flex w-fit items-center rounded-full px-2 py-0.5 text-xs font-medium ring-1 ring-inset",
        ciState === "pending"
          ? "bg-primary/15 text-primary ring-primary"
          : ciState === "failure"
            ? "bg-destructive/15 text-destructive ring-destructive"
            : "bg-muted text-muted-foreground ring-border",
      )}
    >
      {CI_STATE_LABEL[ciState]}
    </span>
  );
}

/** 変更ファイルタブの見出し（`pull-request-file-list.tsx`）と同じ、左端のシェブロン。開くと下向きに回る（#5194） */
function AccordionChevron({ expanded }: { expanded: boolean }) {
  return (
    <ChevronRight
      aria-hidden
      className={cn("size-3.5 shrink-0 text-muted-foreground transition-transform", expanded && "rotate-90")}
    />
  );
}

/**
 * PR詳細の指摘タブで、CIの内訳を開くアコーディオン行の見出し（#5171）。
 * 一覧などの読み取り専用の場所は`CiStateBadge`を使い続ける（#3319）。
 *
 * `ciState`が無い（まだ取得できていない）ときも行は出し、再実行へ辿り着けるようにする。
 * 親が行の枠（`divide-y`の入れ物）を持つ前提で、行そのものは枠を持たず幅いっぱいに広がる。
 */
export function CiStatusButton({
  ciState,
  expanded,
  onClick,
  summary,
}: {
  ciState: CiState | null | undefined;
  expanded?: boolean;
  onClick?: () => void;
  summary?: string | null;
}) {
  const label = ciState ? CI_STATE_LABEL[ciState] : "CI状態は未取得";
  const tone = cn(
    ciState === "pending"
      ? "text-primary"
      : ciState === "failure"
        ? "text-destructive"
        : "text-foreground",
  );
  const content = (
    <>
      {onClick && <AccordionChevron expanded={!!expanded} />}
      <span className={cn("shrink-0 font-semibold", tone)}>{label}</span>
      {summary && <span className="ml-auto min-w-0 truncate text-[11px] font-normal text-muted-foreground">{summary}</span>}
    </>
  );
  const rowClass = "flex min-h-11 w-full min-w-0 items-center gap-2 bg-muted/50 px-4 py-2 text-left text-xs";

  if (!onClick) return <div className={rowClass}>{content}</div>;

  return (
    <button
      type="button"
      onClick={onClick}
      aria-expanded={expanded}
      className={cn(rowClass, "transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring")}
      title={expanded ? "CIの内訳を閉じる" : "CIの内訳を開く"}
    >
      {content}
    </button>
  );
}

/**
 * コンフリクトのピル（#1742）。`mergeable`が`false`のときだけ描く。
 *
 * **`null`（GitHubが判定中・未取得）では何も出さない。** 判定前を「コンフリクトなし」とも
 * 「あり」とも言わない方針で、自動解消ボタンの出し分け（`repairKindsFor`）と揃えている。
 * PR一覧・PR詳細・確認待ち一覧・リリース進捗のどこでも同じ見た目にするためここに置く。
 */
export function ConflictBadge({ mergeable }: { mergeable: boolean | null | undefined }) {
  if (mergeable !== false) return null;
  return (
    <span className="inline-flex w-fit items-center rounded-full bg-destructive/15 px-2 py-0.5 text-xs font-medium text-destructive ring-1 ring-inset ring-destructive">
      コンフリクトあり
    </span>
  );
}

/**
 * 経過時間を数え直す間隔（#2072）。秒まで出さないので30秒で足りる。
 * 分単位の表示が最大30秒遅れるが、修復は数分〜十数分かかるものなので支障は無い。
 */
const REPAIR_TICK_INTERVAL_MS = 30_000;

/**
 * 経過時間の言い回し。**分より細かくは出さない**（`formatDuration`を使わない理由）。
 * 修復は数分〜十数分かかるもので、秒が動き続けると目を引くだけで読む値にならない。
 */
function formatRepairElapsed(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return "1分未満";
  if (minutes < 60) return `${minutes}分`;
  return `${Math.floor(minutes / 60)}時間${minutes % 60}分`;
}

/**
 * 自動修復がいま走っていることを出すピル（#2072）。走っていなければ（`run`がnull）何も出さない。
 *
 * **CI失敗の赤（`CiStateBadge`）は消さず、その隣に足す。** 失敗している事実は変わらないため
 * 打ち消すのではなく、「いま誰かが直しにいっている」を別の軸として重ねる。配色を
 * `DeployStatusBadge`のrunningと同じ`primary`系に揃えているのも、赤＝人が手を動かす必要が
 * ある状態、という使い分けを崩さないため。
 *
 * 実行ログのURLが分かっていればピルごとリンクにする（`DeployStatusBadge`と同じ形）。画面の
 * ボタンから起動した直後はまだrunが決まっておらず、リンクにならない時間帯がある。
 */
export function RepairRunBadge({
  run,
  compact = false,
}: {
  run: PullRequestRepairRunSummary | null | undefined;
  /** 幅の狭い場所（スマホの一覧・リリース進捗の段）では短い言い回しにする */
  compact?: boolean;
}) {
  const [now, setNow] = useState<number | null>(null);

  const startedAt = run?.startedAt ?? null;
  useEffect(() => {
    if (startedAt === null) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- 経過時間を描画へ反映するための初期同期
    setNow(Date.now());
    const intervalId = setInterval(() => setNow(Date.now()), REPAIR_TICK_INTERVAL_MS);
    return () => clearInterval(intervalId);
  }, [startedAt]);

  if (!run) return null;

  const labels = compact ? REPAIR_KIND_RUNNING_SHORT_LABEL : REPAIR_KIND_RUNNING_LABEL;
  // マウント前（`now`がnull）は経過を出さない。SSRとクライアントで違う値になるのを避ける。
  const elapsedMs = now === null ? null : now - Date.parse(run.startedAt);
  const label =
    elapsedMs === null || elapsedMs < 0
      ? labels[run.kind]
      : `${labels[run.kind]}（${formatRepairElapsed(elapsedMs)}経過）`;
  const className =
    "inline-flex w-fit items-center gap-1 rounded-full bg-primary/15 px-2 py-0.5 text-xs font-medium text-primary ring-1 ring-inset ring-primary";
  const icon = <Wrench className="size-3 animate-spin" aria-hidden="true" />;

  if (run.runUrl === null) {
    return (
      <span className={className}>
        {icon}
        {label}
      </span>
    );
  }
  return (
    <a
      href={run.runUrl}
      target="_blank"
      rel="noopener noreferrer"
      className={cn(className, "hover:underline")}
      title="自動修復の実行ログを開く"
    >
      {icon}
      {label}
    </a>
  );
}

export function BranchBadge({ baseRef, headRef }: { baseRef: string; headRef: string }) {
  return (
    <span className="inline-flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
      <code className="truncate rounded bg-muted px-1 py-0.5">{headRef}</code>
      <span aria-hidden="true">→</span>
      <code className="truncate rounded bg-muted px-1 py-0.5">{baseRef}</code>
    </span>
  );
}

/**
 * PRの状態アイコン。マージ待ち一覧はopenのPRしか並ばないが、画面内のリンクから開いたPRは
 * マージ済み・クローズ済みでもありうるため、4状態を区別する（#1260）。
 */
export function PullRequestStateIcon({
  pullRequest,
  className,
}: {
  pullRequest: Pick<PullRequestSummary, "state" | "merged" | "draft">;
  className?: string;
}) {
  if (pullRequest.merged) {
    return <GitMerge className={cn("text-purple-600", className)} aria-label="マージ済み" />;
  }
  if (pullRequest.state === "closed") {
    return (
      <GitPullRequestClosed className={cn("text-destructive", className)} aria-label="クローズ済み" />
    );
  }
  if (pullRequest.draft) {
    return <GitPullRequestDraft className={cn("text-muted-foreground", className)} aria-label="ドラフト" />;
  }
  return <GitPullRequest className={cn("text-green-600", className)} aria-label="オープン" />;
}

/**
 * 自動マージ可否の判定が終わっていないPRに出すピル（#2059）。`pending`のときだけ描く。
 *
 * **マージボタンの「判定中」が何を待っているのかを、画面に出すためにある。** 理由の文言は
 * #1968からあったが置き場所がボタンの`title`属性だけで、スマホではツールチップが出ないため
 * 読む手段が無かった。CI状態とは別の軸なので（#1799でCI集約から外している）、CI状態のピルの
 * 隣に別のピルとして並べる——「CI通過」と「判定中」が同時に出るのは矛盾ではなく、CIが終わった
 * 後にレビューと判定だけが動いている窓（実測で約3分）を指している。
 *
 * `runUrl`があればピルごとそのジョブの実行ログへのリンクにする（進み具合を見に行けるように）。
 * 配色はCI実行中と同じprimaryで「待てば片付く」ことを表し、回転アイコンで見分けを付ける。
 */
export function MergeJudgementBadge({
  mergeJudgement,
  ciState,
}: {
  mergeJudgement: MergeJudgement;
  /**
   * 隣に出しているCI状態。`pending`のとき`wait-for-ci`段のピル（「CIの完了待ち」）は
   * 「CI実行中」と同じ意味で重なるため描かない（#3662）。渡さなければ従来どおり出す。
   */
  ciState?: CiState | null;
}) {
  if (mergeJudgement.state !== "pending") return null;
  if (mergeJudgement.step === "wait-for-ci" && ciState === "pending") return null;

  const label = mergeJudgementLabel(mergeJudgement.step);
  const reason = mergeJudgementReason(mergeJudgement.step);
  const className =
    "inline-flex w-fit items-center gap-1 rounded-full bg-primary/15 px-2 py-0.5 text-xs font-medium text-primary ring-1 ring-inset ring-primary";
  const content = (
    <>
      <Loader2 className="size-3 animate-spin" aria-hidden="true" />
      {label}
    </>
  );

  if (mergeJudgement.runUrl === null) {
    return (
      <span className={className} title={reason}>
        {content}
      </span>
    );
  }
  return (
    <a
      href={mergeJudgement.runUrl}
      target="_blank"
      rel="noopener noreferrer"
      className={cn(className, "hover:underline")}
      title={`${reason}（クリックで実行ログを開きます）`}
    >
      {content}
    </a>
  );
}

const AI_REVIEW_ICON: Record<AiReviewSettledState, LucideIcon> = {
  passed: Bot,
  skipped: BotOff,
  failed: TriangleAlert,
};

/**
 * Claudeのレビューが終わったことを出すピル（#2150）。**終わった後の3状態だけを描く。**
 *
 * CI状態とは別の軸で、`claude-review-develop.yml`のcheck-runはCI状態の集約から外して
 * ある（#1799）。そのため「CIは通ったが、Claudeがレビューし終えたのか」は画面のどこにも
 * 出ていなかった。自動マージされるPRでは判定が終わると`MergeJudgementBadge`（判定中）が
 * 消えるだけで、レビューが動いたのか差分が小さくて飛ばされたのかも分からない。
 *
 * **実行中は描かない。** その言い回しは`MergeJudgementBadge`の「Claudeがレビュー中」が
 * 持っており、両方出すと同じことを2回言うことになる（判定は`aiReviewSettledState`）。
 *
 * 配色は隣の「CI通過」と同じ`muted`にする。同じ「通ったチェック」なのに緑にすると、
 * レビューの方が重い出来事に見えてしまう（緑は`DeployStatusBadge`の「本番反映済み」に
 * 取ってある）。区別はアイコンで付け、失敗だけ人が動く必要がある赤にする。
 * `runUrl`があればピルごと実行ログへのリンクにする（他のピルと同じ形）。
 */
export function AiReviewBadge({ aiReview }: { aiReview: AiReview | null | undefined }) {
  const state = aiReviewSettledState(aiReview);
  if (state === null) return null;

  const Icon = AI_REVIEW_ICON[state];
  const label = AI_REVIEW_SETTLED_LABEL[state];
  const reason = AI_REVIEW_SETTLED_REASON[state];
  const className = cn(
    "inline-flex w-fit items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium ring-1 ring-inset",
    state === "failed"
      ? "bg-destructive/15 text-destructive ring-destructive"
      : "bg-muted text-muted-foreground ring-border",
  );
  const content = (
    <>
      <Icon className="size-3" aria-hidden="true" />
      {label}
    </>
  );

  if (!aiReview?.runUrl) {
    return (
      <span className={className} title={reason}>
        {content}
      </span>
    );
  }
  return (
    <a
      href={aiReview.runUrl}
      target="_blank"
      rel="noopener noreferrer"
      className={cn(className, "hover:underline")}
      title={`${reason}（クリックで実行ログを開きます）`}
    >
      {content}
    </a>
  );
}

/**
 * PR詳細で自動レビューの本文を開くアコーディオン行の見出し。CIの行と同じ見た目に揃える（#3319・#5171）。
 * `none`だけは、ワークフローが無いのか起動前なのかを区別できないため出さない。
 *
 * **文言・色はジョブの成否だけでなく、PR本文の検証結果（`reviewVerdict`）も見る**（#3373）。
 * ジョブが`passed`でも、要確認・要修正の判定が付いていれば「レビュー完了」ではなく
 * それぞれ「レビュー要確認」「レビュー要修正」を出し、CIと同じ✔/△/×の見分けに揃える。
 */
export function AiReviewStatusButton({
  aiReview,
  reviewVerdict,
  headSha,
  reviewProgress,
  reviewStopped,
  expanded,
  onClick,
}: {
  aiReview: AiReview | null | undefined;
  reviewVerdict?: PullRequestReviewVerdict | null;
  /** PRの先頭。判定が古いときに要修正の赤で出さないために受け取る（#5210） */
  headSha?: string | null;
  reviewProgress?: ReviewRunProgress | null;
  /** レビューが走らないまま止まった原因（#5212）。あれば「レビュー未実施」と出す */
  reviewStopped?: ReviewStopped | null;
  expanded: boolean;
  onClick: () => void;
}) {
  const state = aiReview?.state;
  if (!state || state === "none") return null;

  const stale =
    Boolean(reviewVerdict) &&
    resolveReviewVerdictFreshness({ reviewedSha: reviewVerdict?.reviewedSha, headSha }) === "stale";
  const verdictState = stale ? null : resolveAiReviewVerdictState(aiReview, reviewVerdict);
  const notRun = isReviewNotRun({ reviewStopped, reviewedSha: reviewVerdict?.reviewedSha, headSha });
  const label = notRun
    ? "レビュー未実施"
    : stale
    ? staleVerdictLabel(reviewProgress ?? (state === "pending" ? "running" : null))
    : state === "pending"
      ? reviewProgress === "queued"
        ? "レビュー待ち行列"
        : "レビュー実施中"
      : AI_REVIEW_VERDICT_LABEL[verdictState ?? "ok"];
  return (
    <button
      type="button"
      onClick={onClick}
      aria-expanded={expanded}
      className="flex min-h-11 w-full min-w-0 items-center gap-2 bg-muted/50 px-4 py-2 text-left text-xs transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      title={expanded ? "レビューの詳細を閉じる" : "レビューの詳細を開く"}
    >
      <AccordionChevron expanded={expanded} />
      <span
        className={cn(
          "shrink-0 font-semibold",
          notRun
            ? "text-amber-700 dark:text-amber-400"
            : stale
            ? "text-muted-foreground"
            : state === "pending"
            ? "text-primary"
            : verdictState === "failed" || verdictState === "changes-requested"
              ? "text-destructive"
              : verdictState === "needs-check"
                ? "text-amber-700 dark:text-amber-400"
                : "text-foreground",
        )}
      >
        {label}
      </span>
    </button>
  );
}

/**
 * 自動ではマージされないPRに出す注意書き（#1469）。判定は`requiresUserMerge`だけを通す。
 *
 * 配色のamberは、このアプリで「ユーザーの確認待ち」（`00.check-user`）に使っている色に揃えている
 * （`manual-step-panel.tsx`のコメント・`issue-pull-request-list.tsx`）。CI状態やAuto-mergeの
 * バッジと同じ灰色にすると、待っていれば片付く状態と区別が付かない。
 */
export function UserMergeRequiredBadge({ checksRunning = false }: { checksRunning?: boolean }) {
  // CI・判定の実行中は待つだけなので、確認待ちの色にしない（#6398）
  if (checksRunning) {
    return (
      <span className="inline-flex w-fit items-center rounded-full bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground ring-1 ring-inset ring-border">
        チェック後にユーザーのマージが必要です
      </span>
    );
  }
  return (
    <span className="inline-flex w-fit items-center rounded-full bg-amber-500/15 px-2 py-0.5 text-xs font-medium text-amber-700 ring-1 ring-inset ring-amber-500 dark:text-amber-400">
      ユーザーのマージが必要です
    </span>
  );
}

const DEPLOY_STATUS_LABEL: Record<PullRequestDeployStatusKind, string> = {
  "develop-only": "本番未反映（developまで）",
  waiting: "デプロイ待ち",
  running: "本番へデプロイ中",
  deployed: "本番反映済み",
  failed: "デプロイ失敗",
};

const DEPLOY_STATUS_CLASS: Record<PullRequestDeployStatusKind, string> = {
  "develop-only": "bg-muted text-muted-foreground ring-border",
  waiting: "bg-amber-500/15 text-amber-700 ring-amber-500 dark:text-amber-400",
  running: "bg-primary/15 text-primary ring-primary",
  deployed: "bg-green-600/15 text-green-700 ring-green-600 dark:text-green-400",
  failed: "bg-destructive/15 text-destructive ring-destructive",
};

const DEPLOY_STATUS_ICON: Record<PullRequestDeployStatusKind, LucideIcon> = {
  "develop-only": GitMerge,
  waiting: Clock,
  running: Loader2,
  deployed: Rocket,
  failed: TriangleAlert,
};

/**
 * このPRが本番へ届いたかを表すピル（#1814）。判定は`resolvePullRequestDeployStatus`だけを通す。
 *
 * **`status`がnull（判定できない）なら何も出さない。** 未マージのPR・`deploy.yml`が無い
 * リポジトリ・取得した範囲より古いPRで「未反映」と言い切らないため（ブランチ画面と同じ方針。#1579）。
 * デプロイ実行が分かっている状態ではピルごと実行ログへのリンクにする。
 */
export function DeployStatusBadge({ status }: { status: PullRequestDeployStatus | null }) {
  if (status === null) return null;

  const Icon = DEPLOY_STATUS_ICON[status.kind];
  const label = status.version
    ? `${DEPLOY_STATUS_LABEL[status.kind]} v${status.version}`
    : DEPLOY_STATUS_LABEL[status.kind];
  const className = cn(
    "inline-flex w-fit items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium ring-1 ring-inset",
    DEPLOY_STATUS_CLASS[status.kind],
  );
  const icon = (
    <Icon className={cn("size-3", status.kind === "running" && "animate-spin")} aria-hidden="true" />
  );

  if (status.deployRunUrl === null) {
    return (
      <span className={className}>
        {icon}
        {label}
      </span>
    );
  }
  return (
    <a
      href={status.deployRunUrl}
      target="_blank"
      rel="noopener noreferrer"
      className={cn(className, "hover:underline")}
      title="デプロイの実行ログを開く"
    >
      {icon}
      {label}
    </a>
  );
}

/** 一覧・詳細で共通の補助バッジ（ドラフト・Auto-merge有効） */
export function PullRequestMetaBadge({ children }: { children: React.ReactNode }) {
  return (
    <span className="rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground">
      {children}
    </span>
  );
}
