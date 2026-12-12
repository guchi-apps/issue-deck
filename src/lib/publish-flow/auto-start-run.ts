/**
 * 条件付きの自動公開（#6229）の巡回。pollerの`deploy-recovery-series/sweep`へ相乗りし、新方式の公開フローへ
 * 切り替えた各リポジトリで材料を集めて`decideAutoPublish`へ渡す。開始は人の「公開する」と同じ
 * `startPublication`を、自動公開をONにした人の名義で呼ぶ（新しい実行経路は作らない）。
 *
 * - 判定はリポジトリごとに`AUTO_PUBLISH_SWEEP_INTERVAL_MS`に1回。`autoLastSweepAt`の条件付き更新で排他にする
 * - 直近の判定は`autoLastResult`へ保存し、公開画面の1行に出す
 * - 開始したdevelopの先端は`autoLastTriedSha`へ残し、中止・停止した公開と同じ内容では開始し直さない
 */
import { db } from "@/lib/db";
import { GithubApiError } from "@/lib/github/github-api-error";
import { fetchBranchHeadSha, fetchOpenPullRequestsForBase } from "@/lib/github/release-api";
import { advancePublication, startPublication } from "@/lib/publish-flow/advance";
import { isReleaseHeadRef, supportsPublishFlow } from "@/lib/publish-flow/branch";
import { publishWorkPullRequests } from "@/lib/publish-flow/decide";
import { loadFixContext } from "@/lib/publish-flow/fix";
import { fetchCompareCommits } from "@/lib/publish-flow/github";
import { readAutoPublishSettings } from "@/lib/publish-flow/auto-settings";
import { decideAutoPublish, type AutoPublishResult, type AutoPublishSettings } from "@/lib/publish-flow/auto-start";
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

/** 最後の作業の時刻。developの最新コミット・実装の開始・セッションの最後の報告のうち最も新しいもの */
async function loadLastWorkAt(repositoryFullName: string, developCommittedAt: string | null): Promise<Date | null> {
  const [run, session] = await Promise.all([
    db.implementationRun.findFirst({ where: { repositoryFullName }, orderBy: { startedAt: "desc" }, select: { startedAt: true } }),
    db.dispatchSession.findFirst({ where: { repositoryFullName }, orderBy: { lastReportedAt: "desc" }, select: { lastReportedAt: true } }),
  ]);
  const times = [run?.startedAt ?? null, session?.lastReportedAt ?? null, developCommittedAt ? new Date(developCommittedAt) : null]
    .filter((time): time is Date => time !== null && Number.isFinite(time.getTime()));
  return times.length > 0 ? new Date(Math.max(...times.map((time) => time.getTime()))) : null;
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
    db.dispatchSession.findMany({ where: { repositoryFullName, state: "ALIVE" }, select: { issueNumber: true } }),
    settings.enabledByUserId ? starterHasAccess(settings.enabledByUserId, repositoryFullName) : Promise.resolve(false),
  ]);
  if (!developSha) throw new Error("developの先端を取得できません");
  const commits = await fetchCompareCommits(ctx.owner, ctx.repo, "main", developSha, ctx.token);
  const developCommittedAt = commits.reduce<string | null>(
    (latest, commit) => (commit.committedAt && (!latest || Date.parse(commit.committedAt) > Date.parse(latest)) ? commit.committedAt : latest),
    null,
  );
  const decision = decideAutoPublish(settings, {
    developSha,
    workPullRequests: publishWorkPullRequests(commits),
    lastWorkAt: await loadLastWorkAt(repositoryFullName, developCommittedAt),
    openWorkPullRequests: openDevelop
      .filter((pr) => !isReleaseHeadRef(pr.head.ref) && !isSystemBranch(pr.head.ref))
      .map((pr) => pr.number),
    aliveSessionIssues: [...new Set(aliveSessions.map((session) => session.issueNumber))],
    activePublication: active !== null,
    openMainPullRequest: openMain[0]?.number ?? null,
    lastTriedSha,
    starterHasAccess: access,
    now,
  });
  if (!decision) return { result: { kind: "wait", message: "自動公開はOFFです", at: now.toISOString(), pending: 0, oldestHours: null, idleForHours: null }, startedId: null, triedSha: null };
  const { trigger, ...result } = decision;
  if (decision.kind !== "start" || !trigger || !settings.enabledByUserId) return { result, startedId: null, triedSha: null };

  const started = await startPublication(repositoryFullName, settings.enabledByUserId, null, trigger);
  if (!started.ok) {
    // 判定と開始の間に状況が変わった（進行中の公開・main向けPR・変更なし）。次の判定まで静かに待つ
    return { result: { ...result, kind: "wait", message: `開始を見送りました: ${started.message}` }, startedId: null, triedSha: null };
  }
  return { result: { ...result, message: "条件を満たしたため公開を開始しました" }, startedId: started.publicationId, triedSha: developSha };
}

export async function runAutoPublishSweep(now = new Date()): Promise<AutoPublishSweepSummary> {
  const settings = await readAutoPublishSettings();
  const summary: AutoPublishSweepSummary = { evaluated: 0, started: [] };
  if (!settings.enabled) return summary;
  const rows = await db.publishFlowSetting.findMany({
    where: { enabled: true },
    select: { repositoryFullName: true, autoLastTriedSha: true },
  });
  for (const row of rows) {
    if (!supportsPublishFlow(row.repositoryFullName)) continue;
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
