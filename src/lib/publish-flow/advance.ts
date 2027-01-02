/**
 * 新方式の公開フロー（#5713）を進める処理。**入口は`advancePublication`の1つ**で、巡回・点検結果の受信・
 * 画面の操作のどこから何度呼んでもよい。毎回GitHubと記録を観測し直し、次の1手は`decide.ts`の純関数が決める。
 *
 * mainへマージする根拠は`Publication`の行（利用者が「公開する」を押した記録）だけで、ラベルやPR本文は使わない。
 */
import type { Publication, PublicationFix, PublicationQuestion } from "@prisma/client";

import { describeBulkReserveModel } from "@/lib/app-settings";
import { db } from "@/lib/db";
import { fetchDeployRunsForSha, fetchWorkflowRunsForSha, hasVersionVerification } from "@/lib/github/deploy-run-observation";
import { rerunReleaseReviewJob } from "@/lib/dispatch/release-review-jobs";
import { requestReleaseReviewAfterIntegration } from "@/lib/dispatch/release-review-start";
import { requestReleaseVerifyJob } from "@/lib/dispatch/release-verify-jobs";
import { mergePullRequest, closePullRequest } from "@/lib/github/actions-api";
import { compareBranches } from "@/lib/github/branches-api";
import { fetchLatestCommitStatus } from "@/lib/github/commit-status-api";
import { recordDeployLaunchWatch } from "@/lib/github/deploy-launch-watch";
import { GithubApiError } from "@/lib/github/github-api-error";
import { fetchPullRequest } from "@/lib/github/pull-requests-api";
import { fetchUnmetRequiredChecks } from "@/lib/github/required-checks";
import {
  createBranchRef,
  createPullRequest,
  deleteBranch,
  fetchBranchHeadSha,
  fetchComparePatches,
  fetchFileTextAtRef,
  fetchMainHeadSha,
  fetchOpenPullRequestsForBase,
  fetchPullMergeInfo,
  fetchPullRequestCiState,
  fetchTagRefs,
} from "@/lib/github/release-api";
import { dispatchWorkflow } from "@/lib/github/workflow-dispatch";
import type { BumpKind } from "@/lib/semver-bump";
import {
  parsePublishVersionSettings,
  PUBLISH_VERSION_WORKFLOW,
  publishBranchName,
  publishPullRequestTitle,
  publishVersionRunTitle,
  type PublishVersionSettings,
  supportsPublishFlow,
  PUBLISH_FLOW_UNSUPPORTED_MESSAGE,
} from "@/lib/publish-flow/branch";
import {
  type CheckResult,
  decideDeployStep,
  decideFinalStep,
  decideVersionStep,
  isVersionOnlyDiff,
  judgeCi,
  judgeConflict,
  judgePrerequisites,
  judgeVerification,
  parsePublishContents,
  parseSystemPullRequests,
} from "@/lib/publish-flow/decide";
import {
  type AnswerRecord,
  answerPublicationQuestion,
  claimAnswer,
  createPendingFix,
  createQuestion,
  findActiveFix,
  findOpenQuestion,
  type FixStep,
  isRejectedByGithub,
  loadFixContext as loadContext,
  loadFixes,
  progressFix,
  recordPublicationEvent as recordEvent,
  startAutoFix,
  startDevelopFix,
  sweepDevelopFixes,
  supersedeQuestion,
  withPublicationLock as withLock,
} from "@/lib/publish-flow/fix";
import {
  autoFixRounds,
  decideAfterChecks,
  exhaustedQuestion,
  lastFixUnapplied,
  isFixAttempt,
  reviewFailedQuestion,
  reviewFixRounds,
  spentFixCost,
} from "@/lib/publish-flow/fix-decide";
import { AUTO_TRIGGER_REVOKED_REASON, formatMinutes, isAutoTriggerRevoked, readAutoTrigger, type AutoPublishTrigger } from "@/lib/publish-flow/auto-start";
import { readAutoPublishSettings } from "@/lib/publish-flow/auto-settings";
import { checkPublishReadiness } from "@/lib/publish-flow/readiness";
import { filePostRelease } from "@/lib/publish-flow/tasks";
import { fetchCompareCommitMessages, fetchRollbackRuns, fetchWorkflowRunByTitle, mergeIntoBranch } from "@/lib/publish-flow/github";
import { judgeManualWait } from "@/lib/publish-flow/manual-wait";
import { sendPublishPush } from "@/lib/publish-flow/push";
import { loadDeployFailure, planRollback } from "@/lib/publish-flow/recovery";
import {
  CONFIRMED_OPTION_KEY,
  decideRollbackStep,
  deployFailedQuestion,
  hotfixInstruction,
  verifyProductionQuestion,
  type ExternalDeployFailure,
} from "@/lib/publish-flow/recovery-decide";
import { PUBLISH_BUMP_LABELS, type PublishStatus, type PublishStep } from "@/lib/publish-flow/types";
import { DEVELOP_SYNC_BRANCH_PREFIX } from "@/lib/release-develop-sync";
import { ensureDevelopSync } from "@/lib/release-develop-sync-run";
import { readVersionFromText } from "@/lib/release-version-files";
import { evaluateReleaseMergeGate } from "@/lib/release-merge-gate";
import { reviewFindingId } from "@/lib/release-review-result";
import { describeMacLine, loadPublishMac, mentionsMacBuild } from "@/lib/publish-flow/mac";
import { loadPrerequisiteBlockersForPrNumbers } from "@/lib/release-prerequisites-run";
import { evaluateExternalDeploy, getExternalDeploy, type ExternalDeploy } from "@/lib/publish-flow/external-deploy";
import { getNoDeployRelease } from "@/lib/publish-flow/manual-release";
import { classifyProductionTarget } from "@/lib/release-production-verification";
import { fetchPublishedRelease } from "@/lib/release-production-verification-run";
import {
  listReleaseVerificationDetails,
  registerReleaseVerification,
  type ReleaseVerificationTarget,
} from "@/lib/release-verification";

const ACTIVE_STATUSES: PublishStatus[] = ["running", "your_turn"];
/** ジョブが終わってから結果の記録を待つ時間。過ぎたら届かなかったものとして止める */
const RESULT_GRACE_MS = 10 * 60_000;
/** 1回の呼び出しで続けて進める回数の上限 */
const MAX_TICKS = 8;
/** 点検の結果が変わっても回答を待つ質問（仕様の選び方・危険な修正の確認・手作業） */
const KEEP_ON_RECHECK = ["choice", "risky", "manual"];
/** 戻すデプロイの起動を依頼してから、実行が現れるのを待つ時間。過ぎても無ければ起動していないとみなす */
const ROLLBACK_LAUNCH_GRACE_MS = 5 * 60_000;

type Context = { owner: string; repo: string; token: string };

/** `continue`は状態を進めたので続けて評価する。`stay`は待ち・停止で今回はここまで */
type Tick = "continue" | "stay";

/** 進行中へ戻す（待ちを含む）。止まっていた理由は消す */
async function setRunning(publication: Publication, data: Partial<Pick<Publication, "step">> = {}): Promise<void> {
  if (publication.status === "running" && (data.step === undefined || data.step === publication.step)) return;
  await db.publication.update({ where: { id: publication.id }, data: { ...data, status: "running", reason: null, reasonKind: null } });
}

/**
 * 「あなたの番」にする。理由が変わったときだけ履歴と通知を残す。`no_resume`は巡回を繰り返しても進まない
 * 停止で、画面が「自動で続きます」と案内しないために分ける（#5878）
 */
async function stop(
  publication: Publication,
  reason: string,
  reasonKind: "stopped" | "confirm" | "question" | "no_resume" = "stopped",
): Promise<Tick> {
  if (publication.status === "your_turn" && publication.reason === reason) {
    // 理由は同じで種類だけ違うもの（種類が増える前に止まった公開）は、通知せず直す
    if (publication.reasonKind !== reasonKind) await db.publication.update({ where: { id: publication.id }, data: { reasonKind } });
    return "stay";
  }
  await db.publication.update({ where: { id: publication.id }, data: { status: "your_turn", reason, reasonKind } });
  await recordEvent(publication.id, "your_turn", reason);
  await sendPublishPush({
    repositoryFullName: publication.repositoryFullName,
    publicationId: publication.id,
    kind: "your_turn",
    version: publication.version,
    reason,
  });
  return "stay";
}

/**
 * 修正の工程にする。**`status`と理由には触れない**——ここで進行中へ戻すと、後処理がGitHubに拒まれ続ける
 * 間、巡回のたびに「あなたの番」へ戻り直して通知が鳴る（#5745）
 */
async function markFixStep(publication: Publication): Promise<void> {
  if (publication.step !== "fix") await db.publication.update({ where: { id: publication.id }, data: { step: "fix" } });
}

/** 点検の全体レビューをやり直す。質問への回答が依頼する。失敗したら理由を返す */
async function rerunReviewFor(publication: Publication): Promise<string | null> {
  const { pullRequestNumber, baseSha, headSha } = publication;
  if (pullRequestNumber === null || !baseSha || !headSha) return null;
  const requested = await rerunReleaseReviewJob({
    repoFullName: publication.repositoryFullName,
    prNumber: pullRequestNumber,
    baseSha,
    headSha,
  });
  return requested.ok ? null : requested.message;
}

/**
 * 公開前の手作業を待つ（#6838）。完了確認まで済んでいれば「完了した」と同じ経路で先へ進め、
 * AIが進めている間は「あなたの番」にしない。
 */
