"use client";

import {
  Check,
  ChevronRight,
  CircleAlert,
  CirclePlus,
  ExternalLink,
  Loader2,
  Minus,
  MoreHorizontal,
  RefreshCw,
  Settings2,
  Smartphone,
  Square,
} from "lucide-react";
import { createContext, useContext, useMemo, useState } from "react";

import { PostReleaseChecklistPanel } from "@/components/dashboard/post-release-checklist-panel";
import type { PostReleaseChecklistActions } from "@/hooks/use-post-release-checklists";
import type { PostReleaseChecklistSummary } from "@/lib/publish-flow/post-release-check";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { InfoHint } from "@/components/ui/info-hint";
import { Skeleton } from "@/components/ui/skeleton";
import { formatDateTime } from "@/lib/format-date-time";
import { formatRelativeDate } from "@/lib/format-relative-date";
import type { ReleaseHistoryItem } from "@/lib/github/release-api";
import {
  buildReleaseCheckIndex,
  buildReleaseCheckLineIndex,
  countUncheckedReleases,
  resolveReleaseCheckLineState,
  resolveReleaseCheckStatus,
  selectUncheckedReleases,
  type ReleaseCheckLineIndex,
  type ReleaseCheckLineRecord,
  type ReleaseLineCheckState,
  type ReleaseLineToggleHandler,
  type ReleaseLineToggleTarget,
  type ReleaseCheckRecord,
  type ReleaseCheckStatus,
  type ReleaseCheckTargetSummary,
} from "@/lib/release-check";
import {
  extractReleaseHighlights,
  groupReleaseHistoryByJstDate,
  resolveReleasePullRequestId,
  type ReleaseHighlightLine,
} from "@/lib/release-history";
import { buildReleaseLineFixIssueDraft } from "@/lib/release-fix-issue";
import {
  carriedNoteLineKey,
  type CarriedRelease,
  type ReleaseNotesSnapshot,
  type UnreleasedDeployState,
} from "@/lib/release-recovery";
import type { ReleaseHistoryFreshness } from "@/lib/release-history-cache";
import { getRepoColor } from "@/lib/repo-color";
import { cn } from "@/lib/utils";
import { getWebviewIosRepository } from "@/lib/webview-ios-repos";

/**
 * 前回の取得結果だけを出している間（#5230）、確認のチェック・ボタンを押させない。
 * カードの部品は入れ子が深いので、propsで配らず文脈で渡す
 */
const ChecksLockedContext = createContext(false);

/** 行の「⋯」の「修正のIssueを作成する」（#6388）。行の部品は深いので文脈で渡す。渡さなければ項目を出さない */
const CreateFixIssueContext = createContext<CreateFixIssueHandler | undefined>(undefined);

export type CreateFixIssueHandler = (draft: ReturnType<typeof buildReleaseLineFixIssueDraft>) => void;

/** 対象リポジトリの選択欄に出す1件 */
export type ReleaseCheckRepositoryOption = {
  id: string;
  name: string;
  fullName: string;
};

/**
 * スマホで上部のボタンの押せる範囲を、見た目より上下に広げて約44pxにする（#6260）。
 * 見た目の高さは公開画面のボタンと同じ32px。`md`以上は共通ボタンの寸法のまま
 */
const HEADER_BUTTON_HIT_AREA = "relative after:absolute after:inset-x-0 after:-inset-y-[7px] md:after:hidden";

/**
 * 「リリース履歴」画面（#2726）。全リポジトリのGitHub Releaseを公開日時の新しい順に
 * 1本のタイムラインへ束ね、日付ごとにグルーピングして表示する。
 *
 * **PCとスマホで同じ部品を使う。** 画面名の見出しと説明文は持たない（#5994）。
 *
 * `entries`は呼び出し側（`issue-deck-shell.tsx`）で非表示リポジトリぶんを除いた後のものを渡す
 * （`selectVisibleReleaseHistory`。#2279の「Issueとリリース状況はクライアント側で除く」と同じ方針）。
 *
 * #2930で、リリースごとに「本番での動作確認が済んだか」のフラグを持つようになった。
 * **状態そのものは受け取らず、材料（対象リポジトリと確認済みの記録）から
 * `lib/release-check.ts`の純粋関数で畳む**——切り替えた直後の楽観的更新が同じ判定を通る。
 */
