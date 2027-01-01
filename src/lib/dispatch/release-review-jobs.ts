import { readAgentId } from "@/lib/agents/registry";
import { CLAUDE_LOCAL_MODEL_DEFAULT, parseClaudeLocalModel, parseCodexLocalModel } from "@/lib/app-settings";
import type { ReviewDeepSeekModel } from "@/lib/review-deepseek";
import { resolveReviewDeepSeekModel } from "@/lib/review-deepseek-server";
import { Prisma, type DispatchJob } from "@prisma/client";

import { db } from "@/lib/db";
import { loadPublicationReviewModel, publicationReviewAssignee } from "@/lib/dispatch/publication-review-model";
import {
  DISPATCH_HOST_ONLINE_WINDOW_MS,
  isDispatchHostOnline,
  parseDispatchHostRepositories,
  dispatchJobAgentModel,
  hostSupportsAgent,
} from "@/lib/dispatch/dispatch-job";
import { sortDispatchHosts } from "@/lib/dispatch/host-label";
import { expireStaleDispatchJobs } from "@/lib/dispatch/jobs";
import { isCurrentReleaseReviewTarget } from "@/lib/dispatch/release-review-target";
import { notifyDispatchHostWake } from "@/lib/dispatch/wake-notify";
import {
  pickReleaseReviewTargetHost,
  readReleaseReviewTarget,
  type ReleaseReviewHostPick,
  type ReleaseReviewTargetSetting,
} from "@/lib/release-review-execution";
import {
  describeReleaseReviewAssignee,
  resolveReleaseReviewAssignee,
  type ReleaseReviewAssignee,
} from "@/lib/release-review-assignee";
import {
  decideReleaseReviewContinuation,
  readContinuation,
  readReviewAutoRerun,
  type ReviewAutoRerun,
  type ReviewContinuation,
} from "@/lib/release-review-continuation";
import { normalizeReleaseReviewDiagnostic } from "@/lib/release-review-diagnostic";
import { loadReleaseReviewContext } from "@/lib/release-review-context-load";
import {
  readAutoReevaluation,
  readOpsReevaluation,
  type ReviewAutoReevaluation,
  type ReviewOpsReevaluation,
} from "@/lib/release-review-reevaluation";
import { normalizeReleaseReview } from "@/lib/release-review-result";
import { readReuseSkipped } from "@/lib/release-review-reuse";
import {
  recordReleaseVerificationResult,
  type ReleaseVerificationTarget,
} from "@/lib/release-verification";

/**
 * リリースPRの全体AIレビュー（`RELEASE_REVIEW`・#4238）のDB操作。実行はサブPCのpollerが取りに来る。
 * 結果は`ReleaseVerification`（`kind=ai_review`）へ記録する。**ジョブ側の`SUCCEEDED`は「レビューを
 * 完走した」だけで、合否は記録が持つ**（統合検証の`release-verify-jobs.ts`と同じ）。
 */

export function buildReleaseReviewActiveKey(target: ReleaseVerificationTarget): string {
  return `release_review:${target.repoFullName}#${target.prNumber}@${target.baseSha}:${target.headSha}`;
}

export type RequestReleaseReviewResult =
  | { ok: true; outcome: "queued" | "already_queued"; job: DispatchJob; assignee: ReleaseReviewAssignee }
  | { ok: false; rejection: "no_host"; message: string };

/** 積み方の指定。自動再評価（#4664）と統合検証の完了後の開始（#4763）が使い、画面の再実行は従来どおり */
export type ReleaseReviewRequestOptions = {
  /**
   * このホストにだけ積む。統合検証の証跡はそれを実行したホストのローカルファイルなので、自動再評価は
   * 検証したホストへ向ける（別ホストでは証跡を読めず、未確認のまま戻るだけになる）。不適格なら積まない
   */
  requiredHost?: string;
  /**
   * 適格ならこのホストを優先する（#4763）。統合検証の完了後に開始する全体レビューは、証跡のある統合検証の実行ホストへ向ける。
   * 不適格なら表示順の先頭（DeskMini優先。`sortDispatchHosts`）へフォールバックする（`requiredHost`と違い、積むこと自体はやめない）
   */
  preferredHost?: string | null;
  /** 積めるホストが無いとき`ai_review`へ失敗を記録するか（既定true）。自動経路は有効な結果を上書きしないためfalse */
  recordNoHost?: boolean;
  /**
   * 同じPRの別SHAの待機中ジョブを取り消すか（既定true）。残りバッチの続き（#5702）は対象が替わっていないので
   * 取り消すものが無く、false（#5706）。現候補の確認と投入の間に新しい対象が積まれても、巻き込んで取り消さない
   */
  cancelSuperseded?: boolean;
  /**
   * 現在の設定ではなく、この担当・モデルで積む。残りバッチの続き（#5702）が、始めたジョブのものを引き継ぐ
   * （#5762。1回のレビューの途中で設定を変えても、モデルを混ぜない・最初からやり直しにしない）
   */
  assignee?: ReleaseReviewAssignee;
};