async function waitForManual(ctx: Context, publication: Publication, open: PublicationQuestion): Promise<Tick> {
  const judged = await judgeManualWait(ctx, publication, open.createdAt).catch((error: unknown) => {
    console.error("[publish-flow] 公開前の手作業の状態を確かめられませんでした", error);
    return null;
  });
  // 確かめられないときは、いまの状態のまま次の巡回を待つ
  if (!judged) return publication.status === "running" ? "stay" : stop(publication, open.question, "question");
  if (judged.state === "ai") return wait(publication);
  if (judged.state === "user") return stop(publication, `公開の前に、あなたの操作が必要です。${judged.reason}`, "question");
  const answered = await answerPublicationQuestion({
    ctx,
    publication,
    questionId: open.id,
    choice: "done",
    text: null,
    userId: null,
    rerunReview: () => rerunReviewFor(publication),
  });
  if (!answered.ok) return stop(publication, answered.message, "question");
  await recordEvent(publication.id, "answered", "手作業の完了を確認したので、公開を続けます");
  return "continue";
}

/**
 * 公開前の手作業を「完了した」と答えた修正だけの公開は、まだ差分が無い（PRを作れない）。手作業の後の状態で
 * 修正を作り直す（#5745）
 */
async function redoFixAfterManual(publication: Publication): Promise<boolean> {
  const last = (await loadFixes(publication.id)).filter((f) => f.mode === "fix").at(-1);
  if (last?.status !== "manual") return false;
  const done = await db.publicationQuestion.findFirst({ where: { publicationId: publication.id, fixId: last.id, answerKey: "done" } });
  if (!done) return false;
  await createPendingFix(publication, { userOrdered: true, instruction: `${last.instruction}\n公開前の手作業は完了しています。` });
  await recordEvent(publication.id, "fix", "手作業の完了を受けて、修正を作り直します");
  return true;
}

async function wait(publication: Publication): Promise<Tick> {
  await setRunning(publication);
  return "stay";
}

async function moveTo(
  publication: Publication,
  step: PublishStep,
  message: string,
  data: { headSha?: string; baseSha?: string; checkedSha?: string | null; version?: string | null; mergeSha?: string } = {},
): Promise<Tick> {
  await db.publication.update({
    where: { id: publication.id },
    data: { ...data, step, status: "running", reason: null, reasonKind: null },
  });
  await recordEvent(publication.id, step, message);
  return "continue";
}

/**
 * 版ファイルの設定（#5919）。developの版上げcallerの`version-file`・`version-query`を読む。
 * 公開の前提はdevelopのcallerなので、版を読むSHA（mainなど）にcallerが無くても同じ設定を使う
 */
async function readVersionSettings(ctx: Context): Promise<PublishVersionSettings> {
  const caller = await fetchFileTextAtRef(ctx.owner, ctx.repo, `.github/workflows/${PUBLISH_VERSION_WORKFLOW}`, "develop", ctx.token);
  return parsePublishVersionSettings(caller);
}

async function readVersion(ctx: Context, sha: string, settings?: PublishVersionSettings): Promise<string | null> {
  const { versionFile, versionQuery } = settings ?? (await readVersionSettings(ctx));
  return readVersionFromText(await fetchFileTextAtRef(ctx.owner, ctx.repo, versionFile, sha, ctx.token), versionQuery);
}

/** リリースブランチとmain向けPRを用意する。途中で失敗しても、同じ呼び出しをやり直せる */
async function ensureBranchAndPullRequest(ctx: Context, publication: Publication): Promise<Tick> {
  await createBranchRef(ctx.owner, ctx.repo, publication.branch, publication.frozenSha, ctx.token);
  // 修正だけの公開（#5715）は、mainから作ったブランチに修正が積まれるまでPRを作れない（差分が無いPRは作れない）。
  // 先に修正ジョブを通し、取り込んでからPRを作る
  if (publication.kind === "hotfix") {
    const head = await fetchBranchHeadSha(ctx.owner, ctx.repo, publication.branch, ctx.token);
    if (!head) return wait(publication);
    if (head === publication.frozenSha) {
      const fix = findActiveFix(await loadFixes(publication.id));
      if (!fix) {
        // 修正が質問や手作業を返していれば、そちらを出す
        const open = await findOpenQuestion(publication.id);
        if (open?.kind === "manual") return waitForManual(ctx, publication, open);
        if (open) return stop(publication, open.question, "question");
        if (await redoFixAfterManual(publication)) return "continue";
        // 稼働確認の報告から出し直した公開はデプロイが成功しているので、デプロイ失敗の入口は使えない
        const next = (await startedFromReport(publication))
          ? "中止して、症状をIssueにして直し、developへ入れてから「公開する」で出してください"
          : "直し方を変えるには中止して、もう一度デプロイ失敗から直してください";
        return stop(publication, `修正を作れませんでした。${next}`, "no_resume");
      }
      const target = { prNumber: await originPullRequestNumber(publication), baseSha: publication.frozenSha, headSha: head };
      await markFixStep(publication);
      return onFixStep(publication, target, await progressFix(ctx, publication, fix, target));
    }
  }
  const messages = await fetchCompareCommitMessages(ctx.owner, ctx.repo, "main", publication.frozenSha, ctx.token);
  const contents = parsePublishContents(messages);
  const open = await fetchOpenPullRequestsForBase(ctx.owner, ctx.repo, "main", ctx.token);
  let number = open.find((pr) => pr.head.ref === publication.branch)?.number ?? null;
  if (number === null) {
    const issues = await db.issue.findMany({
      where: { repository: { fullName: publication.repositoryFullName }, number: { in: contents.issues } },
      select: { number: true, title: true },
    });
    const titles = new Map(issues.map((i) => [i.number, i.title]));
    const created = await createPullRequest(ctx.owner, ctx.repo, ctx.token, {
      title: publishPullRequestTitle(publication.kind, publication.branch),
      head: publication.branch,
      base: "main",
      body: [
        "IssueDeckの「公開する」で作成した本番リリースです。点検に合格すると自動でマージします（#5713）。手動ではマージしないでください。",
        "",
        "## 対象issue",
        "",
        ...(contents.issues.length > 0 ? contents.issues.map((n) => `- #${n} ${titles.get(n) ?? ""}`.trimEnd()) : ["- なし"]),
      ].join("\n"),
    });
    number = created.number;
  }
  await db.publication.update({
    where: { id: publication.id },
    data: { pullRequestNumber: number, contents: { ...contents, systemPullRequests: parseSystemPullRequests(messages) } },
  });
  await recordEvent(publication.id, "pull_request", `${publication.branch}とmain向けPR #${number}を作成しました`);
  return "continue";
}

function contentsOf(publication: Publication): { pullRequests: number[]; issues: number[] } {
  const value = publication.contents as { pullRequests?: number[]; issues?: number[] } | null;
  return { pullRequests: value?.pullRequests ?? [], issues: value?.issues ?? [] };
}

async function saveChecks(publication: Publication, headSha: string, baseSha: string, results: CheckResult[]): Promise<void> {
  for (const { kind, state, message, keys } of results) {
    const key = { publicationId: publication.id, headSha, baseSha, kind };
    const problemKeys = keys ?? [];
    await db.publicationCheck.upsert({
      where: { publicationId_headSha_baseSha_kind: key },
      create: { ...key, state, message, problemKeys },
      update: { state, message, problemKeys },
    });
  }
}

async function isStalled(target: ReleaseVerificationTarget, kind: "RELEASE_VERIFY" | "RELEASE_REVIEW"): Promise<boolean> {
  const jobs = await db.dispatchJob.findMany({
    where: { repositoryFullName: target.repoFullName, prNumber: target.prNumber, headSha: target.headSha, baseSha: target.baseSha, kind },
    select: { activeKey: true, finishedAt: true },
  });
  if (jobs.length === 0 || jobs.some((job) => job.activeKey !== null)) return false;
  const latest = Math.max(...jobs.map((job) => job.finishedAt?.getTime() ?? 0));
  return Date.now() - latest > RESULT_GRACE_MS;
}

/** PRのheadに対するCIの判定。呼び出し側はPRのheadが対象と一致することを確かめてから呼ぶ */
async function observeCi(ctx: Context, prNumber: number, head: string, beforeVersionBump: boolean) {
  const ci = await fetchPullRequestCiState(ctx.owner, ctx.repo, prNumber, ctx.token);
  const unmet = await fetchUnmetRequiredChecks(ctx.owner, ctx.repo, "main", head, ctx.token);
  return {
    mergeable: ci.mergeable,
    result: judgeCi(ci.ciChecks, { beforeVersionBump, unmetRequired: unmet?.map((c) => c.name) ?? null }),
  };
}

type CheckTarget = { prNumber: number; baseSha: string; headSha: string };

function verificationTarget(publication: Publication, target: CheckTarget): ReleaseVerificationTarget {
  return { repoFullName: publication.repositoryFullName, ...target };
}

/**
 * 全体レビューの指摘の識別子。保存済みのID（再発は前回のIDを引き継ぐ）と、題・ファイルから導くIDの両方で
 * 見分ける（#6705）
 */
function findingKeys(findings: unknown): string[] {
  const list = (findings as { findings?: unknown } | null | undefined)?.findings;
  if (!Array.isArray(list)) return [];
  const keys = list.flatMap((f: Record<string, unknown>) => {
    if (typeof f?.title !== "string") return [];
    const derived = reviewFindingId({ title: f.title, file: typeof f.file === "string" ? f.file : null });
    return [typeof f.id === "string" ? f.id : derived, derived].map((id) => `review:${id}`);
  });
  return [...new Set(keys)];
}

/** 前の修正ごとの、対象にした指摘の識別子。修正が前提にしたheadの点検結果から引く（#6705） */
async function loadPreviousTargets(publicationId: string, fixes: readonly PublicationFix[]): Promise<string[][]> {
  const heads = fixes.filter((f) => isFixAttempt(f) && f.headSha).map((f) => f.headSha);
  if (heads.length === 0) return [];
  const rows = await db.publicationCheck.findMany({
    where: { publicationId, headSha: { in: heads }, state: "failed" },
    select: { headSha: true, problemKeys: true },
  });
  return heads.map((head) =>
    rows.filter((r) => r.headSha === head).flatMap((r) => (Array.isArray(r.problemKeys) ? r.problemKeys.map(String) : [])),
  );
}

