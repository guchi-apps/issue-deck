import { db } from "@/lib/db";
import { recoverLostIntegrationRetries } from "@/lib/dispatch/release-verify-jobs";
import { getInstallationToken } from "@/lib/github/app-auth";
import { createComment } from "@/lib/github/issues-api";
import { fetchPullRequest } from "@/lib/github/pull-requests-api";
import { fetchMainHeadSha } from "@/lib/github/release-api";
import { sendReleaseCompletionStopPush } from "@/lib/notifications/release-completion-stop-push";
import {
  AUTOPILOT_STOP_LABEL,
  AUTOPILOT_TTL_MS,
  CANDIDATE_IMPORTING_RESUME_BLOCK,
  CANDIDATE_UNREADABLE_RESUME_BLOCK,
  CANDIDATE_UNRECORDED_RESUME_BLOCK,
  MAIN_ADVANCED_RESUME_BLOCK,
  approvalStopCodeOf,
  autopilotStopCodeOfRun,
  autopilotRunWindow,
  buildAutopilotRequestKey,
  classifyCandidateUpdate,
  decideAutopilot,
  decideAutoResume,
  effectiveAutopilotStopCode,
  type AutopilotStopReason,
} from "@/lib/release-autopilot";
import { autopilotGuardWhere, markAutopilotStoppedByUser, type AutopilotGuard } from "@/lib/release-autopilot-guard";
import { RELEASE_COMPLETION_SCOPE_READY, releaseCompletionStopMessage } from "@/lib/release-completion";
import { startReleaseCompletionRun, stopReleaseCompletionRun } from "@/lib/release-completion-run";
import { rerunFinalCi } from "@/lib/release-final-ci-run";
import { requestRcFinalize } from "@/lib/release-finalize-run";
import { ensurePublishApprovalRun, revokePublishApproval } from "@/lib/release-publish-approval-run";
import { loadRcOverview, type Context } from "@/lib/release-rc-run";
import { buildBulkDecisionRows, toBulkDecisionItem } from "@/lib/release-review-bulk";
import { applyReleaseReviewDecision, loadDecisionContext } from "@/lib/release-review-decision-apply";
import { generateRecommendationsForTarget } from "@/lib/release-review-recommendation-prefetch";
import { loadReleaseVerificationSummary } from "@/lib/release-verification-load";

/**
 * 「本番公開を開始」した候補の全自動の巡回。判断は純関数`decideAutopilot`。
 *
 * **新しい実行経路は作らない。** 指摘の確定（`applyReleaseReviewDecision`）・自動修正の開始
 * （`startReleaseCompletionRun`）・公開承認（`requestRcFinalize`）は、人がボタンを押したときと同じ関数を、
 * 開始者の名義で呼ぶ。本番mainへのマージは公開承認の系列が従来の関門を通して行う。
 */

const ATTEMPT_INTERVAL_MS = 60 * 1000;
/** 候補ごとの直近の試行時刻と実行中の印（プロセス内のみ）。推奨の生成は長いので重ねて走らせない */
const lastAttemptAt = new Map<string, number>();
const running = new Set<string>();

const MARKER = "<!-- issue-deck:release-autopilot -->";

export type AutopilotSweepAction = { candidateId: string; repositoryFullName: string; action: string; detail?: string };

type Row = {
  id: string;
  repositoryFullName: string;
  phase: string;
  createdAt: Date;
  autoPublishUserId: string | null;
  autoPublishStartedAt: Date | null;
  autoPublishResumedAt: Date | null;
};

type StoppedRow = Row & {
  autoPublishStoppedAt: Date | null;
  autoPublishStoppedHeadSha: string | null;
  autoPublishStoppedBaseSha: string | null;
};

const ROW_SELECT = {
  id: true,
  repositoryFullName: true,
  phase: true,
  createdAt: true,
  autoPublishUserId: true,
  autoPublishStartedAt: true,
  autoPublishResumedAt: true,
} as const;

