import type { IosPrecheckPhase, IosPrecheckSummary } from "@/lib/github/ios-precheck";
import {
  buildReviewVerdictFreshnessNotice,
  resolveReviewVerdictFreshness,
  isReviewExecutorFailure,
  isReviewNotRun,
  reviewStoppedReason,
} from "@/lib/github/review-verdict-freshness";
import type { CiState } from "@/lib/github/release-api";
import { describeUnmetRequiredChecks } from "@/lib/pull-request-primary-state";
import {
  AI_REVIEW_VERDICT_LABEL,
  resolveAiReviewVerdictState,
} from "@/lib/pull-request-list";
import type { PullRequestSummary } from "@/types/pull-request";

/**
 * PR詳細・PR一覧・ブランチ画面が共通で出す、このPRのチェック（#4366・#4841）。
 *
 * 各項目は**独立した状態**で、1つの「レビュー」や総合成功へまとめない。実際に取得できた状態だけを
 * 出し、情報が足りないものを成功と推測しない（記録なし・取得不可・未実施・対象外・古い結果を別の状態にする）。
 * 並びは固定: CI → コードレビュー → コンフリクト。PR詳細だけがiOS事前検証を足す（#4882）。
 * **計画レビューはPRのチェックに含めない**（Issue側の計画レビューは別機能として残る）。
 */
export type MergeCheckKey = "ci" | "code" | "conflict" | "ios";

/**
 * 個別PRのiOS事前検証の項目（#4882）。PR詳細だけがCI・コード・競合の後ろへ足す（PR一覧は10秒間隔の自動更新でiOSを引かないため出さない。#4140）。
 */
export type IosPrecheckInput = IosPrecheckSummary | null | "loading";

export type MergeCheckTone = "ok" | "bad" | "warn" | "run" | "muted";

/** 詳細から辿る証跡（PR詳細）の導線の文言 */
export type MergeCheckEvidence = { label: string };

export type MergeCheckItem = {
  key: MergeCheckKey;
  /** 行に出す短い名前 */
  shortLabel: string;
  /** 詳細に出す正式名称 */
  fullName: string;
  /** 色に頼らず状態を示す記号 */
  mark: string;
  /** 状態の短い日本語 */
  state: string;
  tone: MergeCheckTone;
  /** 何を対象にした判定か（対象PR・SHAを含む） */
  target: string;
  /** 理由・指摘。無ければnull */
  reason: string | null;
  evidence: MergeCheckEvidence | null;
};

/** 1項目ぶんの表示内容 */
export type PerPullRequestCell = {
  mark: string;
  state: string;
  tone: MergeCheckTone;
  reason: string | null;
  target: string;
  evidence: MergeCheckEvidence | null;
};

export type MergeChecksInput = {
  ci: PerPullRequestCell;
  code: PerPullRequestCell;
  conflict: PerPullRequestCell;
};

const CI_TARGET = "このPRのheadコミットのチェック結果";
const PR_EVIDENCE_CI: MergeCheckEvidence = { label: "PRのChecksを開く" };

/** CIのセル */
export function ciCell(state: CiState | "none"): PerPullRequestCell {
  const base = { target: CI_TARGET, evidence: PR_EVIDENCE_CI };
  switch (state) {
    case "success":
      return { ...base, mark: "●", state: "成功", tone: "ok", reason: null };
    case "pending":
      return { ...base, mark: "◷", state: "実行中", tone: "run", reason: null };
    case "failure":
      return { ...base, mark: "■", state: "失敗", tone: "bad", reason: "PRのCIが失敗しています" };
    case "none":
      return { ...base, mark: "–", state: "未実施", tone: "muted", reason: "このPRのheadにチェックの記録がありません" };
    default:
      return { ...base, mark: "？", state: "取得不可", tone: "warn", reason: "CIを取得できませんでした。成功とは扱いません" };
  }
}

const CODE_EVIDENCE: MergeCheckEvidence = { label: "PR詳細を開く" };
const CODE_TARGET = "このPRのAIレビュー（個別PRの判定）";

function codeCellFrom(
  kind: "ok" | "needs-check" | "changes-requested" | "skipped" | "unknown" | "failed" | "pending",
  reason: string | null,
): PerPullRequestCell {
  const base = { target: CODE_TARGET, evidence: CODE_EVIDENCE };
  switch (kind) {
    case "ok":
      return { ...base, mark: "●", state: "問題なし", tone: "ok", reason };
    case "needs-check":
      return { ...base, mark: "▲", state: "要確認", tone: "warn", reason };
    case "changes-requested":
      return { ...base, mark: "■", state: "要修正", tone: "bad", reason };
    case "failed":
      return { ...base, mark: "■", state: "失敗", tone: "bad", reason: reason ?? "レビューの実行が失敗しました" };
    case "pending":
      return { ...base, mark: "◷", state: "実行中", tone: "run", reason };
    case "skipped":
      return { ...base, mark: "⊘", state: "省略", tone: "muted", reason: "低リスクのためレビューを省略（意図的な省略）" };
    default:
      return { ...base, mark: "–", state: "未実施", tone: "muted", reason: "判定の記録がありません" };
  }
}

