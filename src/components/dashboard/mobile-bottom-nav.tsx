"use client";

import { GitBranch, History, Home, Plus, TerminalSquare } from "lucide-react";

import { NotificationBadge } from "@/components/dashboard/notification-badge";
import { useNotificationState } from "@/components/dashboard/notification-state";
import {
  describeReleaseNeedsUser,
  type ReleaseNeedsUserCounts,
} from "@/lib/release-needs-user";
import { LONG_PRESS_MS, useLongPress } from "@/hooks/use-long-press";
import { cn } from "@/lib/utils";

// タブのidは`mscreen`クエリの値そのもの（`selectTab`が`navigate({ screen: tab })`へ
// そのまま渡す）。
//
// **「設定」は#1638で「ブランチ」へ入れ替えた。** ブランチ画面は日常的に開くのに
// ホームの「フロー」から1段掘る必要があり（#1455）、逆に設定は毎日押すものではない。
// 設定はホームのヘッダー右上（`mobile-home-screen.tsx`の歯車）へ移した。
// `mscreen=settings`のURLはそのまま生きている。
//
// **4枠目は「リモート」（リモートセッション。#6249）。** #2631からあった「AI使用量」と入れ替えた。
// AI使用量はヘッダーの使用量メーター（`claude-usage-gauge.tsx`）から開く。ラベルは画面名
// （「リモートセッション」）だと枠に収まらないので短くしている。
//
// **「Issue」（id=`repos`。リポジトリ一覧）と「PR」は#2724で外した。** どちらも押す頻度が
// 低く、5枠で1枠78pxまで詰まっていた枠を3枠＝131pxへ戻す。**開く先の画面は消していない**——
// Pull Requestはホームの「Pull Request」の節から、リポジトリ一覧は同じくホームの「Issue」の
// 節に足した「リポジトリ」の行から開く（`mobile-home-screen.tsx`）。`mscreen=repos`・
// `mscreen=pull-requests`のURLもそのまま生きている。**フッターから外した画面ではどのタブを
// 点灯させるか**は`mobile-nav-tab.ts`が持つ（ホームからのドリルダウンとして「ホーム」）。
//
// **「リリース」（id=`release-history`）は#2811で足した。** AI使用量と同じ経緯で、スマホから
// 見たいものがホームのメニューを1段掘らないと開けなかった。置き場所は「ブランチ」の隣＝3枠目
// で、developへのマージ待ち→本番へ出た結果、というリリース周りの導線を隣り合わせにする。
// **ラベルは画面名（「リリース履歴」）ではなく「リリース」**——4枠になって1枠98pxまで詰まり、
// 6文字だと枠いっぱいで隣と接する。画面のタイトルとPCの左メニューは「リリース履歴」のまま。
// ホームのメニューからは外して押す場所を1か所に保っている
// （`mobile-home-screen.tsx`）。
const items = [
  { id: "home", label: "ホーム", icon: Home },
  { id: "flow", label: "公開", icon: GitBranch },
  { id: "release-history", label: "リリース履歴", icon: History },
  { id: "remote-sessions", label: "リモート", icon: TerminalSquare },
] as const;

export type MobileBottomNavTab = (typeof items)[number]["id"];

type MobileBottomNavViewProps = {
  /**
   * 点灯させるタブ。**`null`はどのタブも点灯させない**（#1638）。設定画面のように、
   * フッターに対応するタブが無い画面がある。
   */
  active?: MobileBottomNavTab | null;
  onSelect?: (tab: MobileBottomNavTab) => void;
  /**
   * 「ブランチ」タブのアイコンに重ねる、人が動く番のリポジトリ数（#5423。#2055の反映待ち本数から
   * 置き換え。ブランチ画面ヘッダーの「手が要るもの」と同じ基準）。**`null`は未取得**で、
   * そのときは何も出さない（0を出すと「待っているものが無い」と読めてしまう）。
   */
  needsUser?: ReleaseNeedsUserCounts | null;
  /** リリース状況の取得状態（#5774）。`loading`・`failed`は「公開」タブに「…」「!」を重ね、0件と分ける */
  releaseState?: "loading" | "failed" | "ready";
  /**
   * 「リリース」タブのアイコンに重ねる未確認件数（#2951）。**`null`・`0`は何も出さない**
   * （PCの左メニュー「リリース履歴」行と同じ材料）。
   */
  releaseUncheckedCount?: number | null;
  /**
   * 「ホーム」タブのアイコンに重ねる件数（#3080・#5434）。ホーム画面の「要確認」に出ている、
   * 人が動く番のものの合計（確認待ちタイル＋マージ待ちのうち人の操作が要るもの。数え方は
   * `computeMobileHomeBadgeCount`）を`issue-deck-shell.tsx`から受け取る。PCの左メニューの
   * 「ユーザーの確認待ち」とは数え方が違う——リリースPRは「ブランチ」タブが受け持つ。
   * **`null`・`0`は何も出さない**。
   */
  checkUserCount?: number | null;
  /** 中央の「+」を短く押したとき（Issue作成。#5990） */
  onCreateIssue?: () => void;
  /** 中央の「+」を長押ししたとき（リモートセッション。#5990） */
  onOpenRemoteSessions?: () => void;
  /** 起動中のリモートセッションの本数（#4991）。「リモート」タブに重ねる（#6249）。0・未取得ならバッジを出さない */
  remoteSessionCount?: number | null;
  /** 「+」を押せなくする画面（設定） */
  createDisabled?: boolean;
};

