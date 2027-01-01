/** 公開フロー（#5713）の画面用の読み出し */
import { db } from "@/lib/db";
import { getInstallationToken } from "@/lib/github/app-auth";
import { readDroppedPullRequests, supportsPublishFlow } from "@/lib/publish-flow/branch";
import { loadPublishReadiness } from "@/lib/publish-flow/readiness";
import { autoFixRounds, FIX_COST_LIMIT_USD, MAX_AUTO_FIX_ROUNDS, spentFixCost } from "@/lib/publish-flow/fix-decide";
import { readAutoPublishResult, type AutoPublishResult } from "@/lib/publish-flow/auto-start";
import { readAutoPublishSettings } from "@/lib/publish-flow/auto-settings";
import { loadPublishMac } from "@/lib/publish-flow/mac";
import { resolveStepTimes, STEP_EVENT_TYPES } from "@/lib/publish-flow/journey";
import { loadPostReleaseChecklists } from "@/lib/publish-flow/post-release-check-run";
import { resolvePublishTaskState, type PublishTaskState } from "@/lib/publish-flow/task-state";
import type {
  PublicationView,
  PublishCheckKind,
  PublishCheckState,
  PublishFlowView,
  PublishQuestionKind,
  PublishQuestionOption,
  PublishStatus,
  PublishStep,
} from "@/lib/publish-flow/types";
import { isBumpKind } from "@/lib/semver-bump";

/** `Publication.contents`（JSON）を画面の形へ。壊れていれば空 */
function readContents(value: unknown): Pick<PublicationView, "contents" | "systemPullRequests"> {
  const numbers = (list: unknown) => (Array.isArray(list) ? list.filter((n): n is number => Number.isInteger(n)) : []);
  const record = (value && typeof value === "object" ? value : {}) as {
    pullRequests?: unknown;
    issues?: unknown;
    systemPullRequests?: unknown;
  };
  return {
    contents: { pullRequests: numbers(record.pullRequests), issues: numbers(record.issues) },
    systemPullRequests: numbers(record.systemPullRequests),
  };
}

/**
 * 起票した作業のIssueごとの状態（#6100）。Issue・回答待ち・セッションをそれぞれ1回でまとめて引く。
 * 表示専用なので、読めなければ空を返して公開の表示は止めない（チップを出さないだけ）
 */
async function loadTaskStates(repositoryFullName: string, issueNumbers: number[]): Promise<Map<number, PublishTaskState | null>> {
  const states = new Map<number, PublishTaskState | null>();
  if (issueNumbers.length === 0) return states;
  const key = { repositoryFullName, issueNumber: { in: issueNumbers } };
  try {
    const [issues, questions, approvals, sessions] = await Promise.all([
      db.issue.findMany({
        where: { repository: { fullName: repositoryFullName }, number: { in: issueNumbers } },
        select: { number: true, state: true, projectStatus: true, labels: { select: { name: true } } },
      }),
      db.sessionQuestionRequest.findMany({ where: { ...key, status: "WAITING" }, select: { issueNumber: true } }),
      db.manualStepCommandApproval.findMany({
        where: { ...key, status: "WAITING", expiresAt: { gt: new Date() } },
        select: { issueNumber: true },
      }),
      db.dispatchSession.findMany({
        where: key,
        orderBy: { updatedAt: "desc" },
        select: { issueNumber: true, state: true, activity: true },
      }),
    ]);
    const waiting = new Set(questions.map((q) => q.issueNumber));
    const approving = new Set(approvals.map((a) => a.issueNumber));
    for (const issue of issues) {
      const mine = sessions.filter((s) => s.issueNumber === issue.number);
      // 生きているセッションを優先し、無ければ最後に更新されたもの
      const session = mine.find((s) => s.state === "ALIVE") ?? mine[0] ?? null;
      states.set(
        issue.number,
        resolvePublishTaskState({
          issue: { state: issue.state, projectStatus: issue.projectStatus, labels: issue.labels.map((l) => l.name) },
          questionWaiting: waiting.has(issue.number),
          commandWaiting: approving.has(issue.number),
          session,
        }),
      );
    }
  } catch (error) {
    console.error("[publish-flow] 起票した作業の状態を読めませんでした:", error);
  }
  return states;
}

/** 自動公開（#6229）の直近の判定。自動公開がOFFなら出さない（古い判定を見せない） */
async function loadAutoPublishLine(repositoryFullName: string): Promise<AutoPublishResult | null> {
  if (!(await readAutoPublishSettings()).enabled) return null;
  const setting = await db.publishFlowSetting.findUnique({ where: { repositoryFullName }, select: { autoLastResult: true } });
  return readAutoPublishResult(setting?.autoLastResult ?? null);
}

/** 公開を始められない理由（版上げの準備不足など）。確かめられないときは表示を止めず、開始時の確認に任せる */
async function loadBlockedReason(repositoryFullName: string): Promise<string | null> {
  try {
    const repository = await db.repository.findFirst({ where: { fullName: repositoryFullName }, include: { installation: true } });
    if (!repository) return null;
    const token = await getInstallationToken(repository.installation.installationId);
    return await loadPublishReadiness(repository.ownerLogin, repository.name, token);
  } catch (error) {
    console.error("[publish-flow] 公開の準備を確かめられませんでした:", error);
    return null;
  }
}

