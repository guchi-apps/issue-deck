import { DEVELOP_SYNC_STALE_REASON, developSyncDisplayState } from "@/lib/develop-sync-display";
import { isReviewNotRun, reviewStoppedReason } from "@/lib/github/review-verdict-freshness";
import { deriveMergeHold } from "@/lib/pull-request-merge-hold";
import { isSystemBranch } from "@/lib/system-branch";
import type { PullRequestSummary } from "@/types/pull-request";

export { SYSTEM_BRANCH_PREFIXES, isSystemBranch } from "@/lib/system-branch";

/**
 * - `scheduled` … GitHubのAuto-mergeが予約済み。必須チェックが通れば自動でマージされる
 * - `expected` … 判定・CIの途中。止める理由が出なければ予約される見込み
 * - `manual` … 自動マージされない。人がマージする
 * - `excluded` … 専用の経路（リリース・タグ配布など）がマージするPR
 */
export type AutoMergeOutlookKind = "scheduled" | "expected" | "manual" | "excluded";

export type AutoMergeOutlook = {
  kind: AutoMergeOutlookKind;
  /** 帯の見出し（「予約済み」など） */
  label: string;
  /** 理由と、次に何が起きるか・何をするか */
  reason: string;
};

const LABEL: Record<AutoMergeOutlookKind, string> = {
  scheduled: "予約済み",
  expected: "予定",
  manual: "されません",
  excluded: "対象外",
};

function outlook(kind: AutoMergeOutlookKind, reason: string): AutoMergeOutlook {
  return { kind, label: LABEL[kind], reason };
}

export function releaseAutoFixReason(candidatePrNumber: number): string {
  return `自動修正中（リリース候補 #${candidatePrNumber} の修正を自動で続けています）。人の確認待ちではありません。止まったときだけ確認待ちになります`;
}

/**
 * マージ待ちのPRが自動マージされるかを、一覧・詳細が既に持っている値から導く（#4952）。
 *
 * **判定を再実装しない。** 結論は`claude-review-develop.yml`がGitHubのAuto-merge（`autoMergeEnabled`）と
 * 対応Issue・PRの`00.check-user`に書くので、それと判定ジョブの進み具合・失敗だけを読む。判定が終わったのに
 * 予約されていないPRは、理由が読めなくても「されません」と言い切る（「止める理由はありません」で放置させない）。
 * 開いていない・draftのPR、develop以外へ向かうPR（リリースPRを除く）はnull。
 */
export function deriveAutoMergeOutlook(pullRequest: PullRequestSummary): AutoMergeOutlook | null {
  if (pullRequest.state !== "open" || pullRequest.merged || pullRequest.draft) return null;
  if (pullRequest.kind === "release") {
    return outlook("manual", "develop→mainのリリースPRは、人がマージします");
  }
  if (pullRequest.baseRef !== "develop") return null;
  // 本番公開後のdevelop同期PR（#5081・#5799）。60分を超えたら、自動の予定があっても要確認にする
  const developSync = developSyncDisplayState(pullRequest);
  if (developSync === "stale") {
    return { kind: "manual", label: "要確認", reason: DEVELOP_SYNC_STALE_REASON };
  }
  if (pullRequest.autoMergeEnabled) {
    return outlook("scheduled", "必須チェックが通るとdevelopへ自動でマージされます（操作は不要です）");
  }
  const sync = pullRequest.developSyncAutoMerge;
  if (sync?.status === "held") {
    return outlook("manual", `本番公開後のdevelop同期PRです。${sync.reason}。内容を確認し、問題なければマージコミットでマージします`);
  }
  if (developSync === "progressing") {
    const detail = sync ? `: ${sync.reason}` : "";
    return outlook("expected", `本番公開後のdevelop同期PRです。巡回が条件を確かめて自動でマージします（操作は不要です）${detail}`);
  }
  // 確認ラベル・レビューの停止や失敗がある同期PRは、下の通常の判定でその理由を出す
  if (developSync === null && (pullRequest.kind === "version-bump" || isSystemBranch(pullRequest.headRef))) {
    return outlook("excluded", "リリース・配布用のPRです。リリースの流れの中で専用の経路がマージします");
  }

  const stopped = pullRequest.mergeJudgement.reviewStopped;
  if (stopped && isReviewNotRun({ reviewStopped: stopped, reviewedSha: pullRequest.reviewVerdict?.reviewedSha, headSha: pullRequest.headSha })) {
    return outlook("manual", `${reviewStoppedReason(stopped)}。PR詳細の「AIレビューを再実行」でやり直せます`);
  }
  const failed = pullRequest.mergeJudgement.failedJobs ?? [];
  if (failed.includes("review-provider")) {
    return outlook("manual", "レビュー担当を決めるジョブが失敗し、レビューと自動マージが止まっています。PR詳細の「AIレビューを再実行」でやり直せます");
  }
  if (failed.includes("claude-review") || failed.includes("codex-review")) {
    return outlook("manual", "自動レビューが失敗したため、自動マージされません。内容を確認してマージします");
  }
  if (failed.includes("auto-merge")) {
    return outlook("manual", "自動マージの予約に失敗しました。判定ログを確認し、内容を確かめてマージします");
  }

  if (developSync !== null) {
    const hold = deriveMergeHold(pullRequest);
    const reason =
      hold.status === "held"
        ? hold.reasons.map((r) => r.text).join(" / ")
        : "競合・CIの失敗・レビューの指摘があるため、内容を確認してください";
    return outlook("manual", reason);
  }

  // 開いた直後は判定のcheck-runがまだ無い。CIが走っている間は、判定が始まる前として扱う
  if (pullRequest.mergeJudgement.state === "unknown" && pullRequest.ciState === "pending") {
    return outlook("expected", "CIと自動マージの判定が終わり、止める理由が出なければ自動マージを予約します");
  }
  const hold = deriveMergeHold(pullRequest);
  // 「修正を自動で続ける」が動いている間、系列が止まったときに付けた確認待ちが残っていても人の番ではない（#5138）。
  // 系列は再開・公開承認待ちへの遷移で印を外す。レビューの要修正など、確認待ち以外の理由はそのまま出す
  const autoFix = pullRequest.releaseAutoFix;
  if (autoFix && hold.status === "held" && hold.reasons.every((reason) => reason.kind === "check-user")) {
    return outlook("expected", releaseAutoFixReason(autoFix.candidatePrNumber));
  }
  if (hold.status === "held") {
    return outlook("manual", hold.reasons.map((reason) => reason.text).join(" / "));
  }
  if (pullRequest.mergeJudgement.state === "pending") {
    return outlook("expected", "判定で止める理由が出なければ、自動マージを予約します");
  }
  if (pullRequest.mergeJudgement.state === "unknown") {
    return outlook("manual", "自動マージの判定の記録が見つかりません。判定が動いていないため、内容を確認してマージします");
  }
  return outlook("manual", "判定は終わりましたが、自動マージは予約されませんでした。判定ログで理由を確認できます");
}
