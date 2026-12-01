/**
 * 版を上げた後（正式バンプ後のhead）の最終CIが失敗したときの判断（#5797）。**純関数だけ**を置き、
 * GitHub・DBの操作は`release-final-ci-run.ts`が持つ。
 *
 * - 同じheadの失敗ジョブを**1回だけ**自動で再実行する。合格すればそのまま公開へ進む
 * - 再実行しても失敗した・自動で進めてよい条件を外れた場合は止め、失敗した検査を記録する。
 *   記録がある間は自動で何もしない（走り直すのは利用者の「再開」だけ）
 * - 本番mainへのマージの条件（CIの成功）はここでは変えない
 */

/** 開始からこの時間を過ぎたら、自動で再実行しない（全自動の期限と同じ） */
export const FINAL_CI_AUTO_RERUN_TTL_MS = 24 * 60 * 60 * 1000;

/** 再実行を依頼してから、新しい試行が始まらないまま待つ上限 */
export const FINAL_CI_RERUN_START_TIMEOUT_MS = 10 * 60 * 1000;

export type FinalCiStopReason =
  | "failed_again"
  | "rerun_not_started"
  | "rerun_failed"
  | "not_rerunnable"
  | "expired"
  | "stopped"
  | "not_approved"
  | "human_check_label";

export const FINAL_CI_STOP_LABEL: Record<FinalCiStopReason, string> = {
  failed_again: "再実行しても失敗しました",
  rerun_not_started: "再実行が始まりませんでした",
  rerun_failed: "再実行を依頼できませんでした",
  not_rerunnable: "自動で再実行できない検査です",
  expired: "開始から24時間を過ぎたため、自動では再実行していません",
  stopped: "自動公開が停止しているため、自動では再実行していません",
  not_approved: "有効な公開承認が無いため、自動では再実行していません",
  human_check_label: "人の確認ラベルがあるため、自動では再実行していません",
};

export type FinalCiFailedCheck = { name: string; url: string | null };

export type FinalCiFailure = { reason: FinalCiStopReason; checks: FinalCiFailedCheck[] };

/** 公開準備の行（`ReleaseCandidateFinalization.finalCi`）に残す記録 */
export type FinalCiRecord = {
  headSha: string;
  /** 再実行を依頼したrunと、依頼した時点の試行番号。これより大きい試行の失敗が「再実行の失敗」 */
  runs: { id: number; attempt: number }[];
  requestedAt: string | null;
  /** 止めた理由と失敗した検査。nullなら止まっていない */
  failure: FinalCiFailure | null;
};

export function parseFinalCiRecord(value: unknown): FinalCiRecord | null {
  const v = value as Partial<FinalCiRecord> | null | undefined;
  if (!v || typeof v !== "object" || typeof v.headSha !== "string") return null;
  const runs = Array.isArray(v.runs) ? v.runs.filter((r) => typeof r?.id === "number" && typeof r?.attempt === "number") : [];
  const failure = v.failure && typeof v.failure === "object" && v.failure.reason in FINAL_CI_STOP_LABEL
    ? { reason: v.failure.reason, checks: Array.isArray(v.failure.checks) ? v.failure.checks.filter((c) => typeof c?.name === "string") : [] }
    : null;
  return { headSha: v.headSha, runs, requestedAt: typeof v.requestedAt === "string" ? v.requestedAt : null, failure };
}

export type FinalCiCheck = { name: string; status: string; conclusion: string | null; htmlUrl: string | null; runId: number | null };

export type FinalCiRun = { status: string; conclusion: string | null; attempt: number };

const PASSING_CONCLUSIONS = new Set(["success", "skipped", "neutral"]);

export function failedFinalCiChecks<T extends FinalCiCheck>(checks: readonly T[]): T[] {
  return checks.filter((c) => c.status === "completed" && !PASSING_CONCLUSIONS.has(c.conclusion ?? ""));
}

