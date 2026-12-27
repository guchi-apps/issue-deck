"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { useSearchParams } from "next/navigation";
import { useHistoryNavigation } from "@/hooks/use-history-navigation";
import { isMergeCheckRunning } from "@/lib/check-user-attention";
import { PUBLISH_SCREEN_FOCUS_PARAM } from "@/lib/publish-flow/branch";
import { isReleaseCandidateHeadRef, isLegacyReleaseCandidateHeadRef, rcSequenceOf } from "@/lib/release-branch";
import { decidePublishForPullRequest, ReleasePublishAction } from "@/components/dashboard/release-publish-action";
import { JourneyMoreActions, ReleaseJourneyInline, ReleaseJourneyNow, ReleaseJourneySteps } from "@/components/dashboard/release-journey";
import { ReleaseJourneyCancel } from "@/components/dashboard/release-journey-cancel";
import { useReleaseRc } from "@/hooks/use-release-rc";
import type { BranchFlowHistoryStatus } from "@/hooks/use-branch-flow-history";
import {
  ArrowUpToLine,
  Check,
  ChevronDown,
  Settings2,
  ChevronRight,
  CircleAlert,
  CircleDashed,
  CircleHelp,
  CirclePlay,
  CircleCheckBig,
  Clock,
  ExternalLink,
  GitBranch,
  Hourglass,
  GitMerge,
  History,
  Loader2,
  Lock,
  Play,
  RefreshCw,
  Rocket,
  Square,
  Stamp,
  TriangleAlert,
  Wrench,
  type LucideIcon,
} from "lucide-react";

import { DeviceBuildInstructions, shortOid } from "@/components/dashboard/device-build-instructions";
import { GithubReferenceLink } from "@/components/dashboard/github-reference-link";
import { useGithubReferenceNavigation } from "@/components/dashboard/github-reference-navigation";
import { PullRequestChecksStrip } from "@/components/dashboard/pull-request-checks-strip";
import {
  PullRequestHealthRow,
  hasPullRequestHealthChips,
  PullRequestHealthSummaryChips,
} from "@/components/dashboard/pull-request-health-chips";
import {
  MergeJudgementBadge,
  PullRequestMetaBadge,
  PullRequestStateIcon,
  UserMergeRequiredBadge,
  pullRequestKindLabel,
} from "@/components/dashboard/pull-request-badges";
import { PullRequestMergeButton } from "@/components/dashboard/pull-request-merge-button";
import { PullRequestMergeHoldNotice } from "@/components/dashboard/pull-request-merge-hold";
import { PullToRefreshIndicator } from "@/components/dashboard/pull-to-refresh-indicator";
import type { IosDistributionFixIssueDraft } from "@/lib/ios-distribution-failure";
import { DeployFailureAlert } from "@/components/dashboard/deploy-failure-alert";
import { RepositoryDeployButton } from "@/components/dashboard/repository-deploy-button";
import { WorkflowRunProgressPanel } from "@/components/dashboard/workflow-run-progress-panel";
import { RepositoryReleaseButton } from "@/components/dashboard/repository-release-button";
import {
  IosFixIssueDraftContext,
  IosReleaseGroupPanel,
  type IosFixIssueOrigin,
} from "@/components/dashboard/ios-release-group-panel";
import {
  IosDistributingBadge,
  IosDistributionIcon,
  useIosDistributionState,
} from "@/components/dashboard/ios-distribution-icon";
import { PublishBulkButton } from "@/components/dashboard/publish/publish-bulk-button";
import {
  PullRequestRow,
  PublishProgressInline,
  PublishRepositoryScreen,
} from "@/components/dashboard/publish/publish-repository-screen";
import { usePublishFlow } from "@/hooks/use-publish-flow";
import {
  describeLiveVersion,
  publishPendingChanges,
  publishWaitingChanges,
  pullRequestTitleLookup,
  splitLiveReleaseGroups,
} from "@/lib/publish-flow/pending";
import { useReleasePreparation } from "@/hooks/use-release-preparation";
import { applyReleasePrepState } from "@/lib/release-prep-state";
import { ReleasePreparationAlert } from "@/components/dashboard/release-preparation-alert";
import { ReleaseRebuildButton } from "@/components/dashboard/release-rebuild-button";
import {
  ReleaseVerificationBrief,
} from "@/components/dashboard/release-review-sections";
import { getWebviewIosRepository } from "@/lib/webview-ios-repos";
import { ResizeHandle } from "@/components/dashboard/resize-handle";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useNow } from "@/hooks/use-now";
import { usePersistedState } from "@/hooks/use-persisted-state";
import { usePullToRefresh } from "@/hooks/use-pull-to-refresh";
import { useResizableWidth } from "@/hooks/use-resizable-width";
import {
  AUTO_REFRESH_INTERVAL_OPTIONS,
  autoRefreshIntervalLabel,
  describeAutoRefreshState,
  describeRefreshButtonHint,
  type AutoRefreshIntervalMs,
} from "@/lib/auto-refresh";
import { describeBranchFlow, type BranchFlowGuidanceKind } from "@/lib/branch-flow-guidance";
import { selectBranchViewRepositories, type BranchViewMode } from "@/lib/branch-view-visibility";
import { useTriggerPending } from "@/hooks/use-trigger-pending";
import { resolveReleaseStageBadges, type ReleaseStageBadge } from "@/lib/release-stage-badges";
import { isReleaseJourneyNeedingUser, resolveReleaseJourney, type ReleaseJourney, isReleaseJourneyMerged } from "@/lib/release-journey";
import { resolvePullRequestHealth, type PullRequestHealthDisposition } from "@/lib/pull-request-health";
import {
  DEVELOP_BRANCH,
  MAIN_BRANCH,
  MERGED_TO_MAIN_GROUP_KEY,
  formatUnreleasedSummary,
  countOpenManualSteps,
  hasChangesAfterReleaseFreeze,
  splitLanesByReleaseCandidate,
  splitUnreleasedByReleaseCandidate,
  splitLanesByReleaseFreeze,
  isClosedLane,
  repositoryUnreleasedSummary,
  resolveReleaseMergeTarget,
  type BranchFlow,
} from "@/lib/branch-flow";
import {
  isReleaseCandidateClear,
  resolvePullRequestReleaseVerification,
  type ReleaseCandidateVerification,
} from "@/lib/release-candidate-status";
import { formatMonthDay, formatMonthDayTime, formatTimeOfDay } from "@/lib/format-date-time";
import { formatRelativeDate } from "@/lib/format-relative-date";
import { getProgressStatusDef } from "@/lib/issue-progress";
import {
  canMergeFromDeck,
  isMergeJudgementPending,
  isMergeWaitingForChecks,
  requiresUserMerge,
} from "@/lib/pull-request-list";
import { getRepoColor } from "@/lib/repo-color";
import { cn } from "@/lib/utils";
import type {
  BranchFlowDeployState,
  BranchFlowDeployStateKind,
  BranchFlowDeviceBuild,
  BranchFlowIssuePriority,
  BranchFlowIssueRef,
  BranchFlowIssueTracking,
  BranchFlowReferencedPullRequest,
  BranchFlowLane,
  BranchFlowLaneStatus,
  BranchFlowManualStep,
  BranchFlowReleaseGroup,
  BranchFlowRepository,
  BranchFlowStartedIssue,
} from "@/types/branch-flow";
import type { PullRequestSummary } from "@/types/pull-request";

type BranchFlowViewProps = {
  flow: BranchFlow;
  /**
   * ブランチ画面でのリポジトリ表示の設定（#5087。リポジトリのフルネーム→モード）。未指定・未設定は
   * 常に表示。**絞るのは並べるときだけ**で、取得・一括リリースの対象は`flow`の全件のまま
   */
  branchViewModes?: Record<string, BranchViewMode>;
  fetchedAt: string | null;
  isLoading: boolean;
  /**
   * 自動更新も含めて取得が飛んでいるか（#1767）。更新アイコンの回転にだけ使い、
   * ボタンの無効化・「読み込み中...」には使わない（自動更新のたびに操作できなくなるため）。
   * 渡されない場合は`isLoading`と同じ扱い。
   */
  isRefreshing?: boolean;
  error: string | null;
  /** ブランチ状況を取得できなかったリポジトリ（PRだけで組み立てている） */
  failedRepositories: string[];
  /** PR一覧の取得に失敗したリポジトリ（#5774） */
  pullRequestFailedRepositories?: string[];
  /**
   * マージ済み（クローズ済み）のPRまで取得できているか（#1711）。
   *
   * **この画面のリリースの束は、クローズ済みのPRが揃って初めて組み立てられる。** PR一覧の母集団は
   * この画面を開いたときに`open`から`all`へ広がる（`hooks/use-pull-requests.ts`）ため、広がる前の
   * 一瞬は「マージ済みのPRが1件も無い」状態を描くことになる。本番デプロイの直後は進行中の作業も
   * 無いため、その一瞬が「何も無い・リリース済みを開くボタンも無い」画面として現れていた
   * （PWAはデプロイを検知して自動でリロードするため、ちょうどこの画面が出ている時間と重なる）。
   */
  mergedPullRequestsLoaded: boolean;
  /**
   * 開いた状態で見せるリポジトリ（#1750）。PCの左メニューで選択中のリポジトリを渡す。
   *
   * **この画面はリポジトリ絞り込みを適用しない**（横断で流れを俯瞰する場所のため）ので、
   * 選択は「絞る」ではなく「先頭へ寄せて展開する」形で効かせる。並べ替えは
   * `orderRepositoriesBySelection`が済ませてあり、ここは開閉だけを扱う。
   * スマホにはリポジトリ絞り込みが無いため渡さない。
   */
  expandedRepositoryFullNames?: readonly string[];
  /**
   * 自動更新の間隔（#1767）。`null`＝自動更新しない。**画面に出す間隔もこの値で、
   * 「有効かどうか」を別に持たない**——別々に持つと表示と実際の間隔がずれうる。
   */
  autoRefreshIntervalMs?: AutoRefreshIntervalMs;
  /**
   * デプロイ状況（`use-deploy-status.ts`）だけが回っている間隔（#1797）。回っていなければ`null`。
   *
   * この画面の既定は「自動更新しない」だが、**本番デプロイが動いている間はデプロイ状況だけが
   * 30秒ごとに取り直されている**。それを出さないと、画面には「手動更新のみ」と書いてあるのに
   * 表示が勝手に進む状態になる。
   */
  deployAutoRefreshIntervalMs?: AutoRefreshIntervalMs;
  /** 自動更新の間隔をメニューから変えたとき（#1767）。渡さない場合はメニューを出さない */
  onChangeAutoRefreshInterval?: (intervalMs: AutoRefreshIntervalMs) => void;
  onRefresh: () => void;
  /**
   * この画面からPRをマージできたとき（#1756）。**再取得より先にマージ済みとして描くのは
   * 親の仕事**で、それが同じPRを二度マージできないことの根拠になっている
   * （`lib/pull-request-list.ts`の`applyOptimisticMerges`）。
   *
   * 渡されない場合は`onRefresh`だけを呼ぶ（＝再取得が返るまでマージ待ちのまま残る）。
   */
  onMerged?: (pullRequest: PullRequestSummary) => void;
  /**
   * iOS配布が失敗した束の「修正Issueを起案」（#3784）。**ここでは起票せず**、下書き入りの
   * 新規作成ダイアログを開く。渡さない場合はボタンを出さない。
   */
  onDraftIosFixIssue?: (draft: IosDistributionFixIssueDraft, origin: IosFixIssueOrigin) => void;
  /**
   * 一覧を下へ引っ張ったときに実行する更新（#1958）。**渡した画面でだけ有効になる。**
   * 引っ張るという操作はタッチにしか無く、PCの画面は渡さないので今までどおり
   * （Issue一覧の`onPullToRefresh`と同じ扱い。#1893）。
   */
  onPullToRefresh?: () => Promise<unknown> | void;
  /** 「表示リポジトリを編集」を押したとき（#5452）。設定の「リポジトリ」を開く。渡さなければボタンを出さない */
  onEditBranchView?: () => void;
  /**
   * ヘッダーの更新ボタンを回転アイコンだけにするか（#1958）。スマホで渡す。
   *
   * 引っ張って更新できるようになったぶん「更新」の文字は要らなくなり、その幅を
   * 見出しと「◯リポジトリ・◯時点」の行へ回す。**押したときの動きと読み上げ用の名前は
   * 変えない**——引っ張れることに気づいていない人の手段を消さないため。
   */
  refreshIconOnly?: boolean;
  /**
   * PCで左右2ペインに分けるか（#2157）。**渡した画面でだけ有効になる**（スマホは渡さない）。
   *
   * 1カラムのまま行の下へ展開していたころは、横幅が余っているのに縦へ伸び、一覧と中身を
   * 同時に見られなかった。左に畳んだ1行だけを残し、流れ図は右ペインで独立してスクロールさせる。
   *
   * **渡しても幅が足りなければ従来どおり折りたたむ**（`SPLIT_MIN_WIDTH`）。左メニューを開いた
   * まま狭いウィンドウで見ると、右ペインが読めない幅まで潰れるため。
   */
  splitLayout?: boolean;
  /** ヘッダーの左に置く戻るボタン等（スマホ画面向け） */
  headerLeading?: React.ReactNode;
  /** 見出しの右に置くボタン（スマホの実行状況。#1638。PCからは渡さない） */
  headerActions?: React.ReactNode;
  className?: string;
  style?: CSSProperties;
  /** スマホのボトムナビと最後の項目が重ならないよう末尾に余白を入れる */
  footerSpacing?: boolean;
  /**
   * 「過去のリリース」で表示済みの版を出し切ったあと、さらに古い版をGitHubから取り足す（#4844）。
   * 渡さない場合は取り足しの導線を出さない（取得済みの範囲だけを出す従来の形）。
   */
  releaseHistory?: BranchFlowReleaseHistory;
};

/** 「過去のリリース」の追加取得（#4844）。状態と取得の起動は`hooks/use-branch-flow-history.ts`が持つ */
export type BranchFlowReleaseHistory = {
  statusFor: (repositoryFullName: string) => BranchFlowHistoryStatus;
  loadMore: (repositoryFullName: string) => void;
};

/**
 * 左右2ペインに分けるのに要る、この画面自身の最小幅（#2157）。
 *
 * **見るのはウィンドウ幅ではなくこの画面が占めている幅。** 左メニューは畳めるうえ幅も
 * 変えられるので、同じウィンドウ幅でも中央に残る幅は倍近く違う。
 */
const SPLIT_MIN_WIDTH = 880;

/** 右ペインのid（#2157）。畳んだ1行の`aria-controls`が指す先 */
const DETAIL_PANE_ID = "branch-flow-detail";

/** リンクから開いた行（#5970）を強調しておく時間 */
const FOCUS_HIGHLIGHT_MS = 2500;

/** 左ペイン（リポジトリ一覧）の幅（#2157）。左メニュー・Issue一覧と同じくドラッグで変えられる */
const LIST_PANE_WIDTH = {
  storageKey: "issue-deck:branch-flow-list-width",
  defaultWidth: 360,
  minWidth: 280,
  maxWidth: 640,
  handleSide: "right",
} as const;

/**
 * 要素の幅が閾値以上か（#2157）。
 *
 * CSSのブレークポイントでは足りない——分けるかどうかを決めるのはウィンドウ幅ではなく、
 * 左メニューを引いた残りの幅だから。`ResizeObserver`が無い環境（テストのjsdom・SSR）では
 * 初回の実測だけを使い、幅が取れなければ分割しない（＝従来の折りたたみ）側へ倒す。
 */
function useIsWiderThan(ref: RefObject<HTMLElement | null>, minWidth: number): boolean {
  const [isWide, setIsWide] = useState(false);

  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;

    // 実測した値を状態へ移すだけで、描画のたびに走るものではない（ResizeObserverが呼ぶ）
    const measure = () => setIsWide(element.getBoundingClientRect().width >= minWidth);
    measure();

    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref, minWidth]);

  return isWide;
}

/**
 * まだどのバージョンにも乗っていないレーンの状態（#1510）。
 *
 * マージ済みのレーンにはバッジを出さない——**どのリリースの横線の下にいるか**が
 * 「developへマージ済み」「main未反映」「vX.Y.Zで本番反映」をまとめて表すため。
 */
const LANE_STATUS_LABEL: Partial<Record<BranchFlowLaneStatus, string>> = {
  "no-pull-request": "PR未作成",
  open: "マージ待ち",
  closed: "クローズ（未マージ）",
};

/** レーンの状態を表すピル。マージ待ちだけ色を付ける */
function LaneStatusBadge({
  status,
  pullRequests = [],
}: {
  status: BranchFlowLaneStatus;
  /** レーンのPR。openのとき、問題や検証中のPRを単なる「マージ待ち」と言わないために使う（#4015） */
  pullRequests?: PullRequestSummary[];
}) {
  const disposition = status === "open" ? laneDisposition(pullRequests) : "clear";
  const failing = status === "open" && pullRequests.some((pullRequest) => resolvePullRequestHealth(pullRequest).failing);
  const label =
    disposition === "human"
      ? failing
        ? "要対応"
        : "要判断"
      : disposition === "auto"
        ? "検証・修正中"
        : LANE_STATUS_LABEL[status];
  if (!label) return null;
  return (
    <span
      className={cn(
        "shrink-0 rounded-full px-2 py-0.5 text-xs ring-1 ring-inset",
        // 琥珀は人の確認待ち、赤は問題を抱えた状態、紫は検証・修正の実行中（#4293）。
        // 人の判断待ちは破線の枠＋「？」で、公開承認（琥珀の塗り）と見分ける（#5099）
        disposition === "human"
          ? failing
            ? "bg-destructive/10 text-destructive ring-destructive/60"
            : "inline-flex items-center gap-0.5 bg-amber-500/10 text-amber-700 ring-0 outline-1 -outline-offset-1 outline-dashed outline-amber-500 dark:text-amber-400"
          : disposition === "auto"
            ? "bg-violet-500/10 text-violet-700 ring-violet-500/60 dark:text-violet-300"
            : status === "open"
              ? "bg-primary/15 text-primary ring-primary"
              : "bg-muted text-muted-foreground ring-border",
      )}
    >
      {disposition === "human" && !failing && <CircleHelp className="size-3 shrink-0" aria-hidden="true" />}
      {label}
    </span>
  );
}

/** レーンの全PRのうち最も重い扱い。人の対応 > 待てば進む > なし */
function laneDisposition(pullRequests: PullRequestSummary[]): PullRequestHealthDisposition {
  const dispositions = pullRequests.map((pullRequest) => resolvePullRequestHealth(pullRequest).disposition);
  if (dispositions.includes("human")) return "human";
  if (dispositions.includes("auto")) return "auto";
  return "clear";
}

/**
 * 本番デプロイの状態を表すピル（#1579）。
 *
 * **mainへマージしただけでは本番に出ていない。** リリースの束の見出しでは長い方の文言
 * （「本番へデプロイ中」）、畳んだ1行では短い方（「デプロイ中」）を使う。
 */
const DEPLOY_STATE_LABEL: Record<BranchFlowDeployStateKind, string> = {
  waiting: "デプロイ待ち",
  running: "本番へデプロイ中",
  success: "デプロイ成功",
  failure: "デプロイ失敗",
};

const DEPLOY_STATE_LABEL_COMPACT: Record<BranchFlowDeployStateKind, string> = {
  waiting: "デプロイ待ち",
  running: "デプロイ中",
  success: "デプロイ成功",
  failure: "デプロイ失敗",
};

/**
 * 画面から起こした出し直し（#2020）の文言。**リリースの本番反映と言葉を分ける。**
 * 同じ「デプロイ失敗」でも、意味が「その版が本番に出ていない」か「出ている版の出し直しに
 * 失敗した」かで、次にやることが違う。成功と待ちは出し直しでも読み方が変わらないため据え置く。
 */
const MANUAL_DEPLOY_STATE_LABEL: Partial<Record<BranchFlowDeployStateKind, string>> = {
  running: "本番へ再デプロイ中",
  failure: "再デプロイ失敗",
};

const MANUAL_DEPLOY_STATE_LABEL_COMPACT: Partial<Record<BranchFlowDeployStateKind, string>> = {
  running: "再デプロイ中",
  failure: "再デプロイ失敗",
};

/**
 * 失敗を自動で再実行した後の文言（#2134）。**手動の出し直しより優先して出す。**
 *
 * 出したいのは「誰かが1回やり直している」ことで、それは押したのが人でも`deploy-retry.yml`でも
 * 変わらない。走っている最中に何も言わないと、人は自分で「本番へ再デプロイ」を押しに行く
 * しかないと読む。失敗まで来たときは逆に、**やり直しても駄目だった＝人が見る番**という意味に
 * なるので、ここだけは押し直しを促さない言い方にする。
 */
const AUTO_RETRIED_DEPLOY_STATE_LABEL: Partial<Record<BranchFlowDeployStateKind, string>> = {
  running: "自動で再デプロイ中",
  failure: "再デプロイしても失敗",
};

const AUTO_RETRIED_DEPLOY_STATE_LABEL_COMPACT: Partial<Record<BranchFlowDeployStateKind, string>> =
  {
    running: "自動で再デプロイ中",
    failure: "再デプロイも失敗",
  };

/** 配色はリリースの横線（purple）・失敗（destructive）・成功（green）に合わせる */
const DEPLOY_STATE_CLASS: Record<BranchFlowDeployStateKind, string> = {
  waiting: "bg-muted text-muted-foreground ring-border",
  running: "bg-purple-500/15 text-purple-700 ring-purple-500 dark:text-purple-300",
  success:
    "bg-green-500/10 text-green-700 ring-green-600/50 dark:text-green-400 dark:ring-green-500/50",
  failure: "bg-destructive/15 font-medium text-destructive ring-destructive",
};

function DeployStateIcon({ kind }: { kind: BranchFlowDeployStateKind }) {
  switch (kind) {
    case "running":
      return <Loader2 className="size-3 shrink-0 animate-spin" aria-hidden="true" />;
    case "success":
      return <Check className="size-3 shrink-0" aria-hidden="true" />;
    case "failure":
      return <CircleAlert className="size-3 shrink-0" aria-hidden="true" />;
    default:
      return <Clock className="size-3 shrink-0" aria-hidden="true" />;
  }
}

