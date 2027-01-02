import type { Prisma, SessionDependencyWait } from "@prisma/client";

import { db } from "@/lib/db";
import {
  applyScheduledVerification,
  buildDependencyResumeInstruction,
  DEPENDENCY_SELF_CHECK_TEXT,
  describeDependencySchedule,
  isScheduledSelfCheckResume,
  parseDependencyScheduleAction,
  type DependencyWaitSchedule,
  buildDependencyUrl,
  DEFAULT_IMPLEMENTATION_CONDITIONS,
  DEFAULT_INTEGRATION_BRANCH,
  isClosedWaitReviewCandidate,
  decideDependencyWait,
  detectLegacyHoldCandidate,
  evaluateConditions,
  formatDependencyRef,
  isActiveDependencyWaitStatus,
  parseDependencyRef,
  parseDependencyWaitStatus,
  DEPENDENCY_WAIT_CONDITIONS,
  DEPENDENCY_RESUME_AUTO_RETRY_DELAYS_MS,
  isTransientResumeFailure,
  nextDependencyResumeRetryAt,
  decideResumeRecovery,
  DEPENDENCY_RESUME_RECOVERY_INTERVAL_MS,
  type ConditionResult,
  type DependencyConditionRevision,
  type DependencyObservation,
  type ImplementationPrObservation,
  type DependencyRef,
  type DependencyWaitCondition,
  type DependencyWaitStatus,
  type DependencyWaitView,
} from "@/lib/dispatch/dependency-wait";
import { addCheckUserWithReason, removeCheckUserWithReason } from "@/lib/dispatch/check-user-labels";
import {
  DEPENDENCY_CONFIRM_MARKER,
  DEPENDENCY_RESUME_FAILED_MARKER,
  isSessionWorking,
  shouldClearConfirmCheckUser,
  shouldClearResumeFailureCheckUser,
} from "@/lib/dispatch/dependency-wait-check-user";
import { describeInstructionJobFailure } from "@/lib/dispatch/input-stash";
import { resolveInstallationToken } from "@/lib/dispatch/installation-token";
import { enqueueDispatchJob, enqueueSessionControlJob } from "@/lib/dispatch/jobs";
import { parseDispatchAgent } from "@/lib/dispatch/dispatch-job";
import { parseCodexLocalModel, parseJobClaudeModel, parseGeminiModel, parseLaunchEffort } from "@/lib/app-settings";
import { findDispatchSessionForIssue } from "@/lib/dispatch/sessions";
import type { DispatchSessionView } from "@/lib/dispatch/session-state";
import { defaultVerifyDeps } from "@/lib/execution-plan/register";
import { fetchBranchHeadSha } from "@/lib/github/branches-api";
import { GithubApiError } from "@/lib/github/github-api-error";
import { CHECK_USER_LABEL, checkUserReason, isCheckUserReasonLabel } from "@/lib/github/approval-labels";
import type { ConflictCheckUserTimelineEvent } from "@/lib/github/conflict-check-user-clear";
import { createComment, fetchIssueLabelNames, fetchIssueState, fetchIssueTimeline } from "@/lib/github/issues-api";
import { rerunAutoMergeForIssue } from "@/lib/github/pull-request-auto-merge-rerun-for-issue";
import { fetchPullRequestInProduction } from "@/lib/github/pull-request-in-production";
import { fetchPullRequest } from "@/lib/github/pull-requests-api";
import { reportProgressStatus } from "@/lib/github/report-progress";
import { parseRepositoryFullName } from "@/lib/local-session";

/** 巡回で同じ待ちを評価し直す最短間隔。GitHub APIの消費を抑え、重なった巡回を弾く */
export const DEPENDENCY_WAIT_SWEEP_INTERVAL_MS = 60 * 1000;
/** 再開の指示を送ってから、セッションが動き出したと確認できるまで待つ上限 */
export const DEPENDENCY_WAIT_RESUME_CONFIRM_TIMEOUT_MS = 10 * 60 * 1000;

/** 起こし直しの起動ジョブが取り込まれないまま、この時間を過ぎたら失敗にする（#6690） */
export const DEPENDENCY_WAIT_RELAUNCH_QUEUE_TIMEOUT_MS = 6 * 60 * 60 * 1000;

const AGENT_MARKER = "<!-- issue-deck-agent:implementer -->";

export function activeKeyFor(repositoryFullName: string, issueNumber: number): string {
  return `${repositoryFullName}#${issueNumber}`;
}

function parseConditions(value: unknown): DependencyWaitCondition[] {
  if (!Array.isArray(value)) return [];
  return value.filter((c): c is DependencyWaitCondition =>
    (DEPENDENCY_WAIT_CONDITIONS as readonly string[]).includes(c),
  );
}

function parseResults(value: unknown): ConditionResult[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (r): r is ConditionResult =>
      !!r && typeof r === "object" && typeof (r as ConditionResult).condition === "string",
  );
}

/** 行から依存先を取り出す。依存先を持たない日付待ち（#6742）ではnull */
function dependencyRefFromRow(row: SessionDependencyWait): DependencyRef | null {
  if (row.depRepository === null || row.depNumber === null || row.depKind === null) return null;
  return {
    repository: row.depRepository,
    number: row.depNumber,
    kind: row.depKind === "pr" ? "pr" : "issue",
  };
}

export function toDependencyWaitView(row: SessionDependencyWait): DependencyWaitView {
  const dependency = dependencyRefFromRow(row);
  return {
    id: row.id,
    repositoryFullName: row.repositoryFullName,
    issueNumber: row.issueNumber,
    dependency,
    dependencyUrl: dependency ? buildDependencyUrl(dependency) : "",
    conditions: parseConditions(row.conditions),
    reason: row.reason,
    status: parseDependencyWaitStatus(row.status) ?? "WAITING",
    source: row.source === "manual" ? "manual" : "session",
    results: parseResults(row.lastObservation),
    lastCheckedAt: row.lastCheckedAt?.toISOString() ?? null,
    lastError: row.lastError,
    failureReason: row.failureReason,
    resumeRequestedAt: row.resumeRequestedAt?.toISOString() ?? null,
    resumeSentAt: row.resumeSentAt?.toISOString() ?? null,
    resumedAt: row.resumedAt?.toISOString() ?? null,
    suspendedAt: row.suspendedAt?.toISOString() ?? null,
    scheduledAt: row.scheduledAt?.toISOString() ?? null,
    scheduledAction: parseDependencyScheduleAction(row.scheduledAction),
    autoRetryCount: row.autoRetryCount,
    nextAutoRetryAt:
      row.status === "RESUME_FAILED" ? (nextDependencyResumeRetryAt(row)?.toISOString() ?? null) : null,
    conditionHistory: parseConditionHistory(row.conditionHistory),
  };
}

function parseConditionHistory(value: unknown): DependencyConditionRevision[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (r): r is DependencyConditionRevision =>
      !!r && typeof r === "object" && typeof (r as DependencyConditionRevision).at === "string",
  );
}

/** 画面用: 待ち中のものと、直近に終わったもの（再開済み・失敗を数日は見せる） */
export async function listDependencyWaitViews(now: Date = new Date()): Promise<DependencyWaitView[]> {
  const since = new Date(now.getTime() - 3 * 24 * 60 * 60 * 1000);
  const rows = await db.sessionDependencyWait.findMany({
    where: { OR: [{ activeKey: { not: null } }, { updatedAt: { gte: since } }] },
    orderBy: { updatedAt: "desc" },
    take: 200,
  });
  return rows.map(toDependencyWaitView);
}

/**
 * 開発の統合ブランチ（#4570）。`develop`があればそれ、無ければリポジトリのデフォルトブランチ。
 * **mainへのマージをdevelopへのマージと取り違えないため**、評価側がPRのbaseと突き合わせる。
 */
export async function resolveIntegrationBranch(
  repositoryFullName: string,
  parsed: { owner: string; repo: string },
  token: string,
): Promise<string> {
  const develop = await fetchBranchHeadSha(parsed.owner, parsed.repo, DEFAULT_INTEGRATION_BRANCH, token);
  if (develop) return DEFAULT_INTEGRATION_BRANCH;
  const row = await db.repository.findFirst({ where: { fullName: repositoryFullName }, select: { defaultBranch: true } });
  return row?.defaultBranch || "main";
}

/**
 * 依存先の現在の状態を読む。本番（main）への反映は、マージ済みPRのマージコミットがmainの
 * 祖先かどうかで確かめる（`compare/{sha}...main`が`ahead`か`identical`なら入っている）。
 *
 * 依存先がIssueのときは、`issue-<番号>`ブランチをheadとするPRへ解決して実装PRの状態も返す（#4570）。
 * マージされず閉じたPRは実装の証拠にしない。解決に失敗したら`implementationError`に残し、成立にしない。
 */