export const toFailedCheckList = (checks: readonly FinalCiCheck[]): FinalCiFailedCheck[] =>
  failedFinalCiChecks(checks).map((c) => ({ name: c.name, url: c.htmlUrl }));

/** 自動で再実行してよい条件を外れていれば、その理由。headとbaseの一致は呼び出し側が先に確かめる */
export function findFinalCiRerunBlock(input: {
  now: Date;
  /** 「本番公開を開始」（または手動の再開）の時刻。全自動でない候補は公開承認の時刻。分からなければnull */
  startedAt: Date | null;
  autoPublishStopped: boolean;
  approvalActive: boolean;
  labels: readonly string[];
}): FinalCiStopReason | null {
  if (input.autoPublishStopped) return "stopped";
  if (!input.approvalActive || input.startedAt === null) return "not_approved";
  if (input.now.getTime() - input.startedAt.getTime() >= FINAL_CI_AUTO_RERUN_TTL_MS) return "expired";
  if (input.labels.some((label) => label === "22.merge-confirm-required" || label === "00.check-user")) return "human_check_label";
  return null;
}

export type FinalCiDecision =
  | { action: "wait" }
  | { action: "rerun"; runIds: number[] }
  | { action: "stop"; reason: FinalCiStopReason };

export function decideFinalCiFailure(input: {
  now: Date;
  headSha: string;
  /** バンプ後のheadの検査一覧 */
  checks: readonly FinalCiCheck[];
  /** 失敗した検査が属するrunの現在の状態。読めなかったrunは含めない */
  runs: ReadonlyMap<number, FinalCiRun>;
  record: FinalCiRecord | null;
  /** 自動で再実行してはいけない理由（`findFinalCiRerunBlock`） */
  block: FinalCiStopReason | null;
}): FinalCiDecision {
  const record = input.record?.headSha === input.headSha ? input.record : null;
  if (record?.failure) return { action: "wait" };
  // 実行中の検査が残る間は待つ（実行中のrunは再実行できず、後から失敗するジョブも1回の再実行に含める）
  if (input.checks.some((c) => c.status !== "completed")) return { action: "wait" };
  const failed = failedFinalCiChecks(input.checks);
  if (failed.length === 0 || failed.some((c) => c.runId === null)) return { action: "stop", reason: "not_rerunnable" };
  const runIds = [...new Set(failed.map((c) => c.runId as number))];
  if (runIds.some((id) => !input.runs.has(id))) return { action: "wait" };
  if (runIds.some((id) => input.runs.get(id)!.status !== "completed")) return { action: "wait" };

  if (!record) return input.block ? { action: "stop", reason: input.block } : { action: "rerun", runIds };

  // 検査一覧の反映が遅れて、runは成功しているのに古い失敗が見えることがある
  const unsettled = runIds.filter((id) => input.runs.get(id)!.conclusion !== "success");
  if (unsettled.length === 0) return { action: "wait" };
  const stale = unsettled.filter((id) => {
    const requested = record.runs.find((r) => r.id === id);
    return requested !== undefined && input.runs.get(id)!.attempt <= requested.attempt;
  });
  if (stale.length < unsettled.length) return { action: "stop", reason: "failed_again" };
  const waited = record.requestedAt ? input.now.getTime() - new Date(record.requestedAt).getTime() : Infinity;
  return waited < FINAL_CI_RERUN_START_TIMEOUT_MS ? { action: "wait" } : { action: "stop", reason: "rerun_not_started" };
}

/** 停止の理由と失敗した検査の名前（通知・系列の停止理由に添える） */
export function describeFinalCiFailure(failure: FinalCiFailure): string {
  const names = failure.checks.map((c) => c.name);
  const listed = names.slice(0, 5).join("、") + (names.length > 5 ? ` ほか${names.length - 5}件` : "");
  return [listed, FINAL_CI_STOP_LABEL[failure.reason]].filter(Boolean).join("：");
}
