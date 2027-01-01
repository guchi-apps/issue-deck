"use client";

import { isMergeCheckRunning } from "@/lib/check-user-attention";
import { useMemo, useRef, useState } from "react";
import { findLinkedPullRequest } from "@/lib/check-user-notification";
import { findCommandApprovalsForIssue } from "@/lib/dispatch/command-approval";
import {
  buildDependencyResumeInstruction,
  describeResumeNotStarted,
  isScheduledSelfCheckResume,
  describeDependencyWait,
  isActiveDependencyWait,
} from "@/lib/dispatch/dependency-wait";
import { classifyInstructionSkip } from "@/lib/dispatch/input-stash";
import { resolveCheckUserTodo } from "@/lib/check-user-todo";
import { StashConfirmDialog } from "@/components/dashboard/input-stash";
import type { CSSProperties, ReactNode } from "react";
import {
  Archive,
  BadgeCheck,
  CircleCheck,
  CircleCheckBig,
  CircleDot,
  CircleSlash,
  Clock,
  ExternalLink,
  EyeOff,
  Forward,
  GitMerge,
  Loader2,
  Lock,
  MessageCircleQuestion,
  MessageSquare,
  Rocket,
  ScrollText,
  Star,
  X,
  ShieldAlert,
} from "lucide-react";

import { BulkReserveDock, BulkReserveEntryBar } from "@/components/dashboard/bulk-reserve-bar";
import { useCodeReviewRecommendSettings } from "@/components/dashboard/use-code-review-recommend-settings";
import { DependencyWaitBadge } from "@/components/dashboard/dependency-wait-panel";
import { ParentRunBadge, ParentRunChildBadge } from "@/components/dashboard/parent-run-section";
import { CodeReviewRepoOverview } from "@/components/dashboard/code-review-repo-overview";
import { CodeReviewResultBadges } from "@/components/dashboard/code-review-result-badges";
import { IssueAttentionLine } from "@/components/dashboard/issue-attention-line";
import { IssueSessionRuntime } from "@/components/dashboard/issue-session-runtime";
import { PullToRefreshIndicator } from "@/components/dashboard/pull-to-refresh-indicator";
import { Checkbox } from "@/components/ui/checkbox";
import { parseBulkReserveModelChoice } from "@/lib/app-settings";
import { useBulkReserve } from "@/hooks/use-bulk-reserve";
import { NightlyRunChip } from "@/components/dashboard/nightly-run-marks";
import { UserAvatar } from "@/components/dashboard/user-avatar";
import {
  QueueStepBadge,
  WorkflowStepBadge,
} from "@/components/dashboard/workflow-status-steps";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  codeReviewSummaryKey,
  useCodeReviewReports,
} from "@/hooks/use-code-review-reports";
import { useCodeReviewMergedPrCounts } from "@/hooks/use-code-review-merged-pr-counts";
import {
  buildCodeReviewRepoRows,
  reviewIntervalRanges,
  sinceLastReviewRange,
} from "@/lib/code-review-repo-overview";
import {
  canCodeReviewRepository,
  resolveSessionControlRejection,
} from "@/lib/dispatch/dispatch-job";
import {
  mergedPullRequestRangeKey,
  type MergedPullRequestRange,
} from "@/lib/github/merged-pr-range";
import { useDispatchState, type DispatchStateHandle } from "@/hooks/use-dispatch-state";
import { useIssueListScroll } from "@/hooks/use-issue-list-scroll";
import { useIssuesWorkflowRunning } from "@/hooks/use-issues-workflow-running";
import { useNow } from "@/hooks/use-now";
import { usePullToRefresh } from "@/hooks/use-pull-to-refresh";
import { describeAutoRefreshState, type AutoRefreshIntervalMs } from "@/lib/auto-refresh";
import { formatCheckUserListCount } from "@/lib/check-user-attention";
import {
  resolveIssueExecutionTarget,
  type IssueExecutionTarget,
} from "@/lib/dispatch/issue-execution-target";
import {
  describeSessionPermission,
  findSessionForIssue,
  summarizeIssueSession,
} from "@/lib/dispatch/issue-session";
import {
  buildIssueQueueStates,
  findIssueQueueState,
  type IssueQueueState,
} from "@/lib/dispatch/issue-queue-state";
import {
  describeDispatchJobWaitReason,
  summarizeDispatchQueue,
} from "@/lib/dispatch/queue-summary";
import { findPlanRequestForIssue } from "@/lib/dispatch/session-plan-request";
import {
  isPlanReviewListStateHolding,
  resolvePlanReviewListState,
} from "@/lib/dispatch/plan-review-list-state";
import { PlanReviewStateBadge } from "@/components/dashboard/plan-review-state-badge";
import { findQuestionRequestForIssue } from "@/lib/dispatch/session-question-request";
import {
  resolveIssueAttention,
  resolveIssueLaunchProgress,
  resolveSessionAttentionFlags,
  findActiveDependencyWaitSchedule,
} from "@/lib/issue-attention-state";
import { isUserManualStepTurn } from "@/lib/manual-step-turn";
import { shouldEmphasizeRemoteControl } from "@/lib/remote-control-attention";
import type { DispatchSessionView } from "@/lib/dispatch/session-state";
import { formatDateTime, formatTimeOfDay } from "@/lib/format-date-time";
import { formatRelativeDate } from "@/lib/format-relative-date";
import { closedStateLabel, resolveCloseOutcome } from "@/lib/issue-state-reason";
import {
  checkUserReason,
  isManualStepIssue,
  isApprovalPending,
  withoutCheckUserLabels,
} from "@/lib/github/approval-labels";
import {
  summarizeCodeReviewFindingProgress,
  type CodeReviewFindingProgress,
} from "@/lib/github/code-review";
import { getWorkflowStepIndex } from "@/lib/github/workflow-status";
import { resolveIssueHierarchyBadges } from "@/lib/issue-hierarchy";
import { resolveReleaseOriginBadge } from "@/lib/release-origin";
import { resolveProgressStatus, resolveReleaseLeftover } from "@/lib/issue-progress";
import { LEFTOVER_VIEW_REASON, resolveLeftoverViewReason } from "@/lib/verification-only-issue";
import {
  isPullRequestWaitingStatus,
  resolveIssuePullRequestProgress,
  type IssuePullRequestProgress,
} from "@/lib/issue-pull-request-progress";
import { selectKindLabels } from "@/lib/issue-kind-labels";
import { groupIssuesByRepository, type IssueRepositoryGroup } from "@/lib/issue-stats";
import { getLabelBadgeStyle } from "@/lib/label-color";
import {
  formatManualStepListCount,
  type ManualStepReadiness,
  type ManualStepReadinessMap,
} from "@/lib/manual-step-attention";
import {
  findScheduledRunQueuedMark,
  pickBulkReserveHost,
  resolveBulkReserveRejection,
  type BulkReserveTarget,
  type ScheduledRunQueuedMap,
} from "@/lib/nightly-run";
import {
  isQaAnswerWaiting,
  resolveQuestionState,
  type QuestionState,
} from "@/lib/question-attention";
import {
  describeSnoozeResume,
  describeSnoozeUntil,
  findActiveIssueSnooze,
  isSnoozeEnabledForList,
  type SnoozeEntry,
  type SnoozeMap,
  type SnoozeTarget,
} from "@/lib/snooze";
import { cn } from "@/lib/utils";
import type { Issue, NavViewId } from "@/types/issue";
import type { PullRequestSummary } from "@/types/pull-request";

