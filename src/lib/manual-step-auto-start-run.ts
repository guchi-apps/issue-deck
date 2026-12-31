import type { DispatchHost, ManualStepAutoStart } from "@prisma/client";

import { db } from "@/lib/db";
import { isDispatchHostOnline, sortDispatchHostsByPriority } from "@/lib/dispatch/dispatch-job";
import { resolveInstallationToken } from "@/lib/dispatch/installation-token";
import { withGithubApiFeature } from "@/lib/github/api-usage";
import { MANUAL_STEP_LABEL } from "@/lib/github/approval-labels";
import { dbIssueToDisplayIssue } from "@/lib/github/issue-mapper";
import { GithubApiError } from "@/lib/github/issues-api";
import { fetchPullRequestInProduction } from "@/lib/github/pull-request-in-production";
import { fetchPullRequest } from "@/lib/github/pull-requests-api";
import { isTrustedGithubAuthor } from "@/lib/github/trusted-author";
import { parseRepositoryFullName } from "@/lib/local-session";
import {
  AUTO_START_MAX_ALIVE_SESSIONS,
  AUTO_START_MAX_ATTEMPTS,
  AUTO_START_RETRY_MS,
  isAutomationSessionWorking,
  resolveAutoStartReadiness,
  resolveManualStepAutomation,
  type AutoStartReadiness,
} from "@/lib/manual-step-auto-start";
import { extractManualStepReferences } from "@/lib/manual-step-prerequisites";
import { extractLinkedIssueNumber } from "@/lib/pull-request-list";
import type { Issue, ManualStepAutomation } from "@/types/issue";
import type { IssuePullRequest } from "@/types/pull-request";

/**
 * 手作業Issueの自動起動（#6678）のうち、DB・GitHubに触る部分。
 *
 * - `sweepManualStepAutoStart` … pollerの巡回（`POST /api/dispatch/claim`）への相乗りで、
 *   前提がそろったものを**1回に1件だけ**起動する。常駐プロセスは置かない
 * - `loadManualStepAutomation` … 一覧・件数・通知・集計が読む「自動で進行中か、人の番か」
 */

/** 巡回の間隔。複数のホストがほぼ同時に来ても、この間に動くのは1回だけ */
const SWEEP_INTERVAL_MS = 60 * 1000;
/** 前提を確かめられなかったものを、次に確かめ直すまでの間隔（GitHub APIを使うため） */
const BLOCKED_RECHECK_MS = 10 * 60 * 1000;
/** 一覧の表示で、ホストの一時的な不在（再起動など）を「自動で始められない」と見せない長さ */
const HOST_ABSENCE_GRACE_MS = 30 * 60 * 1000;

const keyOf = (target: { repositoryFullName: string; issueNumber: number }) =>
  `${target.repositoryFullName}#${target.issueNumber}`;
const issueKey = (issue: Issue) => `${issue.repositoryFullName}#${issue.number}`;

async function isAutoStartEnabled(): Promise<boolean> {
  const row = await db.appSetting.findUnique({
    where: { id: 1 },
    select: { manualStepAutoStartEnabled: true },
  });
  return row?.manualStepAutoStartEnabled ?? true;
}

/** 承認フックを必ず掛けられるホストだけ */
function findCapableHosts(): Promise<DispatchHost[]> {
  return db.dispatchHost.findMany({
    where: { manualStepSessionCapable: true, manualStepApprovalCapable: true },
  });
}

/** 手作業Issueが前提・起点・親として指しているIssueを引く */
async function loadReferencedIssues(targets: readonly Issue[]): Promise<Issue[]> {
  const numbers = new Map<string, Set<number>>();
  const add = (reference: { repositoryFullName: string; number: number }) => {
    const set = numbers.get(reference.repositoryFullName) ?? new Set<number>();
    numbers.set(reference.repositoryFullName, set.add(reference.number));
  };
  for (const issue of targets) {
    extractManualStepReferences(issue.body, issue.repositoryFullName, issue.number, {
      includeOrigin: true,
    }).forEach(add);
    if (issue.hierarchy?.parent) add(issue.hierarchy.parent);
  }
  return loadIssues(numbers);
}