/** 全体レビューの指摘を、修正ジョブと利用者が読める文へ */
function describeFindings(findings: unknown): string[] {
  const list = (findings as { findings?: unknown } | null | undefined)?.findings;
  if (!Array.isArray(list)) return [];
  return list.slice(0, 20).flatMap((f: Record<string, unknown>) => {
    if (typeof f?.title !== "string") return [];
    const at = typeof f.file === "string" ? ` (${f.file}${typeof f.line === "number" ? `:${f.line}` : ""})` : "";
    const rest = [f.detail, f.recommendation].filter((v): v is string => typeof v === "string" && v !== "");
    return [`- ${f.title}${at}${rest.length > 0 ? `: ${rest.join(" / ")}`.slice(0, 600) : ""}`];
  });
}

/** 質問を出して「あなたの番」にする */
async function ask(
  publication: Publication,
  headSha: string,
  draft: Parameters<typeof createQuestion>[2],
  fixId: string | null = null,
): Promise<Tick> {
  await createQuestion(publication.id, headSha, draft, fixId);
  return stop(publication, draft.question, "question");
}

async function onFixStep(publication: Publication, target: CheckTarget, step: FixStep): Promise<Tick> {
  switch (step.kind) {
    case "recheck":
      return moveTo(publication, "check", "点検し直します", { checkedSha: null });
    case "stop":
      return stop(publication, step.reason);
    case "ask":
      return ask(publication, target.headSha, step.draft, step.fixId);
    case "over_cost": {
      const failed = await db.publicationCheck.findMany({
        where: { publicationId: publication.id, headSha: target.headSha, baseSha: target.baseSha, state: "failed" },
        select: { kind: true },
      });
      const canDefer = failed.every((c) => c.kind === "ai_review");
      return ask(publication, target.headSha, exhaustedQuestion({ problems: step.problems, cause: "cost", canDefer }));
    }
    default:
      await setRunning(publication, { step: "fix" });
      return "stay";
  }
}

async function runChecks(ctx: Context, publication: Publication, head: string, base: string, prNumber: number): Promise<Tick> {
  const checkTarget: CheckTarget = { prNumber, baseSha: base, headSha: head };
  const target = verificationTarget(publication, checkTarget);
  const requested = await db.publicationCheck.findFirst({
    where: { publicationId: publication.id, headSha: head, baseSha: base, kind: "integration" },
    select: { id: true },
  });
  if (!requested) {
    await registerReleaseVerification(target);
    await requestReleaseVerifyJob(target);
    await requestReleaseReviewAfterIntegration(target);
    await recordEvent(publication.id, "check_requested", `${head.slice(0, 7)}の統合ビルドと全体レビューを依頼しました`);
  }

  const ci = await observeCi(ctx, prNumber, head, true);
  const details = await listReleaseVerificationDetails(publication.repositoryFullName, prNumber);
  const { views } = evaluateReleaseMergeGate({ current: { baseSha: base, headSha: head }, records: details, enforced: true });
  let reviewError = false;
  let reviewFixable = false;
  const verification = async (kind: "integration" | "ai_review") => {
    const view = views.find((v) => v.kind === kind);
    const detail = details.find((d) => d.kind === kind && d.baseSha === base && d.headSha === head);
    const stalled =
      (view?.state === "waiting" || view?.state === "running") &&
      (await isStalled(target, kind === "integration" ? "RELEASE_VERIFY" : "RELEASE_REVIEW"));
    const result = judgeVerification(kind, view, {
      message: detail?.message ?? detail?.summary ?? null,
      output: kind === "integration" ? detail?.summary : null,
      stalled,
    });
    if (kind !== "ai_review" || result.state !== "failed") return result;
    const findings = describeFindings(detail?.findings);
    // 指摘が無いのに通らないのは、レビューを最後まで行えなかった場合
    reviewError = view?.state !== "needs_check" || findings.length === 0;
    // 最後まで走って理由を返したもの（実行の失敗ではない）は、再実行でなく直すものとして扱う
    reviewFixable = view?.state === "needs_check" && findings.length === 0 && Boolean(result.message);
    return findings.length > 0
      ? { ...result, message: [result.message, ...findings].join("\n"), keys: findingKeys(detail?.findings) }
      : result;
  };
  const waived = publication.waivedReview && publication.waivedReviewTarget === `${base}:${head}`;
  if (publication.waivedReview && !waived) {
    await db.publication.update({ where: { id: publication.id }, data: { waivedReview: false, waivedReviewTarget: null } });
    await recordEvent(publication.id, "waiver_expired", "対象が変わったため、全体レビューを使わない回答を解除しました");
  }
  const blockers = await loadPrerequisiteBlockersForPrNumbers(publication.repositoryFullName, contentsOf(publication).pullRequests);
  const results: CheckResult[] = [
    judgeConflict(ci.mergeable),
    ci.result,
    await verification("integration"),
    waived
      ? { kind: "ai_review", state: "passed", message: "利用者の回答により、全体レビューを使わずに公開します" }
      : await verification("ai_review"),
    judgePrerequisites(blockers.map((b) => `${b.ref}: ${b.reason}`)),
  ];
  await saveChecks(publication, head, base, results);

  const open = await findOpenQuestion(publication.id);
  // 仕様の選び方・危険な修正の確認・手作業は、点検の結果が変わっても回答を待つ
  if (open?.kind === "manual") return waitForManual(ctx, publication, open);
  if (open && KEEP_ON_RECHECK.includes(open.kind)) return stop(publication, open.question, "question");

  const fixes = await loadFixes(publication.id);
  const decision = decideAfterChecks({
    results,
    reviewError,
    reviewRetried: publication.reviewRetriedSha === head,
    reviewFixable,
    reviewFixRounds: reviewFixRounds(fixes),
    autoRounds: autoFixRounds(fixes),
    spentUsd: spentFixCost(fixes),
    previousTargets: await loadPreviousTargets(publication.id, fixes),
    lastFixUnapplied: lastFixUnapplied(fixes),
  });
  if (decision.kind === "wait") return wait(publication);
  if (open) {
    if (decision.kind !== "pass" && open.headSha === head) return stop(publication, open.question, "question");
    await supersedeQuestion(open.id);
  }

  switch (decision.kind) {
    case "pass":
      return moveTo(publication, "version", "点検に合格しました", { checkedSha: head });
    case "stop":
      return stop(publication, decision.reason);
    case "retry_review":
      await db.publication.update({ where: { id: publication.id }, data: { reviewRetriedSha: head } });
      await recordEvent(publication.id, "review_retry", "全体レビューが失敗したため、1回だけやり直します");
      await rerunReleaseReviewJob(target);
      return wait(publication);
    case "ask_review_failed": {
      const mac = mentionsMacBuild(decision.reason)
        ? await loadPublishMac(publication.repositoryFullName, prNumber, { baseSha: base, headSha: head }).catch(() => null)
        : null;
      return ask(
        publication,
        head,
        reviewFailedQuestion(decision.reason, decision.fixable, mac ? describeMacLine(mac) : null, {
          unverifiedOnly: decision.unverifiedOnly,
          fixExhausted: decision.fixExhausted,
        }),
      );
    }
    case "ask_exhausted":
      return ask(
        publication,
        head,
        exhaustedQuestion({
          problems: decision.reason,
          cause: decision.cause,
          canDefer: decision.canDefer,
          rounds: autoFixRounds(fixes),
        }),
      );
    case "fix":
      return onFixStep(publication, checkTarget, await startAutoFix(publication, decision.problems, checkTarget));
  }
}

async function runVersion(ctx: Context, publication: Publication, head: string, base: string): Promise<Tick> {
  const settings = await readVersionSettings(ctx);
  const [headVersion, mainText] = await Promise.all([
    readVersion(ctx, head, settings),
    fetchFileTextAtRef(ctx.owner, ctx.repo, settings.versionFile, base, ctx.token),
  ]);
  const mainVersion = readVersionFromText(mainText, settings.versionQuery);
  const headTagExists = headVersion
    ? (await fetchTagRefs(ctx.owner, ctx.repo, ctx.token, `v${headVersion}`)).some((t) => t.ref === `refs/tags/v${headVersion}`)
    : false;
  const requestedAt = publication.versionRequestedSha === head ? publication.versionRequestedAt : null;
  const title = publishVersionRunTitle(publication.branch, head);
  const run = requestedAt ? await fetchWorkflowRunByTitle(ctx.owner, ctx.repo, PUBLISH_VERSION_WORKFLOW, title, ctx.token) : null;
  const decision = decideVersionStep({ headVersion, mainVersion, mainVersionFileMissing: mainText === null, headTagExists, requestedAt, run, now: new Date() });

  switch (decision.kind) {
    case "already_bumped":
      return moveTo(publication, "final", `版はv${decision.version}です`, { version: decision.version });
    case "dispatch":
      await dispatchWorkflow(
        ctx.owner,
        ctx.repo,
        PUBLISH_VERSION_WORKFLOW,
        "develop",
        // 版の上げ方は利用者が選んだときだけ渡す（空なら版上げworkflowが差分から決める。#5715）
        { branch: publication.branch, expected_sha: head, bump_kind: publication.bumpKind ?? "" },
        ctx.token,
      );
      await db.publication.update({
        where: { id: publication.id },
        data: { versionRequestedSha: head, versionRequestedAt: new Date(), status: "running", reason: null, reasonKind: null },
      });
      await recordEvent(publication.id, "version_requested", "版上げを起動しました");
      return "stay";
    case "stop":
      // 版上げは同じheadで起動し直さない
      return stop(publication, decision.reason, "no_resume");
    default:
      return wait(publication);
  }
}

