/**
 * 新方式の公開フローの自動修正と質問のIO（#5714）。次の1手の判定は`fix-decide.ts`、工程の進行は`advance.ts`。
 *
 * **修正はそのままリリースブランチへ入れない。** ジョブは`release-fix/<番号>-<回>`へpushするだけで、
 * ここが差分を確かめてから取り込む。確認の要る箇所に触れていれば、取り込む前に利用者へ聞く。
 */
import { Prisma, type Publication, type PublicationFix, type PublicationQuestion } from "@prisma/client";

import { db } from "@/lib/db";
import { requestReleaseFixJob } from "@/lib/dispatch/release-fix-jobs";
import { getInstallationToken } from "@/lib/github/app-auth";
import { compareBranches } from "@/lib/github/branches-api";
import { GithubApiError } from "@/lib/github/github-api-error";
import { createPullRequest, deleteBranch, fetchBranchHeadSha, fetchComparePatches, fetchPullMergeInfo } from "@/lib/github/release-api";
import { GITHUB_API, githubFetch } from "@/lib/github/request";
import { publishReapplyTitle } from "@/lib/publish-flow/branch";
import {
  autoFixRounds,
  choiceQuestion,
  decideAnswerEffect,
  isFixAttempt,
  manualQuestion,
  nextFixBudget,
  PREMISE_INSTRUCTION,
  type QuestionDraft,
  riskyQuestion,
  SAME_KIND_INSTRUCTION,
  spentFixCost,
  UNCONDITIONAL_FIX_ROUNDS,
  withoutCheckOutput,
} from "@/lib/publish-flow/fix-decide";
import { parseReleaseFixReport, type ReleaseFixReport } from "@/lib/publish-flow/fix-report";
import {
  findRiskScopes,
  fixRiskReasons,
  type FixRiskReview,
  isReviewableRisk,
  MAX_COMPARE_FILES,
  readRiskScopes,
  riskScopeKey,
} from "@/lib/publish-flow/fix-risk";
import { reviewFixRisk } from "@/lib/publish-flow/fix-risk-review";
import { findPullRequestNumberByHead, mergeIntoBranch } from "@/lib/publish-flow/github";
import { buildCandidateKey, buildReviewUnverifiedItems } from "@/lib/publish-flow/post-release-check";
import {
  applyPostReleaseCheckReport,
  POST_RELEASE_CHECK_BUDGET_USD,
  POST_RELEASE_VERIFY_MODE,
  replaceReviewUnverifiedItems,
} from "@/lib/publish-flow/post-release-check-run";
import { sendPublishPush } from "@/lib/publish-flow/push";
import { fileFollowUp, fileManualTasks, filePostRelease } from "@/lib/publish-flow/tasks";
import type { PublishQuestionKind, PublishQuestionOption } from "@/lib/publish-flow/types";
import { listReleaseVerificationDetails } from "@/lib/release-verification";

export type FixContext = { owner: string; repo: string; token: string };
type Context = FixContext;

export type FixMode = "fix" | "merge" | "sync" | "drop" | "salvage" | "reapply" | "verify_post_release";
/** エージェントを動かす（費用がかかる）のはこの4つ。残りはgitの操作だけ */
const AGENT_MODES: readonly string[] = ["fix", "merge", "sync", POST_RELEASE_VERIFY_MODE];
/** 公開が終わった・中止した後にdevelopへ戻すもの。結果の受信でPRにする */
const DEVELOP_MODES: readonly string[] = ["salvage", "reapply"];

export async function loadFixContext(repositoryFullName: string): Promise<FixContext | null> {
  const repository = await db.repository.findFirst({
    where: { fullName: repositoryFullName, archived: false },
    include: { installation: true },
  });
  if (!repository) return null;
  const token = await getInstallationToken(repository.installation.installationId);
  return { owner: repository.ownerLogin, repo: repository.name, token };
}

/** 結果を待っている・取り込みを待っている状態 */
const ACTIVE_FIX_STATUSES = ["pending", "queued", "reporting", "pushed", "approved"];
/** ジョブが終わってから結果の記録を待つ時間 */
const RESULT_GRACE_MS = 10 * 60_000;
const LOCK_MS = 3 * 60_000;
const REJECTED_STATUSES = [404, 405, 409, 422];

/** 時間をおいても同じ結果になる、GitHubの拒否 */
export function isRejectedByGithub(error: unknown): error is GithubApiError {
  return error instanceof GithubApiError && REJECTED_STATUSES.includes(error.status);
}

/** 公開ごとの排他。取れた呼び出しだけが実行する。取れなければnull */
export async function withPublicationLock<T>(publicationId: string, work: () => Promise<T>): Promise<{ value: T } | null> {
  const now = new Date();
  const claimed = await db.publication.updateMany({
    where: { id: publicationId, OR: [{ lockedUntil: null }, { lockedUntil: { lt: now } }] },
    data: { lockedUntil: new Date(now.getTime() + LOCK_MS) },
  });
  if (claimed.count !== 1) return null;
  try {
    return { value: await work() };
  } finally {
    await db.publication.update({ where: { id: publicationId }, data: { lockedUntil: null } });
  }
}