async function loadIssues(numbers: ReadonlyMap<string, ReadonlySet<number>>): Promise<Issue[]> {
  if (numbers.size === 0) return [];
  const rows = await db.issue.findMany({
    where: {
      OR: [...numbers].map(([fullName, set]) => ({ repository: { fullName }, number: { in: [...set] } })),
    },
    include: { labels: { orderBy: { id: "asc" } }, repository: true },
  });
  return rows.map((row) => dbIssueToDisplayIssue(row.repository, row));
}

/** 判定に使う周辺の状態を、Issueの件数によらず一定の本数の問い合わせで集める */
async function loadSignals(targets: readonly Issue[], now: Date) {
  const where = {
    repositoryFullName: { in: [...new Set(targets.map((issue) => issue.repositoryFullName))] },
    issueNumber: { in: [...new Set(targets.map((issue) => issue.number))] },
  };
  const waiting = { ...where, status: "WAITING" as const, expiresAt: { gt: now } };
  const select = { repositoryFullName: true, issueNumber: true } as const;
  const [records, sessions, approvals, questions, plans, dependencyWaits, jobs, snoozes, authors] = await Promise.all([
    db.manualStepAutoStart.findMany({ where }),
    db.dispatchSession.findMany({ where: { ...where, state: "ALIVE" }, orderBy: { lastReportedAt: "asc" } }),
    db.manualStepCommandApproval.findMany({ where: waiting, select }),
    db.sessionQuestionRequest.findMany({ where: waiting, select }),
    db.sessionPlanRequest.findMany({ where: waiting, select }),
    db.sessionDependencyWait.findMany({
      where: { ...where, status: { in: ["WAITING", "RESUME_REQUESTED", "RESUME_SENT"] } },
      select,
    }),
    db.dispatchJob.findMany({
      where: { ...where, kind: "MANUAL_STEP_SESSION", activeKey: { not: null } },
      select,
    }),
    db.snoozedItem.findMany({
      where: {
        kind: "ISSUE",
        number: where.issueNumber,
        repository: { fullName: where.repositoryFullName },
        OR: [{ until: null }, { until: { gt: now } }],
      },
      select: { number: true, repository: { select: { fullName: true } } },
    }),
    db.issue.findMany({
      where: { githubIssueId: { in: targets.map((issue) => BigInt(issue.id)) } },
      select: { githubIssueId: true, authorLogin: true, authorAssociation: true },
    }),
  ]);
  return {
    records: new Map(records.map((row) => [keyOf(row), row])),
    // 同じIssueに複数あれば、最後に報告されたものが残る
    sessions: new Map(sessions.map((row) => [keyOf(row), row])),
    waiting: new Set([...approvals, ...questions, ...plans].map(keyOf)),
    dependencyWaits: new Set(dependencyWaits.map(keyOf)),
    jobs: new Set(jobs.map(keyOf)),
    snoozed: new Set(snoozes.map((row) => `${row.repository.fullName}#${row.number}`)),
    // 公開リポジトリでは誰でも手作業を名乗るIssueを立てられる
    trusted: new Set(
      authors
        .filter((row) => isTrustedGithubAuthor({ login: row.authorLogin, association: row.authorAssociation }))
        .map((row) => String(row.githubIssueId)),
    ),
  };
}

/**
 * openな手作業Issueが自動で進んでいるかを返す（キーは`Issue.id`）。
 *
 * @param issues 手作業Issue。それ以外は無視する
 * @param known 前提を引く母集団。持っていなければ省略すると、必要なIssueだけをDBから引く
 */
export async function loadManualStepAutomation(
  issues: readonly Issue[],
  known?: Issue[],
  now: Date = new Date(),
): Promise<Map<string, ManualStepAutomation>> {
  const result = new Map<string, ManualStepAutomation>();
  const targets = issues.filter(
    (issue) => issue.state === "open" && issue.labels.some((label) => label.name === MANUAL_STEP_LABEL),
  );
  if (targets.length === 0) return result;

  const [enabled, hosts, signals, references] = await Promise.all([
    isAutoStartEnabled(),
    findCapableHosts(),
    loadSignals(targets, now),
    known ?? loadReferencedIssues(targets),
  ]);
  const available =
    enabled && hosts.some((host) => now.getTime() - host.lastSeenAt.getTime() < HOST_ABSENCE_GRACE_MS);

  for (const issue of targets) {
    const key = issueKey(issue);
    const automation = resolveManualStepAutomation({
      now,
      session: signals.sessions.get(key) ?? null,
      hasWaitingRequest: signals.waiting.has(key),
      hasDependencyWait: signals.dependencyWaits.has(key),
      hasActiveJob: signals.jobs.has(key),
      record: signals.records.get(key) ?? null,
      autoStartAvailable: available && signals.trusted.has(issue.id) && !signals.snoozed.has(key),
      readiness: () => resolveAutoStartReadiness(issue, references),
    });
    if (automation) result.set(issue.id, automation);
  }
  return result;
}

