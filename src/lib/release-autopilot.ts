/**
 * 「本番公開を開始」した候補の全自動の判断。**純関数だけ**を置き、DB・GitHubへの操作は`release-autopilot-run.ts`が持つ。
 *
 * 開始の操作が公開承認を兼ねる（全体レビューの担当は問わない）。ここが決めるのは、人が押していた
 * 「指摘の一括確定」「おまかせで公開承認まで進める」「本番公開へ進む（公開承認）」を代わりに行うかだけで、
 * 修正の反復は完了系列（`release-completion`）、承認後の公開は公開承認の系列が従来どおり持つ。
 * **進められないときは止めて、以後この候補を自動では進めない。** 全体レビューの未合格は承知扱いにしない。
 */
import { decideAutoProceedMode } from "@/lib/release-auto-proceed-mode";
import { classifyIntegrationFailure } from "@/lib/release-fix-series";
import { detectStuckReview } from "@/lib/release-review-rerun-view";
import type { ReleaseVerificationSummary } from "@/lib/release-verification-summary";

/** 開始から自動で進めてよい期間。過ぎたら、開始時の指示を今の公開の承認とみなさない */
export const AUTOPILOT_TTL_MS = 24 * 60 * 60 * 1000;

export const AUTOPILOT_BLOCKING_LABELS = ["22.merge-confirm-required", "00.check-user"] as const;

export type AutopilotStopReason =
  | "expired"
  | "run_stopped"
  | "approval_ended"
  | "human_check_label"
  | "integration_environment"
  | "review_unverified"
  | "review_stalled"
  | "review_waiver_required"
  | "recommendations_unavailable"
  | "approval_failed"
  | "main_advanced"
  | "candidate_changed"
  | "final_ci_failed"
  | "stopped_by_user";

export const AUTOPILOT_STOP_LABEL: Record<AutopilotStopReason, string> = {
  expired: "開始から24時間以内に公開できませんでした",
  run_stopped: "自動修正・自動公開の系列が止まりました",
  approval_ended: "公開承認が取り消されたか失効しました",
  human_check_label: "人の確認ラベルが付いています",
  integration_environment: "統合検証が実行先の問題で失敗しました",
  review_unverified: "全体レビューに、自動では解消できない未確認の範囲が残っています",
  review_stalled: "全体レビューが結果を出さないまま止まりました",
  review_waiver_required: "止める指摘をすべて修正しない判断にしたため、公開には人の公開承認が必要です",
  recommendations_unavailable: "指摘の一部にAIの推奨を作れませんでした",
  approval_failed: "公開承認を出せませんでした",
  main_advanced: "mainが先に進みました",
  candidate_changed: "開始した後に候補が更新されました",
  final_ci_failed: "版を上げた後のCIが失敗しました",
  stopped_by_user: "利用者が停止しました",
};

/**
 * 完了系列の停止を、全自動の停止コードへ読み替える（#5866）。**mainの前進と候補の更新を分ける。**
 *
 * - `main_advanced`: 本番マージ直前の確認でmainが進んだ・コンフリクトした（系列の`base_changed`）か、
 *   公開承認の後にmainが進んで承認が失効した（`approval_invalidated`＋承認の`main_advanced`）
 * - `candidate_changed`: 系列の外で候補のheadが変わった（系列の`candidate_changed`）か、公開承認の後に候補が
 *   変わって承認が失効した。記録済みのrevisionへの更新か記録に無い変更かは、表示・再開の時点で
 *   `classifyCandidateUpdate`が照合する（止めた時点では取り込みの記録がまだ届いていないことがある）
 *
 * どちらでもなければnull（呼び出し側の理由を使う）
 */
export function autopilotStopCodeOfRun(
  runStopReason: string | null | undefined,
  approvalInvalidReason: string | null | undefined,
): "main_advanced" | "candidate_changed" | null {
  if (runStopReason === "base_changed") return "main_advanced";
  if (runStopReason === "candidate_changed") return "candidate_changed";
  if (runStopReason === "approval_invalidated") return approvalStopCodeOf(approvalInvalidReason);
  return null;
}

/** 公開承認の失効理由のうち、mainの前進・候補の更新に当たるもの */
export function approvalStopCodeOf(invalidReason: string | null | undefined): "main_advanced" | "candidate_changed" | null {
  if (invalidReason === "main_advanced") return "main_advanced";
  if (invalidReason === "candidate_changed") return "candidate_changed";
  return null;
}

/**
 * #5866より前は、候補の更新による停止も`main_advanced`として記録していた。記録の文面（系列・承認の停止理由）で
 * 候補の更新と分かるものは`candidate_changed`として扱う
 */