async function runFinal(ctx: Context, publication: Publication, head: string, base: string, prNumber: number): Promise<Tick> {
  const ci = await observeCi(ctx, prNumber, head, false);
  const results = [judgeConflict(ci.mergeable), ci.result];
  await saveChecks(publication, head, base, results);
  const decision = decideFinalStep({ results });
  if (decision.kind === "stop") return stop(publication, decision.reason);
  if (decision.kind === "wait") return wait(publication);

  // マージの直前にmainが動いていないことを確かめる。GitHubはhead側しかSHAで守らない
  if ((await fetchMainHeadSha(ctx.owner, ctx.repo, ctx.token)) !== base) return "continue";
  if (publication.autoTrigger != null) {
    const latest = await db.publication.findUnique({ where: { id: publication.id }, select: { autoTrigger: true } });
    if (isAutoTriggerRevoked(latest?.autoTrigger ?? null, await readAutoPublishSettings())) {
      return stop(publication, AUTO_TRIGGER_REVOKED_REASON, "confirm");
    }
  }
  const merged = await mergePullRequest(ctx.owner, ctx.repo, prNumber, ctx.token, head);
  if (!merged.sha) return wait(publication);
  await recordDeployLaunchWatch({
    owner: ctx.owner,
    repo: ctx.repo,
    pullRequestNumber: prNumber,
    mergeCommitSha: merged.sha,
    token: ctx.token,
  }).catch((error: unknown) => console.error("[publish-flow] デプロイ起動の見張りを記録できませんでした", error));
  return moveTo(publication, "release", `mainへマージしました（${merged.sha.slice(0, 7)}）`, { mergeSha: merged.sha });
}

const SYNC_HOLD_LABELS = ["00.check-user"];

/**
 * develop戻しが自動で進まないとき。競合していれば解消のジョブを起こし、解消済みならCIの合格を待って
 * **解消した先端のSHAを指定して**マージする。それ以外の理由は利用者へ返す
 */
async function resolveSync(ctx: Context, publication: Publication, mergeSha: string, reason: string): Promise<Tick> {
  const held = () => stop(publication, `本番の稼働は確認しました。developへ戻せません: ${reason}`);
  const pr = (await fetchOpenPullRequestsForBase(ctx.owner, ctx.repo, "develop", ctx.token)).find((p) =>
    p.head.ref?.startsWith(DEVELOP_SYNC_BRANCH_PREFIX),
  ) as ({ number: number; head: { sha: string; ref?: string }; labels?: { name: string }[] }) | undefined;
  if (!pr?.head.ref || publication.pullRequestNumber === null) return held();
  const target = { prNumber: publication.pullRequestNumber, baseSha: mergeSha, headSha: pr.head.sha };

  const fixes = await loadFixes(publication.id);
  const active = findActiveFix(fixes);
  if (active) {
    const open = await findOpenQuestion(publication.id);
    if (open) return stop(publication, open.question, "question");
    const step = await progressFix(ctx, publication, active, target, pr.head.ref);
    if (step.kind === "recheck") {
      // 解消のジョブは終わった。残るのは同期PRのCI待ちとマージなので、工程を本番反映へ戻す（#5878）
      await db.publication.update({ where: { id: publication.id }, data: { step: "release" } });
      return "continue";
    }
    return onFixStep(publication, target, step);
  }
  const open = await findOpenQuestion(publication.id);
  if (open) return stop(publication, open.question, "question");

  const ci = await fetchPullRequestCiState(ctx.owner, ctx.repo, pr.number, ctx.token);
  if (fixes.some((f) => f.mode === "sync" && f.status === "applied" && f.resultSha === pr.head.sha)) {
    if (pr.labels?.some((l) => SYNC_HOLD_LABELS.includes(l.name))) return held();
    // 必須チェックのまとめ役は他の検査が終わるまで作られないため、現れたチェックだけで合格にしない（#5786）
    const unmet = await fetchUnmetRequiredChecks(ctx.owner, ctx.repo, "develop", pr.head.sha, ctx.token);
    const result = judgeCi(ci.ciChecks, { beforeVersionBump: false, unmetRequired: unmet?.map((c) => c.name) ?? null });
    if (result.state === "failed") return stop(publication, `develop戻しの競合解消後にCIが失敗しました: ${result.message}`);
    if (result.state === "waiting" || ci.mergeable !== true) return wait(publication);
    await mergePullRequest(ctx.owner, ctx.repo, pr.number, ctx.token, pr.head.sha);
    await recordEvent(publication.id, "synced", `競合を解消した同期PR #${pr.number} をマージしました`);
    return "continue";
  }
  if (ci.mergeable !== false || fixes.some((f) => f.mode === "sync" && f.headSha === pr.head.sha)) return held();
  const develop = await fetchBranchHeadSha(ctx.owner, ctx.repo, "develop", ctx.token);
  if (!develop) return wait(publication);
  await createPendingFix(publication, {
    mode: "sync",
    commits: develop,
    instruction: "mainをdevelopへ戻すときのコンフリクトを解消してください。両方の変更の意図を残してください。",
  });
  await recordEvent(publication.id, "conflict", "develop戻しのコンフリクトを解消します");
  return "continue";
}

/** 完了の直前に、公開後の作業を起票し、外した変更をdevelopへ戻すジョブを起こす */
async function finishRelease(ctx: Context, publication: Publication): Promise<void> {
  if (publication.pullRequestNumber !== null) {
    const details = await listReleaseVerificationDetails(publication.repositoryFullName, publication.pullRequestNumber);
    const review = details.find((d) => d.kind === "ai_review" && d.headSha === publication.checkedSha);
    const raw = (review?.findings as { suggestions?: unknown } | null | undefined)?.suggestions;
    const suggestions = (Array.isArray(raw) ? raw : []).flatMap((f: Record<string, unknown>) =>
      typeof f?.title === "string"
        ? [{ title: f.title, file: typeof f.file === "string" ? f.file : null, detail: typeof f.detail === "string" ? f.detail : "" }]
        : [],
    );
    const number = await filePostRelease(ctx, publication, { suggestions, notes: [] });
    if (number !== null) await recordEvent(publication.id, "filed", `公開後に対応することを #${number} に起票しました`);
  }
  const fixes = await loadFixes(publication.id);
  const dropped = fixes.filter((f) => f.mode === "drop" && f.status === "applied" && f.resultSha);
  if (dropped.length > 0 && !fixes.some((f) => f.mode === "reapply")) {
    await startDevelopFix(ctx, publication, {
      mode: "reapply",
      commits: dropped.map((f) => `${f.headSha}..${f.resultSha}`).join(" "),
      instruction: `公開から外した変更は、developには残します。打ち消しを打ち消して戻します。\n${dropped.map((f) => f.instruction).join("\n")}`,
    });
  }
}

/** 修正ジョブの埋め草に使うPR番号。修正だけの公開は、起点の公開のPRを使う（公開外の失敗からなら0） */
async function originPullRequestNumber(publication: Publication): Promise<number> {
  if (!publication.originPublicationId) return 0;
  const origin = await db.publication.findUnique({ where: { id: publication.originPublicationId }, select: { pullRequestNumber: true } });
  return origin?.pullRequestNumber ?? 0;
}

/**
 * デプロイか稼働確認の失敗を聞く。聞き済みで、再実行がまた失敗した場合は「あなたの番」へ戻す
 * （再実行中は進行中にしているため。#5878）
 */
async function askDeployFailed(
  ctx: Context,
  publication: Publication,
  mergeSha: string,
  reason: string,
  runUrl: string | null,
  external: ExternalDeployFailure | null = null,
): Promise<Tick> {
  const open = await findOpenQuestion(publication.id);
  if (open) return open.kind === "deploy_failed" ? stop(publication, open.question, "question") : "stay";
  const rollback = await planRollback(ctx, { baseSha: publication.baseSha, mergeSha });
  return ask(publication, mergeSha, deployFailedQuestion({ reason: runUrl ? `${reason}（${runUrl}）` : reason, rollback, external }));
}

/**
 * 前の版へ戻すデプロイを見届ける。終わったらmainをdevelopへ戻し、公開は「中止（戻した）」で閉じる。
 * 戻すデプロイが失敗したか始まらなければ、記録を消して「デプロイ失敗」の質問を出し直す（#5748。
 * 理由だけを出して止まると、画面から次の操作を選べない）
 */
async function runRollback(ctx: Context, publication: Publication, mergeSha: string): Promise<Tick> {
  const runs = await fetchRollbackRuns(ctx.owner, ctx.repo, publication.id, ctx.token);
  const step = decideRollbackStep({ runs, requestedAt: publication.rollbackRequestedAt!, now: new Date() });
  if (step.kind === "wait") return wait(publication);
  if (step.kind === "missing" || step.kind === "failed") {
    const why = step.kind === "missing" ? `前の版（${publication.rollbackTag}）へのデプロイが始まりませんでした` : step.reason;
    const cleared = await db.publication.update({
      where: { id: publication.id },
      data: { rollbackTag: null, rollbackRequestedAt: null },
    });
    await recordEvent(publication.id, "rollback_failed", why);
    return askDeployFailed(ctx, cleared, mergeSha, `${why}。今回の版の本番反映も失敗したままです`, null);
  }
  const run = runs.find((r) => r.htmlUrl === step.run.htmlUrl);
  if (!run || !(await hasVersionVerification(ctx.owner, ctx.repo, run, ctx.token))) {
    return stop(publication, `前の版（${publication.rollbackTag}）へのデプロイは成功しましたが、稼働版の照合を確認できませんでした`);
  }

  const sync = await ensureDevelopSync(ctx, { autoMerge: true });
  if (sync.state !== "synced") {
    const held = sync.state === "unsynced" && sync.autoMerge !== null && !sync.autoMerge.ok && !sync.autoMerge.waiting;
    return held ? resolveSync(ctx, publication, mergeSha, sync.reason) : wait(publication);
  }
  const reason = `前の版${publication.rollbackTag}へ戻しました。今回の変更はmain・developに残っており、直してから次の公開で出し直します`;
  await db.publication.update({
    where: { id: publication.id },
    data: { status: "cancelled", activeKey: null, reason, reasonKind: null, finishedAt: new Date() },
  });
  await recordEvent(publication.id, "rolled_back", reason);
  await deleteBranch(ctx.owner, ctx.repo, publication.branch, ctx.token).catch(() => undefined);
  return "stay";
}