export type ManualStepAutoStartResult = { started: string | null; reason: string };

/** 自動起動を1歩進める。**起動するのは1回に1件まで** */
export async function sweepManualStepAutoStart(now: Date = new Date()): Promise<ManualStepAutoStartResult> {
  const idle = (reason: string): ManualStepAutoStartResult => ({ started: null, reason });
  if (!(await reserveSweep(now))) return idle("間隔が来ていない");

  await settleStartingRecords(now);

  const [hosts, targets] = await Promise.all([findCapableHosts(), loadOpenManualStepIssues()]);
  const host = sortDispatchHostsByPriority(hosts).find((candidate) => isDispatchHostOnline(candidate.lastSeenAt, now));
  if (!host) return idle("対応するホストがオンラインではない");
  if (targets.length === 0) return idle("対象が無い");

  const [signals, references] = await Promise.all([loadSignals(targets, now), loadReferencedIssues(targets)]);
  const known = [...targets, ...references];

  const candidates: { issue: Issue; record: ManualStepAutoStart | null }[] = [];
  for (const issue of targets) {
    const key = issueKey(issue);
    const record = signals.records.get(key) ?? null;
    if (record && record.status !== "PENDING" && record.status !== "BLOCKED") continue;
    if (!signals.trusted.has(issue.id) || signals.snoozed.has(key)) continue;
    if (signals.jobs.has(key) || signals.sessions.has(key)) continue;
    // 確かめ直すのは間隔を置いてから。前提そのものが変わっていれば（`waiting`・`ready`）すぐ反映する
    let readiness: AutoStartReadiness = resolveAutoStartReadiness(issue, known);
    let rechecked = false;
    if (readiness.state === "blocked") {
      const checked = record !== null && now.getTime() - record.updatedAt.getTime() < BLOCKED_RECHECK_MS;
      if (checked && record.status === "BLOCKED") continue;
      if (checked) {
        readiness = { state: "ready" };
      } else {
        readiness = await resolveWithPullRequests(issue, known, readiness);
        rechecked = true;
      }
    }
    if (readiness.state === "waiting") {
      if (record) await db.manualStepAutoStart.delete({ where: { id: record.id } });
      continue;
    }
    if (readiness.state === "blocked") {
      await saveRecord(issue, { status: "BLOCKED", message: readiness.message });
      continue;
    }
    candidates.push({
      issue,
      record: record?.status === "PENDING" && !rechecked ? record : await saveRecord(issue, { status: "PENDING", message: null }),
    });
  }

  // 人・以前の版が既に起動したことのあるものは、自動では起こし直さない
  const startable: typeof candidates = [];
  for (const candidate of candidates) {
    if (await hasStartedBefore(candidate.issue)) {
      await saveRecord(candidate.issue, { status: "STARTED", message: null });
    } else if (!isInRetryWait(candidate.record, now)) {
      startable.push(candidate);
    }
  }
  if (startable.length === 0) return idle("起動できるものが無い");

  const busy = await describeBusy(signals, now);
  if (busy) return idle(busy);

  // `jobs.ts`はGitHub Appの認証情報を読み込み時に要求するため、使うときだけ読む（`pending-dispatch.ts`と同じ理由）
  const { enqueueManualStepSessionJob, readAgentDispatchPauseState } = await import("@/lib/dispatch/jobs");
  if ((await readAgentDispatchPauseState()).claude) return idle("Claudeの新規実行が止まっている");

  const { issue } = startable.sort((a, b) => a.issue.createdAt.localeCompare(b.issue.createdAt))[0];
  const enqueued = await enqueueManualStepSessionJob({
    repositoryFullName: issue.repositoryFullName,
    issueNumber: issue.number,
    hostName: host.name,
    requestedByUserId: null,
    now,
  });
  // 積む前に断られたのは起動の失敗ではない（直前に人が起動したなど）。次の巡回で見直す
  if (!enqueued.ok) return idle(enqueued.message);
  await saveRecord(issue, { status: "STARTING", jobId: enqueued.job.id, startedAt: now, message: null });
  return { started: issueKey(issue), reason: "" };
}