export async function runReleaseAutopilotSweep(now: Date = new Date()): Promise<{ scanned: number; actions: AutopilotSweepAction[] }> {
  // 統合検証のやり直しが元のジョブの終了後に失敗して取り残した記録を、候補を読む前に復旧する（#5808）。
  // 放置すると統合検証が「待機中」のまま進まず、期限切れまで止まって見えない
  await recoverLostIntegrationRetries(now).catch((error: unknown) => {
    console.error("[runReleaseAutopilotSweep] 統合検証の取り残しを復旧できませんでした", error);
  });
  const rows: Row[] = await db.releaseCandidate.findMany({
    where: { activeKey: { not: null }, phase: { in: ["review", "preparing", "awaiting_approval"] }, currentRevision: { gt: 0 }, autoPublishUserId: { not: null }, autoPublishStoppedAt: null },
    select: ROW_SELECT,
  });
  // 実行先の問題で止まった候補は、合格したら自動で再開する（#5784）
  const stoppedRows: StoppedRow[] = await db.releaseCandidate.findMany({
    where: {
      activeKey: { not: null },
      phase: { in: ["review", "preparing", "awaiting_approval"] },
      currentRevision: { gt: 0 },
      autoPublishUserId: { not: null },
      autoPublishStoppedAt: { not: null },
      autoPublishStopCode: "integration_environment",
      autoPublishStoppedHeadSha: { not: null },
    },
    select: { ...ROW_SELECT, autoPublishStoppedAt: true, autoPublishStoppedHeadSha: true, autoPublishStoppedBaseSha: true },
  });
  const actions: AutopilotSweepAction[] = [];
  const targets = [
    ...rows.map((row) => ({ row, run: () => advance(row, now) })),
    ...stoppedRows.map((row) => ({ row, run: () => tryAutoResume(row, now) })),
  ];
  for (const { row, run } of targets) {
    const last = lastAttemptAt.get(row.id);
    if (running.has(row.id) || (last !== undefined && now.getTime() - last < ATTEMPT_INTERVAL_MS)) continue;
    lastAttemptAt.set(row.id, now.getTime());
    running.add(row.id);
    try {
      const result = await run();
      if (result) actions.push({ candidateId: row.id, repositoryFullName: row.repositoryFullName, ...result });
    } catch (error) {
      // 1本の障害で他の候補を止めない。次の巡回で再評価する
      console.error("[runReleaseAutopilotSweep]", row.repositoryFullName, row.id, error);
    } finally {
      running.delete(row.id);
    }
  }
  return { scanned: targets.length, actions };
}

/** 候補の今の状態。進める巡回と、止まった候補の再開の判定で同じものを読む */
async function observe(row: Row) {
  const repository = await db.repository.findFirst({ where: { fullName: row.repositoryFullName }, include: { installation: true } });
  if (!repository) return null;
  const ctx: Context = {
    owner: repository.ownerLogin,
    repo: repository.name,
    token: await getInstallationToken(repository.installation.installationId),
  };

  const view = (await loadRcOverview(ctx)).candidate;
  if (!view || view.id !== row.id || view.prNumber === null) return null;
  const prNumber = view.prNumber;
  const pull = await fetchPullRequest(ctx.owner, ctx.repo, prNumber, ctx.token);
  if (!pull.base?.sha) return null;
  const current = { baseSha: pull.base.sha, headSha: pull.head.sha };

  const startedAt = row.autoPublishStartedAt ?? row.createdAt;
  // 自動で再開した後は、それより前の系列・承認を見ない（前回の停止で止まり直さない）
  const since = row.autoPublishResumedAt ?? startedAt;
  const [activeRun, recentRuns, approvalRow] = await Promise.all([
    db.releaseCompletionRun.findUnique({ where: { activeKey: row.repositoryFullName }, select: { status: true, candidatePrNumber: true } }),
    db.releaseCompletionRun.findMany({
      // 再開より前に終わった系列は数えない。停止は系列を作った時刻ではなく止まった時刻で見る（#5809・#5812）
      where: { repositoryFullName: row.repositoryFullName, OR: autopilotRunWindow(since) },
      orderBy: { createdAt: "desc" },
      select: { candidatePrNumber: true, status: true, stopReason: true, stopDetail: true },
    }),
    // 再開より前に終わった承認は数えない。作成が前でも、有効な承認と再開より後の取消・失効は読む（#5809）
    db.releasePublishApproval.findFirst({
      where: {
        candidateId: row.id,
        OR: [{ createdAt: { gte: since } }, { status: { in: ["active", "merging"] } }, { revokedAt: { gte: since } }, { invalidatedAt: { gte: since } }],
      },
      orderBy: { createdAt: "desc" },
      select: { status: true, createdAt: true, invalidReason: true },
    }),
  ]);
  const approval = approvalRow
    ? { status: approvalRow.status, carriedOver: approvalRow.createdAt < since, invalidReason: approvalRow.invalidReason }
    : null;
  const verification = await loadReleaseVerificationSummary(row.repositoryFullName, prNumber, current);

  const candidateRun = recentRuns.find((run) => run.candidatePrNumber === prNumber) ?? null;
  const labels = (pull.labels ?? []).map((label: { name?: string }) => label.name ?? "");
  return { ctx, view, prNumber, current, startedAt, since, activeRun, candidateRun, approval, verification, labels };
}