export async function observeDependency(ref: DependencyRef): Promise<DependencyObservation> {
  const parsed = parseRepositoryFullName(ref.repository);
  if (!parsed) throw new Error(`依存先のリポジトリ名が不正です: ${ref.repository}`);
  const token = await resolveInstallationToken(ref.repository);
  if (!token) throw new Error(`${ref.repository}はIssueDeckに接続されておらず、状態を読めません`);

  const integrationBranch = await resolveIntegrationBranch(ref.repository, parsed, token).catch((error) => {
    if (error instanceof GithubApiError && error.status === 401) throw error;
    // 統合ブランチ不明の観測は`merged`を成立にしない（人の確認待ち）。原因を追えるよう残す
    console.warn("[dependency-wait] 統合ブランチを取得できません", ref.repository, error);
    return null;
  });

  if (ref.kind === "issue") {
    const state = await fetchIssueState(parsed.owner, parsed.repo, ref.number, token);
    if (!state) throw new Error(`${formatDependencyRef(ref)}の状態を取得できませんでした`);
    const base: DependencyObservation = { state, merged: null, baseRef: null, inProduction: null, integrationBranch };
    try {
      const resolved = await defaultVerifyDeps.branchPrs({ repository: ref.repository, number: ref.number }, token);
      const numbers =
        resolved.kind === "none" ? [] : resolved.kind === "one" ? [resolved.number] : resolved.numbers;
      const prs: ImplementationPrObservation[] = [];
      for (const number of numbers) {
        const pr = await fetchPullRequest(parsed.owner, parsed.repo, number, token);
        prs.push({
          number,
          merged: pr.merged === true,
          baseRef: pr.base?.ref ?? null,
          inProduction: await fetchPullRequestInProduction(parsed, pr, token),
        });
      }
      return { ...base, implementationPrs: prs };
    } catch (error) {
      if (error instanceof GithubApiError && error.status === 401) throw error;
      return { ...base, implementationError: error instanceof Error ? error.message : "不明" };
    }
  }

  const pr = await fetchPullRequest(parsed.owner, parsed.repo, ref.number, token);
  const merged = pr.merged === true;
  const inProduction = await fetchPullRequestInProduction(parsed, pr, token);
  return {
    state: pr.state === "closed" ? "closed" : "open",
    merged,
    baseRef: pr.base?.ref ?? null,
    inProduction,
    integrationBranch,
  };
}

/** 待っているIssue自体の状態（#5758。再開に失敗した待ちの回収に使う） */
export type OwnIssueObservation = {
  state: "open" | "closed" | null;
  /** `issue-<番号>`ブランチをheadとする実装PR（マージされず閉じたものは除く）の作成時刻 */
  implementationPrCreatedAt: string[];
};

/** 待っているIssueの状態と、自分の実装PRの作成時刻を読む。`branchPrs`は番号だけなのでPRを個別に取得する */
export async function observeOwnIssue(repositoryFullName: string, issueNumber: number): Promise<OwnIssueObservation> {
  const parsed = parseRepositoryFullName(repositoryFullName);
  if (!parsed) throw new Error(`リポジトリ名が不正です: ${repositoryFullName}`);
  const token = await resolveInstallationToken(repositoryFullName);
  if (!token) throw new Error(`${repositoryFullName}はIssueDeckに接続されておらず、状態を読めません`);
  const state = await fetchIssueState(parsed.owner, parsed.repo, issueNumber, token);
  const resolved = await defaultVerifyDeps.branchPrs({ repository: repositoryFullName, number: issueNumber }, token);
  const numbers = resolved.kind === "none" ? [] : resolved.kind === "one" ? [resolved.number] : resolved.numbers;
  const implementationPrCreatedAt: string[] = [];
  for (const number of numbers) {
    const pr = await fetchPullRequest(parsed.owner, parsed.repo, number, token);
    if (pr.created_at) implementationPrCreatedAt.push(pr.created_at);
  }
  return { state, implementationPrCreatedAt };
}

type Deps = {
  observe: (ref: DependencyRef) => Promise<DependencyObservation>;
  now: () => Date;
  observeOwn?: (repositoryFullName: string, issueNumber: number) => Promise<OwnIssueObservation>;
};
const defaultDeps: Deps = { observe: observeDependency, now: () => new Date(), observeOwn: observeOwnIssue };

/** 投稿できたら`true` */
async function postIssueComment(repositoryFullName: string, issueNumber: number, text: string): Promise<boolean> {
  const parsed = parseRepositoryFullName(repositoryFullName);
  if (!parsed) return false;
  try {
    const token = await resolveInstallationToken(repositoryFullName);
    if (!token) return false;
    await createComment(parsed.owner, parsed.repo, issueNumber, token, {
      body: `${text}\n\n${AGENT_MARKER}`,
    });
    return true;
  } catch (error) {
    console.error("[dependency-wait] Issueコメントを投稿できませんでした", error);
    return false;
  }
}

/** 付けられたら`true`。`false`のときは呼び出し側が後の巡回でやり直せる状態を残す */
async function raiseCheckUser(
  repositoryFullName: string,
  issueNumber: number,
  reason: "input" | "blocked",
): Promise<boolean> {
  const parsed = parseRepositoryFullName(repositoryFullName);
  if (!parsed) return false;
  try {
    const token = await resolveInstallationToken(repositoryFullName);
    if (!token) return false;
    await addCheckUserWithReason(parsed.owner, parsed.repo, issueNumber, token, reason);
    return true;
  } catch (error) {
    console.error("[dependency-wait] 確認待ちを記録できませんでした", error);
    return false;
  }
}

/** コメントは出したが確認待ちをまだ付けられていない`notifiedKey`の接頭辞 */
const LABEL_PENDING_PREFIX = "label:";
/** コメントを投稿中（または投稿できていない）の`notifiedKey`。`c:<取った時刻の秒を36進>:<key>` */
const COMMENT_PENDING_PATTERN = /^c:([0-9a-z]+):(.*)$/;
/** 投稿中の席がこの時間を過ぎても進まなければ、途中で止まったとみなして投稿し直す */
const COMMENT_CLAIM_TIMEOUT_MS = 5 * 60 * 1000;

/** 通知が途中の`notifiedKey`から元のkeyを取り出す。途中でなければ`null` */
function pendingNotificationKey(notifiedKey: string | null): string | null {
  if (!notifiedKey) return null;
  if (notifiedKey.startsWith(LABEL_PENDING_PREFIX)) return notifiedKey.slice(LABEL_PENDING_PREFIX.length);
  return notifiedKey.match(COMMENT_PENDING_PATTERN)?.[2] ?? null;
}

/**
 * 通知コメントと確認待ちを出す。**コメントを投稿できてから`label:`へ進める**ので、投稿の失敗や
 * 途中の停止があれば次の呼び出しで投稿し直す（停止の位置によってはコメントが重なる。省くよりよい）。
 * 確認待ちを付けられなかったときは`label:`を残し、次の呼び出しでラベルだけを付け直す。
 * コメントを先に出すのは、後で外してよいかの判定がラベル直前のコメントを読むため。
 */
async function notifyWithCheckUser(
  row: SessionDependencyWait,
  key: string,
  reason: "input" | "blocked",
  comment: () => Promise<boolean>,
  now: Date,
): Promise<void> {
  const pending = `${LABEL_PENDING_PREFIX}${key}`;
  if (row.notifiedKey === key) return;
  if (row.notifiedKey !== pending) {
    const inFlight = row.notifiedKey?.match(COMMENT_PENDING_PATTERN);
    if (inFlight?.[2] === key && now.getTime() - parseInt(inFlight[1], 36) * 1000 < COMMENT_CLAIM_TIMEOUT_MS) return;
    const claim = `c:${Math.floor(now.getTime() / 1000).toString(36)}:${key}`;
    const move = (from: string | null, to: string) =>
      db.sessionDependencyWait.updateMany({ where: { id: row.id, notifiedKey: from }, data: { notifiedKey: to } });
    if ((await move(row.notifiedKey, claim)).count !== 1) return;
    if (!(await comment())) {
      await move(claim, `c:0:${key}`); // 次の呼び出しがすぐ投稿し直せるようにする
      return;
    }
    if ((await move(claim, pending)).count !== 1) return;
  }
  if (!(await raiseCheckUser(row.repositoryFullName, row.issueNumber, reason))) return;
  await db.sessionDependencyWait.updateMany({
    where: { id: row.id, notifiedKey: pending },
    data: { notifiedKey: key },
  });
}

/**
 * 待ちが終わったので、再開の失敗が付けた確認待ちを外し、先に作られていたPRの自動マージの判定を
 * やり直す（#6133）。外してよいかは`dependency-wait-check-user.ts`。失敗しても待ちの処理は止めない。
 */
