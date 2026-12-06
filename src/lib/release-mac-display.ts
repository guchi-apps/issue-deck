/**
 * iOS検証の表示用の型と表。クライアント画面からも読まれるため、`@/lib/db`を import しない
 * （`release-mac-verification.ts`は db を import するので、クライアントからは値として読まない）。
 */

/**
 * 画面に出すiOS検証の状態。`needs_setup`は「必要だが設定不足」で、成功や対象外へは置き換えない。
 * `not_recorded`は記録が無い（統合検証が先に失敗した・旧版のランナー・まだ動いていない）。
 */
export type ReleaseMacState =
  | "passed"
  | "failed"
  | "running"
  | "not_applicable"
  | "needs_setup"
  | "not_recorded"
  | "invalidated";

/**
 * 状態ごとの表示（記号・文言・色調）。PR詳細の6チェックと公開画面の点検チップが同じ表を使う（#6066）。
 * 設定不足・未実施・古い結果は成功や対象外と見分けられる色調（warn・muted）にする。
 */
export const MAC_STATE_DISPLAY: Record<
  ReleaseMacState,
  { mark: string; state: string; tone: "ok" | "bad" | "warn" | "run" | "muted" }
> = {
  passed: { mark: "●", state: "成功", tone: "ok" },
  failed: { mark: "■", state: "失敗", tone: "bad" },
  running: { mark: "◷", state: "実行中", tone: "run" },
  not_applicable: { mark: "⊘", state: "対象外", tone: "muted" },
  needs_setup: { mark: "▲", state: "設定不足", tone: "warn" },
  not_recorded: { mark: "–", state: "未実施", tone: "muted" },
  invalidated: { mark: "⟳", state: "古い結果", tone: "warn" },
};