type IssueListProps = {
  title: string;
  issues: Issue[];
  selectedIssueId: string | null;
  onSelectIssue: (issue: Issue) => void;
  /** 渡すと、確認待ちの主ボタンは詳細ではなくこちらを呼ぶ（スマホは全画面を直接開く。#6734） */
  onOpenTodo?: (issue: Issue) => void;
  /** 承認待ち・作業待ちの一覧（#6789）。ビューに関わらず「やること」のカードと「Issue」の札を出す */
  showTodo?: boolean;
  className?: string;
  style?: CSSProperties;
  showSearch?: boolean;
  showHeader?: boolean;
  /** ヘッダー直下へ差し込む枠。PCで選択中のラベル条件を出して解除させるのに使う（#4543） */
  headerExtra?: ReactNode;
  /** スマホのボトムナビ（フッター）と最後の項目が重ならないよう、フッターと同じ高さの空白を末尾に追加する（#677） */
  footerSpacing?: boolean;
  /**
   * スクロール位置を保存・復元する単位を表すキー（#773）。画面種別と絞り込み条件から作り、
   * 条件が変われば別の一覧として扱う。省略時は保存・復元を行わない。
   */
  scrollKey?: string | null;
  /**
   * リポジトリごとのグループヘッダーを挟んで表示するか（#849）。絞り込み結果に
   * リポジトリが1種類しかない場合はヘッダーを出さずフラット表示のまま扱う。
   */
  groupByRepo?: boolean;
  /**
   * 現在表示中のナビビュー。グループ化時の並び順の切り替え（#922）にのみ使う。
   * 「直近本番に反映した」ビューでは、最後に反映したリポジトリが上に来るよう
   * グループの並び順をrepositoryFullName昇順ではなくclosedAt降順にする。
   */
  view?: NavViewId;
  /**
   * 一覧の先頭（ヘッダーの下・スクロール領域の外）へ差し込む枠（#1613）。
   * 「ユーザーの確認待ち」でマージ待ちPRを並べるために使う。Issueが0件でも描く——
   * 確認すべきものが残っているのに「該当するIssueがありません」だけになると逆に読み違える。
   */
  pinnedSection?: ReactNode;
  /**
   * `pinnedSection`に並ぶ件数（#1713）。ヘッダーの「N件」へ合流させる。左メニューの
   * 「ユーザーの確認待ち」はIssueとマージ待ちPRを足した数を出しているため、ここで足さないと
   * メニューの件数と一覧の件数だけが食い違う。
   */
  pinnedCount?: number;
  /**
   * 保留中で`pinnedSection`から外したもの（#2398）。マージ待ちPull Requestを伏せたぶんで、
   * 「保留中N件」の1行を開いたときに保留中のIssueと一緒に並べる。
   *
   * **PR側に別の1行を作らない**ため、件数・期限・枠をここで受け取って合流させる。
   */
  snoozedPinned?: {
    /** 件数。ヘッダーの内訳と1行の件数へ合流させる */
    count: number;
    /** いつ戻るかを1行にまとめるための保留（`describeSnoozeResume`へ渡す） */
    entries: SnoozeEntry[];
    /** 開いたときに並べる枠 */
    section: ReactNode;
  };
  /**
   * 手作業Issue（`71.manual-step`）が、いま実行できるかどうか（#1763）。
   * 行の右上へアイコンで出し、「ユーザーの作業待ち」ではヘッダーの件数にも使う。
   *
   * **絞り込み前の全Issueを母集団に作ったものを渡す。** 一覧が自分の`issues`だけで判定すると、
   * 手作業Issueしか並ばないこのビューでは参照先の通常Issueが手元に無く、全件が
   * 「状態不明＝実行できる」になる。省略した場合はアイコンを出さない。
   */
  prerequisiteReadiness?: ManualStepReadinessMap;
  /**
   * 指摘の対応状況（#2868）を数えるための引き当て先。**絞り込み前の全Issueを渡す。**
   *
   * 「コードレビュー」ビューに並ぶのはレビューIssueだけで、指摘から起票したIssueは
   * この一覧の`issues`に入っていない。母集団が要る理由は`prerequisiteReadiness`と同じ。
   * **サーバーで数えない**のは、対応状況が動くのが起票・closeで、レビューIssueの
   * コメント件数（＝要約を取り直す合図）が変わらないため。手元のIssueで数えれば、
   * 一覧の自動更新がそのまま行の数字へ出る。省略した場合は対応状況を出さない。
   */
  codeReviewFindingIssues?: Issue[];
  /**
   * ユーザーが「いまは実施しない」として伏せた項目の引き当て表（#2398。`lib/snooze.ts`）。
   *
   * **全ビューで効かせる**（#2456）。行には保留の操作を置かない（#6652）。
   * 省略時は保留の仕組みごと出さない。
   */
  snoozes?: SnoozeMap;
  /**
   * 予約実行に積まれているIssueの引き当て表（#2866。`selectScheduledRunQueuedMarks`）。
   *
   * 積んでもラベル・ジョブ・セッションは付かないため、この表が無いと積んだ行はまだ何も指示して
   * いない行と見分けが付かない。省略時はチップを出さない。
   */
  nightlyRunQueued?: ScheduledRunQueuedMap;
  /**
   * 一覧から予約実行へまとめて積めるようにする（#3284）。**渡した画面だけ**「まとめて予約」を
   * 出す。積めたら呼ぶ（予約実行の件数・行のチップを取り直す）
   */
  onNightlyRunQueued?: () => void;
  /** 一括登録の結果バーの「予約実行を見る」。省略すると出さない */
  onOpenNightlyRun?: () => void;
  /** 保留にする・期限を付け替える（`useSnoozes`の`snooze`）。省略時は保留の扱い自体をしない（行には操作を置かず、詳細から設定する。#6652） */
  onSnooze?: (target: SnoozeTarget, until: string | null) => void;
  /** 保留を解除する（`useSnoozes`の`unsnooze`）。省略時は解除ボタンを出さない */
  onUnsnooze?: (target: SnoozeTarget) => void;
  /**
   * 確認待ち（`00.check-user`）のうち、まだエージェントが動いていて押せる操作が無いIssueのid
   * （#2174。判定は`lib/check-user-attention.ts`）。
   *
   * 左メニューの件数はこれを外した数を出すため、ヘッダーが行数のままだと数字だけが食い違う。
   * **一覧には今までどおり並べ**、ヘッダーの内訳（`2件・実行中1件`）で説明する。
   * 省略時は今までどおり行数を出す。
   *
   * **各行の進捗バッジ（`WorkflowStepBadge`）の回転にも同じ集合を使う**（#2358）。
   * 「確認待ちだがまだ動いている」を件数では実行中として扱いながら、バッジだけ止めていると、
   * 同じ画面の2か所が同じIssueについて逆のことを言うことになる。
   */
  checkUserRunningIssueIds?: ReadonlySet<string>;
  /**
   * コードレビュー（#698）を実行するダイアログを開く。「コードレビュー」ビューでだけ使う。
   *
   * このビューの起動の入口は、リポジトリ別の枠（#3092）の「コードレビューを実行」ボタンから開く
   * モーダルだけで、選んだリポジトリを渡す（#3125・#3719）。**Issueが0件でも枠は出す**——出さないと、
   * 最初の1件を作る手段が画面から無くなる。
   */
  onStartCodeReview?: (repositoryFullName: string) => void;
  /**
   * リポジトリ別の枠（#3092）が数えるレビューIssue。**状態で絞る前**の集合を渡す
   * ——一覧に並ぶのはopenだけ（#3141）なので、close済みの古いレビューも、実施の記録としては数える。
   * 省略時は一覧に並んでいるIssueだけで数える。
   */
  codeReviewIssues?: Issue[];
  /**
   * リポジトリ別の枠に載せてよいリポジトリ（左メニューで非表示にしていないもの）。
   * 省略時はレビューしたことがあるリポジトリだけを載せる。
   */
  codeReviewRepositoryFullNames?: string[];
  /**
   * 絞り込みを指定しているのに、このビューでは適用されない状態か（#1750）。
   * 判定は`hasIgnoredIssueFilters`で行い、ここは受け取った結果を注記として出すだけ。
   * 黙って無視すると、キーワードやリポジトリを選んでも件数が変わらない理由が画面から読めない。
   */
  filtersIgnored?: boolean;
  /**
   * ディスパッチの状態（#1638）。**同じ画面で既に取っているなら渡す**（#1262の取り決め）。
   * スマホのIssue一覧はヘッダーの実行状況ボタンと一覧が同じものを見るため、画面側で1回
   * 取って両方へ配っている。省略時はこの一覧が自分で取りに行く（PCの一覧は従来どおり）。
   */
  dispatch?: DispatchStateHandle;
  /**
   * 一覧を下へ引っ張ったときに実行する更新（#1893）。**渡した画面でだけ有効になる。**
   * 引っ張るという操作はタッチにしか無く、PCの一覧は渡さないので今までどおり。
   */
  onPullToRefresh?: () => Promise<unknown> | void;
  /**
   * 最終取得時刻（ISO8601）。未取得・渡さない場合は出さない（#1797）。
   * PR一覧・ブランチ画面と同じ「◯件 ・ HH:MM時点」の形でヘッダーに出す。
   */
  fetchedAt?: string | null;
  /**
   * 自動更新の間隔（#1797）。`null`＝自動更新しない。**渡した一覧だけがヘッダーに状態を出す**
   * ——取り直しを持たない一覧（Issue詳細から開く小さな一覧など）に「手動更新のみ」と
   * 出しても、押す手段が無いことしか伝わらない。
   */
  autoRefreshIntervalMs?: AutoRefreshIntervalMs;
  /**
   * 取得済みのopenなPull Request（#2816）。**この一覧は自分で取りに行かない。**
   *
   * 「developへマージ」段の行に「CI実行中」「Claudeがレビュー中」といった添える字を出すために
   * 使う。同じものを画面側（`issue-deck-shell.tsx`）が左メニューの件数のために既に取って
   * いるので、そこから配る（`dispatch`と同じ取り決め。#1262）。渡さなければ従来どおり
   * 「developへマージ」とだけ出る。
   */
  pullRequests?: PullRequestSummary[];
};

function IssueStateIcon({ issue }: { issue: Issue }) {
  if (issue.state === "open") {
    return <CircleDot className="size-3 shrink-0 text-green-600" aria-label="Open" />;
  }
  const label = closedStateLabel(issue);
  const outcome = resolveCloseOutcome(issue);
  if (outcome?.category === "elsewhere") {
    return <Forward className="size-3 shrink-0 text-blue-600" aria-label={label} />;
  }
  if (outcome?.category === "skipped") {
    return <EyeOff className="size-3 shrink-0 text-muted-foreground" aria-label={label} />;
  }
  if (outcome?.category === "declined") {
    return <CircleSlash className="size-3 shrink-0 text-muted-foreground" aria-label={label} />;
  }
  // 種別が分からないものは、完了の色にしない
  const color = outcome ? "text-purple-600" : "text-muted-foreground";
  return <CircleCheck className={cn("size-3 shrink-0", color)} aria-label={label} />;
}

/**
 * 前提条件がそろっているか（#1763。#2003で手作業Issue以外にも出すようにした）。
 * Issue詳細の「前提条件の状況」（#1705）と同じ判定・同じ配色（emerald／sky）で、
 * 一覧のまま「どれをいま進められるか」が分かるようにする。
 *
 * **待ちは青（依存先を待っている・操作不要）。** amberは「あなたの操作待ち」（`00.check-user`）の色で、
 * 詳細の作業サマリーと同じ語彙にそろえている（#4524）。
 *
 * **前提を書いていないIssueには何も出ない**（`computeIssuePrerequisiteReadiness`が載せない）。
 * 全行にアイコンが並ぶと、前提待ちの橙が埋もれる。
 *
 * 説明は`title`（PCのホバー）と`aria-label`に持たせる。スマホはホバーできないため、
 * 内訳はヘッダーの件数（`formatManualStepListCount`）とIssue詳細が担う。
 */
/**
 * 完了の確認コマンドが定期巡回で通った印（#2008）。
 *
 * **前提条件の印（`ManualStepReadinessIcon`）とは別に出す。** あちらは「いま実行してよいか」、
 * こちらは「もう実行し終えているかもしれない」で、答えている問いが違う。手作業Issueの色である
 * violet（`71.manual-step`ラベルと同じ）を使い、前提の緑・橙と読み違えないようにする。
 */
function ManualStepVerifiedIcon({ verifiedAt }: { verifiedAt: string | null }) {
  if (!verifiedAt) return null;
  const label = `完了済みの可能性（${formatDateTime(verifiedAt)}の巡回で確認コマンドがすべて成功）`;
  return (
    <span title={label} className="flex shrink-0 items-center">
      <BadgeCheck
        className="size-3.5 text-violet-600 dark:text-violet-400"
        aria-label={label}
      />
    </span>
  );
}

function ManualStepReadinessIcon({ readiness }: { readiness: ManualStepReadiness | undefined }) {
  if (!readiness) return null;
  const Icon = readiness.ready ? CircleCheckBig : Clock;
  return (
    <span title={readiness.message} className="flex shrink-0 items-center">
      <Icon
        className={cn(
          "size-3.5",
          readiness.ready
            ? "text-emerald-600 dark:text-emerald-400"
            : "text-sky-600 dark:text-sky-400",
        )}
        aria-label={readiness.ready ? "前提条件がそろっている" : "依存先を待っている・操作不要"}
      />
    </span>
  );
}

/**
 * 質問Issueの状態ラベル（#1796）。**「質問」ビューに限らず、質問Issueが並ぶ行すべてに出す。**
 * 状態はIssue自体の性質で、どのビューから見ても同じものだから。
 *
 * 読み終わったもの（`confirmed`）と質問以外（null）には何も出さない——一覧の大半を占める
 * 通常のIssueにまでバッジが増えると、隣に並ぶ他のバッジが読めなくなる。
 *
 * **回答待ちだけは質問Issue以外にも出し、アイコンを回す**（#2309）。判定を`waiting`
 * （`isQaAnswerWaiting`）で受け取るのは、「質問する」ボタンが通常のIssueのコメント欄にも
 * あるため（`resolveQuestionState`の`waiting`はタイトルが質問Issueの形のものしか通さない）。
 * 回すのは待っているのが処理だから——**承認待ち（琥珀）は人を待っているので回さない**
 * （`WorkflowStepBadge`の明滅と同じ使い分け）。未確認も回さない。
 */
function QuestionStateBadge({
  state,
  waiting,
}: {
  state: QuestionState | null;
  /** 回答待ちか（`isQaAnswerWaiting`の結果。質問Issueに限らない） */
  waiting: boolean;
}) {
  if (!waiting && state !== "unconfirmed") return null;
  return (
    <span
      title={
        waiting
          ? "質問を投げたところで、まだ回答が届いていません"
          : "回答が届いていますが、まだ開いていません"
      }
      className={cn(
        "flex items-center gap-1 rounded-full px-1.5 py-0.5 text-xs font-medium ring-1 ring-inset",
        waiting
          ? "bg-blue-500/15 text-blue-700 ring-blue-500 dark:text-blue-400"
          : "bg-amber-500/15 text-amber-700 ring-amber-500 dark:text-amber-400",
      )}
    >
      {waiting && <Loader2 className="size-3 animate-spin" />}
      {waiting ? "回答待ち" : "未確認"}
    </span>
  );
}

/**
 * 本番リリースの処理が作ったIssueの目印（#5844）。状態ピル（「未着手」など）の右に同じ行で並べ、
 * 行の高さを増やさない。狭い幅では文字だけを切り詰め、全文は`title`に持たせる
 */
function ReleaseOriginBadge({ badge }: { badge: { label: string; title: string } }) {
  return (
    <span
      title={badge.title}
      aria-label={badge.title}
      className="inline-flex min-w-0 items-center gap-1 rounded px-1.5 py-0.5 font-medium whitespace-nowrap bg-sky-500/10 text-sky-700 ring-1 ring-inset ring-sky-500/40 dark:text-sky-300"
    >
      <Rocket className="size-3 shrink-0" aria-hidden />
      <span className="truncate">{badge.label}</span>
    </span>
  );
}

// グループ表示中は各行のリポジトリ名表示がヘッダーと重複するため省略する（#849）
function GroupHeader({ group }: { group: IssueRepositoryGroup }) {
  return (
    <div className="flex items-center gap-1.5 border-b bg-muted/50 px-4 py-1 text-xs font-semibold text-muted-foreground">
      <span className="truncate">{group.repositoryFullName.split("/")[1]}</span>
      {group.repositoryArchived && <Archive className="size-3 shrink-0" aria-label="アーカイブ済み" />}
      {group.repositoryPrivate && <Lock className="size-3 shrink-0" aria-label="プライベート" />}
      <span className="ml-auto shrink-0">{group.issues.length}件</span>
    </div>
  );
}

