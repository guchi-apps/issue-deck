/**
 * CIのチェック一覧を、画面で読める「ワークフローごとの内訳」へ分ける（#6537）。
 *
 * 同じhead commitには`push`と`pull_request`の2本の実行が付くことがあるため、**同じワークフローの
 * 同名ジョブは1行にまとめる**（失敗＞実行中＞待ち＞中止＞成功＞スキップ。失敗を隠さない）。
 * 中止はPRのCI状態・公開の点検と同じく合格にしない。
 */
import { VERSION_TAG_CHECK_NAME } from "@/lib/publish-flow/types";
import {
  resolveCheckState,
  type RollupCiCheckLike,
  type WorkflowRunJobState,
} from "@/lib/workflow-run-progress";

export type CiCheckWithWorkflow = RollupCiCheckLike & { workflowName?: string | null };

export type CiGroupState = "failed" | "running" | "done" | "ignored";

export type CiWorkflowGroup = {
  /** ワークフロー名。取れないチェックは「CI」にまとめる */
  title: string;
  /** 合否に数えるチェック（同名は1行） */
  checks: CiCheckWithWorkflow[];
  /** 版上げ前のため合否に数えない、失敗した版タグ検査があるか */
  ignoredVersionTag: boolean;
  /** 現在ステップと見込み時間を引くrun。実行中・失敗のジョブがあるrunを優先する */
  runId: number | null;
  state: CiGroupState;
};

const STATE_PRIORITY: Record<WorkflowRunJobState, number> = {
  failure: 0,
  running: 1,
  queued: 2,
  cancelled: 3,
  success: 4,
  skipped: 5,
};

export function groupCiChecks(
  checks: readonly CiCheckWithWorkflow[],
  options: { beforeVersionBump?: boolean } = {},
): CiWorkflowGroup[] {
  const byTitle = new Map<string, CiCheckWithWorkflow[]>();
  for (const check of checks) {
    const title = check.workflowName || "CI";
    byTitle.set(title, [...(byTitle.get(title) ?? []), check]);
  }

  const groups = [...byTitle].map(([title, all]): CiWorkflowGroup => {
    const ignored = (check: CiCheckWithWorkflow) =>
      Boolean(options.beforeVersionBump) &&
      check.name === VERSION_TAG_CHECK_NAME &&
      resolveCheckState(check) === "failure";
    const counted = all.filter((check) => !ignored(check));
    const sorted = [...counted].sort(
      (a, b) => STATE_PRIORITY[resolveCheckState(a)] - STATE_PRIORITY[resolveCheckState(b)],
    );
    const runId = sorted[0]?.runId ?? null;
    // 同じ状態どうしなら代表のrunの行を残す（現在ステップはそのrunのジョブ名で突き合わせるため）
    const byName = new Map<string, CiCheckWithWorkflow>();
    for (const check of counted) {
      const current = byName.get(check.name);
      if (!current) {
        byName.set(check.name, check);
        continue;
      }
      const diff = STATE_PRIORITY[resolveCheckState(check)] - STATE_PRIORITY[resolveCheckState(current)];
      if (diff < 0 || (diff === 0 && check.runId === runId)) byName.set(check.name, check);
    }
    const unique = [...byName.values()];
    const states = unique.map(resolveCheckState);
    return {
      title,
      checks: unique,
      ignoredVersionTag: counted.length !== all.length,
      runId,
      state:
        unique.length === 0
          ? "ignored"
          : states.includes("failure")
            ? "failed"
            : states.includes("running") || states.includes("queued")
              ? "running"
              : states.includes("cancelled")
                ? "failed"
                : "done",
    };
  });

  const order: Record<CiGroupState, number> = { failed: 0, running: 1, done: 2, ignored: 3 };
  return groups.sort((a, b) => order[a.state] - order[b.state]);
}

export type CiSummaryLine = { tone: "failed" | "running"; workflow: string; text: string };

/** 一覧に出すジョブ名の上限。超えるぶんは「ほかN件」 */
const NAME_LIMIT = 3;

function joinNames(names: string[]): string {
  const shown = names.slice(0, NAME_LIMIT).join("・");
  return names.length > NAME_LIMIT ? `${shown} ほか${names.length - NAME_LIMIT}件` : shown;
}

/** 「CI：test・build を実行中（2/5完了）」の1行。失敗・実行中・中止のどれも無ければnull */
export function summarizeCiChecks(checks: readonly CiCheckWithWorkflow[], options: { beforeVersionBump?: boolean } = {}): CiSummaryLine | null {
  const groups = groupCiChecks(checks, options);
  const jobs = groups.flatMap((group) =>
    group.checks.map((check) => ({ workflow: group.title, name: check.name, state: resolveCheckState(check) })),
  );
  const workflowOf = (list: typeof jobs) => {
    const names = new Set(list.map((job) => job.workflow));
    return names.size === 1 ? [...names][0] : "CI";
  };
  const failed = jobs.filter((job) => job.state === "failure");
  if (failed.length > 0) {
    return { tone: "failed", workflow: workflowOf(failed), text: `${joinNames(failed.map((j) => j.name))} が失敗` };
  }
  const active = jobs.filter((job) => job.state === "running" || job.state === "queued");
  if (active.length === 0) {
    const cancelled = jobs.filter((job) => job.state === "cancelled");
    if (cancelled.length === 0) return null;
    return { tone: "failed", workflow: workflowOf(cancelled), text: `${joinNames(cancelled.map((j) => j.name))} が中止` };
  }
  // スキップは進み具合に数えない
  const counted = jobs.filter((job) => job.state !== "skipped");
  const progress = `（${counted.length - active.length}/${counted.length}完了）`;
  const running = active.filter((job) => job.state === "running");
  return running.length > 0
    ? { tone: "running", workflow: workflowOf(running), text: `${joinNames(running.map((j) => j.name))} を実行中${progress}` }
    : { tone: "running", workflow: workflowOf(active), text: `開始待ち${progress}` };
}