export async function pickReleaseReviewHost(
  repositoryFullName: string,
  assignee: ReleaseReviewAssignee,
  now: Date,
  requiredHost: string | undefined,
  preferredHost: string | null | undefined,
  target: Pick<ReleaseReviewTargetSetting, "host" | "hostFallback">,
): Promise<ReleaseReviewHostPick> {
  const hosts = await db.dispatchHost.findMany({
    where: { lastSeenAt: { gte: new Date(now.getTime() - DISPATCH_HOST_ONLINE_WINDOW_MS) } },
    orderBy: { name: "asc" },
  });
  const capable = sortDispatchHosts(hosts).filter(
    (host) =>
      isDispatchHostOnline(host.lastSeenAt, now) &&
      host.releaseReviewCapable === true &&
      hostSupportsAgent(host, assignee.agent) &&
      // DeepSeekの回の戻し先がCodexなら、Codexを実行できるホストに限る（#6305）
      (!assignee.codexModel || hostSupportsAgent(host, "codex")) &&
      parseDispatchHostRepositories(host.repositories).includes(repositoryFullName),
  );
  if (requiredHost !== undefined) {
    return capable.some((host) => host.name === requiredHost) ? { host: requiredHost } : { host: null, reason: "" };
  }
  // 統合検証の実行ホスト（preferredHost）→設定の実行ホスト（#5721）→表示順の先頭
  return pickReleaseReviewTargetHost({ eligibleHosts: capable.map((host) => host.name), setting: target, preferredHost });
}

/**
 * 失敗した全体レビューを同じ対象でやり直す（#4300）。**積めたとき（`already_queued`を除く）だけ**、
 * 同対象の`ai_review`を`waiting`へ戻して旧実行の診断・指摘を消す。残すと、再実行中も旧実行の
 * 失敗原因が現在の結果として出続ける。重複防止は`requestReleaseReviewJob`の`activeKey`に従う
 * （実行中・待機中のジョブがあれば何もしない）。
 */