export function ReleaseHistoryPanel({
  entries,
  isLoading,
  error,
  iosStatusLoading = false,
  iosStatusError = null,
  freshness = "fresh",
  fetchedAt = null,
  onRefresh,
  checkTargets,
  checkRecords,
  checkLineRecords,
  checkRepositoryOptions,
  onToggleChecked,
  onToggleCheckedLine,
  onToggleCheckTarget,
  onOpenPullRequest,
  onCreateFixIssue,
  postReleaseChecklistByKey,
  postReleaseChecklistActions,
  className,
}: {
  entries: ReleaseHistoryItem[] | null;
  isLoading: boolean;
  error: string | null;
  /** iOS配布の状況を取得中か。一覧より遅れて届く間、対象のカードに「確認中」を出す（#5214） */
  iosStatusLoading?: boolean;
  /** iOS配布の状況を取れなかったときの案内（#5214） */
  iosStatusError?: string | null;
  /**
   * 一覧の鮮度（#5230）。`stale`の間は前回の取得結果を出しているだけなので、確認のチェックを押させない。
   * 省略時は`fresh`（従来どおり）
   */
  freshness?: ReleaseHistoryFreshness;
  /** 出している一覧を取得した時刻（ISO文字列） */
  fetchedAt?: string | null;
  onRefresh: () => void;
  /** 動作確認の対象に選んだリポジトリ（#2930） */
  checkTargets: ReleaseCheckTargetSummary[];
  /** 確認済みの記録（#2930） */
  checkRecords: ReleaseCheckRecord[];
  /** 箇条書き行ごとの確認記録（#2982） */
  checkLineRecords: ReleaseCheckLineRecord[];
  /** 対象リポジトリの選択欄に出す候補 */
  checkRepositoryOptions: ReleaseCheckRepositoryOption[];
  onToggleChecked: (
    target: { repoFullName: string; tagName: string },
    checked: boolean,
  ) => void;
  /** 箇条書き1行の確認チェックを切り替える（#2982） */
  onToggleCheckedLine: ReleaseLineToggleHandler;
  onToggleCheckTarget: (
    repository: { id: string; fullName: string },
    targeted: boolean,
  ) => void;
  /**
   * 箇条書きのPRタイトルを押したときに、そのPR詳細を開く（#3128）。引数はPR id
   * （`<owner>/<repo>#<番号>`）。渡さなければタイトルは押せないテキストのまま。
   */
  onOpenPullRequest?: (pullRequestId: string) => void;
  /** 行の下書きで起票画面を開く（#6388）。ここでは起票しない */
  onCreateFixIssue?: CreateFixIssueHandler;
  /** リリース単位の公開後確認チェックリスト（#6815） */
  postReleaseChecklistByKey?: ReadonlyMap<string, PostReleaseChecklistSummary>;
  postReleaseChecklistActions?: PostReleaseChecklistActions;
  className?: string;
}) {
  // 初期表示は未確認のリリースだけ（#3170）。確認済み・対象外も見たいときだけボタンで全件へ切り替える。
  // 画面を開くたびに初期値へ戻す（永続化しない）。
  const [showAll, setShowAll] = useState(false);

  const checkIndex = useMemo(
    () => buildReleaseCheckIndex(checkTargets, checkRecords),
    [checkTargets, checkRecords],
  );

  const checkLineIndex = useMemo(
    () => buildReleaseCheckLineIndex(checkLineRecords),
    [checkLineRecords],
  );

  const uncheckedCount = useMemo(
    () => countUncheckedReleases(entries ?? [], checkIndex),
    [entries, checkIndex],
  );

  // 絞り込みは表示の直前に掛ける。件数（`uncheckedCount`）は絞り込みの前の母集団から数えるので、
  // 「確認済みも表示」に切り替えても数字が動かない。
  const visibleEntries = useMemo(() => {
    if (!entries) return null;
    return showAll ? entries : selectUncheckedReleases(entries, checkIndex);
  }, [entries, showAll, checkIndex]);

  const groups = useMemo(
    () => groupReleaseHistoryByJstDate(visibleEntries ?? []),
    [visibleEntries],
  );

  const targetedFullNames = useMemo(
    () => new Set(checkTargets.map((target) => target.repoFullName)),
    [checkTargets],
  );

  // 失敗版のカードは動作確認の対象外で、未確認だけの表示には出ない。相手のカードへ移るときは
  // 全件表示へ切り替えてから、描き直しを待ってスクロールする（#4003）。
  function jumpToRelease(target: { repoFullName: string; tagName: string }) {
    setShowAll(true);
    window.setTimeout(() => {
      document
        .getElementById(releaseCardId(target.repoFullName, target.tagName))
        ?.scrollIntoView({ behavior: "smooth", block: "start" });
    }, 50);
  }

  return (
    <div className={cn("flex flex-col gap-3", className)}>
      <header className="flex flex-wrap items-center gap-2">
        {uncheckedCount > 0 && (
          <span className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md border border-amber-500/50 bg-amber-50 px-2 text-sm font-semibold md:h-7 md:text-[11px] text-amber-700 dark:bg-amber-950/40 dark:text-amber-300">
            <CircleAlert className="size-3" aria-hidden />
            未確認 {uncheckedCount}件
          </span>
        )}

        <Button
          variant={showAll ? "secondary" : "outline"}
          size="sm"
          className={cn("h-8 shrink-0", HEADER_BUTTON_HIT_AREA)}
          aria-pressed={showAll}
          onClick={() => setShowAll((prev) => !prev)}
        >
          {showAll && <Check className="size-3" aria-hidden />}
          確認済みも表示
        </Button>

        <CheckTargetPicker
          options={checkRepositoryOptions}
          targetedFullNames={targetedFullNames}
          onToggle={onToggleCheckTarget}
        />

        <Button
          variant="outline"
          size="icon"
          className={cn("size-8 shrink-0", HEADER_BUTTON_HIT_AREA)}
          onClick={onRefresh}
          title="再読み込み"
        >
          {isLoading ? (
            <Loader2 className="size-3.5 animate-spin" />
          ) : (
            <RefreshCw className="size-3.5" />
          )}
          <span className="sr-only">再読み込み</span>
        </Button>
      </header>

      <StatusLine
        error={error}
        iosStatusError={iosStatusError}
        freshness={freshness}
        fetchedAt={fetchedAt}
        isLoading={isLoading}
        hasEntries={entries !== null}
      />

      {isLoading && !entries && (
        <div className="flex flex-col gap-2">
          <Skeleton className="h-20 w-full" />
          <Skeleton className="h-20 w-full" />
          <Skeleton className="h-20 w-full" />
        </div>
      )}

      {entries && entries.length === 0 && (
        <p className="rounded-md border border-dashed p-4 text-sm text-muted-foreground">
          リリースがまだありません。
        </p>
      )}

      {/* 絞り込んだ結果が空になるのと、そもそもリリースが無いのとは別の案内にする */}
      {entries && entries.length > 0 && !showAll && groups.length === 0 && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-md border border-dashed p-4 text-sm text-muted-foreground">
          <span>未確認のリリースはありません。</span>
          <button
            type="button"
            onClick={() => setShowAll(true)}
            className="text-xs font-semibold text-foreground underline underline-offset-2"
          >
            確認済みも表示
          </button>
        </div>
      )}

      {groups.length > 0 && (
        <ChecksLockedContext.Provider value={freshness === "stale"}>
        <CreateFixIssueContext.Provider value={onCreateFixIssue}>
        <div className="flex flex-col gap-5">
          {groups.map((group) => (
            <section key={group.dateKey}>
              <h3 className="mb-2 flex items-baseline gap-2 pl-0.5 text-xs font-bold">
                {group.month}月{group.day}日
                <span className="text-[11px] font-normal text-muted-foreground">
                  {group.weekdayLabel}
                </span>
              </h3>
              <ol className="relative flex flex-col gap-3 border-l pl-4">
                {group.entries.map((entry) => (
                  <ReleaseHistoryCard
                    key={`${entry.repoFullName}-${entry.tagName}`}
                    entry={entry}
                    status={resolveReleaseCheckStatus(entry, checkIndex)}
                    iosStatusLoading={iosStatusLoading}
                    /*
                      「対象外」の印は、**対象を1つでも選んでいて、かつそのリポジトリ自体を
                      選んでいないとき**にだけ出す。既定はどれも対象外なので、無条件に出すと
                      最初は全カードがこの印で埋まる。逆に対象を選んだ後は、印が無いカードと
                      あるカードの違いが「選んでいないリポジトリだから」だと読み取れる。
                      対象リポジトリの古いリリース（加えた時点より前）には出さない——
                      1リポジトリにつき最大20件あり、印だけが並ぶことになるため。
                    */
                    outOfScopeReason={
                      targetedFullNames.size > 0 && !targetedFullNames.has(entry.repoFullName)
                        ? "not_targeted"
                        : null
                    }
                    onToggleChecked={onToggleChecked}
                    checkLineIndex={checkLineIndex}
                    onToggleCheckedLine={onToggleCheckedLine}
                    onOpenPullRequest={onOpenPullRequest}
                    onJumpToRelease={jumpToRelease}
                    postReleaseChecklist={postReleaseChecklistByKey?.get(`${entry.repoFullName}#${entry.tagName}`) ?? null}
                    postReleaseChecklistActions={postReleaseChecklistActions}
                  />
                ))}
              </ol>
            </section>
          ))}
        </div>
        </CreateFixIssueContext.Provider>
        </ChecksLockedContext.Provider>
      )}
    </div>
  );
}

