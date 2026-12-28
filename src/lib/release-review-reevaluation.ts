import {
  POLLER_REPOSITORY,
  type ReleaseOpsAssessment,
  type ReleaseOpsHostFact,
} from "@/lib/release-review-ops-evidence";

/**
 * 統合検証の完了後に、全体レビューの「証跡に依存する未確認」を自動で再評価する判定（#4664）と、
 * 画面に出す共通の段階。**判定はここだけに置き**、サーバー（報告・巡回）と画面（バッジ・説明・詳細）が同じ規則を使う。
 *
 * 再評価そのものは#4632のランナー（`run-release-review.sh`の`invalidate_stale_batches`）が、証跡の指紋が変わった
 * 結果だけを捨てて行う。ここが決めるのは「いつ積むか」だけで、合否は変えない——統合検証の`failed`・`needs_check`は
 * その結果をレビューに評価させ、`passed`へ読み替えない。
 */

/** 記録の`findings.autoReevaluation`。統合検証の完了（`integrationAt`）ごとに1回だけ自動で積んだ印 */
export type ReviewAutoReevaluation = {
  /** 再評価の契機にした統合検証の記録の更新時刻（ISO） */
  integrationAt: string;
  /** 積んだ時刻（ISO） */
  requestedAt: string;
};

export function readAutoReevaluation(findings: unknown): ReviewAutoReevaluation | null {
  const raw =
    typeof findings === "object" && findings !== null && !Array.isArray(findings)
      ? (findings as Record<string, unknown>).autoReevaluation
      : null;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.integrationAt !== "string" || typeof r.requestedAt !== "string") return null;
  return { integrationAt: r.integrationAt, requestedAt: r.requestedAt };
}

/**
 * 記録の`findings.hostFacts`。全体レビューを実行したホストと、その時点の起動時コミット（#5111）。
 * 結果の報告時にサーバーが記録する。ランナーの`runner_host_fingerprint`と同じく、チェックアウトの現在のHEADは含めない
 */
export type ReviewHostFacts = { host: string; startedCommit: string | null };

/** 記録の`findings.opsReevaluation`。pollerの稼働事実（`hostFact`）ごとに1回だけ自動で積んだ印（#5111） */
export type ReviewOpsReevaluation = {
  /** 再評価の契機にしたホストの事実（`hostFactKey`） */
  hostFact: string;
  /** 積んだ時刻（ISO） */
  requestedAt: string;
};

export function hostFactKey(host: string, startedCommit: string | null): string {
  return `${host}@${startedCommit ?? ""}`;
}

function readObject(findings: unknown, key: string): Record<string, unknown> | null {
  const raw =
    typeof findings === "object" && findings !== null && !Array.isArray(findings)
      ? (findings as Record<string, unknown>)[key]
      : null;
  return typeof raw === "object" && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
}

export function readHostFacts(findings: unknown): ReviewHostFacts | null {
  const r = readObject(findings, "hostFacts");
  if (!r || typeof r.host !== "string") return null;
  return { host: r.host, startedCommit: typeof r.startedCommit === "string" ? r.startedCommit : null };
}

export function readOpsReevaluation(findings: unknown): ReviewOpsReevaluation | null {
  const r = readObject(findings, "opsReevaluation");
  if (!r || typeof r.hostFact !== "string" || typeof r.requestedAt !== "string") return null;
  return { hostFact: r.hostFact, requestedAt: r.requestedAt };
}

/**
 * 実行結果（テスト・型検査・ビルド）の証跡を指す未確認の文言。
 * **ランナー（`scripts/run-release-review.sh`の`EVIDENCE_TEXT_PATTERN`）と同じ語を持つ**（変えるときは両方を揃える）
 */
const EVIDENCE_TEXT = /統合検証|検証結果|検証証跡|証跡|実行結果|テスト|型検査|ビルド|running|連携先|資料未取得|権限不足|通信失敗|実設定不足|資料にありません|固定SHA|適用手順|デプロイ設定/i;

/**
 * 実行ホスト（サブPCのpoller）の更新・再起動を指す未確認の文言（#4799）。
 * **ランナー（`scripts/run-release-review.sh`の`HOST_TEXT_PATTERN`）と同じ語を持つ**（変えるときは両方を揃える）
 */
const HOST_TEXT = /poller|ポーラー|DeskMini|再起動|実機|起動時|実行ホスト|稼働コミット|host_compat/i;

/**
 * レビュー結果が実行ホストの運用状態に左右されているか（#4799）。ランナーの`result_depends_on_host`と同じ規則。
 * 該当する結果は、ホストの事実（起動時コミット・候補を含むか）が変わると、再実行でランナーが保存済みの結果を捨てて見直す。
 * 統合検証の完了では変わらないので、自動再評価（`reviewDependsOnEvidence`）の契機には数えない
 */
export function reviewDependsOnHost(input: {
  checks: readonly { status: string; evidence?: string | null }[] | null | undefined;
  unverifiedScope: string | null | undefined;
}): boolean {
  const hit = (input.checks ?? []).some(
    (c) => c.status === "unconfirmed" && typeof c.evidence === "string" && HOST_TEXT.test(c.evidence),
  );
  return hit || (typeof input.unverifiedScope === "string" && HOST_TEXT.test(input.unverifiedScope));
}