export async function rerunReleaseReviewJob(
  target: ReleaseVerificationTarget,
  now: Date = new Date(),
  /**
   * 自動再評価（統合検証の完了#4664・pollerの更新#5111）のとき、その印と積み方。印は結果の記録にも引き継ぎ、
   * 同じ証跡・同じホストの事実で繰り返さない
   */
  options: ReleaseReviewRequestOptions & {
    autoReevaluation?: ReviewAutoReevaluation;
    opsReevaluation?: ReviewOpsReevaluation;
    /** 実行障害の自動再実行（#5311）。完了系列の巡回が積み、同じ対象で2回目を積まないための印（#5707） */
    autoRerun?: ReviewAutoRerun;
  } = {},
): Promise<RequestReleaseReviewResult> {
  const before = await db.releaseVerification.findFirst({
    where: { ...target, kind: "ai_review" },
    select: { state: true, summary: true, unverifiedScope: true, updatedAt: true, findings: true },
  });
  const result = await requestReleaseReviewJob(target, now, options);
  if (result.ok && result.outcome === "queued") {
    // 旧結果は新テーブルを作らず、既存の`findings`JSONへ直前1件だけ残す（#4632）。履歴と現在の結果は`previousRun`の有無で分かれる
    const previousRun =
      before && before.state !== "waiting" && before.state !== "not_run"
        ? buildPreviousRun({ state: before.state, at: before.updatedAt, unverifiedScope: before.unverifiedScope, summary: before.summary })
        : null;
    // 自動の再評価は、もう一方の契機の印を残す（消すと、その契機で同じ事実のまま積み直してしまう）。
    // 人の再実行は従来どおり印を持ち越さない
    const automatic =
      options.autoReevaluation !== undefined ||
      options.opsReevaluation !== undefined ||
      options.autoRerun !== undefined;
    const autoReevaluation =
      options.autoReevaluation ?? (automatic ? readAutoReevaluation(before?.findings) : null);
    const opsReevaluation = options.opsReevaluation ?? (automatic ? readOpsReevaluation(before?.findings) : null);
    const continuation = automatic ? readContinuation(before?.findings) : null;
    const autoRerun = options.autoRerun ?? (automatic ? readReviewAutoRerun(before?.findings) : null);
    await db.releaseVerification.updateMany({
      where: { ...target, kind: "ai_review" },
      data: {
        state: "waiting",
        findings:
          previousRun || autoReevaluation || opsReevaluation || continuation || autoRerun
            ? {
                ...(previousRun ? { previousRun } : {}),
                ...(autoReevaluation ? { autoReevaluation } : {}),
                ...(opsReevaluation ? { opsReevaluation } : {}),
                ...(continuation ? { continuation } : {}),
                ...(autoRerun ? { autoRerun } : {}),
              }
            : Prisma.DbNull,
        message: null,
        summary: null,
        unverifiedScope: null,
      },
    });
  }
  return result;
}

/** 再実行で退避する直前の結果（`findings.previousRun`・#4632）。長い文は切って持つ */
function buildPreviousRun(run: { state: string; at: Date; unverifiedScope: string | null | undefined; summary: string | null | undefined }) {
  return {
    state: run.state,
    at: run.at.toISOString(),
    unverifiedScope: run.unverifiedScope?.slice(0, 1000) ?? null,
    summary: run.summary?.slice(0, 600) ?? null,
  };
}

/**
 * DeepSeekで実行する回は担当をClaude Codeへ固定する。担当がCodexなら`codexModel`を残し、実行側が
 * DeepSeekへ回せない回はそのCodexで確認する（#6305）
 */
export function withDeepSeekReviewer(
  assignee: ReleaseReviewAssignee,
  deepSeekModel: ReviewDeepSeekModel | null,
): ReleaseReviewAssignee {
  if (!deepSeekModel || assignee.agent === "claude") return assignee;
  return { ...assignee, agent: "claude", claudeModel: CLAUDE_LOCAL_MODEL_DEFAULT };
}

/**
 * 全体レビューを積む（冪等）。同じ対象（PR・base・head）に未完了のジョブがあればそれを返し、
 * 新しい対象が積まれたら同じPRの古い待機中ジョブは取り消す（`cancelSuperseded: false`を除く）。**積めない理由は`ai_review`の
 * 失敗として記録する**（未実施のまま黙らせず、画面に理由を出す）。
 */