const LEGACY_CANDIDATE_CHANGE_TEXTS = ["リリース候補が系列の外で作り直された", "承認した後に候補が更新・置換されました"];

export function effectiveAutopilotStopCode(stopCode: string | null, stopReason: string | null): string | null {
  if (stopCode === "main_advanced" && stopReason && LEGACY_CANDIDATE_CHANGE_TEXTS.some((text) => stopReason.includes(text))) {
    return "candidate_changed";
  }
  return stopCode;
}

/**
 * 候補の更新で止まった後の、今の候補の状態（#5866）。
 *
 * - `recorded`: 候補PRの今のheadが、適用済みの最新revisionのheadと一致し、baseも動いていない。新しいrevisionの
 *   検証から続けられる
 * - `importing`: 取り込み中（`requested`のrevisionがある）。適用されれば`recorded`になりうるので、まだ決めない
 * - `main_advanced`: 候補は記録済みのrevisionのままだが、止めた時点のbaseやmainの今の先端から進んでいる
 * - `unrecorded`: 記録に無いpush・PR番号違いなど、記録済みのrevisionと照合できない
 *
 * 候補PRを読めないときはnull（分からないものを再開可能にしない）
 */
export type CandidateUpdateState =
  | { kind: "recorded"; revision: number; importedPrNumbers: number[] }
  | { kind: "importing" }
  | { kind: "main_advanced" }
  | { kind: "unrecorded" };

export function classifyCandidateUpdate(input: {
  revisions: readonly {
    revision: number;
    status: string;
    prNumber: number | null;
    baseSha: string | null;
    headSha: string | null;
    importedPrs: readonly { number: number }[];
  }[];
  currentRevision: number;
  /** 候補PRの今の番号・head・base。読めなければnull */
  pullRequest: { number: number; headSha: string; baseSha: string } | null;
  /** 全自動を止めた時点の候補のbase。記録が無ければnull */
  stoppedBaseSha: string | null;
  /** mainの今の先端。読んでいなければundefined、読めなければnull */
  mainSha?: string | null;
}): CandidateUpdateState | null {
  if (input.revisions.some((revision) => revision.status === "requested")) return { kind: "importing" };
  const pr = input.pullRequest;
  if (pr === null) return null;
  const current = input.revisions.find((revision) => revision.status === "applied" && revision.revision === input.currentRevision);
  if (!current || current.prNumber !== pr.number || current.headSha !== pr.headSha || current.baseSha !== pr.baseSha) {
    return { kind: "unrecorded" };
  }
  if (input.stoppedBaseSha !== null && input.stoppedBaseSha !== pr.baseSha) return { kind: "main_advanced" };
  // mainを読めないときは決めない（mainの前進とも言えない）
  if (input.mainSha === null) return null;
  if (input.mainSha !== undefined && input.mainSha !== current.baseSha) return { kind: "main_advanced" };
  return { kind: "recorded", revision: current.revision, importedPrNumbers: current.importedPrs.map((p) => p.number) };
}

/** 候補の更新・mainの前進で止まった候補を再開できない理由（画面の案内とサーバーの再開で同じ文面を使う。#5866） */
export const MAIN_ADVANCED_RESUME_BLOCK = "検証した時点からmainが進んでいるため、再開できません。候補を取り消して作り直してください。";
export const CANDIDATE_IMPORTING_RESUME_BLOCK = "候補への取り込みが終わると、新しいrevisionで自動公開を再開できます。";
export const CANDIDATE_UNRECORDED_RESUME_BLOCK =
  "候補ブランチが記録に無い変更で更新されているため、再開できません。候補を取り消して作り直してください。";
export const CANDIDATE_UNREADABLE_RESUME_BLOCK = "候補の今の状態を確かめられないため、再開できません。状態を取り直してから操作してください。";

export type AutopilotInput = {
  now: Date;
  /** 自動公開を最後に開始・再開した時刻 */
  startedAt: Date;
  phase: string;
  /** 修正の取り込みなど、未完了の更新要求がある */
  hasPendingRevision: boolean;
  /** このリポジトリで進行中の完了系列がある（この候補以外のものも含む） */
  runActive: boolean;
  /**
   * 進行中の完了系列がこの候補のもので、公開承認待ち（`awaiting_approval`）。系列に直すものは残っておらず、
   * 人の公開準備を待っているだけ。系列を作った時期（再開の前後）は問わない（#5838）
   */
  runAwaitingApproval: boolean;
  /** この候補の最新の完了系列の状態。無ければnull */
  candidateRunStatus: string | null;
  /** その系列の停止理由 */
  candidateRunStopReason?: string | null;
  /** この候補の最新の公開承認の状態。無ければnull */
  approvalStatus: string | null;
  contract: { requiresAiReviewWaiver: boolean } | null;
  /** 候補PRの現在のbase/headの検証。読めなければnull */
  verification: ReleaseVerificationSummary | null;
  labels: readonly string[];
};

