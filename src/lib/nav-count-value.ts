/**
 * メニューの件数の値（#6667）。`null`は「件数を出さない行」（確認環境など）で、
 * これから数字が届く`"loading"`・取りに行って失敗した`"failed"`と区別する。
 */
export type NavCountValue = number | "loading" | "failed" | null;

/** 「未取得は`null`」で持っている件数を、表示用の値にする */
export function resolveNavCount(count: number | null, failed: boolean): NavCountValue {
  return count ?? (failed ? "failed" : "loading");
}
