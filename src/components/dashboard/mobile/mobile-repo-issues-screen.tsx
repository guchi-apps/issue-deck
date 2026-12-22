"use client";

import { useMemo, useState } from "react";
import { CircleAlert, FolderGit2 } from "lucide-react";

import type { MobileIssueLocalFilters } from "@/components/dashboard/mobile/mobile-issue-filter-sheet";
import { MobileIssueListScreen } from "@/components/dashboard/mobile/mobile-issue-list-screen";
import { MobileReleaseSheet } from "@/components/dashboard/mobile/mobile-release-sheet";
import { useNow } from "@/hooks/use-now";
import { useShowReservedIssues } from "@/hooks/use-show-reserved-issues";
import { useReleaseStatus } from "@/hooks/use-release-status";
import type { IssueSort, IssueStateFilter } from "@/hooks/use-issue-filters";
import type { AutoRefreshIntervalMs } from "@/lib/auto-refresh";
import { getDeviceBuildRepository } from "@/lib/device-build-repos";
import { summarizeReleaseButtonStatus } from "@/lib/github/release-button-status";
import { buildIssueListScrollKey } from "@/lib/issue-list-scroll";
import {
  applyIssueFilters,
  computeLabelSummary,
  computeNavCountsForFilters,
  filterIssuesByView,
  getAssigneeOptions,
  sortIssues,
} from "@/lib/issue-stats";
import { computeIssuePrerequisiteReadiness } from "@/lib/manual-step-attention";
import { getRepoColor } from "@/lib/repo-color";
import { selectSnoozedIssueIds, type SnoozeMap, type SnoozeTarget } from "@/lib/snooze";
import { selectReservedIssueIdsToHide, type ScheduledRunQueuedMap } from "@/lib/nightly-run";
import { cn } from "@/lib/utils";
import type { Issue, NavViewId } from "@/types/issue";
import type { ConnectedRepository } from "@/types/repository";

/**
 * ヘッダーの常時ポーリングによるGitHub API消費を抑えるため、シート開閉に連動する
 * デフォルト間隔（30秒）より長い60秒に緩和する（#542）。
 */
const HEADER_IDLE_POLL_INTERVAL_MS = 60_000;

type MobileRepoIssuesScreenProps = {
  repository: ConnectedRepository;
  issues: Issue[];
  currentUserLogin: string | null;
  selectedIssueId: string | null;
  view: NavViewId;
  labels: string[];
  state: IssueStateFilter;
  assignee: string | null;
  sort: IssueSort;
  onChangeView: (view: NavViewId) => void;
  onChangeFilters: (filters: MobileIssueLocalFilters) => void;
  onSelectIssue: (issue: Issue) => void;
  onBack: () => void;
  /** 一覧を下へ引っ張ったときのIssueの取り直し（#1893） */
  onRefresh?: () => Promise<unknown> | void;
  /** 最終取得時刻（ISO8601）。`MobileIssueListScreen`へそのまま渡す（#1797） */
  fetchedAt?: string | null;
  /** 自動更新の間隔（#1797）。`MobileIssueListScreen`へそのまま渡す */
  autoRefreshIntervalMs?: AutoRefreshIntervalMs;
  /**
   * 「いまは実施しない」（#2398）の引き当て表と操作（#2456）。**リポジトリ別の一覧も
   * Issue一覧なので、他の一覧と同じように伏せる。** 渡さないとこの画面だけ保留中が
   * 並んだままになり、同じIssueが画面によって出たり出なかったりする。
   */
  snoozes?: SnoozeMap;
  onSnooze?: (target: SnoozeTarget, until: string | null) => void;
  onUnsnooze?: (target: SnoozeTarget) => void;
  /**
   * 予約実行に積まれているIssueの引き当て表（#2866）。`IssueList`へそのまま渡す
   */
  nightlyRunQueued?: ScheduledRunQueuedMap;
  /** 依存待ち中のIssueのid（#6254）。「未着手」から除いて「依存待ち」へ出す */
  dependencyWaitingIssueIds?: ReadonlySet<string>;
  /** 一覧からの一括予約（#3284）。積めたら予約実行の件数・印を取り直す。渡した画面だけ入口を出す */
  onNightlyRunQueued?: () => void;
  /** 一括予約の結果バーの「予約実行を見る」 */
  onOpenNightlyRun?: () => void;
};