/** PR詳細・PR一覧・ブランチ画面の行（`PullRequestSummary`）から、CI・コードレビュー・コンフリクトのセルを作る */
export function cellsFromSummary(pullRequest: PullRequestSummary): {
  ci: PerPullRequestCell;
  code: PerPullRequestCell;
  conflict: PerPullRequestCell;
} {
  const aiReview = pullRequest.mergeJudgement?.aiReview;
  const reviewProgress = pullRequest.mergeJudgement?.reviewProgress;
  const verdict = pullRequest.reviewVerdict;
  const freshness = resolveReviewVerdictFreshness({ reviewedSha: verdict?.reviewedSha, headSha: pullRequest.headSha });
  // どのコミットへの判定かは、新旧どちらの判定でも詳細に出す（#5210）
  const codeTarget = verdict?.reviewedSha
    ? `このPRのAIレビュー（判定したコミット ${shortSha(verdict.reviewedSha)}、PRの先頭 ${shortSha(pullRequest.headSha)}）`
    : CODE_TARGET;
  let code: PerPullRequestCell;
  const stopped = pullRequest.mergeJudgement?.reviewStopped;
  if (stopped && isReviewNotRun({ reviewStopped: stopped, reviewedSha: verdict?.reviewedSha, headSha: pullRequest.headSha })) {
    // レビューが走らずに止まった（#5212）。「省略」「古い判定」で済ませず、未実施と言う。
    // レビュー本体が途中で落ちた場合は「失敗」のまま理由を付ける（#5261）
    code = isReviewExecutorFailure(stopped)
      ? codeCellFrom("failed", reviewStoppedReason(stopped))
      : { ...codeCellFrom("unknown", null), mark: "▲", state: "未実施", tone: "warn", reason: reviewStoppedReason(stopped) };
  } else if (verdict && freshness === "stale") {
    // 古い判定は実行中のあいだも「古い」と言う。実行中とだけ出すと、何の結果を待っているのかが読めない
    const notice = buildReviewVerdictFreshnessNotice({
      freshness,
      reviewedSha: verdict.reviewedSha,
      headSha: pullRequest.headSha,
      reviewProgress: reviewProgress ?? (aiReview?.state === "pending" ? "running" : undefined),
    });
    code = {
      ...codeCellFrom("unknown", null),
      mark: "⟳",
      state: "古い判定",
      tone: "muted",
      reason: notice ? notice.parts.map((part) => part.text).join("") : null,
    };
  } else if (aiReview?.state === "pending") {
    code =
      reviewProgress === "queued"
        ? { ...codeCellFrom("pending", "AIレビューは待ち行列に入っていて、まだ始まっていません"), state: "待機中" }
        : codeCellFrom("pending", "AIレビューを実行中です");
  } else {
    const resolved = resolveAiReviewVerdictState(aiReview, verdict);
    code =
      resolved === null
        ? codeCellFrom("unknown", null)
        : codeCellFrom(resolved, resolved === "ok" ? null : (verdict?.reviewLabel ?? AI_REVIEW_VERDICT_LABEL[resolved]));
  }
  code = { ...code, target: codeTarget };

  const closed = pullRequest.merged || pullRequest.state === "closed";
  const conflictBase = {
    target: "このPRとマージ先ブランチの差分の競合（GitHubの判定）",
    evidence: { label: "PR詳細を開く" } as MergeCheckEvidence,
  };
  const conflict: PerPullRequestCell = closed
    ? { ...conflictBase, mark: "⊘", state: "対象外", tone: "muted", reason: "クローズ済み・マージ済みのPRです" }
    : pullRequest.mergeable === false
      ? { ...conflictBase, mark: "■", state: "あり", tone: "bad", reason: "マージ先と競合しています" }
      : pullRequest.mergeable === true
        ? { ...conflictBase, mark: "●", state: "なし", tone: "ok", reason: null }
        : { ...conflictBase, mark: "？", state: "確認中", tone: "warn", reason: "GitHubが競合を計算中です。成功とは扱いません" };

  const ci: PerPullRequestCell = closed
    ? { ...ciCell("unknown"), mark: "⊘", state: "対象外", tone: "muted", reason: "クローズ済み・マージ済みのPRです" }
    : pullRequest.draft
      ? { ...ciCell(pullRequest.ciState), ...(pullRequest.ciState === "unknown" ? { state: "未実施", mark: "–", tone: "muted" as const, reason: "ドラフトのためCIは未実行です" } : {}) }
      : withRequiredChecks(ciCell(pullRequest.ciState), pullRequest);
  return { ci, code, conflict };
}