/**
 * この公開が依頼した「戻すデプロイ」の実行が、依頼の記録より後にあるか。他のデプロイと、前に依頼して
 * 終わった戻すデプロイは数えない
 */
async function rollbackLaunched(ctx: Context, publication: Publication): Promise<boolean> {
  const since = (publication.rollbackRequestedAt?.getTime() ?? 0) - 60_000;
  const runs = await fetchRollbackRuns(ctx.owner, ctx.repo, publication.id, ctx.token);
  return runs.some((run) => run.createdAt !== "" && new Date(run.createdAt).getTime() >= since);
}

/**
 * 前の版へ戻すデプロイを起動する（利用者が「前の版へ戻す」と答えた）。起動の前に記録を残し、
 * やり直したときは記録より後の実行があれば起動し直さない。回答済みにするのは起動できてから
 */
async function startRollback(ctx: Context, publication: Publication, answer: AnswerRecord): Promise<PublishActionResult> {
  if (!publication.mergeSha) return refuse("まだ本番へマージしていません");
  const plan = await planRollback(ctx, { baseSha: publication.baseSha, mergeSha: publication.mergeSha });
  if (!plan.ok) return refuse(plan.reason);
  const previous = publication.rollbackRequestedAt;
  const dispatched = previous ? await rollbackLaunched(ctx, publication) : false;
  if (!dispatched) {
    // 起動した可能性がある直前の依頼は、実行が現れるまで待つ。すぐ起動し直すと二重になる
    if (previous && Date.now() - previous.getTime() < ROLLBACK_LAUNCH_GRACE_MS) {
      return refuse("直前の起動の結果を確認しています。数分待ってから、もう一度回答してください");
    }
    await db.publication.update({ where: { id: publication.id }, data: { rollbackTag: plan.tag, rollbackRequestedAt: new Date() } });
    try {
      // rollback_requestは実行名に入り、他のデプロイと区別する
      const inputs = { rollback_ref: plan.tag, rollback_request: publication.id };
      await dispatchWorkflow(ctx.owner, ctx.repo, "deploy.yml", "main", inputs, ctx.token);
    } catch (error) {
      // GitHubが断ったなら起動していない。それ以外は起動した可能性があるので記録を残す
      if (error instanceof GithubApiError && error.status < 500) {
        await db.publication.update({ where: { id: publication.id }, data: { rollbackTag: null, rollbackRequestedAt: null } });
      }
      throw error;
    }
  }
  const claimed = await db.$transaction(async (tx) => {
    if (!(await claimAnswer(tx, answer))) return false;
    await tx.publication.update({ where: { id: publication.id }, data: { status: "running", reason: null, reasonKind: null } });
    return true;
  });
  if (!claimed) return refuse("この質問は回答済みです");
  await recordEvent(publication.id, "rollback_requested", `前の版${plan.tag}へ戻すデプロイを起動しました`);
  return { ok: true, publicationId: publication.id };
}

/**
 * 戻すデプロイの起動を依頼した記録が残っていて、まだ始まっているか分からない（または始まっている）とき、
 * 直す方を選ばせない理由。起動していないと確かめられれば null
 */
async function rollbackInFlight(ctx: Context, publication: Publication): Promise<string | null> {
  if (!publication.rollbackTag || !publication.rollbackRequestedAt) return null;
  if (await rollbackLaunched(ctx, publication)) {
    return `前の版${publication.rollbackTag}へ戻すデプロイが始まっています。見届けの結果を待ってください`;
  }
  if (Date.now() - publication.rollbackRequestedAt.getTime() < ROLLBACK_LAUNCH_GRACE_MS) {
    return "前の版へ戻すデプロイの起動を確認しています。数分待ってから、もう一度回答してください";
  }
  return null;
}

/** マージ後: デプロイと稼働版を確かめ、mainをdevelopへ戻す */
async function runRelease(ctx: Context, publication: Publication, mergeSha: string): Promise<Tick> {
  if (publication.rollbackTag && publication.rollbackRequestedAt) {
    const unconfirmed = await findOpenQuestion(publication.id);
    if (unconfirmed?.kind !== "deploy_failed") return runRollback(ctx, publication, mergeSha);
    // 質問が開いたままなら、起動の成否が分からず記録だけが残っている
    if (await rollbackLaunched(ctx, publication)) {
      await supersedeQuestion(unconfirmed.id);
      await setRunning(publication);
      await recordEvent(publication.id, "rollback_requested", "前の版へ戻すデプロイが始まっていたため、続けて見届けます");
      return "continue";
    }
    if (Date.now() - publication.rollbackRequestedAt.getTime() < ROLLBACK_LAUNCH_GRACE_MS) return "stay";
    // 起動していない。記録を消して通常の確認へ戻す（失敗したデプロイの再実行が成功すれば先へ進む）
    await db.publication.update({ where: { id: publication.id }, data: { rollbackTag: null, rollbackRequestedAt: null } });
  }
  const deployText = await fetchFileTextAtRef(ctx.owner, ctx.repo, ".github/workflows/deploy.yml", mergeSha, ctx.token);
  const hasVersionCheckWorkflow =
    classifyProductionTarget({ deployWorkflowText: deployText, releaseArtifactsWorkflowText: null }) === "deploy_version_check";
  // 戻すデプロイの実行は、今回の版の本番反映の結果に数えない（`fetchDeployRunsForSha`が除く）
  const runs = await fetchDeployRunsForSha(ctx.owner, ctx.repo, mergeSha, ctx.token);
  const run = [...runs].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id - a.id)[0] ?? null;
  const versionCheckPassed =
    run?.status === "completed" && run.conclusion === "success" && hasVersionCheckWorkflow
      ? await hasVersionVerification(ctx.owner, ctx.repo, run, ctx.token)
      : false;
  let noDeploy = deployText === null ? getNoDeployRelease(publication.repositoryFullName) : null;
  // 見届けるworkflowが無いと実行を待ち続けるので、登録が無いのと同じく止める
  if (noDeploy && (await fetchFileTextAtRef(ctx.owner, ctx.repo, `.github/workflows/${noDeploy.workflow}`, mergeSha, ctx.token)) === null) {
    noDeploy = null;
  }
  const source = noDeploy ? await observeNoDeployRelease(ctx, noDeploy.workflow, publication.version, mergeSha) : null;
  const releaseRun = source ? source.run : run;
  // deploy.ymlの外で配備するアプリは、配備先が書いたcommit statusで稼働を確かめる（#6501）
  const external = deployText !== null && !hasVersionCheckWorkflow ? getExternalDeploy(publication.repositoryFullName) : null;
  const externalResult =
    external && run?.status === "completed" && run.conclusion === "success"
      ? evaluateExternalDeploy({
          status: await fetchLatestCommitStatus(ctx.owner, ctx.repo, mergeSha, external.context, ctx.token),
          runCreatedAt: run.createdAt,
          place: external.place,
          now: new Date(),
        })
      : null;
  let decision = decideDeployStep({
    hasDeployWorkflow: deployText !== null,
    hasVersionCheckWorkflow,
    run: releaseRun,
    versionCheckPassed,
    external: externalResult,
    noDeploy,
    releasePublished: source?.published ?? false,
  });
  // 止まるのはdeploy.ymlが無く確かめ方も登録されていない場合だけで、マージしたSHAの内容は変わらない
  if (decision.kind === "stop") return stop(publication, decision.reason, "no_resume");
  const open = await findOpenQuestion(publication.id);
  // Releaseを条件にする前に稼働を聞いた公開は、実行が成功していてReleaseが無ければ、利用者の確認で完了できる（#6447）
  if (
    noDeploy &&
    decision.kind === "failed" &&
    releaseRun?.conclusion === "success" &&
    (open?.kind === "verify_production" || (await isProductionConfirmed(publication.id, mergeSha)))
  ) {
    decision = { kind: "ask_verify" };
  }
  // 稼働確認の質問は、最新のデプロイが成功している間だけ開いておく。再実行中・失敗に変わったら閉じる（#6416）
  if (decision.kind !== "ask_verify" && open?.kind === "verify_production") {
    await supersedeQuestion(open.id);
    // 稼働を聞いていた公開は、実行とReleaseで完了を判断するようになったら質問を閉じる（#6447）
    const why = noDeploy
      ? "workflowの実行とReleaseで完了を判断するため"
      : externalResult
        ? `${external!.place}から配備の結果が届いたため`
        : "デプロイが再実行されたため";
    await recordEvent(publication.id, "question_superseded", `${why}、稼働確認の質問を閉じました`);
  }
  if (decision.kind === "wait") return wait(publication);
  // デプロイか稼働確認の失敗は、直すか前の版へ戻すかを聞く（#5715）。聞いている間に再実行が成功すれば、
  // 質問を閉じてそのまま先へ進む
  if (decision.kind === "failed" && external && externalResult) {
    // 実行は成功しているのでURLは添えない
    const failure = { deploy: external, tag: `v${publication.version}` };
    return askDeployFailed(ctx, publication, mergeSha, decision.reason, null, failure);
  }
  if (decision.kind === "failed") return askDeployFailed(ctx, publication, mergeSha, decision.reason, releaseRun?.htmlUrl ?? null);
  if (open?.kind === "deploy_failed") await supersedeQuestion(open.id);
  // 照合の無いrepoは、利用者が稼働を確かめるまで完了にしない（#6416）
  const confirmedByUser = decision.kind === "ask_verify";
  if (confirmedByUser && !(await isProductionConfirmed(publication.id, mergeSha))) {
    // deploy.ymlの無いアプリがここへ来るのは以前の質問が開いたままの公開だけ。汎用文はdeploy.yml向けなので書き換えない（#6455）
    if (noDeploy && open?.kind === "verify_production") return stop(publication, open.question, "question");
    return askVerifyProduction(publication, mergeSha, run?.htmlUrl ?? null, external);
  }

  const sync = await ensureDevelopSync(ctx, { autoMerge: true });
  if (sync.state !== "synced") {
    const held = sync.state === "unsynced" && sync.autoMerge !== null && !sync.autoMerge.ok && !sync.autoMerge.waiting;
    return held ? resolveSync(ctx, publication, mergeSha, sync.reason) : wait(publication);
  }

  await finishRelease(ctx, publication);
  await db.publication.update({
    where: { id: publication.id },
    data: { status: "done", activeKey: null, reason: null, reasonKind: null, finishedAt: new Date() },
  });
  await recordEvent(
    publication.id,
    "done",
    confirmedByUser
      ? "利用者の確認で稼働を確かめ、mainをdevelopへ戻しました"
      : (noDeploy?.doneMessage ?? "稼働版を確認し、mainをdevelopへ戻しました"),
  );
  await deleteBranch(ctx.owner, ctx.repo, publication.branch, ctx.token).catch(() => undefined);
  await sendPublishPush({
    repositoryFullName: publication.repositoryFullName,
    publicationId: publication.id,
    kind: "done",
    version: publication.version,
    reason: null,
    confirmedByUser,
  });
  return "stay";
}