export function publishFixBranchName(publicationSequence: number, fixSequence: number): string {
  return `release-fix/${publicationSequence}-${fixSequence}`;
}

export async function recordPublicationEvent(publicationId: string, type: string, message: string): Promise<void> {
  await db.publicationEvent.create({ data: { publicationId, type, message } });
}

export function loadFixes(publicationId: string): Promise<PublicationFix[]> {
  return db.publicationFix.findMany({ where: { publicationId }, orderBy: { sequence: "asc" } });
}

export function findActiveFix(fixes: readonly PublicationFix[]): PublicationFix | null {
  return (
    fixes.find(
      (f) => ACTIVE_FIX_STATUSES.includes(f.status) && !DEVELOP_MODES.includes(f.mode) && f.mode !== POST_RELEASE_VERIFY_MODE,
    ) ?? null
  );
}

export function findOpenQuestion(publicationId: string): Promise<PublicationQuestion | null> {
  return db.publicationQuestion.findFirst({ where: { publicationId, answeredAt: null }, orderBy: { createdAt: "desc" } });
}

export async function createQuestion(
  publicationId: string,
  headSha: string,
  draft: QuestionDraft,
  fixId: string | null = null,
): Promise<void> {
  if (await findOpenQuestion(publicationId)) return;
  if (draft.kind === "risky" && fixId) {
    // 修正の停止と質問の保存を一緒に行う。保存に失敗しても次回判定できる。
    await db.$transaction(async (tx) => {
      await tx.publicationFix.update({ where: { id: fixId, publicationId, status: "pushed" }, data: { status: "blocked" } });
      await tx.publicationQuestion.create({ data: { publicationId, headSha, fixId, ...draft } });
    });
  } else {
    await db.publicationQuestion.create({ data: { publicationId, headSha, fixId, ...draft } });
  }
  await recordPublicationEvent(publicationId, "question", `質問: ${draft.question}`);
}

/** 状況が変わって要らなくなった質問を閉じる */
export async function supersedeQuestion(questionId: string): Promise<void> {
  await db.publicationQuestion.update({ where: { id: questionId }, data: { answerKey: "superseded", answeredAt: new Date() } });
}

export async function createPendingFix(
  publication: Publication,
  input: { instruction: string; userOrdered?: boolean; mode?: FixMode; commits?: string },
  client: Prisma.TransactionClient = db,
): Promise<PublicationFix> {
  const last = await client.publicationFix.findFirst({
    where: { publicationId: publication.id },
    orderBy: { sequence: "desc" },
    select: { sequence: true },
  });
  const sequence = (last?.sequence ?? 0) + 1;
  return client.publicationFix.create({
    data: {
      publicationId: publication.id,
      sequence,
      status: "pending",
      userOrdered: input.userOrdered ?? false,
      mode: input.mode ?? "fix",
      commits: input.commits ?? null,
      headSha: "",
      pushBranch: publishFixBranchName(publication.sequence, sequence),
      instruction: input.instruction,
      budgetUsd: 0,
    },
  });
}

/** `pending`の修正にジョブを起こす。費用の上限に達していれば`over_cost` */
async function startPendingFix(
  publication: Publication,
  fix: PublicationFix,
  target: { prNumber: number; baseSha: string; headSha: string },
): Promise<{ ok: true } | { ok: false; reason: string; overCost: boolean }> {
  const budget =
    fix.mode === POST_RELEASE_VERIFY_MODE
      ? POST_RELEASE_CHECK_BUDGET_USD
      : AGENT_MODES.includes(fix.mode)
        ? nextFixBudget(spentFixCost(await loadFixes(publication.id)))
        : 0;
  if (budget === null) return { ok: false, reason: fix.instruction, overCost: true };
  await db.publicationFix.update({ where: { id: fix.id }, data: { headSha: target.headSha, budgetUsd: budget } });
  const requested = await requestReleaseFixJob({
    repositoryFullName: publication.repositoryFullName,
    fixId: fix.id,
    ...target,
  });
  if (!requested.ok) return { ok: false, reason: requested.message, overCost: false };
  await recordPublicationEvent(publication.id, "fix_requested", `修正を依頼しました（${fix.sequence}回目）`);
  return { ok: true };
}

export type FixStep =
  | { kind: "wait" }
  | { kind: "stop"; reason: string }
  | { kind: "over_cost"; problems: string }
  | { kind: "ask"; draft: QuestionDraft; fixId: string }
  /** 修正を取り込んだ・終わったので、点検し直す */
  | { kind: "recheck"; message: string };

/** 修正の要約を指示へ足すときの1件の上限（`instruction`はTEXT列） */
const SUMMARY_IN_INSTRUCTION = 500;

/** これまでの修正が何をしたかの一覧（要約を返した回だけ） */
function previousFixLines(fixes: readonly PublicationFix[]): string[] {
  return fixes.filter((f) => isFixAttempt(f) && f.summary).map((f) => `- これまでの修正: ${f.summary!.slice(0, SUMMARY_IN_INSTRUCTION)}`);
}

