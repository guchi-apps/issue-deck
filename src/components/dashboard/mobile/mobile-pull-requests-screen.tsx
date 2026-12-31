"use client";

import { useState } from "react";
import type { TouchEvent } from "react";
import { ChevronLeft, ChevronUp } from "lucide-react";

import { ClaudeUsageGauge } from "@/components/dashboard/claude-usage-gauge";
import { MobileDispatchStatusButton } from "@/components/dashboard/mobile/mobile-dispatch-status-button";
import { MobileSettingsButton } from "@/components/dashboard/mobile/mobile-settings-button";
import { MobileNotificationButton } from "@/components/dashboard/mobile/mobile-notification-button";
import { MobileViewSheet } from "@/components/dashboard/mobile/mobile-view-sheet";
import { CountPlaceholder } from "@/components/dashboard/nav-count";
import { PullRequestList } from "@/components/dashboard/pull-request-list";
import { useDispatchState } from "@/hooks/use-dispatch-state";
import { useSwipeBack } from "@/hooks/use-swipe-back";
import { SWIPE_THRESHOLD_PX, useSwipeFilterView } from "@/hooks/use-swipe-filter-view";
import type { AutoRefreshIntervalMs } from "@/lib/auto-refresh";
import type { PullRequestNavCounts } from "@/lib/pull-request-list";
import {
  isPullRequestViewAttention,
  type MergePendingAttention,
} from "@/lib/merge-pending-attention";
import {
  getAdjacentPullRequestViewId,
  getPullRequestView,
  pullRequestViewIcons,
  pullRequestViews,
} from "@/lib/pull-request-views";
import { cn } from "@/lib/utils";
import type { PullRequestSummary, PullRequestViewId } from "@/types/pull-request";

type MobilePullRequestsScreenProps = {
  view: PullRequestViewId;
  /** ビューごとの件数（#1389）。nullのビュー（「全てのPR」）は件数を出さない */
  navCounts: PullRequestNavCounts;
  /**
   * 「マージ待ち」の内訳（#2334）。ビュー選択シートでオレンジの丸を点けるかどうかだけに使う
   * （行に出す数字は`navCounts`）。**nullは未取得。**
   */
  mergePendingAttention: MergePendingAttention | null;
  /**
   * この画面へ来た経路（#1436）。フッターのタブから開いた場合（"tab"）は戻る先が無いため
   * 戻るボタンを出さない。ホームの「Pull Request」からのドリルダウン（"home"）でのみ出す。
   */
  origin: "tab" | "home";
  pullRequests: PullRequestSummary[];
  failedRepositories: string[];
  fetchedAt: string | null;
  isLoading: boolean;
  /** 自動更新の間隔（#1767）。`PullRequestList`へそのまま渡す */
  autoRefreshIntervalMs: AutoRefreshIntervalMs;
  error: string | null;
  /**
   * 一覧を下へ引っ張ったときのPRの取り直し（#1947）。**完了を待てるものを渡す**——
   * 待てないと更新中の表示が最短時間で消え、取れたのかどうかが画面から分からない。
   */
  onRefresh: () => Promise<unknown> | void;
  onBack: () => void;
  /** 画面内で状態別ビューを切り替えたとき（#1436） */
  onChangeView: (view: PullRequestViewId) => void;
  /** PRを選んだとき。スマホでは同じ画面枠のままPR詳細へ切り替える（#1087） */
  onSelectPullRequest: (pullRequest: PullRequestSummary) => void;
  onMerged: (pullRequest: PullRequestSummary) => void;
};

/**
 * スマホのPR一覧画面（#1058）。PC版と同じ`PullRequestList`をそのまま使い、ヘッダー左の
 * 戻る導線と、下端のビュー切り替え行だけを差し込む（一覧の中身に画面幅固有の
 * 出し分けが無いため）。
 *
 * ビューの切り替えはIssue一覧（`mobile-issue-list-screen.tsx`）と同じ形に揃えている（#1691）。
 * 元はヘッダー下の横スクロールタブだったが、片手で持つと親指が届かず、押して開くシートは
 * 下から出るため視線と指が上下に往復していた。下端の行と左右スワイプなら親指の届く範囲で完結する。
 */