/** 未確認の確認項目が証跡に依存するか。根拠の文言が無いものは、何に依存するか分からないので依存側へ倒す */
export function checkDependsOnEvidence(check: { status: string; evidence?: string | null }): boolean {
  if (check.status !== "unconfirmed") return false;
  const evidence = typeof check.evidence === "string" ? check.evidence.trim() : "";
  return evidence === "" || EVIDENCE_TEXT.test(evidence);
}

/**
 * レビュー結果が統合検証の証跡に左右されているか（#4632・#4767）。ランナーの`result_depends_on_evidence`と同じ規則で、
 * **証跡を指す文言の未確認項目・未確認範囲だけ**を依存に数える。poller更新のような運用の未確認（`reviewDependsOnHost`）やコードの未読は、
 * 統合検証が終わっても変わらないので積まない
 */
export function reviewDependsOnEvidence(input: {
  checks: readonly { status: string; evidence?: string | null }[] | null | undefined;
  unverifiedScope: string | null | undefined;
}): boolean {
  if ((input.checks ?? []).some(checkDependsOnEvidence)) return true;
  return typeof input.unverifiedScope === "string" && EVIDENCE_TEXT.test(input.unverifiedScope);
}

const FINISHED_INTEGRATION = ["passed", "failed", "needs_check"] as const;
const COMPLETED_REVIEW = ["passed", "needs_check", "failed"];
const ACTIVE_JOB = ["QUEUED", "CLAIMED", "RUNNING"];

export type ReviewReevaluationDecision =
  | { action: "rerun"; integrationAt: string }
  | { action: "fail_stalled"; message: string }
  | {
      action: "none";
      reason:
        | "integration_pending"
        | "integration_unusable"
        | "review_active"
        | "review_in_progress"
        | "not_completed"
        | "execution_failed"
        | "no_evidence_dependency"
        | "already_reevaluated"
        | "used_latest_evidence";
    };

export type ReviewReevaluationInput = {
  review: {
    /** 記録の状態（`viewReleaseVerifications`で読み替える前） */
    state: string;
    /** 実行失敗の診断がある（コードの結果ではない） */
    hasDiagnostic: boolean;
    dependsOnEvidence: boolean;
    marker: ReviewAutoReevaluation | null;
    /** pollerの稼働事実の変化で自動で積んだ印（#5111）。停滞の判定にだけ使う */
    opsMarker?: ReviewOpsReevaluation | null;
    updatedAt: Date;
  };
  integration: { state: string; updatedAt: Date } | null;
  /** 同じ対象の最新の全体レビュージョブ */
  lastReviewJob: {
    status: string;
    createdAt: Date;
    claimedAt?: Date | null;
    startedAt?: Date | null;
    finishedAt?: Date | null;
  } | null;
};

/**
 * 全体レビューを自動で再評価するか。積むのは「統合検証が終わった」「その完了より前に始まったレビューが、証跡に依存する
 * 未確認を残して完走した」「同じ統合検証の完了でまだ積んでいない」がすべて揃ったときだけ。報告の順序（レビュー先行・
 * 統合検証先行）に依らず同じ結論になり、同じ証跡で何度呼ばれても1回しか積まない。
 *
 * 自動で積んだ再評価が報告なしで終わった（取り消し・期限切れ）ときは`fail_stalled`を返し、`waiting`のまま
 * 「確認中」に見せ続けない（手動の再実行へ戻す）。
 */
export function decideReviewReevaluation(input: ReviewReevaluationInput): ReviewReevaluationDecision {
  const { review, integration, lastReviewJob } = input;
  const jobActive = lastReviewJob !== null && ACTIVE_JOB.includes(lastReviewJob.status);

  if (review.state === "waiting" || review.state === "running") {
    if (jobActive) return { action: "none", reason: "review_active" };
    // 自動で積んだのに、ジョブが結果を報告せずに終わった（統合検証・pollerの更新のどちらを契機にしたものでも）
    const requestedAt = Math.max(
      review.marker ? Date.parse(review.marker.requestedAt) : Number.NEGATIVE_INFINITY,
      review.opsMarker ? Date.parse(review.opsMarker.requestedAt) : Number.NEGATIVE_INFINITY,
    );
    if (lastReviewJob !== null && Number.isFinite(requestedAt) && lastReviewJob.createdAt.getTime() >= requestedAt - 1000) {
      return {
        action: "fail_stalled",
        message: `全体レビューの自動再評価が完了しませんでした（ジョブ: ${lastReviewJob.status}）。「全体レビューを再実行」でやり直してください。`,
      };
    }
    return { action: "none", reason: "review_in_progress" };
  }
  if (jobActive) return { action: "none", reason: "review_active" };
  if (!COMPLETED_REVIEW.includes(review.state)) return { action: "none", reason: "not_completed" };
  if (!integration || integration.state === "waiting" || integration.state === "running") {
    return { action: "none", reason: "integration_pending" };
  }
  if (!(FINISHED_INTEGRATION as readonly string[]).includes(integration.state)) {
    return { action: "none", reason: "integration_unusable" };
  }
  if (review.hasDiagnostic) return { action: "none", reason: "execution_failed" };
  if (!review.dependsOnEvidence) return { action: "none", reason: "no_evidence_dependency" };

  const integrationAt = integration.updatedAt.toISOString();
  if (review.marker && Date.parse(review.marker.integrationAt) >= integration.updatedAt.getTime()) {
    return { action: "none", reason: "already_reevaluated" };
  }
  // レビューが証跡を読んだ時点。ジョブが無い（旧記録）ときは記録の更新時刻で代える
  const reviewStartedAt = lastReviewJob
    ? (lastReviewJob.startedAt ?? lastReviewJob.claimedAt ?? lastReviewJob.createdAt)
    : review.updatedAt;
  if (reviewStartedAt.getTime() >= integration.updatedAt.getTime()) {
    return { action: "none", reason: "used_latest_evidence" };
  }
  return { action: "rerun", integrationAt };
}