/**
 * 行き詰まりの質問への回答で起こす修正に足すもの。2回以上直していれば、各回の内容と前提の確かめ直しを
 * 渡す（#6739。修正ジョブはgitの履歴を読めない）
 */
function retryContext(fixes: readonly PublicationFix[]): string[] {
  if (fixes.filter(isFixAttempt).length < UNCONDITIONAL_FIX_ROUNDS) return [];
  return [...previousFixLines(fixes), PREMISE_INSTRUCTION];
}

/** 自動修正の指示。3回目以降は、これまでの修正で別の指摘が残ったことと各回の内容を添える（#6705） */
function autoFixInstruction(problems: string, fixes: readonly PublicationFix[]): string {
  const lines = ["次の失敗を直してください。", problems];
  const rounds = autoFixRounds(fixes);
  if (rounds >= UNCONDITIONAL_FIX_ROUNDS) {
    lines.push(
      `これまで${rounds}回直しましたが、別の指摘が残りました。指摘は1件ずつ見つかっているので、これまでの指摘と合わせて共通する原因を確かめてから直してください。`,
      ...previousFixLines(fixes),
      PREMISE_INSTRUCTION,
    );
  }
  lines.push(SAME_KIND_INSTRUCTION);
  return lines.join("\n");
}

/** 点検で見つかった問題の自動修正を始める */
export async function startAutoFix(
  publication: Publication,
  problems: string,
  target: { prNumber: number; baseSha: string; headSha: string },
): Promise<FixStep> {
  const instruction = autoFixInstruction(problems, await loadFixes(publication.id));
  const fix = await createPendingFix(publication, { instruction });
  const started = await startPendingFix(publication, fix, target);
  if (started.ok) return { kind: "wait" };
  await db.publicationFix.delete({ where: { id: fix.id } });
  return started.overCost ? { kind: "over_cost", problems } : { kind: "stop", reason: started.reason };
}

async function finishFix(fix: PublicationFix, status: string, message: string): Promise<FixStep> {
  // 読んだ後に終了報告が届いていれば（`queued`→`reporting`）、上書きせず次の呼び出しで報告を処理する
  const updated = await db.publicationFix.updateMany({
    where: { id: fix.id, status: fix.status },
    data: { status, finishedAt: fix.finishedAt ?? new Date(), ...(fix.costUsd === null && status === "failed" ? { costUsd: fix.budgetUsd } : {}) },
  });
  if (updated.count !== 1) return { kind: "wait" };
  await recordPublicationEvent(fix.publicationId, "fix", message);
  return { kind: "recheck", message };
}

async function loadApprovedRiskScopes(fix: PublicationFix): Promise<Set<string>> {
  const applied = await db.publicationFix.findMany({
    where: { publicationId: fix.publicationId, sequence: { lt: fix.sequence }, status: "applied" },
    select: { id: true },
  });
  if (applied.length === 0) return new Set();
  const approvals = await db.publicationQuestion.findMany({
    where: {
      publicationId: fix.publicationId,
      fixId: { in: applied.map(({ id }) => id) },
      kind: "risky",
      answerKey: "apply",
      answeredByUserId: { not: null },
      answeredAt: { not: null },
    },
    select: { riskScopes: true },
  });
  return new Set(approvals.flatMap(({ riskScopes }) => readRiskScopes(riskScopes)).map(riskScopeKey));
}

