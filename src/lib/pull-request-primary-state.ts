import { DEVELOP_SYNC_STALE_REASON, developSyncDisplayState } from "@/lib/develop-sync-display";
import type { RepairKind } from "@/lib/github/pull-request-repair";
import { repairKindsFor } from "@/lib/github/pull-request-repair";
import {
  isReviewExecutorFailure,
  isReviewNotRun,
  resolveReviewVerdictFreshness,
  reviewProgressLabel,
  reviewRerunNeeded,
  reviewStoppedReason,
  shortSha,
  staleVerdictLabel,
} from "@/lib/github/review-verdict-freshness";
import { deriveAutoMergeOutlook } from "@/lib/pull-request-auto-merge-outlook";
import { deriveMergeHold } from "@/lib/pull-request-merge-hold";
import {
  CI_STATE_LABEL,
  mergeJudgementLabel,
  requiresUserMerge,
} from "@/lib/pull-request-list";
import { isPublishPullRequest } from "@/lib/publish-flow/branch";
import { publicationReasonHeadline } from "@/lib/pull-request-publication";
import type { UnmetRequiredCheck } from "@/lib/github/required-checks";
import type { PullRequestSummary } from "@/types/pull-request";

/**
 * PR一覧・PR詳細が最初に見せる「代表状態と理由」（#4427）。
 *
 * **表示のための要約であって、マージ可否の判定ではない。** マージできるかは従来どおり
 * `canMergeFromDeck`・`mergeWarnings`・確認ダイアログが決める。ここは既に持っている値
 * （CI・レビュー判定・コンフリクト・修復の実行・自動マージ保留）を、人が先に直すべき順に1つへ畳むだけで、
 * 読めない値を成功へ倒さない。
 */
export type PrimaryStateKind =
  | "merged"
  | "closed"
  | "draft"
  | "repairing"
  | "conflict"
  | "ci-failed"
  | "review-findings"
  | "review-not-run"
  | "review-stale"
  | "ci-running"
  | "judging"
  | "merge-held"
  | "release-step"
  | "required-check"
  | "mergeable"
  | "unknown";

export type PrimaryStateTone = "ok" | "bad" | "warn" | "run" | "muted";

export type PrimaryState = {
  kind: PrimaryStateKind;
  /** 短い日本語の状態名 */
  label: string;
  tone: PrimaryStateTone;
  /** 何を待っている・何が問題かの理由 */
  reason: string;
  /** 色に頼らず状態を示す記号 */
  mark: string;
  /** 人が今すぐ操作する必要があるか（待てば進む状態・終端はfalse） */
  needsAction: boolean;
  /** 起動できる自動修正の種類（実際に起動できるものだけ） */
  repairKinds: RepairKind[];
};

const MARK: Record<PrimaryStateTone, string> = { ok: "●", bad: "■", warn: "▲", run: "◷", muted: "–" };

function state(
  kind: PrimaryStateKind,
  label: string,
  tone: PrimaryStateTone,
  reason: string,
  extra: { needsAction?: boolean; repairKinds?: RepairKind[] } = {},
): PrimaryState {
  return {
    kind,
    label,
    tone,
    reason,
    mark: MARK[tone],
    needsAction: extra.needsAction ?? false,
    repairKinds: extra.repairKinds ?? [],
  };
}

const REQUIRED_CHECK_STATE_LABEL: Record<UnmetRequiredCheck["state"], string> = {
  pending: "待機中",
  failure: "失敗",
  missing: "未実行",
};

/**
 * 未成功の必須チェックを「名前（状態: description）」の形で並べる。代表状態とPR詳細のCI表示（#5298）が
 * 同じ文面で出すために1か所へ置く。
 */
export function describeUnmetRequiredChecks(unmet: readonly UnmetRequiredCheck[]): string {
  return unmet
    .map((check) => {
      const base = `${check.name}（${REQUIRED_CHECK_STATE_LABEL[check.state]}`;
      return check.description ? `${base}: ${check.description}）` : `${base}）`;
    })
    .join("、");
}

/**
 * 必須チェック（ルールセット・ブランチ保護）が未成功のPR（#4884）。CI・競合が緑でもGitHubはマージを
 * 拒むため「マージ可能」にしない。待っているチェック名と状態（commit statusならdescription）を理由に出す。
 * 失敗が1件でもあれば人の対応が要る。待機中・未実行だけなら、走るのを待つ状態として出す。
 */
function requiredCheckState(unmet: UnmetRequiredCheck[]): PrimaryState {
  const detail = describeUnmetRequiredChecks(unmet);
  if (unmet.some((check) => check.state === "failure")) {
    return state("required-check", "必須チェック失敗", "bad", `必須チェックが成功していないため、GitHubがマージを拒みます: ${detail}`, {
      needsAction: true,
    });
  }
  return state("required-check", "必須チェック待ち", "run", `必須チェックの成功を待っています。成功するまでマージできません: ${detail}`);
}