/**
 * CIは成功でも、必須チェック（ルールセット・ブランチ保護）が成功していなければ「成功」と出さない（#5298）。
 * CI状態は必須のcommit status（`issue-deck/ci-gate`など）を数えないため、それだけを見ると
 * 未報告の必須チェックを待っているPRでも「CI 成功」と出ていた。CI状態そのもの（代表状態・自動修復の判定）は変えず、
 * 表示のセルだけに重ねる。必須チェックはPR詳細の取得時（`blocked`のとき）だけ引くため、一覧では効かない。
 */
function withRequiredChecks(cell: PerPullRequestCell, pullRequest: PullRequestSummary): PerPullRequestCell {
  const unmet = pullRequest.unmetRequiredChecks ?? [];
  if (pullRequest.ciState !== "success" || unmet.length === 0) return cell;
  const detail = describeUnmetRequiredChecks(unmet);
  if (unmet.some((check) => check.state === "failure")) {
    return { ...cell, mark: "■", state: "失敗", tone: "bad", reason: `CIは成功していますが、必須チェックが成功していません: ${detail}` };
  }
  return { ...cell, mark: "◷", state: "必須待ち", tone: "run", reason: `CIは成功していますが、必須チェックの結果を待っています: ${detail}` };
}

const shortSha = (sha: string) => sha.slice(0, 7);

const IOS_PHASE_LABEL: Record<IosPrecheckPhase, string> = {
  success: "成功",
  failure: "失敗",
  running: "検証中",
  waiting: "検証待ち",
};

/**
 * iOS事前検証（`issue-deck/ios-precheck`）の要約から、個別PRの「iOS」項目を作る（#4882）。
 * statusはSHAに付くため、**headに結果が無ければ前回の成功を引き継がず「未実施」**にする。
 * どのコミットにも記録が無い（null）は、対象外か未依頼かを区別できないので「記録なし」と出す。
 */
export function iosPrecheckCheck(input: IosPrecheckInput, options: { closed?: boolean } = {}): MergeCheckItem {
  const base = {
    key: "ios" as const,
    shortLabel: "iOS",
    fullName: "iOS検証（このPRのiOS事前検証）",
    // 結果はPRの指摘・CIの内訳には出ないため、導線を出さない（判定対象のSHAと理由は詳細に出る）
    evidence: null,
  };
  const target = (sha: string) => `このPRのheadコミット${shortSha(sha)}のiOS事前検証（Macでのビルド・テスト）`;
  if (options.closed) {
    return { ...base, mark: "⊘", state: "対象外", tone: "muted", target: "このPRのiOS事前検証", reason: "クローズ済み・マージ済みのPRです" };
  }
  if (input === "loading") {
    return { ...base, mark: "◷", state: "取得中", tone: "muted", target: "このPRのiOS事前検証", reason: "PR詳細を取得しています" };
  }
  if (input === null) {
    return {
      ...base,
      mark: "–",
      state: "記録なし",
      tone: "muted",
      target: "このPRのiOS事前検証",
      reason: "このPRのコミットにiOS検証の記録がありません（iOS検証の対象外か、まだ依頼していません）",
    };
  }
  const head = input.head;
  if (!head) {
    const previous = input.previous;
    return {
      ...base,
      mark: "–",
      state: "未実施",
      tone: "muted",
      target: target(input.headSha),
      reason: previous
        ? `最新のコミットではまだ検証していません。前回の結果は${shortSha(previous.sha)}で${IOS_PHASE_LABEL[previous.phase]}です`
        : "最新のコミットではまだ検証していません",
    };
  }
  const reason = head.description;
  switch (head.phase) {
    case "success":
      return { ...base, mark: "●", state: "成功", tone: "ok", target: target(head.sha), reason };
    case "failure":
      return { ...base, mark: "■", state: "失敗", tone: "bad", target: target(head.sha), reason: reason ?? "iOSのビルド・テストが失敗しました" };
    case "running":
      return { ...base, mark: "◷", state: "検証中", tone: "run", target: target(head.sha), reason };
    default:
      return {
        ...base,
        mark: "▲",
        state: "検証待ち",
        tone: "warn",
        target: target(head.sha),
        reason: reason ?? "Macで検証できる状態を待っています。成功とは扱いません",
      };
  }
}

/** 3項目を、固定の並びで返す */
export function buildMergeChecks(input: MergeChecksInput): MergeCheckItem[] {
  return [
    { key: "ci", shortLabel: "CI", fullName: "CI（個別PRのチェック）", ...input.ci },
    { key: "code", shortLabel: "コード", fullName: "コードレビュー（このPRのAIレビュー）", ...input.code },
    { key: "conflict", shortLabel: "競合", fullName: "コンフリクト", ...input.conflict },
  ];
}