/**
 * 一覧の鮮度（#5230）と取得・保存の失敗を出す1行。**高さは常に固定**で、何も出すものが無くても
 * 場所を残す（#5994）。取得は一覧より後に終わるので、後から行が増減すると下のチェックやボタンが
 * ずれて押し間違える。長い失敗の理由は省略し、「詳細」で全文を出す。
 */
function StatusLine({
  error,
  iosStatusError,
  freshness,
  fetchedAt,
  isLoading,
  hasEntries,
}: {
  error: string | null;
  iosStatusError: string | null;
  freshness: ReleaseHistoryFreshness;
  fetchedAt: string | null;
  isLoading: boolean;
  hasEntries: boolean;
}) {
  return (
    <div className="flex h-6 shrink-0 items-center text-[11px]" data-testid="release-history-status-line">
      {error || iosStatusError ? (
        <StatusError messages={[error, iosStatusError].filter((message) => message !== null)} />
      ) : (
        <FreshnessText
          freshness={freshness}
          fetchedAt={fetchedAt}
          isLoading={isLoading}
          hasEntries={hasEntries}
        />
      )}
    </div>
  );
}

function StatusError({ messages }: { messages: string[] }) {
  return (
    <div className="flex min-w-0 flex-1 items-center gap-2 text-destructive" role="alert">
      <CircleAlert className="size-3 shrink-0" aria-hidden />
      <span className="min-w-0 truncate">{messages[0]}</span>
      <Popover>
        <PopoverTrigger asChild>
          <button type="button" className="h-6 shrink-0 font-semibold underline underline-offset-2">
            詳細
          </button>
        </PopoverTrigger>
        <PopoverContent align="end" className="flex max-h-72 w-72 flex-col gap-2 overflow-y-auto p-3">
          {messages.map((message) => (
            <p key={message} className="text-xs leading-relaxed break-words">
              {message}
            </p>
          ))}
        </PopoverContent>
      </Popover>
    </div>
  );
}

/** 前回の取得結果を出している間と、確認対象以外がまだ届いていない間だけ色を付けて目立たせる（#5230） */
function FreshnessText({
  freshness,
  fetchedAt,
  isLoading,
  hasEntries,
}: {
  freshness: ReleaseHistoryFreshness;
  fetchedAt: string | null;
  isLoading: boolean;
  hasEntries: boolean;
}) {
  const when = fetchedAt ? formatDateTime(fetchedAt) : null;

  if (!hasEntries) {
    return isLoading ? <p className="text-muted-foreground">取得中…</p> : null;
  }

  if (freshness === "fresh") {
    if (!when) return null;
    return (
      <p className="truncate text-muted-foreground">
        {isLoading ? `更新中…（前回 ${when} 取得）` : `最新（${when} 取得）`}
      </p>
    );
  }

  const previous = when ? `前回取得 ${when}` : "前回取得の内容";
  const message =
    freshness === "partial"
      ? `確認対象のリポジトリは最新です。${isLoading ? "他を取得中" : "他は取得失敗"}`
      : `${previous}。${isLoading ? "取得中はチェック不可" : "最新を取得できませんでした"}`;

  return (
    <p
      className="flex h-6 min-w-0 flex-1 items-center gap-1.5 rounded-md bg-sky-50 px-2 text-sky-800 dark:bg-sky-950/40 dark:text-sky-300"
      role="status"
    >
      {isLoading && <Loader2 className="size-3 shrink-0 animate-spin" aria-hidden />}
      <span className="truncate" title={message}>
        {message}
      </span>
    </p>
  );
}

/**
 * 動作確認の対象リポジトリを選ぶ（#2930）。
 *
 * **既定はどれも対象外。** この画面は全リポジトリ×最大20件のリリースを並べるため、
 * 無条件に未確認を立てると初回に数百件立つ（`lib/release-check.ts`のコメントを参照）。
 */
