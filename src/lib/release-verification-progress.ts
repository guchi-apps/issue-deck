import type { ReleaseVerificationKind } from "@/lib/release-merge-gate";

/**
 * リリースの統合検証・全体レビューの進捗（#4277）。結果（`ReleaseVerification`）とは別に、
 * 実行しているジョブ（`DispatchJob`）の状態・時刻と、実行側が`running`報告に載せる工程から作る。
 *
 * **進捗率・残り時間は作らない。** 工程の総量が分からないものに経過時間から百分率を当てると、
 * 進んでいない処理が進んでいるように見える。出すのは「どの工程にいるか」と、数が分かる工程の
 * 件数（検証コマンド 2/3）だけ。**ゲートの判定にも使わない**（判定は`release-merge-gate.ts`）。
 */

export const RELEASE_PROGRESS_STEP_LABEL = {
  prepare: "準備",
  merge: "統合",
  install: "依存関係取得",
  test: "テスト",
  build: "ビルド",
  command: "検証コマンド",
  mac: "iOS検証",
  diff: "差分取得",
  review: "AIレビュー",
  finalize: "結果整理",
} as const;

export type ReleaseProgressStepKey = keyof typeof RELEASE_PROGRESS_STEP_LABEL;

/** 区分ごとに受け付ける工程。別の区分の工程名が混ざった報告は捨てる */
const ALLOWED_STEPS: Record<ReleaseVerificationKind, readonly ReleaseProgressStepKey[]> = {
  integration: ["prepare", "merge", "install", "test", "build", "command", "mac"],
  ai_review: ["prepare", "diff", "review", "finalize"],
};

const MAX_PLAN_LENGTH = 20;
const MAX_COMMAND_LENGTH = 200;

/** 実行側から届き、`DispatchJob.progress`に保存する形 */
export type ReleaseProgressReport = {
  step: ReleaseProgressStepKey;
  /** これから行う工程の並び。`index`はこの中の位置 */
  plan: ReleaseProgressStepKey[] | null;
  index: number | null;
  /** 統合検証で実行中の検証コマンド（設定の文字列。出力やログは入れない） */
  command: string | null;
  /** 全体レビューの差分のファイル数（処理済み数ではない） */
  files: number | null;
  /** ジョブの担当と違う担当で実行している回だけ入る（DeepSeekの回をCodexへ戻した全体レビュー） */
  executedAgent?: "codex";
};

/**
 * 受け口と読み出しの両方で通す検証。**知らない工程名・範囲外の位置は捨てる**（画面へ任意の
 * 文字列を出さないため。工程名の表示は`RELEASE_PROGRESS_STEP_LABEL`だけが決める）。
 */
export function parseReleaseProgress(
  kind: ReleaseVerificationKind,
  raw: unknown,
): ReleaseProgressReport | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  const allowed = ALLOWED_STEPS[kind];
  const isStep = (v: unknown): v is ReleaseProgressStepKey =>
    typeof v === "string" && (allowed as readonly string[]).includes(v);
  if (!isStep(value.step)) return null;

  const plan =
    Array.isArray(value.plan) && value.plan.length > 0 && value.plan.length <= MAX_PLAN_LENGTH && value.plan.every(isStep)
      ? (value.plan as ReleaseProgressStepKey[])
      : null;
  const index =
    plan && typeof value.index === "number" && Number.isInteger(value.index) && value.index >= 0 && value.index < plan.length
      && plan[value.index] === value.step
      ? value.index
      : null;
  const command =
    kind === "integration" && typeof value.command === "string" && value.command.trim() !== ""
      ? value.command.trim().slice(0, MAX_COMMAND_LENGTH)
      : null;
  const files =
    kind === "ai_review" && typeof value.files === "number" && Number.isInteger(value.files) && value.files >= 0
      ? value.files
      : null;
  const executedAgent = kind === "ai_review" && value.executedAgent === "codex" ? ("codex" as const) : null;
  return { step: value.step, plan, index, command, files, ...(executedAgent ? { executedAgent } : {}) };
}
