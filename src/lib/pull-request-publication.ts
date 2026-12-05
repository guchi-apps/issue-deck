import { isPublishBranch } from "@/lib/publish-flow/branch";
import type { PullRequestPublicationState } from "@/types/pull-request";

/**
 * 新方式の公開PR（`release/<番号>`→main。#5713）をPR一覧でどう見せるか（#5900）。画面・サーバーの両方から読む。
 *
 * 公開PRのCI・マージは公開の工程（`publish-flow/advance.ts`）が見て進める。PR一覧の集約CI（全チェックの
 * まとめ）は、版上げ前は`version-tag-check`が必ず落ちるため赤になり、公開画面の点検と食い違う。そこで
 * 公開PRは公開の記録（`Publication`）の状態だけで見せる。進行中はマージ待ちに出さず、あなたの番のときだけ
 * 止まった理由を付けて出す。
 */
export function isPublishPullRequest(pullRequest: { baseRef: string; headRef: string }): boolean {
  return pullRequest.baseRef === "main" && isPublishBranch(pullRequest.headRef);
}

/** 公開があなたの番で止まっているか。マージ待ち・ベルへ出す条件 */
export function isPublicationWaitingForUser(pullRequest: {
  baseRef: string;
  headRef: string;
  publication?: PullRequestPublicationState | null;
}): boolean {
  return isPublishPullRequest(pullRequest) && pullRequest.publication?.status === "your_turn";
}

/** あなたの番の理由の1行目。理由が無い記録でも空にしない */
export function publicationReasonHeadline(publication: PullRequestPublicationState): string {
  const first = publication.reason?.split("\n").find((line) => line.trim() !== "")?.trim();
  return first ?? "公開が止まっています。公開画面で続け方を選んでください";
}

export function publicationKey(repositoryFullName: string, pullRequestNumber: number): string {
  return `${repositoryFullName}#${pullRequestNumber}`;
}