export type AutopilotDecision =
  | { action: "wait" }
  | { action: "approve" }
  | { action: "decide_findings" }
  | { action: "start_fix" }
  /**
   * `notify=false`は、止めた側（系列・利用者の操作）が既に知らせている。`fromRun`は修正系列の停止を受けたもので、
   * 理由の詳細は系列の記録から出す（全体レビューが原因なら`reason`をその理由へ読み替えてある。#5695）
   */
  | { action: "stop"; reason: AutopilotStopReason; notify: boolean; fromRun?: true };

const SETTLED_INTEGRATION = new Set(["passed", "failed", "needs_check", "not_applicable"]);

/**
 * 全体レビューが原因で自動では先へ進めない理由（#5695）。統合検証が完了していないときはnull——全体レビューの
 * 再実行は統合検証の結果待ちを受け付けない（`review-rerun`）ので、再実行を伴う再開を出せる時点まで判定しない。
 *
 * - `review_stalled`: 実行が結果を記録しないまま終わった・ジョブが作られない（#5480の`detectStuckReview`）か、
 *   レビューの実行自体が失敗した。待っても自動では始まらない
 * - `review_unverified`: 指摘0件で、再評価を終えても未確認範囲だけが残った
 */
export function reviewBlockOf(verification: ReleaseVerificationSummary | null, now: Date): "review_stalled" | "review_unverified" | null {
  if (verification === null || !SETTLED_INTEGRATION.has(verification.integration.state)) return null;
  if (detectStuckReview(verification.aiReview, now.getTime()) !== null || verification.aiReview.state === "failed") return "review_stalled";
  if (decideAutoProceedMode(verification, false) === "unresolvable") return "review_unverified";
  return null;
}

/**
 * 指摘の判断が済んだのに、自動では先へ進めない全体レビュー（#5828）。修正する指摘も未判断の指摘も無いので
 * 系列は始まらず、待っても何も動かない。
 *
 * - `review_waiver_required`: 止める指摘の全件が修正しない判断（見送り・公開後に対応・対応不要）で解除済み。
 *   全体レビューの記録は要確認のままなので公開契約は免除を要し、全自動は免除を出さない（承知扱いは人が決める）
 * - `review_unverified`: 止める指摘は全件が修正しない判断だが、未確認範囲が残っていて解除できない
 *
 * 統合検証が合格（対象外）していないとき・全体レビューの再評価が終わっていないときはnull
 * （統合検証の失敗・要確認は系列が扱う）
 */
export function reviewDecisionBlockOf(verification: ReleaseVerificationSummary | null): "review_waiver_required" | "review_unverified" | null {
  if (verification === null) return null;
  const integration = verification.integration.state;
  if (integration !== "passed" && integration !== "not_applicable") return null;
  const review = verification.aiReview;
  if (review.state !== "needs_check" || review.findings.length === 0) return null;
  // 証跡の待ち・再評価の途中は、待てば結果が変わる
  if (review.stage && review.stage.kind !== "needs_check") return null;
  const decisions = review.decisions;
  if (!decisions) return null;
  if (decisions.cleared) return "review_waiver_required";
  if (decisions.counts.undecidedBlocking > 0 || decisions.counts.fixNow > 0) return null;
  return "review_unverified";
}

/**
 * 全件見送り（`review_waiver_required`）で止まった候補を、判断も検証も変えずに再開すると同じ理由で止まり直すか
 * （#5837）。巡回の`decideAutopilot`と同じ順で、先に系列を始める状態（今回直す指摘・統合検証の失敗など）を除く
 */
export function resumeRepeatsWaiverStop(verification: ReleaseVerificationSummary | null): boolean {
  return decideAutoProceedMode(verification, false) === null && reviewDecisionBlockOf(verification) === "review_waiver_required";
}

/** 検証の失敗で系列が止まるときの停止理由。公開準備の系列は`execution_failure`にならない（#5784） */
const VERIFICATION_STOP_REASONS = new Set(["execution_failure", "approval_checks_failed", "finalize_failed"]);

/**
 * 系列の停止の原因が、統合検証の実行先の問題か（#5784）。停止理由は全体レビューの実行障害にも使われるので、
 * 現在の検証の記録を分類し、全体レビューの失敗・指摘が残っていないことも確かめる
 */