async function clearResumeFailureCheckUser(
  row: SessionDependencyWait,
  inProgress: boolean,
): Promise<{ cleared: boolean; rerunPullRequest: number | null }> {
  const result = { cleared: false, rerunPullRequest: null as number | null };
  // 確認待ちを付けた失敗の行だけを見る（通常の再開ではGitHubを読まない）
  const parsed = parseRepositoryFullName(row.repositoryFullName);
  const notified = row.notifiedKey?.replace(LABEL_PENDING_PREFIX, "");
  if (!parsed || !inProgress || !notified?.startsWith("failed:")) return result;
  const { owner, repo } = parsed;
  const issueNumber = row.issueNumber;
  try {
    const token = await resolveInstallationToken(row.repositoryFullName);
    if (!token) return result;
    const timeline = await fetchIssueTimeline<ConflictCheckUserTimelineEvent>(owner, repo, issueNumber, token);
    if (!shouldClearResumeFailureCheckUser(timeline)) return result;
    result.cleared = await removeCheckUserWithReason(owner, repo, issueNumber, token, { onlyReasons: ["blocked"] });
    if (result.cleared) result.rerunPullRequest = await rerunAutoMergeForIssue({ owner, repo, issueNumber, token });
  } catch (error) {
    console.error(`[dependency-wait] 再開失敗の確認待ちを片付けられませんでした（${row.repositoryFullName}#${issueNumber}）`, error);
  }
  return result;
}

/**
 * 通知は状態の変わり目ごとに1回だけ。`notifiedKey`を`updateMany where notifiedKey != key`で
 * 席取りするので、同じ理由では巡回・手動操作が重なっても繰り返さない。
 */
async function notifyOnce(
  row: SessionDependencyWait,
  key: string,
  send: () => Promise<unknown>,
): Promise<void> {
  const claimed = await db.sessionDependencyWait.updateMany({
    where: { id: row.id, OR: [{ notifiedKey: null }, { notifiedKey: { not: key } }] },
    data: { notifiedKey: key },
  });
  if (claimed.count === 1) await send();
}

/**
 * 待ちの出入りに合わせて進捗を動かす（#5118）。前提が未達で保留したIssueは盤面で作業中に
 * 見えるため、登録で`Ready`へ戻し、再開が確認できたら`Implementation`へ進める。
 * `onlyFrom`で他の段（`Develop PR`以降など）は動かさず、**失敗しても待ちの処理は止めない**。
 */
async function reportWaitProgress(
  repositoryFullName: string,
  issueNumber: number,
  status: "ready" | "implementation",
  onlyFrom: ("planning" | "implementation" | "ready")[],
): Promise<void> {
  try {
    await reportProgressStatus({ repositoryFullName, issueNumber, status, onlyFrom });
  } catch (error) {
    console.error(`[dependency-wait] 進捗を${status}へ動かせませんでした（${repositoryFullName}#${issueNumber}）`, error);
  }
}

/**
 * そのIssueの待ちを登録する。待ちが続いていれば更新し、無ければ作る。**読んだ直後に巡回が
 * その行を終えていたら、終了済みの行は書き換えずに作り直す**（`activeKey`の無い`WAITING`行は
 * 巡回の対象から外れる。#6797）。
 */
async function saveActiveWait(
  repositoryFullName: string,
  issueNumber: number,
  data: Omit<Prisma.SessionDependencyWaitUncheckedCreateInput, "repositoryFullName" | "issueNumber" | "activeKey">,
): Promise<{ existing: SessionDependencyWait | null; row: SessionDependencyWait }> {
  const activeKey = activeKeyFor(repositoryFullName, issueNumber);
  const existing = await db.sessionDependencyWait.findUnique({ where: { activeKey } });
  if (existing) {
    const updated = await db.sessionDependencyWait.updateMany({ where: { id: existing.id, activeKey }, data });
    const row = updated.count === 1 && (await db.sessionDependencyWait.findUnique({ where: { id: existing.id } }));
    if (row) return { existing, row };
  }
  const row = await db.sessionDependencyWait.create({
    data: { ...data, repositoryFullName, issueNumber, activeKey },
  });
  return { existing, row };
}

/**
 * セッション自身（または画面）からの待機登録。**登録時にも現在の依存状態を確認し**、成立済みの
 * 条件を古い情報で待ち続けない。同じIssueで待ちが続いているなら内容を更新する（二重登録しない）。
 */
export async function registerDependencyWait(
  params: {
    repositoryFullName: string;
    issueNumber: number;
    dependency: DependencyRef;
    conditions: DependencyWaitCondition[];
    reason: string;
    source: "session" | "manual";
    /** 日時を決めて待つ（#6730）。無ければ前の指定を消す */
    schedule?: DependencyWaitSchedule | null;
  },
  deps: Deps = defaultDeps,
): Promise<DependencyWaitView> {
  const data = {
    depRepository: params.dependency.repository,
    depNumber: params.dependency.number,
    depKind: params.dependency.kind,
    conditions: params.conditions,
    reason: params.reason,
    source: params.source,
    status: "WAITING" as DependencyWaitStatus,
    lastObservation: undefined,
    lastError: null,
    failureReason: null,
    resumeFailedAt: null,
    autoRetryCount: 0,
    notifiedKey: null,
    resumeJobId: null,
    resumeRequestedAt: null,
    resumeSentAt: null,
    satisfiedAt: null,
    // 登録し直したら、閉じるまでの時間と「閉じた」記録を数え直す（#6690）
    registeredAt: deps.now(),
    suspendedAt: null,
    suspendedHost: null,
    suspendedClaudeModel: null, suspendedEffort: null,
    scheduledAt: params.schedule?.scheduledAt ?? null,
    scheduledAction: params.schedule?.scheduledAction ?? null,
  };
  const { existing, row } = await saveActiveWait(params.repositoryFullName, params.issueNumber, data);
  await reportWaitProgress(params.repositoryFullName, params.issueNumber, "ready", [
    "planning",
    "implementation",
  ]);
  // 前の登録が要確認にしていた場合は、日時を決めたので確認待ちから外す
  if (params.schedule && existing?.notifiedKey?.endsWith("needs_confirm")) await clearConfirmCheckUser(row);
  const advanced = await advanceDependencyWait(row.id, { manual: false }, deps);
  return advanced ?? toDependencyWaitView(row);
}

/**
 * 依存先を持たない日付待ち（#6742）の登録。画面から、確認待ちのIssueに日時を決めて待たせる。
 * 登録時に`00.check-user`を外して確認待ちの一覧と件数から除き、日時が来たら巡回が
 * `scheduledAction`（confirm＝確認待ちへ戻す／ready＝未着手へ戻す）に従って待ちを終える。
 */
export async function registerDateWait(
  params: {
    repositoryFullName: string;
    issueNumber: number;
    reason: string;
    schedule: DependencyWaitSchedule;
  },
  deps: Deps = defaultDeps,
): Promise<DependencyWaitView> {
  const data = {
    depRepository: null,
    depNumber: null,
    depKind: null,
    conditions: [] as DependencyWaitCondition[],
    reason: params.reason,
    source: "manual" as const,
    status: "WAITING" as DependencyWaitStatus,
    lastObservation: undefined,
    lastError: null,
    failureReason: null,
    resumeFailedAt: null,
    autoRetryCount: 0,
    // 確認待ちを外せるまで残す。外す前に処理が止まっても、日時の前の巡回がやり直す
    notifiedKey: UNLABEL_PENDING_KEY,
    resumeJobId: null,
    resumeRequestedAt: null,
    resumeSentAt: null,
    satisfiedAt: null,
    registeredAt: deps.now(),
    suspendedAt: null,
    suspendedHost: null,
    suspendedClaudeModel: null, suspendedEffort: null,
    scheduledAt: params.schedule.scheduledAt,
    scheduledAction: params.schedule.scheduledAction,
  };
  const { row } = await saveActiveWait(params.repositoryFullName, params.issueNumber, data);
  await reportWaitProgress(params.repositoryFullName, params.issueNumber, "ready", [
    "planning",
    "implementation",
  ]);
  // 人の操作を根拠に、確認待ちの札を外す（#6742）。質問・停止の理由だけを外し、マージ待ちは残す
  const outcome = await clearCheckUserForDateWait(row);
  let saved = row;
  if (outcome === "failed") {
    saved = (await updateObservedWait(row, { lastError: UNLABEL_FAILED_MESSAGE })).row;
  } else {
    await forgetUnlabelPending(row.id);
  }
  const view = toDependencyWaitView(saved);
  const lead = {
    cleared: "確認待ちを外して日付待ちにしました。",
    none: "日付待ちにしました。",
    kept: "日付待ちにしました。確認待ちは残しています。",
    failed: "日付待ちにしました。確認待ちは外せなかったため、日時の前の巡回でやり直します。",
  }[outcome];
  await postIssueComment(
    params.repositoryFullName,
    params.issueNumber,
    `${lead}${describeDependencySchedule(view)?.sentence ?? ""}。`,
  );
  return view;
}