/** レビュー判定が今のheadに対するものか。判定が古いときは現在の指摘として扱わない */
function currentReviewKind(pullRequest: PullRequestSummary): "changes-requested" | "needs-check" | null {
  const verdict = pullRequest.reviewVerdict;
  if (!verdict) return null;
  if (resolveReviewVerdictFreshness({ reviewedSha: verdict.reviewedSha, headSha: pullRequest.headSha }) === "stale") {
    return null;
  }
  return verdict.reviewKind === "changes-requested" || verdict.reviewKind === "needs-check"
    ? verdict.reviewKind
    : null;
}

/**
 * いまのコミットの自動レビューが、実行されないまま止まったとき（#5212）。以前の判定があっても無くても出す。
 * 待っても進まないので人の番にし、ここでだけ「判定中」「マージ可能」へ素通りさせない。
 */
function reviewNotRunState(pullRequest: PullRequestSummary): PrimaryState | null {
  const stopped = pullRequest.mergeJudgement.reviewStopped;
  const reviewedSha = pullRequest.reviewVerdict?.reviewedSha;
  if (!stopped || !isReviewNotRun({ reviewStopped: stopped, reviewedSha, headSha: pullRequest.headSha })) return null;
  return state(
    "review-not-run",
    // レビュー本体が途中で落ちた場合は「失敗」と呼ぶ（#5261）。操作（再実行）は未実施と同じ
    isReviewExecutorFailure(stopped) ? "レビュー失敗" : "レビュー未実施",
    "warn",
    `最新のコミット ${shortSha(pullRequest.headSha)} は自動レビューを通っていません。${reviewStoppedReason(stopped)}`,
    { needsAction: true },
  );
}

/**
 * 要修正・要確認の判定が、いまのheadより前のコミットのものだったとき（#5210）。
 *
 * 判定中やマージ可能へ素通りさせると、指摘が直ったのか再レビューを待っているのかが読めない。
 * 待てば進むのは待ち行列・実行中だけで、終わったのに新しい判定が無い・止まっている場合は人の番にする。
 */
function staleReviewState(pullRequest: PullRequestSummary): PrimaryState | null {
  const verdict = pullRequest.reviewVerdict;
  if (!verdict || (verdict.reviewKind !== "changes-requested" && verdict.reviewKind !== "needs-check")) return null;
  if (resolveReviewVerdictFreshness({ reviewedSha: verdict.reviewedSha, headSha: pullRequest.headSha }) !== "stale") {
    return null;
  }
  const progress = pullRequest.mergeJudgement.reviewProgress;
  const kindLabel = verdict.reviewKind === "changes-requested" ? "要修正" : "要確認";
  const moving = progress === "queued" || progress === "running";
  return state(
    "review-stale",
    staleVerdictLabel(progress),
    moving ? "run" : "warn",
    `${kindLabel}の判定は修正前のコミット ${shortSha(verdict.reviewedSha ?? "")} に対するものです（最新 ${shortSha(pullRequest.headSha)}）。再レビュー: ${reviewProgressLabel(progress)}`,
    { needsAction: reviewRerunNeeded(progress) },
  );
}

/**
 * 新方式の公開PR（`release/<番号>`→main）の代表状態（#5900）。CI・競合・修復は公開の工程が見て進めるため、
 * 公開の記録の状態だけで決める。集約CIは版上げ前に必ず赤くなる（`version-tag-check`）ので使わない。
 * 記録が引けないときは、自動で進むとも止まっているとも断定しない。
 */
function publicationPrimaryState(pullRequest: PullRequestSummary): PrimaryState {
  const publication = pullRequest.publication ?? null;
  if (publication?.status === "your_turn") {
    return state("release-step", "公開: あなたの番", "warn", publicationReasonHeadline(publication), { needsAction: true });
  }
  if (publication?.status === "running") {
    return state("release-step", "公開中", "run", "点検・版上げ・本番へのマージは公開画面で自動で進みます");
  }
  return state("release-step", "公開画面で確認", "muted", "このPRは公開の工程が扱います。状況は公開画面で確認してください");
}

