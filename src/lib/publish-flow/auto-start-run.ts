/**
 * 条件付きの自動公開（#6229）の巡回。pollerの`deploy-recovery-series/sweep`へ相乗りし、公開の対象の各リポジトリで材料を集めて`decideAutoPublish`へ渡す。開始は人の「公開する」と同じ
 * `startPublication`を、自動公開をONにした人の名義で呼ぶ（新しい実行経路は作らない）。
 *
 * - 判定はリポジトリごとに`AUTO_PUBLISH_SWEEP_INTERVAL_MS`に1回。`autoLastSweepAt`の条件付き更新で排他にする
 * - 直近の判定は`autoLastResult`へ保存し、公開画面の1行に出す
 * - 開始したdevelopの先端は`autoLastTriedSha`へ残し、中止・停止した公開と同じ内容では開始し直さない
 */
import { db } from "@/lib/db";
import { GithubApiError } from "@/lib/github/github-api-error";
import { fetchPullRequest } from "@/lib/github/pull-requests-api";
import { fetchBranchHeadSha, fetchOpenPullRequestsForBase } from "@/lib/github/release-api";
import { advancePublication, startPublication } from "@/lib/publish-flow/advance";
import { isReleaseHeadRef, supportsPublishFlow } from "@/lib/publish-flow/branch";
import { publishWorkPullRequests } from "@/lib/publish-flow/decide";
import { loadFixContext } from "@/lib/publish-flow/fix";
import { fetchCompareCommits } from "@/lib/publish-flow/github";
import { readAutoPublishSettings } from "@/lib/publish-flow/auto-settings";
import {
  decideAutoPublish,
  sessionLastMovedAt,
  type AutoPublishResult,
  type AutoPublishSettings,
} from "@/lib/publish-flow/auto-start";
import { checksAutoPublishUsage, describeAutoPublishUsageBlock, loadAutoPublishUsage } from "@/lib/publish-flow/auto-start-usage";
import { decidePublishIntent, type PublishIntent } from "@/lib/publish-flow/publish-intent";
import { isSystemBranch } from "@/lib/system-branch";

export const AUTO_PUBLISH_SWEEP_INTERVAL_MS = 10 * 60_000;

export type AutoPublishSweepSummary = { evaluated: number; started: string[] };

async function starterHasAccess(userId: string, repositoryFullName: string): Promise<boolean> {
  const repository = await db.repository.findFirst({
    where: { fullName: repositoryFullName, archived: false, installation: { userInstallations: { some: { userId } } } },
    select: { id: true },
  });
  return repository !== null;
}

/** セッションの最後の動きを求めるのに読む列（`sessionLastMovedAt`） */
const SESSION_MOVEMENT_SELECT = {
  issueNumber: true,
  state: true,
  activity: true,
  activityAt: true,
  stepSeenAt: true,
  interruptedAt: true,
  firstSeenAt: true,
} as const;

/** 最後の動きを見るセッションの件数。報告の新しい順に見るので、古い行まで全部は読まない */
const LAST_WORK_SESSION_LIMIT = 50;

/**
 * 最後の作業の時刻。developの最新コミット・実装の開始・セッションの最後の動きのうち最も新しいもの。
 * セッションは`lastReportedAt`ではなく最後の動きを見る（#6267。起動したままだと定期報告で常に新しくなるため）
 */
async function loadLastWorkAt(repositoryFullName: string, developCommittedAt: string | null, now: Date): Promise<Date | null> {
  const [run, sessions] = await Promise.all([
    db.implementationRun.findFirst({ where: { repositoryFullName }, orderBy: { startedAt: "desc" }, select: { startedAt: true } }),
    db.dispatchSession.findMany({
      where: { repositoryFullName },
      orderBy: { lastReportedAt: "desc" },
      take: LAST_WORK_SESSION_LIMIT,
      select: SESSION_MOVEMENT_SELECT,
    }),
  ]);
  const sessionTimes = sessions.map((session) => sessionLastMovedAt(session, now));
  const times = [run?.startedAt ?? null, ...sessionTimes, developCommittedAt ? new Date(developCommittedAt) : null]
    .filter((time): time is Date => time !== null && Number.isFinite(time.getTime()));
  return times.length > 0 ? new Date(Math.max(...times.map((time) => time.getTime()))) : null;
}