/** このマージSHAについて、利用者が本番の稼働を「確認した」と答えたか（#6416） */
async function isProductionConfirmed(publicationId: string, mergeSha: string): Promise<boolean> {
  const answered = await db.publicationQuestion.findFirst({
    where: { publicationId, kind: "verify_production", headSha: mergeSha, answerKey: CONFIRMED_OPTION_KEY },
    select: { id: true },
  });
  return answered !== null;
}

/**
 * 照合の無いrepoで、本番で動いているかを聞く（#6416）。聞き済みなら「あなたの番」のまま。
 * 質問の文面は作成時に保存するので、案内が変わっていたら開いている質問を書き換える（#6444）
 */
async function askVerifyProduction(
  publication: Publication,
  mergeSha: string,
  runUrl: string | null,
  external: ExternalDeploy | null,
): Promise<Tick> {
  const open = await findOpenQuestion(publication.id);
  if (open && open.kind !== "verify_production") return "stay";
  const draft = verifyProductionQuestion({ runUrl, external });
  if (!open) return ask(publication, mergeSha, draft);
  if (open.question !== draft.question || open.detail !== draft.detail) {
    // 作り直すと回答中の画面のIDが無効になるので、同じ質問の文面だけを差し替える
    await db.publicationQuestion.update({
      where: { id: open.id },
      data: { question: draft.question, detail: draft.detail, options: draft.options },
    });
  }
  return stop(publication, draft.question, "question");
}

/** deploy.ymlの無いアプリ（#6426）の観測。候補用の記録（`ReleaseProductionCheck`）は作らない */
async function observeNoDeployRelease(ctx: Context, workflow: string, version: string | null, mergeSha: string) {
  const runs = await fetchWorkflowRunsForSha(ctx.owner, ctx.repo, workflow, mergeSha, ctx.token);
  const run = [...runs].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id - a.id)[0] ?? null;
  const published =
    run?.status === "completed" && run.conclusion === "success"
      ? (await fetchPublishedRelease(ctx, version, mergeSha, { throwOnError: true })).published
      : false;
  return { run, published };
}

/**
 * 点検の対象（base）が変わったときに、前の対象の点検結果から出した質問を閉じる（#5748）。質問はheadの
 * SHAでしか対象を持たないため、headが同じままbaseだけ変わると、`runChecks`が古い質問を出し続ける。
 * 仕様の選び方・危険な修正の確認・手作業は点検結果と関係なく回答を待つので残す（`runChecks`と同じ線）
 */
async function supersedeStaleQuestion(publication: Publication): Promise<void> {
  const open = await findOpenQuestion(publication.id);
  if (!open || KEEP_ON_RECHECK.includes(open.kind)) return;
  await supersedeQuestion(open.id);
  await recordEvent(publication.id, "question_superseded", "点検の対象が変わったため、前の質問を閉じました");
}

/** mainを取り込めないときは、競合解消のジョブを起こす。同じ対象で一度失敗していれば止まる */
async function resolveMainConflict(publication: Publication, head: string, base: string): Promise<Tick> {
  const open = await findOpenQuestion(publication.id);
  if (open) return stop(publication, open.question, "question");
  const tried = (await loadFixes(publication.id)).some((f) => f.mode === "merge" && f.headSha === head && f.commits === base);
  if (tried) return stop(publication, "mainとのコンフリクトを自動で解消できませんでした。中止して、developで解消してから公開し直してください", "no_resume");
  await createPendingFix(publication, {
    mode: "merge",
    commits: base,
    instruction: "mainをリリースブランチへ取り込むときのコンフリクトを解消してください。両方の変更の意図を残してください。",
  });
  await recordEvent(publication.id, "conflict", "mainとのコンフリクトを解消します");
  return "continue";
}

async function tick(ctx: Context, publication: Publication): Promise<Tick> {
  if (publication.mergeSha) return runRelease(ctx, publication, publication.mergeSha);
  // 自動で開始した公開（#6229）は、自動公開がOFFになったらmainへのマージ前に止めて人の確認を待つ
  if (publication.autoTrigger != null && isAutoTriggerRevoked(publication.autoTrigger, await readAutoPublishSettings())) {
    return stop(publication, AUTO_TRIGGER_REVOKED_REASON, "confirm");
  }
  const prNumber = publication.pullRequestNumber;
  if (prNumber === null) return ensureBranchAndPullRequest(ctx, publication);

  const pr = await fetchPullRequest(ctx.owner, ctx.repo, prNumber, ctx.token);
  if (pr.merged) {
    // マージ直後に落ちた場合など。記録に取り込んで稼働確認へ進む
    const mergeSha = (await fetchPullMergeInfo(ctx.owner, ctx.repo, ctx.token, prNumber))?.mergeCommitSha;
    if (!mergeSha) return wait(publication);
    return moveTo(publication, "release", `PR #${prNumber}はマージ済みです`, { mergeSha });
  }
  if (pr.state === "closed") return stop(publication, `PR #${prNumber}が閉じられています。中止してください`, "no_resume");

  const [base, head] = await Promise.all([
    fetchMainHeadSha(ctx.owner, ctx.repo, ctx.token),
    fetchBranchHeadSha(ctx.owner, ctx.repo, publication.branch, ctx.token),
  ]);
  if (!base || !head) return wait(publication);
  // PR側の反映が追いつくまで待つ。古いheadのCI結果で新しいheadを判定しない
  if (pr.head.sha !== head) return wait(publication);

  const activeFix = findActiveFix(await loadFixes(publication.id));
  if (activeFix) {
    const target = { prNumber, baseSha: base, headSha: head };
    await markFixStep(publication);
    return onFixStep(publication, target, await progressFix(ctx, publication, activeFix, target));
  }

  // mainが先に進んでいれば、承認し直さずリリースブランチへ取り込んで点検へ戻る（#5712）
  const mainCompare = await compareBranches(ctx.owner, ctx.repo, head, base, ctx.token);
  if (!mainCompare) return wait(publication);
  if (mainCompare.aheadBy > 0) {
    const merged = await mergeIntoBranch(ctx.owner, ctx.repo, publication.branch, base, `mainを${publication.branch}へ取り込む`, ctx.token);
    if (merged === "conflict") return resolveMainConflict(publication, head, base);
    return moveTo(publication, "check", "mainを取り込みました。点検し直します", { checkedSha: null });
  }

  if (head !== publication.headSha || base !== publication.baseSha) {
    // 版ファイルと更新履歴だけが積まれた場合は最終確認へ。それ以外が混ざれば点検へ戻す。
    // baseが変わった場合はheadが同じでも別の候補なので、必ず点検し直す
    const baseMoved = publication.baseSha !== null && base !== publication.baseSha;
    const settings = !baseMoved && publication.checkedSha ? await readVersionSettings(ctx) : null;
    const version = settings ? await readVersion(ctx, head, settings) : null;
    let versionOnly = false;
    if (!baseMoved && publication.checkedSha && head !== publication.checkedSha && version) {
      const diff = await compareBranches(ctx.owner, ctx.repo, publication.checkedSha, head, ctx.token);
      if (diff?.files) {
        const patches = await fetchComparePatches(ctx.owner, ctx.repo, publication.checkedSha, head, ctx.token);
        versionOnly = isVersionOnlyDiff(diff.files.map((f) => f.filename), patches, version, settings?.versionFile);
      }
    }
    const shas = { headSha: head, baseSha: base };
    if (versionOnly) return moveTo(publication, "final", `版をv${version}へ上げました`, { ...shas, version });
    if (!baseMoved && head === publication.checkedSha) {
      await db.publication.update({ where: { id: publication.id }, data: shas });
      return "continue";
    }
    if (baseMoved) await supersedeStaleQuestion(publication);
    return moveTo(publication, "check", `${head.slice(0, 7)}を点検します`, { ...shas, checkedSha: null });
  }

  if (publication.step === "version") return runVersion(ctx, publication, head, base);
  if (publication.step === "final") return runFinal(ctx, publication, head, base, prNumber);
  return runChecks(ctx, publication, head, base, prNumber);
}