export function derivePrimaryState(pullRequest: PullRequestSummary): PrimaryState {
  if (pullRequest.merged) return state("merged", "マージ済み", "muted", "このPRはマージされています");
  if (pullRequest.state === "closed") return state("closed", "クローズ済み", "muted", "マージされずに閉じられています");
  if (pullRequest.draft) return state("draft", "ドラフト", "muted", "ドラフトのためマージできません。詳細で「レビュー可能にする」を押すと、CI・コードレビューが始まります");

  // 公開PRは修復・競合・CIより前に、公開の記録で決める（advanceが自動で解消する競合を「競合あり」と出さない）
  if (isPublishPullRequest(pullRequest)) return publicationPrimaryState(pullRequest);

  const repairKinds = repairKindsFor(pullRequest, pullRequest.mergeable);

  if (pullRequest.repairRun) {
    return state(
      "repairing",
      "修正中",
      "run",
      "自動修正が実行中です。完了すると自動で再検証されます（操作は不要です）",
    );
  }
  if (pullRequest.mergeable === false) {
    return state("conflict", "競合あり", "bad", "マージ先ブランチと競合しています", {
      needsAction: true,
      repairKinds,
    });
  }
  if (pullRequest.ciState === "failure") {
    return state("ci-failed", "CI失敗", "bad", "CIが失敗しています。原因を直してから進めます", {
      needsAction: true,
      repairKinds,
    });
  }
  const reviewNotRun = reviewNotRunState(pullRequest);
  if (reviewNotRun) return reviewNotRun;
  const staleReview = staleReviewState(pullRequest);
  if (staleReview) return staleReview;
  const review = currentReviewKind(pullRequest);
  // 確認事項（#6636）は、答えるまで自動修正も進まないので修復ボタンを出さない
  const openQuestions = pullRequest.reviewVerdict?.openQuestions ?? 0;
  if ((review === "changes-requested" || review === "needs-check") && openQuestions > 0) {
    return state("review-findings", "回答待ち", "warn", `確認が${openQuestions}件あります。指摘タブで選択肢から答えると、指摘を直せます`, {
      needsAction: true,
    });
  }
  if (review === "changes-requested") {
    return state("review-findings", "レビュー指摘", "bad", "自動レビューが要修正と判定しています。指摘を同じPRで直してから進めます", {
      needsAction: true,
      repairKinds,
    });
  }
  // 60分を超えて未マージのdevelop同期PRは、CI実行中・判定中・自動予定でも要確認にする（#5799）
  const developSync = developSyncDisplayState(pullRequest);
  if (developSync === "stale") {
    return state("mergeable", "長時間未マージ", "warn", DEVELOP_SYNC_STALE_REASON, { needsAction: true });
  }
  if (pullRequest.ciState === "pending") {
    return state("ci-running", "CI実行中", "run", "CIの完了を待っています（操作は不要です）");
  }
  if (pullRequest.mergeJudgement.state === "pending") {
    return state(
      "judging",
      "判定中",
      "run",
      `${mergeJudgementLabel(pullRequest.mergeJudgement.step)}です。終わるまでマージできません（操作は不要です）`,
    );
  }
  if (review === "needs-check") {
    return state("review-findings", "レビュー要確認", "warn", "自動レビューが、人の確認が要る点を挙げています（不具合の指摘ではありません）。内容を確かめ、このままマージするか修正するかを選びます", {
      needsAction: true,
      repairKinds,
    });
  }
  // 作成直後の同期PRはチェックがまだ無いことがある。自動で進んでいる扱いにする（#5799）
  if (pullRequest.ciState === "unknown" && developSync !== "progressing") {
    return state("unknown", "CI状態不明", "warn", `${CI_STATE_LABEL.unknown}。成功とは扱いません`, {
      needsAction: true,
    });
  }
  // マージ前の確認より先に出す。確認を済ませて押しても、GitHubが必須チェックで拒むため（#4884）
  const unmet = pullRequest.unmetRequiredChecks ?? [];
  if (unmet.length > 0) {
    return requiredCheckState(unmet);
  }
  const hold = deriveMergeHold(pullRequest);
  if (hold.status === "held") {
    return state("merge-held", "マージ前の確認", "warn", hold.reasons.map((reason) => reason.text).join(" / "), {
      needsAction: requiresUserMerge(pullRequest),
    });
  }
  if (pullRequest.mergeable === null) {
    return state("unknown", "競合を確認中", "warn", "GitHubが競合を計算中です。成功とは扱いません");
  }
  // 自動マージされないPRを「マージ可能」で済ませない（#4952）。判定が終わったのに予約されていない、
  // 判定の記録が無いといったPRは、止める理由が無くても人がマージしない限り残り続ける
  const outlook = deriveAutoMergeOutlook(pullRequest);
  if (outlook?.kind === "manual") {
    return state("mergeable", "手動マージ待ち", "warn", `自動マージされません: ${outlook.reason}`, { needsAction: true });
  }
  // 巡回が自動でマージするdevelop同期PR（#5081・#5799）は、人のマージ待ちに見せない
  if (outlook?.kind === "expected" && developSync === "progressing") {
    return state("mergeable", "自動マージ待ち", "ok", outlook.reason);
  }
  return state(
    "mergeable",
    "マージ可能",
    "ok",
    pullRequest.autoMergeEnabled ? "条件を満たしており、自動マージを待っています" : "CI・競合・レビューに止める理由はありません",
    { needsAction: !pullRequest.autoMergeEnabled },
  );
}
