import { extractReviewConcerns } from "@/lib/github/pull-request-review-comment";
import type { PullRequestReviewCommentContent } from "@/lib/github/pull-request-review-comment";
import { reviewFixSessionUnsupportedReason } from "@/lib/dispatch/review-fix-session";
import {
  isRepairWorkflowMissing,
  repairKindsFor,
  repairUnavailableNotices,
} from "@/lib/github/pull-request-repair";
import {
  isReviewNotRun,
  resolveReviewVerdictFreshness,
  type ReviewRunProgress,
  type ReviewStopped,
} from "@/lib/github/review-verdict-freshness";
import type { PrimaryState } from "@/lib/pull-request-primary-state";
import type {
  PullRequestReviewAcknowledgement,
  PullRequestReviewResponseContext,
  PullRequestSummary,
  SendableReviewFixSessionRoute,
} from "@/types/pull-request";

/**
 * 自動レビューが要修正・要確認と判定したPRで、利用者が次に何を押せばよいか（#4482）。
 *
 * PR詳細の上部（代表状態の下）と指摘タブの対応パネルは、**どちらもこの結果だけから作る**。
 * 片方にだけボタンがある・片方は消えている、という食い違いを作らないため。
 *
 * - `none` … 対応する指摘が無い（LGTM・省略・判定なし・閉じたPR・ドラフト）
 * - `repairing` … 自動修正が走っている。操作は不要
 * - `not-run` … いまのコミットのレビューが実行されないまま止まった（#5212）。以前の判定が無くても出す
 * - `stale` … 判定が前のHEADのもの。新しいHEADの再レビューを待つ（古い指摘を現在の指摘として扱わない）
 * - `acknowledged` … 人が「対応済み」と記録済み（#5159）。未対応扱いをやめ、取り消すまでマージ確認へ進める
 * - `requested` … 現在のHEADへ修正を依頼済み。pushされるとCI・再レビューが走る。操作は不要
 * - `respond` … 利用者が対応を選ぶ。要修正で自動修正が使えれば`autoRepair`、元Issueのセッションへ
 *   渡せれば`request.available=true`と送り先（#5493）。渡せなければ理由・代わりの操作を返す。
 *   依頼に「変更不要」と回答されてpushが無いときもここへ戻し、`noChange`に回答を持つ（#6113）
 */
export type ReviewAction =
  | { kind: "none" }
  | { kind: "repairing" }
  | { kind: "not-run"; verdict: ReviewAttentionKind | null; reviewedSha: string | null; stopped: ReviewStopped }
  | { kind: "stale"; verdict: ReviewAttentionKind; reviewedSha: string | null; progress: ReviewRunProgress | null }
  | { kind: "acknowledged"; verdict: ReviewAttentionKind; recordedBy: string | null }
  | { kind: "requested"; verdict: ReviewAttentionKind; commentUrl: string | null; createdAt: string }
  | {
      kind: "respond";
      verdict: ReviewAttentionKind;
      /** 上部に出す指摘の要点（最大3件）。本文が読めなければ空 */
      concerns: string[];
      /** レビュー本文を読めているか。読めていなければ「再読み込み／GitHubで読む」を出す */
      bodyAvailable: boolean;
      /** 既存の「PRを自動修正」（#4318の系列）を主操作にできるか。要修正だけが対象 */
      autoRepair: boolean;
      /** 自動修正ワークフローが未配布で押せないときの説明（要修正のときだけ） */
      autoRepairUnavailable: string | null;
      request: ReviewFixRequestAvailability;
      /** 依頼済みかを確かめられなかった（送信側の重複判定に任せる） */
      requestLookupFailed: boolean;
      /** 直前の依頼が中止・失敗した（#4639）。同じ画面から再送できる */
      interrupted: PullRequestReviewResponseContext["interruptedFixRequest"];
      /** 依頼に「変更不要」と回答された（#6113）。指摘は解消済みにせず、マージするかを人が決める */
      noChange: PullRequestReviewResponseContext["noChangeFixReply"];
    };

export type ReviewAttentionKind = "changes-requested" | "needs-check";