export function MobileRepoIssuesScreen({
  repository,
  issues,
  currentUserLogin,
  selectedIssueId,
  view,
  labels,
  state,
  assignee,
  sort,
  onChangeView,
  onChangeFilters,
  onSelectIssue,
  onBack,
  onRefresh,
  fetchedAt,
  autoRefreshIntervalMs,
  snoozes,
  onSnooze,
  onUnsnooze,
  nightlyRunQueued,
  dependencyWaitingIssueIds,
  onNightlyRunQueued,
  onOpenNightlyRun,
}: MobileRepoIssuesScreenProps) {
  const [releaseSheetOpen, setReleaseSheetOpen] = useState(false);
  // Xcodeで実機へ反映するリポジトリ（aide-ios等。#3468）では、develop→mainのPRが
  // Macのスクリプトでしか作られず自動では進まない。「進行中」のポーリング・アニメーションを
  // 出さないよう、この判定をポーリング間隔とボタン表示の両方へ渡す（#3579）。
  const isDeviceBuild = getDeviceBuildRepository(repository.fullName) !== null;
  const {
    data: releaseStatus,
    isLoading: releaseStatusLoading,
    error: releaseStatusError,
    triggerRelease,
    isTriggering: isTriggeringRelease,
  } = useReleaseStatus(repository.fullName, true, HEADER_IDLE_POLL_INTERVAL_MS, isDeviceBuild);
  // 状況を取れていない間は、印の無いボタン（＝動きなし）と見分ける（#5774）
  const releaseUnknown = releaseStatus ? null : releaseStatusError ? "failed" : "loading";
  const releaseButtonLabel =
    releaseUnknown === "failed"
      ? "リリース（状況を取得できません）"
      : releaseUnknown === "loading"
        ? "リリース（状況を読み込み中）"
        : "リリース";
  const releaseButtonStatus = releaseStatus?.available
    ? summarizeReleaseButtonStatus(releaseStatus, isDeviceBuild)
    : "idle";

  const repoIssues = useMemo(
    () => issues.filter((issue) => issue.repositoryFullName === repository.fullName),
    [issues, repository.fullName],
  );

  // 一覧と件数の両方で使う絞り込み条件。片方だけ条件が欠けると、ビュー名の隣に出る件数と
  // 実際に並ぶ件数が食い違う（#1689）。
  const listFilters = useMemo(
    () => ({ q: "", repos: [] as string[], state, labels, assignee }),
    [state, labels, assignee],
  );

  // 未着手では予約実行に積まれたIssueを標準で伏せる（#3822。リポジトリ横断の一覧と同じ集合・同じ設定）
  const [showReservedIssues, setShowReservedIssues] = useShowReservedIssues();
  const reservedIssueIdsToHide = useMemo(
    () => selectReservedIssueIdsToHide(nightlyRunQueued, showReservedIssues),
    [nightlyRunQueued, showReservedIssues],
  );

  const displayedIssues = useMemo(() => {
    const byView = filterIssuesByView(
      repoIssues,
      view,
      currentUserLogin,
      undefined,
      dependencyWaitingIssueIds,
    );
    const scoped =
      view === "not-started" && reservedIssueIdsToHide
        ? byView.filter((issue) => !reservedIssueIdsToHide.has(issue.id))
        : byView;
    return sortIssues(applyIssueFilters(scoped, listFilters), sort, view);
  }, [
    repoIssues,
    view,
    currentUserLogin,
    listFilters,
    sort,
    reservedIssueIdsToHide,
    dependencyWaitingIssueIds,
  ]);

  // 保留中のIssue（#2398・#2456）。件数と一覧が同じ集合を読むよう、ここで1回だけ求める
  const now = useNow();
  const snoozedIssueIds = useMemo(
    () => (snoozes ? selectSnoozedIssueIds(repoIssues, snoozes, now) : undefined),
    [repoIssues, snoozes, now],
  );

  const labelSummary = useMemo(() => computeLabelSummary(repoIssues), [repoIssues]);
  const assigneeOptions = useMemo(() => getAssigneeOptions(repoIssues), [repoIssues]);
  // タブごとの該当Issue件数（#880）。全タブに件数バッジを表示するため、リポジトリで
  // 絞り込んだissuesを母集団に、一覧と同じ絞り込みを適用して求める（#1689）。
  // 母集団に絞り込み前の全Issueを渡すのは、手作業Issueが別リポジトリのIssue・PRを
  // 待っていることがあるため（#1763）。このリポジトリ分だけでは「状態不明＝実行できる」に倒れる
  // 保留中は件数からも引く（#2456）。一覧の側（`IssueList`）も同じ集合で伏せるので、
  // タブの数字と並んでいる行数は食い違わない
  const navCounts = useMemo(
    () =>
      computeNavCountsForFilters(
        repoIssues,
        listFilters,
        currentUserLogin,
        issues,
        undefined,
        snoozedIssueIds,
        reservedIssueIdsToHide,
        dependencyWaitingIssueIds,
      ),
    [
      repoIssues,
      listFilters,
      currentUserLogin,
      issues,
      snoozedIssueIds,
      reservedIssueIdsToHide,
      dependencyWaitingIssueIds,
    ],
  );

  // 手作業Issueの前提条件がそろっているか（#1763）。判定の母集団も全Issue
  const prerequisiteReadiness = useMemo(() => computeIssuePrerequisiteReadiness(issues), [issues]);
  const color = getRepoColor(repository.fullName);

  // Issue詳細へ遷移するとこの画面はアンマウントされるため、スクロール位置はリポジトリ・
  // 絞り込み条件ごとにsessionStorageへ退避しておき、戻ってきたときに復元する（#773）。
  const scrollKey = useMemo(
    () =>
      buildIssueListScrollKey([
        "mobile-repo",
        repository.fullName,
        view,
        state,
        labels.join(","),
        assignee,
        sort,
      ]),
    [repository.fullName, view, state, labels, assignee, sort],
  );

  return (
    <MobileIssueListScreen
      showReservedIssues={showReservedIssues}
      onChangeShowReservedIssues={setShowReservedIssues}
      reservedIssueCount={nightlyRunQueued?.size ?? 0}
      title={repository.name}
      meta={repository.private ? "Private" : "Public"}
      /* リポジトリ名を読める幅を空けるため、右側にはロケットと使用量メーターを置かない（#6446）。
         リリースシートは左のリポジトリアイコンから開き、状況の印もアイコンに付ける */
      icon={
        <button
          type="button"
          onClick={() => setReleaseSheetOpen(true)}
          // 見た目は36pxのまま、タップできる範囲だけ44pxへ広げる
          className={cn(
            "relative flex size-9 shrink-0 items-center justify-center rounded-md border before:absolute before:-inset-1",
            releaseButtonStatus === "progressing" && "border-sky-500",
            releaseButtonStatus === "action_required" && "border-amber-500",
            releaseButtonStatus === "error" && "border-red-500",
          )}
          style={{
            backgroundColor: `${color}20`,
            color,
            // 状況の色（クラス）を出すときは、リポジトリ色の枠線を外す
            borderColor: releaseButtonStatus === "idle" ? color : undefined,
          }}
          title={releaseButtonLabel}
          aria-label={releaseButtonLabel}
        >
          {releaseUnknown && (
            <span
              aria-hidden="true"
              className={cn(
                "absolute -right-1 -top-1 text-sm leading-none font-bold",
                releaseUnknown === "failed" ? "text-destructive" : "text-muted-foreground",
              )}
            >
              {releaseUnknown === "failed" ? "!" : "…"}
            </span>
          )}
          {releaseButtonStatus === "progressing" && (
            <svg
              aria-hidden="true"
              className="absolute inset-0 block size-full animate-[border-trace_1.4s_linear_infinite] text-sky-500"
              viewBox="0 0 100 100"
            >
              <rect
                x="2"
                y="2"
                width="96"
                height="96"
                rx="14"
                fill="none"
                stroke="currentColor"
                strokeWidth="6"
                strokeLinecap="round"
                pathLength="100"
                strokeDasharray="20 80"
              />
            </svg>
          )}
          {releaseButtonStatus === "action_required" && (
            <span className="absolute -right-1 -top-1 flex size-4 items-center justify-center rounded-full bg-amber-500 text-white">
              <CircleAlert className="size-2.5" />
            </span>
          )}
          <FolderGit2 className="size-4" />
        </button>
      }
      onBack={onBack}
      showUsageGauge={false}
      issues={displayedIssues}
      navCounts={navCounts}
      prerequisiteReadiness={prerequisiteReadiness}
      codeReviewFindingIssues={issues}
      selectedIssueId={selectedIssueId}
      view={view}
      filters={{ state, labels, assignee, sort }}
      labelOptions={labelSummary}
      assigneeOptions={assigneeOptions}
      onChangeView={onChangeView}
      onChangeFilters={onChangeFilters}
      onSelectIssue={onSelectIssue}
      scrollKey={scrollKey}
      onRefresh={onRefresh}
      fetchedAt={fetchedAt}
      autoRefreshIntervalMs={autoRefreshIntervalMs}
      /* 「いまは実施しない」（#2398・#2456）。他の一覧と同じ引き当て表・同じ操作 */
      snoozes={snoozes}
      onSnooze={onSnooze}
      onUnsnooze={onUnsnooze}
      nightlyRunQueued={nightlyRunQueued}
      onNightlyRunQueued={onNightlyRunQueued}
      onOpenNightlyRun={onOpenNightlyRun}
    >
      <MobileReleaseSheet
        open={releaseSheetOpen}
        onOpenChange={setReleaseSheetOpen}
        repository={repository}
        issues={issues}
        releaseStatus={releaseStatus}
        releaseStatusLoading={releaseStatusLoading}
        releaseStatusError={releaseStatusError}
        triggerRelease={triggerRelease}
        isTriggeringRelease={isTriggeringRelease}
      />
    </MobileIssueListScreen>
  );
}
