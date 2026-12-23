"use client";

import { useEffect, useState } from "react";
import {
  ArrowLeft,
  ChevronDown,
  FolderTree,
  LayoutDashboard,
  Loader2,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  RefreshCw,
  Search,
  SlidersHorizontal,
  TextSearch,
  X,
} from "lucide-react";

import { ClaudeUsageGauge } from "@/components/dashboard/claude-usage-gauge";
import { DispatchQueueButton } from "@/components/dashboard/dispatch-queue-button";
import { NotificationButton } from "@/components/dashboard/notification-button";
import { RemoteSessionPopover } from "@/components/dashboard/remote-session-popover";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { UserAvatar } from "@/components/dashboard/user-avatar";
import type { IssueFilters } from "@/hooks/use-issue-filters";
import type { NotificationTarget } from "@/lib/notifications";
import type { ConnectedRepository } from "@/types/repository";
import type { CurrentUser } from "@/types/user";

/** フィルターポップオーバー内の選択肢チップ（#944：ヘッダーが崩れないよう状態・担当者・
 * 並び順・表示切り替えを1つの「フィルター」ボタンにまとめた） */
function FilterChip({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <Button type="button" variant={active ? "default" : "outline"} size="xs" onClick={onClick}>
      {children}
    </Button>
  );
}

/**
 * 検索欄の「AIで探す」（#1788）の状態と操作。中身の管理は`issue-deck-shell`側にある
 * （AIが選んだIssueで一覧・件数を絞るのは、TopBarではなく一覧の絞り込みの仕事のため）。
 */
export type TopBarAiSearch = {
  /** AIに投げられる自由語があるか（`label:`等のトークンだけならボタンを出さない） */
  canRun: boolean;
  isSearching: boolean;
  /** `CLAUDE_CODE_OAUTH_TOKEN`が未設定でAPIが501を返した後（ボタン自体を出さない） */
  notConfigured: boolean;
  error: string | null;
  /** AI検索の結果で絞り込み中なら、その件数。通常検索中はnull */
  matchedCount: number | null;
  /** 候補が上限（`ISSUE_SEARCH_CANDIDATE_LIMIT`）を超えて切り捨てられた件数 */
  droppedCandidateCount: number;
  run: () => void;
  clear: () => void;
};

type TopBarProps = {
  currentUser: CurrentUser | null;
  filters: IssueFilters;
  setFilter: <K extends keyof IssueFilters>(key: K, value: IssueFilters[K]) => void;
  /** リポジトリごとのグルーピング表示（#849）のON/OFF */
  groupByRepo: boolean;
  onChangeGroupByRepo: (value: boolean) => void;
  /** 未着手ビューで予約実行中のIssueも表示するか（#3822）。未着手ビューのときだけスイッチを出す */
  showReservedIssues?: boolean;
  onChangeShowReservedIssues?: (value: boolean) => void;
  reservedIssueCount?: number;
  assigneeOptions: string[];
  onCreateIssue: () => void;
  /** リモートセッションのポップオーバー（#4991）で起動先に並べるリポジトリ */
  remoteSessionRepositories?: ConnectedRepository[];
  /** 通知ベルの項目を押したときの遷移 */
  onOpenNotificationTarget: (target: NotificationTarget) => void;
  /** 実行キューの行のタイトルを押したときの遷移（#1625）。通知ベルと同じくIssue詳細を開く */
  onOpenIssue: (issueId: string) => void;
  onOpenCheckUserView: () => void;
  onOpenFlow: () => void;
  isSidebarCollapsed: boolean;
  onToggleSidebar: () => void;
  onOpenSettings: () => void;
  /** アプリ内で巻き戻せる履歴があるか（#1771）。無ければ戻るボタンを押せない状態にする */
  canGoBack: boolean;
  /** 1つ前の画面へ戻る（#1771） */
  onBack: () => void;
  /** 検索欄の「AIで探す」（#1788） */
  aiSearch: TopBarAiSearch;
  /**
   * Issue・PRを今すぐ取り直す（#5618）。iPad横向きはPC用レイアウトになり、スマホの
   * 「引っ張って更新」も使えないため、別アプリで作ったIssueを手動で取り込む入口として置く。
   * 渡さない場合はボタンを出さない。
   */
  onRefresh?: () => Promise<unknown> | void;
};