/**
 * 指摘をAIに直してもらう操作の可否（#5493）。自由文の修正依頼（Actions経由）は#4680で廃止し、
 * 代わりに「Issueのセッションで直す」（元Issueのセッションへ指摘を渡す）を出す。
 * 使えないとき（Issueブランチでない・Issueがクローズ済み・セッションの記録を確かめられない）は、
 * 理由と実際に使える次の操作だけを返す（ボタンも案内も無い状態にしない）。
 */
export type ReviewFixRequestAvailability =
  | { available: true; issueNumber: number; route: SendableReviewFixSessionRoute }
  | {
      available: false;
      reason: string;
      alternative: "draft-fix-issue" | "open-issue";
    };

const ISSUE_BRANCH_PATTERN = /^issue-(\d+)$/;

/** 上部に並べる指摘の要点の上限。多いと原因より先に文章を読ませることになる */
const MAX_CONCERNS = 3;
const MAX_CONCERN_LENGTH = 90;

/**
 * レビュー本文から、上部に出す短い要点を取り出す。「気になった点」以降の箇条書き・番号付きの
 * 行頭だけを拾い、Markdownの装飾を落として切り詰める。拾えなければ空（本文は指摘タブで読む）。
 */
export function summarizeReviewConcerns(body: string): string[] {
  const concerns: string[] = [];
  for (const raw of extractReviewConcerns(body).split("\n")) {
    const match = /^(?:[-*+]|\d+[.)])\s+(.+)$/.exec(raw);
    if (!match) continue;
    const text = match[1]
      .replace(/\*\*|__|`/g, "")
      .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
      .trim();
    if (!text) continue;
    concerns.push(text.length > MAX_CONCERN_LENGTH ? `${text.slice(0, MAX_CONCERN_LENGTH - 1)}…` : text);
    if (concerns.length >= MAX_CONCERNS) break;
  }
  return concerns;
}

export function deriveReviewAction(params: {
  pullRequest: PullRequestSummary;
  /** PR詳細のコメントから選んだレビュー本文。詳細を読み込む前・記録が無ければnull */
  review: PullRequestReviewCommentContent | null;
  /** PR詳細APIの`reviewResponse`。読み込む前・古い応答ではundefined */
  context: PullRequestReviewResponseContext | null | undefined;
  /** PR詳細APIの`reviewAcknowledgement`（#5159）。記録が無い・読み込む前はnull/undefined */
  acknowledgement?: PullRequestReviewAcknowledgement | null;
}): ReviewAction {
  const { pullRequest, review, context, acknowledgement } = params;
  const verdict = pullRequest.reviewVerdict?.reviewKind;
  if (pullRequest.merged || pullRequest.state !== "open" || pullRequest.draft) return { kind: "none" };
  const attention = verdict === "changes-requested" || verdict === "needs-check" ? verdict : null;
  const reviewedSha = pullRequest.reviewVerdict?.reviewedSha ?? null;
  const stopped = pullRequest.mergeJudgement.reviewStopped;
  // 修復中はpushで新しいレビューが起きるので、未実施より修復中を優先する
  if (!pullRequest.repairRun && stopped && isReviewNotRun({ reviewStopped: stopped, reviewedSha, headSha: pullRequest.headSha })) {
    return { kind: "not-run", verdict: attention, reviewedSha, stopped };
  }
  if (attention === null) return { kind: "none" };
  if (pullRequest.repairRun) return { kind: "repairing" };

  if (resolveReviewVerdictFreshness({ reviewedSha, headSha: pullRequest.headSha }) === "stale") {
    return { kind: "stale", verdict: attention, reviewedSha, progress: pullRequest.mergeJudgement.reviewProgress ?? null };
  }

  if (acknowledgement) {
    return { kind: "acknowledged", verdict: attention, recordedBy: acknowledgement.recordedBy };
  }

  if (context?.currentFixRequest) {
    return {
      kind: "requested",
      verdict: attention,
      commentUrl: context.currentFixRequest.commentUrl,
      createdAt: context.currentFixRequest.createdAt,
    };
  }

  const repairKinds = repairKindsFor(pullRequest, pullRequest.mergeable);
  const reviewRepair = repairKinds.includes("review");
  const reviewWorkflowMissing = reviewRepair && isRepairWorkflowMissing(pullRequest.repairWorkflowAvailability, "review");

  const bodyAvailable = review !== null && !review.isStale;
  return {
    kind: "respond",
    verdict: attention,
    concerns: bodyAvailable ? summarizeReviewConcerns(review.body) : [],
    bodyAvailable,
    autoRepair: reviewRepair && !reviewWorkflowMissing,
    autoRepairUnavailable: reviewWorkflowMissing
      ? (repairUnavailableNotices(["review"], pullRequest.repairWorkflowAvailability)[0] ?? null)
      : null,
    request: resolveRequestAvailability(pullRequest, context),
    requestLookupFailed: context?.fetchFailed ?? false,
    interrupted: context?.interruptedFixRequest ?? null,
    noChange: context?.noChangeFixReply ?? null,
  };
}

function resolveRequestAvailability(
  pullRequest: PullRequestSummary,
  context: PullRequestReviewResponseContext | null | undefined,
): ReviewFixRequestAvailability {
  const match = ISSUE_BRANCH_PATTERN.exec(pullRequest.headRef);
  if (!match) {
    return {
      available: false,
      reason: `${pullRequest.headRef} は issue-<番号> ブランチではないため、Issueのセッションへ修正を依頼できません。`,
      alternative: "draft-fix-issue",
    };
  }
  const issueNumber = Number(match[1]);
  if (context?.linkedIssueClosed) {
    return {
      available: false,
      reason: `Issue #${issueNumber} はクローズ済みのため、ここからは依頼できません。Issueを再オープンするか、修正Issueを起案してください。`,
      alternative: "draft-fix-issue",
    };
  }
  if (context?.reviewFixRoute?.kind === "unsupported") {
    return {
      available: false,
      reason: reviewFixSessionUnsupportedReason(issueNumber),
      alternative: "open-issue",
    };
  }
  if (context?.reviewFixRoute) {
    return { available: true, issueNumber, route: context.reviewFixRoute };
  }
  return {
    available: false,
    reason: `Issue #${issueNumber} のセッションの状態を確かめられませんでした。画面を更新するか、Issue #${issueNumber} の詳細からセッションを開いて指摘を伝えてください。`,
    alternative: "open-issue",
  };
}