async function advance(row: Row, now: Date): Promise<{ action: string; detail?: string } | null> {
  const userId = row.autoPublishUserId;
  if (!userId) return null;
  const observed = await observe(row);
  if (!observed) return null;
  const { ctx, view, prNumber, current, startedAt, since, activeRun, candidateRun, approval, verification, labels } = observed;
  // 以降の副作用はすべてこの条件付き。読み取りの後に停止・再開されていれば、確定の時点で何もしない
  const guard: AutopilotGuard = { candidateId: row.id, userId, startedAt: row.autoPublishStartedAt, resumedAt: row.autoPublishResumedAt };
  const decision = decideAutopilot({
    now,
    startedAt,
    phase: view.phase,
    hasPendingRevision: view.revisions.some((revision) => revision.status === "requested"),
    runActive: activeRun !== null,
    runAwaitingApproval: activeRun?.status === "awaiting_approval" && activeRun.candidatePrNumber === prNumber,
    candidateRunStatus: candidateRun?.status ?? null,
    candidateRunStopReason: candidateRun?.stopReason ?? null,
    // 公開準備が失敗して検証へ戻った候補の前回の承認は、待つ対象にしない。出し直すと同じ承認を使い回す
    approvalStatus: approval && !(view.phase === "review" && approval.status === "active" && approval.carriedOver) ? approval.status : null,
    contract: view.finalizeContract,
    verification,
    labels,
  });

  const stop = async (reason: AutopilotStopReason, notify: boolean, detail?: string) => {
    // 停止して再開された後に、古い判断で新しい実行を止めない
    await stopAutopilot(row, ctx, prNumber, reason, notify, detail, now, guard, current);
    return { action: `stop:${reason}`, detail };
  };

  switch (decision.action) {
    case "wait":
      return null;
    case "stop": {
      if (!decision.fromRun) {
        // 公開承認の失効は、mainの前進か候補の更新かで見出しと続け方が違う（#5866）
        const changed = decision.reason === "approval_ended" && approval?.status === "invalidated" ? approvalStopCodeOf(approval.invalidReason) : null;
        return stop(changed ?? decision.reason, decision.notify);
      }
      // mainの前進と候補の更新は、全体レビューの状態に関わらずこちらを優先する。両者は分けて記録する（#5866）
      const changed = autopilotStopCodeOfRun(candidateRun?.stopReason, approval?.invalidReason);
      const detail = releaseCompletionStopMessage(candidateRun?.stopReason ?? null, candidateRun?.stopDetail ?? null) ?? undefined;
      return stop(changed ?? decision.reason, decision.notify, detail);
    }
    case "approve": {
      const contract = view.finalizeContract;
      if (!contract) return null;
      const result = await requestRcFinalize({
        ...ctx,
        userId,
        candidateId: row.id,
        expectedHeadSha: contract.headSha,
        bumpKind: null,
        // 再開の後は別のキーにする。同じキーだと前回の公開準備が「受け付け済み」で返り、何も起動しない
        requestKey: buildAutopilotRequestKey(row.id, contract.headSha, since),
        approvePublish: true,
        autopilot: guard,
      });
      if (result.ok) return { action: "approved" };
      // 状態の取り違え・同時操作は、次の巡回で取り直せば解ける
      if (["unobserved", "in_progress", "wrong_phase", "run_active", "candidate_changed", "not_ready"].includes(result.error)) {
        return { action: "retry", detail: result.error };
      }
      return stop(result.error === "main_advanced" ? "main_advanced" : "approval_failed", true, ("message" in result && result.message) || result.error);
    }
    case "start_fix": {
      const result = await startReleaseCompletionRun({
        ...ctx,
        userId,
        pullRequestNumber: prNumber,
        ...current,
        scope: RELEASE_COMPLETION_SCOPE_READY,
        now,
        autopilot: guard,
      });
      return result.ok ? { action: "start_fix" } : { action: "retry", detail: result.error };
    }
    case "decide_findings": {
      const loaded = await loadDecisionContext({
        ...ctx,
        pullRequestNumber: prNumber,
        expectedBase: current.baseSha,
        expectedHead: current.headSha,
        userId,
      });
      if (!loaded.ok) return { action: "retry", detail: "release_pr_changed" };
      const section = loaded.ctx.section;
      const rowsWith = async (retry: boolean) => {
        const recommendations = await generateRecommendationsForTarget({ repoFullName: row.repositoryFullName, prNumber, current, retry });
        return buildBulkDecisionRows({
          findings: section.findings,
          suggestions: section.suggestions,
          decisions: section.decisions ?? null,
          recommendations: recommendations.byFinding,
        });
      };
      let table = await rowsWith(false);
      if (table.some((item) => item.fallback !== null)) table = await rowsWith(true);
      // 推奨の無い指摘は、安全側の判定を勝手に入れず人へ渡す
      const missing = table.filter((item) => item.fallback !== null).length;
      if (missing > 0) return stop("recommendations_unavailable", true, `${missing}件`);
      for (const item of table) {
        const input = toBulkDecisionItem(item, item.decision);
        if (!input) continue;
        // 人の判断ではないので、出どころを残す（画面は「自動で確定」と出す）
        const saved = await applyReleaseReviewDecision(loaded.ctx, { ...input, reasonSourceOverride: "autopilot" }, { autopilot: guard });
        if (!saved.ok) return { action: "retry", detail: `${item.findingId}: ${String(saved.body.error ?? saved.status)}` };
      }
      return { action: "decided", detail: `${table.length}件` };
    }
  }
}

