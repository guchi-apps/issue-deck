import type { PullRequestSummary } from "@/types/pull-request";

/** 実機確認の結果を書く欄の見出し。下書きに入れ、起案した人が埋める */
export const RELEASE_FIX_ISSUE_OBSERVATION_HEADING = "## 実機で確認した内容";

/** 下書きの「対象PR」の行。リリース履歴の行からの起案（`release-fix-issue.ts`）と書式を揃える */
export function formatFixIssueTargetPullRequestLine(reference: string, title: string): string {
  return `- 対象PR: ${reference} ${title}`;
}

/**
 * PR詳細の「修正Issueを起案」の対象か。マージ済みで、リリースPR（develop→main）以外のPR。
 * リリースPRの指摘は検証結果パネルの行ごとの「修正をIssueにする」が受け持つ。
 */
export function showsPullRequestFixIssueButton(
  pullRequest: Pick<PullRequestSummary, "merged" | "kind">,
): boolean {
  return pullRequest.merged && pullRequest.kind !== "release";
}

/**
 * リリース履歴で実機確認したところ、マージ済みのPRの変更が正しく反映されていなかったときに、
 * 修正Issueを起案するための下書き（新規Issue作成ダイアログに差し込む）を作る。
 *
 * **ここでは起票しない。** 立てるかは読んだ人が決める（`buildReleaseVerificationFixIssueDraft`と同じ立場）。
 * 対象PRのブランチは`delete_branch_on_merge=true`で消えているため、既存Issueへ追加対応を頼むのではなく
 * 対象PRを引用した新規Issueとして切り出す。
 */
export function buildPullRequestFixIssueDraft(
  pullRequest: Pick<
    PullRequestSummary,
    "repositoryFullName" | "number" | "title" | "mergedAt" | "linkedIssueNumber"
  >,
): { repositoryFullName: string; title: string; body: string; bodyPrefix: string } {
  const lines = [
    `${pullRequest.repositoryFullName} の #${pullRequest.number} をリリース後に実機で確認したところ、` +
      "意図どおりに反映されていませんでした。",
    "",
    formatFixIssueTargetPullRequestLine(`#${pullRequest.number}`, pullRequest.title),
    ...(pullRequest.linkedIssueNumber !== null ? [`- 元Issue: #${pullRequest.linkedIssueNumber}`] : []),
    ...(pullRequest.mergedAt ? [`- マージ日時: ${pullRequest.mergedAt}`] : []),
    "",
    RELEASE_FIX_ISSUE_OBSERVATION_HEADING,
    "",
  ];

  return {
    repositoryFullName: pullRequest.repositoryFullName,
    title: `#${pullRequest.number} の修正: ${pullRequest.title}`,
    // 前半は入力欄へ入れず、編集不可の固定接頭辞として渡す（Issueからの引き継ぎ作成と同じ。#4347）
    body: "",
    bodyPrefix: lines.join("\n"),
  };
}