function CheckTargetPicker({
  options,
  targetedFullNames,
  onToggle,
}: {
  options: ReleaseCheckRepositoryOption[];
  targetedFullNames: Set<string>;
  onToggle: (repository: { id: string; fullName: string }, targeted: boolean) => void;
}) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          variant="outline"
          size="icon"
          className={cn("size-8 shrink-0", HEADER_BUTTON_HIT_AREA)}
          title="確認の対象リポジトリ"
        >
          <Settings2 className="size-3.5" />
          <span className="sr-only">確認の対象リポジトリ</span>
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-72 p-2">
        <h3 className="px-1 text-xs font-bold">確認の対象リポジトリ</h3>
        <p className="mt-1 px-1 text-[10.5px] leading-relaxed text-muted-foreground">
          選んだリポジトリは、<b className="font-semibold">これから公開されるリリース</b>
          に「未確認」が付きます。過去のリリースには付きません。
        </p>

        {options.length === 0 ? (
          <p className="mt-2 px-1 py-2 text-[11px] text-muted-foreground">
            選べるリポジトリがありません。
          </p>
        ) : (
          <ul className="mt-2 flex max-h-72 flex-col gap-px overflow-y-auto">
            {options.map((option) => {
              const targeted = targetedFullNames.has(option.fullName);
              return (
                <li key={option.id}>
                  {/*
                    `repository-visibility-section.tsx`と同じ形。`Checkbox`（Radix）の実体は
                    `button`で`label`のhtmlForが届かないため、行のクリックで切り替え、
                    チェックボックス自身のクリックはそこで止めて二重に切り替わらないようにする。
                  */}
                  <div
                    onClick={() => onToggle(option, !targeted)}
                    className="flex cursor-pointer items-center gap-2 rounded-md px-1.5 py-1.5 hover:bg-accent"
                  >
                    <Checkbox
                      checked={targeted}
                      aria-label={`${option.name}のリリースを確認の対象にする`}
                      onClick={(event) => event.stopPropagation()}
                      onCheckedChange={(checked) => onToggle(option, checked === true)}
                    />
                    <span
                      aria-hidden
                      className="size-1.5 shrink-0 rounded-[2px]"
                      style={{ backgroundColor: getRepoColor(option.fullName) }}
                    />
                    <span className="truncate text-xs">{option.name}</span>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </PopoverContent>
    </Popover>
  );
}

function ReleaseHistoryCard({
  entry,
  status,
  iosStatusLoading,
  outOfScopeReason,
  onToggleChecked,
  checkLineIndex,
  onToggleCheckedLine,
  onOpenPullRequest,
  onJumpToRelease,
  postReleaseChecklist = null,
  postReleaseChecklistActions,
}: {
  entry: ReleaseHistoryItem;
  status: ReleaseCheckStatus;
  iosStatusLoading: boolean;
  /** `not_targeted`のときだけ「対象外」の印を出す（nullなら何も出さない） */
  outOfScopeReason: "not_targeted" | null;
  onToggleChecked: (
    target: { repoFullName: string; tagName: string },
    checked: boolean,
  ) => void;
  /** 箇条書き行ごとの確認記録の索引（#2982） */
  checkLineIndex: ReleaseCheckLineIndex;
  onToggleCheckedLine: ReleaseLineToggleHandler;
  onOpenPullRequest?: (pullRequestId: string) => void;
  /** 失敗版・修正版の相手のカードへ移る（#4003） */
  onJumpToRelease: (target: { repoFullName: string; tagName: string }) => void;
  /** 公開後の確認チェックリスト（#6815）。未確認が無くなった後も結果を参照できる */
  postReleaseChecklist?: PostReleaseChecklistSummary | null;
  postReleaseChecklistActions?: PostReleaseChecklistActions;
}) {
  const checksLocked = useContext(ChecksLockedContext);
  const repoName = entry.repoFullName.split("/")[1] ?? entry.repoFullName;
  const { lines, operationLines } = extractReleaseHighlights(entry.body, Number.POSITIVE_INFINITY);
  const target = { repoFullName: entry.repoFullName, tagName: entry.tagName };
  const progress = entry.deployState === undefined ? countLineProgress(entry, checkLineIndex) : null;
  // 全項目が「確認済み」か「確認不要」になるまで、リリース全体の確認は押せない（#6190）
  const remainingLines = progress?.remaining ?? 0;
  // 取り直しの間は前回の状況が重なっているので、まだ状況の無い版にだけ出す
  const iosChecking =
    iosStatusLoading &&
    getWebviewIosRepository(entry.repoFullName) !== null &&
    entry.iosDeliveredBuild === undefined &&
    entry.iosFailureStage === undefined &&
    entry.iosNotDistributed === undefined &&
    entry.iosDistributing === undefined;

  return (
    <li
      id={releaseCardId(entry.repoFullName, entry.tagName)}
      className={cn(
        "relative -ml-[18.5px] scroll-mt-4 list-none rounded-md border bg-card p-2.5 pl-3",
        status.kind === "unchecked" && "border-amber-500/50",
        entry.deployState === "failed" && "border-red-500/40",
      )}
    >
      <span
        aria-hidden
        className="absolute top-3.5 -left-[7px] size-2.5 rounded-full ring-2 ring-background"
        style={{ backgroundColor: getRepoColor(entry.repoFullName) }}
      />
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span
          aria-hidden
          className="size-1.5 shrink-0 rounded-[2px]"
          style={{ backgroundColor: getRepoColor(entry.repoFullName) }}
        />
        <span className="text-xs font-semibold">{repoName}</span>
        <span className="font-mono text-[11px] text-muted-foreground">{entry.tagName}</span>
        {status.kind === "unchecked" && (
          <span className="inline-flex items-center gap-1 rounded-full border border-amber-500/50 bg-amber-50 px-1.5 py-px text-[10.5px] font-bold text-amber-700 dark:bg-amber-950/40 dark:text-amber-300">
            <CircleAlert className="size-2.5" aria-hidden />
            未確認
          </span>
        )}
        {status.kind === "checked" && (
          <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/50 bg-emerald-50 px-1.5 py-px text-[10.5px] font-bold text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300">
            <Check className="size-2.5" aria-hidden />
            確認済み
          </span>
        )}
        {entry.deployState !== undefined && <DeployStateBadge state={entry.deployState} />}
        {iosChecking && (
          <span className="inline-flex items-center gap-1 rounded-full border border-dashed px-1.5 py-px text-[10.5px] text-muted-foreground">
            <Loader2 className="size-2.5 animate-spin" aria-hidden />
            iOS配布を確認中
          </span>
        )}
        {entry.iosDistributing === true && (
          <span
            className="inline-flex items-center gap-1 rounded-full border border-blue-500/50 bg-blue-50 px-1.5 py-px text-[10.5px] font-bold text-blue-700 dark:bg-blue-950/40 dark:text-blue-300"
            title="iOS配布のワークフローが実行中です（この版の配布と推定しています）"
          >
            <Loader2 className="size-2.5 animate-spin" aria-hidden />
            iOS配布中
          </span>
        )}
        {entry.iosDeliveredBuild !== undefined && (
          <span
            className="inline-flex items-center gap-1 rounded-full border border-emerald-500/50 bg-emerald-50 px-1.5 py-px text-[10.5px] font-bold text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300"
            title="このリリースのコミットはTestFlightへ配布済みです"
          >
            <Smartphone className="size-2.5" aria-hidden />
            TestFlight配布済み #{entry.iosDeliveredBuild}
          </span>
        )}
        {entry.iosFailureStage !== undefined && (
          <span
            className="inline-flex items-center gap-1 rounded-full border border-red-500/50 bg-red-50 px-1.5 py-px text-[10.5px] font-bold text-red-700 dark:bg-red-950/40 dark:text-red-300"
            title="このリリースのiOS配布は失敗しており、TestFlightへ配布されていません"
          >
            <CircleAlert className="size-2.5" aria-hidden />
            {entry.iosFailureStage ? `iOS配布に失敗（${entry.iosFailureStage}）` : "iOS配布に失敗"}
          </span>
        )}
        {entry.iosNotDistributed === true && (
          <span
            className="inline-flex items-center gap-1 rounded-full border border-dashed px-1.5 py-px text-[10.5px] text-muted-foreground"
            title="TestFlightへの配布済みタグが無い版です（iOS更新が不要と判定された版を含みます）"
          >
            <Smartphone className="size-2.5" aria-hidden />
            iOS自動配布なし
          </span>
        )}
        {status.kind === "out_of_scope" && outOfScopeReason === "not_targeted" && (
          <span
            className="inline-flex items-center rounded-full border border-dashed px-1.5 py-px text-[10.5px] text-muted-foreground"
            title="このリポジトリは確認の対象に選ばれていません"
          >
            対象外
          </span>
        )}
        {entry.publishedAt && (
          <span
            className="ml-auto shrink-0 text-[11px] text-muted-foreground"
            title={formatDateTime(entry.publishedAt)}
          >
            {formatRelativeDate(entry.publishedAt)}
          </span>
        )}
      </div>

      {progress && progress.total > 0 && <LineProgress progress={progress} />}

      {entry.deployState !== undefined ? (
        <>
          <UnreleasedRelation entry={entry} onJumpToRelease={onJumpToRelease} />
          <ReleaseNotesView notes={entry.releaseNotes} />
          {entry.bodyUnavailableReason ? (
            <p className="mt-1.5 text-[11px] text-muted-foreground">{entry.bodyUnavailableReason}</p>
          ) : (
            lines.length > 0 && (
              <ReleaseLineList
                heading="この版に含まれるPR"
                lines={lines}
                repoFullName={entry.repoFullName}
                onOpenPullRequest={onOpenPullRequest}
              />
            )
          )}
        </>
      ) : (
        <>
          {/* 失敗版を引き継いだ版では、この版で足した修正と引き継いだ変更を見分けられるようにする（#4003） */}
          {(lines.length > 0 || entry.carriedOver) && (
            <ReleaseLineList
              heading={entry.carriedOver ? "復旧のために追加した修正" : undefined}
              lines={lines}
              repoFullName={entry.repoFullName}
              onOpenPullRequest={onOpenPullRequest}
              check={{ target, index: checkLineIndex, onToggle: onToggleCheckedLine }}
            />
          )}
          <ReleaseOperationList
            lines={operationLines}
            repoFullName={entry.repoFullName}
            onOpenPullRequest={onOpenPullRequest}
          />
          {entry.carriedOver?.map((carried) => (
            <CarriedReleaseSection
              key={carried.tagName}
              carried={carried}
              repoFullName={entry.repoFullName}
              target={target}
              checkLineIndex={checkLineIndex}
              onToggleCheckedLine={onToggleCheckedLine}
              onOpenPullRequest={onOpenPullRequest}
              onJumpToRelease={onJumpToRelease}
            />
          ))}
        </>
      )}

      {postReleaseChecklist && postReleaseChecklist.totalCount > 0 && (
        <details className="mt-2 rounded-md border bg-muted/20 p-2" data-testid="release-history-post-release-checklist">
          <summary className="flex cursor-pointer flex-wrap items-center gap-2 text-xs font-semibold">
            <span>公開後の確認</span>
            {postReleaseChecklist.pendingCount > 0 ? (
              <span className="rounded border border-amber-500/50 bg-amber-50 px-1.5 py-px text-[10.5px] font-bold text-amber-700 dark:bg-amber-950/40 dark:text-amber-300">
                未確認 {postReleaseChecklist.pendingCount}/{postReleaseChecklist.totalCount}件
              </span>
            ) : (
              <span className="rounded border border-emerald-500/50 bg-emerald-50 px-1.5 py-px text-[10.5px] font-bold text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300">
                完了 {postReleaseChecklist.totalCount}/{postReleaseChecklist.totalCount}件
              </span>
            )}
            <span className="text-[11px] font-normal text-muted-foreground">
              自動 {postReleaseChecklist.autoPassedCount} / 手動 {postReleaseChecklist.manualPassedCount} / Issue{" "}
              {postReleaseChecklist.issueCreatedCount}
            </span>
          </summary>
          <div className="mt-2">
            <PostReleaseChecklistPanel
              checklist={postReleaseChecklist}
              actions={postReleaseChecklistActions}
              compact
            />
          </div>
        </details>
      )}

      <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1">
        <a
          href={entry.htmlUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1 text-[11px] font-medium text-muted-foreground hover:text-foreground"
        >
          <ExternalLink className="size-3" aria-hidden />
          {entry.deployState !== undefined ? "タグをGitHubで見る" : "GitHubで見る"}
        </a>

        {status.kind === "unchecked" && (
          <>
          <Button
            size="sm"
            variant="outline"
            className="ml-auto h-6 shrink-0 gap-1 border-amber-500/50 px-2 text-[11px] font-semibold text-amber-700 hover:bg-amber-50 dark:text-amber-300 dark:hover:bg-amber-950/40"
            onClick={() => onToggleChecked(target, true)}
            disabled={checksLocked || remainingLines > 0}
          >
            <Check className="size-3" aria-hidden />
            確認済みにする
          </Button>
          {remainingLines > 0 && (
            <InfoHint label="確認済みにできない理由">
              残り{remainingLines}件の項目を確認済み、または確認不要にしてください
            </InfoHint>
          )}
          </>
        )}

        {status.kind === "checked" && (
          <>
            <span
              className="ml-auto shrink-0 text-[11px] text-muted-foreground"
              title={formatDateTime(status.checkedAt)}
            >
              {formatDateTime(status.checkedAt)} に確認
            </span>
            <button
              type="button"
              onClick={() => onToggleChecked(target, false)}
              disabled={checksLocked}
              className="shrink-0 text-[11px] font-medium text-muted-foreground underline underline-offset-2 hover:text-foreground disabled:pointer-events-none disabled:opacity-50"
            >
              未確認に戻す
            </button>
          </>
        )}
      </div>
    </li>
  );
}

/** カードのDOM id。失敗版と修正版の間を行き来するために使う（#4003） */
function releaseCardId(repoFullName: string, tagName: string): string {
  return `release-${repoFullName.replace(/[^A-Za-z0-9_-]/g, "-")}-${tagName.replace(/[^A-Za-z0-9_-]/g, "-")}`;
}

const DEPLOY_STATE_LABEL: Record<UnreleasedDeployState, { label: string; title: string; tone: "red" | "muted" }> = {
  failed: {
    label: "デプロイ失敗",
    title: "この版の本番デプロイは失敗し、GitHub Releaseは作られていません",
    tone: "red",
  },
  in_progress: { label: "デプロイ中", title: "この版の本番デプロイを実行中です", tone: "muted" },
  unknown: {
    label: "デプロイ結果不明",
    title: "GitHub Releaseが無く、本番デプロイの結果も確認できません",
    tone: "muted",
  },
  succeeded_without_release: {
    label: "Release未作成",
    title: "本番デプロイは成功しましたが、GitHub Releaseが作られていません",
    tone: "muted",
  },
};

function DeployStateBadge({ state }: { state: UnreleasedDeployState }) {
  const { label, title, tone } = DEPLOY_STATE_LABEL[state];
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 rounded-full border px-1.5 py-px text-[10.5px] font-bold",
        tone === "red"
          ? "border-red-500/50 bg-red-50 text-red-700 dark:bg-red-950/40 dark:text-red-300"
          : "border-dashed text-muted-foreground",
      )}
      title={title}
    >
      {tone === "red" && <CircleAlert className="size-2.5" aria-hidden />}
      {label}
    </span>
  );
}

function JumpButton({ tagName, onClick }: { tagName: string; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="font-mono font-semibold text-foreground underline underline-offset-2"
    >
      {tagName}
    </button>
  );
}

/** Releaseが無い版が、本番へ出たのかどうか・どの版で出たのか（#4003） */
function UnreleasedRelation({
  entry,
  onJumpToRelease,
}: {
  entry: ReleaseHistoryItem;
  onJumpToRelease: (target: { repoFullName: string; tagName: string }) => void;
}) {
  const recoveredBy = entry.recoveredBy;
  let message: React.ReactNode;
  if (entry.deployState === "failed") {
    message = recoveredBy ? (
      <>
        この版の変更は{" "}
        <JumpButton
          tagName={recoveredBy}
          onClick={() => onJumpToRelease({ repoFullName: entry.repoFullName, tagName: recoveredBy })}
        />{" "}
        で本番へ反映されました。
      </>
    ) : (
      "この版の変更は、まだ本番へ反映されていません。"
    );
  } else if (entry.deployState === "in_progress") {
    message = "本番デプロイを実行中です。終わるとGitHub Releaseが作られます。";
  } else if (entry.deployState === "unknown") {
    message = "GitHub Releaseが無く、本番デプロイの結果を確認できません。";
  } else {
    message = "本番デプロイは成功しましたが、GitHub Releaseの作成に失敗しています。";
  }
  return <p className="mt-1.5 text-[11px] leading-relaxed text-muted-foreground">{message}</p>;
}

/** 版の説明（`.github/release-notes.md`）。取れなかったときは理由を出す（#4003） */
function ReleaseNotesView({
  notes,
  check,
}: {
  notes: ReleaseNotesSnapshot | undefined;
  check?: {
    target: { repoFullName: string; tagName: string };
    noteTagName: string;
    index: ReleaseCheckLineIndex;
    onToggle: ReleaseLineToggleHandler;
  };
}) {
  const checksLocked = useContext(ChecksLockedContext);
  if (!notes || notes.status === "unavailable") {
    return (
      <p className="mt-1.5 rounded border border-dashed px-2 py-1 text-[11px] text-muted-foreground">
        説明を取得できませんでした{notes ? `（${notes.reason}）` : ""}
      </p>
    );
  }
  return (
    <div className="mt-1.5 flex flex-col gap-1">
      <ul className={cn("flex flex-col", check ? "divide-y border-y" : "gap-0.5")}>
        {notes.changes.map((change) => {
          if (!check) {
            return (
              <li key={change} className="text-xs leading-relaxed text-foreground/90">
                <span className="ml-2">{change}</span>
              </li>
            );
          }
          const lineTarget = {
            ...check.target,
            lineKey: carriedNoteLineKey(check.noteTagName, change),
            lineText: change,
            carriedFrom: check.noteTagName,
          };
          return (
            <CheckLineRow
              key={change}
              text={change}
              state={resolveReleaseCheckLineState(lineTarget, check.index)}
              locked={checksLocked}
              onChange={(next, previous) => check.onToggle(lineTarget, next, previous)}
              fixIssueSource={{ ...lineTarget, text: change }}
            />
          );
        })}
      </ul>
      {notes.usage.length > 0 && (
        <div className="rounded bg-muted/50 px-2 py-1">
          <p className="text-[10.5px] font-semibold text-muted-foreground">使い方</p>
          <ul className="flex flex-col">
            {notes.usage.map((step) => (
              <li key={step} className="text-[11px] leading-relaxed text-foreground/80">
                {step}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

/** PRタイトルの箇条書き。`check`を渡したときだけ行チェック（#2982）を付ける */
function ReleaseLineList({
  heading,
  lines,
  repoFullName,
  onOpenPullRequest,
  check,
}: {
  heading?: string;
  lines: ReleaseHighlightLine[];
  repoFullName: string;
  onOpenPullRequest?: (pullRequestId: string) => void;
  check?: {
    target: { repoFullName: string; tagName: string };
    /** 引き継ぎ元の版。あるときだけ、本文に無い項目を修正版の本文へ書き足せる（#4374） */
    carriedFrom?: string;
    index: ReleaseCheckLineIndex;
    onToggle: ReleaseLineToggleHandler;
  };
}) {
  const checksLocked = useContext(ChecksLockedContext);
  return (
    <div className="mt-1.5">
      {heading && <p className="mb-0.5 text-[10.5px] font-semibold text-muted-foreground">{heading}</p>}
      {lines.length === 0 ? (
        <p className="text-[11px] text-muted-foreground">チェック対象のPRはありません</p>
      ) : (
        <ul className={cn("flex flex-col", check ? "divide-y border-y" : "gap-0.5")}>
          {lines.map((line) => {
            const pullRequestId = resolveReleasePullRequestId(line.key, repoFullName);
            const openPullRequest =
              pullRequestId && onOpenPullRequest ? () => onOpenPullRequest(pullRequestId) : undefined;
            if (!check) {
              return (
                <li key={line.key} className="flex items-start gap-1.5 text-xs leading-relaxed text-foreground/90">
                  <span aria-hidden className="shrink-0">・</span>
                  <LineTitle text={line.text} onOpen={openPullRequest} />
                </li>
              );
            }
            const lineTarget: ReleaseLineToggleTarget = {
              ...check.target,
              lineKey: line.key,
              ...(check.carriedFrom ? { lineText: line.text, carriedFrom: check.carriedFrom } : {}),
            };
            return (
              <CheckLineRow
                key={line.key}
                text={line.text}
                state={resolveReleaseCheckLineState(lineTarget, check.index)}
                locked={checksLocked}
                onChange={(next, previous) => check.onToggle(lineTarget, next, previous)}
                onOpenPullRequest={openPullRequest}
                fixIssueSource={{ ...lineTarget, carriedFrom: check.carriedFrom, text: line.text }}
              />
            );
          })}
        </ul>
      )}
    </div>
  );
}

/** PRタイトル。チェックの無い一覧でだけ、押すとPR詳細を開く */
function LineTitle({ text, onOpen }: { text: string; onOpen?: () => void }) {
  if (!onOpen) return <span>{text}</span>;
  return (
    <button
      type="button"
      onClick={onOpen}
      title="Pull Requestの詳細を開く"
      className="cursor-pointer text-left underline-offset-2 hover:text-foreground hover:underline"
    >
      {text}
    </button>
  );
}

/** 行を押したときの次の状態。確認しないの行を押すと未確認へ戻す（#5920） */
function nextStateOnTap(state: ReleaseLineCheckState): ReleaseLineCheckState {
  return state === "unchecked" ? "checked" : "unchecked";
}

/**
 * 確認チェックの1行（#5920）。**行全体が押せる**（指で押しやすいよう高さを取る）。押すと未確認⇄確認済み。
 * 「確認しない（確認せずOK）」とPR詳細・修正Issueの起案へは右端の「⋯」から進む。PRタイトルを押してもPR詳細へは飛ばない。
 */
function CheckLineRow({
  text,
  state,
  locked,
  onChange,
  onOpenPullRequest,
  fixIssueSource,
}: {
  text: string;
  state: ReleaseLineCheckState;
  locked: boolean;
  onChange: (next: ReleaseLineCheckState, previous: ReleaseLineCheckState) => void;
  onOpenPullRequest?: () => void;
  /** 「修正のIssueを作成する」の下書きの材料（#6388） */
  fixIssueSource: Parameters<typeof buildReleaseLineFixIssueDraft>[0];
}) {
  const onCreateFixIssue = useContext(CreateFixIssueContext);
  const set = (next: ReleaseLineCheckState) => {
    if (next !== state) onChange(next, state);
  };
  return (
    <li className="flex items-stretch" data-line-state={state}>
      <button
        type="button"
        role="checkbox"
        aria-checked={state === "checked" ? true : state === "skipped" ? "mixed" : false}
        aria-label={`「${text}」を確認済みにする（参考）`}
        onClick={() => set(nextStateOnTap(state))}
        disabled={locked}
        className="flex min-h-11 flex-1 cursor-pointer items-start gap-2 rounded-sm px-0.5 py-2 text-left text-xs leading-relaxed text-foreground/90 hover:bg-muted/60 disabled:cursor-default disabled:opacity-60 md:min-h-9 md:py-1.5"
      >
        <LineStateIcon state={state} />
        <span className={cn("min-w-0 flex-1", state !== "unchecked" && "text-muted-foreground")}>
          <span className={cn(state === "checked" && "line-through")}>{text}</span>
          {state === "skipped" && (
            <span className="ml-1.5 inline-flex items-center rounded-full border border-slate-400/60 px-1.5 text-[10px] font-semibold text-slate-600 dark:text-slate-300">
              確認不要
            </span>
          )}
        </span>
      </button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            aria-label={`「${text}」のその他の操作`}
            className="flex w-11 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-muted/60 hover:text-foreground md:w-8"
          >
            <MoreHorizontal className="size-4" aria-hidden />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-60">
          <DropdownMenuLabel className="truncate text-[11px] font-normal text-muted-foreground">{text}</DropdownMenuLabel>
          <DropdownMenuItem disabled={locked || state === "checked"} onSelect={() => set("checked")}>
            <Check className="size-4" aria-hidden />
            確認済みにする
          </DropdownMenuItem>
          <DropdownMenuItem disabled={locked || state === "skipped"} onSelect={() => set("skipped")}>
            <Minus className="size-4" aria-hidden />
            確認不要にする（確認しなくてOK）
          </DropdownMenuItem>
          <DropdownMenuItem disabled={locked || state === "unchecked"} onSelect={() => set("unchecked")}>
            <Square className="size-4" aria-hidden />
            未確認に戻す
          </DropdownMenuItem>
          {(onOpenPullRequest || onCreateFixIssue) && <DropdownMenuSeparator />}
          {onOpenPullRequest && (
            <DropdownMenuItem onSelect={onOpenPullRequest}>
              <ChevronRight className="size-4" aria-hidden />
              PRの詳細を開く
            </DropdownMenuItem>
          )}
          {onCreateFixIssue && (
            <DropdownMenuItem onSelect={() => onCreateFixIssue(buildReleaseLineFixIssueDraft(fixIssueSource))}>
              <CirclePlus className="size-4" aria-hidden />
              確認してダメだった・修正を依頼する
            </DropdownMenuItem>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </li>
  );
}

function LineStateIcon({ state }: { state: ReleaseLineCheckState }) {
  return (
    <span
      aria-hidden
      className={cn(
        "mt-px flex size-4 shrink-0 items-center justify-center rounded-[4px] border",
        state === "checked" && "border-emerald-600 bg-emerald-600 text-white",
        state === "skipped" && "border-slate-400 bg-slate-100 text-slate-500 dark:bg-slate-800 dark:text-slate-300",
        state === "unchecked" && "border-muted-foreground/50",
      )}
    >
      {state === "checked" && <Check className="size-3" strokeWidth={3} />}
      {state === "skipped" && <Minus className="size-3" strokeWidth={3} />}
    </span>
  );
}

type LineProgressCounts = { checked: number; skipped: number; remaining: number; total: number };

/** カード内の行チェックの数（自分の行・引き継いだ説明・引き継いだPR）。リリース作業のPRは数えない */
function countLineProgress(entry: ReleaseHistoryItem, index: ReleaseCheckLineIndex): LineProgressCounts {
  const counts: LineProgressCounts = { checked: 0, skipped: 0, remaining: 0, total: 0 };
  const add = (lineKey: string) => {
    const state = resolveReleaseCheckLineState({ repoFullName: entry.repoFullName, tagName: entry.tagName, lineKey }, index);
    counts.total += 1;
    if (state === "checked") counts.checked += 1;
    else if (state === "skipped") counts.skipped += 1;
    else counts.remaining += 1;
  };
  for (const line of extractReleaseHighlights(entry.body, Number.POSITIVE_INFINITY).lines) add(line.key);
  for (const carried of entry.carriedOver ?? []) {
    if (carried.releaseNotes?.status === "ok") {
      for (const change of carried.releaseNotes.changes) add(carriedNoteLineKey(carried.tagName, change));
    }
    for (const line of extractReleaseHighlights(carried.body, Number.POSITIVE_INFINITY).lines) add(line.key);
  }
  return counts;
}

function LineProgress({ progress }: { progress: LineProgressCounts }) {
  return (
    <p className="mt-1 flex flex-wrap gap-x-3 text-[11px] text-muted-foreground" data-testid="release-line-progress">
      <span className="text-emerald-700 dark:text-emerald-300">{`確認済み ${progress.checked}`}</span>
      <span className="text-slate-600 dark:text-slate-300">{`確認不要 ${progress.skipped}`}</span>
      <span className={cn(progress.remaining > 0 && "font-semibold text-amber-700 dark:text-amber-300")}>
        {`残り ${progress.remaining}`}
      </span>
    </p>
  );
}

/** リリースの仕組みが作ったPR（公開・同期・版上げ・復旧など）。チェックの対象にせず折りたたんで並べる（#5920） */
function ReleaseOperationList({
  lines,
  repoFullName,
  onOpenPullRequest,
}: {
  lines: ReleaseHighlightLine[];
  repoFullName: string;
  onOpenPullRequest?: (pullRequestId: string) => void;
}) {
  if (lines.length === 0) return null;
  return (
    <details className="group mt-1.5 text-[11px] text-muted-foreground">
      <summary className="flex min-h-8 cursor-pointer list-none items-center gap-1 [&::-webkit-details-marker]:hidden">
        <ChevronRight className="size-3 transition-transform group-open:rotate-90" aria-hidden />
        リリース作業のPR {lines.length}件（チェック対象外）
      </summary>
      <ul className="flex flex-col gap-0.5 pl-4">
        {lines.map((line) => {
          const pullRequestId = resolveReleasePullRequestId(line.key, repoFullName);
          return (
            <li key={line.key} className="flex items-start gap-1.5 leading-relaxed">
              <span aria-hidden className="shrink-0">・</span>
              <LineTitle
                text={line.text}
                onOpen={pullRequestId && onOpenPullRequest ? () => onOpenPullRequest(pullRequestId) : undefined}
              />
            </li>
          );
        })}
      </ul>
    </details>
  );
}

/** 修正版が前の失敗版から引き継いだ変更（#4003）。この版で本番へ出たので、行チェックはこの版に付ける */
function CarriedReleaseSection({
  carried,
  repoFullName,
  target,
  checkLineIndex,
  onToggleCheckedLine,
  onOpenPullRequest,
  onJumpToRelease,
}: {
  carried: CarriedRelease;
  repoFullName: string;
  target: { repoFullName: string; tagName: string };
  checkLineIndex: ReleaseCheckLineIndex;
  onToggleCheckedLine: ReleaseLineToggleHandler;
  onOpenPullRequest?: (pullRequestId: string) => void;
  onJumpToRelease: (target: { repoFullName: string; tagName: string }) => void;
}) {
  const { lines } = extractReleaseHighlights(carried.body, Number.POSITIVE_INFINITY);
  return (
    <section className="mt-2 border-t pt-1.5">
      <p className="flex flex-wrap items-center gap-1.5 text-[10.5px] font-semibold text-muted-foreground">
        <JumpButton tagName={carried.tagName} onClick={() => onJumpToRelease({ repoFullName, tagName: carried.tagName })} />
        から引き継いだ変更
        <DeployStateBadge state={carried.deployState} />
      </p>
      <ReleaseNotesView
        notes={carried.releaseNotes}
        check={{ target, noteTagName: carried.tagName, index: checkLineIndex, onToggle: onToggleCheckedLine }}
      />
      {carried.body === null ? (
        <p className="mt-1.5 text-[11px] text-muted-foreground">
          {carried.tagName}に含まれるPRの一覧を取得できませんでした
        </p>
      ) : (
        <ReleaseLineList
          heading={`${carried.tagName}に含まれるPR`}
          lines={lines}
          repoFullName={repoFullName}
          onOpenPullRequest={onOpenPullRequest}
          check={{ target, carriedFrom: carried.tagName, index: checkLineIndex, onToggle: onToggleCheckedLine }}
        />
      )}
    </section>
  );
}
