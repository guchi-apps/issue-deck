"use client";

import type { ComponentProps, MouseEvent } from "react";

import { recordHistoryPush } from "@/lib/history-stack";
import { publishScreenHref } from "@/lib/publish-flow/branch";

type PublishScreenLinkProps = Omit<ComponentProps<"a">, "href"> & {
  repositoryFullName: string;
};

/**
 * 公開画面へのリンク（#6703）。素の`<a href>`はページ全体を読み直すため、起動時の
 * 読み込み画面がボタンを押すたびに出ていた。ダッシュボード内ではURLだけをHistory APIで
 * 書き換える（`use-history-navigation.ts`の#1597と同じ理由で`router.push`は使わない）。
 *
 * クエリは`publishScreenHref`で丸ごと置き換える。開いているPRのダイアログや全画面の
 * 確認待ちは、指定が消えることで閉じる。新しいタブで開く操作と、ダッシュボード以外の
 * 画面からは、通常のリンクのまま動く。
 */
export function PublishScreenLink({ repositoryFullName, onClick, ...props }: PublishScreenLinkProps) {
  const href = publishScreenHref(repositoryFullName);

  function handleClick(event: MouseEvent<HTMLAnchorElement>) {
    onClick?.(event);
    if (event.defaultPrevented || event.button !== 0) return;
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    if (window.location.pathname !== "/dashboard") return;

    event.preventDefault();
    recordHistoryPush();
    window.history.pushState(null, "", href);
  }

  return <a {...props} href={href} onClick={handleClick} />;
}
