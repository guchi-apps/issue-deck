import { dispatchJobAgentModel } from "@/lib/dispatch/dispatch-job";
import type { ReleaseReviewAssignee } from "@/lib/release-review-assignee";
import { RELEASE_REVIEW_CHECKLIST_VERSION } from "@/lib/release-review-checklist";
import { reviewDependsOnEvidence, reviewDependsOnHost } from "@/lib/release-review-reevaluation";

/**
 * 同じbase・headの全体レビューを、PR番号をまたいで使い回す判定（#5956）。DBの読み書きは
 * `dispatch/release-review-reuse.ts`が持ち、ここは純関数。
 *
 * **同じheadが別PRで作られる経路**: 新方式の公開（`release/<番号>`）を閉じてRCへ切り替える（またはその逆）と、
 * どちらも同じdevelopの先端から作られるため、同じbase（main）・head（developのコミット）のPRが2本できる
 * （PR #5771と#5772が`eef04dc`で重複した）。RCの改訂は同じPRのまま進むので、PR番号はまたがない。
 *
 * まとめてよいのは、**AIへ渡す入力が同じになる**ときだけ。コード（base・head）と担当・モデル・確認項目の版に加えて、
 * PRごとに違いうる文脈（修正系列の再レビュー・ユーザーの判断）が両方に無いことを条件にする。
 * 引き継ぐのは完走した結果だけで、実行障害・途中までの結果・証跡やpollerの稼働に依存する未確認項目は引き継がない
 * （それらは自分のPRの証跡で確かめ直す価値がある）。
 */

/** 使い回してよい結果の状態。`failed`は実行障害を含み、レビューの結論ではないので対象外 */
const REUSABLE_STATES = ["passed", "needs_check"];

/** 結果を記録したときの担当の表記（`applyReleaseReviewReport`の`agent`と同じ形`担当:モデル`） */
export function releaseReviewAssigneeKey(assignee: ReleaseReviewAssignee): string {
  return `${assignee.agent}:${dispatchJobAgentModel(assignee) ?? ""}`;
}

export type ReuseCandidate = {
  prNumber: number;
  state: string;
  agent: string | null;
  findings: unknown;
  unverifiedScope: string | null;
  /** その時点の、元のPRの系列のユーザー判断の件数（撤回を除く）。読めなければnull（判断ありとみなす） */
  decisionCount: number | null;
};

export type ReuseDecision =
  | { action: "reuse"; source: ReuseCandidate }
  /** 引き継がずに実行する。候補があったときだけ、引き継がなかった理由（記録用）を持つ */
  | { action: "run"; skipped: { prNumber: number; reason: string } | null };

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/** 候補1件を使い回せない理由。使えるならnull */
export function reuseRejectionReason(candidate: ReuseCandidate, assigneeKey: string): string | null {
  const pr = `PR #${candidate.prNumber}`;
  if (!REUSABLE_STATES.includes(candidate.state)) {
    return candidate.state === "failed"
      ? `${pr}の全体レビューは完走していません（失敗）`
      : `${pr}の全体レビューはまだ終わっていません（${candidate.state}）`;
  }
  if (candidate.agent !== assigneeKey) {
    return `${pr}の全体レビューは担当・モデルが違います（${candidate.agent ?? "不明"}、今回は${assigneeKey}）`;
  }
  const findings = record(candidate.findings);
  const review = record(findings?.review);
  if (!review || review.legacy === true || review.checklistVersion !== RELEASE_REVIEW_CHECKLIST_VERSION) {
    return `${pr}の全体レビューは確認項目の版が違います（${typeof review?.checklistVersion === "number" ? `v${review.checklistVersion}` : "版なし"}、現在v${RELEASE_REVIEW_CHECKLIST_VERSION}）`;
  }
  if (review.mode !== "initial") {
    return `${pr}の全体レビューは前回からの修正だけを確かめた再レビューで、対象全体の結果ではありません`;
  }
  const coverage = record(findings?.coverage);
  if (!coverage || typeof coverage.pendingBatches !== "number" || coverage.pendingBatches > 0 || record(findings?.continuation)) {
    return `${pr}の全体レビューは全ファイルを確認し終えていません`;
  }
  const checks = Array.isArray(review.checks) ? (review.checks as { status: string; evidence?: string | null }[]) : null;
  const scope = { checks, unverifiedScope: candidate.unverifiedScope };
  if (reviewDependsOnEvidence(scope) || reviewDependsOnHost(scope)) {
    return `${pr}の全体レビューには、統合検証の証跡や常駐プログラムの稼働状況に依存する未確認項目があります（このPRの証跡で確かめ直します）`;
  }
  if (candidate.decisionCount !== 0) {
    return `${pr}の自動対応には指摘へのユーザー判断があり、判断の無いこのPRとはAIへ渡す文脈が違います`;
  }
  return null;
}