/** 止めた理由を残す。以後この候補は自動で進めない。二重の停止は最初の1回だけが知らせる */
async function stopAutopilot(
  row: Pick<Row, "id" | "repositoryFullName">,
  ctx: Context,
  prNumber: number | null,
  reason: AutopilotStopReason,
  notify: boolean,
  detail: string | undefined,
  now: Date,
  /** 判断した時点の実行に限る（利用者の停止は`markAutopilotStoppedByUser`） */
  guard?: AutopilotGuard,
  /** 停止した時点の対象。自動の再開（#5784）はこれと同じ対象だけ */
  target?: { headSha: string; baseSha: string },
): Promise<boolean> {
  const message = detail ? `${AUTOPILOT_STOP_LABEL[reason]}（${detail}）` : AUTOPILOT_STOP_LABEL[reason];
  const updated = await db.releaseCandidate.updateMany({
    where: { id: row.id, autoPublishUserId: { not: null }, autoPublishStoppedAt: null, ...(guard ? autopilotGuardWhere(guard) : {}) },
    data: {
      autoPublishStoppedAt: now,
      autoPublishStopCode: reason,
      autoPublishStopReason: message.slice(0, 2000),
      autoPublishStoppedHeadSha: target?.headSha ?? null,
      autoPublishStoppedBaseSha: target?.baseSha ?? null,
    },
  });
  if (updated.count !== 1) return false;
  if (!notify || prNumber === null) return true;
  await createComment(ctx.owner, ctx.repo, prNumber, ctx.token, {
    body: [`本番公開の自動実行を止めました。${message}`, "", "このPRの画面から状況を確かめて、続きを操作してください。", "", MARKER, "<!-- issue-deck-agent:guide -->"].join("\n"),
  }).catch((error: unknown) => console.error("[release-autopilot] コメントに失敗しました", row.id, error));
  await sendReleaseCompletionStopPush(
    { repositoryFullName: row.repositoryFullName, pullRequestNumber: prNumber, publish: true, reason: message },
    now,
  );
  return true;
}