// 「ホーム」のバッジはこれを超えたら`99+`にする。3桁になると丸が広がって隣のタブへ寄る
const CHECK_USER_BADGE_MAX = 99;

/**
 * スマホのフッター（#1436・#1638・#2724・#2811・#5990）。
 *
 * **画面の下端に浮かせる半透明の丸型バー**で、通常の並びには入れず内容の上に重ねる。各画面の
 * スクロール領域は`--mobile-nav-space`（`globals.css`）ぶんの下余白を持つこと。中央の「+」は
 * 短押しでIssue作成、長押しでリモートセッション（右下の丸ボタンを置き換えた。#5990）。
 *
 * **反映待ちの件数はProviderから自分で読む。** フッターは`NotificationProvider`の内側に
 * 置かれており、Providerを描いている`issue-deck-shell.tsx`はその親なのでフックを呼べず、
 * propで配れない。Providerと同じ材料を同じ1本のポーリングから読むので、取得は増えない
 * （`notification-state.tsx`。新しく`useRepositoryReleaseStatuses`を呼ぶと2本走る）。
 */
export function MobileBottomNav(
  props: Omit<MobileBottomNavViewProps, "needsUser" | "releaseState" | "releaseUncheckedCount">,
) {
  const { releaseNeedsUser, releaseStatusState, releaseUncheckedCount } = useNotificationState();

  return (
    <MobileBottomNavView
      {...props}
      needsUser={releaseNeedsUser}
      releaseState={releaseStatusState}
      releaseUncheckedCount={releaseUncheckedCount}
    />
  );
}

/**
 * 描画だけを持つ本体。Providerに依存しないので、件数を渡してそのまま試験できる。
 */