/** 進行中の修正を1歩進める */
export async function progressFix(
  ctx: Context,
  publication: Publication,
  fix: PublicationFix,
  target: { prNumber: number; baseSha: string; headSha: string },
  /** 取り込み先。develop戻しの競合解消は同期ブランチへ入れる */
  into: string = publication.branch,
): Promise<FixStep> {
  if (fix.status === "pending") {
    const started = await startPendingFix(publication, fix, target);
    if (started.ok) return { kind: "wait" };
    if (!started.overCost) return { kind: "stop", reason: started.reason };
    await db.publicationFix.update({ where: { id: fix.id }, data: { status: "discarded", costUsd: 0 } });
    return { kind: "over_cost", problems: started.reason };
  }

  if (fix.status === "reporting") {
    // 起票・質問が済むまで先へ進めない。失敗したら例外のまま残し、次の呼び出しでやり直す
    await settleFixReport(ctx, publication, fix);
    const settled = await db.publicationFix.findFirst({ where: { id: fix.id } });
    if (settled?.status !== "pushed") return { kind: "recheck", message: "修正の結果を反映しました" };
    return progressFix(ctx, publication, settled, target, into);
  }

  if (fix.status === "queued") {
    const job = fix.jobId ? await db.dispatchJob.findUnique({ where: { id: fix.jobId } }) : null;
    if (job && (job.activeKey !== null || Date.now() - (job.finishedAt?.getTime() ?? 0) < RESULT_GRACE_MS)) return { kind: "wait" };
    return finishFix(fix, "failed", "修正の結果が届きませんでした");
  }

  const resultSha = fix.resultSha;
  if (!resultSha) return finishFix(fix, "failed", "修正のコミットがありません");

  if (fix.status === "pushed") {
    const pushed = await fetchBranchHeadSha(ctx.owner, ctx.repo, fix.pushBranch, ctx.token);
    if (pushed !== resultSha) return finishFix(fix, "failed", `${fix.pushBranch}の内容が報告と一致しません`);
    const diff = await compareBranches(ctx.owner, ctx.repo, fix.headSha, resultSha, ctx.token);
    if (!diff?.files) return { kind: "wait" };
    if (diff.behindBy > 0) return finishFix(fix, "failed", "修正が、依頼した時点のブランチから積まれていません");
    // 利用者が外すと決めた打ち消しは、聞き直さない
    if (fix.mode !== "drop") {
      let files = diff.files;
      let incomplete = files.length >= MAX_COMPARE_FILES;
      if (fix.mode === "merge" || fix.mode === "sync") {
        // 競合解消は、取り込む側の変更まで含めず、両方の親と違うファイル（手で解いた箇所）だけを見る
        const other = await compareBranches(ctx.owner, ctx.repo, fix.commits ?? "", resultSha, ctx.token);
        if (!other?.files) return { kind: "wait" };
        incomplete ||= other.files.length >= MAX_COMPARE_FILES;
        const names = new Set(other.files.map((f) => f.filename));
        files = files.filter((f) => names.has(f.filename));
      }
      const patches = await fetchComparePatches(ctx.owner, ctx.repo, fix.headSha, resultSha, ctx.token, { completeOnly: true })
        .catch(() => null);
      const scopes = findRiskScopes(files, patches ?? {});
      const requiresHuman = scopes.some((scope) => !isReviewableRisk(scope));
      let review: FixRiskReview | null = null;
      if (incomplete) {
        review = { error: "変更ファイルが多く、すべてを確認できませんでした" };
      } else if (!patches) {
        review = { error: "修正の差分を取得できませんでした" };
      } else if (scopes.length > 0 && !requiresHuman) {
        const job = fix.jobId ? await db.dispatchJob.findUnique({ where: { id: fix.jobId }, select: { agent: true, kind: true } }) : null;
        review = await reviewFixRisk(job?.kind === "RELEASE_FIX" ? job.agent : null, files, patches);
      }
      if (requiresHuman || review) {
        const approved = await loadApprovedRiskScopes(fix);
        const reasons = fixRiskReasons(scopes, approved, review);
        if (reasons.length > 0) {
          return { kind: "ask", draft: riskyQuestion({ reasons, summary: fix.summary, riskScopes: scopes }), fixId: fix.id };
        }
      }
    }
  }

  const merged = await mergeIntoBranch(ctx.owner, ctx.repo, into, resultSha, `自動修正を${into}へ取り込む`, ctx.token);
  if (merged === "conflict") return finishFix(fix, "failed", "修正を取り込めません（コンフリクト）");
  // 同期PRは、取り込んだ後の先端を指定してマージするので控えておく
  if (fix.mode === "sync") {
    const head = await fetchBranchHeadSha(ctx.owner, ctx.repo, into, ctx.token);
    await db.publicationFix.update({ where: { id: fix.id }, data: { resultSha: head } });
  }
  const step = await finishFix(fix, "applied", `取り込みました: ${fix.summary ?? resultSha.slice(0, 7)}`.slice(0, 1000));
  await deleteBranch(ctx.owner, ctx.repo, fix.pushBranch, ctx.token).catch(() => undefined);
  return step;
}

/** developへ戻すPRを作る。戻せなければ、コミットを書いたIssueを残す。何度呼んでもPRとIssueは1件 */
async function finishDevelopFix(ctx: Context, publication: Publication, fix: PublicationFix, pushed: boolean): Promise<void> {
  const title =
    fix.mode === "salvage" ? `中止した公開の修正をdevelopへ戻す（${publication.branch}）` : publishReapplyTitle(publication.branch);
  if (pushed) {
    const number =
      (await findPullRequestNumberByHead(ctx.owner, ctx.repo, fix.pushBranch, "develop", ctx.token)) ??
      (
        await createPullRequest(ctx.owner, ctx.repo, ctx.token, {
          title,
          head: fix.pushBranch,
          base: "develop",
          body: [`本番リリース ${publication.branch}（PR #${publication.pullRequestNumber}）の後始末です。`, "", withoutCheckOutput(fix.instruction)].join("\n"),
        })
      ).number;
    await recordPublicationEvent(publication.id, "develop_pr", `${title}PR #${number} を作成しました`);
  } else {
    const filed = await fileFollowUp(ctx, publication, {
      key: `${fix.mode}-${fix.sequence}`,
      title: title.replace(/）$/, "・手で対応）"),
      body: [withoutCheckOutput(fix.instruction), "", `対象のコミット: \`${fix.commits ?? ""}\``].join("\n"),
    });
    await recordPublicationEvent(publication.id, "filed", `自動で戻せないため #${filed.issueNumber} に起票しました`);
  }
  // 中止した公開のブランチは、修正を拾い終えるまで残してある
  if (fix.mode === "salvage" && pushed) await deleteBranch(ctx.owner, ctx.repo, publication.branch, ctx.token).catch(() => undefined);
}