/** 巡回の席を取る。条件付きの更新なので、同時に来ても通るのは1つだけ */
async function reserveSweep(now: Date): Promise<boolean> {
  const reserved = await db.appSetting.updateMany({
    where: {
      id: 1,
      manualStepAutoStartEnabled: true,
      OR: [
        { manualStepAutoStartSweptAt: null },
        { manualStepAutoStartSweptAt: { lt: new Date(now.getTime() - SWEEP_INTERVAL_MS) } },
      ],
    },
    data: { manualStepAutoStartSweptAt: now },
  });
  if (reserved.count > 0) return true;
  // 設定を一度も保存していない環境には行が無い。作るだけにして、次の巡回から動かす
  await db.appSetting.upsert({ where: { id: 1 }, create: { id: 1 }, update: {} });
  return false;
}

/** 積んだ起動ジョブの結果を記録へ反映する */
async function settleStartingRecords(now: Date): Promise<void> {
  const records = await db.manualStepAutoStart.findMany({ where: { status: "STARTING" } });
  for (const record of records) {
    const job = record.jobId
      ? await db.dispatchJob.findUnique({
          where: { id: record.jobId },
          select: { status: true, message: true, claimedAt: true, activeKey: true },
        })
      : null;
    if (job?.activeKey) continue;
    const update = (data: Partial<Pick<ManualStepAutoStart, "status" | "attempts" | "message" | "startedAt">>) =>
      db.manualStepAutoStart.updateMany({ where: { id: record.id, status: "STARTING" }, data });

    if (job?.status === "SUCCEEDED" || job?.status === "SKIPPED") {
      await update({ status: "STARTED", startedAt: now });
    } else if (job?.status === "CANCELED") {
      await update({ status: "GAVE_UP", message: "自動の起動が取り消されました。必要なら画面から起動してください。" });
    } else if (job && job.claimedAt === null) {
      // 一括停止・利用枠切れなどで、受け取られないまま期限が切れた。失敗には数えない
      await update({ status: "PENDING" });
    } else {
      const attempts = record.attempts + 1;
      await update(
        attempts >= AUTO_START_MAX_ATTEMPTS
          ? {
              status: "GAVE_UP",
              attempts,
              message: `セッションを${attempts}回起動できませんでした${job?.message ? `（${job.message.slice(0, 300)}）` : ""}。`,
            }
          : { status: "PENDING", attempts },
      );
    }
  }
}

async function loadOpenManualStepIssues(): Promise<Issue[]> {
  const rows = await db.issue.findMany({
    where: {
      state: "OPEN",
      repository: { archived: false },
      labels: { some: { name: MANUAL_STEP_LABEL } },
    },
    include: { labels: { orderBy: { id: "asc" } }, repository: true },
    orderBy: { githubCreatedAt: "asc" },
    take: 200,
  });
  return rows.map((row) => dbIssueToDisplayIssue(row.repository, row));
}

const isInRetryWait = (record: ManualStepAutoStart | null, now: Date) =>
  record !== null && record.attempts > 0 && now.getTime() - record.updatedAt.getTime() < AUTO_START_RETRY_MS;

async function hasStartedBefore(issue: Issue): Promise<boolean> {
  const where = { repositoryFullName: issue.repositoryFullName, issueNumber: issue.number };
  const [job, session, run] = await Promise.all([
    db.dispatchJob.findFirst({
      where: { ...where, kind: "MANUAL_STEP_SESSION", status: { in: ["SUCCEEDED", "SKIPPED"] } },
      select: { id: true },
    }),
    db.dispatchSession.findFirst({ where, select: { id: true } }),
    // 「承認してN件を自動実行」で進めているもの
    db.manualStepRun.findFirst({ where: { ...where, status: "RUNNING" }, select: { id: true } }),
  ]);
  return job !== null || session !== null || run !== null;
}

