/**
 * 本番公開の全自動カードの「今の工程の内訳」（#5759）。画面が既に読んでいる記録（候補・公開準備・検証）
 * だけから作る。**進捗率・残り時間は作らない**（数が分かるものの件数と経過時間だけを出す）。
 * mainマージ後（本番反映・稼働確認。#5765）は稼働確認の記録を出し、止まっていても内訳は残す。
 */
import { FINAL_CI_STOP_LABEL, type FinalCiFailure } from "@/lib/release-final-ci";
import type { RcCiCheck, RcFinalizationOverview } from "@/lib/release-finalize-run";
import { formatTimeOfDay } from "@/lib/format-date-time";
import { PRODUCTION_STOP_TEXT, type ProductionStopReason } from "@/lib/release-production-stop";
import type { ReleaseVerificationSection, ReleaseVerificationSummary } from "@/lib/release-verification-summary";
import { formatReleaseElapsed, viewReleaseProgress } from "@/lib/release-verification-progress";

/** `stalled`は報告が途絶えた状態。画面は回転を止める */
export type AutoPublishDetailState = "done" | "running" | "waiting" | "stalled" | "warn" | "failed";

export type AutoPublishDetail = {
  label: string;
  state: AutoPublishDetailState;
  value: string;
  note?: string | null;
  href?: string | null;
  children?: AutoPublishDetail[];
};

export type AutoPublishRevision = { status: string; createdAt: string; runUrl: string | null };

export type AutoPublishDetailInput = {
  phase: string;
  /** 全自動が動いているか。falseの停止中は「全体レビュー」などの結果だけを出す */
  running: boolean;
  importing: boolean;
  revisions?: AutoPublishRevision[];
  candidateCreatedAt?: string | null;
  verification: ReleaseVerificationSummary | null;
  /** 未取得（読み込み中）はnull・省略 */
  finalization?: RcFinalizationOverview | null;
  /** 稼働確認が止まった理由（#4712）。止まっていなければnull */
  productionStopReason?: ProductionStopReason | null;
  nowMs?: number | null;
};

export type AutoPublishDetails = {
  details: AutoPublishDetail[];
  /** 内訳の元になる記録をまだ読めていない */
  loading: boolean;
  /** 工程の経過時間（「4分12秒」）。起点が分からなければnull */
  elapsed: string | null;
};

const NONE: AutoPublishDetails = { details: [], loading: false, elapsed: null };

function since(from: string | null | undefined, nowMs: number | null | undefined): string | null {
  if (!from || nowMs == null) return null;
  const start = new Date(from).getTime();
  return Number.isFinite(start) ? formatReleaseElapsed(Math.max(0, nowMs - start)) : null;
}

const STATE_OF_CHECK: Record<string, { state: AutoPublishDetailState; value: string }> = {
  passed: { state: "done", value: "合格" },
  not_applicable: { state: "done", value: "対象外" },
  running: { state: "running", value: "実行中" },
  waiting: { state: "waiting", value: "待機中" },
  not_run: { state: "waiting", value: "未実行" },
  invalidated: { state: "waiting", value: "再検証待ち" },
  failed: { state: "failed", value: "失敗" },
  needs_check: { state: "warn", value: "指摘あり" },
};

/** 実行中・順番待ちの検証に、現在の工程と経過時間を添える */
function withProgress(detail: AutoPublishDetail, section: ReleaseVerificationSection | null, nowMs: number | null | undefined): AutoPublishDetail {
  const progress = section?.progress;
  if (!progress || nowMs == null || (detail.state !== "running" && detail.state !== "waiting")) return detail;
  if (!["queued", "claimed", "running"].includes(progress.jobStatus)) return detail;
  const view = viewReleaseProgress(progress, nowMs);
  if (view.phase === "stalled") {
    const silent = view.sinceLastReportMs !== null ? `最後の報告から${formatReleaseElapsed(view.sinceLastReportMs)}` : null;
    return { ...detail, state: "stalled", value: "応答なし", note: [view.stepLabel, silent].filter(Boolean).join(" ・ ") || null };
  }
  const elapsed = view.elapsedMs !== null ? `経過 ${formatReleaseElapsed(view.elapsedMs)}` : null;
  return {
    ...detail,
    note: [view.phase === "running" ? view.stepLabel : view.waitingReason, elapsed].filter(Boolean).join(" ・ ") || null,
  };
}

function verificationRows(verification: ReleaseVerificationSummary, nowMs: number | null | undefined): AutoPublishDetail[] {
  const findings = verification.aiReview.findings.length;
  return (
    [
      ["統合検証", verification.integration],
      ["全体レビュー", verification.aiReview],
    ] as const
  ).map(([label, section]) => {
    const base = STATE_OF_CHECK[section.state] ?? STATE_OF_CHECK.waiting;
    const value = label === "全体レビュー" && section.state === "needs_check" && findings > 0 ? `指摘${findings}件` : base.value;
    return withProgress({ label, state: base.state, value }, section, nowMs);
  });
}

