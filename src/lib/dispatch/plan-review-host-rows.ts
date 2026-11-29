import {
  isActiveDispatchJobStatus,
  PLAN_REVIEW_TAKEOVER_QUEUED_MS,
  readDispatchAgent,
  resolvePlanReviewJobPhase,
  resolvePlanReviewRejection,
  type DispatchHostView,
  type DispatchJobView,
} from "@/lib/dispatch/dispatch-job";
import { formatDispatchHostName } from "@/lib/dispatch/host-label";
import { formatLaunchHoldMetric } from "@/lib/dispatch/host-metrics";
import type { DispatchPlanReviewSession } from "@/lib/dispatch/plan-review-session";

/**
 * 実行状況のホストカードに出す、計画レビュー（G1）の1行（#5655）。
 *
 * - `queued`: そのホスト宛てに積まれ、まだpollerが取りに来ていない
 * - `reviewing`: 起動済みで、指摘コメントがまだ届いていない
 */
export type PlanReviewHostRow = {
  key: string;
  repositoryFullName: string;
  issueNumber: number;
  issueTitle: string | null;
  issueId: string | null;
  state: "queued" | "reviewing";
  /** 行のもとになったジョブ。tmuxの写しにしか無い（ジョブが一覧に無い）ときは`null` */
  job: DispatchJobView | null;
  /** 起動待ちは積んだ時刻、レビュー中は起動した時刻。分からなければ`null` */
  since: string | null;
};

function rowKey(repositoryFullName: string, issueNumber: number): string {
  return `${repositoryFullName}#${issueNumber}`;
}

/**
 * 計画レビューが実際に動く（動いた）ホスト（#5722）。別のホストが引き取ったものは`claimedByHost`、
 * まだ誰も取っていないものは宛先（`targetHost`）。実行状況はこのホストのカードに出す
 */
export function planReviewRunningHost(job: Pick<DispatchJobView, "targetHost" | "claimedByHost">): string {
  return job.claimedByHost ?? job.targetHost;
}

/** 別のホストが引き取った計画レビューに添える「◯◯から移動」（#5722）。引き取っていなければ`null` */
export function describePlanReviewMovedFrom(
  job: Pick<DispatchJobView, "targetHost" | "claimedByHost">,
): string | null {
  if (!job.claimedByHost || job.claimedByHost === job.targetHost) return null;
  return `${formatDispatchHostName(job.targetHost)}から移動`;
}

function reviewStartedAt(job: DispatchJobView): string | null {
  return job.startedAt ?? job.claimedAt ?? job.finishedAt;
}

/**
 * そのホストの計画レビューの行を組む（#5655）。
 *
 * **行はジョブの状態から作り、pollerが申告するtmuxの写し（`planReviewSessions`）は補助にする。**
 * 写しはpollerの申告周期（約1分45秒）でしか更新されないため、1分足らずで終わるレビューは
 * 一度も写しに載らず、実行状況に何も出なかった。起動待ち（`QUEUED`）も写しには載らない。
 *
 * - 起動待ちは`status === "QUEUED"`で選び、**経過時間では外さない**。10分を超えた起動待ち
 *   （`queued_overdue`）もまだ起動していないレビューで、消すとどこにも出なくなる
 * - レビュー中は`resolvePlanReviewJobPhase`が`creating`を返し、指摘（`reviewPostedAt`）が
 *   まだ届いていないもの。届いたら、採否の判定を待たずにこの行は外す（もう書き終えている）
 * - 同じIssueのジョブが複数あれば新しいものだけを見る（古いジョブの残りで行を出さない）
 * - 写しにだけあるもの（ジョブが一覧から落ちた・古いpoller）も「レビュー中」として足す
 */
