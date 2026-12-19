import {
  formatFixIssueTargetPullRequestLine,
  RELEASE_FIX_ISSUE_OBSERVATION_HEADING,
} from "@/lib/github/pull-request-release-fix-issue";
import { resolveReleasePullRequestId } from "@/lib/release-history";

/** GitHubのタイトル上限（256文字）より手前で切る。版の説明の行は長いことがある */
const TITLE_MAX = 200;

/**
 * リリース履歴の1行の「修正のIssueを作成する」（#6388）で開く起票画面の下書き。
 * 書式はPR詳細の「修正Issueを起案」（`buildPullRequestFixIssueDraft`）に揃える。
 *
 * **ここでは起票しない。** 立てるかは読んだ人が決める。
 */
export function buildReleaseLineFixIssueDraft({
  repoFullName,
  tagName,
  carriedFrom,
  lineKey,
  text,
}: {
  repoFullName: string;
  /** 本番へ出た版 */
  tagName: string;
  /** 失敗版から引き継いだ行の、引き継ぎ元の版 */
  carriedFrom?: string;
  lineKey: string;
  text: string;
}): { repositoryFullName: string; title: string; body: string; bodyPrefix: string } {
  const pullRequestId = resolveReleasePullRequestId(lineKey, repoFullName);
  const reference = pullRequestId?.startsWith(`${repoFullName}#`)
    ? pullRequestId.slice(repoFullName.length)
    : pullRequestId;
  const name = reference ? stripTrailingReference(text, reference) : text.trim();
  const title = reference ? `${reference} の修正: ${name}` : `${name}の修正`;

  const lines = [
    `${repoFullName} の ${tagName} を実機で確認したところ、意図どおりに反映されていませんでした。`,
    "",
    ...(carriedFrom ? [`- 本番へ出た版: ${tagName}`, `- 引き継ぎ元の版: ${carriedFrom}`] : []),
    reference ? formatFixIssueTargetPullRequestLine(reference, name) : `- 対象の変更: ${name}`,
    "",
    RELEASE_FIX_ISSUE_OBSERVATION_HEADING,
    "",
  ];

  return {
    repositoryFullName: repoFullName,
    title: title.length > TITLE_MAX ? `${title.slice(0, TITLE_MAX - 1)}…` : title,
    body: "",
    bodyPrefix: lines.join("\n"),
  };
}

/** 文面の末尾に同じPR番号が付いている（`… #259`・`…（#259）`）と二重になるので落とす */
function stripTrailingReference(text: string, reference: string): string {
  const trimmed = text.trim();
  const number = reference.slice(reference.lastIndexOf("#"));
  for (const suffix of [`（${number}）`, `(${number})`, ` ${number}`]) {
    if (trimmed.endsWith(suffix)) return trimmed.slice(0, -suffix.length).trim();
  }
  return trimmed;
}