function DeployStateBadge({
  deploy,
  compact = false,
  linkToRun = true,
}: {
  deploy: BranchFlowDeployState | null;
  /** 畳んだ1行向けの短い文言にする */
  compact?: boolean;
  /**
   * 実行ログへのリンクにするか。**畳んだ1行はそれ自体が`<button>`なので必ずfalseにする**
   * （ボタンの中にリンクを入れられない）。
   */
  linkToRun?: boolean;
}) {
  if (!deploy) return null;

  const label =
    (deploy.autoRetried
      ? (compact ? AUTO_RETRIED_DEPLOY_STATE_LABEL_COMPACT : AUTO_RETRIED_DEPLOY_STATE_LABEL)[
          deploy.kind
        ]
      : undefined) ??
    (deploy.manual
      ? (compact ? MANUAL_DEPLOY_STATE_LABEL_COMPACT : MANUAL_DEPLOY_STATE_LABEL)[deploy.kind]
      : undefined) ??
    (compact ? DEPLOY_STATE_LABEL_COMPACT : DEPLOY_STATE_LABEL)[deploy.kind];
  const content = (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-xs ring-1 ring-inset",
        DEPLOY_STATE_CLASS[deploy.kind],
      )}
    >
      <DeployStateIcon kind={deploy.kind} />
      {label}
    </span>
  );

  // 実行ログはアプリ内に対応する画面が無いので別タブで開く（`release-progress.tsx`と同じ）
  return deploy.htmlUrl && linkToRun ? (
    <a
      href={deploy.htmlUrl}
      target="_blank"
      rel="noopener noreferrer"
      className="shrink-0 hover:underline"
      title="GitHub Actionsで実行ログを開く"
    >
      {content}
    </a>
  ) : (
    content
  );
}

/**
 * 実行の内訳を開閉する小さなトリガー（#2777）。
 *
 * **状態のピル自体は実行ログへのリンクのまま残す。** ピルの押下を開閉へ置き換えると、
 * これまで1回で開けていたGitHubの実行ログが開けなくなる。行き先を減らさずに内訳を足すため、
 * 開閉は隣の独立したボタンが持つ。
 */
function RunDetailToggle({ expanded, onToggle }: { expanded: boolean; onToggle: () => void }) {
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-expanded={expanded}
      className="inline-flex shrink-0 items-center rounded p-0.5 text-muted-foreground hover:text-foreground"
      title={expanded ? "実行の内訳を閉じる" : "実行の内訳を開く"}
      aria-label={expanded ? "実行の内訳を閉じる" : "実行の内訳を開く"}
    >
      {expanded ? (
        <ChevronDown className="size-3.5" aria-hidden="true" />
      ) : (
        <ChevronRight className="size-3.5" aria-hidden="true" />
      )}
    </button>
  );
}

/**
 * Issue行の追跡情報（#4748）。現在地（依存待ち=青・操作不要／本人の操作待ち=橙）、リリース前／後、
 * 待っている前提を出す。色の意味はIssue詳細・一覧（`issue-work-summary.tsx`）と同じ。
 */
function IssueTrackingBadges({ tracking }: { tracking?: BranchFlowIssueTracking | null }) {
  if (!tracking) return null;
  return (
    <>
      {tracking.waitKind === "dependency_wait" && (
        <span className="shrink-0 rounded-full bg-blue-500/10 px-2 py-0.5 text-[11px] text-blue-700 dark:text-blue-400">
          依存待ち
        </span>
      )}
      {tracking.waitKind === "user_action" && (
        <span className="shrink-0 rounded-full bg-amber-500/10 px-2 py-0.5 text-[11px] text-amber-700 dark:text-amber-400">
          本人の操作待ち
        </span>
      )}
      {tracking.timing === "pre-release" && (
        <span className="shrink-0 rounded-full bg-emerald-500/10 px-2 py-0.5 text-[11px] text-emerald-700 dark:text-emerald-400">
          リリース前必須
        </span>
      )}
      {tracking.timing === "post-release" && (
        <span className="shrink-0 rounded-full border border-dashed px-2 py-0.5 text-[11px] text-muted-foreground">
          リリース後
        </span>
      )}
    </>
  );
}

/** 待っている前提の1行。待つだけで操作は要らない（#4748） */
function IssueBlockingLine({ tracking }: { tracking?: BranchFlowIssueTracking | null }) {
  if (!tracking || tracking.blocking.length === 0) return null;
  const head = tracking.blocking[0];
  const rest = tracking.blocking.length > 1 ? `（ほか${tracking.blocking.length - 1}件）` : "";
  return (
    <p className="min-w-0 break-words text-xs text-muted-foreground">
      前提が{tracking.blocking.length}件残っています: {head.reference}（{head.label}）{rest}
    </p>
  );
}

function IssueLine({
  repositoryFullName,
  issue,
  /** 同じレーンのPRのタイトル。一致するときはタイトルを繰り返さない（#1510） */
  pullRequestTitle,
}: {
  repositoryFullName: string;
  issue: BranchFlowIssueRef;
  pullRequestTitle?: string;
}) {
  const sameTitle = issue.title !== null && issue.title === pullRequestTitle;

  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
      <GithubReferenceLink
        href={`https://github.com/${repositoryFullName}/issues/${issue.number}`}
        reference={{ repositoryFullName, number: issue.number, kind: "issue" }}
        className="min-w-0 max-w-full break-words text-xs text-primary hover:underline"
      >
        Issue #{issue.number}
        {issue.title && !sameTitle ? ` ${issue.title}` : ""}
      </GithubReferenceLink>
      {sameTitle && <span className="text-xs text-muted-foreground">（PRと同じ題）</span>}
      {issue.progress && (
        <PullRequestMetaBadge>{getProgressStatusDef(issue.progress).label}</PullRequestMetaBadge>
      )}
      {issue.state === null && <span className="text-xs text-muted-foreground">一覧に無い</span>}
      {issue.state === "closed" && <span className="text-xs text-muted-foreground">クローズ済み</span>}
      <IssueTrackingBadges tracking={issue.tracking} />
    </div>
  );
}

/** 参照先のPRの実状態を表す語。本番PRはリリースPR（develop→main）を指す（#4529） */
function describeReferencedPullRequest(pullRequest: BranchFlowReferencedPullRequest): string {
  const target = pullRequest.kind === "release" ? "本番PR" : "PR";
  if (pullRequest.merged) return `${target}（マージ済み）`;
  return pullRequest.state === "open" ? `${target}（オープン）` : `${target}（クローズ済み・置換または取り下げ）`;
}

/**
 * レーンのPRが`#番号`で参照している、PRだった番号（#4529）。Issueとは別の「修正対象」として出し、
 * リンクもIssueでなくPRへ向ける。
 */
function ReferencedPullRequestsLine({
  repositoryFullName,
  pullRequests,
}: {
  repositoryFullName: string;
  pullRequests: BranchFlowReferencedPullRequest[];
}) {
  if (pullRequests.length === 0) return null;

  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
      <span className="shrink-0 text-xs text-muted-foreground">修正対象</span>
      {pullRequests.map((pullRequest) => (
        <span key={pullRequest.number} className="flex min-w-0 flex-wrap items-center gap-x-1">
          <GithubReferenceLink
            href={pullRequest.htmlUrl}
            reference={{ repositoryFullName, number: pullRequest.number, kind: "pull" }}
            className="min-w-0 max-w-full break-words text-xs text-primary hover:underline"
          >
            {pullRequest.kind === "release" ? "本番PR" : "PR"} #{pullRequest.number}
          </GithubReferenceLink>
          <span className="text-xs text-muted-foreground">
            {describeReferencedPullRequest(pullRequest)}
          </span>
        </span>
      ))}
    </div>
  );
}

/**
 * 1本のPRが複数のIssueを扱っている場合の2件目以降（#1455）。
 *
 * **タイトルを出せないもの（DBキャッシュに無い）は番号だけを1行へまとめる**（#1510）。
 * 本文の`#番号`は単なる言及も混ざり、中身が分からないまま1件1行を占めていたため。
 */
function RelatedIssuesLine({
  repositoryFullName,
  issues,
}: {
  repositoryFullName: string;
  issues: BranchFlowIssueRef[];
}) {
  if (issues.length === 0) return null;

  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
      <span className="shrink-0 text-xs text-muted-foreground">関連</span>
      {issues.map((issue) => (
        <span key={issue.number} className="inline-flex min-w-0 max-w-full flex-wrap items-center gap-x-1.5 gap-y-1">
          <GithubReferenceLink
            href={`https://github.com/${repositoryFullName}/issues/${issue.number}`}
            reference={{ repositoryFullName, number: issue.number, kind: "issue" }}
            className="min-w-0 max-w-full break-words text-xs text-primary hover:underline"
          >
            #{issue.number}
            {issue.title ? ` ${issue.title}` : ""}
          </GithubReferenceLink>
          <IssueTrackingBadges tracking={issue.tracking} />
        </span>
      ))}
    </div>
  );
}

/**
 * このレーンから残った手作業Issue（#1510）。
 *
 * 未完了のamberは`00.check-user`と同じ「人の操作を待っている」色に揃えている
 * （`pull-request-badges.tsx`の`UserMergeRequiredBadge`と同じ理由）。
 */
function ManualStepLine({
  repositoryFullName,
  manualStep,
  /** 起点のブランチ名。レーンから離して出すとき（#1586）だけ添える */
  branchName,
}: {
  repositoryFullName: string;
  manualStep: BranchFlowManualStep;
  branchName?: string;
}) {
  const isOpen = manualStep.state === "open";

  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
      <Wrench
        className={cn("size-3 shrink-0", isOpen ? "text-amber-600" : "text-muted-foreground")}
        aria-hidden="true"
      />
      <GithubReferenceLink
        href={`https://github.com/${repositoryFullName}/issues/${manualStep.number}`}
        reference={{ repositoryFullName, number: manualStep.number, kind: "issue" }}
        className={cn(
          "min-w-0 max-w-full break-words text-xs hover:underline",
          isOpen ? "text-amber-700 dark:text-amber-400" : "text-muted-foreground",
        )}
      >
        手作業 #{manualStep.number} {manualStep.title}
      </GithubReferenceLink>
      <span className="shrink-0 text-xs text-muted-foreground">{isOpen ? "未完了" : "完了"}</span>
      <IssueTrackingBadges tracking={manualStep.tracking} />
      {branchName && (
        <>
          <span className="shrink-0 text-xs text-muted-foreground">起点</span>
          <code className="min-w-0 max-w-full truncate rounded bg-muted px-1.5 py-0.5 text-xs">
            {branchName}
          </code>
        </>
      )}
    </div>
  );
}

/**
 * 畳んだ束に残っている未完了の手作業（#1586）。
 *
 * 既定の表示を「次のリリースに乗る分」までに絞ったことで、本番へ出た版に紐づく手作業も
 * 一緒に隠れる。**手作業は版が出た後も残る作業**なので、束の外へ出して常に見せる。
 * 完了済みは残作業ではないため、畳んだ束と一緒に隠したままにする。
 */