/** この修正の質問を1件だけ作る。別の質問が開いていれば閉じる（黙って捨てない） */
async function createFixQuestion(fix: PublicationFix, draft: QuestionDraft): Promise<void> {
  if (await db.publicationQuestion.findFirst({ where: { publicationId: fix.publicationId, fixId: fix.id } })) return;
  const open = await findOpenQuestion(fix.publicationId);
  if (open) await supersedeQuestion(open.id);
  await createQuestion(fix.publicationId, fix.headSha, draft, fix.id);
}

/**
 * 受け取った終了報告の後処理（起票・質問・developへのPR）をして、修正の状態を確定する。
 * **公開の排他の中で呼ぶ。** 途中で失敗したら`reporting`のまま残り、何度やり直してもIssue・質問・PRは増えない
 */
async function settleFixReport(ctx: Context, publication: Publication, fix: PublicationFix): Promise<void> {
  const report = fix.report as ReleaseFixReport | null;
  const outcome = report?.outcome ?? "failed";
  const develop = DEVELOP_MODES.includes(fix.mode);
  const verify = fix.mode === POST_RELEASE_VERIFY_MODE;
  if (verify) {
    await applyPostReleaseCheckReport(ctx, publication, fix, report);
  } else if (develop) {
    await finishDevelopFix(ctx, publication, fix, outcome === "pushed");
  } else if (report) {
    if (report.postRelease.length > 0) await filePostRelease(ctx, publication, { suggestions: [], notes: report.postRelease });
    if (outcome === "asked" && report.question) {
      await createFixQuestion(fix, { ...choiceQuestion(report.question), detail: fix.instruction });
    }
    if (outcome === "manual") {
      const tasks = await fileManualTasks(ctx, publication, report.manualSteps);
      await recordPublicationEvent(publication.id, "filed", `公開前の手作業を起票しました: ${tasks.map((t) => `#${t.issueNumber}`).join("・")}`);
      await createFixQuestion(fix, manualQuestion(tasks));
    }
  }
  await db.publicationFix.updateMany({
    where: { id: fix.id, status: "reporting" },
    data: { status: verify ? (outcome === "verified" ? "applied" : "failed") : develop ? (outcome === "pushed" ? "applied" : "failed") : outcome },
  });
}

/**
 * 終わった公開の後処理がGitHubに拒まれたら、何度やり直しても同じなので打ち切る。developへ戻すPRが
 * 作れないだけならIssueに残し、それもできなければ履歴と通知を1回だけ残す
 */
async function giveUpFixReport(ctx: Context, publication: Publication, fix: PublicationFix, error: GithubApiError): Promise<void> {
  let filed = false;
  if (DEVELOP_MODES.includes(fix.mode)) {
    try {
      await finishDevelopFix(ctx, publication, fix, false);
      filed = true;
    } catch (retry) {
      if (!isRejectedByGithub(retry)) throw retry;
    }
  }
  const updated = await db.publicationFix.updateMany({ where: { id: fix.id, status: "reporting" }, data: { status: "failed" } });
  if (updated.count !== 1 || filed) return;
  const reason = [
    `修正の後処理をGitHubに拒まれたため打ち切りました。手で確認してください（ブランチ ${fix.pushBranch}${fix.commits ? `・コミット ${fix.commits}` : ""}）`,
    error.message.slice(0, 500),
  ].join("\n");
  await recordPublicationEvent(publication.id, "gave_up", reason);
  await sendPublishPush({
    repositoryFullName: publication.repositoryFullName,
    publicationId: publication.id,
    kind: "your_turn",
    version: publication.version,
    reason,
  });
}

/**
 * `advance`が拾わない修正の後始末。developへ戻すもの（公開は終わっている）と、公開の完了後に残った報告。
 * 結果が届かないまま終わったdevelopへ戻すジョブはIssueに残す
 */
export async function sweepDevelopFixes(): Promise<void> {
  const rows = await db.publicationFix.findMany({ where: { status: { in: ["pending", "queued", "reporting"] } } });
  for (const row of rows) {
    const develop = DEVELOP_MODES.includes(row.mode);
    const verify = row.mode === POST_RELEASE_VERIFY_MODE;
    if (!develop && !verify && row.status !== "reporting") continue;
    try {
      await withPublicationLock(row.publicationId, async () => {
        const fix = await db.publicationFix.findFirst({ where: { id: row.id, status: row.status } });
        const publication = fix ? await db.publication.findUnique({ where: { id: fix.publicationId } }) : null;
        // 進行中の公開の修正は`advance`が進める
        if (!fix || !publication || (!develop && publication.status !== "done")) return;
        if (fix.status === "queued") {
          const job = fix.jobId ? await db.dispatchJob.findUnique({ where: { id: fix.jobId } }) : null;
          if (job && (job.activeKey !== null || Date.now() - (job.finishedAt?.getTime() ?? 0) < RESULT_GRACE_MS)) return;
        }
        // ジョブを起こせずに残ったもの
        if (fix.status === "pending" && Date.now() - (fix.createdAt?.getTime() ?? 0) < RESULT_GRACE_MS) return;
        const ctx = await loadFixContext(publication.repositoryFullName);
        if (!ctx) return;
        if (fix.status !== "reporting") {
          // 結果が届かない・起こせなかったもの。条件付きで引き取り、報告ありと同じ後処理へ回す（報告が無ければIssueに残す）。
          // 受け口は排他を取らないので、読んだ後に届いた報告は上書きしない
          const claimed = await db.publicationFix.updateMany({
            where: { id: fix.id, status: fix.status },
            data: { status: "reporting", finishedAt: new Date() },
          });
          if (claimed.count !== 1) return;
        }
        const stored = await db.publicationFix.findFirst({ where: { id: fix.id } });
        if (!stored) return;
        try {
          await settleFixReport(ctx, publication, stored);
        } catch (error) {
          if (!isRejectedByGithub(error)) throw error;
          await giveUpFixReport(ctx, publication, stored, error);
        }
      });
    } catch (error) {
      console.error("[publish-flow] 修正の後始末に失敗しました。次の巡回でやり直します", row.id, error);
    }
  }
}

/** 公開の終了・中止の後に、developへ戻すジョブを起こす。公開の排他の中で呼ぶ */
export async function startDevelopFix(
  ctx: Context,
  publication: Publication,
  input: { mode: "salvage" | "reapply"; commits: string; instruction: string },
): Promise<void> {
  if (publication.pullRequestNumber === null) return;
  // 先に記録する。以降で失敗しても、巡回が拾ってIssueに残す
  const fix = await createPendingFix(publication, { ...input, userOrdered: true });
  const develop = await fetchBranchHeadSha(ctx.owner, ctx.repo, "develop", ctx.token);
  if (!develop) return;
  const started = await startPendingFix(publication, fix, {
    prNumber: publication.pullRequestNumber,
    baseSha: publication.baseSha ?? develop,
    headSha: develop,
  });
  if (!started.ok) {
    await db.publicationFix.update({ where: { id: fix.id }, data: { status: "reporting" } });
    const stored = await db.publicationFix.findFirst({ where: { id: fix.id } });
    if (stored) await settleFixReport(ctx, publication, stored);
  }
}

/** `applyReleaseFixReport`が保存した報告。ジョブの終了が確定してから`finishReleaseFixReportDelivery`へ渡す */
export type SavedReleaseFixReport = {
  fixId: string;
  publicationId: string;
  outcome: ReleaseFixReport["outcome"];
  message: string | null;
};

/** 報告を受け付けるジョブの状態。`reportDispatchJob`が終了を書き込める状態と揃える */
const REPORTABLE_JOB_STATUSES = ["CLAIMED", "RUNNING"];

/**
 * 修正ジョブの終了報告を保存する。起票・質問・PRは`settleFixReport`が排他の中で行う（失敗してもやり直せる）。
 * ジョブを終了扱いにする前に呼ぶので、担当したホスト以外の報告はここで捨てる。
 *
 * **期限切れ（`TIMEOUT`など）で終わったジョブへの遅延報告も捨てる**（#5753）。ジョブ側は
 * `reportDispatchJob`が`already_finished`で上書きしないため、ここで保存すると、ジョブは時間切れなのに
 * 修正は取り込まれる、という食い違いになる。期限切れのジョブの修正は`progressFix`が「結果が届かなかった」
 * として失敗に倒す。保存とジョブの期限切れが競合した場合は、呼び出し側が`finishReleaseFixReportDelivery`で戻す
 */
export async function applyReleaseFixReport(
  jobId: string,
  hostName: string,
  status: "succeeded" | "failed" | "skipped",
  message: string | null,
  body: unknown,
): Promise<SavedReleaseFixReport | null> {
  const fix = await db.publicationFix.findFirst({ where: { jobId, status: "queued" } });
  if (!fix) return null;
  const job = await db.dispatchJob.findUnique({ where: { id: jobId } });
  if (job?.claimedByHost !== hostName) return null;
  if (!REPORTABLE_JOB_STATUSES.includes(job.status)) return null;
  const report = parseReleaseFixReport(status, body);
  const stored = await db.publicationFix.updateMany({
    where: { id: fix.id, status: "queued" },
    data: {
      status: "reporting",
      report: report as unknown as Prisma.InputJsonValue,
      resultSha: report.resultSha,
      summary: report.summary ?? message,
      costUsd: report.costUsd ?? fix.budgetUsd,
      finishedAt: new Date(),
    },
  });
  if (stored.count !== 1) return null;
  return { fixId: fix.id, publicationId: fix.publicationId, outcome: report.outcome, message };
}

/**
 * 保存した報告を、ジョブの終了の結果に合わせて確定する。
 *
 * - `accepted`（ジョブの終了を書き込めた）: 結果を公開の履歴へ残す
 * - そうでない（保存した直後にジョブが期限切れで終わっていた）: 保存を`queued`へ戻す。ジョブの記録に
 *   合わせ、`progressFix`が「結果が届かなかった」として扱う。既に`advance`が拾って先へ進めていれば触らない
 */
export async function finishReleaseFixReportDelivery(saved: SavedReleaseFixReport, accepted: boolean): Promise<void> {
  if (!accepted) {
    await db.publicationFix.updateMany({
      where: { id: saved.fixId, status: "reporting" },
      data: { status: "queued", report: Prisma.DbNull, resultSha: null, summary: null, costUsd: null, finishedAt: null },
    });
    return;
  }
  if (saved.outcome === "no_change" || saved.outcome === "failed") {
    await recordPublicationEvent(
      saved.publicationId,
      "fix",
      saved.outcome === "no_change" ? "修正する変更がありませんでした" : `修正に失敗しました: ${saved.message ?? ""}`.slice(0, 1000),
    );
  }
}

async function openIssueNumbers(ctx: Context, numbers: readonly number[]): Promise<number[]> {
  const open: number[] = [];
  for (const number of numbers) {
    const res = await githubFetch(`${GITHUB_API}/repos/${ctx.owner}/${ctx.repo}/issues/${number}`, ctx.token);
    // 読めないものは完了とみなさない
    const issue = res.ok ? ((await res.json()) as { state?: string }) : null;
    if (issue?.state !== "closed") open.push(number);
  }
  return open;
}

/** 質問へ記録する回答 */
/** `userId`が`null`なのは、人ではなくIssueDeckが答えた場合（#6838） */
export type AnswerRecord = { questionId: string; choice: string | null; text: string | null; userId: string | null };

/** 開いている質問だけを回答済みにする。取れなければfalse */
export async function claimAnswer(client: Prisma.TransactionClient, answer: AnswerRecord): Promise<boolean> {
  const claimed = await client.publicationQuestion.updateMany({
    where: { id: answer.questionId, answeredAt: null },
    data: { answerKey: answer.choice, answerText: answer.text, answeredByUserId: answer.userId, answeredAt: new Date() },
  });
  return claimed.count === 1;
}

export type AnswerResult =
  | {
      ok: true;
      cancel: boolean;
      /** デプロイ失敗への回答（#5715）。実行は呼び出し側（`advance.ts`）が持つ */
      recovery?: { kind: "republish"; text: string | null; reported?: boolean } | { kind: "rollback" };
      /** 実行を呼び出し側が持つ回答（中止・復旧）は、成功した時点で呼び出し側がこれを記録する */
      record?: AnswerRecord;
      label?: string;
    }
  | { ok: false; status: number; message: string };

const refused = (message: string, status = 409): AnswerResult => ({ ok: false, status, message });

/**
 * 質問への回答を状態へ反映する。ここでは状態を書くだけで、先へ進めるのは呼び出し側の`advance`。
 *
 * **回答済みにするのは操作が済んでから。** 起票などの外部操作を先に行い（目印で二重起票を防ぐ）、DBの変更は
 * 回答の確保と同じトランザクションで書く。途中で失敗すれば質問は開いたままで、同じ回答をやり直せる。
 * 二重送信は呼び出し側の公開ごとの排他が防ぐ。
 */
export async function answerPublicationQuestion(input: {
  ctx: Context;
  publication: Publication;
  questionId: string;
  choice: string | null;
  text: string | null;
  userId: string | null;
  /** 失敗したら理由を返す */
  rerunReview: () => Promise<string | null>;
}): Promise<AnswerResult> {
  const { ctx, publication } = input;
  const row = await db.publicationQuestion.findFirst({ where: { id: input.questionId, publicationId: publication.id } });
  if (!row || row.answeredAt) return refused("この質問は回答済みです");
  const question = {
    kind: row.kind as PublishQuestionKind,
    question: row.question,
    detail: row.detail,
    options: row.options as PublishQuestionOption[],
  };
  const effect = decideAnswerEffect(question, input);
  if (effect.kind === "invalid") return refused(effect.message, 400);

  // 実行できない回答は、質問を消費せずに断る
  let dropCommits: string[] = [];
  if (effect.kind === "drop") {
    const included = (publication.contents as { pullRequests?: number[] } | null)?.pullRequests ?? [];
    const unknown = effect.pullRequests.filter((n) => !included.includes(n));
    if (unknown.length > 0) return refused(`この公開に含まれないPRです: ${unknown.map((n) => `#${n}`).join("・")}`, 400);
    const merges = await Promise.all(effect.pullRequests.map((n) => fetchPullMergeInfo(ctx.owner, ctx.repo, ctx.token, n)));
    dropCommits = merges.flatMap((m) => (m?.mergeCommitSha ? [m.mergeCommitSha] : []));
    if (dropCommits.length !== effect.pullRequests.length) return refused("外すPRのマージコミットを確認できません", 502);
  }
  if (effect.kind === "manual_done") {
    const tasks = await db.publicationTask.findMany({ where: { publicationId: publication.id, kind: "manual" } });
    const open = await openIssueNumbers(ctx, tasks.map((t) => t.issueNumber));
    if (open.length > 0) {
      return refused(`${open.map((n) => `#${n}`).join("・")}がまだ完了していません。完了確認を経てcloseされると続行できます`);
    }
  }

  const record: AnswerRecord = { questionId: row.id, choice: input.choice, text: input.text, userId: input.userId };
  const chosen = question.options.find((o) => o.key === input.choice)?.label ?? "自由記述の指示";
  const label = `回答: ${chosen}${input.text ? `（${input.text.slice(0, 200)}）` : ""}`;
  if (effect.kind === "cancel") return { ok: true, cancel: true, record, label };
  if (effect.kind === "republish" || effect.kind === "rollback") return { ok: true, cancel: false, recovery: effect, record, label };

  // 仕様の選択など、行き詰まり以外の回答には足さない
  const retry = effect.kind === "fix" && question.kind === "exhausted" ? retryContext(await loadFixes(publication.id)) : [];

  // 先に外部の操作を済ませる
  const filed: string[] = [];
  if (effect.kind === "waive_review" && effect.defer) {
    if (question.kind === "review_failed") {
      // 全体レビューが未確認範囲で止まった質問（#6090・#6815）は、Issueを作らずチェックリストへ記録する
      const details =
        publication.pullRequestNumber !== null
          ? await listReleaseVerificationDetails(publication.repositoryFullName, publication.pullRequestNumber)
          : [];
      const review = details.find((d) => d.kind === "ai_review" && d.headSha === row.headSha);
      const candidateKey = buildCandidateKey(publication.baseSha, row.headSha);
      const drafts = buildReviewUnverifiedItems({
        findings: review?.findings ?? null,
        fallbackDetail: withoutCheckOutput(row.detail ?? ""),
        candidateKey,
      });
      const count = await replaceReviewUnverifiedItems(publication.id, candidateKey, drafts);
      filed.push(`公開後に確認する範囲（${count}件）をこのリリースのチェックリストに記録しました`);
    } else {
      const issue = await fileFollowUp(ctx, publication, {
        key: `deferred-${row.headSha.slice(0, 7)}`,
        title: `公開後に直す: 全体レビューの指摘（${publication.branch}）`,
        body: `直さずに公開すると判断した指摘です。\n\n${withoutCheckOutput(row.detail ?? "")}`,
      });
      filed.push(`残る指摘を #${issue.issueNumber} に起票しました`);
    }
  }
  if (effect.kind === "drop") {
    const numbers = effect.pullRequests.map((n) => `#${n}`).join("・");
    const issue = await fileFollowUp(ctx, publication, {
      key: `drop-${effect.pullRequests.join("-")}`,
      title: `公開から外した変更を直す: ${numbers}`,
      body: `${numbers}は公開から外すと回答しました。developには残るので、直してから次の公開に含めます。\n\n${withoutCheckOutput(row.detail ?? "")}`,
    });
    filed.push(`外す変更を直すIssue #${issue.issueNumber} を起票しました`);
  }
  if (effect.kind === "rerun_review" || effect.kind === "manual_done") {
    const failed = await input.rerunReview();
    if (failed) return refused(failed);
  }

  const blocked = row.fixId ? await db.publicationFix.findFirst({ where: { id: row.fixId, status: "blocked" } }) : null;
  const claimed = await db.$transaction(async (tx) => {
    if (!(await claimAnswer(tx, record))) return false;
    const discardBlocked = async () => {
      if (blocked) await tx.publicationFix.update({ where: { id: blocked.id }, data: { status: "discarded" } });
    };
    switch (effect.kind) {
      case "apply_fix":
        if (blocked) await tx.publicationFix.update({ where: { id: blocked.id }, data: { status: "approved" } });
        break;
      case "waive_review":
        // 免除はこの候補だけ。baseかheadが変われば全体レビューを待ち直す
        await tx.publication.update({
          where: { id: publication.id },
          data: { waivedReview: true, waivedReviewTarget: `${publication.baseSha}:${row.headSha}` },
        });
        break;
      case "drop": {
        await discardBlocked();
        const numbers = effect.pullRequests.map((n) => `#${n}`).join("・");
        await createPendingFix(
          publication,
          { mode: "drop", userOrdered: true, commits: dropCommits.join(" "), instruction: `利用者の回答により、${numbers}の変更を公開から外す` },
          tx,
        );
        break;
      }
      case "fix": {
        if (effect.discardFix) await discardBlocked();
        const instruction = [effect.instruction, ...retry, ...(blocked ? ["前回の依頼:", blocked.instruction] : [])].join("\n");
        await createPendingFix(publication, { userOrdered: true, instruction }, tx);
        break;
      }
    }
    await tx.publication.update({ where: { id: publication.id }, data: { status: "running", reason: null, reasonKind: null } });
    return true;
  });
  if (!claimed) return refused("この質問は回答済みです");
  await recordPublicationEvent(publication.id, "answered", label);
  for (const message of filed) await recordPublicationEvent(publication.id, "filed", message);
  return { ok: true, cancel: false };
}