/** 日付待ちの登録で確認待ちをまだ外せていない`notifiedKey`（#6797） */
const UNLABEL_PENDING_KEY = "date_unlabel";
const UNLABEL_FAILED_MESSAGE = "確認待ちを外せませんでした。再試行します";

async function forgetUnlabelPending(id: string): Promise<void> {
  await db.sessionDependencyWait.updateMany({
    where: { id, notifiedKey: UNLABEL_PENDING_KEY },
    data: { notifiedKey: null },
  });
}

/**
 * 日付待ちの登録で、人の操作を根拠に確認待ちを外す（#6742）。理由が`input`/`blocked`のときだけ。
 * `kept`は意図して残した、`failed`は外せたか分からない（やり直す）。
 * やり直しでは`since`に登録時刻を渡し、登録より後に付いた確認待ちは別の用件として残す。
 */
async function clearCheckUserForDateWait(
  row: SessionDependencyWait,
  options: { since?: Date } = {},
): Promise<"cleared" | "none" | "kept" | "failed"> {
  const parsed = parseRepositoryFullName(row.repositoryFullName);
  if (!parsed) return "none";
  const { owner, repo } = parsed;
  const issueNumber = row.issueNumber;
  try {
    if (await isSessionAwaitingInput(row)) return "kept";
    const token = await resolveInstallationToken(row.repositoryFullName);
    if (!token) return "failed";
    const names = await fetchIssueLabelNames(owner, repo, issueNumber, token);
    if (!names.includes(CHECK_USER_LABEL)) return "none";
    const reason = checkUserReason(names.map((name) => ({ name })));
    if (reason !== "input" && reason !== "blocked") return "kept";
    const since = options.since?.getTime();
    if (since !== undefined) {
      const timeline = await fetchIssueTimeline<ConflictCheckUserTimelineEvent>(owner, repo, issueNumber, token);
      const addedLater = timeline.some(
        (event) =>
          event.event === "labeled" &&
          !!event.label &&
          (event.label.name === CHECK_USER_LABEL || isCheckUserReasonLabel(event.label.name)) &&
          Date.parse(event.created_at ?? "") > since,
      );
      if (addedLater) return "kept";
    }
    const removed = await removeCheckUserWithReason(owner, repo, issueNumber, token, {
      onlyReasons: ["input", "blocked"],
    });
    if (!removed) return "failed";
    await rerunAutoMergeForIssue({ owner, repo, issueNumber, token }).catch((error) =>
      console.error(`[dependency-wait] 自動マージの判定をやり直せませんでした（${row.repositoryFullName}#${issueNumber}）`, error),
    );
    return "cleared";
  } catch (error) {
    console.error(`[dependency-wait] 確認待ちを外せませんでした（${row.repositoryFullName}#${issueNumber}）`, error);
    return "failed";
  }
}

/** セッションが入力待ち（質問・許可待ち）の間は、確認待ちを外さない */
async function isSessionAwaitingInput(row: SessionDependencyWait): Promise<boolean> {
  const session = await findDispatchSessionForIssue({
    repositoryFullName: row.repositoryFullName,
    issueNumber: row.issueNumber,
  });
  return session?.state === "ALIVE" && session.activity === "WAITING_INPUT";
}

/** 依存待ちの要確認が付けたと言える確認待ちだけを外す（#6730）。失敗しても待ちの処理は止めない */
async function clearConfirmCheckUser(row: SessionDependencyWait): Promise<void> {
  const parsed = parseRepositoryFullName(row.repositoryFullName);
  if (!parsed) return;
  const { owner, repo } = parsed;
  try {
    if (await isSessionAwaitingInput(row)) return;
    const token = await resolveInstallationToken(row.repositoryFullName);
    if (!token) return;
    const timeline = await fetchIssueTimeline<ConflictCheckUserTimelineEvent>(owner, repo, row.issueNumber, token);
    if (!shouldClearConfirmCheckUser(timeline)) return;
    await removeCheckUserWithReason(owner, repo, row.issueNumber, token, { onlyReasons: ["input"] });
  } catch (error) {
    console.error(`[dependency-wait] 確認待ちを外せませんでした（${row.repositoryFullName}#${row.issueNumber}）`, error);
  }
}

/**
 * 画面の「日時を決めて待つ」（#6730）。人の操作を根拠に、要確認・再開失敗の確認待ちを外す
 * （`01.check-merge`などほかの理由は残す）。再開の追跡中・終了した待ちは変えない。
 */
export async function scheduleDependencyWait(
  id: string,
  schedule: DependencyWaitSchedule,
): Promise<DependencyWaitView | null | "not_schedulable"> {
  const row = await db.sessionDependencyWait.findUnique({ where: { id } });
  if (!row) return null;
  // 日付待ち（依存先なし）は`registerDateWait`で日時を置き換える。ここでは扱わない
  if (
    row.depRepository === null ||
    !row.activeKey ||
    !["WAITING", "NEEDS_CONFIRM", "RESUME_FAILED"].includes(row.status)
  ) {
    return "not_schedulable";
  }
  const { applied, row: updated } = await updateObservedWait(row, {
    scheduledAt: schedule.scheduledAt,
    scheduledAction: schedule.scheduledAction,
    status: "WAITING",
    failureReason: null,
    resumeFailedAt: null,
    autoRetryCount: 0,
    notifiedKey: null,
    resumeJobId: null,
    resumeRequestedAt: null,
  });
  if (!applied) return "not_schedulable";

  const parsed = parseRepositoryFullName(row.repositoryFullName);
  try {
    const token = parsed && (await resolveInstallationToken(row.repositoryFullName));
    if (parsed && token && !(await isSessionAwaitingInput(updated))) {
      const { owner, repo } = parsed;
      const issueNumber = row.issueNumber;
      const cleared = await removeCheckUserWithReason(owner, repo, issueNumber, token, {
        onlyReasons: ["input", "blocked"],
      });
      if (cleared) await rerunAutoMergeForIssue({ owner, repo, issueNumber, token });
    }
  } catch (error) {
    console.error(`[dependency-wait] 確認待ちを外せませんでした（${row.repositoryFullName}#${row.issueNumber}）`, error);
  }
  const view = toDependencyWaitView(updated);
  await postIssueComment(
    row.repositoryFullName,
    row.issueNumber,
    `依存先 ${row.depRepository}#${row.depNumber} の待ちに日時を指定しました。${describeDependencySchedule(view)?.sentence ?? ""}。`,
  );
  return view;
}

/**
 * 既存の`closed`待ちを、実装の取り込み待ち（`merged`）へ見直す（#4570）。
 * **人が1件ずつ確認して押す操作**で、対象は`isClosedWaitReviewCandidate`だけ。変更前後・理由・操作者を
 * `conditionHistory`へ残し、見直した直後に条件を評価し直す（成立済みなら再開まで進む）。
 * 再開の追跡中・終了済みの待ちは変えない（二重起動を起こさない）。
 */
export async function reviseClosedWaitToMerged(
  id: string,
  userId: string | null,
  deps: Deps = defaultDeps,
): Promise<DependencyWaitView | null | "not_candidate"> {
  const row = await db.sessionDependencyWait.findUnique({ where: { id } });
  if (!row) return null;
  const view = toDependencyWaitView(row);
  if (!isClosedWaitReviewCandidate(view)) return "not_candidate";
  const after: DependencyWaitCondition[] = [...DEFAULT_IMPLEMENTATION_CONDITIONS];
  const revision: DependencyConditionRevision = {
    at: deps.now().toISOString(),
    by: userId,
    before: view.conditions,
    after,
    reason: "通常の実装の取り込み待ちとして、クローズ待ちをdevelopマージ待ちへ見直した",
  };
  // 状態が候補のままのときだけ更新する（巡回・再開と重なっても1回しか書き換えない）
  const claimed = await db.sessionDependencyWait.updateMany({
    where: { id, status: row.status, conditions: { equals: row.conditions as never } },
    data: {
      conditions: after,
      conditionHistory: [...(view.conditionHistory ?? []), revision],
      lastObservation: undefined,
      status: "WAITING",
      notifiedKey: null,
    },
  });
  if (claimed.count !== 1) return "not_candidate";
  return advanceDependencyWait(id, { manual: false }, deps);
}

export async function cancelDependencyWait(id: string): Promise<DependencyWaitView | null> {
  const row = await db.sessionDependencyWait.findUnique({ where: { id } });
  if (!row) return null;
  const updated = await db.sessionDependencyWait.update({
    where: { id },
    data: { status: "CANCELLED", activeKey: null },
  });
  return toDependencyWaitView(updated);
}