/**
 * マージ済みPRの本文の控え（#6252）。本文の印を読むため未公開の作業PRを毎回1件ずつ取ると、判定のたびに
 * 件数ぶんのAPIを使う。マージ後の本文はまず変わらないので1時間だけ控え、印を書き換えた場合も1時間で効く
 */
const PULL_REQUEST_BODY_TTL_MS = 60 * 60_000;
const pullRequestBodyCache = new Map<string, { body: string | null; at: number }>();
/** 1回の判定で本文を取りに行く上限。超えた分は印なしとして扱う（Issueのラベルで決まる） */
const MAX_BODY_FETCHES = 30;

async function loadPullRequestBodies(
  ctx: { owner: string; repo: string; token: string },
  repositoryFullName: string,
  numbers: readonly number[],
  now: number,
): Promise<Map<number, string | null>> {
  const bodies = new Map<number, string | null>();
  let fetched = 0;
  for (const number of numbers) {
    const key = `${repositoryFullName}#${number}`;
    const cached = pullRequestBodyCache.get(key);
    if (cached && now - cached.at < PULL_REQUEST_BODY_TTL_MS) {
      bodies.set(number, cached.body);
      continue;
    }
    if (fetched >= MAX_BODY_FETCHES) continue;
    fetched += 1;
    try {
      const pullRequest = await fetchPullRequest(ctx.owner, ctx.repo, number, ctx.token);
      pullRequestBodyCache.set(key, { body: pullRequest.body ?? null, at: now });
      bodies.set(number, pullRequest.body ?? null);
    } catch (error) {
      // 1件取れなくても判定は止めない（印なしとして扱い、Issueのラベルで決まる）
      console.error("[publish-flow] PR本文を取得できませんでした", key, error);
    }
  }
  return bodies;
}

/** 作業Issueの種別ラベル（DBの同期済みラベル） */
async function loadIssueLabels(repositoryFullName: string, issueNumbers: readonly number[]): Promise<Map<number, string[]>> {
  if (issueNumbers.length === 0) return new Map();
  const issues = await db.issue.findMany({
    where: { repository: { fullName: repositoryFullName }, number: { in: [...issueNumbers] } },
    select: { number: true, labels: { select: { name: true } } },
  });
  return new Map(issues.map((issue) => [issue.number, issue.labels.map((label) => label.name)]));
}

/** 未公開の作業PRごとの公開の扱い（#6252） */
async function classifyWorkPullRequests(
  ctx: { owner: string; repo: string; token: string },
  repositoryFullName: string,
  work: readonly { number: number; mergedAt: string | null; issueNumber: number | null }[],
  now: Date,
): Promise<{ number: number; mergedAt: string | null; intent: PublishIntent }[]> {
  if (work.length === 0) return [];
  const [bodies, labels] = await Promise.all([
    loadPullRequestBodies(ctx, repositoryFullName, work.map((pr) => pr.number), now.getTime()),
    loadIssueLabels(repositoryFullName, work.flatMap((pr) => (pr.issueNumber !== null ? [pr.issueNumber] : []))),
  ]);
  return work.map((pr) => ({
    number: pr.number,
    mergedAt: pr.mergedAt,
    intent: decidePublishIntent({
      body: bodies.get(pr.number),
      issueLabels: pr.issueNumber !== null ? (labels.get(pr.issueNumber) ?? []) : [],
    }).intent,
  }));
}