/**
 * 代表状態へ「依頼済み」を重ねる。代表状態（`derivePrimaryState`）は一覧と共通でPRの要約しか
 * 見ないため、Issueのコメントにある依頼はPR詳細でだけ分かる。**依頼済みでも解消済みにはしない**
 * ——新しいHEADのCI・再レビューの結果が出るまでは「修正を依頼済み」で待つ。
 */
export function applyReviewAction(primary: PrimaryState, action: ReviewAction): PrimaryState {
  if (primary.kind === "review-findings" && action.kind === "acknowledged") {
    return {
      ...primary,
      label: "指摘は対応済みと記録済み",
      tone: "ok",
      mark: "●",
      reason: `自動レビューの指摘を${action.recordedBy ? `${action.recordedBy}が` : ""}対応済みと記録しました。新しいコミットで再レビューされると記録は引き継がれません`,
      needsAction: false,
      repairKinds: [],
    };
  }
  // 「変更不要」の回答（#6113）。利用者の番なので`needsAction`と色は判定のまま残し、
  // 自動修正は主操作から下げる（指摘タブの対応パネルからは引き続き起動できる）
  if (primary.kind === "review-findings" && action.kind === "respond" && action.noChange) {
    return {
      ...primary,
      label: "変更不要と回答されました",
      reason: "修正依頼に、コードの変更は不要と回答されました（pushはありません）。回答を確かめて、マージするかを選びます",
      repairKinds: [],
    };
  }
  if (primary.kind !== "review-findings" || action.kind !== "requested") return primary;
  return {
    ...primary,
    label: "修正を依頼済み",
    tone: "run",
    mark: "◷",
    reason: "AIへ同じPRの修正を依頼しました。pushされるとCI・再レビューが自動で走り、結果がそろうまで解消済みにはしません（操作は不要です）",
    needsAction: false,
    repairKinds: [],
  };
}