/**
 * 引き継ぐ元を選ぶ。候補は新しい順に渡す。対象側に修正系列の再レビューの文脈・ユーザーの判断があると、
 * 同じコードでもAIへ渡す内容が違うので引き継がない。対象の統合検証が失敗・要確認のときも、その結果を
 * レビューに評価させる（#4763）ので引き継がない（#5973）
 */
export function decideReleaseReviewReuse(input: {
  assignee: ReleaseReviewAssignee;
  target: { mode: "initial" | "rereview"; decisionCount: number; integrationState: string | null };
  candidates: readonly ReuseCandidate[];
}): ReuseDecision {
  const newest = input.candidates[0];
  if (!newest) return { action: "run", skipped: null };
  if (input.target.mode !== "initial") {
    return {
      action: "run",
      skipped: { prNumber: newest.prNumber, reason: "このPRには修正の履歴（再レビューの文脈）があり、別PRの結果とはAIへ渡す内容が違います" },
    };
  }
  if (input.target.decisionCount > 0) {
    return {
      action: "run",
      skipped: { prNumber: newest.prNumber, reason: "このPRの自動対応には指摘へのユーザー判断があり、別PRの結果とはAIへ渡す内容が違います" },
    };
  }
  const { integrationState } = input.target;
  if (integrationState === "failed" || integrationState === "needs_check") {
    return {
      action: "run",
      skipped: {
        prNumber: newest.prNumber,
        reason: `このPRの統合検証が${integrationState === "failed" ? "失敗" : "要確認"}のため、その結果を含めて確かめ直します`,
      },
    };
  }
  const key = releaseReviewAssigneeKey(input.assignee);
  let firstReason: string | null = null;
  for (const candidate of input.candidates) {
    const reason = reuseRejectionReason(candidate, key);
    if (reason === null) return { action: "reuse", source: candidate };
    firstReason ??= reason;
  }
  return { action: "run", skipped: { prNumber: newest.prNumber, reason: firstReason ?? "" } };
}

/** 引き継ぎ元の記録から外す印。どれも元のPRでの実行の経緯で、引き継ぎ先の結果には意味を持たない */
const SOURCE_ONLY_KEYS = [
  "previousRun",
  "autoReevaluation",
  "opsReevaluation",
  "continuation",
  "autoRerun",
  "awaitingIntegration",
  "reusedFrom",
  "reuseSkipped",
];

/** 引き継ぎ先へ書く`findings`。元の結果（指摘・確認項目・網羅）はそのまま、元のPRを`reusedFrom`に残す */
export function buildReusedFindings(input: {
  source: { prNumber: number; findings: unknown; updatedAt: Date };
  /** 引き継ぎ先の記録に既にある`findings`。再実行の履歴（`previousRun`）だけを残す */
  targetFindings: unknown;
}): Record<string, unknown> {
  const copied = { ...(record(input.source.findings) ?? {}) };
  for (const key of SOURCE_ONLY_KEYS) delete copied[key];
  const previousRun = record(record(input.targetFindings)?.previousRun);
  return {
    ...copied,
    ...(previousRun ? { previousRun } : {}),
    reusedFrom: { prNumber: input.source.prNumber, at: input.source.updatedAt.toISOString() },
  };
}

/** 引き継いだ記録の`message`。AIを呼んでいないことを先頭に書き、元の本文を続ける */
export function reusedMessage(sourcePrNumber: number, sourceMessage: string | null): string {
  const note = `PR #${sourcePrNumber}で完了した同じbase・headの全体レビューの結果を引き継ぎました（このPRではAIを呼んでいません）。`;
  return sourceMessage ? `${note}\n\n${sourceMessage}`.slice(0, 5000) : note;
}

/** 引き継がなかった理由（`findings.reuseSkipped`）を読む。結果の記録まで持ち越す */
export function readReuseSkipped(findings: unknown): { prNumber: number; reason: string } | null {
  const value = record(record(findings)?.reuseSkipped);
  if (!value || typeof value.prNumber !== "number" || typeof value.reason !== "string") return null;
  return { prNumber: value.prNumber, reason: value.reason };
}