/**
 * 一覧の上に並ぶ「〜が n件あります。」の入口バー（手作業アシスタント）で
 * 共有する見た目。
 *
 * **入りきらないときは折り返す**（#2107）。以前は1行固定の`flex`で、右のバッジ・ボタンだけに
 * `shrink-0`が付いていた。中央カラムは手で狭められる（#381）ため、縮められるものが左の
 * `flex-1`のテキストしか無くなり、幅0まで潰れて1文字ずつ縦に並ぶ。右が「自動実行 n / m」
 * バッジとボタンの2つになる手作業のバーで最初に起きる。
 *
 * - `flex-wrap`＋テキストの`basis-48`（12rem）で、テキストが読める幅を切ったらボタン側が
 *   次の行へ落ちる。**基準幅を与えるのが肝**で、`flex-1`（`basis-0%`）のままだと
 *   テキストは幅0まで縮むだけで折り返しの合図にならない
 * - 伸ばす指定は`flex-1`ではなく`grow`にする。`flex-1`は`flex`ショートハンドなので
 *   `basis-48`と同じ`flex-basis`を奪い合い、どちらが勝つかがTailwindのCSS出力順に依存する
 *   （いまの版は`basis-*`が後に出るので効くが、順が変われば黙って1文字ずつに戻る）。
 *   `grow`は`flex-grow`だけを触るので競合しない
 * - 落ちたボタン側は`ml-auto`で右端に残す。左端に来ると本文と縦に並び、押す場所が読みにくい
 * - 幅に余裕があるときの見た目は従来どおり（1行・テキスト左・ボタン右）
 */
const COUNT_BAR_CLASS = "flex flex-wrap items-center gap-x-2 gap-y-1 border-b px-4 py-1";
const COUNT_BAR_TEXT_CLASS = "min-w-0 grow basis-48 text-xs text-muted-foreground";
const COUNT_BAR_ACTIONS_CLASS = "ml-auto flex shrink-0 items-center gap-2";

/**
 * 1件も並ばないときの文言（#3165）。**置く場所が2つある**ので、文言と見た目をここで1つにする。
 *
 * 先頭に固定するもの（マージ待ちPull Request・保留中の1行）が何も無ければ、今までどおり
 * スクロール領域の外で縦中央に出す（`flex-1`を足す）。あるときは`<ul>`の中の1行として、
 * 固定していたものの下に出す——縦中央に置くと、その上に並んでいるものと重なって見える。
 */
const EMPTY_MESSAGE = "該当するIssueがありません";
const EMPTY_MESSAGE_CLASS =
  "flex items-center justify-center p-8 text-center text-sm text-muted-foreground";

