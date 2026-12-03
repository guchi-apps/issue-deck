import { RELEASE_REVIEW_FOLLOWUP_MARKER_PREFIX } from "@/lib/release-origin";

/**
 * 全体レビューの「公開後に対応する」で作る追跡Issueを、二重に作らないための判定（#5844）。**純関数だけ**を置く。
 *
 * #5836・#5837は、別々の指摘にAIの推奨が同じ題を付けたため、同じ作業のIssueが2件立った。起票の前に、
 * 同じ系列の判断記録が指す追跡Issueを候補として次の順で選ぶ。
 *
 * 1. 同じ指摘（別IDで呼ばれていた分を含む）の追跡先がopenなら、それを使う。本文に既にあるので書き足さない
 * 2. 題が同じで、openかつ未着手（進捗が`Ready`か未設定）なら、本文へ指摘を書き足して使う
 * 3. 題が同じでも着手済みなら、新しく作って元のIssueへ本文からリンクする。実装中・developマージ済みの
 *    Issueへ書き足しても、走っているセッションには届かず、そのままリリースでcloseされて指摘の追跡が消えるため
 */

export type FollowUpCandidate = {
  number: number;
  /** 判断記録でこのIssueへ関連付けた指摘のID */
  findingIds: readonly string[];
  /** GitHubから読んだ今の状態・題・本文 */
  state: "open" | "closed";
  title: string;
  body: string;
  /** DBの進捗（Project Status）。行が無い・未設定はnull */
  projectStatus: string | null;
};

export type FollowUpChoice =
  | { kind: "reuse"; number: number; append: boolean }
  | { kind: "create"; startedSameTitle: number | null };

/** 受け持つ指摘の目印。本文に置き、同じ指摘が載っているかを本文から判定できるようにする */
export function releaseReviewFollowUpMarker(findingId: string): string {
  return `${RELEASE_REVIEW_FOLLOWUP_MARKER_PREFIX}${findingId} -->`;
}

/** 題の比較用。全角半角・空白・句読点・括弧の揺れを除く */
export function normalizeFollowUpTitle(title: string): string {
  return title
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s。、，．,.・:：;；!！?？「」『』()（）[\]【】"'`]/g, "");
}

const isNotStarted = (status: string | null) => status === null || status === "Ready";

export function chooseFollowUpIssue(
  candidates: readonly FollowUpCandidate[],
  input: { findingIds: readonly string[]; title: string },
): FollowUpChoice {
  const open = candidates.filter((c) => c.state === "open");
  const sameFinding = open.find(
    (c) =>
      c.findingIds.some((id) => input.findingIds.includes(id)) ||
      input.findingIds.some((id) => c.body.includes(releaseReviewFollowUpMarker(id))),
  );
  if (sameFinding) return { kind: "reuse", number: sameFinding.number, append: false };

  const key = normalizeFollowUpTitle(input.title);
  if (key === "") return { kind: "create", startedSameTitle: null };
  const sameTitle = open.filter((c) => normalizeFollowUpTitle(c.title) === key);
  const notStarted = sameTitle.find((c) => isNotStarted(c.projectStatus));
  if (notStarted) return { kind: "reuse", number: notStarted.number, append: true };
  return { kind: "create", startedSameTitle: sameTitle[0]?.number ?? null };
}

export type FollowUpFinding = {
  prNumber: number;
  findingId: string;
  findingTitle: string;
  timing: string | null;
  reason: string;
};

/** 新しく作る追跡Issueの本文 */
export function buildFollowUpIssueBody(finding: FollowUpFinding, startedSameTitle: number | null): string {
  return [
    "## 目的",
    `リリース候補 #${finding.prNumber} の全体レビューの指摘 ${finding.findingId}「${finding.findingTitle}」を、本番公開後の作業として対応する。`,
    "",
    "## 背景",
    `全体レビューの指摘に対して、ユーザーが「公開後に対応する」と判断した（実施時期: ${finding.timing}）。`,
    "",
    `判断の理由: ${finding.reason}`,
    "",
    "## 関連",
    `- リリース候補: #${finding.prNumber}`,
    ...(startedSameTitle !== null
      ? [`- 同じ題の #${startedSameTitle} は着手済みのため、この指摘は別のIssueとして起票した`]
      : []),
    "",
    releaseReviewFollowUpMarker(finding.findingId),
  ].join("\n");
}

/** 未着手の追跡Issueへ、別の指摘を書き足した本文 */
export function appendFollowUpFinding(body: string, finding: FollowUpFinding): string {
  return [
    body.trimEnd(),
    "",
    "---",
    "",
    "## 追加の指摘",
    `リリース候補 #${finding.prNumber} の全体レビューの指摘 ${finding.findingId}「${finding.findingTitle}」も、このIssueで公開後に対応する（実施時期: ${finding.timing}）。`,
    "",
    `判断の理由: ${finding.reason}`,
    "",
    releaseReviewFollowUpMarker(finding.findingId),
  ].join("\n");
}