/** 公開を進められるところまで進める。何度呼んでも同じ結果になる。例外は投げない */
export async function advancePublication(publicationId: string): Promise<void> {
  try {
    await withLock(publicationId, async () => {
      for (let i = 0; i < MAX_TICKS; i += 1) {
        const publication = await db.publication.findUnique({ where: { id: publicationId } });
        if (!publication || !ACTIVE_STATUSES.includes(publication.status as PublishStatus)) return;
        const ctx = await loadContext(publication.repositoryFullName);
        if (!ctx) return;
        if ((await tick(ctx, publication)) !== "continue") return;
      }
    });
  } catch (error) {
    console.error("[publish-flow] 公開を進められませんでした", publicationId, error);
    // GitHubが操作を拒んだ場合は理由を出して止まる（次の巡回でもやり直す）。一時的な失敗は黙ってやり直す
    if (isRejectedByGithub(error)) {
      const publication = await db.publication.findUnique({ where: { id: publicationId } });
      if (publication && ACTIVE_STATUSES.includes(publication.status as PublishStatus)) {
        await stop(publication, `GitHubが操作を拒みました: ${error.message.slice(0, 500)}`);
      }
    }
  }
}

/** 巡回と点検結果の受信の入口。`repositoryFullName`を渡すとそのリポジトリだけ進める */
export async function advanceActivePublications(repositoryFullName?: string): Promise<number> {
  const rows = await db.publication.findMany({
    where: { status: { in: ACTIVE_STATUSES }, ...(repositoryFullName ? { repositoryFullName } : {}) },
    select: { id: true },
  });
  for (const row of rows) await advancePublication(row.id);
  // 終わった公開の後始末（developへ戻すPRなど）。上の対象には入らないのでここで拾う
  await sweepDevelopFixes().catch((error: unknown) => console.error("[publish-flow] developへ戻す処理を確認できませんでした", error));
  return rows.length;
}

export type PublishActionResult = { ok: true; publicationId: string } | { ok: false; status: number; message: string };

const refuse = (message: string, status = 409): PublishActionResult => ({ ok: false, status, message });

/** 自動公開の根拠の要約（出来事の1行） */
function describeAutoTrigger(trigger: AutoPublishTrigger): string {
  const reason =
    trigger.reason === "feature"
      ? `公開を進めるPR ${(trigger.nowPullRequests ?? []).map((number) => `#${number}`).join("、")}`.trim()
      : trigger.reason === "count"
        ? `未公開 ${trigger.pending}件（${trigger.minPending}件以上）`
        : `最古の未公開から ${Math.floor(trigger.oldestHours ?? 0)}時間（${trigger.maxWaitHours}時間以上）`;
  return trigger.idleMinutes > 0 ? `${reason}、最後の作業から ${formatMinutes(trigger.idleMinutes)}以上` : reason;
}

/** 「公開する」。developの先端を固定して記録を作る（唯一の承認）。進めるのは呼び出し側が`advancePublication`で行う */
/**
 * 「公開する」（唯一の承認）。`bump`は利用者が選んだ版の上げ方で、nullなら版上げworkflowが
 * 差分から決める（#5715）
 */
export async function startPublication(
  repositoryFullName: string,
  userId: string,
  bump: BumpKind | null = null,
  options: {
    /** 自動公開（#6229）で開始するときの根拠。手動の「公開する」は渡さない */
    autoTrigger?: AutoPublishTrigger;
    /** この公開の全体レビューのAI（`<agent>:<model>`。#6788）。nullは設定に従う */
    reviewModel?: string | null;
  } = {},
): Promise<PublishActionResult> {
  const { autoTrigger, reviewModel = null } = options;
  if (!supportsPublishFlow(repositoryFullName)) return refuse(PUBLISH_FLOW_UNSUPPORTED_MESSAGE);
  const ctx = await loadContext(repositoryFullName);
  if (!ctx) return refuse("リポジトリが見つかりません", 404);
  const blocked = await checkPublishReadiness(ctx.owner, ctx.repo, ctx.token);
  if (blocked) return refuse(blocked);
  if (await db.publication.findFirst({ where: { activeKey: repositoryFullName }, select: { id: true } })) {
    return refuse("進行中の公開があります");
  }
  const open = await fetchOpenPullRequestsForBase(ctx.owner, ctx.repo, "main", ctx.token);
  if (open.length > 0) return refuse(`main向けのPR（#${open[0].number}）が開いています。閉じるかマージしてから公開してください`);
  const develop = await fetchBranchHeadSha(ctx.owner, ctx.repo, "develop", ctx.token);
  if (!develop) return refuse("developの先端を取得できません", 502);
  const diff = await compareBranches(ctx.owner, ctx.repo, "main", develop, ctx.token);
  if (!diff) return refuse("mainとdevelopの差分を取得できません", 502);
  if (diff.aheadBy === 0 || diff.changedFiles === 0) return refuse("公開する変更がありません");

  const last = await db.publication.findFirst({ where: { repositoryFullName }, orderBy: { sequence: "desc" }, select: { sequence: true } });
  const sequence = (last?.sequence ?? 0) + 1;
  try {
    const publication = await db.publication.create({
      data: {
        repositoryFullName,
        sequence,
        status: "running",
        step: "check",
        activeKey: repositoryFullName,
        branch: publishBranchName(sequence),
        frozenSha: develop,
        startedByUserId: userId,
        bumpKind: bump,
        reviewModel,
        ...(autoTrigger ? { autoTrigger } : {}),
      },
    });
    await recordEvent(
      publication.id,
      "started",
      autoTrigger
        ? `自動公開の条件を満たしたため公開を開始しました（develop ${develop.slice(0, 7)}、${describeAutoTrigger(autoTrigger)}）`
        : `公開を開始しました（develop ${develop.slice(0, 7)}${bump ? `、版は${PUBLISH_BUMP_LABELS[bump]}` : ""}${reviewModel ? `、全体レビューは${describeBulkReserveModel(reviewModel)}` : ""}）`,
    );
    return { ok: true, publicationId: publication.id };
  } catch (error) {
    if ((error as { code?: string }).code === "P2002") return refuse("進行中の公開があります");
    throw error;
  }
}

/** 稼働確認で「動いていない」と答えて作った公開か。起点の公開に残る質問で見分ける（#6422） */
async function startedFromReport(publication: Publication): Promise<boolean> {
  if (!publication.originPublicationId) return false;
  const reported = await db.publicationQuestion.findFirst({
    where: { publicationId: publication.originPublicationId, kind: "verify_production", answerKey: "republish" },
  });
  return reported !== null;
}

/**
 * 修正だけの公開（#5715）。本番デプロイの失敗か稼働確認の報告を、mainの先端から直して同じ5工程で出し直す。
 * 失敗した公開から始めるとき（`origin`）は、その公開を「修正だけの公開へ引き継いだ」として閉じる
 */
export async function startHotfixPublication(
  repositoryFullName: string,
  userId: string,
  input: {
    instruction: string;
    origin: Publication | null;
    answer?: AnswerRecord;
    /** 稼働確認の「動いていない」から出し直す（#6422）。デプロイは成功しているので、履歴の文言を分ける */
    reported?: boolean;
  },
): Promise<PublishActionResult> {
  if (!supportsPublishFlow(repositoryFullName)) return refuse(PUBLISH_FLOW_UNSUPPORTED_MESSAGE);
  const ctx = await loadContext(repositoryFullName);
  if (!ctx) return refuse("リポジトリが見つかりません", 404);
  const blocked = await checkPublishReadiness(ctx.owner, ctx.repo, ctx.token);
  if (blocked) return refuse(blocked);
  const active = await db.publication.findFirst({ where: { activeKey: repositoryFullName }, select: { id: true } });
  if (active && active.id !== input.origin?.id) return refuse("進行中の公開があります");
  const open = await fetchOpenPullRequestsForBase(ctx.owner, ctx.repo, "main", ctx.token);
  const unrelated = open.find((pr) => pr.number !== input.origin?.pullRequestNumber);
  if (unrelated) return refuse(`main向けのPR（#${unrelated.number}）が開いています。閉じるかマージしてから直してください`);
  const main = await fetchMainHeadSha(ctx.owner, ctx.repo, ctx.token);
  if (!main) return refuse("mainの先端を取得できません", 502);

  const last = await db.publication.findFirst({ where: { repositoryFullName }, orderBy: { sequence: "desc" }, select: { sequence: true } });
  const sequence = (last?.sequence ?? 0) + 1;
  try {
    // 回答の確定・起点を閉じる・新しい公開と修正の作成は、まとめて成否が決まる
    const publication = await db.$transaction(async (tx) => {
      if (input.answer && !(await claimAnswer(tx, input.answer))) return null;
      if (input.origin) {
        await tx.publication.update({
          where: { id: input.origin.id },
          data: {
            status: "cancelled",
            activeKey: null,
            reason: `${input.reported ? "本番で正しく動いていないと報告された" : "本番反映に失敗した"}ため、修正だけの公開（${publishBranchName(sequence)}）へ引き継ぎました`,
            reasonKind: null,
            finishedAt: new Date(),
          },
        });
      }
      const created = await tx.publication.create({
        data: {
          repositoryFullName,
          sequence,
          status: "running",
          step: "fix",
          kind: "hotfix",
          originPublicationId: input.origin?.id ?? null,
          activeKey: repositoryFullName,
          branch: publishBranchName(sequence),
          frozenSha: main,
          startedByUserId: userId,
        },
      });
      await createPendingFix(created, { instruction: input.instruction, userOrdered: true }, tx);
      return created;
    });
    if (!publication) return refuse("この質問は回答済みです");
    if (input.origin) await recordEvent(input.origin.id, "handed_off", `修正だけの公開 ${publication.branch} へ引き継ぎました`);
    const cause = input.reported ? "本番で正しく動いていない症状" : "本番デプロイの失敗";
    await recordEvent(publication.id, "started", `${cause}を直す公開を開始しました（main ${main.slice(0, 7)}）`);
    return { ok: true, publicationId: publication.id };
  } catch (error) {
    if ((error as { code?: string }).code === "P2002") return refuse("進行中の公開があります");
    throw error;
  }
}