/** 1リポジトリぶん。開始したら公開のIDを返す */
async function evaluateRepository(
  repositoryFullName: string,
  settings: AutoPublishSettings,
  lastTriedSha: string | null,
  now: Date,
): Promise<{ result: AutoPublishResult; startedId: string | null; triedSha: string | null }> {
  const ctx = await loadFixContext(repositoryFullName);
  if (!ctx) {
    return {
      result: { kind: "blocked", message: "リポジトリが見つかりません", at: now.toISOString(), pending: 0, oldestHours: null, idleForHours: null },
      startedId: null,
      triedSha: null,
    };
  }
  const [developSha, active, openMain, openDevelop, aliveSessions, access] = await Promise.all([
    fetchBranchHeadSha(ctx.owner, ctx.repo, "develop", ctx.token),
    db.publication.findFirst({ where: { activeKey: repositoryFullName }, select: { id: true } }),
    fetchOpenPullRequestsForBase(ctx.owner, ctx.repo, "main", ctx.token),
    fetchOpenPullRequestsForBase(ctx.owner, ctx.repo, "develop", ctx.token),
    db.dispatchSession.findMany({ where: { repositoryFullName, state: "ALIVE" }, select: SESSION_MOVEMENT_SELECT }),
    settings.enabledByUserId ? starterHasAccess(settings.enabledByUserId, repositoryFullName) : Promise.resolve(false),
  ]);
  if (!developSha) throw new Error("developの先端を取得できません");
  const commits = await fetchCompareCommits(ctx.owner, ctx.repo, "main", developSha, ctx.token);
  const developCommittedAt = commits.reduce<string | null>(
    (latest, commit) => (commit.committedAt && (!latest || Date.parse(commit.committedAt) > Date.parse(latest)) ? commit.committedAt : latest),
    null,
  );
  const workPullRequests = settings.featureTrigger
    ? await classifyWorkPullRequests(ctx, repositoryFullName, publishWorkPullRequests(commits), now)
    : publishWorkPullRequests(commits).map((pr) => ({ ...pr, intent: "batch" as const }));
  const decision = decideAutoPublish(settings, {
    developSha,
    workPullRequests,
    lastWorkAt: await loadLastWorkAt(repositoryFullName, developCommittedAt, now),
    openWorkPullRequests: openDevelop
      .filter((pr) => !isReleaseHeadRef(pr.head.ref) && !isSystemBranch(pr.head.ref))
      .map((pr) => ({ number: pr.number, updatedAt: pr.updated_at ?? null })),
    aliveSessions: aliveSessions.map((session) => ({ issueNumber: session.issueNumber, lastMovedAt: sessionLastMovedAt(session, now) })),
    activePublication: active !== null,
    openMainPullRequest: openMain[0]?.number ?? null,
    lastTriedSha,
    starterHasAccess: access,
    now,
  });
  if (!decision) return { result: { kind: "wait", message: "自動公開はOFFです", at: now.toISOString(), pending: 0, oldestHours: null, idleForHours: null }, startedId: null, triedSha: null };
  const { trigger, ...result } = decision;
  if (decision.kind !== "start" || !trigger || !settings.enabledByUserId) return { result, startedId: null, triedSha: null };

  // 使用枠は開始する直前にだけ確かめる（取得が推論を1回送るため）。見送りは試した内容に数えず、次の判定でやり直す
  if (checksAutoPublishUsage(settings)) {
    const block = describeAutoPublishUsageBlock(settings, await loadAutoPublishUsage(), now);
    if (block) return { result: { ...result, kind: "wait", message: `待機中 — ${block}` }, startedId: null, triedSha: null };
  }

  const started = await startPublication(repositoryFullName, settings.enabledByUserId, null, { autoTrigger: trigger });
  if (!started.ok) {
    // 判定と開始の間に状況が変わった（進行中の公開・main向けPR・変更なし）。次の判定まで静かに待つ
    return { result: { ...result, kind: "wait", message: `開始を見送りました: ${started.message}` }, startedId: null, triedSha: null };
  }
  const startedMessage =
    trigger.reason === "feature" && trigger.nowPullRequests?.length
      ? `条件を満たしたため公開を開始しました — 公開を進めるPR ${trigger.nowPullRequests.map((number) => `#${number}`).join("、")}`
      : "条件を満たしたため公開を開始しました";
  return { result: { ...result, message: startedMessage }, startedId: started.publicationId, triedSha: developSha };
}