export async function requestReleaseReviewJob(
  target: ReleaseVerificationTarget,
  now: Date = new Date(),
  options: ReleaseReviewRequestOptions = {},
): Promise<RequestReleaseReviewResult> {
  const setting = await db.appSetting.findUnique({
    where: { id: 1 },
    select: {
      appAiModelReasoning: true,
      aiExecutionProvider: true,
      releaseReviewAgent: true,
      releaseReviewClaudeModel: true,
      releaseReviewCodexModel: true,
      releaseReviewHost: true,
      releaseReviewHostFallback: true,
    },
  });
  // 公開リポジトリの全体レビューをDeepSeekで実行する設定（#6290）。DeepSeekはClaude Code CLIの接続先を替えて
  // 動かすので担当はClaude Codeへ固定し、戻し先（連携資料に非公開の内容が入る回に使う担当）として、担当がCodexなら
  // `codexModel`、Claude Codeなら`claudeModel`を残す
  // 公開の確認で担当を選んだ公開（#6788）は、設定とDeepSeekの指定より優先する
  const chosen = await loadPublicationReviewModel(target.repoFullName, target.prNumber);
  const deepSeekModel = chosen ? null : await resolveReviewDeepSeekModel("release_review", target.repoFullName);
  const assignee = withDeepSeekReviewer(
    options.assignee ?? (chosen ? publicationReviewAssignee(chosen, setting) : resolveReleaseReviewAssignee(setting)),
    deepSeekModel,
  );

  await expireStaleDispatchJobs(now);
  const activeKey = buildReleaseReviewActiveKey(target);
  const existing = await db.dispatchJob.findFirst({ where: { activeKey } });
  if (existing) return { ok: true, outcome: "already_queued", job: existing, assignee };

  const picked = await pickReleaseReviewHost(
    target.repoFullName,
    assignee,
    now,
    options.requiredHost,
    options.preferredHost,
    readReleaseReviewTarget(setting),
  );
  const hostName = picked.host;
  if (hostName === null) {
    if (options.recordNoHost === false) {
      return { ok: false, rejection: "no_host", message: "全体レビューを積めるホストがないため見送りました" };
    }
    const message = picked.reason
      ? `${target.repoFullName}の全体レビュー（${describeReleaseReviewAssignee(assignee)}）: ${picked.reason}`
      : `${target.repoFullName}の全体レビュー（${describeReleaseReviewAssignee(assignee)}）を実行できるホストがありません（オフライン・常駐プログラムが未対応・リポジトリ未登録・Codex未対応のいずれか）。`;
    await recordReleaseVerificationResult(target, {
      kind: "ai_review",
      state: "failed",
      message,
      findings: {
        diagnostic: normalizeReleaseReviewDiagnostic({ stage: "prepare", cause: "no_host" }, target),
      },
    });
    return { ok: false, rejection: "no_host", message };
  }

  if (options.cancelSuperseded !== false) {
    await db.dispatchJob.updateMany({
      where: {
        kind: "RELEASE_REVIEW",
        repositoryFullName: target.repoFullName,
        prNumber: target.prNumber,
        status: "QUEUED",
        OR: [{ headSha: { not: target.headSha } }, { baseSha: { not: target.baseSha } }],
      },
      data: {
        status: "CANCELED",
        activeKey: null,
        finishedAt: now,
        message: `新しい対象（${target.headSha.slice(0, 7)}）が積まれたため取り消しました。`,
      },
    });
  }

  try {
    const job = await db.dispatchJob.create({
      data: {
        repositoryFullName: target.repoFullName,
        // 必須列。PR番号を埋め草として入れる（`PR_REVIEW`・`RELEASE_VERIFY`と同じ）
        issueNumber: target.prNumber,
        targetHost: hostName,
        kind: "RELEASE_REVIEW",
        agent: assignee.agent,
        claudeModel: assignee.claudeModel,
        codexModel: assignee.codexModel,
        deepSeekModel,
        status: "QUEUED",
        activeKey,
        prNumber: target.prNumber,
        baseSha: target.baseSha,
        headSha: target.headSha,
      },
    });
    notifyDispatchHostWake(job.targetHost);
    return { ok: true, outcome: "queued", job, assignee };
  } catch {
    const raced = await db.dispatchJob.findFirst({ where: { activeKey } });
    if (raced) return { ok: true, outcome: "already_queued", job: raced, assignee };
    throw new Error("全体レビューのジョブを積めませんでした");
  }
}

/**
 * 再実行で退避した直前の結果（`findings.previousRun`）と自動再評価の印（`autoReevaluation`・#4664）。
 * 新しい結果を記録するときに引き継ぐ。前者は完了後も履歴として読むため、後者は同じ証跡で再評価を繰り返さないため（#4632）
 */
async function loadCarriedFindings(target: ReleaseVerificationTarget): Promise<Record<string, unknown>> {
  const row = await db.releaseVerification
    .findFirst({ where: { ...target, kind: "ai_review" }, select: { findings: true } })
    .catch(() => null);
  const findings = row?.findings;
  if (typeof findings !== "object" || findings === null || Array.isArray(findings)) return {};
  const previous = (findings as Record<string, unknown>).previousRun;
  const marker = readAutoReevaluation(findings);
  const opsMarker = readOpsReevaluation(findings);
  const continuation = readContinuation(findings);
  const autoRerun = readReviewAutoRerun(findings);
  // 別PRの結果を引き継がなかった理由（#5956）。なぜAIを呼んだのかを結果の記録から読めるよう持ち越す
  const reuseSkipped = readReuseSkipped(findings);
  return {
    ...(typeof previous === "object" && previous !== null && !Array.isArray(previous) ? { previousRun: previous } : {}),
    ...(reuseSkipped ? { reuseSkipped } : {}),
    ...(marker ? { autoReevaluation: marker } : {}),
    ...(opsMarker ? { opsReevaluation: opsMarker } : {}),
    ...(continuation ? { continuation } : {}),
    ...(autoRerun ? { autoRerun } : {}),
  };
}