/** いま新しく起動しない理由。人の答えを待つセッションは「作業中」に数えない */
async function describeBusy(
  signals: Awaited<ReturnType<typeof loadSignals>>,
  now: Date,
): Promise<string | null> {
  const activeJob = await db.dispatchJob.findFirst({
    where: { kind: "MANUAL_STEP_SESSION", activeKey: { not: null } },
    select: { id: true },
  });
  if (activeJob) return "別の手作業セッションを起動している";
  for (const [key, session] of signals.sessions) {
    if (isAutomationSessionWorking(session, signals.waiting.has(key), now)) return "別の手作業を進めている";
  }
  const records = await db.manualStepAutoStart.findMany({
    where: { status: "STARTED" },
    select: { repositoryFullName: true, issueNumber: true },
  });
  if (records.length === 0) return null;
  const started = new Set(records.map(keyOf));
  const alive = await db.dispatchSession.findMany({
    where: { state: "ALIVE", issueNumber: { in: records.map((record) => record.issueNumber) } },
    select: { repositoryFullName: true, issueNumber: true },
  });
  return new Set(alive.map(keyOf).filter((key) => started.has(key))).size >= AUTO_START_MAX_ALIVE_SESSIONS
    ? "自動で起動したセッションが上限まで残っている"
    : null;
}

function saveRecord(
  issue: Issue,
  data: Partial<Pick<ManualStepAutoStart, "status" | "message" | "jobId" | "startedAt">>,
): Promise<ManualStepAutoStart> {
  const target = { repositoryFullName: issue.repositoryFullName, issueNumber: issue.number };
  return db.manualStepAutoStart.upsert({
    where: { repositoryFullName_issueNumber: target },
    create: { ...target, ...data },
    update: data,
  });
}

/** Issueとして見つからなかった番号を、PRとして確かめ直す */
async function resolveWithPullRequests(
  issue: Issue,
  known: Issue[],
  blocked: Extract<AutoStartReadiness, { state: "blocked" }>,
): Promise<AutoStartReadiness> {
  const parsed = parseRepositoryFullName(issue.repositoryFullName);
  if (!parsed || blocked.numbers.length === 0 || blocked.numbers.length > 10) return blocked;
  try {
    const pullRequests = await withGithubApiFeature("pull_request_ci", async () => {
      const token = await resolveInstallationToken(issue.repositoryFullName);
      if (!token) return [];
      const fetched: IssuePullRequest[] = [];
      for (const number of blocked.numbers) {
        const pullRequest = await fetchPullRequest(parsed.owner, parsed.repo, number, token).catch((error) => {
          if (error instanceof GithubApiError && error.status === 404) return null;
          throw error;
        });
        if (!pullRequest) continue;
        fetched.push({
          number,
          htmlUrl: pullRequest.html_url,
          title: pullRequest.title,
          state: pullRequest.state === "closed" ? "closed" : "open",
          draft: pullRequest.draft,
          merged: pullRequest.merged,
          baseRef: pullRequest.base.ref,
          inProduction:
            pullRequest.base.ref === "develop" ? await fetchPullRequestInProduction(parsed, pullRequest, token) : null,
          linkedIssueNumber: extractLinkedIssueNumber({
            headRef: pullRequest.head.ref,
            title: pullRequest.title,
            body: pullRequest.body,
          }),
        } as IssuePullRequest);
      }
      return fetched;
    });
    const linked = new Set(
      pullRequests.flatMap((pullRequest) => (pullRequest.linkedIssueNumber === null ? [] : [pullRequest.linkedIssueNumber])),
    );
    const linkedIssues = linked.size > 0 ? await loadIssues(new Map([[issue.repositoryFullName, linked]])) : [];
    const resolved = resolveAutoStartReadiness(issue, [...known, ...linkedIssues], pullRequests);
    // 一覧はPRを引かないので、待っている間も理由を残して見えるようにする
    return resolved.state === "waiting"
      ? { state: "blocked", message: "前提のPull Requestが反映されるのを待っています。反映されると自動で始めます。", numbers: [] }
      : resolved;
  } catch (error) {
    console.error(`[manual-step-auto-start] 前提のPRを確かめられませんでした（${issueKey(issue)}）:`, error);
    return blocked;
  }
}