function ciJob(check: RcCiCheck, nowMs: number | null | undefined): AutoPublishDetail {
  const label = check.name;
  const href = check.htmlUrl;
  if (check.status === "completed") {
    const took =
      check.startedAt && check.completedAt
        ? formatReleaseElapsed(Math.max(0, new Date(check.completedAt).getTime() - new Date(check.startedAt).getTime()))
        : null;
    if (check.conclusion === "success") return { label, href, state: "done", value: took ?? "成功" };
    if (check.conclusion === "skipped" || check.conclusion === "neutral") return { label, href, state: "done", value: "対象外" };
    return { label, href, state: "failed", value: "失敗" };
  }
  if (check.status === "in_progress") {
    const elapsed = since(check.startedAt, nowMs);
    return { label, href, state: "running", value: elapsed ? `実行中 ${elapsed}` : "実行中" };
  }
  return { label, href, state: "waiting", value: "待機中" };
}

function ciRow(checks: NonNullable<RcFinalizationOverview["checks"]>, nowMs: number | null | undefined): AutoPublishDetail {
  const jobs = checks.ciChecks ?? [];
  const finished = jobs.filter((job) => job.status === "completed").length;
  const state: AutoPublishDetailState =
    checks.ciState === "success" ? "done" : checks.ciState === "failure" ? "failed" : checks.ciState === "pending" ? "running" : "waiting";
  const value =
    jobs.length > 0 ? `${finished}/${jobs.length} 完了` : state === "done" ? "成功" : state === "failed" ? "失敗" : state === "running" ? "実行中" : "確認中";
  return { label: "CIとビルド", state, value, children: jobs.map((job) => ciJob(job, nowMs)) };
}

/**
 * 最終検証。**版の確定（バンプ）が終わるまで、版を上げる前の検証結果は並べない。** 確定後は
 * `checks.reverify`（バンプ後の対象の状態）を正にし、工程名・経過時間は同じ対象のジョブからだけ足す
 */
function preparingDetails(input: AutoPublishDetailInput): AutoPublishDetails {
  const current = input.finalization?.current;
  if (!current) return { details: [], loading: true, elapsed: null };
  const elapsed = since(current.createdAt, input.nowMs);
  if (current.status !== "applied") {
    const requested = current.status === "requested";
    return {
      loading: false,
      elapsed,
      details: [
        { label: "版の確定", state: requested ? "running" : "failed", value: requested ? "実行中" : current.statusLabel, href: current.runUrl },
        { label: "CIとビルド", state: "waiting", value: "版の確定後に実行" },
        { label: "統合検証", state: "waiting", value: "版の確定後に実行" },
        { label: "全体レビュー", state: "waiting", value: "版の確定後に実行" },
      ],
    };
  }
  const version: AutoPublishDetail = { label: "版の確定", state: "done", value: current.version ? `v${current.version}` : "完了", href: current.runUrl };
  const checks = input.finalization?.checks;
  if (!checks) return { details: [version], loading: true, elapsed };
  const sameTarget = input.verification !== null && input.verification.target.headSha === current.finalHeadSha;
  const reverify = checks.reverify.map((item) => {
    if (item.kind === "ai_review" && checks.aiReviewWaived) return { label: item.label, state: "done" as const, value: "対象外（承知で進行）" };
    const base = STATE_OF_CHECK[item.state] ?? STATE_OF_CHECK.waiting;
    const section = sameTarget ? (item.kind === "integration" ? input.verification!.integration : input.verification!.aiReview) : null;
    return withProgress({ label: item.label, state: base.state, value: base.value }, section, input.nowMs);
  });
  return { loading: false, elapsed, details: [version, ciRow(checks, input.nowMs), ...reverify] };
}

function approvalDetails(input: AutoPublishDetailInput): AutoPublishDetails {
  if (!input.finalization) return { details: [], loading: true, elapsed: null };
  const approval = input.finalization.approval;
  const run = approval?.run;
  return {
    loading: false,
    elapsed: null,
    details: [
      {
        label: "mainへマージ",
        state: run?.waitStalled ? "stalled" : "running",
        value: approval?.progressLabel ?? "条件を確認中",
        note: run?.waitMessage ?? run?.note ?? null,
      },
    ],
  };
}

/** デプロイ（ソース配布では公開）の段階で止まる理由と、行に表示する値 */
const DEPLOY_STOP_VALUE: Partial<Record<ProductionStopReason, string>> = {
  deploy_failed: "失敗",
  deploy_cancelled: "取消",
  deploy_not_started: "未起動",
  source_unpublished: "公開未確認",
};

export const isDeployStop = (stop: ProductionStopReason | null | undefined): boolean => Boolean(stop && DEPLOY_STOP_VALUE[stop]);

type Production = NonNullable<RcFinalizationOverview["production"]>;

/**
 * 本番デプロイの行。記録は成否と実行ログだけで「実行中」と「順番待ち」の区別が無いので、
 * 止まっていない未成功は「結果待ち」（実行ログがある）と「起動待ち」（まだ無い）に分けるに留める
 */