/**
 * 結果を出したホストと、その時点の起動時コミット（#5111）。報告してきたpollerがそのジョブを実行したので、
 * いまのホストの申告がそのまま実行時の事実になる。読めなければ記録しない（旧結果と同じ「事実不明」）
 */
async function loadReportingHostFacts(job: {
  claimedByHost?: string | null;
  targetHost?: string | null;
}): Promise<{ hostFacts: { host: string; startedCommit: string | null } } | Record<string, never>> {
  const host = job.claimedByHost ?? job.targetHost ?? null;
  if (!host) return {};
  const row = await db.dispatchHost
    .findUnique({ where: { name: host }, select: { checkoutStartedCommit: true } })
    .catch(() => null);
  if (!row) return {};
  return { hostFacts: { host, startedCommit: row.checkoutStartedCommit ?? null } };
}

/**
 * 全体レビューの終了報告を`ReleaseVerification`へ反映する。**記録先はジョブ自身の対象（PR・base・head）で、
 * 報告の本文からは決めない。** 完走しても結果が無い・形が不正なときは`failed`にし、「結果の無い成功」で
 * ゲートを通さない。結果には対象SHA・担当AI・指摘・影響PR/ファイルを残す。
 */
export async function applyReleaseReviewReport(
  job: {
    repositoryFullName: string;
    prNumber?: number | null;
    baseSha?: string | null;
    headSha?: string | null;
    agent?: string | null;
    claudeModel?: string | null;
    codexModel?: string | null;
    deepSeekModel?: string | null;
    claimedByHost?: string | null;
    targetHost?: string | null;
  },
  status: "succeeded" | "failed" | "skipped",
  message: string | null,
  body: unknown,
): Promise<boolean> {
  if (job.prNumber == null || !job.baseSha || !job.headSha) return false;
  const target: ReleaseVerificationTarget = {
    repoFullName: job.repositoryFullName,
    prNumber: job.prNumber,
    baseSha: job.baseSha,
    headSha: job.headSha,
  };
  if (status === "skipped") {
    await releaseStrandedWaitingReview(target, message);
    return false;
  }
  const jobAgent = readAgentId(job.agent);
  // DeepSeekの回を実行側がCodexへ戻したときは、実際に確認した担当を記録する（#6305）。モデルはジョブの値を使う
  const executedByFallbackCodex =
    !!job.deepSeekModel && !!job.codexModel && (body as { executedAgent?: unknown } | null)?.executedAgent === "codex";
  const agent = executedByFallbackCodex
    ? `codex:${job.codexModel}`
    : `${jobAgent}:${dispatchJobAgentModel({ ...job, agent: jobAgent }) ?? ""}`;
  // 再レビューへ引き継げるかは、ランナーの申告ではなくサーバーが記録から取り直した文脈で決める（#4559）。
  // 文脈を読めないときは履歴不明として全体確認の扱いにする（引き継ぎを認めない側へ倒す）
  const context = status === "succeeded" ? await loadReleaseReviewContext(target).catch(() => null) : null;
  const normalized = status === "succeeded" ? normalizeReleaseReview(body, context) : null;
  const keepPrevious = await loadCarriedFindings(target);
  if (normalized) {
    const raw = (body ?? {}) as Record<string, unknown>;
    const hostFacts = await loadReportingHostFacts(job);
    // 続きの印は、残りがある間だけ持つ（完走した結果に古い残り数を残すと、後の自動再評価の続きを誤って止める）
    const { continuation: previousContinuation, ...carried } = keepPrevious as Record<string, unknown>;
    const carriedFindings = (normalized.detail.coverage?.pendingBatches ?? 0) > 0 ? keepPrevious : carried;
    // 残りバッチの続きを積めたら、部分結果は確定結果として記録せず`waiting`のまま続ける（#5707）
    const continued = await continueReleaseReviewSafely(
      target,
      job,
      await continuationAssignee(job),
      normalized.detail.coverage,
      readContinuation({ continuation: previousContinuation }),
      {
        state: normalized.state,
        summary: normalized.summary,
        // この部分結果が残るのは続きを積めたときだけなので、自動で続く案内にする（#5705）
        unverifiedScope: normalizeReleaseReview(body, context, { pendingContinues: true })?.unverifiedScope ?? null,
        carried,
      },
    );
    if (continued !== null) return continued;
    return recordReleaseVerificationResult(target, {
      kind: "ai_review",
      state: normalized.state,
      agent,
      summary: normalized.summary,
      findings: {
        ...normalized.detail,
        targetBaseSha: target.baseSha,
        targetHeadSha: target.headSha,
        ...carriedFindings,
        ...hostFacts,
      },
      unverifiedScope: normalized.unverifiedScope,
      message: typeof raw.message === "string" ? raw.message.slice(0, 5000) : message,
    });
  }
  // 実行失敗の診断（#4300）。コードへの指摘ではないので`findings`の指摘配列には入れず、
  // 対象SHA付きの`diagnostic`として持つ。報告が無い（古い実行側）ときは持たず、画面は原因未特定として出す
  const diagnostic = normalizeReleaseReviewDiagnostic(
    (body as { diagnostic?: unknown } | null)?.diagnostic,
    target,
  );
  return recordReleaseVerificationResult(target, {
    kind: "ai_review",
    state: "failed",
    agent,
    findings:
      diagnostic || Object.keys(keepPrevious).length > 0
        ? { ...(diagnostic ? { diagnostic } : {}), ...keepPrevious }
        : Prisma.DbNull,
    summary: null,
    message:
      status === "failed"
        ? (message ?? "全体レビューが失敗しました")
        : "全体レビューは終了しましたが、結果が報告されませんでした",
  });
}