/** 実行先の問題で止まった候補が合格していれば再開する（#5784）。期限の起点と指示者は変えない */
async function tryAutoResume(row: StoppedRow, now: Date): Promise<{ action: string; detail?: string } | null> {
  // 期限を過ぎた候補は再開しないので、GitHubも読まない
  if (now.getTime() - (row.autoPublishStartedAt ?? row.createdAt).getTime() >= AUTOPILOT_TTL_MS) return null;
  const observed = await observe(row);
  if (!observed) return null;
  const { ctx, view, prNumber, current, startedAt, candidateRun, approval, verification, labels } = observed;
  const resumable = decideAutoResume({
    now,
    startedAt,
    phase: view.phase,
    stopCode: "integration_environment",
    stoppedTarget:
      row.autoPublishStoppedHeadSha && row.autoPublishStoppedBaseSha
        ? { headSha: row.autoPublishStoppedHeadSha, baseSha: row.autoPublishStoppedBaseSha }
        : null,
    current,
    mainSha: await fetchMainHeadSha(ctx.owner, ctx.repo, ctx.token),
    hasPendingRevision: view.revisions.some((revision) => revision.status === "requested"),
    candidateRunStatus: candidateRun?.status ?? null,
    approvalStatus: approval?.status ?? null,
    verification,
    labels,
  });
  if (!resumable) return null;
  // 読んだ後の利用者の停止・手動の再開は、停止時刻と理由の条件で弾く
  const resumed = await db.releaseCandidate.updateMany({
    where: { id: row.id, activeKey: { not: null }, autoPublishStoppedAt: row.autoPublishStoppedAt, autoPublishStopCode: "integration_environment" },
    data: {
      autoPublishResumedAt: now,
      autoPublishStoppedAt: null,
      autoPublishStopCode: null,
      autoPublishStopReason: null,
      autoPublishStoppedHeadSha: null,
      autoPublishStoppedBaseSha: null,
    },
  });
  if (resumed.count !== 1) return null;
  if (view.phase !== "review") {
    const active = await db.releasePublishApproval.findUnique({ where: { activeKey: row.id }, select: { id: true } });
    const ensured = active ? await ensurePublishApprovalRun(ctx, active.id, now) : null;
    if (!ensured?.ok) {
      await stopAutopilot(row, ctx, prNumber, "approval_failed", true, ensured?.message, now);
      return { action: "stop:approval_failed" };
    }
  }
  await createComment(ctx.owner, ctx.repo, prNumber, ctx.token, {
    body: ["統合検証が合格したため、本番公開の自動実行を再開しました。", "", MARKER, "<!-- issue-deck-agent:guide -->"].join("\n"),
  }).catch((error: unknown) => console.error("[release-autopilot] コメントに失敗しました", row.id, error));
  return { action: "resumed" };
}

export type StopAutopilotResult = { ok: true } | { ok: false; error: "not_found" | "already_publishing" };

/**
 * 画面の「自動公開を止める」。**先に全自動を外してから**、出していた公開承認と進行中の系列を止める。
 * 実行中の巡回は副作用の確定を同じ候補行で競合させる（`release-autopilot-guard`）ので、停止を記録した後は
 * 承認・系列・判断を作れず、先に確定したものはここで読めて取り消せる。本番マージを確保した後は取り消せない
 */
export async function stopReleaseAutopilotByUser(input: Context & { userId: string; candidateId: string; now?: Date }): Promise<StopAutopilotResult> {
  const now = input.now ?? new Date();
  const repositoryFullName = `${input.owner}/${input.repo}`;
  const row = await db.releaseCandidate.findFirst({
    where: { id: input.candidateId, repositoryFullName },
    select: { id: true, repositoryFullName: true, revisions: { select: { prNumber: true } } },
  });
  if (!row) return { ok: false, error: "not_found" };
  // すでに止まっていた候補も利用者の停止にして、自動で再開しない（#5784）
  await markAutopilotStoppedByUser(repositoryFullName, row.id, now);
  const revoked = await revokePublishApproval({ repositoryFullName, candidateId: row.id, userId: input.userId, now });
  if (!revoked.ok && revoked.error === "already_publishing") return { ok: false, error: "already_publishing" };
  const run = await db.releaseCompletionRun.findUnique({ where: { activeKey: repositoryFullName }, select: { id: true, candidatePrNumber: true } });
  if (run && row.revisions.some((revision) => revision.prNumber === run.candidatePrNumber)) {
    await stopReleaseCompletionRun({ repositoryFullName, runId: run.id, userId: input.userId, token: input.token, now });
  }
  return { ok: true };
}

export type ResumeAutopilotResult = { ok: true } | { ok: false; error: "not_found" | "not_resumable"; message?: string };

/**
 * 停止した全自動の再開。**押した人を公開の指示者として記録し直し**、期限と見る系列・承認の起点を今にする。
 * mainマージ前の候補だけが対象で、公開準備より後は有効な公開承認が残っているときに系列を作り直す
 */