function stoppedByIntegrationExecution(input: AutopilotInput): boolean {
  if (input.candidateRunStatus !== "needs_attention" || !VERIFICATION_STOP_REASONS.has(input.candidateRunStopReason ?? "")) return false;
  const verification = input.verification;
  if (verification === null || verification.integration.state !== "failed") return false;
  const { reason, summary } = verification.integration;
  if (classifyIntegrationFailure([reason, summary].filter(Boolean).join("\n")) !== "execution") return false;
  const review = verification.aiReview;
  if (review.state === "failed") return false;
  return !(review.state === "needs_check" && review.findings.length > 0 && review.decisions?.cleared !== true);
}

export type AutoResumeInput = {
  now: Date;
  /** 「本番公開を開始」（または手動で再開）した時刻。自動の再開では延ばさない */
  startedAt: Date;
  phase: string;
  stopCode: string | null;
  /** 停止した時点の候補のhead・base。記録の無い停止は再開しない */
  stoppedTarget: { headSha: string; baseSha: string } | null;
  current: { headSha: string; baseSha: string };
  mainSha: string | null;
  hasPendingRevision: boolean;
  /** この候補の最新の完了系列の状態。無ければnull */
  candidateRunStatus: string | null;
  approvalStatus: string | null;
  verification: ReleaseVerificationSummary | null;
  labels: readonly string[];
};

/**
 * 全自動が見る完了系列の範囲（`releaseCompletionRun`の`OR`条件）。`since`は最後に開始・再開した時刻。
 *
 * 再開より前に終わった系列は数えない（前回の停止で止まり直さない）。作成が再開より前でも、再開の後に終わった
 * 系列は読む: 利用者の停止は`stoppedAt`（#5809）、人へ渡した停止（`needs_attention`）は`stoppedAt`を持たない
 * ので`updatedAt`で見る（#5812）。`needs_attention`は`activeKey`を外した終端で、その後は巡回も更新しない
 */
export function autopilotRunWindow(since: Date) {
  return [
    { createdAt: { gte: since } },
    { status: "stopped", stoppedAt: { gte: since } },
    { status: "needs_attention", updatedAt: { gte: since } },
  ];
}

/**
 * 統合検証が合格すれば自動で再開する対象の停止か。画面が停止中の予告と停止の操作を出すのに使う（#5809）。
 * 検証の結果・mainの前進などは`decideAutoResume`が再開の時点で確かめる。候補のhead・baseが停止時から変わった・
 * 系列を利用者が止めたと分かっている停止は、`decideAutoResume`が再開しないので予告しない（#5812）
 */
export function isAwaitingAutoResume(input: {
  now: Date;
  startedAt: Date;
  stopCode: string | null;
  stoppedHeadSha: string | null;
  stoppedBaseSha: string | null;
  /** 候補PRの今のhead・base。読めなければnull（変化を判定しない） */
  current?: { headSha: string; baseSha: string } | null;
  /** この候補の最新の完了系列の状態 */
  candidateRunStatus?: string | null;
}): boolean {
  if (input.stopCode !== "integration_environment") return false;
  if (!input.stoppedHeadSha || !input.stoppedBaseSha) return false;
  const current = input.current;
  if (current && (current.headSha !== input.stoppedHeadSha || current.baseSha !== input.stoppedBaseSha)) return false;
  if (input.candidateRunStatus === "stopped") return false;
  return input.now.getTime() - input.startedAt.getTime() < AUTOPILOT_TTL_MS;
}

/**
 * 実行先の問題で止まった自動公開を、人の操作なしで再開してよいか（#5784）。**停止前に検証していた対象が
 * そのまま合格したときだけ。** 利用者の停止・承認の取消・人の確認ラベル・レビューの指摘が残る場合は再開しない
 */
export function decideAutoResume(input: AutoResumeInput): boolean {
  if (input.stopCode !== "integration_environment") return false;
  if (!["review", "preparing", "awaiting_approval"].includes(input.phase)) return false;
  if (input.now.getTime() - input.startedAt.getTime() >= AUTOPILOT_TTL_MS) return false;
  const stopped = input.stoppedTarget;
  if (!stopped || stopped.headSha !== input.current.headSha || stopped.baseSha !== input.current.baseSha) return false;
  if (input.mainSha !== input.current.baseSha || input.hasPendingRevision) return false;
  if (input.candidateRunStatus === "stopped") return false;
  if (input.approvalStatus === "revoked" || input.approvalStatus === "invalidated") return false;
  // 公開準備より後は、有効な公開承認が残っているときだけ続けられる
  if (input.phase !== "review" && input.approvalStatus !== "active") return false;
  if (input.labels.some((label) => (AUTOPILOT_BLOCKING_LABELS as readonly string[]).includes(label))) return false;
  const verification = input.verification;
  if (verification === null || verification.integration.state !== "passed") return false;
  const review = verification.aiReview;
  return (
    review.state === "passed" ||
    review.state === "not_applicable" ||
    (review.state === "needs_check" && review.decisions?.cleared === true)
  );
}