export type OpsReevaluationSkipReason =
  /** 運用待ち（poller更新・再起動の未確認）の要確認ではない。案内も出さない */
  | "not_waiting_ops"
  | "execution_failed"
  | "review_active"
  | "ops_not_needed"
  | "ops_needed"
  | "ops_unknown"
  | "verify_host_not_updated"
  | "no_eligible_host"
  | "same_host_facts"
  | "already_reevaluated";

export type OpsReevaluationDecision =
  | { action: "rerun"; host: string; hostFact: string }
  | { action: "none"; reason: OpsReevaluationSkipReason };

export type OpsReevaluationInput = {
  repositoryFullName: string;
  review: {
    /** 記録の状態（読み替える前） */
    state: string;
    hasDiagnostic: boolean;
    /** 未確認がpollerの更新・再起動の要求を含み（`findOpsRequest`）、ランナーがホストの事実で見直す対象か（`reviewDependsOnHost`） */
    waitsForOps: boolean;
    /** 統合検証の証跡にも依存するか。依存するなら証跡を持つホストでしか再評価できない */
    dependsOnEvidence: boolean;
    hostFacts: ReviewHostFacts | null;
    opsMarker: ReviewOpsReevaluation | null;
  };
  /** 同じ対象の全体レビュージョブが待機中・実行中か */
  jobActive: boolean;
  /** 稼働情報と照らした運用状態（`assessReleaseOps`）。照合できなければnull */
  assessment: ReleaseOpsAssessment | null;
  hosts: readonly ReleaseOpsHostFact[];
  /** 統合検証を実行したホスト（証跡に依存するときの実行先）。分からなければnull */
  verifyHost: string | null;
};

/**
 * pollerの稼働事実の変化を契機に、運用待ちの全体レビューを自動で再評価するか（#5111）。積むのは
 * 「運用待ちの要確認」「照合で更新済み（`updated`）」「更新済みで全体レビューを実行できるホストがある」
 * 「そのホストの事実（起動時コミット）がレビューの実行時と違う」「同じ事実でまだ積んでいない」が揃ったときだけ。
 * heartbeatの反復や「最新」表示では事実が変わらないので積まない。結果の記録に事実が無い旧結果は、事実が違うものとして1回だけ積む
 */
export function decideOpsReevaluation(input: OpsReevaluationInput): OpsReevaluationDecision {
  const { review, assessment } = input;
  if (review.state !== "needs_check" || !review.waitsForOps) return { action: "none", reason: "not_waiting_ops" };
  if (review.hasDiagnostic) return { action: "none", reason: "execution_failed" };
  if (input.jobActive) return { action: "none", reason: "review_active" };
  if (!assessment || assessment.status === "unknown") return { action: "none", reason: "ops_unknown" };
  if (assessment.status === "not_needed") return { action: "none", reason: "ops_not_needed" };
  if (assessment.status === "needed") return { action: "none", reason: "ops_needed" };

  const isPollerRepo = input.repositoryFullName === POLLER_REPOSITORY;
  let eligible = input.hosts
    .filter(
      (h) =>
        h.online &&
        h.releaseReviewCapable &&
        (isPollerRepo ? h.includesCandidate === true : h.releaseVerifyCapable),
    )
    .sort((a, b) => a.name.localeCompare(b.name));
  if (review.dependsOnEvidence) {
    eligible = eligible.filter((h) => h.name === input.verifyHost);
    if (eligible.length === 0) return { action: "none", reason: "verify_host_not_updated" };
  }
  if (eligible.length === 0) return { action: "none", reason: "no_eligible_host" };

  const saved = review.hostFacts ? hostFactKey(review.hostFacts.host, review.hostFacts.startedCommit) : null;
  const fresh = eligible.find((h) => hostFactKey(h.name, h.startedCommit) !== saved);
  if (!fresh) return { action: "none", reason: "same_host_facts" };
  const hostFact = hostFactKey(fresh.name, fresh.startedCommit);
  if (review.opsMarker?.hostFact === hostFact) return { action: "none", reason: "already_reevaluated" };
  return { action: "rerun", host: fresh.name, hostFact };
}