export function MobileBottomNavView({
  active = "home",
  onSelect,
  needsUser = null,
  releaseState = "ready",
  releaseUncheckedCount = null,
  checkUserCount = null,
  onCreateIssue,
  onOpenRemoteSessions,
  remoteSessionCount = null,
  createDisabled = false,
}: MobileBottomNavViewProps) {
  // アイコンに重ねるのは合計だけ（#2055）。1枠に内訳2つは収まらず、収めるには
  // フッターを56px→68pxへ伸ばすことになる。内訳はタブを開いた「ブランチ」画面が持ち、
  // 開かずに読めるようにtitle・aria-labelへ入れる。
  const pendingCount = needsUser?.total ?? 0;
  const pendingLabel = `手が要るもの: ${describeReleaseNeedsUser(needsUser)}`;
  const uncheckedCount = releaseUncheckedCount ?? 0;
  const waitingCount = checkUserCount ?? 0;
  const sessionCount = remoteSessionCount ?? 0;

  return (
    <nav
      aria-label="メインメニュー"
      className="glass-surface absolute inset-x-3 bottom-(--mobile-nav-gap) z-20 flex h-16 items-center rounded-full p-1 md:hidden"
    >
      {items.map(({ id, label, icon: Icon }, index) => {
        const showsMergePendingBadge = id === "flow" && pendingCount > 0;
        // 「リリース履歴」画面の「未確認」と同じ材料（#2951）。PCの左メニュー「リリース履歴」行と揃える
        const showsUncheckedBadge = id === "release-history" && uncheckedCount > 0;
        // ホーム画面の「あなたの番」と同じ数（#3080・#6679）。どの画面にいても見落とさないため
        const showsCheckUserBadge = id === "home" && waitingCount > 0;
        const showsStateMark = id === "flow" && releaseState !== "ready";
        const showsSessionBadge = id === "remote-sessions" && sessionCount > 0;
        const showsBadge =
          showsMergePendingBadge || showsUncheckedBadge || showsCheckUserBadge || showsStateMark || showsSessionBadge;
        const badgeLabel = showsStateMark
          ? releaseState === "failed"
            ? "リリース状況を取得できません"
            : "リリース状況を読み込み中"
          : showsCheckUserBadge
          ? `あなたの番が${waitingCount}件あります`
          : showsMergePendingBadge
            ? pendingLabel
            : showsSessionBadge
              ? `起動中のリモートセッションが${sessionCount}件あります`
            : `未確認のリリースが${uncheckedCount}件あります`;

        const tab = (
          <button
            key={id}
            type="button"
            onClick={() => onSelect?.(id)}
            // バッジを出すときだけ内訳を添える。0件のときまで付けると、押す前に読まれる
            // 情報が「反映待ちはありません」だけのタブになる
            aria-label={showsBadge ? `${label}（${badgeLabel}）` : undefined}
            title={showsBadge ? badgeLabel : undefined}
            className={cn(
              // **ラベルは折り返させない**（#2631）。折り返すとその枠だけ2行になる。
              // 幅360pxでも1枠は約65pxあり、最長の「リリース履歴」（10pxで60px）が収まる。
              // それより狭い端末だけ9pxに下げる（#5990）
              "flex h-full min-w-0 flex-1 flex-col items-center justify-center gap-0.5 rounded-full text-[10px] whitespace-nowrap text-muted-foreground max-[359px]:text-[9px]",
              active === id && "bg-foreground/10 font-medium text-foreground",
            )}
          >
            {/* バッジはアイコンの角に重ねるので、基準になる箱をアイコンだけに絞る。
                ボタン全体を基準にすると、枠の右上（＝隣のタブとの境目）へ飛ぶ */}
            <span className="relative inline-flex">
              <Icon className="size-5" />
              {showsCheckUserBadge && (
                <NotificationBadge
                  count={waitingCount}
                  hasError={false}
                  max={CHECK_USER_BADGE_MAX}
                  className="-top-1.5 -right-2.5"
                />
              )}
              {showsMergePendingBadge && (
                <NotificationBadge
                  count={pendingCount}
                  hasError={false}
                  className="-top-1.5 -right-2.5"
                />
              )}
              {showsStateMark && (
                <span
                  aria-hidden="true"
                  className={cn(
                    "absolute -top-1.5 -right-2.5 text-xs leading-none font-bold",
                    releaseState === "failed" ? "text-destructive" : "text-muted-foreground",
                  )}
                >
                  {releaseState === "failed" ? "!" : "…"}
                </span>
              )}
              {showsUncheckedBadge && (
                <NotificationBadge count={uncheckedCount} hasError={false} className="-top-1.5 -right-2.5" />
              )}
              {/* 人の対応を待つ件数（橙）と分けて、稼働中の本数は緑にする */}
              {showsSessionBadge && (
                <span className="absolute -top-1.5 -right-2.5 min-w-4.5 rounded-full bg-emerald-600 px-1 text-center text-[11px] leading-4.5 text-white">
                  {sessionCount}
                </span>
              )}
            </span>
            {label}
          </button>
        );

        // 「+」は左右2枠ずつの中央に置く
        if (index !== items.length / 2) return tab;
        return [
          <CreateButton
            key="create"
            disabled={createDisabled}
            onCreateIssue={onCreateIssue}
            onOpenRemoteSessions={onOpenRemoteSessions}
          />,
          tab,
        ];
      })}
    </nav>
  );
}

function CreateButton({
  disabled,
  onCreateIssue,
  onOpenRemoteSessions,
}: {
  disabled: boolean;
  onCreateIssue?: () => void;
  onOpenRemoteSessions?: () => void;
}) {
  const { pressing, handlers } = useLongPress({ onPress: onCreateIssue, onLongPress: onOpenRemoteSessions });

  return (
    <div className="flex w-16 shrink-0 justify-center">
      <button
        type="button"
        {...handlers}
        disabled={disabled}
        aria-label="新しいIssueを作成（長押しでリモートセッション）"
        // 長押しでiOSの文字選択・吹き出しが出ないようにする
        className={cn(
          "relative flex size-13 touch-manipulation items-center justify-center rounded-full bg-primary text-primary-foreground transition-transform select-none [-webkit-touch-callout:none] disabled:opacity-35",
          pressing && "scale-110",
        )}
      >
        <Plus className="size-6" />
        {pressing && (
          <svg aria-hidden="true" viewBox="0 0 60 60" className="pointer-events-none absolute -inset-1 -rotate-90">
            <circle
              cx="30"
              cy="30"
              r="28"
              pathLength={100}
              className="long-press-ring fill-none stroke-emerald-500 stroke-3"
              style={{ animationDuration: `${LONG_PRESS_MS}ms` }}
            />
          </svg>
        )}
      </button>
    </div>
  );
}