/** 観測中に解除・再試行された待ちを、古い処理の結果で上書きしない。 */
async function updateObservedWait(
  row: SessionDependencyWait,
  data: Prisma.SessionDependencyWaitUpdateManyMutationInput,
): Promise<{ applied: boolean; row: SessionDependencyWait }> {
  const result = await db.sessionDependencyWait.updateMany({
    where: {
      id: row.id,
      status: row.status,
      activeKey: row.activeKey,
      resumeJobId: row.resumeJobId,
      resumeRequestedAt: row.resumeRequestedAt,
      // 観測中に日時や動作を変えられた待ちを、古い予定で終わらせない
      scheduledAt: row.scheduledAt,
      scheduledAction: row.scheduledAction,
    },
    data,
  });
  return {
    applied: result.count === 1,
    row: (await db.sessionDependencyWait.findUnique({ where: { id: row.id } })) ?? row,
  };
}

/**
 * 再開の失敗を記録する。**一時的な理由（未送信入力・作業中）で再試行が残っている間は、
 * `00.check-user`を付けずにコメントだけ残す**（#5005。巡回が間隔を空けて自動で再試行する）。
 * 再試行を使い切った・一時的でない理由のときは、従来どおり`00.check-user`＋`01.check-blocked`で人へ渡す
 * （Push通知は`check-user-push.ts`がラベルから送る）。
 */
async function failResume(row: SessionDependencyWait, reason: string, now: Date): Promise<SessionDependencyWait> {
  const failureReason = reason.slice(0, 300);
  const result = await updateObservedWait(row, { status: "RESUME_FAILED", failureReason, resumeFailedAt: now });
  if (!result.applied || result.row.status !== "RESUME_FAILED") return result.row;
  const updated = result.row;
  const dep = `${row.depRepository}#${row.depNumber}`;
  if (nextDependencyResumeRetryAt(updated)) {
    await notifyOnce(updated, `retry:${reason.slice(0, 40)}`, async () => {
      await postIssueComment(
        row.repositoryFullName,
        row.issueNumber,
        `依存先 ${dep} の再開条件は成立しましたが、再開の指示を見送りました。\n\n- 理由: ${reason}\n\n一時的な理由のため、間隔を空けて最大${DEPENDENCY_RESUME_AUTO_RETRY_DELAYS_MS.length}回まで自動で再試行します。入力欄に下書きが残っている場合は、送信するか消してください。`,
      );
    });
    return updated;
  }
  await notifyWithCheckUser(
    updated,
    `failed:${reason.slice(0, 40)}`,
    "blocked",
    () => postResumeFailedComment(updated),
    now,
  );
  return updated;
}

/** 再試行が残っていない再開失敗の報告。巡回の投稿し直しでも使うので、行だけから組み立てる */
function postResumeFailedComment(row: SessionDependencyWait): Promise<boolean> {
  const reason = row.failureReason ?? "不明";
  const exhausted = isTransientResumeFailure(reason) && row.autoRetryCount > 0;
  return postIssueComment(
    row.repositoryFullName,
    row.issueNumber,
    `依存先 ${row.depRepository}#${row.depNumber} の再開条件は成立しましたが、${
      exhausted ? `自動の再試行（${row.autoRetryCount}回）でも` : ""
    }実装を再開できませんでした。\n\n- 理由: ${reason}\n\nIssueDeckのIssue詳細から「作業を再開」で再試行できます。\n\n${DEPENDENCY_RESUME_FAILED_MARKER}`,
  );
}

/** 仕組みが閉じたセッションが終了する前（報告待ち）か。指示も起動もできないので1巡待つ */
function isClosingSession(row: SessionDependencyWait, session: DispatchSessionView | null): boolean {
  return (
    row.suspendedAt != null &&
    session?.state === "ALIVE" &&
    Date.parse(session.firstSeenAt) <= row.suspendedAt.getTime()
  );
}

/**
 * 閉じた後に別の起動（人の「作業を再開」など）で生き返っていたら、「閉じた」記録を消す。
 * 残すと、そのセッションを利用者が終了させても起こし直してしまう（#6690）。
 */
async function forgetSuspensionIfRevived(row: SessionDependencyWait): Promise<SessionDependencyWait> {
  if (!row.suspendedAt) return row;
  const session = await findDispatchSessionForIssue({
    repositoryFullName: row.repositoryFullName,
    issueNumber: row.issueNumber,
  });
  if (session?.state !== "ALIVE" || isClosingSession(row, session)) return row;
  // 起こし直しの追跡中は自分の起こしたセッションなので、結果が出るまで残す
  if (row.status === "RESUME_REQUESTED" || row.status === "RESUME_SENT") return row;
  return (
    await updateObservedWait(row, { suspendedAt: null, suspendedHost: null, suspendedClaudeModel: null, suspendedEffort: null })
  ).row;
}

/** 起動できなかった理由のうち、誰かが起こしている途中のもの。次の巡回で見直す */
const RELAUNCH_WAIT_REJECTIONS: readonly string[] = ["session_alive", "already_queued", "launch_awaiting_session"];

/**
 * 終了しているセッションを、会話の履歴を引き継いで起こし直す（#6690）。起動ジョブはサブPCの
 * ランチャーが同じworktreeの会話を`--continue`で再開する。
 */
async function relaunchSession(
  row: SessionDependencyWait,
  previous: SessionDependencyWait,
  session: DispatchSessionView | null,
  userId: string | null,
  now: Date,
): Promise<SessionDependencyWait> {
  const lastLaunch = await db.dispatchJob.findFirst({
    where: { repositoryFullName: row.repositoryFullName, issueNumber: row.issueNumber, kind: "LAUNCH" },
    orderBy: { createdAt: "desc" },
    select: { targetHost: true, agent: true, claudeModel: true, codexModel: true, geminiModel: true, effort: true },
  });
  const hostName = row.suspendedHost ?? session?.host ?? lastLaunch?.targetHost;
  if (!hostName) {
    return failResume(row, "実装セッションが終了していて、起こし直すホストが分かりません。「作業を再開」で呼び戻してください", now);
  }
  // 仕組みが閉じたのはClaude Codeだけ。人が終了させたものは前回の起動と同じエージェントで起こす
  const agent = row.suspendedAt ? "claude" : (parseDispatchAgent(lastLaunch?.agent) ?? "claude");
  const result = await enqueueDispatchJob({
    repositoryFullName: row.repositoryFullName,
    issueNumber: row.issueNumber,
    hostName,
    agent,
    claudeModel: parseJobClaudeModel(row.suspendedClaudeModel ?? lastLaunch?.claudeModel),
    codexModel: agent === "codex" ? parseCodexLocalModel(lastLaunch?.codexModel) : null,
    geminiModel: agent === "gemini" ? parseGeminiModel(lastLaunch?.geminiModel) : null,
    effort: parseLaunchEffort(row.suspendedEffort ?? lastLaunch?.effort),
    requestedByUserId: userId,
    now,
  });
  if (!result.ok) {
    if (RELAUNCH_WAIT_REJECTIONS.includes(result.rejection)) {
      return (
        await updateObservedWait(row, {
          status: previous.status,
          failureReason: previous.failureReason,
          resumeRequestedAt: previous.resumeRequestedAt,
        })
      ).row;
    }
    return failResume(row, `セッションを起こし直せませんでした。${result.message}`, now);
  }
  const updated = (await updateObservedWait(row, { resumeJobId: result.job.id })).row;
  // 起こし直したセッションは前回以降のコメントを読んで続けるので、再開の根拠をここへ残す
  await postIssueComment(
    row.repositoryFullName,
    row.issueNumber,
    `依存先 ${row.depRepository}#${row.depNumber} の再開条件が成立したため、会話の履歴を引き継いでセッションを起こし直します。依存先の最新の内容と関連コメント、このIssueの要件を読み直して、実装を再開してください。${
      isScheduledSelfCheckResume(row, now) ? DEPENDENCY_SELF_CHECK_TEXT : ""
    }`,
  );
  return updated;
}

/**
 * 条件が成立した待ちを再開する。**`WAITING`/`NEEDS_CONFIRM`/`RESUME_FAILED`→`RESUME_REQUESTED`の
 * 遷移を`updateMany`で1本だけが取る**ので、巡回・イベント・手動操作が重なっても指示は1回しか積まない。
 *
 * セッションが終了していれば起こし直す。自動で起こすのは仕組みが閉じた記録があるものだけで、
 * 利用者が終了させたセッションは、人が「作業を再開」を押した（`manual`）ときだけ起こす。
 */