function RemainingManualSteps({
  repositoryFullName,
  manualSteps,
  title = "リリース済みの変更に残っている手作業",
}: {
  repositoryFullName: string;
  manualSteps: { manualStep: BranchFlowManualStep; branchName: string }[];
  title?: string;
}) {
  return (
    <div className="mt-3 rounded-md border border-dashed border-amber-500/60 bg-amber-500/5 p-3">
      <p className="flex items-center gap-1.5 text-xs font-medium text-amber-700 dark:text-amber-400">
        <Wrench className="size-3.5" aria-hidden="true" />
        {title}
      </p>
      <ul className="mt-1.5 flex flex-col gap-1">
        {manualSteps.map(({ manualStep, branchName }) => (
          <li key={manualStep.number}>
            <ManualStepLine
              repositoryFullName={repositoryFullName}
              manualStep={manualStep}
              branchName={branchName}
            />
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * レーンにぶら下がるPR1行。
 *
 * **マージボタンを出すのは「ユーザーがマージするしかないPR」だけ**（#1756）。この画面は
 * 手が要るものを探すための画面なのに、開いた先に押せるものが無かった。待てば自動で入るPR
 * （Auto-merge有効・レビュー統合エージェントが自動マージするもの）に出すと、押す必要が
 * 無いものまで押させることになるため、条件はPR一覧と同じ`requiresUserMerge`・
 * `canMergeFromDeck`をそのまま使う（すぐ下の`BumpPullRequestLine`も同じ方針）。
 *
 * **この画面でPRのマージ待ちが見えるのはここだけ**（#2172）。畳んだ1行にも同じ意味のピルを
 * 出していたが、俯瞰する行としては情報量が多いのでやめた。畳んだ行に出ていないことを理由に
 * このバッジ・ボタンまで外すと、ブランチ画面からマージの導線が無くなる。
 */
function PullRequestLine({
  pullRequest,
  onMerged,
  showStatus = false,
}: {
  pullRequest: PullRequestSummary;
  /**
   * CI・レビュー・コンフリクト・判定などの結果を出すか（#4540）。**既定は出さない。**
   * 通常PRの状態はPR一覧・PR詳細が持つので、ここでは番号・タイトルのリンクだけを置く。
   * 本番リリース工程のPR（リリース候補PR）の行だけがtrueを渡す。
   */
  showStatus?: boolean;
  /**
   * マージできたとき。**渡さない行にはマージの導線（バッジもボタンも）を出さない。**
   * リリースの束の見出しはPRの行とは別にマージボタンを持っているため（`ReleaseMergeButton`）、
   * その下に並べるPRの行へ渡すと同じPRのボタンが2つ出る。
   */
  onMerged?: (pullRequest: PullRequestSummary) => void;
}) {
  const kindLabel = pullRequestKindLabel(pullRequest.kind);
  const userMerge = onMerged !== undefined && requiresUserMerge(pullRequest);
  // CI・レビュー・判定の完了待ちのあいだはボタンを出さない（#4783。マージ操作はPR詳細で行う）
  const canMerge = userMerge && canMergeFromDeck(pullRequest) && !isMergeWaitingForChecks(pullRequest);

  return (
    <>
    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
      <PullRequestStateIcon pullRequest={pullRequest} className="size-3.5 shrink-0" />
      <GithubReferenceLink
        href={pullRequest.htmlUrl}
        reference={{
          repositoryFullName: pullRequest.repositoryFullName,
          number: pullRequest.number,
          kind: "pull",
        }}
        className="min-w-0 max-w-full break-words text-xs font-medium hover:underline"
      >
        #{pullRequest.number} {pullRequest.title}
      </GithubReferenceLink>
      {showStatus &&
        (pullRequest.draft ? (
          <PullRequestMetaBadge>ドラフト</PullRequestMetaBadge>
        ) : (
          // CI・レビュー・コンフリクト・自動修正を並べて出す（#4015）。互いを隠さない
          <PullRequestHealthRow pullRequest={pullRequest} />
        ))}
      {/* レビュー・CIの待ちは上の枠が言うので、それ以外の判定段階（リスク判定・自動マージ判定）だけ出す */}
      {showStatus &&
        pullRequest.mergeJudgement.step !== "claude-review" &&
        pullRequest.mergeJudgement.step !== "wait-for-ci" && (
          <MergeJudgementBadge
            mergeJudgement={pullRequest.mergeJudgement}
            ciState={pullRequest.ciState}
          />
        )}
      {pullRequest.autoMergeEnabled && <PullRequestMetaBadge>Auto-merge有効</PullRequestMetaBadge>}
      {/* 種類は「今どうなっているか」ではないので、状態のピルと同じ強さで出さない（#1510） */}
      {kindLabel && pullRequest.kind !== "issue" && (
        <span className="shrink-0 text-xs text-muted-foreground">{kindLabel}</span>
      )}
      {/* ボタンだけを置くと「なぜ自動で入らないのか」が分からないので、理由のバッジも添える。
          コンフリクト等でボタンを出せない場合もバッジは出す——押せないこととは別の事実 */}
      {userMerge && <UserMergeRequiredBadge checksRunning={isMergeCheckRunning(pullRequest)} />}
      {canMerge && (
        <PullRequestMergeButton
          pullRequest={pullRequest}
          onMerged={() => onMerged?.(pullRequest)}
          className="shrink-0"
          variant="outline"
        />
      )}
    </div>
    {/* PR詳細・PR一覧と同じ6チェック（#4366）。共通結果は対象の候補PR・SHAを添えて出す */}
    {showStatus && (
      <PullRequestChecksStrip pullRequest={pullRequest} grouped={false} className="max-w-2xl px-0" />
    )}
    {showStatus && onMerged !== undefined && <PullRequestMergeHoldNotice pullRequest={pullRequest} className="max-w-2xl" />}
    </>
  );
}

/**
 * 流れ図の1行。`develop`のレールから右へ出る枝として描く（#1510）。
 *
 * developへ入っているレーンは塗りつぶしの点、まだ入っていないレーンは破線の枝と
 * 中抜きの点にして、「戻ってきたかどうか」を形で見せる。
 */
function LaneRow({
  repositoryFullName,
  lane,
  onMerged,
}: {
  repositoryFullName: string;
  lane: BranchFlowLane;
  /** レーンのPRをこの画面からマージできたとき（#1756） */
  onMerged: (pullRequest: PullRequestSummary) => void;
}) {
  const merged = lane.status === "merged";
  const headPullRequest = lane.pullRequests[0] ?? null;

  return (
    <li className="relative py-1 pl-[3.35rem] max-sm:pl-[2.6rem]">
      <span
        aria-hidden="true"
        className={cn(
          "absolute top-[0.85rem] left-[2.25rem] w-[0.85rem] max-sm:left-[1.75rem] max-sm:w-[0.7rem]",
          merged ? "border-t border-border" : "border-t border-dashed border-border",
        )}
      />
      <span
        aria-hidden="true"
        className={cn(
          "absolute top-[0.6rem] left-[calc(2.25rem-3px)] size-[7px] rounded-full max-sm:left-[calc(1.75rem-3px)]",
          merged ? "bg-primary" : "border-[1.5px] border-primary bg-background",
        )}
      />

      <div className="flex flex-col gap-1">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <code className="min-w-0 max-w-full truncate rounded bg-muted px-1.5 py-0.5 text-xs">
            {lane.branchName}
          </code>
          <LaneStatusBadge status={lane.status} pullRequests={lane.pullRequests} />
        </div>

        {lane.pullRequests.map((pullRequest) => (
          <PullRequestLine key={pullRequest.id} pullRequest={pullRequest} onMerged={onMerged} />
        ))}

        {lane.issue ? (
          <IssueLine
            repositoryFullName={repositoryFullName}
            issue={lane.issue}
            pullRequestTitle={headPullRequest?.title}
          />
        ) : lane.referencedPullRequests.length === 0 ? (
          <span className="text-xs text-muted-foreground">対応Issue不明</span>
        ) : null}
        <IssueBlockingLine tracking={lane.issue?.tracking} />
        <ReferencedPullRequestsLine
          repositoryFullName={repositoryFullName}
          pullRequests={lane.referencedPullRequests}
        />
        <RelatedIssuesLine
          repositoryFullName={repositoryFullName}
          issues={lane.relatedIssues}
        />
        {lane.manualSteps.map((manualStep) => (
          <ManualStepLine
            key={manualStep.number}
            repositoryFullName={repositoryFullName}
            manualStep={manualStep}
          />
        ))}
        {lane.featureIncomplete.length > 0 && (
          // リリース済みと機能全体の完了は別（#4524・#4748）。本番確認や手作業が残る間は未完了と言う
          <p
            className="min-w-0 break-words rounded-md bg-red-500/10 px-2 py-1 text-xs text-red-700 dark:text-red-400"
            data-testid="lane-feature-incomplete"
          >
            <b>リリース済みですが、機能全体は未完了です。</b>
            残り: {lane.featureIncomplete.join("、")}
          </p>
        )}
      </div>
    </li>
  );
}

/**
 * リリース待ちのPRをこの画面からマージするボタン（#1548）。
 *
 * マージ操作そのものは一覧・詳細と同じ`PullRequestMergeButton`に任せる。**mainへのPRは
 * `mergeWarnings`が本番デプロイの警告を必ず返すため、押すと確認ダイアログを通る。**
 */
function ReleaseMergeButton({
  pullRequest,
  onMerged,
}: {
  pullRequest: PullRequestSummary;
  onMerged: (pullRequest: PullRequestSummary) => void;
}) {
  return (
    <PullRequestMergeButton
      pullRequest={pullRequest}
      onMerged={() => onMerged(pullRequest)}
      className="shrink-0"
      variant="outline"
    />
  );
}

/**
 * 未リリースの束に乗っているバージョンバンプPR（`release/vX.Y.Z`→develop。#1548）。
 *
 * **作業レーンとしては描かない。** バンプPRの本文には今回のリリース対象issueが並ぶため、
 * レーンとして扱うと無関係なIssueがそのレーンの「対応Issue」「関連」としてぶら下がる。
 * ここでは幹の一部として、版・PR・CI状態・待っているマージ先だけを1行で出す。
 *
 * マージボタンは**Auto-mergeが効いていないとき（＝滞留しているとき）だけ**出す。
 * 待てば入るものにボタンを出すと、押す必要がないものまで押させることになる。
 */
function BumpPullRequestLine({
  pullRequest,
  version,
  onMerged,
}: {
  pullRequest: PullRequestSummary;
  version: string | null;
  onMerged: (pullRequest: PullRequestSummary) => void;
}) {
  const health = resolvePullRequestHealth(pullRequest);
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 rounded-md border border-dashed border-purple-500/60 bg-purple-500/5 px-2 py-1.5">
      <span className="shrink-0 text-xs font-medium text-purple-700 dark:text-purple-300">
        版番号の更新{version ? ` v${version}` : ""}
      </span>
      <PullRequestStateIcon pullRequest={pullRequest} className="size-3.5 shrink-0" />
      <GithubReferenceLink
        href={pullRequest.htmlUrl}
        reference={{
          repositoryFullName: pullRequest.repositoryFullName,
          number: pullRequest.number,
          kind: "pull",
        }}
        className="min-w-0 max-w-full break-words text-xs hover:underline"
      >
        #{pullRequest.number} {pullRequest.title}
      </GithubReferenceLink>
      <PullRequestHealthRow pullRequest={pullRequest} />
      {pullRequest.autoMergeEnabled ? (
        <PullRequestMetaBadge>Auto-merge有効</PullRequestMetaBadge>
      ) : (
        // 要修正・CI失敗・コンフリクト・検証中のPRを、問題のない単なるマージ待ちと見せない（#4015）
        !health.blocksPlainMergeWait && (
          <span className="shrink-0 text-xs text-muted-foreground">developへマージ待ち</span>
        )
      )}
      {!pullRequest.autoMergeEnabled && (
        <ReleaseMergeButton pullRequest={pullRequest} onMerged={onMerged} />
      )}
    </div>
  );
}

/** 優先度のピル。高だけ色を付ける（低は「後回しでよい」という情報なので目立たせない） */
function IssuePriorityBadge({ priority }: { priority: BranchFlowIssuePriority }) {
  if (priority === "low") return <PullRequestMetaBadge>優先度 低</PullRequestMetaBadge>;
  return <AttentionPill>優先度 高</AttentionPill>;
}

/**
 * 実行ボタンを押して動き出した、まだブランチが無いIssue（#1704・#2386）。
 *
 * 流れ図のいちばん上、作業レーンより上流に置く。**枝も点も破線にして「まだブランチになっていない」
 * ことを形で出す**（破線の意味は「ブランチがまだ無い」で、畳んだ行の未着手〔#3163〕も同じ破線の丸を
 * 使う。着手中は畳んだ行では再生マークの丸に替えたが、この流れ図の点は変えていない）——実線の枝（＝実在するブランチ）と同じ描き方にすると、ブランチが切られたものと
 * 見分けが付かない。
 *
 * **頭出しはしない**（#2386）。3件までに畳んでいたのは未着手（＝バックログ全体）を並べていた
 * ときの都合で、着手中は同時に走っているセッションの本数しかない。ここで畳むと、いま動いて
 * いるものを見に来たのに続きがボタンの下へ隠れる。**0件のときは見出しごと出さない**
 * （何も無いことを毎行に書かない）。
 */
function StartedIssues({
  repositoryFullName,
  issues,
}: {
  repositoryFullName: string;
  issues: BranchFlowStartedIssue[];
}) {
  if (issues.length === 0) return null;

  return (
    <>
      <li className="flex flex-wrap items-center gap-x-2 gap-y-1 pb-0.5 pl-[3.35rem] max-sm:pl-[2.6rem]">
        <span className="text-xs font-medium text-muted-foreground">着手中 {issues.length}件</span>
        <span className="text-xs text-muted-foreground">まだブランチが無いIssue</span>
      </li>

      {issues.map((issue) => (
        <li key={issue.number} className="relative py-1 pl-[3.35rem] max-sm:pl-[2.6rem]">
          <span
            aria-hidden="true"
            className="absolute top-[0.85rem] left-[2.25rem] w-[0.85rem] border-t border-dashed border-muted-foreground/50 max-sm:left-[1.75rem] max-sm:w-[0.7rem]"
          />
          <span
            aria-hidden="true"
            className="absolute top-[0.6rem] left-[calc(2.25rem-3px)] size-[7px] rounded-full border-[1.5px] border-dashed border-muted-foreground/60 bg-background max-sm:left-[calc(1.75rem-3px)]"
          />
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <IssueLine repositoryFullName={repositoryFullName} issue={issue} />
            {issue.priority && <IssuePriorityBadge priority={issue.priority} />}
          </div>
        </li>
      ))}
    </>
  );
}

/**
 * 人の操作を待っていることを表す琥珀のピル（#2038）。
 *
 * **この画面での琥珀は「あなたの番」を意味する**（リリースのマージ待ち・手作業・優先度 高。
 * 開いたPR行の「ユーザーのマージが必要です」も同じ色）。
 * 同じ意味のバッジが同じ見た目でないと色から読み取れないため、写していたクラスをここへ寄せ、
 * リリースのマージ待ちも合流させた。配色の由来は`pull-request-badges.tsx`の
 * `UserMergeRequiredBadge`（`00.check-user`と同じamber）。
 *
 * **ピルにするのは「状態」だけで、件数はピルにしない**（#2243）。畳んだ行の手作業の残数は
 * ここから抜けて`SummaryCount`（オレンジのレンチ＋数字）になった。琥珀という色の意味は
 * そのままで、右端に並ぶ件数どうしの形をそろえるための切り分け。
 *
 * 対になるのが紫の`ReleaseProgressPill`で、あちらは「待っていれば次へ進む」。
 */
function AttentionPill({ children }: { children: React.ReactNode }) {
  return (
    <span className="shrink-0 rounded-full bg-amber-500/15 px-2 py-0.5 text-xs font-medium text-amber-700 ring-1 ring-inset ring-amber-500 dark:text-amber-400">
      {children}
    </span>
  );
}

/**
 * リリースが進行中であることを表す紫のピル（#1931）。畳んだ1行と束の見出しで同じものを使う。
 *
 * **自動で進んでいる間だけ回るアイコンを添える。** 自動で進んでいる状態と、CIが終わって人の
 * マージを待っている状態が同じ見た目だったため、開くまで区別できなかった。アイコンは
 * 「デプロイ中」（`DeployStateIcon`）とまったく同じ形・大きさにして、同じ画面で2種類の
 * 回り方が混ざらないようにしている。文言は変えず、読み上げにだけ実行中であることを足す。
 *
 * 回っている理由は状態によって違う（CI実行中／workflowの起動待ち。#1955）ので、読み上げへ
 * 足す言葉は呼び出し側から渡す。
 */
function ReleaseProgressPill({
  label,
  spinning,
  note,
}: {
  label: string;
  /**
   * 実行中か。trueのときだけ文字の左で円が回り、紫で出す。**起動待ち・キュー待ち・取得できていない状態は
   * 回さず**、点線の円と灰色で区別する（#4602）。動きを抑える設定では回転せず、工程名で読める
   */
  spinning: boolean;
  /** 補足。読み上げに`${label}（${note}）`の形で足す */
  note?: string;
}) {
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-xs ring-1 ring-inset",
        spinning
          ? "bg-purple-500/15 text-purple-700 ring-purple-500 dark:text-purple-300"
          : "bg-muted/40 text-muted-foreground ring-border",
      )}
      title={note}
      aria-label={note ? `${label}（${note}）` : undefined}
    >
      {spinning ? (
        <Loader2 className="size-3 shrink-0 animate-spin motion-reduce:animate-none" aria-hidden="true" />
      ) : (
        <span className="size-3 shrink-0 rounded-full border-2 border-dotted border-current" aria-hidden="true" />
      )}
      {label}
    </span>
  );
}

/**
 * 本番リリース工程の実行中バッジを工程ごとに並べる（#4602）。畳んだ行・束の見出しで同じものを使う。
 * 工程を1つも特定できないときだけ`fallback`が真なら「工程を確認できません」を出す（推測しない）
 */
function ReleaseStagePills({ stages, fallback }: { stages: ReleaseStageBadge[]; fallback: boolean }) {
  if (stages.length === 0) {
    return fallback ? <ReleaseProgressPill label="工程を確認できません" spinning={false} /> : null;
  }
  return (
    <>
      {stages.map((stage) => (
        <ReleaseProgressPill key={stage.key} label={stage.label} spinning={stage.running} note={stage.title} />
      ))}
    </>
  );
}

/**
 * 検証の詳細枠（5秒ごとに取り直す）が状態の変化を見つけたときに、PR一覧を取り直させる（#4390）。
 * 見出し・畳んだ1行・集計はPR一覧の`releaseChecks`から決まり、この画面の自動更新は既定で止まっているため、
 * 詳細枠だけが「完了」へ進んで見出しが「リリース検証中」のまま残る、という食い違いを防ぐ。
 */
const BranchFlowRefreshContext = createContext<(() => void) | null>(null);

/** 「過去のリリース」の追加取得（#4844）。束の描画の途中に何段もあるため、propsではなくContextで届ける */
const BranchFlowHistoryContext = createContext<BranchFlowReleaseHistory | null>(null);

/**
 * リリース候補の検証の問題（赤）と進行（紫）のピル（#4390）。畳んだ1行と束の見出しで同じものを使う。
 *
 * **問題と進行を両方出す**——一方の検証が失敗し、もう一方が実行中のとき、どちらかを隠すと
 * 「待てば進む」か「直す必要がある」かを取り違える。問題が無く進行も無いときは呼ばれない。
 * 理由は`title`と読み上げに入れ、スマホでも読めるよう見出しでは本文の1行（`ReleaseCandidateVerificationReason`）にも出す。
 */
function ReleaseCandidateVerificationPills({ verification }: { verification: ReleaseCandidateVerification }) {
  const { problem } = verification;
  if (!problem) return null;
  return (
    <span
      className="inline-flex shrink-0 items-center gap-1 rounded-full bg-red-500/10 px-2 py-0.5 text-xs font-medium text-destructive ring-1 ring-inset ring-red-500/60"
      title={problem.reasons.join("\n")}
      aria-label={`${problem.label}: ${problem.reasons.join("。")}`}
    >
      <span aria-hidden="true" className="text-[10px] leading-none">
        ■
      </span>
      {problem.label}
    </span>
  );
}

/** 検証の理由を見出しの下へ1行で出す（#4390）。ホバーできないスマホでも読めるようにする */
function ReleaseCandidateVerificationReason({
  verification,
  pullRequest,
}: {
  verification: ReleaseCandidateVerification;
  /** 工程を止めている候補PR。理由の対応先として詳細へのリンクを添える（#4540） */
  pullRequest?: PullRequestSummary | null;
}) {
  if (!verification.detail) return null;
  return (
    <p className={cn("min-w-0 break-words text-xs", verification.problem ? "text-destructive" : "text-muted-foreground")}>
      {verification.detail}
      {pullRequest && (
        <>
          {" "}
          <GithubReferenceLink
            href={pullRequest.htmlUrl}
            reference={{
              repositoryFullName: pullRequest.repositoryFullName,
              number: pullRequest.number,
              kind: "pull",
            }}
            className="whitespace-nowrap font-medium underline"
          >
            候補PR #{pullRequest.number}
          </GithubReferenceLink>
        </>
      )}
    </p>
  );
}

/**
 * 未リリースの束の状態（#4390の判定を通す）。束の見出しと「次のリリース」カード（#4428）で同じ値を使う。
 */
function releaseGroupStateOf(
  group: BranchFlowReleaseGroup,
  deviceBuild: BranchFlowDeviceBuild | null,
): { verificationShown: ReleaseCandidateVerification | null; waitingUserMerge: boolean } {
  const released = group.mergedAt !== null;
  // **CIが実行中の間は「マージ待ち」と言わない**（#1433と同じ基準）。まだマージできない操作を
  // 人へ促すことになるため、そのあいだは自動で進む「リリース中」のままにする。
  //
  // **自動マージ可否の判定中（`claude-review-develop`）も同じく「マージ待ち」と言わない**
  // （#2326）。判定のcheck-runはCI状態の集約から外してある（#1799）ため、Claudeのレビューが
  // 走っている最中でも`ciState`は`success`になり、この見出しには琥珀の「mainへマージ待ち」が
  // 出ていた。その窓のあいだ隣のマージボタンは「判定中」で無効（#1968）なので、押せる操作が
  // 無いのに「あなたの番」と促していたことになる。判定は畳んだ1行（`releaseMergeTarget`）と
  // 同じ`isMergeJudgementPending`を通す。
  //
  // **CIが落ちているときはここでは「マージ待ち」のまま**——畳んだ1行（`releaseMergeTarget`）が
  // `failure`を除くのは、同じ行に赤の「CI失敗」が並んで意味が競合するからで（#2038）、
  // この見出しには失敗を示すものが無く、外すと止まっているリリースが「リリース中」に見える。
  // 失敗そのものはすぐ下のPRの行（`CiStatusButton`）が出す。
  //
  // **Xcodeで実機へ反映するリポジトリ（#3468）では「マージ待ち」と言わない。** mainへは
  // Macのスクリプトが実機に入れた版だけを入れるので、画面で待っているのはマージではなく
  // Macでのビルドからインストール・実機確認まで。そのあいだは`pendingLabel`（「実機未反映」）を出し続ける。
  //
  // **統合検証・全体レビューが進行中・問題ありのあいだも「マージ待ち」と言わない**（#4390）。
  // 判定は畳んだ1行・集計と同じ`resolvePullRequestReleaseVerification`を通す
  const candidateVerification =
    !deviceBuild && !released && group.pullRequest && group.pullRequest.state === "open"
      ? resolvePullRequestReleaseVerification(group.pullRequest)
      : null;
  const verificationShown =
    candidateVerification !== null && !isReleaseCandidateClear(candidateVerification)
      ? candidateVerification
      : null;
  const waitingUserMerge =
    !deviceBuild &&
    verificationShown === null &&
    group.pullRequest !== null &&
    group.pullRequest.state === "open" &&
    group.pullRequest.ciState !== "pending" &&
    !isMergeJudgementPending(group.pullRequest.mergeJudgement);
  return { verificationShown, waitingUserMerge };
}

/**
 * 未リリースの束の状態ピル。人のマージ待ち（琥珀）・実機未反映・検証の問題/進行・自動で進行中（紫）のどれか1つ。
 * 束の見出しと「次のリリース」カード（#4428）で同じものを出す
 */
function ReleaseGroupStatePill({
  group,
  deviceBuild,
}: {
  group: BranchFlowReleaseGroup;
  deviceBuild: BranchFlowDeviceBuild | null;
}) {
  // mainへのマージ待ち（人の操作）は進行バーの琥珀の区切りと文言で出す（#1579・#4930）
  const { verificationShown } = releaseGroupStateOf(group, deviceBuild);
  if (deviceBuild) return <AttentionPill>{deviceBuild.pendingLabel}</AttentionPill>;
  if (!group.pullRequest && !group.bumpPullRequest) {
    // まだPRが無い状態なので、そもそもCIも判定も走っていない
    return <ReleaseProgressPill label="本番未反映" spinning={false} />;
  }
  // 畳んだ行と同じ工程（#5076）。検証の問題・取得不能も工程の区切りとして出る
  const journey = releaseGroupJourneyOf(group);
  if (journey) return <ReleaseJourneyInline journey={journey} />;
  const stages = resolveReleaseStageBadges({
    bumpPullRequest: group.bumpPullRequest,
    candidatePullRequest: group.pullRequest,
  });
  return (
    <>
      {verificationShown && <ReleaseCandidateVerificationPills verification={verificationShown} />}
      <ReleaseStagePills stages={stages} fallback={!verificationShown?.problem} />
    </>
  );
}

/**
 * 未リリースの束の工程（#5076）。人のマージ待ちは畳んだ行と同じ`resolveReleaseMergeTarget`で決める
 * （承認済みの候補を人の番にしない#5064の判定を含む）。デプロイは束がまだmainへ入っていないので渡さない
 */
function releaseGroupJourneyOf(group: BranchFlowReleaseGroup): ReleaseJourney | null {
  return resolveReleaseJourney({
    bumpPullRequest: group.bumpPullRequest,
    candidatePullRequest: group.pullRequest,
    mergeTarget: resolveReleaseMergeTarget(group.pullRequest, group.bumpPullRequest),
    deploy: null,
  });
}

/**
 * リリース1回ぶんの横線（#1510）。`main`のレールと`develop`のレールを結ぶ。
 *
 * **この線より下にぶら下がっているレーンが、そのバージョンに乗った変更。** 本番へ出た版は
 * 実線とひし形、まだ出ていない版は破線と中抜きのひし形で描く。
 *
 * 未リリースの束には、バージョンバンプPR（幹の一部）とmainへのマージ導線も置く（#1548）。
 */
function ReleaseGroupHeader({
  repositoryFullName,
  group,
  releaseButton,
  deviceBuild,
  showIosDistribution = false,
  summarizedInCard = false,
  showMainMarker = true,
  onMerged,
  hideMergeButton = false,
  deployUnknown = null,
}: {
  hideMergeButton?: boolean;
  deployUnknown?: "loading" | "failed" | null;
  repositoryFullName: string;
  group: BranchFlowReleaseGroup;
  releaseButton?: React.ReactNode;
  /**
   * mainのひし形と、developからmainへ向かう矢印を描くか。未リリースの束はレールをdevelopの1本だけにする
   * ため描かない（#4830）
   */
  showMainMarker?: boolean;
  /**
   * この束の状態・主操作・検証を「次のリリース」カード（#4428）が持つ。見出しには状態だけを残し、
   * 同じ操作・検証を2か所に出さない
   */
  summarizedInCard?: boolean;
  /** iOS配布のパネルを出すか。最新のマージ済みの束だけに出す（#3808） */
  showIosDistribution?: boolean;
  /**
   * Xcodeで実機へ反映するリポジトリ（#3468）。渡されたときは「本番」の文言を置き換え、
   * mainへのマージボタンを出さない（mainへはMacのスクリプトがビルドした版だけを入れる）
   */
  deviceBuild?: BranchFlowDeviceBuild | null;
  onMerged: (pullRequest: PullRequestSummary) => void;
}) {
  // デプロイの内訳（#2777）。**既定は閉じたまま**——開いている間だけGitHub APIを消費する。
  const [runDetailOpen, setRunDetailOpen] = useState(false);
  const refreshFlow = useContext(BranchFlowRefreshContext);
  const deployRunId = group.deploy?.runId ?? null;
  const toggleRunDetail = deployRunId !== null ? () => setRunDetailOpen((open) => !open) : undefined;
  const released = group.mergedAt !== null;
  // 分単位の相対表示なので60秒間隔で足りる。リリース済みの束だけ時計を回す
  const now = useNow(60_000, released);
  const webviewIos = getWebviewIosRepository(repositoryFullName);
  // `main`へ直接マージされた作業の束（#2911）。**版もリリースPRも持たない**ので、
  // 「v◯」とも「リリース済み」とも言えず、デプロイの状態も判定できない
  // （`group.deploy`は常にnull）。見出しと日付の文言だけを別にする。
  const mergedToMain = group.key === MERGED_TO_MAIN_GROUP_KEY;
  // **「本番反映」と言い切ってよいのは、デプロイまで済んだときだけ**（#1579）。
  // デプロイの状態が分からない（`deploy`がnull）場合は、従来どおりの文言に戻す。
  //
  // **手動の出し直し（#2020）はこの判定に効かせない。** 出し直しはすでに本番へ出たmainを
  // もう一度出しているだけなので、走っている間や失敗したときにこの版の「本番反映」を
  // 取り消すと、出ている版が出ていないように読める。状態そのものはバッジで出す。
  // デプロイ状況が未取得・取得失敗の間は「本番反映」と言わない（#5774）
  const inProduction =
    deployUnknown === null &&
    (group.deploy === null || group.deploy.kind === "success" || group.deploy.manual);
  const { verificationShown } = releaseGroupStateOf(group, deviceBuild ?? null);

  return (
    <li className="relative pt-3 pb-1 pl-[3.35rem] max-sm:pl-[2.6rem]">
      {!showMainMarker ? null : mergedToMain ? (
        <span
          aria-hidden="true"
          className={cn(
            "absolute top-[1.15rem] left-[0.5rem] w-[2.6rem] max-sm:left-[0.4rem] max-sm:w-[2rem]",
            released ? "border-t-2 border-purple-500" : "border-t-2 border-dashed border-purple-500",
          )}
        />
      ) : (
        /* developのドットからmainのひし形へ向かう、左向きの直線だけの矢印（#3664・#3677）。
           曲げて縦線を引くとdevelopのレールと重なるため、真横に描く。
           developを経由しない`main`直接マージの束には描かない（意味が逆になる） */
        <svg
          aria-hidden="true"
          viewBox="0 0 28 2"
          preserveAspectRatio="none"
          className="absolute top-[calc(1.15rem-1px)] left-[0.5rem] h-0.5 w-[1.75rem] overflow-visible text-purple-500 max-sm:left-[0.4rem] max-sm:w-[1.35rem]"
        >
          <path
            d="M28 1 H5"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeDasharray={released ? undefined : "4 3"}
            vectorEffect="non-scaling-stroke"
          />
          <path d="M10 -4 L3 1 L10 6 Z" fill="currentColor" />
        </svg>
      )}
      {showMainMarker && (
        <span
          aria-hidden="true"
          className={cn(
            "absolute top-[calc(1.15rem-4px)] left-[calc(0.5rem-3px)] size-2 rotate-45 max-sm:left-[calc(0.4rem-3px)]",
            released ? "bg-purple-500" : "border-2 border-purple-500 bg-background",
          )}
        />
      )}
      <span
        aria-hidden="true"
        className="absolute top-[calc(1.15rem-3px)] left-[calc(2.25rem-3px)] size-[7px] rounded-full bg-purple-500 max-sm:left-[calc(1.75rem-3px)]"
      />

      <div className="flex flex-col gap-1">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <span className="text-sm font-semibold text-purple-700 dark:text-purple-300">
            {group.version
              ? `v${group.version}`
              : mergedToMain
                ? `${MAIN_BRANCH}へマージ済み`
                : released
                  ? "リリース済み"
                  : "次のリリース"}
          </span>
          {/* 候補中心の区別（#4560）: 現在の本番版・次のリリース候補・旧方式で進行中の候補 */}
          {released && showIosDistribution && !mergedToMain && (
            <span className="rounded-full bg-green-100 px-2 py-px text-[11px] font-semibold text-green-800 dark:bg-green-950 dark:text-green-300">
              現在の本番版
            </span>
          )}
          {!released && group.pullRequest && isReleaseCandidateHeadRef(group.pullRequest.headRef) && (
            isLegacyReleaseCandidateHeadRef(group.pullRequest.headRef) ? (
              <span className="rounded-full bg-violet-100 px-2 py-px text-[11px] font-semibold text-violet-800 dark:bg-violet-950 dark:text-violet-300">
                旧方式で進行中
              </span>
            ) : (
              <span className="rounded-full bg-blue-100 px-2 py-px text-[11px] font-semibold text-blue-800 dark:bg-blue-950 dark:text-blue-300">
                次のリリース候補
              </span>
            )
          )}
          {released ? (
            <>
              {!inProduction && (
                <>
                  <DeployStateBadge deploy={group.deploy} />
                  {toggleRunDetail && (
                    <RunDetailToggle expanded={runDetailOpen} onToggle={toggleRunDetail} />
                  )}
                </>
              )}
              <span className="text-xs text-muted-foreground">
                {group.mergedAt &&
                  `${formatMonthDay(group.mergedAt)}に${
                    // 直接マージの束は見出しが既に「mainへマージ済み」なので、日付には
                    // 動詞だけを添える。デプロイまで届いたかは判定していないため
                    // 「本番反映」とは言わない（#2911）
                    mergedToMain
                      ? "マージ"
                      : deviceBuild
                        ? deviceBuild.reflectedLabel
                        : inProduction
                          ? "本番反映"
                          : "mainへマージ"
                  }`}
                {deployUnknown === "loading" && "（デプロイ状況を読み込み中）"}
                {deployUnknown === "failed" && "（デプロイ状況を取得できず）"}
              </span>
              {/* いつ頃かを日付だけで測らなくて済むよう、相対時間を添える（#4984）。マウント前は日付のみ */}
              {group.mergedAt && now !== null && (
                <span className="text-xs text-muted-foreground">
                  {`（${formatRelativeDate(group.mergedAt, now)}）`}
                </span>
              )}
              {/* 成功は日付の後ろへ回す。「本番反映」を主にし、その裏付けとして添える */}
              {inProduction && (
                <>
                  <DeployStateBadge deploy={group.deploy} />
                  {toggleRunDetail && (
                    <RunDetailToggle expanded={runDetailOpen} onToggle={toggleRunDetail} />
                  )}
                </>
              )}
            </>
          ) : summarizedInCard ? null : (
            <ReleaseGroupStatePill group={group} deviceBuild={deviceBuild ?? null} />
          )}
          {/* mainへのマージはこの画面で完結させる（#1548）。押すと本番デプロイまで走るため、
              `mergeWarnings`が返す警告で必ず確認ダイアログを通る */}
          {!summarizedInCard && !hideMergeButton && !deviceBuild && group.pullRequest && group.pullRequest.state === "open" && (
            <ReleaseMergeButton pullRequest={group.pullRequest} onMerged={onMerged} />
          )}
          {!summarizedInCard && releaseButton}
        </div>

        {!summarizedInCard && verificationShown && (
          <ReleaseCandidateVerificationReason verification={verificationShown} pullRequest={group.pullRequest} />
        )}

        {/* デプロイのジョブ単位の内訳（#2777）。押したときだけ取得する */}
        {deployRunId !== null && (
          <WorkflowRunProgressPanel
            repositoryFullName={repositoryFullName}
            runId={deployRunId}
            open={runDetailOpen}
            title="本番デプロイの内訳"
            className="mt-0.5 max-w-2xl"
          />
        )}

        {/* 未反映の束には、マージの代わりにMacで打つコマンドを出す（#3468） */}
        {deviceBuild && !released && (
          <DeviceBuildInstructions deviceBuild={deviceBuild} buildTargetOid={deviceBuild.buildTargetOid} />
        )}

        {/* kurashioのiOS TestFlight配布（#3644）。Webのデプロイとは別の行で、iOSの成否を混ぜない */}
        {showIosDistribution && webviewIos && released && group.pullRequest?.merged && (
          <IosReleaseGroupPanel
            owner={repositoryFullName.split("/")[0]}
            repo={repositoryFullName.split("/")[1]}
            prNumber={group.pullRequest.number}
            version={group.version}
          />
        )}

        {/* マージ導線は見出し側（`ReleaseMergeButton`）が持つので、この行には渡さない */}
        {/* 「次のリリース」カードが状態を持つ束は、番号・タイトルとドラフトの印だけにする（#5303）。
            CI・レビュー・6チェック・共通結果の対象はRC詳細（本番PR詳細）で見る */}
        {group.pullRequest && <PullRequestLine pullRequest={group.pullRequest} showStatus={!summarizedInCard} />}
        {group.pullRequest?.draft && summarizedInCard && <PullRequestMetaBadge>ドラフト</PullRequestMetaBadge>}
        {/* 全体レビュー・統合検証の進捗（#4357）。PRのCI・レビューとは別枠で、開いている
            リリース候補（凍結ブランチ）にだけ出す */}
        {!summarizedInCard &&
          !deviceBuild &&
          !released &&
          group.pullRequest &&
          group.pullRequest.state === "open" &&
          isReleaseCandidateHeadRef(group.pullRequest.headRef) && (
            <ReleaseVerificationBrief
              repositoryFullName={repositoryFullName}
              pullRequestNumber={group.pullRequest.number}
              headRef={group.pullRequest.headRef}
              className="mt-1 max-w-2xl"
              onStatusChanged={refreshFlow ?? undefined}
            />
          )}
        {group.bumpPullRequest && (
          <BumpPullRequestLine
            pullRequest={group.bumpPullRequest}
            version={group.version}
            onMerged={onMerged}
          />
        )}
      </div>
    </li>
  );
}

/**
 * Xcodeで実機へ反映するリポジトリの「実機に入っている版」（#3468）。
 *
 * **`main`の先頭をそのまま出す。** mainへはMacのスクリプトが実機に入れた版だけを入れる運用
 * （`lib/device-build-repos.ts`）なので、mainの先頭＝いま実機に入っている版になる。
 * 束は畳まれるため、リポジトリの節（畳まれない場所）に置く。
 */
function DeviceBuildInstalledBand({ deviceBuild }: { deviceBuild: BranchFlowDeviceBuild }) {
  const installed = deviceBuild.installed;
  return (
    <div className="mb-2 flex flex-wrap items-center gap-x-2.5 gap-y-1 rounded-md bg-emerald-50 px-3 py-2 text-xs dark:bg-emerald-950/40">
      <span className="font-semibold text-emerald-700 dark:text-emerald-300">
        実機に入っている版
      </span>
      {installed ? (
        <>
          <code className="rounded bg-background/70 px-1.5 py-0.5 font-mono">
            {MAIN_BRANCH} {shortOid(installed.oid)}
          </code>
          <span className="text-muted-foreground">
            {formatMonthDayTime(installed.committedAt)} に{deviceBuild.reflectedLabel}
          </span>
        </>
      ) : (
        <span className="text-muted-foreground">取得できませんでした</span>
      )}
    </div>
  );
}

/** バージョンの束に何件乗っているか。手作業が残っていればそれも出す */
function ReleaseGroupNote({ lanes, released }: { lanes: BranchFlowLane[]; released: boolean }) {
  const openManualStepCount = countOpenManualSteps(lanes);
  const parts = [
    `このバージョンに乗${released ? "った" : "る"}変更 ${lanes.length}件`,
    ...(openManualStepCount > 0 ? [`残っている手作業 ${openManualStepCount}件`] : []),
  ];

  return (
    <li className="pb-0.5 pl-[3.35rem] text-xs text-muted-foreground max-sm:pl-[2.6rem]">
      {parts.join("、")}
    </li>
  );
}

/**
 * 開いたリポジトリの先頭に出す「次のリリース」（#4428）。**本番稼働中の版と次のバージョン**を
 * 並べて識別し、その下に次の候補の状態・理由・主操作・現在の検証を置く。流れ図（上流→下流）の並びは
 * 崩さず、その上に要約を足す形にする。状態の判定は束の見出しと同じ`releaseGroupStateOf`を通し、
 * 主操作（mainへのマージ・リリース）はここへ集約して束の見出しからは外す（同じ操作を2か所に置かない）。
 * 作り直し履歴はこの画面には出さない（#4721）。
 */
function NextReleaseCard({
  repository,
  group,
  latestReleaseMergedAt,
  releaseButton,
  deployButton,
  iosRelease,
  onMerged,
  changesState,
}: {
  changesState: ChangesState;
  repository: BranchFlowRepository;
  /** iOS配布の要約を出す最新のマージ済みリリース（#4907）。iOS配布の対象外ならnull */
  iosRelease: { prNumber: number; version: string | null } | null;
  /** 次のリリースに乗る束。未リリースの変更が無ければnull */
  group: BranchFlowReleaseGroup | null;
  latestReleaseMergedAt: string | null;
  /** 「次のバージョン」カードの中に置く「リリースする」（#4532） */
  releaseButton?: React.ReactNode;
  /** 「本番稼働中」カードの中に置く「本番へ再デプロイ」（#4532）。出さない条件は呼び出し側が判定する */
  deployButton?: React.ReactNode;
  onMerged: (pullRequest: PullRequestSummary) => void;
}) {
  const navigation = useGithubReferenceNavigation();
  const refreshFlow = useContext(BranchFlowRefreshContext);
  const pullRequest = group?.pullRequest && group.pullRequest.state === "open" ? group.pullRequest : null;

  // カード全体を押すと本番PRへ移動する（#4721）。内側の操作（公開ボタン・リンク・検証の開閉）や
  // 修飾キー付き・テキスト選択中のクリックは、カードの遷移にしない
  function openPullRequestFromCard(event: React.MouseEvent<HTMLDivElement>) {
    if (!pullRequest || event.defaultPrevented) return;
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
    if ((event.target as HTMLElement).closest("a,button,summary,input,[role]")) return;
    if (window.getSelection()?.toString()) return;
    const reference = { repositoryFullName: pullRequest.repositoryFullName, number: pullRequest.number, kind: "pull" as const };
    if (navigation) navigation.openReference(reference);
    else window.open(pullRequest.htmlUrl, "_blank", "noopener,noreferrer");
  }
  // この版に乗る変更に残っている手作業。実データのレーンにぶら下がっているものだけを出す
  const manualSteps = (group?.lanes ?? [])
    .flatMap((lane) => lane.manualSteps.filter((step) => step.state === "open"))
    .filter((step, index, all) => all.findIndex((other) => other.number === step.number) === index);

  // 新方式の候補（`release-rc/<番号>`）。公開できるかはサーバーのマージAPIと同じ判定（#4635）
  const rcSequence = pullRequest ? rcSequenceOf(pullRequest.headRef) : null;
  const rc = useReleaseRc(repository.repositoryFullName, pullRequest?.number ?? 0, rcSequence !== null);
  const publishDecision = pullRequest ? decidePublishForPullRequest(pullRequest, rc.overview) : undefined;
  // 工程は畳んだ行・PR一覧と同じもの（#5076）。作成中（PRがまだ無い）・マージ後の候補も含む
  const journey = repository.summary.releaseJourney;

  const unknownText = changesState === "failed" ? "取得できず" : "読み込み中...";
  // mainマージ後の工程は束（`group`）が持つ候補ではない（束が無いか、次の変更の束）ので、工程の版を出す（#5788）
  const merged = journey !== null && isReleaseJourneyMerged(journey);
  const versionText = merged
    ? journey.version
      ? `v${journey.version}`
      : "版を確認できません"
    : group
      ? group.version
        ? `v${group.version}`
        : rcSequence !== null
          ? "正式版は未確定"
          : "未作成"
      : journey
        ? journey.version
          ? `v${journey.version}`
          : "正式版は未確定"
        : changesState === "ready"
          ? "なし"
          : unknownText;

  const pullRequestLink = pullRequest ? (
    <GithubReferenceLink
      href={pullRequest.htmlUrl}
      reference={{ repositoryFullName: pullRequest.repositoryFullName, number: pullRequest.number, kind: "pull" }}
      className="text-primary hover:underline"
    >
      {journey?.headline?.key === "approve" && journey.owner === "user" ? `本番PR #${pullRequest.number} で公開承認する` : `本番PR #${pullRequest.number} の詳細`}
    </GithubReferenceLink>
  ) : null;
  // 主操作は1つ。旧方式の候補は人がmainへマージする。新方式の「承認せずに公開」・取消は、PRがある間は
  // 本番PRの詳細にあるため一覧には出さない（#5522）。PRがまだ無い作成中の候補だけ、取消の入口を残す（#5331）
  const primaryPublish =
    pullRequest && (!journey || journey.legacy) ? (
      <ReleasePublishAction pullRequest={pullRequest} decision={publishDecision} onMerged={() => onMerged(pullRequest)} hideVerifyHint className="shrink-0" />
    ) : null;

  return (
    <section
      aria-label="次のリリース"
      className="@container mb-3 flex flex-col gap-2.5 rounded-[10px] border bg-card p-3 text-xs"
      data-testid="next-release-card"
    >
      <p className="text-xs font-semibold tracking-wide text-primary">次のリリース</p>

      {/* 1. 現在のリリース候補・工程・いま・担当・次（#4635・#5076）。本番版・履歴より先に出す */}
      <div
        className={cn(
          "flex flex-col gap-1.5 rounded-md border-2 border-primary/60 px-2.5 py-2",
          pullRequest && "cursor-pointer hover:bg-muted/40",
        )}
        data-testid="next-release-candidate"
        onClick={openPullRequestFromCard}
      >
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1">
          <span className="text-sm font-semibold">
            {journey?.candidateLabel ?? (rcSequence !== null ? `RC-${rcSequence}` : group ? "現在のリリース候補" : "リリース候補")}
          </span>
          <span className="font-semibold">{versionText}</span>
          {journey && (
            <span className="text-[11px] tabular-nums text-muted-foreground">
              {journey.done}/{journey.total}
            </span>
          )}
          {!journey && group && <ReleaseGroupStatePill group={group} deviceBuild={null} />}
        </div>
        {journey && <ReleaseJourneySteps journey={journey} />}
        {journey ? (
          <ReleaseJourneyNow
            journey={journey}
            action={primaryPublish}
            link={pullRequestLink}
            more={
              pullRequest ? null : (
                <JourneyMoreActions count={journey.cancelTarget ? 1 : 0}>
                  <ReleaseJourneyCancel journey={journey} repositoryFullName={repository.repositoryFullName} onChanged={() => refreshFlow?.()} />
                </JourneyMoreActions>
              )
            }
          />
        ) : (
          <p className="min-w-0 break-words text-muted-foreground">
            {pullRequestLink ??
              (group?.bumpPullRequest
                ? "バージョン更新のPRを処理中"
                : group
                  ? null
                  : changesState === "failed"
                    ? "公開する変更を取得できませんでした"
                    : changesState === "ready" && repository.release.comparison
                      ? "次に公開する変更はありません"
                      : changesState === "ready"
                        ? "公開する変更を確認できていません"
                        : "公開する変更を読み込み中...")}
          </p>
        )}
        {/* 候補の記録を取れないときは「確認中」のままにせず、失敗と分かるようにする（#5774） */}
        {rcSequence !== null && rc.overview === null && rc.error && (
          <p role="alert" className="break-words text-destructive">{rc.error}</p>
        )}
        {(releaseButton || manualSteps.length > 0) && (
          <div className="flex min-w-0 flex-wrap items-center gap-2 empty:hidden">
            {releaseButton}
            {manualSteps.map((step) => (
              <GithubReferenceLink
                key={step.number}
                href={`https://github.com/${repository.repositoryFullName}/issues/${step.number}`}
                reference={{ repositoryFullName: repository.repositoryFullName, number: step.number, kind: "issue" }}
                className="inline-flex items-center gap-1 text-amber-700 hover:underline dark:text-amber-400"
              >
                <Wrench className="size-3" aria-hidden="true" />
                手作業 #{step.number}
              </GithubReferenceLink>
            ))}
          </div>
        )}
      </div>

      {/* 候補の検証の詳細（全体レビュー・統合検証・再実行）は、ここへ出さずRC詳細（本番PR詳細）で見る（#5303）。
          検証の要点はRC検証のピルと「いま・担当・次」が伝える */}

      {/* 現在の本番版は1行にする（#5303）。次のリリースで反映・反映待ちの件数は下の一覧と重なるため出さない（#4830）。
          iOS配布の対象なら、その版の配布状況を隣へ並べる（#4907。過去のリリースを開かなくても見えるように）。
          幅が狭いと縦に積む */}
      <div className="flex min-w-0 flex-col gap-2 @2xl:flex-row @2xl:items-start">
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 rounded-md border px-2.5 py-1.5 @2xl:flex-1">
        <span className="text-muted-foreground">mainへ反映済み</span>
        <span className="text-sm font-semibold">
          {repository.release.latestVersion
            ? `v${repository.release.latestVersion}`
            : changesState === "ready"
              ? "版情報なし"
              : unknownText}
        </span>
        {/* デプロイの成否は見出しの行・失敗の帯が出すので、ここではmainへ入った日だけを添える */}
        {latestReleaseMergedAt && (
          <span className="text-muted-foreground">{formatMonthDayTime(latestReleaseMergedAt)}</span>
        )}
        {deployButton && <span className="ml-auto">{deployButton}</span>}
      </div>
      {iosRelease && (
        <IosReleaseGroupPanel
          owner={repository.repositoryFullName.split("/")[0]}
          repo={repository.repositoryFullName.split("/")[1]}
          prNumber={iosRelease.prNumber}
          version={iosRelease.version}
          variant="summary"
          className="@2xl:flex-[1.6]"
        />
      )}
      </div>
    </section>
  );
}

/**
 * 「過去のリリース」の末尾。表示済みの版を出し切ったあと、さらに古い版をGitHubから取り足す（#4844）。
 * 取り切ったら押す場所を消し、ここが最古であることだけを出す（件数の総数は出さない）。
 */
function OlderReleasesLoader({ status, onLoad }: { status: BranchFlowHistoryStatus; onLoad: () => void }) {
  return (
    <li className="pt-2 pb-2 pl-[3.35rem] max-sm:pl-[2.6rem]" data-testid="older-releases-loader">
      {status.error && <p className="mb-1.5 text-xs text-destructive">{status.error}</p>}
      {status.hasMore ? (
        <Button type="button" variant="outline" size="sm" disabled={status.loading} onClick={onLoad}>
          {status.loading && <Loader2 className="size-3.5 animate-spin" aria-hidden />}
          {status.loading ? "読み込み中..." : "さらに表示"}
        </Button>
      ) : (
        <p className="text-xs text-muted-foreground">ここまでが全履歴です</p>
      )}
    </li>
  );
}

/**
 * 公開する変更の一覧が揃っているか（#5774）。`ready`はマージ済みPRとブランチ状況の両方が届いた状態。
 * それ以外では「変更はありません」「版情報なし」と言い切らない
 */
type ChangesState = "loading" | "failed" | "ready";

/**
 * `main`と`develop`の2本のレールに、リリースの横線と作業ブランチの枝を並べた図（#1510）。
 *
 * **gitのコミットグラフではない。** 実際の分岐点やマージ順序は描かず、
 * 「どのバージョンにどのブランチ・PR・Issueが含まれるか」だけを縦に並べた模式図で、
 * 束の作り方は`lib/branch-flow.ts`が持つ（追加のGitHub API取得は無い。例外は「過去のリリース」で
 * 遡ったときの取り足しだけで、押したときにしか走らない。#4844）。
 *
 * 作業ブランチごとに列を増やすとスマホ幅で必ず溢れるため、**レールは2本に固定**し、
 * レールが占める幅もPC 3.35rem・スマホ 2.6remの固定にしている。横スクロールは出ない。
 *
 * **既定で出すのは「次のリリースに乗る分」まで**（#1586）。本番へ出た版の束は、いま何が出るのかを
 * 押し下げるだけなのでボタンで開くまで畳む。ただし**未完了の手作業だけは畳んでも別枠で出す**——
 * 版が出た後も残る作業で、隠すと画面のどこにも現れなくなるため。
 *
 * **「次のリリースに乗る分」が1件も無いときだけは、いちばん新しい版の束を既定で出す**（#1711）。
 * 本番へ出した直後がその状態で、押し下げるものが無いのに畳むと画面の中身が丸ごと消える。
 * デプロイ直後にこの画面を見に来る目的（今回何が出たのか・デプロイが通ったのか。#1579）が
 * そのままボタンの向こうへ隠れていた。
 */
function ReleaseFlowGraph({
  repository,
  mergedPullRequestsLoaded,
  changesState,
  branchesPending,
  releaseTriggerPending,
  deployTriggerPending,
  onReleaseTriggered,
  onDeployTriggered,
  onMerged,
}: {
  repository: BranchFlowRepository;
  mergedPullRequestsLoaded: boolean;
  changesState: ChangesState;
  /** ブランチ状況の初回取得中か（取得に失敗したものはfalse。#5774） */
  branchesPending: boolean;
  /** すでに起動済みで、バンプPRが現れるのを待っている最中か（#1955） */
  releaseTriggerPending: boolean;
  /** すでに起動済みで、デプロイの実行が現れるのを待っている最中か（#2020） */
  deployTriggerPending: boolean;
  /** リリースworkflowを起こせた後（起動中の記録と、バンプPRを出すための取り直し） */
  onReleaseTriggered: () => void;
  /** 本番デプロイworkflowを起こせた後（起動中の記録と、実行を出すための取り直し。#2020） */
  onDeployTriggered: () => void;
  /** PRをこの画面からマージできたとき（#1756） */
  onMerged: (pullRequest: PullRequestSummary) => void;
}) {
  // 「過去のリリース」アコーディオンの開閉。既定は閉じる（#4721）
  const [releasedOpen, setReleasedOpen] = useState(false);
  // 新方式の「作業中のPR」「公開中のバージョン」の開閉（#6160）。閉じている間の手作業を下に出すのに使う
  const [workingOpen, setWorkingOpen] = useState(false);
  const [liveOpen, setLiveOpen] = useState(false);
  // その中で出している版の数。直前の版だけを出し、「さらに表示」で1版ずつ過去へ続ける（#4830）
  const [releasedShownCount, setReleasedShownCount] = useState(1);
  // クローズ（未マージ）のレーンは常に隠す（#5452。以前は「クローズも表示」で出せた）
  const activeLanes = repository.activeLanes.filter((lane) => !isClosedLane(lane));

  // 既定で出すのは**次のリリースに乗る分まで**（#1586）。本番へ出た版の束と、どの版で出たか
  // 特定できないレーンは、すでに済んだ変更なので「過去のリリース」アコーディオンへ
  // 畳み、開くまで見せない（#4721。以前は「表示」ボタンで一度だけ開く作りだった）。
  //
  // **その「次のリリースに乗る分」が無いときは、いちばん新しい版の束を代わりに出す**（#1711）。
  // 未リリースの束は先頭にしか来ないので、どちらの場合も出すのは配列の先頭からの連続した並び。
  const pendingGroups = repository.releaseGroups.filter((group) => group.mergedAt === null);
  const visibleGroups =
    pendingGroups.length > 0 ? pendingGroups : repository.releaseGroups.slice(0, 1);
  // 新方式の公開フロー（#5713）を使うリポジトリでは、旧方式の開始操作を出さない
  const publishFlow = usePublishFlow(repository.repositoryFullName, !repository.deviceBuild);
  // 新方式は版の束を「公開中のバージョン」と「過去のバージョン」に分けて出す（#6160）
  const liveSplit = publishFlow.hidesLegacy
    ? splitLiveReleaseGroups(repository.releaseGroups, repository.release.latestVersion)
    : null;
  const hiddenGroups = liveSplit ? liveSplit.past : repository.releaseGroups.slice(visibleGroups.length);
  // iOS配布のパネルは最新のマージ済みの束にだけ出す（#3808。見出しのアイコンと同じ基準）
  const latestMergedGroup = repository.releaseGroups.find(
    (group) => group.mergedAt !== null && group.pullRequest?.merged,
  );
  const latestMergedGroupKey = latestMergedGroup?.key;
  // リポジトリ先頭のiOS配布の要約（#4907）。束のパネルと同じ版を対象にする
  const iosRelease =
    getWebviewIosRepository(repository.repositoryFullName) !== null && latestMergedGroup?.pullRequest
      ? { prNumber: latestMergedGroup.pullRequest.number, version: latestMergedGroup.version }
      : null;
  const unassignedLanes = repository.unassignedLanes;
  // 取得範囲より古い版をGitHubから取り足す（#4844）。本番へ出た束が1つでもあるリポジトリだけ
  const releaseHistory = useContext(BranchFlowHistoryContext);
  const historyStatus =
    releaseHistory && repository.releaseGroups.some((group) => group.mergedAt !== null)
      ? releaseHistory.statusFor(repository.repositoryFullName)
      : null;
  // 版を特定できないレーンもアコーディオンの中にいる（#1711）。**畳んだ束が無いときでも
  // アコーディオンを出す**理由で、ここを見ずに`hiddenGroups`だけで判断すると、開く手段が
  // 画面のどこにも無くなる。件数は開閉に依存させない。取り足せるリポジトリでは、畳んだ束が
  // 無くても遡る入口として出す（#4844）
  const hasReleasedAccordion =
    hiddenGroups.length > 0 || unassignedLanes.length > 0 || historyStatus !== null;
  // 見出しは、版の束を並べる場所なら「過去のリリース」、特定できない変更だけなら従来の文言
  const showsReleaseHeading = hiddenGroups.length > 0 || unassignedLanes.length === 0;
  const shownHiddenGroups = hiddenGroups.slice(0, releasedShownCount);
  const hiddenGroupsLeft = hiddenGroups.length - shownHiddenGroups.length;

  // 画面に出ていない変更に残っている手作業だけは別枠で出す（#1586）。出ている変更では
  // レーンにぶら下がって出るので、ここでは出さない（二重に出さないため）。アコーディオンを
  // 開いていても「さらに表示」の先にある版・特定できない変更はまだ出ていない（#4830）
  const foldedReleasedLanes = releasedOpen
    ? [
        ...hiddenGroups.slice(shownHiddenGroups.length).flatMap((group) => group.lanes),
        ...(hiddenGroupsLeft > 0 ? unassignedLanes : []),
      ]
    : [...hiddenGroups.flatMap((group) => group.lanes), ...unassignedLanes];
  // 新方式（#6160）は未公開の束を並べないので、その手作業はいつも下へ出す。閉じた枠の中身も同じ
  const hiddenLanes = liveSplit
    ? [
        ...(workingOpen ? [] : activeLanes),
        ...pendingGroups.flatMap((group) => group.lanes),
        ...(liveOpen ? [] : (liveSplit.live?.lanes ?? [])),
        ...foldedReleasedLanes,
      ]
    : foldedReleasedLanes;
  const remainingManualSteps = hiddenLanes
    .flatMap((lane) =>
      lane.manualSteps
        .filter((manualStep) => manualStep.state === "open")
        .map((manualStep) => ({ manualStep, branchName: lane.branchName })),
    )
    .filter(
      (entry, index, all) =>
        all.findIndex((other) => other.manualStep.number === entry.manualStep.number) === index,
    );

  // **`comparison.aheadBy`をそのまま出さない**（#2316・#2333）。中身の差分がゼロのまま残る
  // コミットを数えず（#2316）、残りもマージコミット単位＝PR単位の「件」で数える（#2333）
  // ための判定を、3か所で共有する。
  const unreleased = repositoryUnreleasedSummary(repository);
  const legendSplit = splitUnreleasedByReleaseCandidate(repository);
  // いちばん新しく本番へ出た版がmainへ入った時刻（#2020）。再デプロイの確認ダイアログで
  // 「いま本番に出ているもの」を示すのに使う。束は新しい順なので先頭から最初の1件でよい。
  const latestReleaseMergedAt =
    repository.releaseGroups.find((group) => group.mergedAt !== null)?.mergedAt ?? null;

  // 本番デプロイが失敗しているか（#2236）。**帯の置き場所はリポジトリの節で、束ではない**
  // ——束は「次のリリースに乗る分」があると畳まれる（`visibleGroups`）ので、直らないまま
  // 次のリリースが動き出した瞬間に、いちばん見せたい失敗の帯が画面から消える。#2020が
  // 「本番へ再デプロイ」を束へ置かなかったのと同じ理由。
  //
  // **手動の出し直しが落ちた場合は出さない**（`manual`）——出し直しはすでに本番へ出ている
  // mainをもう一度出しているだけで、その版が本番へ出ていないことを意味しないため
  // （版の見出しの「本番反映」を取り消さない`inProduction`の判定と揃える）。
  const deploy = repository.summary.deploy;
  const deployFailure = deploy !== null && deploy.kind === "failure" && !deploy.manual ? deploy : null;

  // 「次のリリース」カード（#4428）が受け持つ束。Xcodeで実機へ反映するリポジトリは従来の見出しのまま
  const nextGroup = repository.deviceBuild
    ? null
    : (pendingGroups.find((group) => group.key !== MERGED_TO_MAIN_GROUP_KEY) ?? null);
  /* **Xcodeで実機へ反映するリポジトリには出さない**（#3468）。リリースPRの作成から
     mainへのマージまでをMacのスクリプトが持ち、画面の導線はコマンドの表示だけにする。
     **未リリースの束には必ずリリースの導線を置く**（#2711）。以前は
     `canTriggerRelease`のときだけ出していたため、押せない状態では「次のリリース
     （本番未反映）」と言いながら本番へ出す手段が画面のどこにも無かった。押せない
     ときは無効のボタンと理由（`releaseBlockedReason`）を出す。
     **リリースPR・バンプPRが出ている間は出さない**——その行が「mainへマージ」
     （`ReleaseMergeButton`）を持っており、同じ場所に押せないボタンを足すと
     押せる操作の隣に押せない操作が並ぶだけになる */
  // 修正を取り込んだリリースの準備中・準備の失敗は、PRが0件の間も押せないようにする（#4421）
  const preparation = useReleasePreparation(repository.repositoryFullName, !repository.deviceBuild);
  // 公開方式（新旧）が分かるまでは、旧方式の操作を出さない（#5774）
  const publishUnknown = publishFlow.loadState !== "ready";
  const releaseBlockedReason = applyReleasePrepState(
    repository.releaseBlockedReason === "branches-unloaded" && branchesPending
      ? "branches-loading"
      : repository.releaseBlockedReason,
    preparation.prepState,
  );
  // 「次のリリース」の工程が自動で順調に進んでいる候補。開始ボタン側の重複表示を止めるのに使う（#5782）
  const progressJourney = repository.summary.releaseJourney;
  const progressCandidateLabel =
    progressJourney?.owner === "auto" && !progressJourney.stale ? progressJourney.candidateLabel : null;
  const releaseButtonFor = (group: BranchFlowReleaseGroup) =>
    !publishFlow.hidesLegacy &&
    !publishUnknown &&
    !repository.deviceBuild &&
    group.mergedAt === null &&
    group.pullRequest === null &&
    group.bumpPullRequest === null ? (
      <RepositoryReleaseButton
        repositoryFullName={repository.repositoryFullName}
        currentVersion={repository.release.latestVersion}
        isPending={releaseTriggerPending}
        blockedReason={releaseBlockedReason}
        onTriggered={onReleaseTriggered}
        progressCandidateLabel={progressCandidateLabel}
      />
    ) : undefined;

  const renderGroup = (group: BranchFlowReleaseGroup, flat = false) => (
    <ReleaseGroupHeaderWithLanes
      key={group.key}
      flat={flat}
      repositoryFullName={repository.repositoryFullName}
      group={group}
      onMerged={onMerged}
      deviceBuild={repository.deviceBuild}
      showIosDistribution={group.key === latestMergedGroupKey}
      releaseButton={releaseButtonFor(group)}
      summarizedInCard={group === nextGroup}
      hideMergeButton={publishUnknown}
      deployUnknown={group.key === latestMergedGroupKey ? (repository.deployUnknown ?? null) : null}
      rebuildButton={
        /* リリースPRを出した後の修正は、凍結ブランチへ足さずバンプから作り直す（#3014）。
           headが凍結ブランチでない旧世代のリリースPR（head=develop）は作り直す必要が無く、
           ブランチを消すとdevelopが消えるため出さない。凍結後にdevelopへ入った変更が
           無いときも、作り直しても中身が変わらないので出さない（#3601） */
        !publishFlow.hidesLegacy &&
        !publishUnknown &&
        !repository.deviceBuild &&
        group.mergedAt === null &&
        group.pullRequest !== null &&
        group.pullRequest.state === "open" &&
        isLegacyReleaseCandidateHeadRef(group.pullRequest.headRef) &&
        hasChangesAfterReleaseFreeze(group) ? (
          <ReleaseRebuildButton
            repositoryFullName={repository.repositoryFullName}
            mainVersion={repository.release.latestVersion}
            hasChanges
            onTriggered={onReleaseTriggered}
          />
        ) : undefined
      }
    />
  );

  // 「過去のリリース」（新方式は「過去のバージョン」）の中身
  const releasedList = (
    <ul className="relative">
      <ReleaseRails />
      {shownHiddenGroups.map((group) => renderGroup(group, true))}
      {hiddenGroupsLeft > 0 && (
        <li className="pt-2 pb-2 pl-[3.35rem] max-sm:pl-[2.6rem]">
          <Button type="button" variant="outline" size="sm" onClick={() => setReleasedShownCount((count) => count + 1)}>
            さらに表示
          </Button>
        </li>
      )}
      {hiddenGroupsLeft === 0 && unassignedLanes.length > 0 && (
        <>
          <li className="pt-3 pb-0.5 pl-[3.35rem] text-xs text-muted-foreground max-sm:pl-[2.6rem]">
            どの版で本番へ出たか特定できない変更 {unassignedLanes.length}件
            （取得したPRの範囲より古いもの）
          </li>
          {unassignedLanes.map((lane) => (
            <LaneRow key={lane.key} repositoryFullName={repository.repositoryFullName} lane={lane} onMerged={onMerged} />
          ))}
        </>
      )}
      {hiddenGroupsLeft === 0 && historyStatus && releaseHistory && (
        <OlderReleasesLoader
          status={historyStatus}
          onLoad={() => {
            // 取れた古い版の最初の1つまでを出す。2つ目以降は従来の「さらに表示」で続ける
            setReleasedShownCount(hiddenGroups.length + 1);
            releaseHistory.loadMore(repository.repositoryFullName);
          }}
        />
      )}
    </ul>
  );

  // 新方式の公開（#5715）では、公開の操作は上の`PublishRepositoryScreen`だけにし、下は
  // 「公開待ちのPR」「作業中のPR」「公開中のバージョン」「過去のバージョン」を別々に開ける（#6160）
  const publishSections = () => {
    if (!liveSplit) return null;
    const { live, noWork } = liveSplit;
    const publication = publishFlow.view?.publication ?? null;
    const waiting =
      changesState === "ready" ? publishWaitingChanges(publishPendingChanges(repository), publication) : [];
    const workingCount = activeLanes.length + repository.startedIssues.length;
    const openPullRequestCount = activeLanes.filter((lane) => lane.status === "open").length;
    // 揃うまでは「無い」と言い切らない（#5774）
    const unavailable =
      changesState === "failed" ? (
        <span className="text-destructive">作業の状況を取得できませんでした</span>
      ) : changesState === "loading" || !mergedPullRequestsLoaded ? (
        "作業の状況を読み込み中..."
      ) : null;
    const version = repository.release.latestVersion ?? live?.version ?? null;
    const liveState = describeLiveVersion({ version, publication, deployFailed: deployFailure !== null });
    const liveCount = live?.lanes.length ?? 0;
    const liveSummary =
      unavailable ??
      [
        liveState.note,
        noWork ? "含まれる作業PRはありません" : null,
        live ? `${liveCount}件` : null,
        live?.mergedAt ? `${formatMonthDayTime(live.mergedAt)} にmainへ反映` : null,
        !live && !noWork ? (version ? "含まれる作業PRを特定できません" : "公開した版はありません") : null,
      ]
        .filter(Boolean)
        .join("、");
    const pastVersion = hiddenGroups.find((group) => group.version)?.version;
    const pastSummary =
      unavailable ??
      (pastVersion
        ? `v${pastVersion} 以前`
        : unassignedLanes.length > 0
          ? `版を特定できない変更 ${unassignedLanes.length}件`
          : hiddenGroups.length > 0 || historyStatus
            ? "以前に本番へ反映した変更"
            : "ありません");

    return (
      <div className="flex flex-col gap-2">
        {waiting.length > 0 && (
          <PublishSectionCard
            testId="publish-waiting-prs"
            icon={<Hourglass className="size-4 text-amber-600 dark:text-amber-400" aria-hidden />}
            title="公開待ちのPR"
            summary={
              <>
                <SectionChip tone="amber">{waiting.length}件</SectionChip>
                今回の公開には入りません・次の公開で出ます
              </>
            }
          >
            <ul aria-label="公開待ちのPR" className="flex flex-col divide-y text-xs">
              {waiting.map((change) => (
                <PullRequestRow
                  key={change.number}
                  repositoryFullName={repository.repositoryFullName}
                  number={change.number}
                  title={change.title}
                />
              ))}
            </ul>
          </PublishSectionCard>
        )}
        <PublishSectionCard
          testId="publish-working-prs"
          icon={<GitBranch className="size-4 text-muted-foreground" aria-hidden />}
          title="作業中のPR"
          open={workingOpen}
          onOpenChange={setWorkingOpen}
          summary={
            unavailable ??
            (workingCount === 0 ? (
              "作業中のものはありません"
            ) : (
              <>
                <SectionChip tone="blue">作業中 {workingCount}件</SectionChip>
                {openPullRequestCount > 0 && <SectionChip tone="amber">未マージPR {openPullRequestCount}件</SectionChip>}
              </>
            ))
          }
        >
          {workingCount === 0 ? (
            <p className="px-3 py-2 text-xs text-muted-foreground">developへ向かっている作業はありません。</p>
          ) : (
            <ul className="relative">
              <ReleaseRails developOnly />
              <StartedIssues repositoryFullName={repository.repositoryFullName} issues={repository.startedIssues} />
              {activeLanes.map((lane) => (
                <LaneRow key={lane.key} repositoryFullName={repository.repositoryFullName} lane={lane} onMerged={onMerged} />
              ))}
            </ul>
          )}
        </PublishSectionCard>
        <PublishSectionCard
          testId="publish-live-version"
          icon={
            liveState.failed ? (
              <TriangleAlert className="size-4 text-destructive" aria-hidden />
            ) : (
              <CircleCheckBig className="size-4 text-green-600 dark:text-green-400" aria-hidden />
            )
          }
          title={
            <>
              {liveState.title}
              {version && <span className="ml-2 text-xs font-normal text-muted-foreground">v{version}</span>}
            </>
          }
          open={liveOpen}
          onOpenChange={setLiveOpen}
          summary={liveState.failed && !unavailable ? <span className="text-destructive">{liveSummary}</span> : liveSummary}
        >
          {live ? (
            <ul className="relative">
              <ReleaseRails />
              {renderGroup(live, true)}
            </ul>
          ) : (
            <p className="px-3 py-2 text-xs text-muted-foreground">
              {noWork ? "この版に含まれる作業PRはありません（修正だけの公開など）。" : "表示できる変更はありません。"}
            </p>
          )}
        </PublishSectionCard>
        <PublishSectionCard
          testId="released-versions"
          icon={<History className="size-4 text-muted-foreground" aria-hidden />}
          title="過去のバージョン"
          open={releasedOpen}
          onOpenChange={setReleasedOpen}
          summary={pastSummary}
        >
          {mergedPullRequestsLoaded && hasReleasedAccordion ? (
            releasedList
          ) : (
            <p className="px-3 py-2 text-xs text-muted-foreground">{unavailable ?? "過去のバージョンはありません。"}</p>
          )}
        </PublishSectionCard>
      </div>
    );
  };

  return (
    <div className="relative px-4 py-3">
      {/* 本番デプロイの失敗・リリース準備の失敗は現在止まっている理由なので、要約より先に出す */}
      {/* 新方式のリポジトリでは、失敗は公開画面の中で扱う（修正だけの公開として直す。#5715） */}
      {deployFailure && !publishFlow.hidesLegacy && (
        <DeployFailureAlert
          repositoryFullName={repository.repositoryFullName}
          title="本番デプロイが失敗しています"
          version={repository.release.latestVersion}
          autoRetried={deployFailure.autoRetried}
          runUrl={deployFailure.htmlUrl}
          isPending={deployTriggerPending}
          onTriggered={onDeployTriggered}
          className="mb-2"
        />
      )}

      {/* 新方式の公開（#5715）。切り替えたリポジトリでは、リリースの操作はこの画面だけで行う */}
      <PublishRepositoryScreen
        repositoryFullName={repository.repositoryFullName}
        flow={publishFlow}
        productionVersion={repository.release.latestVersion}
        pendingChanges={changesState === "ready" ? publishPendingChanges(repository) : null}
        pendingFailed={changesState === "failed"}
        titleOf={pullRequestTitleLookup(repository)}
        deployFailure={deployFailure ? { runUrl: deployFailure.htmlUrl ?? null } : null}
        deployButton={
          repository.canTriggerDeploy ? (
            <RepositoryDeployButton
              repositoryFullName={repository.repositoryFullName}
              currentVersion={repository.release.latestVersion}
              deployedAt={latestReleaseMergedAt}
              unreleased={unreleased}
              isPending={deployTriggerPending}
              onTriggered={onDeployTriggered}
            />
          ) : undefined
        }
        iosStatus={
          iosRelease ? (
            <IosReleaseGroupPanel
              owner={repository.repositoryFullName.split("/")[0]}
              repo={repository.repositoryFullName.split("/")[1]}
              prNumber={iosRelease.prNumber}
              version={iosRelease.version}
              variant="summary"
              pollWhileWaiting
            />
          ) : undefined
        }
        className="mb-2"
      />

      {liveSplit ? (
        publishSections()
      ) : (
        <>
          {/* リリース準備の失敗（#4335）。個別Issueを確認待ちにせず、ここへ1件として出す */}
          {!repository.deviceBuild && !publishFlow.hidesLegacy && !publishUnknown && (
            <ReleasePreparationAlert
              repositoryFullName={repository.repositoryFullName}
              onResumed={onReleaseTriggered}
              preparation={preparation}
              className="mb-2"
            />
          )}

          {!repository.deviceBuild && !publishFlow.hidesLegacy && !publishUnknown && (
            <NextReleaseCard
              changesState={changesState}
              repository={repository}
              group={nextGroup}
              latestReleaseMergedAt={latestReleaseMergedAt}
              iosRelease={iosRelease}
              releaseButton={nextGroup ? releaseButtonFor(nextGroup) : undefined}
              deployButton={
                repository.canTriggerDeploy && !deployFailure ? (
                  <RepositoryDeployButton
                    repositoryFullName={repository.repositoryFullName}
                    currentVersion={repository.release.latestVersion}
                    deployedAt={latestReleaseMergedAt}
                    unreleased={unreleased}
                    isPending={deployTriggerPending}
                    onTriggered={onDeployTriggered}
                  />
                ) : undefined
              }
              onMerged={onMerged}
            />
          )}

          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pb-2 text-xs text-muted-foreground">
            <span className="flex items-center gap-1.5">
              <span aria-hidden="true" className="inline-block h-0.5 w-3 rounded bg-purple-500" />
              {MAIN_BRANCH}
            </span>
            <span className="flex items-center gap-1.5">
              <span aria-hidden="true" className="inline-block h-0.5 w-3 rounded bg-primary" />
              {DEVELOP_BRANCH}
            </span>
            {unreleased.count > 0 && (
              <span>
                未リリース {formatUnreleasedSummary(unreleased)}
                {legendSplit.hasCandidate && `（候補外 ${legendSplit.outsideCount}、候補 ${legendSplit.insideCount}）`}
              </span>
            )}
            {/* 「次のリリース」カードを出さないリポジトリ（Xcodeで実機へ反映するもの）だけは、
                従来どおりこの行に置く。カードを出す場合は「本番稼働中」カードの中にある（#4532）。
                失敗しているあいだは失敗の帯（#2236）が同じボタンを持つので出さない */}
            {repository.deviceBuild && repository.canTriggerDeploy && !deployFailure && (
              <>
                <span className="flex-1" />
                <RepositoryDeployButton
                  repositoryFullName={repository.repositoryFullName}
                  currentVersion={repository.release.latestVersion}
                  deployedAt={latestReleaseMergedAt}
                  unreleased={unreleased}
                  isPending={deployTriggerPending}
                  onTriggered={onDeployTriggered}
                />
              </>
            )}
          </div>

          {repository.deviceBuild && <DeviceBuildInstalledBand deviceBuild={repository.deviceBuild} />}

          <ul className="relative">
            <li className="relative mb-3 rounded-md border bg-card">
              <details open className="group/flow">
                <FlowSummary
                  icon={<Play className="size-4 shrink-0 text-blue-600 dark:text-blue-400" aria-hidden />}
                >
                  作業中
                  <span className="ml-2 text-xs font-normal text-muted-foreground">{activeLanes.length + repository.startedIssues.length}件</span>
                </FlowSummary>
                <ul className="relative">
                  <ReleaseRails developOnly />
            {/* 上流（まだブランチが無いIssue）から下流（リリース済み）へ、上から下に並べる（#1704） */}
            <StartedIssues
              repositoryFullName={repository.repositoryFullName}
              issues={repository.startedIssues}
            />

            {activeLanes.map((lane) => (
              <LaneRow
                key={lane.key}
                repositoryFullName={repository.repositoryFullName}
                lane={lane}
                onMerged={onMerged}
              />
            ))}

                </ul>
              </details>
            </li>
            {visibleGroups.map((group) => renderGroup(group))}

            {/* **マージ済みのPRが揃うまでは、リリース済みについて何も言い切らない**（#1711）。
                この段階で「リリース済みのバージョンは無い」「作業はありません」と描くと、
                本番デプロイ直後（＝進行中の作業も無い）に画面が空になり、開く場所も消える */}
            {changesState === "failed" && visibleGroups.length === 0 && activeLanes.length === 0 ? (
              <li className="py-2 pl-[3.35rem] text-xs text-destructive max-sm:pl-[2.6rem]">
                作業とリリースの状況を取得できませんでした。「更新」で取り直してください。
              </li>
            ) : !mergedPullRequestsLoaded ? (
              <li className="py-2 pl-[3.35rem] text-xs text-muted-foreground max-sm:pl-[2.6rem]">
                リリース済みのバージョンを読み込み中...
              </li>
            ) : (
              <>
                {/* 本番へ出た版は「リリース候補」と同じ見出し＋三角のアコーディオンに畳む（#4721） */}
                {hasReleasedAccordion && (
                  <li className="relative mb-3 rounded-md border bg-card" data-testid="released-versions">
                    <details
                      className="group/flow"
                      open={releasedOpen}
                      onToggle={(event) => setReleasedOpen(event.currentTarget.open)}
                    >
                      <FlowSummary
                        icon={
                          showsReleaseHeading ? (
                            <History className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                          ) : (
                            <CircleCheckBig className="size-4 shrink-0 text-green-600 dark:text-green-400" aria-hidden />
                          )
                        }
                      >
                        {showsReleaseHeading ? "過去のリリース" : "本番反映済みの変更"}
                        {/* 取得範囲の件数でしかないので、過去のリリースには件数を出さない（#4843） */}
                        {!showsReleaseHeading && (
                          <span className="ml-2 text-xs font-normal text-muted-foreground">{unassignedLanes.length}件</span>
                        )}
                      </FlowSummary>
                      {releasedList}
                    </details>
                  </li>
                )}

                {activeLanes.length === 0 &&
                  visibleGroups.length === 0 &&
                  unassignedLanes.length === 0 && (
                    <li className="py-2 pl-[3.35rem] text-xs text-muted-foreground max-sm:pl-[2.6rem]">
                      developへ向かっている作業はありません。
                    </li>
                  )}
              </>
            )}
          </ul>
        </>
      )}

      {remainingManualSteps.length > 0 && (
        <RemainingManualSteps
          repositoryFullName={repository.repositoryFullName}
          manualSteps={remainingManualSteps}
          title={liveSplit ? "残っている手作業" : undefined}
        />
      )}

      {repository.orphanIssues.length > 0 && (
        <div className="mt-3 rounded-md border border-dashed p-3">
          <p className="flex items-center gap-1.5 text-xs font-medium">
            <TriangleAlert className="size-3.5 text-amber-600" aria-hidden="true" />
            ブランチもPRも見つからないIssue
          </p>
          <ul className="mt-1.5 flex flex-col gap-1">
            {repository.orphanIssues.map((issue) => (
              <li key={issue.number}>
                <IssueLine
                  repositoryFullName={repository.repositoryFullName}
                  issue={issue}
                />
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

/**
 * 流れ図の中の開閉カードの見出し。行全体を高さ48px以上の押せる範囲にし、右端の矢印で開閉を示す（#5925）。
 * 親の`<details>`に`group/flow`を付けて使う
 */
function FlowSummary({ icon, children }: { icon: ReactNode; children: ReactNode }) {
  return (
    <summary className="flex min-h-12 cursor-pointer list-none items-center gap-2 rounded-md px-3 py-2 text-sm font-semibold select-none group-open/flow:rounded-b-none group-open/flow:border-b group-open/flow:bg-muted/40 hover:bg-muted [&::-webkit-details-marker]:hidden">
      {icon}
      <span className="min-w-0 flex-1">{children}</span>
      <ChevronDown
        className="size-5 shrink-0 text-muted-foreground transition-transform group-open/flow:rotate-180 motion-reduce:transition-none"
        aria-hidden
      />
    </summary>
  );
}

/**
 * 新方式の公開画面の下に並べる開閉カード（#6160）。枠の見出し全体を押せる範囲にし、閉じたまま
 * 件数などの要約を出す（#5925）。`onOpenChange`を渡すと開閉を親が持つ
 */
function PublishSectionCard({
  testId,
  icon,
  title,
  summary,
  open,
  onOpenChange,
  children,
}: {
  testId: string;
  icon: ReactNode;
  title: ReactNode;
  summary: ReactNode;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  children: ReactNode;
}) {
  return (
    <div className="min-w-0 rounded-md border bg-card" data-testid={testId}>
      <details
        className="group/fold"
        open={open}
        onToggle={onOpenChange ? (event) => onOpenChange(event.currentTarget.open) : undefined}
      >
        <summary className="flex min-h-16 cursor-pointer list-none items-center gap-2.5 rounded-md bg-muted/40 px-3 py-2 select-none group-open/fold:rounded-b-none group-open/fold:border-b hover:bg-muted [&::-webkit-details-marker]:hidden">
          <span className="flex size-9 shrink-0 items-center justify-center rounded-md border bg-background">{icon}</span>
          <span className="min-w-0 flex-1">
            <span className="block text-sm font-semibold">{title}</span>
            <span className="mt-0.5 flex flex-wrap gap-1.5 text-[11px] text-muted-foreground">{summary}</span>
          </span>
          <ChevronDown
            className="size-5 shrink-0 text-muted-foreground transition-transform group-open/fold:rotate-180 motion-reduce:transition-none"
            aria-hidden
          />
        </summary>
        {children}
      </details>
    </div>
  );
}

function SectionChip({ tone, children }: { tone: "blue" | "amber"; children: ReactNode }) {
  return (
    <span
      className={cn(
        "rounded-full px-2 font-semibold whitespace-nowrap",
        tone === "blue"
          ? "bg-blue-100 text-blue-700 dark:bg-blue-950 dark:text-blue-300"
          : "bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300",
      )}
    >
      {children}
    </span>
  );
}

function ReleaseGroupHeaderWithLanes({
  repositoryFullName,
  group,
  releaseButton,
  rebuildButton,
  summarizedInCard = false,
  flat = false,
  deviceBuild,
  showIosDistribution,
  onMerged,
  hideMergeButton = false,
  deployUnknown = null,
}: {
  hideMergeButton?: boolean;
  deployUnknown?: "loading" | "failed" | null;
  repositoryFullName: string;
  group: BranchFlowReleaseGroup;
  releaseButton?: React.ReactNode;
  rebuildButton?: React.ReactNode;
  /** 「過去のリリース」の中に並べる束か。畳まず見出しと変更をそのまま出す（#4830） */
  flat?: boolean;
  /** 状態・主操作・検証を「次のリリース」カードが持つ束か（#4428） */
  summarizedInCard?: boolean;
  deviceBuild?: BranchFlowDeviceBuild | null;
  showIosDistribution?: boolean;
  onMerged: (pullRequest: PullRequestSummary) => void;
}) {
  // 「リリース候補」に出すのはリリース候補に入ったレーンだけ。候補に入っていない作業
  // （凍結後にdevelopへ入った分・候補をまだ作っていないときの全て）は「developへ反映済み」へ出す（#4787・#4830）。
  // Xcodeで実機へ反映するリポジトリ（#3468）は従来どおり凍結の前後だけで分ける
  const { afterFreeze, included: frozenIncluded } = splitLanesByReleaseFreeze(group);
  const { included, waiting } = deviceBuild
    ? { included: frozenIncluded, waiting: afterFreeze }
    : splitLanesByReleaseCandidate(group);
  const released = group.mergedAt !== null;
  const hasCandidate = released || group.pullRequest !== null || !!group.deployingCandidate || !!deviceBuild;

  const header = (
    <ReleaseGroupHeader
      repositoryFullName={repositoryFullName}
      group={group}
      releaseButton={releaseButton}
      summarizedInCard={summarizedInCard}
      deviceBuild={deviceBuild}
      showIosDistribution={showIosDistribution}
      showMainMarker={released}
      onMerged={onMerged}
      hideMergeButton={hideMergeButton}
      deployUnknown={deployUnknown}
    />
  );
  const lanes = (
    <>
      {included.length > 0 && <ReleaseGroupNote lanes={included} released={released} />}
      {included.map((lane) => (
        <LaneRow key={lane.key} repositoryFullName={repositoryFullName} lane={lane} onMerged={onMerged} />
      ))}
    </>
  );

  // 「過去のリリース」の中では束ごとに畳まず、見出しと変更を平らに並べる（#4830）。
  // レールは親の一覧が引く
  if (flat) {
    return (
      <>
        {header}
        {lanes}
      </>
    );
  }

  // 未リリースの束（developへ反映済み・リリース候補）はdevelopの上の話なので、レールはdevelopの1本だけにする（#4830）
  const rails = released ? <ReleaseRails /> : <ReleaseRails developOnly />;

  const candidateSection = (
    <li className="relative mb-3 rounded-md border bg-card">
      {/* リリース候補が無い間は中身が見出しと操作だけなので、既定で閉じる */}
      <details open={hasCandidate} className="group/flow">
        <FlowSummary
          icon={
            released ? (
              <CircleCheckBig className="size-4 shrink-0 text-green-600 dark:text-green-400" aria-hidden />
            ) : (
              <Rocket className="size-4 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden />
            )
          }
        >
          {released ? (group.version ? `v${group.version} の変更（本番反映済み）` : "本番反映済みの変更") : "リリース候補"}
          <span className="ml-2 text-xs font-normal text-muted-foreground">
            {!released && group.version ? <span className="mr-3">v{group.version}</span> : null}{included.length}件
          </span>
        </FlowSummary>
        <ul className="relative">
          {rails}
          {header}
          {lanes}
        </ul>
      </details>
    </li>
  );

  return (
    <>
      {/* 並びは上流から下流へ: developへ反映済み→リリース候補（#4830） */}
      {waiting.length > 0 && (
        <li className="relative mb-3 rounded-md border bg-card" data-testid="release-waiting-prs">
          <details className="group/flow">
            <FlowSummary
              icon={<GitMerge className="size-4 shrink-0 text-violet-600 dark:text-violet-400" aria-hidden />}
            >
              developへ反映済み
              <span className="ml-2 text-xs font-normal text-muted-foreground">
                {waiting.length}件{hasCandidate ? "（今回のリリースには入りません・次のリリースへ回ります）" : ""}
              </span>
            </FlowSummary>
            <ul className="relative">
              {rails}
              {waiting.map((lane) => (
                <LaneRow key={lane.key} repositoryFullName={repositoryFullName} lane={lane} onMerged={onMerged} />
              ))}
              {/* 凍結後の追加PR群を取り込んで候補を作り直す操作（#4357）。畳んだ一覧の中に置き、
                  ボタンだけが孤立して見えないようにする */}
              {rebuildButton && (
                <li className="pt-2 pb-2 pl-[3.35rem] max-sm:pl-[2.6rem]">
                  <div className="flex min-w-0 max-w-2xl flex-col gap-1.5 rounded-md border border-dashed border-amber-500/60 px-3 py-2 text-xs">
                    <span className="text-muted-foreground">
                      この完了したPRを取り込んで、リリース候補を作り直します（現在の候補は閉じられます）。
                    </span>
                    <div>{rebuildButton}</div>
                  </div>
                </li>
              )}
            </ul>
          </details>
        </li>
      )}
      {candidateSection}
    </>
  );
}

/** 一覧の左に引くレール。mainの紫とdevelopの2本。`developOnly`ならdevelopの1本だけ（#4830） */
function ReleaseRails({ developOnly = false }: { developOnly?: boolean }) {
  return (
    <>
      {!developOnly && (
        <li role="presentation" aria-hidden="true" className="absolute inset-y-0 left-[0.5rem] w-0.5 rounded bg-purple-500/50 max-sm:left-[0.4rem]" />
      )}
      <li role="presentation" aria-hidden="true" className="absolute inset-y-0 left-[2.25rem] w-0.5 rounded bg-primary/40 max-sm:left-[1.75rem]" />
    </>
  );
}

/**
 * 畳んだ行に出す件数（#1886）。**種類はアイコンと色で出し、言葉はツールチップと読み上げに持たせる。**
 *
 * 予定・進行中・未リリースが同じ灰色の文字で横に並んでいたため、右端まで読まないとどれが
 * リリース待ちなのか分からなかった。**形（破線の丸／枝分かれ／上向き矢印）でも区別が付く**ので、
 * 色を見分けにくくても読める。手が要るもの（CI失敗・手作業）のピルより静かなままにして、
 * 目立ち方の順序を崩さない。
 */
function SummaryCount({
  icon: Icon,
  label,
  count,
  className,
}: {
  icon: LucideIcon;
  label: string;
  count: number;
  className?: string;
}) {
  return (
    <span
      title={label}
      aria-label={label}
      className={cn(
        "flex shrink-0 items-center gap-1 text-xs tabular-nums text-muted-foreground",
        className,
      )}
    >
      <Icon className="size-3.5 shrink-0" aria-hidden="true" />
      {count}
    </span>
  );
}

/**
 * 畳んだときの1行（#1510）。
 *
 * **右側に出すのは「手が要るか」だけ。** 8リポジトリを1画面へ収めるための行なので、
 * ここで詳細を語らない。リポジトリ名は`owner/`を落とし、フル名は`title`属性に持たせる。
 * 件数は`SummaryCount`でアイコンと数字だけにしている（#1886）。
 */
function RepositorySummaryRow({
  repository,
  branchesFailed,
  loaded,
  pullRequestsLoaded,
  branchesLoaded,
  changesState,
  releaseTriggerPending,
  isOpen,
  showSelectionMarker = false,
  onToggle,
}: {
  repository: BranchFlowRepository;
  branchesFailed: boolean;
  /**
   * 行に出す件数・状態を組み立てる材料（Issue・マージ済みPR・ブランチ状況）が全部揃ったか（#4913）。
   * 揃うまでは回るアイコン付きの「読み込み中」を出し、「動きなし」と言い切らない
   */
  loaded: boolean;
  /** マージ済みを含むPR一覧が届いたか。PRだけで決まる表示はこの時点で出す（#5666） */
  pullRequestsLoaded: boolean;
  /** ブランチ状況が届いたか。ブランチ状況だけで決まる表示はこの時点で出す（#5666） */
  branchesLoaded: boolean;
  changesState: ChangesState;
  /** この端末からリリースworkflowを起こした直後で、まだバンプPRが現れていない（#1955） */
  releaseTriggerPending: boolean;
  isOpen: boolean;
  /**
   * 2ペイン表示で「いま右に出ているのはこの行」を示す縦棒を出すか（#2157）。
   *
   * 中身が行の下に無いぶん、背景色の差だけでは選択中の行を見失う。
   */
  showSelectionMarker?: boolean;
  onToggle: () => void;
}) {
  const { summary } = repository;
  const unreleased = repositoryUnreleasedSummary(repository);
  const candidateSplit = splitUnreleasedByReleaseCandidate(repository);
  // 材料が届いた表示から順に出す（#5666）。ブランチ状況を取得できなかった行はこれ以上届かないので全部出す
  const allReady = loaded || branchesFailed;
  const pullRequestsReady = pullRequestsLoaded || allReady;
  const branchesReady = branchesLoaded || allReady;
  // PRが届く前は本番候補の内外を分けられないので、未リリースの合計だけを出す
  const showCandidateSplit = pullRequestsReady && candidateSplit.hasCandidate;
  // 「リリースする」を押してからバンプPRが現れるまでの間も、進んでいることをこの行に出す（#1955）。
  // **押せる状態（`canTriggerRelease`）のときだけ**にして、リリースが終わった後も10分間
  // localStorageに残る起動時刻で古いピルが出るのを防ぐ（ボタンの出し方と同じ条件）。
  const releaseLaunching = releaseTriggerPending && repository.canTriggerRelease;
  // 成功したデプロイは畳んだ行に出さない（静止している状態でバッジを埋めない。#1579）
  const deploy =
    summary.deploy && summary.deploy.kind !== "success" ? summary.deploy : null;
  const [ownerName, repoName] = repository.repositoryFullName.split("/");
  const webviewIos = getWebviewIosRepository(repository.repositoryFullName);
  const iosDistribution = useIosDistributionState(
    ownerName,
    repoName,
    repository.releaseGroups.find((group) => group.mergedAt !== null && group.pullRequest?.merged)
      ?.pullRequest?.number ?? null,
    webviewIos !== null,
  );
  // 開いているリリース候補の検証の進行・問題（#4357・#4390）。見出しと同じ値を読む
  const verification = candidateVerificationOf(repository);
  // 新方式の公開の状態（#5715）。右ペインの画面と同じ状態を共有する（取得は1本）
  const publishFlow = usePublishFlow(repository.repositoryFullName, !repository.deviceBuild);
  // 状態バッジが1つでもあるか。無いときは2行目を作らない（#4032）
  // 揃う前のバッジは途中の材料から組み立てた値なので出さない（#4913）。
  // リリースPR・バンプPRの問題チップだけはPRで決まるので、PRが届いた時点で出す（#5666）
  const hasHealthChips = pullRequestsReady && hasPullRequestHealthChips(summary.pullRequestHealth);
  // 動いている新方式の公開（#5892）。変更の一覧が揃う前でも出してよい（#5774と同じ扱い）
  const activePublication =
    publishFlow.hidesLegacy &&
    (publishFlow.view?.publication?.status === "running" || publishFlow.view?.publication?.status === "your_turn")
      ? publishFlow.view.publication
      : null;
  // 旧方式のリリース工程（#5076）。新方式の公開が動いている間は出さない（#5970）。工程は
  // バンプPR・リリースPR・デプロイ追跡から組み立てるので、新方式の公開でもデプロイが走ると
  // 「本番反映中」になり、公開の進捗と同じ状態が2本並んでいた
  const legacyJourney = activePublication ? null : summary.releaseJourney;
  const hasBadges = activePublication !== null || hasHealthChips || (loaded && (
    verification !== null ||
    summary.releaseInProgress ||
    summary.releaseJourney !== null ||
    releaseLaunching ||
    iosDistribution.running ||
    deploy !== null));
  const hasAnything =
    summary.activeLaneCount > 0 ||
    summary.releaseInProgress ||
    releaseLaunching ||
    deploy !== null ||
    iosDistribution.running ||
    unreleased.count > 0 ||
    summary.openManualStepCount > 0 ||
    summary.startedIssueCount > 0 ||
    repository.orphanIssues.length > 0;

  const guidance = describeBranchFlow(repository, {
    branchesFailed, releaseLaunching, verification, unreleasedCount: unreleased.count,
  });

  return (
    <button
      type="button"
      onClick={onToggle}
      aria-expanded={isOpen}
      // 2ペインでは中身が行の下に無いので、どこが開いたのかを読み上げへ伝える（#2157）
      aria-controls={showSelectionMarker ? DETAIL_PANE_ID : undefined}
      className={cn(
        // 2行目が無い行でも押しやすい高さを保つ（#4848。スマホは指で押すので少し高く）
        "flex min-h-[52px] w-full flex-col justify-center gap-1 border-b px-4 py-2 text-left md:min-h-12",
        // 2ペインで開いている行は「選択中」なので、hoverより濃い背景を行全体に敷く
        isOpen && showSelectionMarker ? "bg-accent" : "hover:bg-accent/50",
        isOpen && !showSelectionMarker && "bg-muted/60",
      )}
    >
      {/* 1行目: 左に名前と属性、右に件数。件数はバッジの有無・個数に関わらずここへ固定する（#4032） */}
      <span className="flex w-full min-w-0 items-center gap-x-2">
      <ChevronRight
        className={cn(
          "size-3 shrink-0 text-muted-foreground transition-transform",
          // 2ペインでは下へ伸びないので回さない（回すと下に何か出ると読める）
          isOpen && !showSelectionMarker && "rotate-90",
          isOpen && showSelectionMarker && "text-foreground",
        )}
        aria-hidden="true"
      />
      <span
        className="size-2 shrink-0 rounded-full"
        style={{ backgroundColor: getRepoColor(repository.repositoryFullName) }}
        aria-hidden="true"
      />
      {/* 名前は縮めない（#5892）。入りきらないときは右の件数の側が折り返す */}
      <span className="shrink-0 text-xs font-semibold" title={repository.repositoryFullName}>
        {repository.repositoryFullName.split("/").at(-1)}
      </span>
      {repository.repositoryPrivate && (
        <Lock className="size-3 shrink-0 text-muted-foreground" aria-label="Private" />
      )}
      {repository.release.latestVersion && (
        <span className="shrink-0 text-xs text-muted-foreground">
          v{repository.release.latestVersion}
        </span>
      )}
      {/* iOSの自動配布（TestFlight）を持つリポジトリの印（#3759）。開かなくても分かるようにする。
          **文字を出さずアイコンだけ**にする。文字入りのピルはスマホ幅で行が折り返す（#2172・#2243）。
          版番号・鍵と同じ「静的な属性」なので右側の「手が要るか」の列へは並べず、「動きなし」の
          判定（`hasAnything`）にも数えない。色は配布カード・内訳（`ios-release-group-panel.tsx`）の
          青で、他の意味の色（紫＝リリース・琥珀＝手が要る・緑＝成功・赤＝失敗）とは重ねない */}
      {webviewIos && <IosDistributionIcon pending={iosDistribution.pending} failed={iosDistribution.failed} />}
      {/* 新方式の公開の状態（#5715）は1行目に置かず、動いている間だけ2行目へ進捗と一緒に出す（#5892）。
          1行目に置くとスマホ幅でリポジトリ名が「m」まで削られていた */}

      <span className="min-w-0 flex-1" />

      <span className="flex min-w-0 flex-wrap items-center justify-end gap-x-2 gap-y-1">
      {/* 届いた材料だけで決まる件数から順に出す（#5666）。途中の材料では値が変わりうる件数と
          「動きなし」は全部揃うまで出さず（#4913）、残りがある間は左端に「読み込み中」を添える。
          一度揃った後の取り直しでは`loaded`は真のままで、件数を出したまま更新アイコンだけが回る */}
      {!allReady && (
        <span className="inline-flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
          <Loader2 className="size-3 shrink-0 animate-spin motion-reduce:animate-none" aria-hidden="true" />
          読み込み中
        </span>
      )}
      {/* 手作業は畳んだ束にも残る（#1586）。開かなくても残っていることが分かるようにする。
          **他の件数と同じアイコン＋数字で出す**（#2243）。琥珀のピルだけ形が違ったため、
          右端に件数が並んでも手作業だけ縦位置と字送りがそろわず、スマホ幅ではそのぶん
          行が折り返していた。色はオレンジのまま残して「あなたの番」であることは失わない */}
      {allReady && summary.openManualStepCount > 0 && (
        <SummaryCount
          icon={Wrench}
          label={`手作業 ${summary.openManualStepCount}件`}
          count={summary.openManualStepCount}
          className="text-amber-600 dark:text-amber-400"
        />
      )}
      {/* 未着手（Ready）の件数（#3163）。保留にしているIssueも含み、すぐには動かないことがあるので、
          着手中より薄い色にして目立たせない。破線の丸は流れ図の着手中ノードと同じ描き方で、
          「まだブランチが無い」ことを形で出す（未着手も着手中もブランチは無い）。
          「動きなし」の判定（`hasAnything`）には入れない——動いているものが無いことは変わらない */}
      {pullRequestsReady && summary.readyIssueCount > 0 && (
        <SummaryCount
          icon={CircleDashed}
          label={`未着手 ${summary.readyIssueCount}件`}
          count={summary.readyIssueCount}
          className="opacity-55"
        />
      )}
      {/* 開かなくても、実行ボタンを押したものが何本走っているかが分かるようにする（#1704・#2386）。
          破線の丸は未着手へ譲り（#3163）、実行中を表す再生マークの丸にする。
          ブランチが上がったぶんは右隣の「進行中」が数えるので、2つを足すと総数になる */}
      {allReady && summary.startedIssueCount > 0 && (
        <SummaryCount
          icon={CirclePlay}
          label={`着手中 ${summary.startedIssueCount}件`}
          count={summary.startedIssueCount}
        />
      )}
      {allReady && summary.activeLaneCount > 0 && (
        <SummaryCount
          icon={GitBranch}
          label={`進行中 ${summary.activeLaneCount}件`}
          count={summary.activeLaneCount}
          className="text-teal-600 dark:text-teal-400"
        />
      )}
      {/* 未リリースは「リリース中」のピルと同じ紫にして、同じリリースの軸だと分かるようにする（#1886）。
          リリース候補・バンプPRが開いている間も出す（#4897）。新方式の候補は検証・公開承認待ちで
          長く開いたままになり、そのあいだ隠すと本番反映待ちの件数がほとんど見えなくなっていた */}
      {/* 本番候補ができているときは、候補に入っていない件数（左・破線）と入っている件数（右）に分ける（#5489） */}
      {branchesReady && unreleased.count > 0 && showCandidateSplit && candidateSplit.outsideCount > 0 && (
        <span
          title={`本番候補に入っていない ${candidateSplit.outsideCount}件`}
          aria-label={`本番候補に入っていない ${candidateSplit.outsideCount}件`}
          className="flex shrink-0 items-center rounded-full border border-dashed border-purple-500 px-1.5 text-xs tabular-nums text-purple-600 dark:text-purple-400"
        >
          +{candidateSplit.outsideCount}
        </span>
      )}
      {branchesReady && unreleased.count > 0 && (!showCandidateSplit || candidateSplit.insideCount > 0) && (
        <SummaryCount
          icon={ArrowUpToLine}
          label={
            showCandidateSplit
              ? `本番候補に入っている ${candidateSplit.insideCount}件`
              : `未リリース ${formatUnreleasedSummary(unreleased)}`
          }
          count={showCandidateSplit ? candidateSplit.insideCount : unreleased.count}
          className="text-purple-600 dark:text-purple-400"
        />
      )}
      {/* 公開停止中（#5353）。未リリース件数の代わりに出し、本番へ出さない理由を行で分かるようにする */}
      {allReady && repository.productionSuspension !== null && (
        <span className="shrink-0 text-xs text-muted-foreground">公開停止中</span>
      )}
      {branchesFailed && (
        <span className="shrink-0 text-xs text-muted-foreground">ブランチ状況を取得できず</span>
      )}
      {allReady && !branchesFailed && changesState === "failed" && (
        <span className="shrink-0 text-xs text-muted-foreground">状況を取得できず</span>
      )}
      {allReady && repository.deployUnknown === "loading" && (
        <span className="shrink-0 text-xs text-muted-foreground">デプロイ状況を読み込み中</span>
      )}
      {allReady && repository.deployUnknown === "failed" && (
        <span className="shrink-0 text-xs text-muted-foreground">デプロイ状況を取得できず</span>
      )}
      {/* 取得が済むまで「動きなし」と言い切らない（#1711）。揃っていない間は左端の「読み込み中」が出る */}
      {allReady && !hasAnything && !branchesFailed && changesState === "ready" && !repository.deployUnknown && (
        <span className="shrink-0 text-xs text-muted-foreground">動きなし</span>
      )}
      </span>
      </span>

      {/* 公開停止の理由は本文で出す（行がボタンのため、押して開く形にできない。#6485） */}
      {allReady && repository.productionSuspension !== null && (
        <span className="text-xs text-muted-foreground">{repository.productionSuspension}</span>
      )}

      {/* 2行目以降: 状態バッジ。1個でも必ずここへ出し、収まらなければ折り返す。無ければ行ごと作らない */}
      {hasBadges && (
      <span className="flex w-full flex-wrap items-center gap-x-2 gap-y-1">
      {/* 問題と進行状況を並べる（#4015）。CI失敗だけでなく、レビュー要修正・コンフリクト・
          自動修正中なども開かずに分かる。成功状態は出さず、記号と文字を常時表示してホバー不要にする */}
      {/* 新方式の公開の進捗（#5892）。人の番かどうかを最初に読めるよう先頭に置く */}
      {activePublication && <PublishProgressInline publication={activePublication} />}
      {hasHealthChips && <PullRequestHealthSummaryChips summary={summary.pullRequestHealth} />}
      {/* 残りの工程・導線はPRとブランチ状況の両方から組み立てるので、揃ってから出す */}
      {loaded && (
      <>
      {repository.deviceBuild && summary.releaseInProgress ? (
        // Xcodeで実機へ反映するリポジトリ（#3468）は画面でマージしないので、見出しと同じ「実機未反映」を出す
        <AttentionPill>{repository.deviceBuild.pendingLabel}</AttentionPill>
      ) : legacyJourney && !repository.deviceBuild ? (
        // 本番リリースの工程（#5076）。作成中・検証・公開承認・自動公開・本番反映・稼働確認を同じ7区切りで出す。
        // 人の番は琥珀、自動で進む工程は紫で、開かなくても「誰が何を待っているか」が分かる
        <ReleaseJourneyInline journey={legacyJourney} />
      ) : releaseLaunching ? (
        // 起動からバンプPRが現れるまでは、開いたときのボタン（「リリース起動中…」）にしか
        // 出ていなかった（#1955）。バンプPRが現れれば上の工程へ引き継がれる
        <ReleaseProgressPill label="リリース起動中" spinning={false} note="workflowの起動待ち" />
      ) : null}
      {/* マージ後もデプロイが終わるまでは本番へ出ていない。開かなくても分かるようにする（#1579） */}
      {/* TestFlightへの配布が走っている間だけ（#3806）。Webのデプロイとは別の行為なので別のピルにする */}
      {iosDistribution.running && <IosDistributingBadge judging={iosDistribution.judging} />}
      {/* 工程が本番反映を出しているときは、同じ状態のピルを重ねない。新方式の公開の進捗も
          本番反映を含むので、動いている間は出さない（#5970） */}
      {!activePublication && !(summary.releaseJourney && !summary.releaseInProgress && !repository.deviceBuild) && (
        <DeployStateBadge deploy={deploy} compact linkToRun={false} />
      )}
      {guidance.attention && <AttentionGuidance next={guidance.next} kind={guidance.kind} isOpen={isOpen} showSelectionMarker={showSelectionMarker} />}
      </>
      )}
      </span>
      )}
      {/* 手が要らないときの状態文言（未リリース・開発中など）と導線は出さない（#4848）。
          状態は1行目の件数が表しており、行全体を押せば開くので、2行目は手が要るときだけ使う */}
      {loaded && !hasBadges && guidance.attention && (
        <span className="flex w-full items-center text-xs">
          <AttentionGuidance next={guidance.next} kind={guidance.kind} isOpen={isOpen} showSelectionMarker={showSelectionMarker} />
        </span>
      )}
      {/* **PRのマージ待ちは畳んだ行にもヘッダー件数にも出さない**（#2172・#4540）。通常PRの
          マージの導線は開いたPR行とPR一覧画面が持っている */}
    </button>
  );
}

/**
 * 導線の見た目（#5099）。琥珀の塗り＋はんこ＝承認、薄い琥珀＋破線＋「？」＝判断、赤＝失敗・停止。
 * 色だけに頼らず、記号と頭の1語（「承認」「判断」）でも分かるようにする
 */
const GUIDANCE_STYLE: Record<BranchFlowGuidanceKind, { className: string; icon: LucideIcon; prefix: string | null }> = {
  approval: { className: "border border-amber-500 bg-amber-500 text-amber-950", icon: Stamp, prefix: "承認" },
  decision: {
    className: "border border-dashed border-amber-500 bg-amber-500/10 text-amber-700 dark:text-amber-400",
    icon: CircleHelp,
    prefix: "判断",
  },
  problem: { className: "border border-destructive/60 bg-destructive/10 text-destructive", icon: Square, prefix: null },
  other: { className: "border border-transparent bg-amber-500/10 text-amber-700 dark:text-amber-400", icon: CircleAlert, prefix: null },
};

/** 畳んだ行の2行目に出す「手が要る」ときの導線（#4848） */
function AttentionGuidance({
  next,
  kind,
  isOpen,
  showSelectionMarker,
}: {
  next: string;
  kind: BranchFlowGuidanceKind;
  isOpen: boolean;
  showSelectionMarker: boolean;
}) {
  const style = GUIDANCE_STYLE[kind];
  const Icon = style.icon;
  return (
    <span
      className={cn("ml-auto inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium", style.className)}
      data-testid="branch-flow-guidance"
      data-kind={kind}
    >
      <Icon className={cn("size-3.5", kind === "problem" && "fill-current")} aria-hidden="true" />
      {isOpen ? (
        showSelectionMarker ? "表示中" : "閉じる"
      ) : (
        <>
          {style.prefix && <span className="font-semibold">{style.prefix}:</span>}
          {next}
        </>
      )}
      <ChevronRight className={cn("size-3", isOpen && !showSelectionMarker && "rotate-90")} aria-hidden="true" />
    </span>
  );
}

/**
 * リポジトリ1件ぶん（畳んだ1行＋開いた中身）。
 *
 * **切り出したのは、起動中（`useReleaseTriggerPending`）を1か所で持つため**（#1955）。
 * 起動時刻は端末のlocalStorageにあるが、同じキーを畳んだ行とボタンの2か所から読むと
 * 押した瞬間の書き込みが互いに伝わらない。ここで1回だけ読み、行とボタンへ配る。
 */
function RepositorySection({
  repository,
  branchesFailed,
  mergedPullRequestsLoaded,
  rowLoaded,
  rowBranchesLoaded,
  changesState,
  isOpen,
  highlighted = false,
  selectionMode = false,
  detailHost = null,
  onToggle,
  onRefresh,
  onMerged,
}: {
  repository: BranchFlowRepository;
  /** リンクから開いた直後の行か（#5970）。少しの間だけ背景で示す */
  highlighted?: boolean;
  branchesFailed: boolean;
  mergedPullRequestsLoaded: boolean;
  /** 畳んだ行の件数を出してよいか（#4913。`RepositorySummaryRow`の`loaded`） */
  rowLoaded: boolean;
  /** ブランチ状況の初回取得が済んだか（#5666） */
  rowBranchesLoaded: boolean;
  changesState: ChangesState;
  isOpen: boolean;
  /** 2ペイン表示か（#2157）。行の見た目（選択の縦棒）と中身の行き先が変わる */
  selectionMode?: boolean;
  /**
   * 開いた中身（流れ図）を描く先（#2157）。2ペイン表示では右ペインの要素を渡し、
   * `null`なら従来どおり行の下へ差し込む。
   *
   * **右ペインを別のコンポーネントにせず、描画先だけを差し替えるのが要点。** 行と中身を
   * 別々に組み立てると`useTriggerPending`（起動中）を2か所から呼ぶことになり、押した瞬間の
   * 書き込みが互いに伝わらない状態が戻ってくる（#1955でわざわざ1か所へまとめた）。
   */
  detailHost?: HTMLElement | null;
  onToggle: () => void;
  /** リリースworkflowを起こした後の取り直し */
  onRefresh: () => void;
  onMerged: (pullRequest: PullRequestSummary) => void;
}) {
  const { isPending, markTriggered } = useTriggerPending("release", repository.repositoryFullName);
  const deployTrigger = useTriggerPending("deploy", repository.repositoryFullName);

  const graph = (
    <ReleaseFlowGraph
      repository={repository}
      mergedPullRequestsLoaded={mergedPullRequestsLoaded}
      changesState={changesState}
      branchesPending={!repository.branchesLoaded && !rowBranchesLoaded && !branchesFailed}
      releaseTriggerPending={isPending}
      deployTriggerPending={deployTrigger.isPending}
      onReleaseTriggered={() => {
        markTriggered();
        onRefresh();
      }}
      onDeployTriggered={() => {
        deployTrigger.markTriggered();
        onRefresh();
      }}
      onMerged={onMerged}
    />
  );

  return (
    <section
      data-flow-repository={repository.repositoryFullName}
      className={cn("transition-colors duration-700", highlighted && "bg-primary/5")}
    >
      <RepositorySummaryRow
        repository={repository}
        branchesFailed={branchesFailed}
        loaded={rowLoaded}
        pullRequestsLoaded={mergedPullRequestsLoaded}
        branchesLoaded={rowBranchesLoaded}
        changesState={changesState}
        releaseTriggerPending={isPending}
        isOpen={isOpen}
        showSelectionMarker={selectionMode}
        onToggle={onToggle}
      />
      {/* 2ペインでは右ペインへ送る（#2157）。描画先がまだ無い一瞬は何も出さない——
          行の下へ落とすと、切り替わる前に一覧が縦へ伸びて見える */}
      {isOpen &&
        (selectionMode
          ? detailHost && createPortal(graph, detailHost)
          : <div className="border-b">{graph}</div>)}
    </section>
  );
}

/**
 * 手を動かす必要があるリポジトリか。ヘッダーの「手が要るもの◯件」に数える（#1510）。
 *
 * **開く条件ではない**（#1932）。初回に自動で開く動きはやめたので、この判定が変える表示は
 * ヘッダーの件数だけで、開くかどうかはユーザーが決める。
 *
 * **リリース中・デプロイ中は、人が押す番になったときだけ数える**（#2038）。#1510・#1579では
 * リリースが動いていること自体を数えていたが、そのせいで「手が要るもの6件」の中身がCIの完了を
 * 待つだけのものばかりになり、件数を見ても押す番かどうかが分からなかった。自動で進んでいる
 * ぶんはヘッダーでは数えず（#5664）、畳んだ行の工程表示で分かる。
 *
 * **「リリース起動中」（#1955）だけはどちらにも含めない。** 押す操作の有無ではなく、判断の材料が
 * 端末ローカルの記録（起動時刻をlocalStorageへ置き、10分で失効する）でしかないため——
 * 数えると、同じ画面をどの端末で見るかによってヘッダーの件数が食い違う。畳んだ行のピルは
 * 押した端末にだけ出るもので、そこで閉じている。
 */
function needsAttention(repository: BranchFlowRepository): boolean {
  const { summary } = repository;
  return (
    // 数えるのは本番リリース工程（バンプPR・リリースPR・候補の検証・デプロイ）だけ（#4540）。
    // 自動修正が走っている問題は`isProgressing`側へ回る（`pullRequestHealth.autoCount`）。
    // 直している最中でない問題だけを手が要るものに数え、同じリポジトリを両方へ重ねない（#4015）
    summary.pullRequestHealth.humanCount > 0 ||
    // 本番リリースは工程の担当が人のときだけ数える（#5076）。畳んだ行・カード・PR一覧と同じ判定。
    // 公開承認済みで自動公開を待つ候補（#5064）・検証の実行中は数えず、公開承認・失効・失敗・停止は数える。
    // Xcodeで実機へ反映するリポジトリ（#3468）は工程を出さないので、従来のマージ待ちで数える
    // 公開停止中（#5353）は本番が無いので、リリース工程・デプロイ失敗を手が要るものに数えない
    (repository.productionSuspension === null &&
      ((repository.deviceBuild ? summary.releaseMergeTarget !== null : isReleaseJourneyNeedingUser(summary.releaseJourney)) ||
        summary.deploy?.kind === "failure"))
  );
}

/**
 * 「動きがある時だけ表示」（#5087）で、ブランチ画面で今見るべき状態があるか。
 *
 * 手が要るもの・待てば進むもの（`needsAttention`・`isProgressing`）に加えて、進行中のレーン・
 * 着手済みのIssue・リリースの進行・未完了の手作業・デプロイの進行または失敗を数える。
 * **数えないもの**: 過去の履歴（未リリース分・クローズ済み）、未着手（Ready）のopen Issueだけ。
 * main直行型とdevelop型は同じ集計（`summary`）を読むので、同じ関数で判定する。
 */
function hasBranchActivity(repository: BranchFlowRepository): boolean {
  const { summary } = repository;
  return (
    needsAttention(repository) ||
    isProgressing(repository) ||
    summary.activeLaneCount > 0 ||
    summary.startedIssueCount > 0 ||
    summary.releaseInProgress ||
    summary.releaseJourney !== null ||
    summary.openManualStepCount > 0 ||
    (summary.deploy !== null && summary.deploy.kind !== "success")
  );
}

/**
 * 開いているリリース候補の検証状態のうち、画面へ出すもの（#4390）。問題なし・候補なしならnull。
 * Xcodeで実機へ反映するリポジトリ（#3468）は画面からマージしないので出さない（従来の#4357と同じ範囲）
 */
function candidateVerificationOf(repository: BranchFlowRepository): ReleaseCandidateVerification | null {
  const verification = repository.summary.releaseVerification;
  if (repository.deviceBuild || verification === null || isReleaseCandidateClear(verification)) return null;
  return verification;
}

/**
 * 待っていれば次へ進むリポジトリか。「動きがある時だけ表示」の判定（`hasBranchActivity`）で使う。
 * ヘッダーの件数には出さない（#5664）。
 */
function isProgressing(repository: BranchFlowRepository): boolean {
  const { summary } = repository;
  const deploying =
    summary.deploy !== null &&
    summary.deploy.kind !== "success" &&
    summary.deploy.kind !== "failure";
  return (
    (repository.deviceBuild
      ? summary.releaseInProgress && summary.releaseMergeTarget === null
      : summary.releaseJourney?.owner === "auto") ||
    deploying ||
    summary.pullRequestHealth.autoCount > 0
  );
}

/**
 * 2ペイン表示の右ペインの見出し（#2157）。
 *
 * **どのリポジトリを見ているかを、左の一覧をたどらずに分かるようにするためだけのもの。**
 * 状態のバッジは畳んだ1行と流れ図の両方が持っているので重ねず、ここには一覧の行では
 * `owner/`を落としているフル名と、開いたときに毎回目で追う数（未リリース・進行中）を置く。
 */
function RepositoryDetailHeader({
  repository,
  changesState,
}: {
  repository: BranchFlowRepository;
  changesState: ChangesState;
}) {
  const unreleased = repositoryUnreleasedSummary(repository);
  const candidateSplit = splitUnreleasedByReleaseCandidate(repository);

  return (
    <div className="flex shrink-0 items-center gap-2 border-b px-4 py-2">
      <span
        className="size-2 shrink-0 rounded-full"
        style={{ backgroundColor: getRepoColor(repository.repositoryFullName) }}
        aria-hidden="true"
      />
      <div className="min-w-0 flex-1">
        <h2 className="truncate text-sm font-semibold">{repository.repositoryFullName}</h2>
        <p className="truncate text-xs text-muted-foreground">
          {repository.release.latestVersion ? (
            <span>v{repository.release.latestVersion}</span>
          ) : (
            <span>
              {changesState === "ready"
                ? "リリース済みのバージョンなし"
                : changesState === "failed"
                  ? "版を取得できません"
                  : "版を読み込み中"}
            </span>
          )}
          {unreleased.count > 0 && (
            <span className="ml-3">
              {`未リリース ${formatUnreleasedSummary(unreleased)}`}
              {candidateSplit.hasCandidate &&
                `（候補外 ${candidateSplit.outsideCount}、候補 ${candidateSplit.insideCount}）`}
            </span>
          )}
          {repository.summary.activeLaneCount > 0 && (
            <span className="ml-3">{`進行中 ${repository.summary.activeLaneCount}件`}</span>
          )}
        </p>
      </div>
      {repository.repositoryPrivate && (
        <Lock className="size-3 shrink-0 text-muted-foreground" aria-label="Private" />
      )}
      {/* アプリ内にリポジトリそのものの画面は無いので別タブで開く */}
      <a
        href={`https://github.com/${repository.repositoryFullName}`}
        target="_blank"
        rel="noopener noreferrer"
        className="shrink-0 rounded-md p-1.5 text-muted-foreground hover:bg-accent hover:text-foreground"
        title="GitHubでリポジトリを開く"
        aria-label="GitHubでリポジトリを開く"
      >
        <ExternalLink className="size-3.5" aria-hidden="true" />
      </a>
    </div>
  );
}

/**
 * Issue・ブランチ・PRの関係を、リポジトリごとの「流れ」として1画面で見せる（#1455・#1510）。
 *
 * Issue一覧・PR一覧はどちらも「一方から他方を辿る」導線しか持たず、
 * 「どのIssueがどのブランチのどのPRになっていて、どこまで来ているのか」を俯瞰できなかった。
 *
 * **既定は全リポジトリを1行に畳む**（#1510）。8リポジトリを扱う画面なのに1画面へ2件しか
 * 入らず、動きの無いリポジトリまでフルサイズで「何も無い」と言っていたため。
 * **開いた直後は自動で展開しない**（#1932）。手が要るもの（CI失敗・ユーザーのマージ待ち・
 * リリース中）を初回に開く動きは、初期表示が縦に伸びるためやめた。
 *
 * **PCで幅が足りるときは左右2ペインに分ける**（#2157。`splitLayout`）。左は畳んだ1行の一覧の
 * まま、選んだ1件の流れ図を右ペインへ出す。1カラムのまま下へ展開すると、横幅が余っているのに
 * 縦へ伸び、一覧と中身を同時に見られなかった。スマホと幅が足りないPCは従来どおり。
 *
 * 展開した中身は`ReleaseFlowGraph`が持つ。組み立ては`lib/branch-flow.ts`の純粋関数が行い、
 * この層は描画だけを持つ。
 */
export function BranchFlowView({
  flow,
  branchViewModes,
  fetchedAt,
  isLoading,
  isRefreshing,
  error,
  failedRepositories,
  pullRequestFailedRepositories = [],
  mergedPullRequestsLoaded,
  expandedRepositoryFullNames = [],
  autoRefreshIntervalMs = null,
  deployAutoRefreshIntervalMs = null,
  onChangeAutoRefreshInterval,
  onRefresh,
  onMerged,
  onDraftIosFixIssue,
  onPullToRefresh,
  onEditBranchView,
  refreshIconOnly = false,
  splitLayout = false,
  headerLeading,
  headerActions,
  className,
  style,
  footerSpacing = false,
  releaseHistory,
}: BranchFlowViewProps) {
  // 2ペイン表示（#2157）。分けるかどうかは実測した幅で決める（`SPLIT_MIN_WIDTH`）
  const layoutRef = useRef<HTMLDivElement>(null);
  const isWideEnough = useIsWiderThan(layoutRef, SPLIT_MIN_WIDTH);
  const isSplit = splitLayout && isWideEnough;
  // 右ペインの中身の描画先。コールバックrefは同一の関数にしておく（毎回新しい関数を渡すと
  // Reactが付け外しを繰り返し、そのたびに状態が変わって再描画が止まらなくなる）
  const [detailHost, setDetailHost] = useState<HTMLDivElement | null>(null);
  const handleDetailHostRef = useCallback((node: HTMLDivElement | null) => setDetailHost(node), []);
  const listWidth = useResizableWidth(LIST_PANE_WIDTH);
  // 右に出しているリポジトリ。端末ごとに覚える（開き直しても同じものを見ている状態から始める）。
  //
  // **URLへは持たない。** 左メニューの選択（URLの`repos`）は「選択が変わった瞬間にその先頭を
  // 右へ出す」きっかけとしてだけ効かせる（下のeffect）。PR詳細・通知などのリンクから1件を開く
  // 経路は、一度きりの`flowrepo`で来て、読んだらURLから消す（#5970。下の`focusParam`）。
  const [selectedRepositoryFullName, setSelectedRepositoryFullName] = usePersistedState<
    string | null
  >("issue-deck:branch-flow-selected-repository", null);

  const [openRepositories, setOpenRepositories] = useState<Set<string>>(new Set());

  // リンクから開いたリポジトリ（#5970）。「公開画面で見る」・通知は以前`repos`（左メニューの絞り込み）で
  // 来ていたため、そのリポジトリが一覧の先頭へ寄り（#1750）、URLに残る間は並びが崩れたままだった。
  // 今は一度きりの`flowrepo`で来るので、並び順も絞り込みも変えず、その行を開いて画面内へ送り、
  // 少しの間だけ強調する。読んだら`flowrepo`はURLから消す（再読み込みで同じ動きを繰り返さない）
  const searchParams = useSearchParams();
  const { navigateParams } = useHistoryNavigation();
  const focusParam = searchParams.get(PUBLISH_SCREEN_FOCUS_PARAM);
  const [focusedRepositoryFullName, setFocusedRepositoryFullName] = useState<string | null>(null);
  // 反映済みの値。URLから消えるまでの間に再描画が挟まっても、同じ指定を2回反映しない
  const appliedFocusRef = useRef<string | null>(null);
  useEffect(() => {
    if (appliedFocusRef.current === focusParam) return;
    appliedFocusRef.current = focusParam;
    if (!focusParam) return;
    // 指定が変わった瞬間にだけ反映する（refで1回に抑えてある）
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setOpenRepositories((prev) => new Set([...prev, focusParam]));
    setSelectedRepositoryFullName(focusParam);
    setFocusedRepositoryFullName(focusParam);
    navigateParams((params) => params.delete(PUBLISH_SCREEN_FOCUS_PARAM), { history: "replace" });
  }, [focusParam, navigateParams, setSelectedRepositoryFullName]);


  // 引っ張って更新（#1958）。タッチを受けるのはスクロール領域を包む枠で、スクロール位置は
  // 中のスクロール領域から見る（Issue一覧＝`issue-list.tsx`と同じ組み方）。
  // 取得の完了は`isRefreshing`で待つ——`onRefresh`（`use-branch-flow.ts`・`use-pull-requests.ts`の
  // `refresh`）は取り直しのきっかけを作る同期関数で、待っても取得の完了とは無関係に返る
  const pullContainerRef = useRef<HTMLDivElement>(null);
  const pullScrollRef = useRef<HTMLDivElement>(null);
  const pull = usePullToRefresh({
    containerRef: pullContainerRef,
    scrollRef: pullScrollRef,
    onRefresh: onPullToRefresh,
    isRefreshing: isRefreshing ?? isLoading,
  });

  // **取得に失敗したときは読み込み中で止めない**（#1711）。`error`は見出しのすぐ下に出ており、
  // そこへ終わらない「読み込み中」を重ねると、待てば直るものとして読めてしまう。
  // 失敗しているときは従来どおりの表示（＝取れた範囲で描く）に戻す。
  const releasesLoaded = mergedPullRequestsLoaded || error !== null;
  // 畳んだ行の件数は、マージ済みPRに加えてブランチ状況（`fetchedAt`）の初回取得も待つ（#4913）。
  // 行はIssue・PRから先に組み立てられ、ブランチ状況だけが遅れて届くため、PRだけで判定すると
  // その間に「動きなし」が出てから件数へ変わっていた。`fetchedAt`は取り直し中も残るので、
  // 2回目以降の更新で「読み込み中」へ戻ることはない。
  // 片方だけで決まる表示は、行が自分で先に出す（#5666）
  const rowsLoaded = (mergedPullRequestsLoaded && fetchedAt !== null) || error !== null;

  // ブランチ画面でのリポジトリ表示（#5087）。**並べるときだけ**絞り、`flow.repositories`の全件は
  // 一括リリースの対象・進捗の取得に使ったまま。動きの有無を言い切れないもの（取得に失敗した・
  // 行の数がまだ揃っていない）は並べ、重要な行を「動きなし」と断定して消さない。
  // 左メニューで選んだリポジトリは設定にかかわらず並べる（選んだのに出ない状態を作らない）
  // リンクから開いたもの（#5970）も、表示の設定にかかわらず並べる（開きに来たのに出ない状態を作らない）
  const expandedSet = new Set(
    focusedRepositoryFullName ? [...expandedRepositoryFullNames, focusedRepositoryFullName] : expandedRepositoryFullNames,
  );
  const branchViewSelection = selectBranchViewRepositories(flow.repositories, {
    modeOf: (repository) =>
      expandedSet.has(repository.repositoryFullName)
        ? "always"
        : (branchViewModes?.[repository.repositoryFullName] ?? "always"),
    hasActivity: hasBranchActivity,
    // 取得に失敗したものだけ「動きの有無が不明」として並べる。読み込み中は並べない（#5494。
    // 先に全件を出して読み込み後に消すと、行が現れては消えて見えた）
    isUnknown: (repository) =>
      failedRepositories.includes(repository.repositoryFullName) || repository.deployUnknown === "failed",
    isLoading: !rowsLoaded,
    showAll: false,
  });
  // 全件を省いたときの本文の案内で使う。読み込み中は「設定で省略」と言い切らない（#5494）
  const branchViewHiddenCount = rowsLoaded ? branchViewSelection.hidden.length : 0;
  const shownRepositories = branchViewSelection.visible;
  // リンクから開いた行を画面内へ送る（#5970）。行が一覧に現れた時点で1回だけ。強調は数秒で外す
  const focusedRowShown =
    focusedRepositoryFullName !== null &&
    shownRepositories.some((repository) => repository.repositoryFullName === focusedRepositoryFullName);
  useEffect(() => {
    if (!focusedRowShown || focusedRepositoryFullName === null) return;
    const row = Array.from(
      layoutRef.current?.querySelectorAll<HTMLElement>("[data-flow-repository]") ?? [],
    ).find((element) => element.dataset.flowRepository === focusedRepositoryFullName);
    row?.scrollIntoView?.({ block: "start", behavior: "smooth" });
    const timer = window.setTimeout(() => setFocusedRepositoryFullName(null), FOCUS_HIGHLIGHT_MS);
    return () => window.clearTimeout(timer);
  }, [focusedRowShown, focusedRepositoryFullName]);
  // 件数は画面に並ぶ対象と一致させる（絞った後の集合から数える）
  const attentionRepositories = shownRepositories.filter(needsAttention);

  // **手が要るリポジトリを初回に自動で開くのはやめた**（#1932）。#1510・#1711では
  // CI失敗・マージ待ち・リリース中のリポジトリを開いた直後に展開していたが、そのぶん
  // 初期表示が縦に伸び、全リポジトリを1行に畳んで俯瞰する画面の趣旨と食い違っていた。
  // 手が要ることはヘッダーの「手が要るもの◯件」と畳んだ行のバッジが伝えるので、
  // 開くかどうかはユーザーが決める（行のクリック・「すべて開く」）。
  // **ただしPRのマージ待ちは畳んだ行に出さない**（#2172）ので、件数に数えたぶんの一部は
  // 行から探せない。どのリポジトリかは左メニューの「ユーザーの確認待ち」・PR一覧の
  // 「マージ待ち」で特定できる。

  // 左メニューで選択中のリポジトリを開いた状態にする（#1750）。**開く向きにしか働かせない**——
  // 選択が外れたときに畳むと、見ていたリポジトリが勝手に閉じる。手で開閉したぶんも残す。
  // 反映済みの選択を覚え、同じ選択で開き直さない（手で畳んだものが再描画のたびに開くのを防ぐ）
  const expandedKey = expandedRepositoryFullNames.join(",");
  const appliedExpandedKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (appliedExpandedKeyRef.current === expandedKey) return;
    appliedExpandedKeyRef.current = expandedKey;
    if (expandedKey === "") return;
    const names = expandedKey.split(",");
    // 選択が変わった瞬間にだけ開く（refで1回に抑えてある）ので、描画のたびには走らない
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setOpenRepositories((prev) => new Set([...prev, ...names]));
    // 2ペインでは同時に1件しか出せないので、先頭の1件を右へ出す（#2157）
    setSelectedRepositoryFullName(names[0]);
  }, [expandedKey, setSelectedRepositoryFullName]);

  // マージ後の後始末は親が持つ（#1756）。渡されていない場合は取り直すだけに縮退させる
  function handleMerged(pullRequest: PullRequestSummary) {
    if (onMerged) onMerged(pullRequest);
    else onRefresh();
  }

  function toggleRepository(fullName: string) {
    setOpenRepositories((prev) => {
      const next = new Set(prev);
      if (next.has(fullName)) next.delete(fullName);
      else next.add(fullName);
      return next;
    });
  }

  // 2ペインでは押すたびに畳まず、押した行を右へ出す（#2157）。同じ行をもう一度押しても
  // 閉じない——右ペインが空になるだけで、得るものが無い
  function handleRowClick(fullName: string) {
    if (isSplit) setSelectedRepositoryFullName(fullName);
    else toggleRepository(fullName);
  }

  // 公開する変更の一覧が揃っているか（#5774）。取得に失敗したものは読み込み中と分ける
  function changesStateOf(repository: BranchFlowRepository): ChangesState {
    const name = repository.repositoryFullName;
    const partialFailure = pullRequestFailedRepositories.includes(name);
    if (mergedPullRequestsLoaded && repository.branchesLoaded && !partialFailure) return "ready";
    return partialFailure ||
      failedRepositories.includes(name) ||
      error !== null ||
      (fetchedAt !== null && !repository.branchesLoaded)
      ? "failed"
      : "loading";
  }

  function isRepositoryOpen(fullName: string) {
    return isSplit ? selectedRepositoryFullName === fullName : openRepositories.has(fullName);
  }

  // 覚えている選択が今の一覧に無い（非表示にした・まだ読み込めていない）こともある
  const selectedRepository =
    shownRepositories.find(
      (repository) => repository.repositoryFullName === selectedRepositoryFullName,
    ) ?? null;

  return (
    <IosFixIssueDraftContext.Provider value={onDraftIosFixIssue}>
    <BranchFlowRefreshContext.Provider value={onRefresh}>
    <BranchFlowHistoryContext.Provider value={releaseHistory ?? null}>
    <div ref={layoutRef} className={cn("flex flex-col overflow-hidden", className)} style={style}>
      {/*
        スマホ（`md`未満）の1段目は、ほかのタブのヘッダーと同じ寸法にする（#5983）——
        見出し`text-base`・`py-2 pr-2 pl-4`・直下に線。件数の行とボタンは線の下に置く
        （同じ段に詰めると見出しが潰れる。#1638）。PCは従来どおり1段。
        要素は1回だけ描き、並びの違いは`order`と`md:contents`で作る
      */}
      <header className="flex shrink-0 flex-wrap items-center gap-x-2 border-b md:flex-nowrap md:px-4 md:py-3">
        {headerLeading}
        {/* スマホでは見出しと件数の行を別の段へ分けるため、`md`未満は箱を作らない */}
        <div className="contents md:block md:min-w-0 md:flex-1">
          <h1
            className="order-1 min-w-0 flex-1 truncate py-2 pl-4 text-base font-semibold md:p-0 md:text-sm"
            title="全アプリの公開の状態と、Issue・ブランチ・Pull Requestの流れ"
          >
            公開
          </h1>
          <p className="order-4 basis-full truncate px-4 pt-2 text-xs text-muted-foreground md:p-0">
            <span>{shownRepositories.length}リポジトリ</span>
            {/* 絞り込みではなく展開で効かせていることを画面に出す（#1750）。
                出さないと「リポジトリを選んだのに件数が減らない」ようにしか見えない。
                **2ペインでは同時に1件しか出せないので言い方を変える**（#2157）。
                「◯件を展開」のままだと、選んだ数と右に出ているものが食い違う */}
            {expandedRepositoryFullNames.length > 0 && (
              <span className="ml-3">
                {isSplit
                  ? "絞り込み中の先頭を表示"
                  : `絞り込み中の${expandedRepositoryFullNames.length}件を展開`}
              </span>
            )}
            {attentionRepositories.length > 0 && (
              <span className="ml-3">{`手が要るもの${attentionRepositories.length}件`}</span>
            )}
            {fetchedAt && <span className="ml-3">{`${formatTimeOfDay(fetchedAt)}時点`}</span>}
            {/* 何分間隔で更新中なのかを画面に出す（#1767）。更新アイコンが回っているだけでは
                「いま取りに行った」ことしか分からず、次にいつ更新されるかが読めない。
                **自動更新していないときも黙らない**（#1797。文言はPR一覧・Issue一覧と共通） */}
            <span className="ml-3">{describeAutoRefreshState(autoRefreshIntervalMs)}</span>
            {/* 本番デプロイが動いている間だけ回っているぶん（#1797）。「手動更新のみ」と
                出ている裏でデプロイの表示だけが進むため、その1点だけを添える */}
            {deployAutoRefreshIntervalMs !== null && (
              <span className="ml-3">{`デプロイ中は${autoRefreshIntervalLabel(deployAutoRefreshIntervalMs)}で確認`}</span>
            )}
          </p>
        </div>
        {/* 見出しと同じ段に置く（#1638）。実行状況はどの画面でも1段目の右端で揃える */}
        {headerActions && (
          <div className="order-2 flex shrink-0 items-center gap-1 py-2 pr-2 md:contents">
            {headerActions}
          </div>
        )}
        {/* 1段目と下の段を分ける線（スマホのみ） */}
        <div aria-hidden className="order-3 h-px basis-full bg-border md:hidden" />
        {/* ヘッダーのボタンは「表示リポジトリを編集」と「更新」の2つだけ（#5452）。
            ブランチ画面に並べるリポジトリは設定の「リポジトリ」で選ぶ */}
        <div className="order-5 flex basis-full items-center gap-2 px-4 py-2 md:contents">
          {/* まとめて公開（#5715）。新方式に切り替えたリポジトリがあるときだけ出る */}
          <PublishBulkButton repositories={flow.repositories} />
          {onEditBranchView && (
            <Button
              size="sm"
              variant="outline"
              className="h-8 shrink-0"
              /* スマホは表示を短くする（#5835）。読み上げ名は幅によらず同じにする */
              aria-label="表示リポジトリを編集"
              title="ブランチ画面に並べるリポジトリを設定で選びます"
              onClick={onEditBranchView}
            >
              <Settings2 className="size-3.5" />
              {/* 3つのボタンをスマホの1行に収めるため、`md`未満は短い文言にする（#5835） */}
              <span className="md:hidden">表示を編集</span>
              <span className="hidden md:inline">表示リポジトリを編集</span>
            </Button>
          )}
          {/* 更新ボタンと自動更新のメニューを1つのまとまりとして並べる（#1767）。
              間隔の選択は独立したボタンにせず更新ボタンの右端へ付ける。
              2つのボタンは1つの枠で囲む（#5452） */}
          <div className="ml-auto flex shrink-0 items-center rounded-md border md:ml-0">
            <Button
              size="sm"
              variant="ghost"
              /* アイコンだけにしても読み上げ用の名前は「再読み込み」のまま（#1958） */
              aria-label="再読み込み"
              /* 押すと何が起きるかと、放っておいても更新されるのかの両方を出す（#1797）。
                 通知ベル・実行キューの更新インジケーターと同じ文言 */
              title={describeRefreshButtonHint(autoRefreshIntervalMs)}
              className={cn(
                "h-8 shrink-0",
                refreshIconOnly && "px-2",
                onChangeAutoRefreshInterval && "rounded-r-none pr-1.5",
              )}
              disabled={isLoading}
              onClick={onRefresh}
            >
              {/* 回転させる条件は`isRefreshing`（自動更新でも回る。#1767）。ボタンを押せなく
                  するのは手動更新のときだけなので、こちらは`isLoading`のまま */}
              <RefreshCw className={cn("size-3.5", (isRefreshing ?? isLoading) && "animate-spin")} />
              {/* スマホは引っ張って更新できるぶん文字を出さない（#1958） */}
              {!refreshIconOnly && "再読み込み"}
            </Button>
            {onChangeAutoRefreshInterval && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    size="sm"
                    variant="ghost"
                    className="h-8 shrink-0 rounded-l-none px-1.5"
                    aria-label={
                      autoRefreshIntervalMs === null
                        ? "自動更新の間隔（現在: 自動更新しない）"
                        : `自動更新の間隔（現在: ${autoRefreshIntervalLabel(autoRefreshIntervalMs)}）`
                    }
                  >
                    <ChevronDown className="size-3.5" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-44">
                  <DropdownMenuRadioGroup
                    value={String(autoRefreshIntervalMs)}
                    onValueChange={(value) =>
                      onChangeAutoRefreshInterval(value === "null" ? null : Number(value))
                    }
                  >
                    {AUTO_REFRESH_INTERVAL_OPTIONS.map((option) => (
                      <DropdownMenuRadioItem key={String(option.value)} value={String(option.value)}>
                        {option.label}
                      </DropdownMenuRadioItem>
                    ))}
                  </DropdownMenuRadioGroup>
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </div>
        </div>
      </header>

      {/* 引っ張って更新（#1958）のタッチを受ける枠。スクロールするのは中の要素で、
          この枠は動かさない（インジケーターを上端に重ねる基準にもなる） */}
      <div
        ref={pullContainerRef}
        // `overflow-hidden`は引っ張ったぶんのはみ出しを切り抜くため（#2885。理由は
        // `issue-list.tsx`の同じ枠のコメントを参照）
        className={cn(
          "relative flex min-h-0 flex-1 overflow-hidden",
          isSplit ? "flex-row" : "flex-col",
        )}
      >
        <PullToRefreshIndicator pull={pull} />

        <div
          ref={pullScrollRef}
          className={cn(
            "max-md:overflow-x-hidden overflow-y-auto overscroll-contain",
            isSplit ? "shrink-0 border-r" : "flex-1",
          )}
          style={{
            width: isSplit ? listWidth.width : undefined,
            transform: pull.distance > 0 ? `translateY(${pull.distance}px)` : undefined,
            transition: pull.isDragging ? "none" : "transform 0.2s ease-out",
          }}
        >
          {error && <p className="px-4 py-3 text-sm text-destructive">{error}</p>}

          {!error && flow.repositories.length === 0 && (
            <p className="px-4 py-8 text-center text-sm text-muted-foreground">
              {isLoading ? "読み込み中..." : "表示できるリポジトリがありません。"}
            </p>
          )}

          {!error && flow.repositories.length > 0 && shownRepositories.length === 0 && !rowsLoaded && (
            <p className="px-4 py-8 text-center text-sm text-muted-foreground">読み込み中...</p>
          )}

          {!error && flow.repositories.length > 0 && shownRepositories.length === 0 && rowsLoaded && (
            <p className="px-4 py-8 text-center text-sm text-muted-foreground">
              ブランチ画面に並べるリポジトリがありません（{branchViewHiddenCount}件は設定で省略しています）。
              「表示リポジトリを編集」から表示するものを変えられます。
            </p>
          )}

          {shownRepositories.map((repository) => (
            <RepositorySection
              key={repository.repositoryFullName}
              repository={repository}
              branchesFailed={
                failedRepositories.includes(repository.repositoryFullName) ||
                (error !== null && !repository.branchesLoaded)
              }
              changesState={changesStateOf(repository)}
              mergedPullRequestsLoaded={releasesLoaded}
              rowLoaded={rowsLoaded}
              rowBranchesLoaded={fetchedAt !== null}
              isOpen={isRepositoryOpen(repository.repositoryFullName)}
              highlighted={repository.repositoryFullName === focusedRepositoryFullName}
              selectionMode={isSplit}
              detailHost={detailHost}
              onToggle={() => handleRowClick(repository.repositoryFullName)}
              onRefresh={onRefresh}
              onMerged={handleMerged}
            />
          ))}

          {/* 下端に浮くフッターの上端より上までスクロールで逃がす空白（#3722・#5990） */}
          {footerSpacing && <div className="h-(--mobile-nav-space) shrink-0" aria-hidden="true" />}
        </div>

        {/* 右ペイン（#2157）。中身は`RepositorySection`がここへ送り込む */}
        {isSplit && (
          <>
            <ResizeHandle onDragStart={listWidth.handleDragStart} className="block" />
            <div id={DETAIL_PANE_ID} className="flex min-w-0 flex-1 flex-col overflow-hidden">
              {selectedRepository ? (
                <>
                  <RepositoryDetailHeader
                    repository={selectedRepository}
                    changesState={changesStateOf(selectedRepository)}
                  />
                  <div ref={handleDetailHostRef} className="min-h-0 flex-1 overflow-y-auto" />
                </>
              ) : (
                <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
                  <GitBranch className="size-6 text-muted-foreground" aria-hidden="true" />
                  <p className="text-sm text-muted-foreground">
                    左の一覧からリポジトリを選ぶと、ここに流れを表示します。
                  </p>
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </div>
    </BranchFlowHistoryContext.Provider>
    </BranchFlowRefreshContext.Provider>
    </IosFixIssueDraftContext.Provider>
  );
}