export function TopBar({
  currentUser,
  filters,
  setFilter,
  groupByRepo,
  onChangeGroupByRepo,
  showReservedIssues = false,
  onChangeShowReservedIssues,
  reservedIssueCount = 0,
  assigneeOptions,
  onCreateIssue,
  remoteSessionRepositories = [],
  onOpenNotificationTarget,
  onOpenIssue,
  onOpenCheckUserView,
  onOpenFlow,
  isSidebarCollapsed,
  onToggleSidebar,
  onOpenSettings,
  canGoBack,
  onBack,
  aiSearch,
  onRefresh,
}: TopBarProps) {
  const [isRefreshing, setIsRefreshing] = useState(false);
  const handleRefresh = async () => {
    if (!onRefresh || isRefreshing) return;
    setIsRefreshing(true);
    try {
      await onRefresh();
    } finally {
      setIsRefreshing(false);
    }
  };

  // 検索欄はURL（filters.q）に直接バインドすると、1文字入力するたびにrouter.replaceによる
  // ナビゲーションが走り入力が遅く感じられる（#1024）。入力自体はローカルstateで即時反映し、
  // URLへの反映（＝一覧の絞り込み）はデバウンスして行う。
  const [searchInput, setSearchInput] = useState(filters.q);
  // ブラウザバック等、入力以外の経路でfilters.qが変わった場合はローカルstateを
  // 追随させる（レンダー中に比較・更新することでeffectでの同期に伴うカスケード再レンダーを避ける）。
  const [syncedFiltersQ, setSyncedFiltersQ] = useState(filters.q);
  if (filters.q !== syncedFiltersQ) {
    setSyncedFiltersQ(filters.q);
    setSearchInput(filters.q);
  }

  useEffect(() => {
    if (searchInput === filters.q) return;
    const timer = setTimeout(() => {
      setFilter("q", searchInput);
    }, 300);
    return () => clearTimeout(timer);
  }, [searchInput, filters.q, setFilter]);

  function handleClearSearch() {
    setSearchInput("");
    setFilter("q", "");
    aiSearch.clear();
  }

  const isAiSearchActive = aiSearch.matchedCount !== null;

  const stateLabel =
    filters.state === "open"
      ? "状態: Open"
      : filters.state === "closed"
        ? "状態: Closed"
        : "状態: すべて";
  const assigneeLabel = filters.assignee
    ? filters.assignee === "unassigned"
      ? "担当者: 未設定"
      : `担当者: ${filters.assignee}`
    : "担当者";
  const isCheckUserView = filters.view === "check-user";
  const sortLabel = isCheckUserView
    ? "並び順: 確認が古い順"
    : filters.sort === "created"
      ? "並び順: 作成日"
      : "並び順: 更新日";

  return (
    <header className="hidden items-center gap-3 border-b px-4 py-2 md:flex">
      <Button
        variant="ghost"
        size="icon"
        className="size-8 shrink-0"
        onClick={onToggleSidebar}
        title={isSidebarCollapsed ? "サイドバーを表示" : "サイドバーを非表示"}
      >
        {isSidebarCollapsed ? (
          <PanelLeftOpen className="size-4" />
        ) : (
          <PanelLeftClose className="size-4" />
        )}
      </Button>

      {/* 1つ前の画面へ戻る（#1771）。**パソコンでアプリとして起動（PWA）するとブラウザの
          ツールバーごと戻る矢印が消え、戻る操作の手段が画面上に無くなる。** ブラウザの戻る矢印が
          あった位置とほぼ同じ、ウィンドウ左上へ置く。
          戻り先の判断は`useHistoryNavigation`の`goBackOrFallback`に集約してあり（#1396）、
          スマホのヘッダーの戻る・右スワイプと同じものを呼んでいる。
          **巻き戻せないときも隠さず、押せない状態で残す。** 消すとヘッダーの並びが左右にずれ、
          隣の「サイドバーを表示／非表示」を押そうとして位置が変わる。 */}
      <Button
        variant="ghost"
        size="icon"
        className="size-8 shrink-0"
        onClick={onBack}
        disabled={!canGoBack}
        title="戻る"
        aria-label="戻る"
      >
        <ArrowLeft className="size-4" />
      </Button>

      {/* ヘッダーが狭いときに「Issue」「Deck」の2行へ折り返されないようにする（#1373） */}
      <div className="flex shrink-0 items-center gap-2 pr-4 text-sm font-semibold whitespace-nowrap">
        <LayoutDashboard className="size-5 text-primary" />
        Issue Deck
      </div>

      <div className="relative w-72 shrink-0">
        <Search className="absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
        <Input
          placeholder="Issueを検索..."
          title='検索式が使えます（例: label:bug -label:wontfix is:open assignee:octocat）。トークン以外の文字列はタイトル・本文の部分一致になります。'
          className="pr-8 pl-8"
          value={searchInput}
          onChange={(e) => setSearchInput(e.target.value)}
        />
        {/* 入力を消す導線（#1788）。1文字ずつ消す以外に戻す方法が無かった。
            **デバウンスを待たずURLへも即時に反映する**——300ms待つと、押した直後に
            絞り込まれたままの一覧が残り、消えたように見えないため */}
        {searchInput !== "" && (
          <button
            type="button"
            className="absolute top-1/2 right-1.5 -translate-y-1/2 rounded-sm p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
            onClick={handleClearSearch}
            title="検索をクリア"
            aria-label="検索をクリア"
          >
            <X className="size-4" />
          </button>
        )}
      </div>

      {/* AIあいまい検索（#1788）。文字列一致で0件になったときの逃げ道なので、検索欄のすぐ隣に置く。
          **押したときだけClaudeを呼ぶ**（プラン枠を消費するため、入力のたびやEnterでは実行しない）。
          トークンだけの検索式のときと、トークン未設定でAPIが501を返した後は出さない */}
      {!aiSearch.notConfigured && (aiSearch.canRun || isAiSearchActive) && (
        <div className="flex shrink-0 items-center gap-2">
          <Button
            type="button"
            variant={isAiSearchActive ? "default" : "outline"}
            size="sm"
            className="text-xs"
            onClick={isAiSearchActive ? aiSearch.clear : aiSearch.run}
            disabled={aiSearch.isSearching}
            title={
              isAiSearchActive
                ? "AI検索を解除して通常の検索へ戻します"
                : "入力の意味に近いIssueをAIが選びます（Claudeのプラン枠を使うため、押したときだけ実行されます）"
            }
          >
            {aiSearch.isSearching ? (
              <Loader2 className="size-3 animate-spin" />
            ) : (
              <TextSearch className="size-3" />
            )}
            {isAiSearchActive ? "AI検索を解除" : "AIで探す"}
          </Button>
          {aiSearch.error ? (
            <span className="max-w-48 truncate text-xs text-destructive" title={aiSearch.error}>
              {aiSearch.error}
            </span>
          ) : isAiSearchActive ? (
            <span
              className="text-xs whitespace-nowrap text-muted-foreground"
              title={
                aiSearch.droppedCandidateCount > 0
                  ? `候補が多いため、新しい順に上位のみを対象にしました（対象外: ${aiSearch.droppedCandidateCount}件）`
                  : undefined
              }
            >
              AI検索: {aiSearch.matchedCount}件
              {aiSearch.droppedCandidateCount > 0 && `（${aiSearch.droppedCandidateCount}件は対象外）`}
            </span>
          ) : null}
        </div>
      )}

      <div className="flex flex-1 items-center gap-2">
        <Popover>
          <PopoverTrigger asChild>
            <Button variant="outline" size="sm" className="text-xs">
              <SlidersHorizontal className="size-3" />
              フィルター
              <ChevronDown className="size-3" />
            </Button>
          </PopoverTrigger>
          <PopoverContent align="start" className="space-y-4">
            <section>
              <h3 className="mb-1.5 text-xs font-semibold text-muted-foreground">{stateLabel}</h3>
              <div className="flex flex-wrap gap-1.5">
                <FilterChip active={filters.state === "all"} onClick={() => setFilter("state", "all")}>
                  すべて
                </FilterChip>
                <FilterChip active={filters.state === "open"} onClick={() => setFilter("state", "open")}>
                  Open
                </FilterChip>
                <FilterChip active={filters.state === "closed"} onClick={() => setFilter("state", "closed")}>
                  Closed
                </FilterChip>
              </div>
            </section>

            <section>
              <h3 className="mb-1.5 text-xs font-semibold text-muted-foreground">{assigneeLabel}</h3>
              <div className="flex flex-wrap gap-1.5">
                <FilterChip active={filters.assignee === null} onClick={() => setFilter("assignee", null)}>
                  すべて
                </FilterChip>
                <FilterChip
                  active={filters.assignee === "unassigned"}
                  onClick={() => setFilter("assignee", "unassigned")}
                >
                  未設定
                </FilterChip>
                {assigneeOptions.map((login) => (
                  <FilterChip
                    key={login}
                    active={filters.assignee === login}
                    onClick={() => setFilter("assignee", login)}
                  >
                    {login}
                  </FilterChip>
                ))}
              </div>
            </section>

            <section>
              <h3 className="mb-1.5 text-xs font-semibold text-muted-foreground">{sortLabel}</h3>
              {isCheckUserView ? (
                <p className="text-xs text-muted-foreground">
                  確認待ちビューでは確認が古い順に固定されます
                </p>
              ) : (
                <div className="flex flex-wrap gap-1.5">
                  <FilterChip active={filters.sort === "updated"} onClick={() => setFilter("sort", "updated")}>
                    更新日
                  </FilterChip>
                  <FilterChip active={filters.sort === "created"} onClick={() => setFilter("sort", "created")}>
                    作成日
                  </FilterChip>
                </div>
              )}
            </section>

            <section>
              <h3 className="mb-1.5 text-xs font-semibold text-muted-foreground">表示</h3>
              <div className="flex flex-wrap gap-1.5">
                <FilterChip active={groupByRepo} onClick={() => onChangeGroupByRepo(!groupByRepo)}>
                  <FolderTree className="size-3" />
                  リポジトリ別
                </FilterChip>
                {filters.view === "not-started" && onChangeShowReservedIssues && (
                  <FilterChip
                    active={showReservedIssues}
                    onClick={() => onChangeShowReservedIssues(!showReservedIssues)}
                  >
                    予約実行中も表示（{reservedIssueCount}件）
                  </FilterChip>
                )}
              </div>
            </section>
          </PopoverContent>
        </Popover>
      </div>

      <Button size="sm" className="text-xs" onClick={onCreateIssue}>
        <Plus />
        新規
      </Button>

      {/* 今すぐ更新（#5618）。iPadのタップしやすさのため36pxを確保する */}
      {onRefresh && (
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-9"
          aria-label="Issue・PRを今すぐ更新"
          title="Issue・PRを今すぐ更新"
          disabled={isRefreshing}
          onClick={() => void handleRefresh()}
        >
          <RefreshCw className={isRefreshing ? "animate-spin" : undefined} />
        </Button>
      )}

      <ClaudeUsageGauge variant="pc" />
      {/* DeskMiniで順に流すようにしたため、キュー全体を見る場所が要る（#1266） */}
      <DispatchQueueButton onOpenIssue={onOpenIssue} />

      {/* 起動中のリモートセッションを開く・新しく起動する（#4991） */}
      <RemoteSessionPopover repositories={remoteSessionRepositories} />

      {/* リリース専用のロケットボタンを置き換え、ユーザーの操作が必要なものをリポジトリ横断で
          1か所に集める（#1614）。リリースの起動・マージは「ブランチ」画面が持つ。
          材料は`NotificationProvider`から読むためここでは渡さない（#1772） */}
      <NotificationButton
        onOpenTarget={onOpenNotificationTarget}
        onOpenCheckUserView={onOpenCheckUserView}
        onOpenFlow={onOpenFlow}
      />

      <button
        type="button"
        className="flex items-center gap-1 rounded-md p-1 hover:bg-accent"
        onClick={onOpenSettings}
        title="設定"
      >
        <UserAvatar
          login={currentUser?.login ?? "?"}
          image={currentUser?.image}
          className="size-7"
        />
        <ChevronDown className="size-3 text-muted-foreground" />
      </button>
    </header>
  );
}