export function IssueList({
  title,
  issues: allIssues,
  selectedIssueId,
  onSelectIssue,
  onOpenTodo,
  showTodo = false,
  className,
  style,
  showSearch = true,
  showHeader = true,
  headerExtra,
  footerSpacing = false,
  scrollKey = null,
  groupByRepo = false,
  view,
  pinnedSection,
  pinnedCount = 0,
  snoozedPinned,
  prerequisiteReadiness,
  codeReviewFindingIssues,
  snoozes,
  nightlyRunQueued,
  onNightlyRunQueued,
  onOpenNightlyRun,
  onSnooze,
  onUnsnooze,
  checkUserRunningIssueIds,
  onStartCodeReview,
  codeReviewIssues,
  codeReviewRepositoryFullNames,
  filtersIgnored = false,
  dispatch: injectedDispatch,
  onPullToRefresh,
  fetchedAt = null,
  autoRefreshIntervalMs,
  pullRequests,
}: IssueListProps) {
  // 現在時刻(epoch ms)。保留の期限判定と相対時刻の表示が同じ値を見る（#2398・#1891）
  const now = useNow();
  /**
   * 「いまは実施しない」として伏せた行を一覧から外す（#2398・#2456）。
   *
   * **効かせるのはIssue一覧のすべてのビュー**（#2456）。#2398では要対応の2ビュー
   * （`check-user`・`manual-step`）だけに限っていたが、「すべてのIssue」に並んだままだと
   * 保留にしても日常的に見る一覧からは減らず、伏せた意味が半分しか無かった。
   * **伏せたものがどこにも出てこなくなる**という#2398の懸念は、どのビューでも
   * 一覧の上の1行から「表示」で開けることで担保する。
   *
   * **左メニューの件数（`computeNavCountsForFilters`）と同じ判定**なので、メニューの
   * 数字と並んでいる行数は食い違わない。伏せたぶんはヘッダーの内訳（`2件・保留中1件`）と、
   * 一覧の上に出す「保留中がN件あります」の1行で読める。
   *
   * 判定そのものは`lib/snooze.ts`（`isSnoozeEnabledForList`）が持つ——同じ条件が
   * スマホの一覧（`mobile-issue-list-screen.tsx`）にもあり、片方だけ直すと
   * ヘッダーの数字と並ぶ行数が食い違う。
   */
  const snoozeEnabled = isSnoozeEnabledForList(snoozes, onSnooze);
  /**
   * 「コードレビュー」ビューでリポジトリ別の枠（#3092）から選んだリポジトリ。
   * **このビューは上部の絞り込みが効かない作り**（#1750）なので、URLの絞り込みには載せず
   * この一覧の中だけで持つ。他のビューへ移ったら効かせない。
   */
  const [codeReviewRepository, setCodeReviewRepository] = useState<string | null>(null);
  const activeCodeReviewRepository = view === "code-review" ? codeReviewRepository : null;
  const scopedIssues = useMemo(
    () =>
      activeCodeReviewRepository === null
        ? allIssues
        : allIssues.filter((issue) => issue.repositoryFullName === activeCodeReviewRepository),
    [allIssues, activeCodeReviewRepository],
  );
  const { issues, snoozedIssues } = useMemo(() => {
    if (!snoozeEnabled || !snoozes) return { issues: scopedIssues, snoozedIssues: [] as Issue[] };
    const listed: Issue[] = [];
    const snoozed: Issue[] = [];
    for (const issue of scopedIssues) {
      (findActiveIssueSnooze(snoozes, issue, now) ? snoozed : listed).push(issue);
    }
    return { issues: listed, snoozedIssues: snoozed };
  }, [scopedIssues, snoozes, snoozeEnabled, now]);
  // 保留中の行を開いているか。**既定はたたむ**——伏せたものを見に来るのは解除するときだけで、
  // 開いたままにすると件数から外した意味が薄れる
  const [isSnoozedOpen, setIsSnoozedOpen] = useState(false);
  // 伏せたIssueとマージ待ちPRを合わせた件数と期限。**1行にまとめて出す**ので、ここで合流させる
  const snoozedTotal = snoozedIssues.length + (snoozedPinned?.count ?? 0);
  const snoozedEntries = useMemo(() => {
    const fromIssues = snoozes
      ? snoozedIssues.flatMap((issue) => {
          const entry = findActiveIssueSnooze(snoozes, issue, now);
          return entry ? [entry] : [];
        })
      : [];
    return [...fromIssues, ...(snoozedPinned?.entries ?? [])];
  }, [snoozedIssues, snoozes, snoozedPinned, now]);
  // Issueが0件でも`<ul>`（スクロール領域）を描く必要があるか（#3165）。先頭に固定していた
  // ものは`<ul>`の中へ移したので、`<ul>`ごと消すとそれらまで消える
  const hasPinnedRows = Boolean(pinnedSection) || (snoozeEnabled && snoozedTotal > 0);

  // 実行先の解決（#1262）。`GET /api/dispatch`は一覧ぶんをまとめて返すので、Issueの件数に
  // 関わらず取得は1本で足りる。**Actionsの実行を期待できないIssueをポーリングから外す**ため、
  // ポーリングのフックより先に求める必要がある。
  const ownDispatch = useDispatchState(injectedDispatch === undefined);
  const dispatch = injectedDispatch ?? ownDispatch;
  const executionTargetByIssueId = useMemo(() => {
    const map = new Map<string, IssueExecutionTarget>();
    for (const issue of issues) {
      map.set(
        issue.id,
        resolveIssueExecutionTarget({
          repositoryFullName: issue.repositoryFullName,
          issueNumber: issue.number,
          labels: issue.labels,
          jobs: dispatch.jobs,
          sessions: dispatch.sessions,
        }),
      );
    }
    return map;
  }, [issues, dispatch.jobs, dispatch.sessions]);
  // セッション（#1264）。添える文言（入力待ち・終了・異常終了）と、バッジの外周を回すかどうか
  // （#1439）の両方をバッジ側がここから決める
  const sessionByIssueId = useMemo(() => {
    const map = new Map<string, DispatchSessionView>();
    for (const issue of issues) {
      const session = findSessionForIssue(
        dispatch.sessions,
        issue.repositoryFullName,
        issue.number,
      );
      if (session) map.set(issue.id, session);
    }
    return map;
  }, [issues, dispatch.sessions]);
  // 実行が始まる前の状態（#2449）。積んだ直後のIssueは進捗Statusが`Ready`のままで右上の
  // 進捗バーが描かれず、行が押す前とまったく同じに見えていた。**Issueの件数に関わらず
  // 組み立ては1回**で、行ごとにジョブ一覧を走査し直さない
  const queueStateByIssueId = useMemo(() => {
    // 並べ替えは実行キューの要約に任せる（#2449）。同じ規則をここで書き直すと、
    // ポップオーバーの並びと一覧の番号が同じ画面で食い違いうる
    const states = buildIssueQueueStates(
      summarizeDispatchQueue(dispatch.jobs, dispatch.concurrency),
    );
    const map = new Map<string, IssueQueueState>();
    if (states.size === 0) return map;
    for (const issue of issues) {
      const state = findIssueQueueState(states, issue.repositoryFullName, issue.number);
      if (state) map.set(issue.id, state);
    }
    return map;
  }, [issues, dispatch.jobs, dispatch.concurrency]);
  // 計画への返事待ち（#2061）。**待っている行だけ「計画を承認」を出す**ための集合で、
  // 押した先はアプリの中（そのIssueを開くと上部に計画パネルが出る）
  const planPendingIssueIds = useMemo(() => {
    const ids = new Set<string>();
    // **テストの差し込みや古い応答では欠けうる**ので、無ければ「待っているものは無い」として読む
    const requests = dispatch.planRequests ?? [];
    if (requests.length === 0) return ids;
    for (const issue of issues) {
      const request = findPlanRequestForIssue(
        requests,
        issue.repositoryFullName,
        issue.number,
      );
      if (request?.status === "WAITING") ids.add(issue.id);
    }
    return ids;
  }, [issues, dispatch.planRequests]);
  // 質問への回答待ち（#2189）。計画の返事待ちと同じで、**待っている行だけ「質問に答える」を
  // 出す**（押した先はアプリの中で、そのIssueを開くと上部に回答パネルが出る）
  // 手作業セッションのコマンドの承認（#6678）。質問とは別の文言で出す（#6754）
  const commandPendingIssueIds = useMemo(() => {
    const approvals = dispatch.commandApprovals ?? [];
    return new Set(
      issues
        .filter(
          (issue) =>
            findCommandApprovalsForIssue(approvals, issue.repositoryFullName, issue.number).length > 0,
        )
        .map((issue) => issue.id),
    );
  }, [issues, dispatch.commandApprovals]);
  const questionPendingIssueIds = useMemo(() => {
    const ids = new Set<string>();
    const requests = dispatch.questionRequests ?? [];
    if (requests.length === 0) return ids;
    for (const issue of issues) {
      const request = findQuestionRequestForIssue(
        requests,
        issue.repositoryFullName,
        issue.number,
      );
      if (request?.status === "WAITING") ids.add(issue.id);
    }
    return ids;
  }, [issues, dispatch.questionRequests]);
  /**
   * 「developへマージ」段の内訳（#2816）。**PRを待っている段のIssueだけ**引き当てる。
   *
   * PR一覧は`linkedIssueNumbers`（headブランチ名・タイトル・本文から推定した対応Issue）を
   * 持っているので、そこから逆に引く。1件のIssueに複数のPRがぶら下がることがあるため、
   * どれを見るかの判定は`resolveIssuePullRequestProgress`に任せる。
   */
  const pullRequestProgressByIssueId = useMemo(() => {
    const map = new Map<string, IssuePullRequestProgress>();
    if (!pullRequests || pullRequests.length === 0) return map;
    const waiting = issues.filter((issue) =>
      isPullRequestWaitingStatus(resolveProgressStatus(issue)),
    );
    if (waiting.length === 0) return map;
    // 行ごとにPR一覧を走査し直さないよう、対応Issueごとの索引を1回だけ作る
    const byIssueKey = new Map<string, PullRequestSummary[]>();
    for (const pullRequest of pullRequests) {
      for (const number of pullRequest.linkedIssueNumbers) {
        const key = `${pullRequest.repositoryFullName}#${number}`;
        const bucket = byIssueKey.get(key);
        if (bucket) bucket.push(pullRequest);
        else byIssueKey.set(key, [pullRequest]);
      }
    }
    for (const issue of waiting) {
      const linked = byIssueKey.get(`${issue.repositoryFullName}#${issue.number}`);
      if (!linked) continue;
      const progress = resolveIssuePullRequestProgress(linked);
      if (progress) map.set(issue.id, progress);
    }
    return map;
  }, [issues, pullRequests]);
  const actionsUnexpectedIssueIds = useMemo(() => {
    const ids = new Set<string>();
    for (const [id, target] of executionTargetByIssueId) {
      if (!target.expectsActionsRun) ids.add(id);
    }
    return ids;
  }, [executionTargetByIssueId]);
  const runningByIssueId = useIssuesWorkflowRunning(issues, actionsUnexpectedIssueIds);
  /**
   * 行に出すレビュー結果（#2855）。**「コードレビュー」ビューを開いている間だけ**引く。
   *
   * 結果はレビューIssueのコメントにしか無く、行のバッジのためだけに他のビューでも引くと、
   * 並んでいるIssueの数だけGitHubを叩くことになる。ここでフックを呼んでいるのは、PC・スマホの
   * どちらの一覧もこのコンポーネントを通るため（`useIssuesWorkflowRunning`と同じ理由）。
   */
  // **リポジトリで絞る前の集合で引く**（#3092）。絞った集合で引くと、選択を切り替えるたびに
  // 引き直しになり、枠の「結果待ち」の印も選んだリポジトリ以外から消える
  const { summaries: codeReviewSummaries } = useCodeReviewReports(
    allIssues,
    view === "code-review",
  );
  /**
   * 指摘の対応状況（#2868）。**要約に入っているのは指摘の見出しだけ**で、それが
   * Issueになったか・closeされたかは手元のIssueから数える（`summarizeCodeReviewFindingProgress`）。
   * 起票済みの判定はIssue詳細のパネル（「#123 として起票済み」）と同じ規則。
   */
  const codeReviewProgress = useMemo(() => {
    const progressByKey = new Map<string, CodeReviewFindingProgress>();
    if (!codeReviewFindingIssues || codeReviewSummaries.size === 0) return progressByKey;
    for (const issue of issues) {
      const summary = codeReviewSummaries.get(codeReviewSummaryKey(issue));
      if (!summary) continue;
      const progress = summarizeCodeReviewFindingProgress({
        findingTitles: summary.findingTitles,
        issues: codeReviewFindingIssues,
        repositoryFullName: issue.repositoryFullName,
      });
      if (progress) progressByKey.set(codeReviewSummaryKey(issue), progress);
    }
    return progressByKey;
  }, [issues, codeReviewSummaries, codeReviewFindingIssues]);
  /**
   * リポジトリ別の枠（#3092）の行。「結果待ち」は一覧の行のバッジと同じ要約から読む
   * （一覧に並ばないclose済みのレビューは要約が無く、結果待ちとしては出ない）。
   */
  const codeReviewRecommend = useCodeReviewRecommendSettings(view === "code-review");
  const codeReviewRepoRows = useMemo(() => {
    if (view !== "code-review" || now === null) return [];
    const reviewIssues = codeReviewIssues ?? allIssues;
    return buildCodeReviewRepoRows({
      reviewIssues,
      repositoryFullNames:
        codeReviewRepositoryFullNames ??
        [...new Set(reviewIssues.map((issue) => issue.repositoryFullName))],
      canRun: (repositoryFullName) => canCodeReviewRepository(dispatch.hosts, repositoryFullName),
      // 白抜き（結果待ち）は順番待ち・実行中だけ（#4116）。失敗・状態不明を「待っている」に見せない
      isPending: (issue) => {
        const summary = codeReviewSummaries.get(codeReviewSummaryKey(issue));
        if (summary?.runStatus) {
          return summary.runStatus === "queued" || summary.runStatus === "running";
        }
        return summary?.state === "pending";
      },
      now,
      staleDays: codeReviewRecommend?.days,
    });
  }, [
    view,
    now,
    codeReviewRecommend?.days,
    codeReviewIssues,
    allIssues,
    codeReviewRepositoryFullNames,
    dispatch.hosts,
    codeReviewSummaries,
  ]);
  /** 選んだリポジトリの行。レビュー1件ごとの「前回から PR n件」の期間はここから作る */
  const selectedCodeReviewRepoRow =
    codeReviewRepoRows.find((row) => row.repositoryFullName === activeCodeReviewRepository) ??
    null;
  const codeReviewIntervalRanges = useMemo(
    () =>
      selectedCodeReviewRepoRow
        ? reviewIntervalRanges(selectedCodeReviewRepoRow)
        : new Map<string, MergedPullRequestRange>(),
    [selectedCodeReviewRepoRow],
  );
  const codeReviewRangeKeys = useMemo(() => {
    const keys: string[] = [];
    for (const row of codeReviewRepoRows) {
      const range = sinceLastReviewRange(row);
      if (range) keys.push(mergedPullRequestRangeKey(range));
    }
    for (const range of codeReviewIntervalRanges.values()) {
      keys.push(mergedPullRequestRangeKey(range));
    }
    return keys;
  }, [codeReviewRepoRows, codeReviewIntervalRanges]);
  const mergedPrCounts = useCodeReviewMergedPrCounts(codeReviewRangeKeys);
  const sinceLastMergedPrCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const row of codeReviewRepoRows) {
      const range = sinceLastReviewRange(row);
      const count = range ? mergedPrCounts.counts.get(mergedPullRequestRangeKey(range)) : undefined;
      if (count !== undefined) counts.set(row.repositoryFullName, count);
    }
    return counts;
  }, [codeReviewRepoRows, mergedPrCounts.counts]);
  /** 行に出す「前回から PR n件」。`null`はそのリポジトリで最初のレビュー（「初回」と出す） */
  function describeCodeReviewInterval(issue: Issue): string | null {
    if (!selectedCodeReviewRepoRow) return null;
    if (!selectedCodeReviewRepoRow.reviews.some((review) => review.issueId === issue.id)) {
      return null;
    }
    const range = codeReviewIntervalRanges.get(issue.id);
    if (!range) return "初回";
    const count = mergedPrCounts.counts.get(mergedPullRequestRangeKey(range));
    if (count !== undefined) return `前回から PR ${count}件`;
    return mergedPrCounts.loading ? "前回から PR …" : null;
  }
  // 押した行を即座にハイライトするための楽観表示（#1597）。選択の正はURLクエリ
  // （`?issue=`）で、その更新はReactのトランジション＝低優先度の更新として入るため、
  // 右カラム（IssueDetail・プロパティパネル）の再描画が終わるまでハイライトが動かない。
  // ここは行のクリックで直接（緊急の更新として）持ち、正の選択が追いついたら捨てる。
  const [optimisticSelectedId, setOptimisticSelectedId] = useState<string | null>(null);
  // 正の選択が変わったら楽観表示は用済み。別経路（確認待ちトースト・本文中のIssueリンク）で
  // 選択が変わった場合も、こちらが古い行を指し続けないようここで揃える。effectで同期すると
  // 描画が1回余分に走るため、レンダー中に比較して更新する（topbar.tsxの検索欄と同じ形）。
  const [syncedSelectedIssueId, setSyncedSelectedIssueId] = useState(selectedIssueId);
  if (selectedIssueId !== syncedSelectedIssueId) {
    setSyncedSelectedIssueId(selectedIssueId);
    setOptimisticSelectedId(null);
  }
  const highlightedIssueId = optimisticSelectedId ?? selectedIssueId;

  const itemRefs = useRef(new Map<string, HTMLLIElement>());
  const listRef = useRef<HTMLUListElement>(null);
  // 引っ張って更新（#1893）。タッチを受けるのは一覧を包む枠で、スクロール位置は<ul>から見る
  // （0件のときは<ul>ごと消えるため、<ul>に直接付けると空の一覧で引っ張れなくなる）
  const pullContainerRef = useRef<HTMLDivElement>(null);
  const pull = usePullToRefresh({
    containerRef: pullContainerRef,
    scrollRef: listRef,
    onRefresh: onPullToRefresh,
  });
  const issueIds = useMemo(() => issues.map((issue) => issue.id), [issues]);

  // 一覧が再マウントされた直後（Issue詳細から戻ってきた等）に、直前まで見ていた位置へ戻す。
  // scrollIntoView()は祖先のoverflow-hiddenコンテナ（ヘッダー等を含む）まで巻き込んで
  // スクロールさせてしまうため使わず、<ul>自身のscrollTopのみを直接操作する。
  useIssueListScroll({ scrollKey, issueIds, selectedIssueId, listRef, itemRefs });

  // リポジトリが1種類しかない場合（絞り込みで単一リポジトリのときなど）はヘッダーを
  // 出す意味がないため、フラット表示のまま扱う。
  const repoGroups = useMemo(
    () =>
      groupByRepo
        ? groupIssuesByRepository(issues, { sortByLatestClosedAt: view === "recently-merged" })
        : null,
    [groupByRepo, issues, view],
  );
  const isGrouped = Boolean(repoGroups && repoGroups.length > 1);

  // 「ユーザーの作業待ち」だけは、左メニューと同じ「いま実行できる件数」を先に出し、
  // 差である前提待ちを添える（#1763）。「質問」は総数に未確認の内訳を添える（#1796。
  // 左メニューの数字は総数のままで、色でしか未確認の有無が出ないため）。
  // 「ユーザーの確認待ち」も同じ形で、実行中のぶんを差として添える（#2174）。
  // 他のビューは今までどおり並んでいる行数。
  const listedCount = issues.length + pinnedCount;
  const checkUserRunningCount =
    view === "check-user" && checkUserRunningIssueIds
      ? issues.filter((issue) => checkUserRunningIssueIds.has(issue.id)).length
      : 0;
  const countLabel =
    (view === "manual-step" && prerequisiteReadiness
      ? formatManualStepListCount(issues, prerequisiteReadiness, snoozedTotal)
      : null) ??
    formatCheckUserListCount(listedCount, checkUserRunningCount, snoozedTotal) ??
    `${listedCount}件`;

  /**
   * 保留中の行（#2398）。**通常の行より情報を削る**——ここに来るのは解除するときだけで、
   * 進捗バッジや実行の導線を並べると「伏せた」ようには見えない。
   */
  function renderSnoozedRow(issue: Issue) {
    const entry = snoozes ? findActiveIssueSnooze(snoozes, issue, now) : null;
    return (
      <li key={issue.id} className="border-b last:border-b-0">
        <div className="flex flex-col gap-1.5 px-4 py-2.5">
          <div className="flex items-center justify-between gap-2">
            <button
              type="button"
              onClick={() => onSelectIssue(issue)}
              className="min-w-0 flex-1 text-left"
            >
              <span className="block truncate text-xs text-muted-foreground">
                {issue.repositoryFullName.split("/")[1]}
              </span>
              <span className="line-clamp-2 text-sm text-muted-foreground">
                #{issue.number} {issue.title}
              </span>
            </button>
            <span className="flex shrink-0 items-center gap-1.5">
              <Badge variant="outline" className="gap-1 text-muted-foreground">
                <Clock className="size-3" />
                {describeSnoozeUntil(entry?.until ?? null, now)}
              </Badge>
              {onUnsnooze && (
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() =>
                    onUnsnooze({
                      kind: "issue",
                      repositoryFullName: issue.repositoryFullName,
                      number: issue.number,
                    })
                  }
                >
                  保留を解除
                </Button>
              )}
            </span>
          </div>
        </div>
      </li>
    );
  }

  // 一覧からの一括予約（#3284・#3296）。未着手以外では着手済み・本番反映待ちのIssueまで
  // 選べてしまうため、入口・選択状態ともに未着手ビューだけに限定する。
  const bulk = useBulkReserve({ onQueued: onNightlyRunQueued });
  const bulkAvailable = onNightlyRunQueued !== undefined && view === "not-started";
  const bulkActive = bulkAvailable && bulk.active;
  // 選んだモデルのエージェント。Codexなら、Codexを使えるサブPCのあるリポジトリだけ選べる（#3438）
  const bulkAgent = bulk.model?.agent ?? "claude";
  /** 「一括予約の初期モデル」設定を読んでから選択モードへ入る（設定を変えた直後でも古い値にならない） */
  async function startBulk() {
    let initial = null;
    try {
      const res = await fetch("/api/nightly-run/settings", { cache: "no-store" });
      if (res.ok) {
        const json = (await res.json()) as { nextWindow?: { bulkModel?: string } };
        initial = parseBulkReserveModelChoice(json.nextWindow?.bulkModel ?? "") ?? null;
      }
    } catch {
      // 読めなければ「設定に従う」から始める
    }
    bulk.start(initial);
  }
  /** その行を一括予約へ選べない理由。選べるなら`null`（積める判定は「実装を開始」と同じ関数を通す） */
  function bulkRejectionFor(issue: Issue): string | null {
    return resolveBulkReserveRejection({
      state: issue.state,
      labels: issue.labels,
      alreadyQueued: findScheduledRunQueuedMark(nightlyRunQueued, issue.id) !== null,
      isActive:
        queueStateByIssueId.has(issue.id) ||
        Boolean(runningByIssueId[issue.id]?.isRunning) ||
        (checkUserRunningIssueIds?.has(issue.id) ?? false),
      hasHost: pickBulkReserveHost(dispatch.hosts, issue.repositoryFullName, bulkAgent) !== null,
      agent: bulkAgent,
    });
  }
  const bulkSelectableIssues = bulkActive
    ? issues.filter((issue) => bulkRejectionFor(issue) === null)
    : [];
  const bulkSelectedTargets: BulkReserveTarget[] = bulkActive
    ? bulkSelectableIssues
        .filter((issue) => bulk.selected.has(issue.id))
        .map((issue) => ({
          issueId: issue.id,
          repositoryFullName: issue.repositoryFullName,
          number: issue.number,
          host: pickBulkReserveHost(dispatch.hosts, issue.repositoryFullName, bulkAgent) ?? "",
        }))
    : [];
  const bulkHostNames = [...new Set(bulkSelectedTargets.map((target) => target.host))];

  // 確認待ちのカードから依存待ちを再開する（#6718）。詳細の「作業を再開」と同じ操作を呼ぶ
  const [stashIssueId, setStashIssueId] = useState<string | null>(null);
  const [todoErrors, setTodoErrors] = useState<ReadonlyMap<string, string>>(new Map());
  function stashContextFor(issue: Issue) {
    const wait = (dispatch.dependencyWaits ?? []).find(
      (w) =>
        w.repositoryFullName === issue.repositoryFullName &&
        w.issueNumber === issue.number &&
        isActiveDependencyWait(w),
    );
    if (!wait || wait.status !== "RESUME_FAILED") return null;
    if (!classifyInstructionSkip(wait.failureReason).canStash) return null;
    const session = (dispatch.sessions ?? []).find(
      (s) => s.repositoryFullName === issue.repositoryFullName && s.issueNumber === issue.number,
    );
    if (!session) return null;
    const host = (dispatch.hosts ?? []).find((h) => h.name === session.host);
    const rejection = resolveSessionControlRejection({
      host,
      session,
      kind: "INSTRUCTION",
      stashInput: true,
      hasActiveControlJob: false,
    });
    return rejection === null ? { wait, session } : null;
  }
  async function resumeDependencyWait(issueId: string, waitId: string, stashInput?: boolean) {
    setTodoErrors((current) => new Map([...current].filter(([key]) => key !== issueId)));
    const result = await dispatch.controlDependencyWait({
      id: waitId,
      action: "resume",
      ...(stashInput ? { stashInput: true } : {}),
    });
    const message = result.ok ? describeResumeNotStarted(result.wait) : result.message;
    if (message) setTodoErrors((current) => new Map(current).set(issueId, message));
  }

  function renderIssueRow(issue: Issue, showRepoName: boolean) {
    const bulkRejection = bulkActive ? bulkRejectionFor(issue) : null;
    const bulkChecked = bulkActive && bulk.selected.has(issue.id);
    const bulkFailure = bulkActive ? (bulk.failures.get(issue.id) ?? null) : null;
    const issueSession = sessionByIssueId.get(issue.id) ?? null;
    // 実装セッションの依存待ち（#4321）。待機は「実装中」「ユーザー確認待ち」ではなく専用の印で出す
    const dependencyWait =
      (dispatch.dependencyWaits ?? []).find(
        (w) =>
          w.repositoryFullName === issue.repositoryFullName &&
          w.issueNumber === issue.number &&
          isActiveDependencyWait(w),
      ) ?? null;
    // 親Issueの自動実行（#4536）。進行中・一時停止中・要対応を、親の行に1つの印で出す
    const parentRun =
      (dispatch.parentRuns ?? []).find(
        (r) => r.repositoryFullName === issue.repositoryFullName && r.issueNumber === issue.number,
      ) ?? null;
    // 実行中は一覧から保留にして処理を隠せないようにする（#2610）。GitHub Actionsと
    // ローカルエージェントの判定は、それぞれ既存の一覧用の状態をそのまま使う。
    const isRunning =
      Boolean(runningByIssueId[issue.id]?.isRunning) ||
      (checkUserRunningIssueIds?.has(issue.id) ?? false);
    // 一覧から直接開く出口（#1915）。**出す条件はIssue詳細（`IssueSessionStatus`）と同じ**で、
    // 判定は`summarizeIssueSession`に任せる。終了したセッション・まだ開始していないセッションの
    // URLは開いても意味が無く、そこで同じ分岐をここに書き足すと片方だけ古くなる
    const remoteControlUrl = (() => {
      return issueSession ? summarizeIssueSession(issueSession).remoteControlUrl : null;
    })();
    // 押さないと先へ進まない行を見分けられるようにする（#1964）。**出す条件とは別物**で、
    // 判定は`shouldEmphasizeRemoteControl`に置いてある
    // 計画への返事を画面から送れる行（#2061）。**ここが主導線になり、Remote Controlは
    // 通常の枠線へ戻る**（`shouldEmphasizeRemoteControl`が`false`を返す）
    // 計画レビューの作成中／提示済（#3607）。承認ボタンとは別の行に出すので狭い画面でも収まる
    const planReviewState =
      now === null
        ? null
        : resolvePlanReviewListState({
            jobs: dispatch.jobs,
            planRequest: findPlanRequestForIssue(
              dispatch.planRequests ?? [],
              issue.repositoryFullName,
              issue.number,
            ),
            labels: issue.labels,
            repositoryFullName: issue.repositoryFullName,
            issueNumber: issue.number,
            now: new Date(now),
          });
    // 作成中・起動待ち（猶予内）は押して進める操作が無いので、橙の「計画を承認」もRemoteの
    // 強調も出さない（#3625・#4869）
    const planReviewHolding = isPlanReviewListStateHolding(planReviewState);
    const planPending = planPendingIssueIds.has(issue.id) && !planReviewHolding;
    // 質問への回答待ち（#2189）。計画の承認と同じ扱いで、こちらも主導線になる
    const questionPending = questionPendingIssueIds.has(issue.id);
    const commandPending = commandPendingIssueIds.has(issue.id);
    const answerPending = questionPending || commandPending;
    // 自動マージされずPRのマージを待っている行（#3083）。「Remote」しか出ないと、なぜ確認が
    // 要るのかが一覧から読めなかった。押した先はIssue詳細（「自動マージされなかった理由」と
    // マージボタンがある）で、計画・質問の返事待ちがあればそちらを優先して橙を1つに保つ
    const mergeRequested =
      checkUserReason(issue.labels) === "merge" && !planPending && !answerPending;
    // CI・自動マージの判定中は押せるものが無いので、橙（確認待ち）にしない（#6398）。「PRを確認」は
    // 通常の枠で残し、代表状態と進捗バーは確認待ちラベルが無いものとして解決する
    const linkedPullRequest = mergeRequested
      ? findLinkedPullRequest(pullRequests ?? [], issue)
      : null;
    const mergeChecksRunning = linkedPullRequest !== null && isMergeCheckRunning(linkedPullRequest);
    const mergePending = mergeRequested && !mergeChecksRunning;
    const stateLabels = mergeChecksRunning ? withoutCheckUserLabels(issue.labels) : issue.labels;
    /**
     * 右上の進捗バッジ（`WorkflowStepBadge`）が回答待ちを言うか（#2309）。**言うなら
     * `QuestionStateBadge`の「回答待ち」は出さない**——同じ行の左右で同じことを2回言わせない
     * （`docs/code-map.md`「同じ状態を2か所で言わせない。誰が言うかは並べる側が決める」）。
     * 判定を行の側に置いているのは、どちらを出すかを知れるのが両方を並べているここだけだから。
     *
     * バッジはProject Statusを持たない行では何も描かず（`getWorkflowStepIndex`がnull）、
     * 承認待ちの行では確認待ちの方を優先する（`workflow-status-steps.tsx`の
     * `showQaAnswerPending`と同じ条件）。そのどちらでも回答待ちはこの行から読めなくなるので、
     * ラベル側が引き受ける。質問Issueは`ready`のまま置かれるのが普通なので、実際に出るのは
     * ほぼこちら。
     */
    const stepBadgeShowsQaAnswerPending =
      getWorkflowStepIndex({ projectStatus: issue.projectStatus }) !== null &&
      !isApprovalPending(issue.labels);
    /**
     * 実行が始まる前の状態（#2449）。**バーを2つ並べない**ので、進捗バーが描かれる行では
     * `WorkflowStepBadge`へ渡して添える字にし、描かれない行（＝積んだ直後のStatusが`Ready`の
     * まま）だけ`QueueStepBadge`を出す。どちらを出すかを知れるのは両方を並べているここだけ
     * （`docs/code-map.md`「同じ状態を2か所で言わせない。誰が言うかは並べる側が決める」）。
     */
    const queueState = queueStateByIssueId.get(issue.id) ?? null;
    const stepBadgeVisible = getWorkflowStepIndex({ projectStatus: issue.projectStatus }) !== null;
    // 上限・メモリ逼迫で待ちが進まない理由（#1394）。判定は実行キュー・Issue詳細と同じ関数で、
    // ここに条件を書き足さない
    const queueWaitReason = queueState
      ? describeDispatchJobWaitReason(queueState.job, dispatch.hosts)
      : null;
    // 一覧に出すレビュー結果（#2855）。取れていないIssueはundefinedで、行にバッジが出ないだけ
    const codeReviewSummary = codeReviewSummaries.get(codeReviewSummaryKey(issue));
    const codeReviewInterval = describeCodeReviewInterval(issue);
    // 予約実行に積まれているか（#2866）。積んでもラベル・ジョブ・セッションは付かない
    // ので、この引き当て表だけが手がかりになる。渡されていない画面ではnullでチップも出ない
    const nightlyRunMark = findScheduledRunQueuedMark(nightlyRunQueued, issue.id);
    // 承認ダイアログで許可を待っているか（#2971）。出口のボタンの言い方を「許可待ち」に変える
    // ——「Remote」だけだと、確認待ちの理由が質問なのかアクセスの許可なのかが行から読めない
    const permissionPending = issueSession ? describeSessionPermission(issueSession) !== null : false;
    // 本番へ反映済みで残作業があるIssue（#6257）。進捗バーは「本番反映待ち」を指すので置き換える
    const releaseLeftover = resolveReleaseLeftover(issue);
    // 理由の1行は、動作の確認だけの手作業にも出す（#6538）。進捗バーはそのまま
    const leftoverReason = resolveLeftoverViewReason(issue);
    // 種類ラベルを出すのは未着手と、そこから分けた依存待ちのビューだけ（#3285・#6254）
    const showKindLabels = view === "not-started" || view === "dependency-wait";
    const emphasizeRemoteControl =
      !planReviewHolding &&
      shouldEmphasizeRemoteControl({
        labels: issue.labels,
        session: sessionByIssueId.get(issue.id) ?? null,
        planDecisionPending: planPending || answerPending,
      });
    // 親Issue／子Issueの区別（#3469）。質問に答える・Remote・コメント数・時刻と同じ行には
    // 収まらないため、独立した行に出す（#3580）
    const hierarchyBadges = resolveIssueHierarchyBadges(issue);
    // 本番リリース由来の目印（#5844）。一覧はclosedの本文を送らないので、openの行だけ
    const releaseOrigin = resolveReleaseOriginBadge(issue);
    // 起動を依頼してからセッションが現れるまでは「未着手」と言わない（#6659）
    const launch = resolveIssueLaunchProgress({
      jobs: dispatch.jobs,
      sessions: dispatch.sessions,
      concurrency: dispatch.concurrency,
      repositoryFullName: issue.repositoryFullName,
      issueNumber: issue.number,
      now: now === null ? null : new Date(now),
    });
    const sessionFlags = resolveSessionAttentionFlags(issueSession);
    // 代表状態＋次の行動（#4425）。詳細（PC・スマホ）と同じ`resolveIssueAttention`の結果を読む
    const attention = resolveIssueAttention({
      permissionPending,
      questionPending,
      commandPending,
      planPending,
      mergePending,
      planReviewState,
      dependencyWaitLabel: dependencyWait
        ? dependencyWait.dependency
          ? `#${dependencyWait.dependency.number}`
          : "日付待ち"
        : null,
      dependencyWaitSchedule: findActiveDependencyWaitSchedule(
        dependencyWait ? [dependencyWait] : [],
        issue.repositoryFullName,
        issue.number,
      ),
      // 応答を終えた・停滞したセッションを「実行中」と言わない（#4562）
      ...sessionFlags,
      failed: sessionFlags.failed && launch === null,
      reserved: nightlyRunMark !== null,
      // 実行キューの待ちは進捗バー（`WorkflowStepBadge`・`QueueStepBadge`）が言うので、
      // 同じ行で2回言わせない。詳細は`queueLabel`を渡す
      // ただし報告待ちは進捗バーに何も出ないので、ここで言う（#6659）
      queueLabel: launch?.phase === "awaiting-report" ? launch.label : null,
      manualStepTurn: isUserManualStepTurn({
        issue,
        blocked: prerequisiteReadiness?.get(issue.id)?.ready !== true,
        sessionAlive: issueSession?.state === "ALIVE",
        launching: launch !== null,
      }),
      // ローカルのセッションが生きていれば実行中（#6659）。`isRunning`はActionsの分だけ
      running: isRunning || sessionFlags.running,
      notStarted:
        launch === null &&
        dispatch.isLoaded !== false &&
        issue.state === "open" &&
        (issue.projectStatus === null || issue.projectStatus === "Ready"),
    });
    // 確認待ちのカードは「やること」1行と主ボタン1つを出す（#6718）。ほかのビューは従来どおり
    const isCheckUserCard = (view === "check-user" || showTodo) && !bulkActive;
    const todo = isCheckUserCard
      ? resolveCheckUserTodo({
          attention,
          reason: checkUserReason(issue.labels),
          dependencyWait,
          canStashResume: stashContextFor(issue) !== null,
          hasRemoteControl: remoteControlUrl !== null,
          mergeChecksRunning,
          agentRunning: checkUserRunningIssueIds?.has(issue.id) ?? false,
          manualStep: isManualStepIssue(issue.labels),
        })
      : null;
    // 依存待ちは状態ピルとバッジが同じことを言うので、1つにまとめる（#6718）
    const dependencyNotice =
      isCheckUserCard && dependencyWait && attention?.kind === "dependency"
        ? describeDependencyWait(dependencyWait)
        : null;
    const displayAttention =
      attention && dependencyNotice
        ? {
            ...attention,
            label: dependencyNotice.shortLabel,
            tone:
              dependencyNotice.tone === "attention" ? ("needs-user" as const) : ("idle" as const),
          }
        : attention;
    const todoError = todoErrors.get(issue.id);
    return (
      <li
        key={issue.id}
        ref={(el) => {
          if (el) itemRefs.current.set(issue.id, el);
          else itemRefs.current.delete(issue.id);
        }}
        className={cn(
          // isolateで行の中に重なり順を閉じ込める（#1945）。下のz-0/z-10は当たり判定と本文の
          // 前後だけを決めたいもので、これが無いと一覧の外にある要素（浮かせたフッターなど）と
          // 同じ土俵で比較され、z-indexを持たない側が一覧の後ろへ回ってしまう
          "relative isolate border-b",
          // 選択モードでは行を押しても詳細を開かないので、押せない行にhoverの色は付けない
          !bulkActive && highlightedIssueId !== issue.id && "hover:bg-accent/60",
          bulkActive && !bulkRejection && "hover:bg-indigo-50 dark:hover:bg-indigo-950",
          bulkChecked && "bg-indigo-50 dark:bg-indigo-950",
          !bulkActive && highlightedIssueId === issue.id && "bg-accent",
        )}
      >
        {/* 行を選ぶ当たり判定（#1915）。**本文を包む`<button>`にしない。** ラベル行へ足した
            Remote Controlはリンク（`<a>`）で、ボタンの中に置くと不正なHTMLになり、押したときに
            Issueの選択まで走る。カード全面へ敷いたこのボタンを本文の下に置き、本文側は
            ポインタを透過させることで、見た目を変えずに「カードのどこを押しても選択」を保つ */}
        <button
          type="button"
          aria-label={`#${issue.number} ${issue.title}`}
          data-row-hit=""
          // 選択モードでは行全体がチェックの切り替えになる（詳細は開かない。#3284）
          role={bulkActive ? "checkbox" : undefined}
          aria-checked={bulkActive ? bulkChecked : undefined}
          aria-disabled={bulkActive && bulkRejection ? true : undefined}
          onClick={() => {
            if (bulkActive) {
              if (!bulkRejection) bulk.toggle(issue.id);
              return;
            }
            setOptimisticSelectedId(issue.id);
            onSelectIssue(issue);
          }}
          className="absolute inset-0 z-0 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
        />
        <div
          className={cn(
            "pointer-events-none relative z-10 flex w-full flex-col gap-1 px-4 py-2 text-left",
            bulkActive && "pl-11",
            bulkRejection && "opacity-60",
          )}
        >
          {bulkActive && (
            <Checkbox
              checked={bulkChecked}
              disabled={bulkRejection !== null}
              tabIndex={-1}
              aria-hidden
              className="absolute left-4 top-2.5 size-[18px]"
            />
          )}
          <div className="flex items-center justify-between gap-2">
            <span className="flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
              {showTodo ? (
                <span className="shrink-0 rounded border border-emerald-500/50 px-1 text-[10px] font-bold text-emerald-700 dark:text-emerald-400">
                  Issue
                </span>
              ) : (
                <IssueStateIcon issue={issue} />
              )}
              {showRepoName && (
                <>
                  <span className="truncate">{issue.repositoryFullName.split("/")[1]}</span>
                  {issue.repositoryArchived && (
                    <Archive className="size-3 shrink-0" aria-label="アーカイブ済み" />
                  )}
                  {issue.repositoryPrivate && (
                    <Lock className="size-3 shrink-0" aria-label="プライベート" />
                  )}
                </>
              )}
            </span>
            {/* 進捗が円（18px）から横棒（40px）になり、右側のクラスタが22px広くなった（#2516）。
                `shrink-0`のままだと、一覧カラムを最小幅（280px）まで詰めたときに逃げ場が無く
                行からはみ出す。縮められるようにして、**添える字（「実装中（DeskMini）」）だけが
                切り詰められる**ようにする（アイコン・バー・アバターは`shrink-0`のまま） */}
            <span className="flex min-w-0 items-center gap-1.5">
              <ManualStepVerifiedIcon verifiedAt={issue.manualStepVerifiedAt} />
              <ManualStepReadinessIcon readiness={prerequisiteReadiness?.get(issue.id)} />
              {/* 予約実行に積まれている行（#2866）。**進捗バーの左に置く**——
                  積んだだけの行は進捗もセッションも無く、この右クラスタで唯一の手がかりに
                  なる。バーの右はアバターの並びなので、
                  押せない目印はバーより外へ出さない */}
              {nightlyRunMark && <NightlyRunChip mark={nightlyRunMark} />}
              {releaseLeftover ? (
                <span className="shrink-0 rounded-full bg-teal-50 px-1.5 py-0.5 text-[10px] font-semibold text-teal-700 ring-1 ring-teal-200 ring-inset dark:bg-teal-950 dark:text-teal-300 dark:ring-teal-800">
                  公開後の確認
                </span>
              ) : (
                <WorkflowStepBadge
                  labels={stateLabels}
                  commandApprovalPending={commandPending}
                  projectStatus={issue.projectStatus}
                  running={runningByIssueId[issue.id]}
                  qaAnswerPending={Boolean(issue.qaAnswerPendingAt)}
                  executionTarget={executionTargetByIssueId.get(issue.id)}
                  session={issueSession}
                  now={now}
                  // 確認待ちでもエージェントが動いている間は回し続ける（#2358）。判定は
                  // 左メニュー・ヘッダーの件数と同じ集合（#2174）を使い、材料を増やさない
                  checkUserRunning={checkUserRunningIssueIds?.has(issue.id) ?? false}
                  queue={queueState}
                  queueWaitReason={queueWaitReason}
                  // 「developへマージ」の中で何を待っているか（#2816）。PR一覧を渡していない
                  // 画面ではundefinedのままで、従来どおり段の名前だけが出る
                  pullRequestProgress={pullRequestProgressByIssueId.get(issue.id) ?? null}
                  // 一覧で解決した計画レビュー状態を、Planning中の詳細状態文言へ渡す（#3941）
                  planReviewState={planReviewState}
                />
              )}
              {/* 進捗バーが描かれない行（積んだ直後のStatusが`Ready`のまま）だけ、
                  実行が始まる前の状態を同じ位置・同じ寸法のバーで出す（#2449） */}
              {!stepBadgeVisible && queueState && (
                <QueueStepBadge queue={queueState} waitReason={queueWaitReason} />
              )}
              <UserAvatar login={issue.assignee?.login ?? issue.author.login} />
            </span>
          </div>
          <p
            className={cn(
              "flex items-start gap-1.5 text-sm",
              issue.hasUnreadComments ? "font-semibold" : "font-medium",
            )}
          >
            {issue.hasUnreadComments && (
              <span
                className="mt-1.5 size-1.5 shrink-0 rounded-full bg-blue-500"
                aria-label="未読コメントあり"
              />
            )}
            <span className="line-clamp-2 min-w-0 break-words">
              #{issue.number} {issue.title}
            </span>
          </p>
          {leftoverReason && (
            <p className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
              <span
                className={cn(
                  "rounded border px-1 py-px text-[10px] font-bold whitespace-nowrap",
                  leftoverReason === "verification"
                    ? "border-sky-500/50 bg-sky-50 text-sky-700 dark:bg-sky-950/40 dark:text-sky-300"
                    : "border-violet-500/50 bg-violet-50 text-violet-700 dark:bg-violet-950/40 dark:text-violet-300",
                )}
              >
                {leftoverReason === "verification" ? "公開後の確認" : "公開後の作業"}
              </span>
              <span>{LEFTOVER_VIEW_REASON[leftoverReason]}</span>
            </p>
          )}
          <div
            className={cn(
              // 状態ピルと時刻・操作は同じ段に並べ、入りきらないときだけ折り返す（#6652）
              "flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground",
              // ラベルの有る行と無い行で下段の高さが違うと一覧が不揃いになる。ラベル（20px）に合わせる
              showKindLabels && "min-h-5",
            )}
          >
            {displayAttention && (
              <IssueAttentionLine
                attention={displayAttention}
                compact
                className="max-w-full"
                afterPill={releaseOrigin && <ReleaseOriginBadge badge={releaseOrigin} />}
                trailing={issueSession ? <IssueSessionRuntime session={issueSession} /> : null}
              />
            )}
            {/* 状態ピルが無い行だけ、目印を単独で出す */}
            {!attention && releaseOrigin && <ReleaseOriginBadge badge={releaseOrigin} />}
            {/* 状態ピルが計画レビューを言っている行では出さない（#5667）。ピルを別の状態
                （権限待ち・計画の承認待ちなど）が占める行だけ、このバッジで補う */}
            {planReviewState && !attention?.kind.startsWith("plan-review-") && (
              <PlanReviewStateBadge state={planReviewState} />
            )}
            {/* 未着手ビューだけ、種類ラベル（30〜69番台）を1行で出す（#3285。ほかのビューは#3159の
                とおりGitHubラベルを出さない）。**折り返さず、収まらないぶんは横スクロール**にして、
                ラベルの多い行だけ背が伸びて一覧が不揃いになるのを避ける。スクロールバーは出さず
                （行の高さが変わる）、端で切れたラベルを続きの合図にする。
                行の当たり判定は本文の下に敷いた全面ボタンで、本文は`pointer-events-none`。
                スクロールを受けるためここだけ`pointer-events-auto`にし、押されたときは
                全面ボタン（`data-row-hit`）へ押しを渡す（カードのどこを押しても同じ動きになる。
                選択の処理を2か所に書かない） */}
            <div
              className={cn(
                "flex items-center gap-1 empty:hidden",
                showKindLabels
                  ? "pointer-events-auto min-w-0 grow basis-24 flex-nowrap overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden [&>*]:shrink-0"
                  : "flex-wrap",
              )}
              onClick={
                showKindLabels
                  ? (event) => {
                      event.currentTarget
                        .closest("li")
                        ?.querySelector<HTMLButtonElement>("[data-row-hit]")
                        ?.click();
                    }
                  : undefined
              }
            >
              {dependencyWait && !dependencyNotice && <DependencyWaitBadge wait={dependencyWait} />}
              {parentRun && <ParentRunBadge run={parentRun} />}
              {issue.parentRunChild && <ParentRunChildBadge mark={issue.parentRunChild} />}
              <QuestionStateBadge
                state={resolveQuestionState(issue)}
                waiting={isQaAnswerWaiting(issue) && !stepBadgeShowsQaAnswerPending}
              />
              {/* レビューの結果（#2855）。この行を開くかどうかは重い指摘が何件あるかで決める。
                  GitHubのラベルは、未着手ビューの種類ラベル（#3285）を除いて一覧のカードに出さない
                  （#3159）。付いているものはIssue詳細で見る */}
              {/* レビューとレビューのあいだに入ったPRの件数（#3092）。リポジトリを選んだときだけ */}
              {codeReviewInterval && (
                <span className="text-xs text-muted-foreground tabular-nums">
                  {codeReviewInterval}
                </span>
              )}
              {codeReviewSummary && (
                <CodeReviewResultBadges
                  summary={codeReviewSummary}
                  progress={codeReviewProgress.get(codeReviewSummaryKey(issue))}
                />
              )}
              {showKindLabels &&
                selectKindLabels(issue.labels).map((label) => (
                  <span
                    key={label.name}
                    className="whitespace-nowrap rounded-full px-1.5 py-0.5 text-xs ring-1 ring-inset ring-border"
                    style={getLabelBadgeStyle(label.color)}
                  >
                    {label.name}
                  </span>
                ))}
            </div>
            <div className="ml-auto flex shrink-0 items-center gap-2">
              {/* 計画の承認へ入る（#2061）。**行き先はアプリの中**で、押すとそのIssueが開き、
                  上部に計画パネル（「計画の承認を待っています」）が出る。ここを出す間は
                  Remote Controlの強調を下ろすので、行の中でオレンジは1つに保たれる。
                  **`<a>`ではなく`<button>`**——外部へ出る導線ではないため */}
              {/* 質問への回答へ入る（#2189）。計画の承認と同じ作りで、**質問の方を先に出す**
                  ——計画を出したあとに質問することがあり、待たれているのは新しい方 */}
              {!isCheckUserCard && commandPending && (
                <Button
                  variant="outline"
                  size="xs"
                  className="pointer-events-auto border-amber-500 text-amber-700 hover:text-amber-700 dark:border-amber-500 dark:text-amber-400 dark:hover:text-amber-400"
                  title="コマンドを確認する（詳細を開きます）"
                  aria-label={`#${issue.number}のコマンドを確認する`}
                  onClick={(event) => {
                    event.stopPropagation();
                    setOptimisticSelectedId(issue.id);
                    onSelectIssue(issue);
                  }}
                >
                  <ShieldAlert />
                  コマンドを確認
                </Button>
              )}
              {!isCheckUserCard && questionPending && !commandPending && (
                <Button
                  variant="outline"
                  size="xs"
                  className="pointer-events-auto border-amber-500 text-amber-700 hover:text-amber-700 dark:border-amber-500 dark:text-amber-400 dark:hover:text-amber-400"
                  title="質問を確認する（詳細を開きます）"
                  aria-label={`#${issue.number}の質問を確認する`}
                  onClick={(event) => {
                    event.stopPropagation();
                    setOptimisticSelectedId(issue.id);
                    onSelectIssue(issue);
                  }}
                >
                  <MessageCircleQuestion />
                  質問を確認
                </Button>
              )}
              {!isCheckUserCard && planPending && !answerPending && (
                <Button
                  variant="outline"
                  size="xs"
                  className="pointer-events-auto border-amber-500 text-amber-700 hover:text-amber-700 dark:border-amber-500 dark:text-amber-400 dark:hover:text-amber-400"
                  title="計画を確認する（詳細を開きます）"
                  aria-label={`#${issue.number}の計画を確認する`}
                  onClick={(event) => {
                    // 行そのものの当たり判定（カード全面のボタン）へ伝わらないようにする。
                    // 開く先は同じだが、二重に走らせない
                    event.stopPropagation();
                    setOptimisticSelectedId(issue.id);
                    onSelectIssue(issue);
                  }}
                >
                  <ScrollText />
                  計画を確認
                </Button>
              )}
              {!isCheckUserCard && mergeRequested && (
                <Button
                  variant="outline"
                  size="xs"
                  className={cn(
                    "pointer-events-auto",
                    mergePending &&
                      "border-amber-500 text-amber-700 hover:text-amber-700 dark:border-amber-500 dark:text-amber-400 dark:hover:text-amber-400",
                  )}
                  title={
                    mergePending
                      ? "自動マージされなかったPRを確認する（詳細を開きます）"
                      : "チェック中のPRを確認する（詳細を開きます）"
                  }
                  aria-label={`#${issue.number}のPRを確認する`}
                  onClick={(event) => {
                    event.stopPropagation();
                    setOptimisticSelectedId(issue.id);
                    onSelectIssue(issue);
                  }}
                >
                  <GitMerge />
                  PRを確認
                </Button>
              )}
              {/* 走っているセッションを一覧から開く（#1915）。**カード下段の右端に置く**——
                  カードの下へ1行足すと、セッションのあるカードだけ高さが変わって一覧が
                  不揃いになる。文言は「Remote」まで詰め、全文は`title`・`aria-label`に持たせる */}
              {/* 確認待ちのカードでは控えめな文字リンクにする（主ボタンがアプリを開くときは出さない） */}
              {isCheckUserCard && remoteControlUrl && todo?.button?.action !== "remote" && (
                <a
                  href={remoteControlUrl}
                  target="_blank"
                  rel="noreferrer"
                  title="Claude Codeアプリで開く"
                  aria-label={`#${issue.number}のClaude Codeアプリで開く`}
                  className="pointer-events-auto flex items-center gap-0.5 text-muted-foreground/80 underline-offset-2 hover:underline"
                >
                  <ExternalLink className="size-3" />
                  Remote
                </a>
              )}
              {!isCheckUserCard && remoteControlUrl && (
                <Button
                  variant="outline"
                  size="xs"
                  asChild
                  className={cn(
                    "pointer-events-auto",
                    // 回答を待っている行だけ枠線と文字をamberにする（#1964）。**中は塗らない**——
                    // 同じ形の行が縦に続く画面で、塗りつぶしたボタンは1つあるだけで視線を奪う。
                    // 面（背景）とホバーの挙動はoutlineのまま変えず、差は枠線と文字色だけにする。
                    // 色は右上のバッジ（`WorkflowStepBadge`）の確認待ちと同じamberを借りる。同じ行で
                    // 同じ意味に別の色を当てない。**回転・点滅はさせない**（あちらも承認待ちでは
                    // 意図的に回転を止めている。待っているのは人であって処理ではない）
                    (emphasizeRemoteControl || permissionPending) &&
                      "border-amber-500 text-amber-700 hover:text-amber-700 dark:border-amber-500 dark:text-amber-400 dark:hover:text-amber-400",
                  )}
                >
                  <a
                    href={remoteControlUrl}
                    target="_blank"
                    rel="noreferrer"
                    title={
                      permissionPending
                        ? "アクセスの許可を待っています（Claude Codeアプリで開く）"
                        : "Claude Codeアプリで開く"
                    }
                    aria-label={
                      permissionPending
                        ? `#${issue.number}のアクセスの許可をClaude Codeアプリで選ぶ`
                        : `#${issue.number}のClaude Codeアプリで開く`
                    }
                  >
                    {permissionPending ? <Lock /> : <ExternalLink />}
                    {permissionPending ? "許可待ち" : "Remote"}
                  </a>
                </Button>
              )}
              {issue.commentCount > 0 && (
                <span className="flex items-center gap-0.5">
                  <MessageSquare className="size-3" />
                  {issue.commentCount}
                </span>
              )}
              {/* 一覧はサーバーでも描かれるため、現在時刻は描画中に読まず`useNow`から受ける
                  （#1891）。分単位で刻むようになったぶん、サーバーで描いた時刻と
                  ハイドレーション時刻が分の境界をまたぐと表示が食い違う。マウント前
                  （`now === null`）は出しようがないので出さない */}
              <span>{now === null ? null : formatRelativeDate(issue.updatedAt, now)}</span>
            </div>
          </div>
          {todo && (
            <div
              data-testid="check-user-todo"
              className="flex items-center gap-2 rounded-md bg-muted/60 px-2 py-1.5"
            >
              <p className="min-w-0 flex-1 text-xs">
                <span className="block text-[10px] text-muted-foreground">やること</span>
                <span className="break-words text-foreground">{todo.text}</span>
              </p>
              {todo.button && (
                <Button
                  asChild={todo.button.action === "remote"}
                  variant={todo.button.primary ? "default" : "outline"}
                  size="xs"
                  className={cn(
                    "pointer-events-auto shrink-0",
                    todo.button.primary && "bg-amber-600 text-white hover:bg-amber-700",
                  )}
                  disabled={
                    (todo.button.action === "resume" || todo.button.action === "stash-resume") &&
                    dispatch.isSubmitting
                  }
                  aria-label={`#${issue.number} ${todo.button.label}`}
                  onClick={(event) => {
                    event.stopPropagation();
                    switch (todo.button?.action) {
                      case "open":
                        // 主ボタンは全画面を直接開く（スマホの確認待ち。#6734）。見るだけのボタンは詳細
                        if (todo.button.primary && onOpenTodo) {
                          onOpenTodo(issue);
                          break;
                        }
                        setOptimisticSelectedId(issue.id);
                        onSelectIssue(issue);
                        break;
                      case "resume":
                        if (dependencyWait) {
                          void resumeDependencyWait(issue.id, dependencyWait.id);
                        }
                        break;
                      case "stash-resume":
                        setStashIssueId(issue.id);
                        break;
                    }
                  }}
                >
                  {todo.button.action === "remote" && remoteControlUrl ? (
                    <a href={remoteControlUrl} target="_blank" rel="noreferrer">
                      <ExternalLink />
                      {todo.button.label}
                    </a>
                  ) : (
                    todo.button.label
                  )}
                </Button>
              )}
            </div>
          )}
          {todoError && (
            <p className="text-xs font-medium text-destructive" role="alert">
              {todoError}
            </p>
          )}
          {hierarchyBadges.length > 0 && (
            <div className="flex flex-wrap items-center gap-1">
              {hierarchyBadges.map((badge) => (
                <span
                  key={badge.kind}
                  title={badge.title}
                  className={cn(
                    "rounded px-1.5 py-0.5 text-sm font-medium whitespace-nowrap ring-1 ring-inset",
                    badge.kind === "parent"
                      ? "bg-violet-500/10 text-violet-700 ring-violet-500/40 dark:text-violet-300"
                      : "text-muted-foreground ring-border",
                  )}
                >
                  {badge.label}
                </span>
              ))}
            </div>
          )}
          {/* 一括予約で選べない理由（#3284）。積めなかった結果は理由より優先して出す。
              行全体を薄くしているので、文字は前景色にして読める濃さを保つ */}
          {bulkFailure ? (
            <p className="text-xs font-medium text-destructive" role="alert">
              {bulkFailure}
            </p>
          ) : (
            bulkRejection && <p className="text-xs text-foreground">{bulkRejection}</p>
          )}
        </div>
      </li>
    );
  }

  // 確認ダイアログは一覧で1つ。開いている間に状態が変わって退避できなくなったら閉じる
  const stashIssue = issues.find((issue) => issue.id === stashIssueId) ?? null;
  const stashContext = stashIssue ? stashContextFor(stashIssue) : null;
  const stashTarget = stashIssue && stashContext ? { issue: stashIssue, ...stashContext } : null;

  // 予約実行へ登録する固定バーを出すかどうか（選択中と、登録の結果を伝えているあいだ）
  const bulkDockVisible =
    bulkAvailable && (bulk.active || bulk.summary !== null || bulk.isSubmitting);

  return (
    // min-h-0が無いと、この要素を`flex-1`で縦に並べたとき（スマホのIssue一覧）に
    // Issue件数ぶんの高さまで縮まなくなる（#1665）。flexアイテムの`min-height: auto`は
    // 「中身の最小サイズ」に解決され、内側の`<ul>`がoverflow-y-autoでも外側のこの要素は
    // overflowがvisibleなので0まで縮まない。結果、下に並ぶ兄弟（下端の絞り込み行）が
    // 親のoverflow-hiddenの外へ押し出され、件数が多いときだけ消えて見えた。
    // PullRequestListが同じ症状を出さないのは、ルートにoverflow-hiddenがあるため。
    <div className={cn("flex h-full min-h-0 flex-col", className)} style={style}>
      {showSearch && (
        <div className="border-b p-3">
          <Input placeholder="キーワードで検索" />
        </div>
      )}

      {showHeader && (
        <div className="flex items-center justify-between border-b px-4 py-2">
          <div className="min-w-0">
            <h2 className="text-sm font-semibold">{title}</h2>
            <p className="truncate text-xs text-muted-foreground">
              {countLabel}
              {filtersIgnored && (
                <span className="ml-3" title="このビューはリポジトリ横断で全体を表示します（#1750）。キーワード・リポジトリ・状態・ラベル・担当者の絞り込みは適用しません。">
                  絞り込みは適用外
                </span>
              )}
              {/* いつ時点の内容かと、自動更新の状態（#1797）。PR一覧・ブランチ画面と同じ並び・
                  同じ文言にそろえる。この一覧は開いている間ずっと10秒間隔で取り直しているが、
                  その形跡が画面に無く、止まっていても正常時と見分けが付かなかった */}
              {fetchedAt && <span className="ml-3">{`${formatTimeOfDay(fetchedAt)}時点`}</span>}
              {autoRefreshIntervalMs !== undefined && (
                <span className="ml-3">{describeAutoRefreshState(autoRefreshIntervalMs)}</span>
              )}
            </p>
          </div>
          <Star className="size-4 shrink-0 text-muted-foreground" />
        </div>
      )}

      {headerExtra}

      {/* 一覧から予約実行へまとめて積む入口（#3284）。手作業アシスタントの入口と同じく、ヘッダーではなく
          一覧の上に置くことで、ヘッダーを出さないスマホにも同じ位置で出る */}
      {bulkAvailable && issues.length > 0 && (
        <BulkReserveEntryBar
          active={bulkActive}
          disabled={bulk.isSubmitting}
          onStart={startBulk}
          onExit={bulk.exit}
        />
      )}

      {/* リポジトリ別のレビュー状況（#3092）。リポジトリ全体のコードレビューを実行する入口
          （#698）も兼ねる。**このビュー唯一の起動口**なので、並んでいるIssueが0件でも出す */}
      {view === "code-review" && (
        <CodeReviewRepoOverview
          rows={codeReviewRepoRows}
          sinceLastCounts={sinceLastMergedPrCounts}
          countsLoading={mergedPrCounts.loading}
          selectedRepositoryFullName={activeCodeReviewRepository}
          onSelectRepository={setCodeReviewRepository}
          onStartCodeReview={onStartCodeReview}
          recommendPrCount={codeReviewRecommend?.prCount}
        />
      )}
      {activeCodeReviewRepository !== null && (
        <div className={cn(COUNT_BAR_CLASS, "bg-emerald-500/10")}>
          <p className={COUNT_BAR_TEXT_CLASS}>
            <span className="font-medium text-foreground">
              {activeCodeReviewRepository.split("/")[1] ?? activeCodeReviewRepository}
            </span>
            のレビュー{issues.length}件を表示中
            {sinceLastMergedPrCounts.has(activeCodeReviewRepository) && (
              <>
                ・前回以降に入ったPR{" "}
                <span className="font-medium tabular-nums text-foreground">
                  {sinceLastMergedPrCounts.get(activeCodeReviewRepository)}件
                </span>
              </>
            )}
          </p>
          <div className={COUNT_BAR_ACTIONS_CLASS}>
            <Button
              size="xs"
              variant="outline"
              className="shrink-0"
              onClick={() => setCodeReviewRepository(null)}
            >
              <X />
              全件に戻す
            </Button>
          </div>
        </div>
      )}

      {/* 一覧のoverscroll-containは、端まで到達したあとの慣性スクロールが
          ドキュメント側へ伝播してヘッダー・フッターごと動くのを防ぐ（#607） */}
      {/* 引っ張って更新（#1893）のタッチを受ける枠。**0件のときも枠は残す**——<ul>は0件で
          消えるため、<ul>に直接付けると「該当するIssueがありません」の一覧を更新できない */}
      {/* **`pinnedSection`もこの枠の中に入れる**（#2175）。確認待ちの先頭に固定している
          マージ待ちPull Request（#1613）は画面の上半分を占めることがあり、枠の外に置くと
          そこを下へなぞってもタッチが届かず「引っ張っても何も起きない」ことになる
          （#3165で`<ul>`の中へ移したので、いまはスクロール領域の一部でもある） */}
      {/* **`overflow-hidden`を外さないこと**（#2885）。中身は引っ張った量だけ`translateY`で
          下がるが、この枠が切り抜かないと下がったぶんがそのまま枠の外へはみ出し、下に並ぶ
          兄弟（スマホなら下端の絞り込み行）の上に重なって描かれる。絞り込み行は塗りが無い
          （ビューのボタンも`bg-primary/10`＝10%）ため、Issueの行が透けて二重に見えた */}
      <div ref={pullContainerRef} className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
        <PullToRefreshIndicator pull={pull} />

        {/* 引っ張りに追従して下がるのは<ul>だけでなく0件の文言も含めた中身全体。
            片方だけ下げると、引いている最中に境目が割れて見える */}
        <div
          className="flex min-h-0 flex-1 flex-col"
          style={{
            transform: pull.distance > 0 ? `translateY(${pull.distance}px)` : undefined,
            transition: pull.isDragging ? "none" : "transform 0.2s ease-out",
          }}
        >
          {/* 先頭に固定していたもの（マージ待ちPull Request・保留中の1行）は、Issueの行と
              **同じスクロール領域（<ul>）の中**に置く（#3165）。<ul>の外に兄弟として置くと、
              flexアイテムの`min-height: auto`で枠は縮まない一方、<ul>は`min-h-0 flex-1`で
              高さ0まで潰れる。マージ待ちPRが10件並んだ日は、Issueの行が1件も出ず、枠自身にも
              スクロールが無いのではみ出したカードにも届かなかった。
              **枠の中に別のスクロールを作る形では直らない**——引っ張って更新
              （`use-pull-to-refresh.ts`）は<ul>が先頭にいる間の下向きのタッチを
              `preventDefault`するため、入れ子のスクロールが指で動かせない。 */}
          {issues.length === 0 && !hasPinnedRows ? (
            <div className={cn(EMPTY_MESSAGE_CLASS, "flex-1")}>{EMPTY_MESSAGE}</div>
          ) : (
            // relativeは各行のoffsetTopの基準を<ul>自身にするために必要（#773）。付けないと
            // offsetParentが外側の要素（スマホならMobileIssueListScreenのルート）になり、
            // offsetTopにヘッダー・タブの高さが含まれてしまう（実測で145pxずれる）。
            // アンカーによる復元は保存時との差分を取るためこのずれが相殺されるが、保存済み位置が
            // 無いときの中央寄せ（computeCenteredIssueListScrollTop）は生のoffsetTopを使うため、
            // 基準を揃えないと同じ分だけ下にずれる。
            // flex-1・min-h-0は、包む枠（引っ張って更新のタッチを受ける枠）の中でも件数ぶんの
            // 高さまで伸びず、残りを埋めるだけにするために要る（#1665と同じ理由）。
            // 引っ張りに追従するtransformは1つ外の枠が持つ（#2175）。transformはoffsetTopに
            // 影響しないため、追従は上の2つと両立する。
            <ul
              ref={listRef}
              className="relative min-h-0 flex-1 max-md:overflow-x-hidden overflow-y-auto overscroll-contain"
            >
              {pinnedSection && <li>{pinnedSection}</li>}

              {/* 保留中で一覧から外したぶんの1行（#2398）。**件数には足さず、消えたことだけを伝える**
                  ——マージ待ちPRが「CI・判定の完了待ちが3件あります」を件数に足さずに出しているのと
                  同じ扱い（#2081）。「表示」で開くと、その場で解除できる */}
              {snoozeEnabled && snoozedTotal > 0 && (
                <li className={cn(COUNT_BAR_CLASS, "bg-slate-500/5")}>
                  <p className={cn(COUNT_BAR_TEXT_CLASS, "flex items-center gap-1.5")}>
                    <Clock className="size-3 shrink-0" />
                    <span>
                      保留中{" "}
                      <span className="font-medium text-foreground tabular-nums">
                        {snoozedTotal}件
                      </span>
                      （{describeSnoozeResume(snoozedEntries, now)}）
                    </span>
                  </p>
                  <div className={COUNT_BAR_ACTIONS_CLASS}>
                    <Button
                      size="xs"
                      variant="outline"
                      className="shrink-0"
                      aria-expanded={isSnoozedOpen}
                      onClick={() => setIsSnoozedOpen((open) => !open)}
                    >
                      {isSnoozedOpen ? "隠す" : "表示"}
                    </Button>
                  </div>
                </li>
              )}
              {snoozeEnabled && isSnoozedOpen && (
                <li className="border-b bg-slate-500/5">
                  {snoozedPinned?.section}
                  <ul>{snoozedIssues.map(renderSnoozedRow)}</ul>
                </li>
              )}

              {/* 承認待ち・作業待ちはPRと公開の行が先頭にあるので、Issueが0件でも空とは言わない */}
              {issues.length === 0 && !(showTodo && pinnedCount > 0) && (
                <li className={EMPTY_MESSAGE_CLASS}>{EMPTY_MESSAGE}</li>
              )}
              {isGrouped
                ? repoGroups!.flatMap((group) => [
                    <li key={`group-${group.repositoryFullName}`}>
                      <GroupHeader group={group} />
                    </li>,
                    ...group.issues.map((issue) => renderIssueRow(issue, false)),
                  ])
                : issues.map((issue) => renderIssueRow(issue, true))}
              {/* MobileBottomNavのnav（min-h-14）と同じ高さの空白。ボトムナビは通常フローの
                  兄弟要素で本来重ならないはずだが、実機では末尾のIssueがフッターに隠れて
                  見えない事象が報告されたため、スクロールで確実に隠れずに表示できるよう
                  保険として同じ高さの空白ボックスを追加する（#677） */}
              {/* 予約バーがある間は切り替え行が隠れ、フッターぶんの余白はバーが持つ（#6182） */}
              {footerSpacing && !bulkDockVisible && (
                <li aria-hidden className="h-(--mobile-bar-space) shrink-0" />
              )}
            </ul>
          )}
        </div>
      </div>

      {stashTarget && stashTarget.wait.dependency && (
        <StashConfirmDialog
          open
          onOpenChange={(open) => {
            if (!open) setStashIssueId(null);
          }}
          target={{
            repositoryFullName: stashTarget.issue.repositoryFullName,
            issueNumber: stashTarget.issue.number,
            host: stashTarget.session.host,
            tmuxSessionName: stashTarget.session.tmuxSessionName,
          }}
          instruction={buildDependencyResumeInstruction(stashTarget.wait.dependency, {
            selfCheck: isScheduledSelfCheckResume(stashTarget.wait),
          })}
          busy={dispatch.isSubmitting}
          onConfirm={() =>
            resumeDependencyWait(stashTarget.issue.id, stashTarget.wait.id, true)
          }
        />
      )}

      {/* 予約実行へ登録する固定バー（#3284）。一覧の列の下端に貼り付く。選択中と、登録の結果を
          伝えているあいだだけ出す。**スクロール領域の外**（ルートの最後の子）に置く */}
      {bulkDockVisible && (
        <BulkReserveDock
          // スマホはフッターが画面の下端に重なる（#5990）。そのぶん下を空けて押せるようにする（#6182）
          className={footerSpacing ? "pb-(--mobile-nav-space)" : undefined}
          active={bulkActive}
          selectedCount={bulkSelectedTargets.length}
          selectableCount={bulkSelectableIssues.length}
          hostNames={bulkHostNames}
          progress={bulk.progress}
          summary={bulk.summary}
          model={bulk.model}
          onModelChange={bulk.setModel}
          onSelectAll={() => bulk.replaceSelection(bulkSelectableIssues.map((issue) => issue.id))}
          onClear={() => bulk.replaceSelection([])}
          onSubmit={() => void bulk.submit(bulkSelectedTargets)}
          onDismissSummary={bulk.dismissSummary}
          onOpenNightlyRun={onOpenNightlyRun}
        />
      )}
    </div>
  );
}