function deployRow(production: Production, stop: ProductionStopReason | null): AutoPublishDetail | null {
  // 方式を判定できないrepoはデプロイを観測しないので、行を出さない（「起動待ち」のまま残さない）
  if (production.targetKind === "unknown") return null;
  const source = production.targetKind === "source_publish_only";
  const label = source ? "ソース公開" : "本番デプロイ";
  const href = production.deployRunUrl;
  if (production.method === "publication_suspended") return { label, state: "done", value: "対象外" };
  const stopped = stop ? DEPLOY_STOP_VALUE[stop] : undefined;
  if (stop && stopped) return { label, href, state: "failed", value: stopped, note: PRODUCTION_STOP_TEXT[stop].cause };
  if (production.method || (!source && production.deploySucceeded)) return { label, href, state: "done", value: "成功" };
  const note = production.waitingReason === "deploy_not_succeeded" || production.waitingReason === "source_not_published" ? production.waitingLabel : null;
  return href ? { label, href, state: "running", value: "結果待ち", note } : { label, state: "waiting", value: "起動待ち", note };
}

function verificationRow(production: Production, stop: ProductionStopReason | null): AutoPublishDetail {
  const label = "稼働版の確認";
  if (production.method) return { label, state: "done", value: "確認済み", note: production.methodLabel };
  if (stop && !DEPLOY_STOP_VALUE[stop]) {
    return { label, state: "failed", value: PRODUCTION_STOP_TEXT[stop].label, note: production.waitingLabel ?? PRODUCTION_STOP_TEXT[stop].cause };
  }
  const deploys = production.targetKind === "deploy_version_check" || production.targetKind === "deploy_without_version_check";
  if (stop || (deploys && !production.deploySucceeded)) return { label, state: "waiting", value: "反映後に実行" };
  return { label, state: "running", value: "確認中", note: production.waitingLabel };
}

function productionDetails(input: AutoPublishDetailInput): AutoPublishDetails {
  if (!input.finalization) return { details: [], loading: true, elapsed: null };
  const production = input.finalization.production;
  if (!production) {
    return { loading: false, elapsed: null, details: [{ label: "本番デプロイ", state: "waiting", value: "状況を確認中" }] };
  }
  const stop = input.productionStopReason ?? null;
  const details: AutoPublishDetail[] = [
    { label: "mainへマージ", state: "done", value: production.mergeSha.slice(0, 7) },
  ];
  const deploy = deployRow(production, stop);
  if (deploy) details.push(deploy);
  details.push(verificationRow(production, stop));
  const probe = production.probe;
  if (probe && !production.method) {
    const value = probe.status === "match" ? "一致" : probe.status === "mismatch" ? "不一致" : "取得できません";
    details.push({ label: "公開URLの照合", state: probe.status === "match" ? "done" : "warn", value, note: probe.detail, href: probe.url });
  }
  if (production.attestation) details.push({ label: "人の確認", state: "done", value: "記録済み" });
  if (production.lastObservedAt && !production.method) {
    details.push({ label: "最後の確認", state: "waiting", value: formatTimeOfDay(production.lastObservedAt) });
  }
  return { details, loading: false, elapsed: null };
}

/** 版を上げた後のCIで止まったときの内訳。失敗した検査の名前とログへのリンクを出す（#5797） */
function finalCiFailureDetails(version: string | null, failure: FinalCiFailure): AutoPublishDetails {
  return {
    loading: false,
    elapsed: null,
    details: [
      { label: "版の確定", state: "done", value: version ? `v${version}` : "完了" },
      {
        label: "CIとビルド",
        state: "failed",
        value: "失敗",
        note: FINAL_CI_STOP_LABEL[failure.reason],
        children: failure.checks.map((check) => ({ label: check.name, href: check.url, state: "failed" as const, value: "失敗" })),
      },
    ],
  };
}

export function describeAutoPublishDetails(input: AutoPublishDetailInput): AutoPublishDetails {
  const pending = input.revisions?.filter((revision) => revision.status === "requested").at(-1);
  if (input.phase === "review") {
    const rows = input.verification ? verificationRows(input.verification, input.nowMs) : [];
    if (input.importing && input.running) {
      const elapsed = since(pending?.createdAt, input.nowMs);
      return {
        loading: false,
        elapsed: null,
        details: [{ label: "修正の取り込み", state: "running", value: "実行中", note: elapsed && `経過 ${elapsed}`, href: pending?.runUrl }, ...rows],
      };
    }
    return { details: rows, loading: input.running && input.verification === null, elapsed: null };
  }
  if (input.phase === "deploying" || input.phase === "verifying_production") return productionDetails(input);
  const current = input.finalization?.current;
  if (input.phase === "preparing" && current?.ciFailure) return finalCiFailureDetails(current.version, current.ciFailure);
  if (!input.running) return NONE;
  if (input.phase === "creating") {
    return {
      loading: false,
      elapsed: since(input.candidateCreatedAt, input.nowMs),
      details: [{ label: "候補ブランチとPRの作成", state: "running", value: "実行中", href: pending?.runUrl }],
    };
  }
  if (input.phase === "preparing") return preparingDetails(input);
  if (input.phase === "awaiting_approval") return approvalDetails(input);
  return NONE;
}