export async function loadPublishFlowView(repositoryFullName: string): Promise<PublishFlowView> {
  if (!supportsPublishFlow(repositoryFullName)) return { available: false, blocked: null, publication: null };
  const row = await db.publication.findFirst({
    where: { repositoryFullName },
    orderBy: { sequence: "desc" },
    include: {
      checks: { orderBy: { updatedAt: "desc" } },
      events: { orderBy: { createdAt: "desc" }, take: 20 },
      fixes: true,
      tasks: { orderBy: { createdAt: "asc" } },
      questions: { where: { answeredAt: null }, orderBy: { createdAt: "desc" }, take: 1 },
    },
  });
  const autoPublish = await loadAutoPublishLine(repositoryFullName);
  // 進行中の公開があるときは、開始の準備を確かめ直さない
  const running = row?.status === "running" || row?.status === "your_turn";
  const blocked = running ? null : await loadBlockedReason(repositoryFullName);
  if (!row) return { available: true, blocked, publication: null, autoPublish };

  // 現在の対象（head・base）の点検結果だけを出す
  const checks = row.checks.filter((c) => c.headSha === row.headSha && c.baseSha === row.baseSha);
  const active = row.status === "running" || row.status === "your_turn";
  const open = active ? row.questions[0] : undefined;
  // 画面の履歴（直近20件）とは別に、工程の移り変わりだけを読む（#5867）
  const stepEvents = await db.publicationEvent.findMany({
    where: { publicationId: row.id, type: { in: STEP_EVENT_TYPES } },
    select: { type: true, createdAt: true },
  });
  // この公開のブランチへ取り込んだ修正だけを数える（developへの戻し・競合解消は含めない）
  const applied = row.fixes.filter((f) => f.status === "applied" && ["fix", "merge", "drop"].includes(f.mode));
  // 表示専用。読めなくても公開の表示は止めない（成功へは倒さず、チップを出さない）
  const mac =
    row.pullRequestNumber !== null && row.baseSha && row.headSha
      ? await loadPublishMac(repositoryFullName, row.pullRequestNumber, { baseSha: row.baseSha, headSha: row.headSha }).catch(
          (error) => {
            console.error("[publish-flow] Mac検証の記録を読めませんでした:", error);
            return null;
          },
        )
      : null;
  const taskStates = await loadTaskStates(
    repositoryFullName,
    row.tasks.map((t) => t.issueNumber),
  );
  const checkList =
    row.status === "done"
      ? ((await loadPostReleaseChecklists({ repositoryFullNames: [repositoryFullName] })).find(
          (c) => c.publicationId === row.id,
        ) ?? null)
      : null;
  const publication: PublicationView = {
    id: row.id,
    sequence: row.sequence,
    status: row.status as PublishStatus,
    step: row.step as PublishStep,
    branch: row.branch,
    pullRequestNumber: row.pullRequestNumber,
    version: row.version,
    reason: row.reason,
    needsConfirm: row.reasonKind === "confirm",
    autoResume: row.reasonKind !== "no_resume",
    merged: row.mergeSha !== null,
    question: open
      ? {
          id: open.id,
          kind: open.kind as PublishQuestionKind,
          question: open.question,
          detail: open.detail,
          options: open.options as PublishQuestionOption[],
          recommendation: open.recommendation,
          reason: open.reason,
        }
      : null,
    fix: {
      rounds: autoFixRounds(row.fixes),
      maxRounds: MAX_AUTO_FIX_ROUNDS,
      costUsd: spentFixCost(row.fixes),
      costLimitUsd: FIX_COST_LIMIT_USD,
    },
    tasks: row.tasks.map((t) => ({
      kind: t.kind as "manual" | "post_release",
      issueNumber: t.issueNumber,
      title: t.title,
      state: taskStates.get(t.issueNumber) ?? null,
    })),
    checkList,
    mac,
    waivedReview: row.waivedReview,
    bumpKind: isBumpKind(row.bumpKind) ? row.bumpKind : null,
    kind: row.kind === "hotfix" ? "hotfix" : "release",
    rollbackTag: row.rollbackTag,
    rollbackUnconfirmed: row.rollbackTag !== null && open?.kind === "deploy_failed",
    ...readContents(row.contents),
    droppedPullRequests: readDroppedPullRequests(row.fixes),
    startedAt: row.createdAt.toISOString(),
    finishedAt: row.finishedAt?.toISOString() ?? null,
    checks: checks.map((c) => ({ kind: c.kind as PublishCheckKind, state: c.state as PublishCheckState, message: c.message })),
    events: row.events.map((e) => ({ message: e.message, createdAt: e.createdAt.toISOString() })),
    stepTimes: resolveStepTimes({
      events: stepEvents,
      fixFinishedAt: applied.map((f) => f.finishedAt),
      finishedAt: row.status === "done" ? row.finishedAt : null,
    }),
    fixApplied: applied.length > 0,
  };
  return { available: true, blocked, publication, autoPublish };
}