export function MobilePullRequestsScreen({
  view,
  navCounts,
  mergePendingAttention,
  origin,
  pullRequests,
  failedRepositories,
  fetchedAt,
  isLoading,
  autoRefreshIntervalMs,
  error,
  onRefresh,
  onBack,
  onChangeView,
  onSelectPullRequest,
  onMerged,
}: MobilePullRequestsScreenProps) {
  const [viewSheetOpen, setViewSheetOpen] = useState(false);

  // ヘッダーの実行状況（#1638）はこの画面で1回だけ取り、ボタンと引っ張り更新の両方へ配る
  // （取得口を増やさない＝`use-dispatch-state.ts`の取り決め。Issue一覧と同じ形）
  const dispatch = useDispatchState(true);

  // 一覧を下へ引っ張ったときの更新（#1947）。**待つのはPRの取り直しだけ。**
  // `dispatch.refresh`は取り直しの合図（`reloadKey`を進める同期関数）で完了を待てないが、
  // 更新中の表示は`MIN_REFRESHING_MS`（0.5秒）保たれるので、その間に反映される。
  async function handlePullToRefresh() {
    dispatch.refresh();
    await onRefresh();
  }

  // 戻るボタンを出す経路（ホームからのドリルダウン）でだけ、戻るスワイプも有効にする
  const backEnabled = origin === "home";
  const swipeBackHandlers = useSwipeBack(onBack);
  const swipeFilterHandlers = useSwipeFilterView((direction) => {
    const nextView = getAdjacentPullRequestViewId(view, direction);
    if (nextView) onChangeView(nextView);
  });

  // 一覧本体のドラッグ追従（swipeFilterHandlers.style）と足並みを揃え、下端のビュー行の
  // 表示もドラッグ量に応じて隣のビューへクロスフェードさせる（#924と同じ扱い）。
  const { dragX, isDragging } = swipeFilterHandlers;
  const dragProgress = Math.min(Math.abs(dragX) / SWIPE_THRESHOLD_PX, 1);
  const previewViewId =
    dragX !== 0 ? getAdjacentPullRequestViewId(view, dragX < 0 ? "next" : "prev") : null;
  const previewView = previewViewId ? getPullRequestView(previewViewId) : null;
  const viewOverlayTransition = isDragging ? "none" : "opacity 0.2s ease-out";

  const ViewIcon = pullRequestViewIcons[view];
  const PreviewViewIcon = previewView ? pullRequestViewIcons[previewView.id] : null;
  const count = navCounts[view];
  const previewCount = previewView ? navCounts[previewView.id] : null;

  // 戻るスワイプとビュー切り替えスワイプは同じ領域で発生するため、2フックのハンドラを
  // 1つのtouchイベントハンドラ群に統合して同じ要素に付与する
  // （別々にバインドすると、互いのドラッグ用スタイルが競合する）。
  function onTouchStart(e: TouchEvent<HTMLDivElement>) {
    if (backEnabled) swipeBackHandlers.onTouchStart(e);
    swipeFilterHandlers.onTouchStart(e);
  }
  function onTouchMove(e: TouchEvent<HTMLDivElement>) {
    if (backEnabled) swipeBackHandlers.onTouchMove(e);
    swipeFilterHandlers.onTouchMove(e);
  }
  function onTouchEnd() {
    if (backEnabled) swipeBackHandlers.onTouchEnd();
    swipeFilterHandlers.onTouchEnd();
  }
  function onTouchCancel() {
    if (backEnabled) swipeBackHandlers.onTouchCancel();
    swipeFilterHandlers.onTouchCancel();
  }

  return (
    <div
      className="relative flex h-full flex-col overflow-hidden"
      onTouchStart={onTouchStart}
      onTouchMove={onTouchMove}
      onTouchEnd={onTouchEnd}
      onTouchCancel={onTouchCancel}
      style={backEnabled ? swipeBackHandlers.style : undefined}
    >
      <PullRequestList
        view={view}
        pullRequests={pullRequests}
        failedRepositories={failedRepositories}
        fetchedAt={fetchedAt}
        isLoading={isLoading}
        autoRefreshIntervalMs={autoRefreshIntervalMs}
        error={error}
        onPullToRefresh={handlePullToRefresh}
        onSelectPullRequest={onSelectPullRequest}
        onMerged={onMerged}
        className="h-full"
        listStyle={swipeFilterHandlers.style}
        footerSpacing
        headerLeading={
          backEnabled ? (
            <button
              type="button"
              onClick={onBack}
              className="-ml-2 flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent"
              aria-label="戻る"
            >
              <ChevronLeft className="size-5" />
            </button>
          ) : undefined
        }
        headerActions={
          <>
            <ClaudeUsageGauge variant="mobile" />
            <MobileDispatchStatusButton dispatch={dispatch} />
            {/* 通知ベル（#1772）。実行状況の右隣で全画面そろえる */}
            <MobileNotificationButton />
            <MobileSettingsButton />
          </>
        }
        footer={
          /* ビューを切り替える行は画面の下端（フッタータブのすぐ上）に置き（#1691）、
             一覧の上へ浮かせる（#5990） */
          <div className="pointer-events-none absolute inset-x-3 bottom-(--mobile-nav-space) z-10 flex flex-col gap-1.5 *:pointer-events-auto">
            {/* いくつのビューの何番目にいるかを示す。左右スワイプで移動できることの合図も兼ねる */}
            <div className="glass-surface flex items-center justify-center gap-1 self-center rounded-full px-2 py-1" aria-hidden>
              {pullRequestViews.map((pullRequestView) => (
                <span
                  key={pullRequestView.id}
                  className={cn(
                    "h-1.5 rounded-full transition-all",
                    pullRequestView.id === view
                      ? "w-3.5 bg-primary/60"
                      : "w-1.5 bg-muted-foreground/30",
                  )}
                />
              ))}
            </div>

            <button
              type="button"
              onClick={() => setViewSheetOpen(true)}
              aria-haspopup="dialog"
              className="glass-surface relative flex h-11 w-full min-w-0 items-center gap-2 rounded-full px-3.5 text-sm text-primary"
            >
              {/* スワイプ中は、隣のビューの表示へドラッグ量に応じてクロスフェードする */}
              <span
                className="flex min-w-0 flex-1 items-center gap-2"
                style={{
                  opacity: previewView ? 1 - dragProgress : 1,
                  transition: viewOverlayTransition,
                }}
              >
                <ViewIcon className="size-4 shrink-0" />
                <span className="truncate font-medium">{getPullRequestView(view).label}</span>
                {typeof count === "string" && <CountPlaceholder state={count} />}
                {typeof count === "number" && <span className="shrink-0 text-xs text-primary/70">{count}</span>}
              </span>
              {previewView && PreviewViewIcon && (
                <span
                  aria-hidden
                  className="pointer-events-none absolute inset-y-0 right-9 left-3.5 flex items-center gap-2"
                  style={{ opacity: dragProgress, transition: viewOverlayTransition }}
                >
                  <PreviewViewIcon className="size-4 shrink-0" />
                  <span className="truncate font-medium">{previewView.label}</span>
                  {typeof previewCount === "string" && <CountPlaceholder state={previewCount} />}
                  {typeof previewCount === "number" && (
                    <span className="shrink-0 text-xs text-primary/70">{previewCount}</span>
                  )}
                </span>
              )}
              <ChevronUp className="size-4 shrink-0 text-primary/60" />
            </button>
          </div>
        }
      />

      <MobileViewSheet
        open={viewSheetOpen}
        onOpenChange={setViewSheetOpen}
        title="表示するPull Request"
        items={pullRequestViews.map((pullRequestView) => ({
          id: pullRequestView.id,
          label: pullRequestView.label,
          icon: pullRequestViewIcons[pullRequestView.id],
          count: navCounts[pullRequestView.id],
          // 「マージ待ち」のうち人が手を動かすまで進まないものが残っているときだけオレンジの
          // 丸にする（#2334）。判定はホーム・PCの左メニューと同じ`isPullRequestViewAttention`。
          // Issue側のシートが「ユーザーの確認待ち」を強調しているのと同じ扱い
          // （`mobile-issue-view-sheet.tsx`）
          highlighted: isPullRequestViewAttention(pullRequestView.id, mergePendingAttention),
        }))}
        selectedId={view}
        onSelect={onChangeView}
      />
    </div>
  );
}
