/**
 * 新方式の公開フローの自動修正と質問のIO（#5714）。次の1手の判定は`fix-decide.ts`、工程の進行は`advance.ts`。
 *
 * **修正はそのままリリースブランチへ入れない。** ジョブは`release-fix/<番号>-<回>`へpushするだけで、
 * ここが差分を確かめてから取り込む。確認の要る箇所に触れていれば、取り込む前に利用者へ聞く。
 */
import type { Publication, PublicationFix, PublicationQuestion } from "@prisma/client";

import { db } from "@/lib/db";
import { requestReleaseFixJob } from "@/lib/dispatch/release-fix-jobs";
import { compareBranches } from "@/lib/github/branches-api";
import { createIssue } from "@/lib/github/issues-api";
import { deleteBranch, fetchBranchHeadSha, fetchComparePatches } from "@/lib/github/release-api";
import {
  choiceQuestion,
  decideAnswerEffect,
  nextFixBudget,
  type QuestionDraft,
  riskyQuestion,
  spentFixCost,
} from "@/lib/publish-flow/fix-decide";
import { parseReleaseFixReport } from "@/lib/publish-flow/fix-report";
import { findRiskyChanges } from "@/lib/publish-flow/fix-risk";
import { mergeIntoBranch } from "@/lib/publish-flow/github";
import type { PublishQuestionKind, PublishQuestionOption } from "@/lib/publish-flow/types";

type Context = { owner: string; repo: string; token: string };

/** 結果を待っている・取り込みを待っている状態 */
const ACTIVE_FIX_STATUSES = ["pending", "queued", "pushed", "approved"];
/** ジョブが終わってから結果の記録を待つ時間 */
const RESULT_GRACE_MS = 10 * 60_000;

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
  return fixes.find((f) => ACTIVE_FIX_STATUSES.includes(f.status)) ?? null;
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
  await db.publicationQuestion.create({ data: { publicationId, headSha, fixId, ...draft } });
  await recordPublicationEvent(publicationId, "question", `質問: ${draft.question}`);
}

/** 状況が変わって要らなくなった質問を閉じる */
export async function supersedeQuestion(questionId: string): Promise<void> {
  await db.publicationQuestion.update({ where: { id: questionId }, data: { answerKey: "superseded", answeredAt: new Date() } });
}