/** デプロイ失敗の修正の指示を、失敗した実行のログから組み立てる */
async function buildHotfixInstruction(
  ctx: Context,
  input: { sha: string; reason: string; userText: string | null },
): Promise<string> {
  // deploy.ymlを持たないアプリは、登録した実行のログを読む（#6426・#6447）
  const noDeploy = getNoDeployRelease(`${ctx.owner}/${ctx.repo}`);
  const runs = noDeploy
      ? await fetchWorkflowRunsForSha(ctx.owner, ctx.repo, noDeploy.workflow, input.sha, ctx.token)
      : await fetchDeployRunsForSha(ctx.owner, ctx.repo, input.sha, ctx.token);
  const failed = [...runs]
    .filter((r) => r.status === "completed" && r.conclusion !== "success")
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  const log = failed ? await loadDeployFailure(ctx, failed.id) : { failedJobs: [], logExcerpt: null };
  // Actionsの実行が成功しているのに失敗したのは、deploy.ymlの外の配備（#6501）
  const external = failed ? null : getExternalDeploy(`${ctx.owner}/${ctx.repo}`);
  return hotfixInstruction({
    reason: input.reason,
    runUrl: failed?.htmlUrl ?? null,
    ...log,
    userText: input.userText,
    noDeploy: noDeploy !== null,
    external,
  });
}

/** 公開の外で起きた本番デプロイの失敗（再デプロイ・旧方式のマージ等）から、修正だけの公開を始める */
export async function startHotfixFromDeployFailure(
  repositoryFullName: string,
  userId: string,
  text: string | null,
): Promise<PublishActionResult> {
  const ctx = await loadContext(repositoryFullName);
  if (!ctx) return refuse("リポジトリが見つかりません", 404);
  const main = await fetchMainHeadSha(ctx.owner, ctx.repo, ctx.token);
  if (!main) return refuse("mainの先端を取得できません", 502);
  const instruction = await buildHotfixInstruction(ctx, { sha: main, reason: "本番デプロイが失敗しています", userText: text });
  return startHotfixPublication(repositoryFullName, userId, { instruction, origin: null });
}

/** 中止。mainへマージする前だけできる。PRを閉じてリリースブランチを消す */
export async function cancelPublication(publicationId: string, answer?: AnswerRecord): Promise<PublishActionResult> {
  const done = await withLock(publicationId, async (): Promise<PublishActionResult> => {
    const publication = await db.publication.findUnique({ where: { id: publicationId } });
    if (!publication || !ACTIVE_STATUSES.includes(publication.status as PublishStatus)) return refuse("中止できる公開がありません");
    if (publication.mergeSha) return refuse("mainへマージ済みのため中止できません");
    const ctx = await loadContext(publication.repositoryFullName);
    if (!ctx) return refuse("リポジトリが見つかりません", 404);
    if (publication.pullRequestNumber !== null) {
      const pr = await fetchPullRequest(ctx.owner, ctx.repo, publication.pullRequestNumber, ctx.token);
      if (pr.merged) return refuse("mainへマージ済みのため中止できません");
      if (pr.state === "open") await closePullRequest(ctx.owner, ctx.repo, publication.pullRequestNumber, ctx.token);
    }
    const fixes = await loadFixes(publicationId);
    const salvage = fixes.filter((f) => f.mode === "fix" && f.status === "applied" && f.resultSha);
    // 拾い上げる修正があれば、拾い終えるまでブランチを残す
    if (salvage.length === 0) await deleteBranch(ctx.owner, ctx.repo, publication.branch, ctx.token).catch(() => undefined);
    await db.publicationFix.updateMany({
      where: { publicationId, status: { in: ["pending", "queued", "reporting", "pushed", "approved", "blocked"] } },
      data: { status: "discarded" },
    });
    await db.dispatchJob.updateMany({
      where: {
        kind: "RELEASE_FIX",
        repositoryFullName: publication.repositoryFullName,
        prNumber: publication.pullRequestNumber,
        status: "QUEUED",
      },
      data: { status: "CANCELED", activeKey: null, finishedAt: new Date(), message: "公開を中止したため取り消しました" },
    });
    await db.publication.update({
      where: { id: publicationId },
      data: { status: "cancelled", activeKey: null, reason: null, reasonKind: null, finishedAt: new Date() },
    });
    // 「中止」と答えた場合の回答は、中止できてから記録する
    if (answer) await claimAnswer(db, answer);
    await recordEvent(publicationId, "cancelled", "公開を中止しました");
    if (salvage.length > 0) {
      await startDevelopFix(ctx, publication, {
        mode: "salvage",
        commits: salvage.map((f) => `${f.headSha}..${f.resultSha}`).join(" "),
        instruction: `中止した公開で入れた修正をdevelopへ戻します。\n${salvage.map((f) => f.summary ?? "").join("\n")}`,
      }).catch((error: unknown) => console.error("[publish-flow] 修正をdevelopへ戻せませんでした", publicationId, error));
    }
    return { ok: true, publicationId };
  });
  return done?.value ?? refuse("処理中です。少し待ってもう一度押してください");
}

/** 確認を待って止まった公開（自動公開の失効・#6229）を、利用者の確認で再開する */
export async function confirmPublication(publicationId: string, userId: string | null = null): Promise<PublishActionResult> {
  const publication = await db.publication.findUnique({ where: { id: publicationId } });
  if (!publication || publication.status !== "your_turn" || publication.reasonKind !== "confirm") {
    return refuse("確認を待っている公開がありません");
  }
  // 自動公開の失効で止めた公開（#6229）は、確認した人と時刻を根拠に残して以後は失効を問わない
  const trigger = publication.reason === AUTO_TRIGGER_REVOKED_REASON ? readAutoTrigger(publication.autoTrigger) : null;
  await db.publication.update({
    where: { id: publicationId },
    data: {
      status: "running",
      reason: null,
      reasonKind: null,
      ...(trigger ? { autoTrigger: { ...trigger, confirmedAt: new Date().toISOString(), confirmedByUserId: userId } } : {}),
    },
  });
  if (trigger) {
    await recordEvent(publicationId, "confirmed", "自動公開がOFFになった後、確認して公開を続けます");
    return { ok: true, publicationId };
  }
  await recordEvent(publicationId, "confirmed", "確認して公開を続けます");
  return { ok: true, publicationId };
}

/** 質問への回答。「中止」を選んだ場合はここで中止まで行う */
export async function answerPublication(
  publicationId: string,
  answer: { questionId: string; choice: string | null; text: string | null; userId: string },
): Promise<PublishActionResult> {
  type Handled = PublishActionResult & { cancel?: AnswerRecord; hotfix?: { instruction: string; record: AnswerRecord; reported?: boolean }; label?: string };
  const done = await withLock(publicationId, async (): Promise<Handled> => {
    const publication = await db.publication.findUnique({ where: { id: publicationId } });
    if (!publication || !ACTIVE_STATUSES.includes(publication.status as PublishStatus)) return refuse("回答できる公開がありません");
    const ctx = await loadContext(publication.repositoryFullName);
    if (!ctx) return refuse("リポジトリが見つかりません", 404);
    const result = await answerPublicationQuestion({
      ctx,
      publication,
      ...answer,
      rerunReview: () => rerunReviewFor(publication),
    });
    if (!result.ok) return refuse(result.message, result.status);
    // デプロイ失敗への回答（#5715）。前の版へ戻すのは、この公開の続きとして見届ける
    if (result.recovery?.kind === "rollback") {
      const rolled = await startRollback(ctx, publication, result.record!);
      return rolled.ok ? { ...rolled, label: result.label } : rolled;
    }
    if (result.recovery?.kind === "republish") {
      // 戻すデプロイの起動の成否が分からない間は、直す方を始めない。両方が本番へ走りうる（#5748）
      const busy = await rollbackInFlight(ctx, publication);
      if (busy) return refuse(busy);
      // 稼働確認で「動いていない」と答えた場合（#6416）は失敗した実行が無いので、症状だけを渡す
      const instruction = result.recovery.reported
        ? hotfixInstruction({
            reason: "公開した版が本番で正しく動いていません",
            runUrl: null,
            failedJobs: [],
            logExcerpt: null,
            userText: result.recovery.text,
            reported: true,
            noDeploy: getNoDeployRelease(publication.repositoryFullName) !== null,
          })
        : await buildHotfixInstruction(ctx, {
            sha: publication.mergeSha ?? publication.headSha ?? publication.frozenSha,
            reason: publication.reason ?? "本番デプロイが失敗しました",
            userText: result.recovery.text,
          });
      return { ok: true, publicationId, hotfix: { instruction, record: result.record!, reported: result.recovery.reported }, label: result.label };
    }
    return { ok: true, publicationId, cancel: result.cancel ? result.record : undefined, label: result.label };
  });
  if (!done) return refuse("処理中です。少し待ってもう一度押してください");
  const value = done.value;
  if (!value.ok) return value;
  let result: PublishActionResult = { ok: true, publicationId: value.publicationId };
  if (value.hotfix) {
    // 排他を外してから始める（引き継ぎで起点の公開を閉じる）
    const origin = await db.publication.findUnique({ where: { id: publicationId } });
    if (!origin) return refuse("公開が見つかりません", 404);
    result = await startHotfixPublication(origin.repositoryFullName, answer.userId, {
      instruction: value.hotfix.instruction,
      origin,
      answer: value.hotfix.record,
      reported: value.hotfix.reported,
    });
  } else if (value.cancel) {
    result = await cancelPublication(publicationId, value.cancel);
  }
  if (result.ok && value.label) await recordEvent(publicationId, "answered", value.label);
  return result;
}
