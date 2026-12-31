"use client";

import { useEffect } from "react";

import { useNotificationState } from "@/components/dashboard/notification-state";
import { useAppBadgeIncludeRelease } from "@/hooks/use-app-badge-include-release";
import { computeAppBadgeCount } from "@/lib/app-badge-count";
import { isNativeApp, nativePushBridge } from "@/lib/native-push";

type BadgeNavigator = Navigator & {
  setAppBadge?: (count?: number) => Promise<void>;
  clearAppBadge?: () => Promise<void>;
};

/**
 * PWAのアプリアイコンのバッジへ確認待ち件数を出す（#3433）。iOSアプリ内ではネイティブへ渡す（#5203）。描画はしない。
 * 確認待ち・ブランチの反映待ち・リリース未確認の合計で、共通するPRは1件として数える。
 * 「ホーム」タブの「あなたの番」とは数え方が違う（#6679）。
 * 「リリース」の未確認は設定で外せる（#5961）。
 * 非対応のブラウザでは何もしない。
 */
export function AppBadgeSync({
  checkUserCount,
  checkUserPullRequestIds,
}: {
  checkUserCount: number;
  checkUserPullRequestIds: readonly string[];
}) {
  const { releaseMergePending, releaseUncheckedCount } = useNotificationState();
  const [includeReleaseUnchecked] = useAppBadgeIncludeRelease();
  const count = computeAppBadgeCount({
    checkUserCount,
    checkUserPullRequestIds,
    mergePending: releaseMergePending,
    releaseUncheckedCount,
    includeReleaseUnchecked,
  });

  useEffect(() => {
    // iOSアプリ（WKWebView）には`setAppBadge`が無いので、ネイティブへ件数を渡す（#5203）。
    // 表示するかどうか（設定のスイッチ）はSwift側が持つ。古いビルドでは失敗するので握る
    if (isNativeApp()) {
      nativePushBridge.setBadge(count).catch(() => {});
      return;
    }
    const nav = navigator as BadgeNavigator;
    // 0件のときは消す。失敗（権限なし・非対応）は画面に関係しないので握りつぶす
    const update = count > 0 ? nav.setAppBadge?.(count) : nav.clearAppBadge?.();
    update?.catch(() => {});
  }, [count]);

  return null;
}