async function requestResume(
  row: SessionDependencyWait,
  userId: string | null,
  now: Date,
  options: { manual: boolean; stashInput: boolean },
): Promise<SessionDependencyWait> {
  if (!row.activeKey || !["WAITING", "NEEDS_CONFIRM", "RESUME_FAILED"].includes(row.status)) return row;
  const ref = dependencyRefFromRow(row);
  if (!ref) return row; // 日付待ち（依存先なし）は`advanceDependencyWait`が先に分岐する
  const session = await findDispatchSessionForIssue({
    repositoryFullName: row.repositoryFullName,
    issueNumber: row.issueNumber,
  });
  if (isClosingSession(row, session)) return row;
  const claimed = await updateObservedWait(row, {
    status: "RESUME_REQUESTED",
    resumeRequestedAt: now,
    resumeJobId: null,
    resumeSentAt: null,
    resumedAt: null,
    failureReason: null,
    // 人が押した再開は、一時的な失敗の再試行回数を数え直す（自動の再試行は巡回が数える）
    ...(userId ? { autoRetryCount: 0 } : {}),
    satisfiedAt: row.satisfiedAt ?? now,
  });
  const current = claimed.row;
  if (!claimed.applied || current.status !== "RESUME_REQUESTED" || current.resumeJobId !== null) return current;

  if (!session || session.state !== "ALIVE") {
    if (current.suspendedAt || options.manual) return relaunchSession(current, row, session, userId, now);
    // 利用者が終了させた・落ちたセッションは起こさない。待ちの記録は残して人へ渡す
    return failResume(
      current,
      "実装セッションが終了しています。「作業を再開」で履歴を引き継いで起こし直せます",
      now,
    );
  }
  const result = await enqueueSessionControlJob({
    repositoryFullName: row.repositoryFullName,
    issueNumber: row.issueNumber,
    hostName: session.host,
    kind: "INSTRUCTION",
    instruction: buildDependencyResumeInstruction(ref, {
      selfCheck: isScheduledSelfCheckResume(current, now),
    }),
    recovery: false,
    // 未送信入力の退避（#4383）。確認ダイアログを通した手動の再開だけが立てる
    stashInput: options.stashInput,
    requestedByUserId: userId,
  });
  if (!result.ok) return failResume(current, result.message, now);
  return (await updateObservedWait(current, { resumeJobId: result.job.id })).row;
}

/**
 * 1件の待ちを前へ進める。`WAITING`系は条件を観測し直して判断し、再開の追跡中は
 * 「指示の送信」「実際に動き出したか」を確かめる。**送信しただけでは実行中にしない。**
 */
export async function advanceDependencyWait(
  id: string,
  options: { manual: boolean; userId?: string | null; stashInput?: boolean; autoRetry?: boolean },
  deps: Deps = defaultDeps,
): Promise<DependencyWaitView | null> {
  let row = await db.sessionDependencyWait.findUnique({ where: { id } });
  if (!row) return null;
  const status = parseDependencyWaitStatus(row.status) ?? "WAITING";
  const now = deps.now();

  if (status === "RESUME_REQUESTED") return toDependencyWaitView(await trackRequested(row, now));
  if (status === "RESUME_SENT") return toDependencyWaitView(await trackSent(row, now));
  if (status === "RESUMED" || status === "CANCELLED") return toDependencyWaitView(row);

  // 依存先を持たない日付待ち（#6742）。依存先の観測は無く、日時だけで進める
  const ref = dependencyRefFromRow(row);
  if (!ref) {
    return toDependencyWaitView(await advanceDateOnlyWait(row, now));
  }
  const conditions = parseConditions(row.conditions);

  let results: ConditionResult[];
  try {
    results = evaluateConditions(conditions, ref, await deps.observe(ref));
  } catch (error) {
    // 取得失敗は理由付きで残し、待機は維持する（次の巡回・手動の再確認で取り直す）
    const message = error instanceof Error ? error.message : "依存先の状態を取得できませんでした";
    row = (await updateObservedWait(row, { lastCheckedAt: now, lastError: message.slice(0, 300) })).row;
    return toDependencyWaitView(row);
  }

  // 日時を決めた待ち（#6730）。日時の前は、条件がそろっていても自動では再開しない
  const scheduledAction = parseDependencyScheduleAction(row.scheduledAction);
  const holding = !!row.scheduledAt && row.scheduledAt.getTime() > now.getTime();
  const due = !!row.scheduledAt && !holding;
  if (due && scheduledAction === "resume") results = applyScheduledVerification(results);
  // 「未着手に戻す」は、機械で判断できる未成立が無くなったら待機を解除する
  if (due && scheduledAction === "ready" && !options.manual && decideDependencyWait(results) !== "wait") {
    return toDependencyWaitView(await releaseScheduledWait(row, results, now));
  }
  const decided = decideDependencyWait(results);
  // 「確認待ちに戻す」は日時が来たら、条件の種類や成否にかかわらず人へ聞く。
  // 再開の失敗（RESUME_FAILED）は人が再開を押した後なので、自動の再試行を止めない
  const asksAtDue = due && scheduledAction === "confirm" && status !== "RESUME_FAILED";
  // 一時的な失敗の自動再試行は、一度認めた再開（機械の成立か人の「作業を再開」）の続き。
  // 日時の前でも待機へ戻さず、人の確認が要る条件でも聞き直さない。条件が未成立に変わったときだけ待つ
  const retrying = options.autoRetry === true && status === "RESUME_FAILED";
  const decision =
    holding && !options.manual && !retrying
      ? "wait"
      : asksAtDue && (!options.manual || decided === "wait")
        ? "needs_confirm"
        : decided;
  // 手動の「作業を再開」は、人の確認を要する条件（検証など）を人が引き受ける操作。
  // ただし**機械で判断できる未成立の条件が残っているときは再開しない**
  const manualOverride = (options.manual || retrying) && decision === "needs_confirm" && decided !== "wait";
  const observed = await updateObservedWait(row, {
    lastCheckedAt: now,
    lastError: null,
    lastObservation: results,
    ...(status === "RESUME_FAILED" ? {} : { status: decision === "needs_confirm" ? "NEEDS_CONFIRM" : "WAITING" }),
  });
  row = observed.row;
  const expectedStatus = status === "RESUME_FAILED" ? status : decision === "needs_confirm" ? "NEEDS_CONFIRM" : "WAITING";
  if (!observed.applied || row.status !== expectedStatus) return toDependencyWaitView(row);

  if (decision === "needs_confirm" && !manualOverride) {
    await notifyWithCheckUser(
      row,
      "needs_confirm",
      "input",
      () =>
        postIssueComment(
        row!.repositoryFullName,
        row!.issueNumber,
        `${
          asksAtDue
            ? `指定した日時になったため、依存先 ${formatDependencyRef(ref)} の待ちについて確認をお願いします。${
                decided === "wait" ? "未成立の条件が残っているため、成立してから再開できます。" : ""
              }`
            : `依存先 ${formatDependencyRef(ref)} は機械で確認できる条件を満たしましたが、人の確認が必要な条件が残っています。`
        }${
          decided === "wait" ? "条件が成立して確認できたら" : "確認できたら"
        }IssueDeckのIssue詳細から「作業を再開」を押してください。様子を見る期間があるなら「日時を決めて待つ」で後に回せます。\n\n${DEPENDENCY_CONFIRM_MARKER}`,
        ),
      now,
    );
    return toDependencyWaitView(row);
  }
  if (decision === "wait") {
    if ((options.manual || options.autoRetry) && status === "RESUME_FAILED") {
      // 失敗後の再確認で条件が崩れていたら待機へ戻す
      row = (await updateObservedWait(row, { status: "WAITING", failureReason: null })).row;
    }
    return toDependencyWaitView(row);
  }

  // 自動で再開してよいのは、全条件が機械で成立したとき（resume）か、人が押したとき
  if (decision === "resume" || manualOverride) {
    const requested = await requestResume(row, options.userId ?? null, now, {
      manual: options.manual,
      stashInput: options.manual && options.stashInput === true,
    });
    return toDependencyWaitView(requested);
  }
  return toDependencyWaitView(row);
}

/**
 * 依存先を持たない日付待ち（#6742）を前へ進める。日時の前は待ちのままで、日時が来たら
 * `scheduledAction`に従って待ちを終える（confirm＝確認待ちへ戻す／ready＝未着手へ戻す）。
 * 依存先の観測も再開も無いので、`CANCELLED`で終わって「依存待ち」ビューから外れる。
 */