export function decideAutopilot(input: AutopilotInput): AutopilotDecision {
  if (input.candidateRunStatus === "stopped" || input.candidateRunStatus === "needs_attention") {
    // 系列が全体レビューの未確認・失敗で止まったなら、再開に全体レビューの再実行が要る（再実行なしでは同じ理由で止まり直す）
    const block = input.phase === "review" ? reviewBlockOf(input.verification, input.now) : null;
    const reason =
      block ??
      (input.candidateRunStopReason === "final_ci_failed"
        ? "final_ci_failed"
        : stoppedByIntegrationExecution(input)
          ? "integration_environment"
          : "run_stopped");
    return { action: "stop", reason, notify: false, fromRun: true };
  }
  // 公開準備に入った後は、公開承認の系列が最後まで持つ（系列が止まったことだけを上で拾う）
  if (input.phase !== "review") return { action: "wait" };
  if (input.approvalStatus === "revoked" || input.approvalStatus === "invalidated") {
    return { action: "stop", reason: "approval_ended", notify: true };
  }
  if (input.approvalStatus !== null) return { action: "wait" };
  if (input.now.getTime() - input.startedAt.getTime() >= AUTOPILOT_TTL_MS) return { action: "stop", reason: "expired", notify: true };
  if (input.hasPendingRevision) return { action: "wait" };
  // 結果を出さないまま止まった全体レビューは、系列も待ち続けるだけになる。系列の有無に関わらず止めて、
  // 再実行を伴う再開へ渡す（自動での再実行はしない。失敗の繰り返しを止める仕組みが要るため。#5695）
  if (input.verification !== null && SETTLED_INTEGRATION.has(input.verification.integration.state)) {
    if (detectStuckReview(input.verification.aiReview, input.now.getTime()) !== null) {
      return { action: "stop", reason: "review_stalled", notify: true };
    }
  }

  if (input.contract !== null && !input.contract.requiresAiReviewWaiver) {
    if (input.labels.some((label) => (AUTOPILOT_BLOCKING_LABELS as readonly string[]).includes(label))) {
      return { action: "stop", reason: "human_check_label", notify: true };
    }
    return { action: "approve" };
  }
  // 系列が動いている間の修正・再検証は系列に任せる
  if (input.runActive) {
    // 公開承認待ちの系列は公開準備を人に任せていて、全自動も免除を出さない。待ち合うと期限まで何も起きないので止める（#5838）
    if (input.runAwaitingApproval && reviewDecisionBlockOf(input.verification) === "review_waiver_required") {
      return { action: "stop", reason: "review_waiver_required", notify: true };
    }
    return { action: "wait" };
  }

  const verification = input.verification;
  if (verification === null || !SETTLED_INTEGRATION.has(verification.integration.state)) return { action: "wait" };
  const mode = decideAutoProceedMode(verification, false);
  if (mode === "table") return { action: "decide_findings" };
  if (mode === "start") return { action: "start_fix" };
  if (mode === "environment") return { action: "stop", reason: "integration_environment", notify: true };
  if (mode === "unresolvable") return { action: "stop", reason: "review_unverified", notify: true };
  // 全体レビューの実行障害・統合検証の要確認は、系列が再実行か停止を判断する
  if (verification.aiReview.state === "failed" || verification.integration.state === "needs_check") return { action: "start_fix" };
  // 指摘を判断し終えても進めない（全件見送りで免除が要る等）。待っても何も動かないので止めて人へ渡す（#5828）
  const decisionBlock = reviewDecisionBlockOf(verification);
  if (decisionBlock !== null) return { action: "stop", reason: decisionBlock, notify: true };
  return { action: "wait" };
}

/** 公開承認の要求キー。再開のたびに別の値にして、前回の公開準備の結果が返らないようにする（8〜48文字の英数・`-`・`_`） */
export function buildAutopilotRequestKey(candidateId: string, headSha: string, startedAt: Date): string {
  const id = candidateId.replace(/[^A-Za-z0-9]/g, "").slice(-16);
  return `auto-${id}-${headSha.slice(0, 12)}-${startedAt.getTime().toString(36)}`;
}