export async function resumeReleaseAutopilot(input: Context & { userId: string; candidateId: string; now?: Date }): Promise<ResumeAutopilotResult> {
  const now = input.now ?? new Date();
  const repositoryFullName = `${input.owner}/${input.repo}`;
  const row = await db.releaseCandidate.findFirst({
    where: { id: input.candidateId, repositoryFullName },
    select: {
      id: true,
      phase: true,
      autoPublishUserId: true,
      autoPublishStoppedAt: true,
      autoPublishStopCode: true,
      autoPublishStopReason: true,
      autoPublishStoppedBaseSha: true,
    },
  });
  if (!row || row.autoPublishUserId === null) return { ok: false, error: "not_found" };
  if (row.autoPublishStoppedAt === null) return { ok: true };
  if (!["review", "preparing", "awaiting_approval"].includes(row.phase)) return { ok: false, error: "not_resumable" };
  const changeBlock = await candidateChangeResumeBlock(input, row);
  if (changeBlock) return { ok: false, error: "not_resumable", message: changeBlock };
  const approval = await db.releasePublishApproval.findUnique({ where: { activeKey: row.id }, select: { id: true, status: true } });
  if (row.phase !== "review" && approval?.status !== "active") {
    return { ok: false, error: "not_resumable", message: "公開承認が残っていないため再開できません。改めて公開承認するか、候補を取り消して作り直してください" };
  }
  // 版を上げた後のCIで止まった候補は、失敗した検査を走り直させてから続ける（#5797）
  if (row.phase !== "review") {
    const rerun = await rerunFinalCi(input, row.id, now);
    if (!rerun.ok) return { ok: false, error: "not_resumable", message: rerun.message };
  }
  await db.releaseCandidate.updateMany({
    where: { id: row.id, autoPublishStoppedAt: { not: null } },
    data: {
      autoPublishUserId: input.userId,
      autoPublishStartedAt: now,
      autoPublishResumedAt: null,
      autoPublishStoppedAt: null,
      autoPublishStopCode: null,
      autoPublishStopReason: null,
      autoPublishStoppedHeadSha: null,
      autoPublishStoppedBaseSha: null,
    },
  });
  if (row.phase !== "review" && approval) {
    const ensured = await ensurePublishApprovalRun(input, approval.id, now);
    if (!ensured.ok) return { ok: false, error: "not_resumable", message: ensured.message };
  }
  lastAttemptAt.delete(row.id);
  return { ok: true };
}

/**
 * mainの前進・候補の更新で止まった候補を再開してよいか（#5866）。画面（`describeAutoPublishView`）と同じ照合で、
 * 候補が適用済みの最新revisionのままで、mainも止めた時点から進んでいないときだけ受け付ける。
 * 再開できなければ理由を返す
 */
async function candidateChangeResumeBlock(
  ctx: Context,
  row: { id: string; autoPublishStopCode: string | null; autoPublishStopReason: string | null; autoPublishStoppedBaseSha: string | null },
): Promise<string | null> {
  const code = effectiveAutopilotStopCode(row.autoPublishStopCode, row.autoPublishStopReason);
  if (code === "main_advanced") return MAIN_ADVANCED_RESUME_BLOCK;
  if (code !== "candidate_changed") return null;
  const view = (await loadRcOverview(ctx)).candidate;
  if (!view || view.id !== row.id) return CANDIDATE_UNREADABLE_RESUME_BLOCK;
  const pull = view.prNumber === null ? null : await fetchPullRequest(ctx.owner, ctx.repo, view.prNumber, ctx.token).catch(() => null);
  const state = classifyCandidateUpdate({
    revisions: view.revisions,
    currentRevision: view.currentRevision,
    pullRequest: pull?.base?.sha ? { number: pull.number, headSha: pull.head.sha, baseSha: pull.base.sha } : null,
    stoppedBaseSha: row.autoPublishStoppedBaseSha,
    mainSha: await fetchMainHeadSha(ctx.owner, ctx.repo, ctx.token).catch(() => null),
  });
  switch (state?.kind) {
    case "recorded":
      return null;
    case "importing":
      return CANDIDATE_IMPORTING_RESUME_BLOCK;
    case "main_advanced":
      return MAIN_ADVANCED_RESUME_BLOCK;
    case "unrecorded":
      return CANDIDATE_UNRECORDED_RESUME_BLOCK;
    default:
      return CANDIDATE_UNREADABLE_RESUME_BLOCK;
  }
}