async function advanceDateOnlyWait(row: SessionDependencyWait, now: Date): Promise<SessionDependencyWait> {
  const scheduledAction = parseDependencyScheduleAction(row.scheduledAction);
  const due = !!row.scheduledAt && row.scheduledAt.getTime() <= now.getTime();
  if (!due) {
    let lastError: string | null = null;
    if (row.notifiedKey === UNLABEL_PENDING_KEY) {
      const outcome = await clearCheckUserForDateWait(row, { since: row.registeredAt });
      if (outcome === "failed") lastError = UNLABEL_FAILED_MESSAGE;
      else await forgetUnlabelPending(row.id);
    }
    return (await updateObservedWait(row, { lastCheckedAt: now, lastError })).row;
  }
  if (scheduledAction === "confirm") {
    return (
      await endDateWaitWithCheckUser(row, now, "指定した日時になったため、確認待ちに戻しました。続け方を指示してください。")
    ).row;
  }
  const cancelled = await updateObservedWait(row, {
    status: "CANCELLED",
    activeKey: null,
    lastCheckedAt: now,
    lastError: null,
  });
  if (!cancelled.applied || cancelled.row.status !== "CANCELLED") return cancelled.row;
  await notifyOnce(cancelled.row, "date_ready", () =>
    postIssueComment(
      row.repositoryFullName,
      row.issueNumber,
      "指定した日時になったため、日付待ちを解除して未着手へ戻しました。",
    ),
  );
  return cancelled.row;
}

/**
 * 日付待ちを確認待ちへ戻して終える。**確認待ちを付けられてから待ちを終える**ので、付与に失敗したり
 * 途中で止まったりしても待ちが残り、次の巡回・操作でやり直せる。
 */
async function endDateWaitWithCheckUser(
  row: SessionDependencyWait,
  now: Date,
  comment: string,
): Promise<{ restored: boolean; row: SessionDependencyWait }> {
  if (!(await raiseCheckUser(row.repositoryFullName, row.issueNumber, "blocked"))) {
    const failed = await updateObservedWait(row, {
      lastCheckedAt: now,
      lastError: "確認待ちに戻せませんでした。再試行します",
    });
    return { restored: false, row: failed.row };
  }
  const cancelled = await updateObservedWait(row, {
    status: "CANCELLED",
    activeKey: null,
    lastCheckedAt: now,
    lastError: null,
  });
  if (!cancelled.applied || cancelled.row.status !== "CANCELLED") {
    // 付けている間に日時が先へ変えられていたら、付けた確認待ちを外し直す
    const latest = cancelled.row;
    if (latest.activeKey && latest.scheduledAt && latest.scheduledAt.getTime() > now.getTime()) {
      await clearCheckUserForDateWait(latest);
    }
    return { restored: true, row: latest };
  }
  await notifyOnce(cancelled.row, "date_confirm", () =>
    postIssueComment(row.repositoryFullName, row.issueNumber, comment),
  );
  return { restored: true, row: cancelled.row };
}

/**
 * 日付待ち（#6742）を、日時を待たずに今すぐ確認待ちへ戻す（画面の「今すぐ確認待ちに戻す」）。
 * `00.check-user`を付け直して待ちを終えるだけで、依存先の観測・再開は無い。
 */
export async function resolveDateWaitNow(
  id: string,
): Promise<DependencyWaitView | null | "not_date_wait" | "restore_failed"> {
  const row = await db.sessionDependencyWait.findUnique({ where: { id } });
  if (!row) return null;
  if (row.depRepository !== null || !row.activeKey || row.status !== "WAITING") return "not_date_wait";
  const ended = await endDateWaitWithCheckUser(
    row,
    new Date(),
    "日付待ちを解除して、確認待ちに戻しました。続け方を指示してください。",
  );
  return ended.restored ? toDependencyWaitView(ended.row) : "restore_failed";
}

async function releaseScheduledWait(
  row: SessionDependencyWait,
  results: ConditionResult[],
  now: Date,
): Promise<SessionDependencyWait> {
  const result = await updateObservedWait(row, {
    status: "CANCELLED",
    activeKey: null,
    lastCheckedAt: now,
    lastError: null,
    lastObservation: results,
  });
  if (!result.applied || result.row.status !== "CANCELLED") return result.row;
  await reportWaitProgress(row.repositoryFullName, row.issueNumber, "ready", ["planning", "implementation"]);
  await postIssueComment(
    row.repositoryFullName,
    row.issueNumber,
    `指定した日時になったため、依存先 ${row.depRepository}#${row.depNumber} の待機を解除して未着手へ戻しました。`,
  );
  return result.row;
}

async function trackRequested(row: SessionDependencyWait, now: Date): Promise<SessionDependencyWait> {
  if (!row.resumeJobId) {
    // 要求を取ったがジョブを積む前に落ちた。巡回が一定時間後に失敗として拾う
    const requestedAt = row.resumeRequestedAt?.getTime() ?? now.getTime();
    if (now.getTime() - requestedAt > DEPENDENCY_WAIT_RESUME_CONFIRM_TIMEOUT_MS) {
      return failResume(row, "再開の指示を積めないまま止まりました", now);
    }
    return row;
  }
  const job = await db.dispatchJob.findUnique({
    where: { id: row.resumeJobId },
    select: { status: true, message: true, finishedAt: true, kind: true },
  });
  if (!job) return failResume(row, "再開の指示ジョブが見つかりません", now);
  if (job.status === "SUCCEEDED") {
    // 巡回時刻で上書きすると、送信から巡回までに走ったツール・応答を見落とす。
    return (await updateObservedWait(row, {
      status: "RESUME_SENT",
      resumeSentAt: job.finishedAt ?? now,
    })).row;
  }
  if (job.status === "FAILED" || job.status === "TIMEOUT" || job.status === "CANCELED" || job.status === "SKIPPED") {
    // ジョブの具体的な理由を失敗理由へ載せる（#4383。「SKIPPED」だけで終えない）
    return failResume(
      row,
      job.kind === "LAUNCH"
        ? `セッションを起こし直せませんでした。${job.message ?? job.status}`
        : describeInstructionJobFailure(job.status, job.message),
      now,
    );
  }
  // 未処理のまま期限を過ぎたら、理由付きで止めて再試行を促す（送信待ちを無期限にしない）
  const requestedAt = row.resumeRequestedAt?.getTime() ?? now.getTime();
  if (job.kind === "LAUNCH") {
    // 起動は順番待ちが再開確認の期限を超えうる。結果はジョブ側の状態で受ける
    return now.getTime() - requestedAt > DEPENDENCY_WAIT_RELAUNCH_QUEUE_TIMEOUT_MS
      ? failResume(row, "セッションの起こし直しが順番待ちのまま期限を過ぎました。DeskMiniの稼働を確認してください", now)
      : row;
  }
  if (now.getTime() - requestedAt > DEPENDENCY_WAIT_RESUME_CONFIRM_TIMEOUT_MS) {
    return failResume(row, "再開の指示がDeskMiniに取り込まれないまま期限を過ぎました。DeskMiniの稼働を確認して再試行してください", now);
  }
  return row;
}

async function trackSent(row: SessionDependencyWait, now: Date): Promise<SessionDependencyWait> {
  const job = row.resumeJobId
    ? await db.dispatchJob.findUnique({
        where: { id: row.resumeJobId },
        select: { status: true, claimedAt: true, finishedAt: true, targetHost: true, tmuxSessionName: true },
      })
    : null;
  const session = await findDispatchSessionForIssue({
    repositoryFullName: row.repositoryFullName,
    issueNumber: row.issueNumber,
  });
  const sentAt = row.resumeSentAt ?? now;
  // INSTRUCTIONはRUNNINGを経由しない。成功報告のHTTPより先に活動が届く場合もあるため、
  // 成功済みジョブのclaim以降を照合する。要求・キュー登録時刻は使わない。
  const activityAfter = job?.claimedAt ?? job?.finishedAt ?? sentAt;
  const activityTimes = session
    ? [
        session.stepSeenAt,
        session.activity === "WORKING" || session.activity === "RESPONDED" ? session.activityAt : null,
      ]
    : [];
  if (
    job?.status === "SUCCEEDED" &&
    session?.state === "ALIVE" &&
    session.host === job.targetHost &&
    (!job.tmuxSessionName || session.tmuxSessionName === job.tmuxSessionName) &&
    activityTimes.some((value) => value != null && Date.parse(value) > activityAfter.getTime())
  ) {
    const result = await updateObservedWait(row, { status: "RESUMED", resumedAt: now, activeKey: null });
    if (!result.applied || result.row.status !== "RESUMED") return result.row;
    await reportWaitProgress(row.repositoryFullName, row.issueNumber, "implementation", ["ready"]);
    // 先の失敗で確認待ちが付いたまま、人の「作業を再開」で動き出した場合
    await clearResumeFailureCheckUser(row, isSessionWorking(session));
    await notifyOnce(result.row, "resumed", () =>
      postIssueComment(
        row.repositoryFullName,
        row.issueNumber,
        `依存先 ${row.depRepository}#${row.depNumber} の再開条件が成立したため、実装を再開しました。`,
      ),
    );
    return result.row;
  }
  if (now.getTime() - sentAt.getTime() > DEPENDENCY_WAIT_RESUME_CONFIRM_TIMEOUT_MS) {
    return failResume(row, "再開の指示を送りましたが、セッションが動き出したことを確認できませんでした", now);
  }
  return row;
}