/**
 * 続きを積むときの担当・モデル。報告してきたジョブのものをそのまま使う（#5762）。ジョブから読めないときは
 * `undefined`（現在の設定で積む。ランナーが担当・モデルの違いを検出して最初から確認する）
 */
async function continuationAssignee(job: {
  agent?: string | null;
  claudeModel?: string | null;
  codexModel?: string | null;
  deepSeekModel?: string | null;
}): Promise<ReleaseReviewAssignee | undefined> {
  // DeepSeekの回で戻し先がCodexのジョブは、Codexの担当として積み直す（DeepSeekの指定は積むときに重ね直す・#6305）
  const agent = job.deepSeekModel && job.codexModel ? "codex" : readAgentId(job.agent);
  const claudeModel = agent === "claude" ? parseClaudeLocalModel(job.claudeModel) : null;
  const codexModel = agent === "codex" ? parseCodexLocalModel(job.codexModel) : null;
  if (!claudeModel && !codexModel) return undefined;
  const setting = await db.appSetting.findUnique({
    where: { id: 1 },
    select: { appAiModelReasoning: true, aiExecutionProvider: true },
  });
  return { agent, appModel: resolveReleaseReviewAssignee(setting).appModel, claudeModel, codexModel };
}

/**
 * 実行予算で残ったバッチの続きを、報告したホストへ自動で積む（#5702）。判定は`decideReleaseReviewContinuation`。
 * 保存済みのバッチはそのホストにしか無いので`requiredHost`で限定し、積めなければ（オフライン等）`null`を返して
 * 呼び出し側が部分結果をそのまま記録する（従来どおり人の再実行で続きから確認できる）。失敗しても報告の処理は止めない。
 * 積めたら`true`（記録は`waiting`のまま。部分結果は`previousRun`へ退避する）。
 *
 * **対象が現在の候補でなければ積まない**（#5706）。旧headのレビュー中に候補が更新されると、旧headの部分結果が
 * 新headの待機中に届く。そこで旧headの続きを積むと、新headのジョブを取り消してしまう
 */