async function createPendingFix(publication: Publication, instruction: string, userOrdered: boolean): Promise<PublicationFix> {
  const last = await db.publicationFix.findFirst({
    where: { publicationId: publication.id },
    orderBy: { sequence: "desc" },
    select: { sequence: true },
  });
  const sequence = (last?.sequence ?? 0) + 1;
  return db.publicationFix.create({
    data: {
      publicationId: publication.id,
      sequence,
      status: "pending",
      userOrdered,
      headSha: "",
      pushBranch: publishFixBranchName(publication.sequence, sequence),
      instruction,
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
  const budget = nextFixBudget(spentFixCost(await loadFixes(publication.id)));
  if (budget === null) return { ok: false, reason: fix.instruction, overCost: true };
  await db.publicationFix.update({ where: { id: fix.id }, data: { headSha: target.headSha, budgetUsd: budget } });
  const requested = await requestReleaseFixJob({
    repositoryFullName: publication.repositoryFullName,
    fixId: fix.id,
    ...target,
  });
  if (!requested.ok) return { ok: false, reason: requested.message, overCost: false };
  await db.publicationFix.update({ where: { id: fix.id }, data: { status: "queued", jobId: requested.jobId } });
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

/** 点検で見つかった問題の自動修正を始める */
export async function startAutoFix(
  publication: Publication,
  problems: string,
  target: { prNumber: number; baseSha: string; headSha: string },
): Promise<FixStep> {
  const fix = await createPendingFix(publication, `次の失敗を直してください。\n${problems}`, false);
  const started = await startPendingFix(publication, fix, target);
  if (started.ok) return { kind: "wait" };
  await db.publicationFix.delete({ where: { id: fix.id } });
  return started.overCost ? { kind: "over_cost", problems } : { kind: "stop", reason: started.reason };
}

async function finishFix(fix: PublicationFix, status: string, message: string): Promise<FixStep> {
  await db.publicationFix.update({
    where: { id: fix.id },
    data: { status, finishedAt: fix.finishedAt ?? new Date(), ...(fix.costUsd === null && status === "failed" ? { costUsd: fix.budgetUsd } : {}) },
  });
  await recordPublicationEvent(fix.publicationId, "fix", message);
  return { kind: "recheck", message };
}

/** 進行中の修正を1歩進める */
export async function progressFix(
  ctx: Context,
  publication: Publication,
  fix: PublicationFix,
  target: { prNumber: number; baseSha: string; headSha: string },
): Promise<FixStep> {
  if (fix.status === "pending") {
    const started = await startPendingFix(publication, fix, target);
    if (started.ok) return { kind: "wait" };
    if (!started.overCost) return { kind: "stop", reason: started.reason };
    await db.publicationFix.update({ where: { id: fix.id }, data: { status: "discarded", costUsd: 0 } });
    return { kind: "over_cost", problems: started.reason };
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
    if (diff.behindBy > 0) return finishFix(fix, "failed", "修正が、依頼した時点のリリースブランチから積まれていません");
    const patches = await fetchComparePatches(ctx.owner, ctx.repo, fix.headSha, resultSha, ctx.token);
    const reasons = findRiskyChanges(diff.files, patches);
    if (reasons.length > 0) {
      await db.publicationFix.update({ where: { id: fix.id }, data: { status: "blocked" } });
      return { kind: "ask", draft: riskyQuestion({ reasons, summary: fix.summary }), fixId: fix.id };
    }
  }

  const merged = await mergeIntoBranch(ctx.owner, ctx.repo, publication.branch, resultSha, `自動修正を${publication.branch}へ取り込む`, ctx.token);
  if (merged === "conflict") return finishFix(fix, "failed", "修正を取り込めません（コンフリクト）");
  const step = await finishFix(fix, "applied", `修正を取り込みました: ${fix.summary ?? resultSha.slice(0, 7)}`.slice(0, 1000));
  await deleteBranch(ctx.owner, ctx.repo, fix.pushBranch, ctx.token).catch(() => undefined);
  return step;
}

/** 修正ジョブの終了報告を記録する。仕様の選び方を聞かれたら質問にする */
export async function applyReleaseFixReport(
  jobId: string,
  status: "succeeded" | "failed" | "skipped",
  message: string | null,
  body: unknown,
): Promise<void> {
  const fix = await db.publicationFix.findFirst({ where: { jobId, status: "queued" } });
  if (!fix) return;
  const report = parseReleaseFixReport(status, body);
  await db.publicationFix.update({
    where: { id: fix.id },
    data: {
      status: report.outcome,
      resultSha: report.resultSha,
      summary: report.summary ?? message,
      costUsd: report.costUsd ?? fix.budgetUsd,
      finishedAt: new Date(),
    },
  });
  if (report.outcome === "asked" && report.question) {
    await createQuestion(fix.publicationId, fix.headSha, { ...choiceQuestion(report.question), detail: fix.instruction }, fix.id);
  } else if (report.outcome !== "pushed") {
    await recordPublicationEvent(
      fix.publicationId,
      "fix",
      report.outcome === "no_change" ? "修正する変更がありませんでした" : `修正に失敗しました: ${message ?? ""}`.slice(0, 1000),
    );
  }
}

/** 「後で直して公開」の残作業をIssueにする */
async function fileDeferredIssue(ctx: Context, publication: Publication, detail: string): Promise<number> {
  const issue = await createIssue(ctx.owner, ctx.repo, ctx.token, {
    title: `公開後に直す: 全体レビューの指摘（${publication.branch}）`,
    body: [
      `本番リリース ${publication.branch}（PR #${publication.pullRequestNumber}）で、直さずに公開すると判断した指摘です。`,
      "",
      "## 指摘",
      "",
      detail,
      "",
      `<!-- issue-deck:publication-deferred:${publication.id} -->`,
    ].join("\n"),
  });
  return issue.number;
}

export type AnswerResult = { ok: true; cancel: boolean } | { ok: false; status: number; message: string };

/**
 * 質問への回答を記録し、状態へ反映する。ここでは状態を書くだけで、先へ進めるのは呼び出し側の`advance`。
 * 「中止」は呼び出し側が`cancelPublication`を呼ぶ。
 */
export async function answerPublicationQuestion(input: {
  ctx: Context;
  publication: Publication;
  questionId: string;
  choice: string | null;
  text: string | null;
  userId: string;
  rerunReview: () => Promise<void>;
}): Promise<AnswerResult> {
  const { ctx, publication } = input;
  const row = await db.publicationQuestion.findFirst({ where: { id: input.questionId, publicationId: publication.id } });
  if (!row || row.answeredAt) return { ok: false, status: 409, message: "この質問は回答済みです" };
  const question = {
    kind: row.kind as PublishQuestionKind,
    question: row.question,
    detail: row.detail,
    options: row.options as PublishQuestionOption[],
  };
  const effect = decideAnswerEffect(question, input);
  if (effect.kind === "invalid") return { ok: false, status: 400, message: effect.message };

  // 先に回答を確保する。二重送信で修正ジョブを2本起こさない
  const claimed = await db.publicationQuestion.updateMany({
    where: { id: row.id, answeredAt: null },
    data: { answerKey: input.choice, answerText: input.text, answeredByUserId: input.userId, answeredAt: new Date() },
  });
  if (claimed.count !== 1) return { ok: false, status: 409, message: "この質問は回答済みです" };
  const label = question.options.find((o) => o.key === input.choice)?.label ?? "自由記述の指示";
  await recordPublicationEvent(publication.id, "answered", `回答: ${label}${input.text ? `（${input.text.slice(0, 200)}）` : ""}`);

  const blocked = row.fixId ? await db.publicationFix.findFirst({ where: { id: row.fixId, status: "blocked" } }) : null;
  switch (effect.kind) {
    case "cancel":
      return { ok: true, cancel: true };
    case "apply_fix":
      if (blocked) await db.publicationFix.update({ where: { id: blocked.id }, data: { status: "approved" } });
      break;
    case "waive_review": {
      if (effect.defer) {
        const number = await fileDeferredIssue(ctx, publication, row.detail ?? "");
        await recordPublicationEvent(publication.id, "filed", `残る指摘を #${number} に起票しました`);
      }
      await db.publication.update({ where: { id: publication.id }, data: { waivedReview: true } });
      break;
    }
    case "rerun_review":
      await input.rerunReview();
      break;
    case "fix": {
      if (blocked && effect.discardFix) await db.publicationFix.update({ where: { id: blocked.id }, data: { status: "discarded" } });
      await createPendingFix(publication, blocked ? `${effect.instruction}\n前回の依頼:\n${blocked.instruction}` : effect.instruction, true);
      break;
    }
  }
  await db.publication.update({ where: { id: publication.id }, data: { status: "running", reason: null, reasonKind: null } });
  return { ok: true, cancel: false };
}