export function selectHostPlanReviewRows(params: {
  host: Pick<DispatchHostView, "name" | "planReviewSessions">;
  jobs: readonly DispatchJobView[];
  now: Date;
}): PlanReviewHostRow[] {
  const { host, jobs, now } = params;
  const latest = new Map<string, DispatchJobView>();
  for (const job of jobs) {
    if (job.kind !== "PLAN_REVIEW" || planReviewRunningHost(job) !== host.name) continue;
    const key = rowKey(job.repositoryFullName, job.issueNumber);
    const current = latest.get(key);
    if (!current || job.createdAt > current.createdAt) latest.set(key, job);
  }

  const rows = new Map<string, PlanReviewHostRow>();
  for (const [key, job] of latest) {
    const base = {
      key,
      repositoryFullName: job.repositoryFullName,
      issueNumber: job.issueNumber,
      issueTitle: job.issueTitle,
      issueId: job.issueId,
      job,
    };
    if (job.status === "QUEUED") {
      rows.set(key, { ...base, state: "queued", since: job.createdAt });
      continue;
    }
    if (job.reviewPostedAt) continue;
    if (
      isActiveDispatchJobStatus(job.status) ||
      resolvePlanReviewJobPhase(job, now) === "creating"
    ) {
      rows.set(key, { ...base, state: "reviewing", since: reviewStartedAt(job) });
    }
  }

  for (const session of host.planReviewSessions ?? []) {
    const key = rowKey(session.repositoryFullName, session.issueNumber);
    const existing = rows.get(key);
    if (existing) {
      // 写しに出ている＝実際に走っている。ジョブ側の題名が引けていなければ写しの方で補う
      rows.set(key, {
        ...existing,
        state: "reviewing",
        issueTitle: existing.issueTitle ?? session.issueTitle,
        issueId: existing.issueId ?? session.issueId,
      });
      continue;
    }
    rows.set(key, fromSession(key, session, latest.get(key) ?? null));
  }

  // レビュー中を上に、それぞれ古い順（起動待ちは積んだ順＝取りに来る順）
  return [...rows.values()].sort(
    (a, b) =>
      (a.state === b.state ? 0 : a.state === "reviewing" ? -1 : 1) ||
      (a.since ?? "").localeCompare(b.since ?? ""),
  );
}

function fromSession(
  key: string,
  session: DispatchPlanReviewSession,
  job: DispatchJobView | null,
): PlanReviewHostRow {
  return {
    key,
    repositoryFullName: session.repositoryFullName,
    issueNumber: session.issueNumber,
    issueTitle: session.issueTitle ?? job?.issueTitle ?? null,
    issueId: session.issueId ?? job?.issueId ?? null,
    state: "reviewing",
    job,
    since: job ? reviewStartedAt(job) : null,
  };
}

/**
 * 起動待ちの計画レビューが進まない理由（#5655）。分からなければ`null`。
 *
 * **実装の順番待ちの`describeDispatchJobWaitReason`は使わない。** 計画レビューはセッション本数の
 * 上限（`liveSessions/maxSessions`）に数えない別枠なので、そちらの「上限に達しているため」は
 * 当てはまらない。pollerが起動ジョブそのものを取りに行かない`launchHold`だけを理由に出す。
 */
export function describePlanReviewWaitReason(
  host: Pick<DispatchHostView, "online" | "launchHold">,
): string | null {
  if (!host.online) return "ホストが応答していないため";
  if (host.launchHold) return `${formatLaunchHoldMetric(host.launchHold)}のため`;
  return null;
}

/** 宛先ホストが一覧に無い計画レビュー（どのホストのカードにも載らないもの。#5655） */
export function selectPlanReviewsWithoutHost(
  planReviews: readonly DispatchJobView[],
  hosts: readonly Pick<DispatchHostView, "name">[],
): DispatchJobView[] {
  const names = new Set(hosts.map((host) => host.name));
  return planReviews.filter((job) => !names.has(planReviewRunningHost(job)));
}

/**
 * 起動待ちの計画レビューを、別のホストが引き取る見込み（#5722）。見込みが無ければ`null`。
 *
 * 判定は払い出し（`canTakeOverPlanReview`）と同じ向きで、引き取れるのは宛先以外で、自分は起動を
 * 見送っておらず、そのリポジトリとエージェントで計画レビューを起こせるホスト。**宛先が見送り中か
 * 応答していなければ次の巡で、そうでなければ積んでから2分を過ぎたら**引き取られる。
 */
export function describePlanReviewTakeover(params: {
  job: Pick<DispatchJobView, "targetHost" | "repositoryFullName" | "agent" | "createdAt">;
  targetHost: Pick<DispatchHostView, "online" | "launchHold">;
  hosts: readonly (Pick<
    DispatchHostView,
    "name" | "online" | "launchHold" | "planReviewCapable" | "repositories"
  > &
    Partial<Pick<DispatchHostView, "codexCapable" | "planReviewAgentCapable">>)[];
  now: Date;
}): string | null {
  const { job, targetHost, hosts, now } = params;
  const takerExists = hosts.some(
    (host) =>
      host.name !== job.targetHost &&
      !host.launchHold &&
      resolvePlanReviewRejection({
        host,
        repositoryFullName: job.repositoryFullName,
        hasActiveJob: false,
        agent: readDispatchAgent(job.agent),
      }) === null,
  );
  if (!takerExists) return null;
  const waited = now.getTime() - new Date(job.createdAt).getTime();
  if (!targetHost.online || targetHost.launchHold || waited >= PLAN_REVIEW_TAKEOVER_QUEUED_MS) {
    return "空いている別のホストが引き取ります";
  }
  return "2分を過ぎたら空いている別のホストが引き取ります";
}