function manualPublishResult(message: string, now: Date): AutoPublishResult {
  return {
    kind: "wait",
    message,
    at: now.toISOString(),
    pending: 0,
    oldestHours: null,
    idleForHours: null,
  };
}

export async function runAutoPublishSweep(now = new Date()): Promise<AutoPublishSweepSummary> {
  const settings = await readAutoPublishSettings();
  const summary: AutoPublishSweepSummary = { evaluated: 0, started: [] };
  if (!settings.enabled) return summary;
  const repositories = await db.repository.findMany({ where: { archived: false }, select: { fullName: true } });
  const names = [...new Set(repositories.map((repository) => repository.fullName))].filter(supportsPublishFlow);
  for (const repositoryFullName of names) {
    const row = await db.publishFlowSetting.upsert({
      where: { repositoryFullName },
      // `enabled: false`は利用者が無効にした記録だけに使うので、巡回が作る行は有効にする
      create: { repositoryFullName, enabled: true, updatedByUserId: settings.enabledByUserId ?? "" },
      update: {},
      select: { repositoryFullName: true, enabled: true, autoLastTriedSha: true },
    });
    // 同じリポジトリを間を置かずに判定しない（並行した巡回の排他も兼ねる）
    const claimed = await db.publishFlowSetting.updateMany({
      where: {
        repositoryFullName: row.repositoryFullName,
        OR: [{ autoLastSweepAt: null }, { autoLastSweepAt: { lt: new Date(now.getTime() - AUTO_PUBLISH_SWEEP_INTERVAL_MS) } }],
      },
      data: { autoLastSweepAt: now },
    });
    if (claimed.count === 0) continue;
    summary.evaluated += 1;
    // 以前「旧方式へ戻す」で無効にしたリポジトリは、人が「公開する」を押すまで無操作で本番へ出さない（#6536）
    if (!row.enabled) {
      await db.publishFlowSetting.update({
        where: { repositoryFullName: row.repositoryFullName },
        data: { autoLastResult: manualPublishResult("以前に公開フローを無効にしたため、一度「公開する」で公開するまで自動公開しません", now) },
      });
      continue;
    }
    // 一度も公開を完了していないリポジトリは、無操作で本番へ出さない。初回は人が「公開する」を押す（#6536）
    const published = await db.publication.findFirst({
      where: { repositoryFullName: row.repositoryFullName, status: "done" },
      select: { id: true },
    });
    if (!published) {
      await db.publishFlowSetting.update({
        where: { repositoryFullName: row.repositoryFullName },
        data: { autoLastResult: manualPublishResult("一度も公開していないため、初回は「公開する」で公開してください", now) },
      });
      continue;
    }
    try {
      const { result, startedId, triedSha } = await evaluateRepository(row.repositoryFullName, settings, row.autoLastTriedSha, now);
      await db.publishFlowSetting.update({
        where: { repositoryFullName: row.repositoryFullName },
        data: { autoLastResult: result, ...(triedSha ? { autoLastTriedSha: triedSha } : {}) },
      });
      if (startedId) {
        summary.started.push(row.repositoryFullName);
        await advancePublication(startedId);
      }
    } catch (error) {
      // 一時的な取得の失敗は次の判定でやり直す。直近の判定は上書きしない（画面が待機の理由を失わない）
      console.error("[publish-flow] 自動公開の判定ができませんでした", row.repositoryFullName, error);
      if (error instanceof GithubApiError && (error.status === 401 || error.status === 403 || error.status === 404)) {
        await db.publishFlowSetting.update({
          where: { repositoryFullName: row.repositoryFullName },
          data: {
            autoLastResult: {
              kind: "blocked",
              message: `GitHubから状況を取得できません（${error.status}）`,
              at: now.toISOString(),
              pending: 0,
              oldestHours: null,
              idleForHours: null,
            },
          },
        });
      }
    }
  }
  return summary;
}