/**
 * 再開に失敗した待ちを、その後に人が進めた作業から回収する（#5758）。
 *
 * 失敗した待ちは人の「作業を再開」でしか終わらなかったため、端末・Remote Control・終了した行の「作業を再開」で
 * 作業を進めると、実装PRがマージされても「依存待ち」が残り続けた（morrow#1312）。判定は
 * `decideResumeRecovery`。再開失敗で付けた`00.check-user`は、起点がそれだと言えるときだけ外す（#6133）。
 */
async function recoverFailedResume(
  row: SessionDependencyWait,
  now: Date,
  deps: Deps,
): Promise<SessionDependencyWait> {
  // 依存先の観測だけを差し替えた呼び出し（テストなど）では、GitHubを読みに行かない
  const observeOwn = deps.observeOwn;
  if (!observeOwn) return row;
  let own: OwnIssueObservation;
  try {
    own = await observeOwn(row.repositoryFullName, row.issueNumber);
  } catch (error) {
    if (error instanceof GithubApiError && error.status === 401) throw error;
    console.warn("[dependency-wait] 待っているIssueの状態を読めません", row.repositoryFullName, row.issueNumber, error);
    return (await updateObservedWait(row, { lastCheckedAt: now })).row;
  }
  const session = await findDispatchSessionForIssue({
    repositoryFullName: row.repositoryFullName,
    issueNumber: row.issueNumber,
  });
  const decision = decideResumeRecovery({
    failureReason: row.failureReason,
    autoRetryCount: row.autoRetryCount,
    resumeFailedAt: row.resumeFailedAt,
    satisfiedAt: row.satisfiedAt,
    issueState: own.state,
    implementationPrCreatedAt: own.implementationPrCreatedAt,
    sessionActivityTimes: session
      ? [
          session.stepSeenAt,
          session.activity === "WORKING" || session.activity === "RESPONDED" ? session.activityAt : null,
        ]
      : [],
  });
  if (decision.kind === "closed") {
    return (await updateObservedWait(row, { status: "CANCELLED", activeKey: null, lastCheckedAt: now })).row;
  }
  if (decision.kind === "none") {
    return (await updateObservedWait(row, { lastCheckedAt: now })).row;
  }
  // 失敗理由は残す（再開済みの説明で「自動の再開は見送られたが、その後作業が進んだ」と出すため）
  const result = await updateObservedWait(row, {
    status: "RESUMED",
    resumedAt: now,
    activeKey: null,
    lastCheckedAt: now,
  });
  if (!result.applied || result.row.status !== "RESUMED") return result.row;
  await reportWaitProgress(row.repositoryFullName, row.issueNumber, "implementation", ["ready"]);
  const checkUser = await clearResumeFailureCheckUser(row, decision.basis === "pr" || isSessionWorking(session));
  const checkUserNote = checkUser.cleared
    ? `再開の失敗で付いた確認待ち（\`00.check-user\`）は外しました。${
        checkUser.rerunPullRequest ? `PR #${checkUser.rerunPullRequest} の自動マージの判定をやり直します。` : ""
      }`
    : "再開の失敗で付いた確認待ち（`00.check-user`）が残っていて、ほかに確認することが無ければ外してください。";
  await notifyOnce(result.row, "recovered", () =>
    postIssueComment(
      row.repositoryFullName,
      row.issueNumber,
      `依存先 ${row.depRepository}#${row.depNumber} の待機は再開に失敗したままでしたが、その後${
        decision.basis === "pr" ? "このIssueの実装PRが作られた" : "このIssueのセッションが動き出した"
      }ため、依存待ちを終えました。\n\n${checkUserNote}`,
    ),
  );
  return result.row;
}

/**
 * 待っているIssue自体がcloseされたら、状態を問わず待ちを解除する（#5758）。closeのWebhookから呼ぶ。
 * 再開の指示は送らない（送出中のジョブも取り消さない）。
 */
export async function cancelDependencyWaitsForClosedIssue(
  repositoryFullName: string,
  issueNumber: number,
): Promise<number> {
  const result = await db.sessionDependencyWait.updateMany({
    where: { activeKey: activeKeyFor(repositoryFullName, issueNumber) },
    data: { status: "CANCELLED", activeKey: null },
  });
  return result.count;
}

/** 手動の再確認／再開（画面の「条件を再確認」「作業を再開」） */
export async function recheckDependencyWait(
  id: string,
  options: { resume: boolean; userId: string; stashInput?: boolean },
  deps: Deps = defaultDeps,
): Promise<DependencyWaitView | null> {
  return advanceDependencyWait(
    id,
    { manual: options.resume, userId: options.userId, stashInput: options.stashInput },
    deps,
  );
}

/**
 * pollerから呼ぶ1巡。イベントの欠落・サービス再起動を回収する定期照合を兼ねる。
 * 行ごとに実行権を取り、1件の障害で他を止めない。
 */
export async function runDependencyWaitSweep(
  deps: Deps = defaultDeps,
): Promise<{ scanned: number; actions: { id: string; status: string }[] }> {
  const now = deps.now();
  const rows = await db.sessionDependencyWait.findMany({ where: { activeKey: { not: null } } });
  const actions: { id: string; status: string }[] = [];
  for (const stored of rows) {
    try {
      const claim = await db.sessionDependencyWait.updateMany({
        where: {
          id: stored.id,
          OR: [
            { lastSweepAt: null },
            { lastSweepAt: { lt: new Date(now.getTime() - DEPENDENCY_WAIT_SWEEP_INTERVAL_MS) } },
          ],
        },
        data: { lastSweepAt: now },
      });
      if (claim.count !== 1) continue;
      stored.suspendedAt = (await forgetSuspensionIfRevived(stored)).suspendedAt;
      // 失敗して止まった待ちは、人の「作業を再開」を待つ。例外は一時的な理由（未送信入力・作業中）で
      // 見送られたものだけで、間隔を空けて上限回数まで自動で再試行する（#5005）
      let autoRetry = false;
      if (stored.status === "RESUME_FAILED") {
        // 再開失敗の通知が途中の行は、残り（未投稿ならコメント、それと確認待ち）をやり直す
        const key = pendingNotificationKey(stored.notifiedKey);
        if (key?.startsWith("failed:")) {
          await notifyWithCheckUser(stored, key, "blocked", () => postResumeFailedComment(stored), now);
        }
        const retryAt = nextDependencyResumeRetryAt(stored);
        if (!retryAt || now < retryAt) {
          // 再試行の時刻でなくても、人が進めた作業で待ちを終えられないかを間引いて見直す（#5758）
          const lastChecked = stored.lastCheckedAt?.getTime() ?? 0;
          if (now.getTime() - lastChecked < DEPENDENCY_RESUME_RECOVERY_INTERVAL_MS) continue;
          const recovered = await recoverFailedResume(stored as SessionDependencyWait, now, deps);
          if (recovered.status !== stored.status) actions.push({ id: stored.id, status: recovered.status });
          continue;
        }
        const counted = await db.sessionDependencyWait.updateMany({
          where: { id: stored.id, status: "RESUME_FAILED", autoRetryCount: stored.autoRetryCount },
          data: { autoRetryCount: stored.autoRetryCount + 1 },
        });
        if (counted.count !== 1) continue;
        autoRetry = true;
      }
      const view = await advanceDependencyWait(stored.id, { manual: false, autoRetry }, deps);
      if (view && view.status !== stored.status) actions.push({ id: stored.id, status: view.status });
    } catch (error) {
      console.error("[runDependencyWaitSweep]", stored.id, error);
    }
  }
  return { scanned: rows.length, actions };
}

/**
 * 「保留コメントと`11.local`だけが残る」既存の保留（#687相当）の依存先候補。待機の登録が無い
 * Issueのコメントから拾うだけで、**登録も再開もしない**（人が画面で確定する）。
 */
export async function findLegacyHoldCandidate(params: {
  repositoryFullName: string;
  issueNumber: number;
  commentBodies: readonly string[];
}): Promise<{ dependency: DependencyRef; excerpt: string } | null> {
  const active = await db.sessionDependencyWait.findUnique({
    where: { activeKey: activeKeyFor(params.repositoryFullName, params.issueNumber) },
  });
  if (active && isActiveDependencyWaitStatus(parseDependencyWaitStatus(active.status) ?? "WAITING")) {
    return null;
  }
  const candidate = detectLegacyHoldCandidate(params.commentBodies);
  return candidate && parseDependencyRef(candidate.dependency) ? candidate : null;
}