async function continueReleaseReviewSafely(
  target: ReleaseVerificationTarget,
  job: { claimedByHost?: string | null; targetHost?: string | null },
  assignee: ReleaseReviewAssignee | undefined,
  coverage: { pendingBatches: number; rerunBatches?: number } | null,
  previous: ReviewContinuation | null,
  partial: { state: string; summary: string | null; unverifiedScope: string | null; carried: Record<string, unknown> },
  now: Date = new Date(),
): Promise<boolean | null> {
  const decision = decideReleaseReviewContinuation({
    coverage,
    previous,
    host: job.claimedByHost ?? job.targetHost ?? null,
    now,
  });
  if (!decision.continue) return null;
  try {
    if (!(await isCurrentReleaseReviewTarget(target))) return null;
    const row = await db.releaseVerification.findFirst({
      where: { ...target, kind: "ai_review" },
      select: { updatedAt: true },
    });
    if (!row?.updatedAt) return null;
    const result = await requestReleaseReviewJob(target, now, {
      requiredHost: decision.marker.host,
      recordNoHost: false,
      cancelSuperseded: false,
      assignee,
    });
    if (!result.ok) return null;
    // 同じ対象の未完了ジョブが既にある（その実行が結果を報告する）。記録は`waiting`のまま触らない
    if (result.outcome === "already_queued") return true;
    // **部分結果を確定結果として記録しない**（#5707）。以前は部分結果を`needs_check`等で記録してから`waiting`へ
    // 戻しており、その隙間で完了系列の巡回が部分結果を確定結果として読めた。記録はこの続きを積んだ実行から
    // `waiting`のままで、部分結果は再実行と同じく`previousRun`へ退避する。
    // 続きのジョブが先に報告して記録が更新されていれば（`updatedAt`が変わった）上書きしない
    const { previousRun: _olderRun, ...markers } = partial.carried;
    await db.releaseVerification.updateMany({
      where: { ...target, kind: "ai_review", updatedAt: row.updatedAt },
      data: {
        state: "waiting",
        findings: {
          previousRun: buildPreviousRun({ state: partial.state, at: now, unverifiedScope: partial.unverifiedScope, summary: partial.summary }),
          ...markers,
          continuation: decision.marker,
        },
        message: null,
        summary: null,
        unverifiedScope: null,
      },
    });
    return true;
  } catch (error) {
    console.error("[release-review] 全体レビューの続きを積めませんでした:", error);
    return null;
  }
}

/**
 * 見送られた全体レビュー（pollerの`skipped`）で、記録が`waiting`のまま取り残されないようにする（#5707）。
 *
 * pollerは同じ対象のtmuxセッションが残っていると起動を見送る（終了処理中の前回の実行と作業ディレクトリが衝突するため）。
 * 見送られたジョブは何も報告しないので、以前は記録が`waiting`のまま残り、完了系列も画面も待ち続けた。
 * **同じ対象の未完了ジョブが無いときだけ**（別のジョブが結果を報告する場合は触らない）、実行障害として`failed`で
 * 記録する。指摘0件の失敗なので、完了系列は1回だけ自動で再実行でき（#5311）、画面からも再実行できる
 */
async function releaseStrandedWaitingReview(target: ReleaseVerificationTarget, message: string | null): Promise<void> {
  try {
    const row = await db.releaseVerification.findFirst({
      where: { ...target, kind: "ai_review" },
      select: { state: true, updatedAt: true },
    });
    if (row?.state !== "waiting") return;
    const active = await db.dispatchJob.findFirst({ where: { activeKey: buildReleaseReviewActiveKey(target) } });
    if (active) return;
    const carried = await loadCarriedFindings(target);
    const diagnostic = normalizeReleaseReviewDiagnostic({ stage: "prepare", cause: "unknown", excerpt: message ?? "" }, target);
    await db.releaseVerification.updateMany({
      where: { ...target, kind: "ai_review", state: "waiting", updatedAt: row.updatedAt },
      data: {
        state: "failed",
        findings: { ...(diagnostic ? { diagnostic } : {}), ...carried },
        summary: null,
        message: `全体レビューを起動できませんでした（${message ?? "DeskMiniが起動を見送りました"}）。再実行すると、保存済みのバッチから続けて確認します。`,
      },
    });
  } catch (error) {
    console.error("[release-review] 見送られた全体レビューの記録を更新できませんでした:", error);
  }
}
