/** 新方式の公開フロー（#5713）の画面用の読み出しと切り替え */
import { db } from "@/lib/db";
import { getInstallationToken } from "@/lib/github/app-auth";
import { fetchOpenPullRequestsForBase, fetchRepositoryFileText } from "@/lib/github/release-api";
import {
  checkIssueLabelsCallerTag,
  ISSUE_LABELS_CALLER_PATH,
  parsePublishVersionCaller,
  PUBLISH_CALLER_MISSING_MESSAGE,
  PUBLISH_CALLER_NO_REUSABLE_MESSAGE,
  PUBLISH_VERSION_REUSABLE_PATH,
  PUBLISH_VERSION_WORKFLOW,
  publishCallerRefMissingMessage,
  readDroppedPullRequests,
  supportsPublishFlow,
} from "@/lib/publish-flow/branch";
import { autoFixRounds, FIX_COST_LIMIT_USD, MAX_AUTO_FIX_ROUNDS, spentFixCost } from "@/lib/publish-flow/fix-decide";
import { isPublishFlowEnabled } from "@/lib/publish-flow/flow-setting";
import { readAutoPublishResult, type AutoPublishResult } from "@/lib/publish-flow/auto-start";
import { readAutoPublishSettings } from "@/lib/publish-flow/auto-settings";
import { loadPublishMac } from "@/lib/publish-flow/mac";
import { resolveStepTimes, STEP_EVENT_TYPES } from "@/lib/publish-flow/journey";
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
    const [issues, questions, sessions] = await Promise.all([
      db.issue.findMany({
        where: { repository: { fullName: repositoryFullName }, number: { in: issueNumbers } },
        select: { number: true, state: true, projectStatus: true, labels: { select: { name: true } } },
      }),
      db.sessionQuestionRequest.findMany({ where: { ...key, status: "WAITING" }, select: { issueNumber: true } }),
      db.dispatchSession.findMany({
        where: key,
        orderBy: { updatedAt: "desc" },
        select: { issueNumber: true, state: true, activity: true },
      }),
    ]);
    const waiting = new Set(questions.map((q) => q.issueNumber));
    for (const issue of issues) {
      const mine = sessions.filter((s) => s.issueNumber === issue.number);
      // 生きているセッションを優先し、無ければ最後に更新されたもの
      const session = mine.find((s) => s.state === "ALIVE") ?? mine[0] ?? null;
      states.set(
        issue.number,
        resolvePublishTaskState({
          issue: { state: issue.state, projectStatus: issue.projectStatus, labels: issue.labels.map((l) => l.name) },
          questionWaiting: waiting.has(issue.number),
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

export async function loadPublishFlowView(repositoryFullName: string): Promise<PublishFlowView> {
  if (!supportsPublishFlow(repositoryFullName)) return { available: false, enabled: false, publication: null };
  const enabled = await isPublishFlowEnabled(repositoryFullName);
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
  const autoPublish = enabled ? await loadAutoPublishLine(repositoryFullName) : null;
  if (!row) return { available: true, enabled, publication: null, autoPublish };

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
  return { available: true, enabled, publication, autoPublish };
}

function readFailure(fetched: { status: number | null; cause?: string }): string {
  return `版上げのcallerを確かめられませんでした（${fetched.cause ?? `GitHub API ${fetched.status ?? "通信失敗"}`}）。時間をおいて切り替えてください`;
}

/**
 * 版上げcaller（`release-flow-version.yml`）がdevelopにあり、参照先に共有の版上げworkflowがあるか（#5886）。
 * 一覧（`PUBLISH_FLOW_REPOSITORIES`）へ足しただけでは、callerの追加や参照タグの配布が済んでいないことがある。
 * 切り替えてから版上げを起動できないと、点検に合格した公開が版上げで止まるため、切り替えの時点で拒む。
 * 問題が無ければnull、あれば利用者向けの理由
 */
async function checkPublishVersionCaller(owner: string, repo: string, token: string): Promise<string | null> {
  const caller = await fetchRepositoryFileText(owner, repo, `.github/workflows/${PUBLISH_VERSION_WORKFLOW}`, "develop", token);
  if (caller.kind === "missing") return PUBLISH_CALLER_MISSING_MESSAGE;
  if (caller.kind === "error") return readFailure(caller);
  const target = parsePublishVersionCaller(caller.text);
  if (target.kind === "none") return PUBLISH_CALLER_NO_REUSABLE_MESSAGE;
  if (target.kind === "local") return null;
  const [targetOwner, targetRepo] = target.repository.split("/");
  const reusable = await fetchRepositoryFileText(targetOwner, targetRepo, PUBLISH_VERSION_REUSABLE_PATH, target.ref, token);
  if (reusable.kind === "missing") return publishCallerRefMissingMessage(target);
  if (reusable.kind === "error") return readFailure(reusable);
  // 公開PRの進捗連携（Release・Done）は参照タグがv57以上でないと動かない（#5919）
  const labels = await fetchRepositoryFileText(owner, repo, ISSUE_LABELS_CALLER_PATH, "develop", token);
  if (labels.kind === "error") return readFailure(labels);
  return checkIssueLabelsCallerTag(labels.kind === "missing" ? null : labels.text);
}

/** 切り替え。新旧を同じリポジトリで同時に動かさないよう、どちらかが進行中なら拒む */
export async function setPublishFlowEnabled(
  repositoryFullName: string,
  enabled: boolean,
  userId: string,
): Promise<{ ok: true } | { ok: false; message: string }> {
  if (await db.publication.findFirst({ where: { activeKey: repositoryFullName }, select: { id: true } })) {
    return { ok: false, message: "進行中の公開があります。完了か中止の後に切り替えてください" };
  }
  if (enabled) {
    const repository = await db.repository.findFirst({ where: { fullName: repositoryFullName }, include: { installation: true } });
    if (!repository) return { ok: false, message: "リポジトリが見つかりません" };
    const token = await getInstallationToken(repository.installation.installationId);
    const open = await fetchOpenPullRequestsForBase(repository.ownerLogin, repository.name, "main", token);
    if (open.length > 0) {
      return { ok: false, message: `main向けのPR（#${open[0].number}）が開いています。旧方式のリリースを終えてから切り替えてください` };
    }
    const caller = await checkPublishVersionCaller(repository.ownerLogin, repository.name, token);
    if (caller) return { ok: false, message: caller };
  }
  await db.publishFlowSetting.upsert({
    where: { repositoryFullName },
    create: { repositoryFullName, enabled, updatedByUserId: userId },
    update: { enabled, updatedByUserId: userId },
  });
  return { ok: true };
}
