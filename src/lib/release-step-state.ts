/**
 * リリースの工程表示で使う状態・担当の型と読み上げ文言（#5867）。旧方式の本番リリース工程（`release-journey.ts`）と
 * 新方式の公開画面（`publish-flow/journey.ts`）が同じ約束を使う。**旧方式を片付けるときもこのファイルは残す**
 */
export type JourneyState =
  /** 済み */
  | "done"
  /** 自動で動いている */
  | "running"
  /** 自動で始まる・条件が揃うのを待っている */
  | "waiting"
  /** 人の操作待ち */
  | "user"
  /** 指摘を直している */
  | "fixing"
  /** 失敗・停止。直す必要がある */
  | "failed"
  /** 記録・状態を取得できない。推測しない */
  | "unknown"
  /** まだ */
  | "todo"
  /** 対象外（旧方式の候補・通らなかった工程） */
  | "skipped";

export type JourneyTone = Exclude<JourneyState, "done" | "todo" | "skipped">;
export type JourneyOwner = "auto" | "user" | "none";
/**
 * 人の番の内訳（#5099）。`approval`＝進めてよいかを決める（公開承認・本番PRのマージ・バンプPRのマージ）、
 * `decision`＝検証で見つかった問題をどう扱うかを決める（RC検証・最終検証の要確認）。表示だけに使い、判定・件数は変えない
 */
export type JourneyAttention = "approval" | "decision";

export const JOURNEY_STATE_TEXT: Record<JourneyState, string> = {
  done: "済み",
  running: "実行中",
  waiting: "自動処理待ち",
  user: "あなたの操作待ち",
  fixing: "修正中",
  failed: "失敗・停止",
  unknown: "取得不能",
  todo: "まだ",
  skipped: "対象外",
};
