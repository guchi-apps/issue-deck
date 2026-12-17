/**
 * 本番リリースの処理が作ったIssueの由来（#5844）。一覧の行で、通常のIssueと見分けるバッジに使う。
 *
 * 材料は**本文の目印・定型文だけ**で、DBの列やGitHubのラベルを増やさない（既にあるIssueにもそのまま付く）。
 * 一覧はclosedのIssueの本文を送らない（`src/lib/issues-for-user.ts`）ため、**判定するのはopenのIssueだけ**。
 * 詳細を開いて本文が埋め戻されたclosedの行にだけ後から出る、という食い違いを作らない。
 */

import {
  PUBLICATION_MANUAL_TASK_MARKER_PREFIX,
  PUBLICATION_MANUAL_TASK_REUSED_MARKER,
} from "@/lib/manual-step-prerequisites";

export type ReleaseOriginKind = "post_release" | "fix" | "manual" | "deploy_recovery";

export type ReleaseOrigin = {
  kind: ReleaseOriginKind;
  /** 起点のリリースPR（リリース候補）の番号。本文から読めなければnull */
  releasePrNumber: number | null;
};

export const RELEASE_ORIGIN_KIND_LABEL: Record<ReleaseOriginKind, string> = {
  post_release: "公開後対応",
  fix: "修正",
  manual: "手作業",
  deploy_recovery: "本番復旧",
};

const RELEASE_ORIGIN_KIND_DESCRIPTION: Record<ReleaseOriginKind, string> = {
  post_release: "本番リリースの全体レビューや公開の手続きで「公開後に対応する」とされた作業",
  fix: "本番リリースの候補で「今回直す」とされた修正",
  manual: "本番リリースの公開前に必要な手作業",
  deploy_recovery: "本番デプロイの失敗から起案した復旧",
};

/** 全体レビューの「公開後に対応する」で起票した本文の目印（`release-review-followup.ts`が書く） */
export const RELEASE_REVIEW_FOLLOWUP_MARKER_PREFIX = "<!-- issue-deck:release-review-followup:";

const number = (match: RegExpExecArray | null): number | null => (match ? Number(match[1]) : null);

/** 本文から由来を判定する。本番リリース由来でなければnull */
export function resolveReleaseOrigin(body: string | null | undefined): ReleaseOrigin | null {
  if (!body) return null;
  // 「今回直す」の修正Issue（`releaseFixSeriesMarker`）。本文に元のリリースPRが書かれている
  if (body.includes("<!-- issue-deck-release-fix:")) {
    return { kind: "fix", releasePrNumber: number(/元リリースPR: #(\d+)/.exec(body)) };
  }
  // 全体レビューの「公開後に対応する」。目印の無い過去分は起票時の定型文で判定する
  if (
    body.includes(RELEASE_REVIEW_FOLLOWUP_MARKER_PREFIX) ||
    /リリース候補 #\d+ の全体レビューの指摘 .*本番公開後の作業として対応する/.test(body)
  ) {
    return { kind: "post_release", releasePrNumber: number(/リリース候補 #(\d+) の全体レビューの指摘/.exec(body)) };
  }
  // 新方式の公開フロー（`publish-flow/tasks.ts`）。公開前の手作業と、公開後の作業
  const publicationPr = number(/本番リリース \S+（PR #(\d+)）で起票しました/.exec(body));
  // 使い回した既存のIssueに足した目印は、公開が作ったIssueの印ではない（#6378）
  const filedManual = body.replaceAll(PUBLICATION_MANUAL_TASK_REUSED_MARKER, "").includes(PUBLICATION_MANUAL_TASK_MARKER_PREFIX);
  if (filedManual) return { kind: "manual", releasePrNumber: publicationPr };
  if (body.includes("<!-- issue-deck:publication-followup:")) return { kind: "post_release", releasePrNumber: publicationPr };
  // 本番デプロイの失敗から起案した復旧（`deployRecoverySeriesMarker`）
  if (body.includes("<!-- issue-deck-deploy-recovery-series:")) return { kind: "deploy_recovery", releasePrNumber: null };
  return null;
}

/** 一覧のバッジに出す文言と説明。openのIssueだけを対象にする（先頭の説明を参照） */
export function resolveReleaseOriginBadge(issue: {
  state: string;
  body: string | null | undefined;
}): { label: string; title: string } | null {
  if (issue.state !== "open") return null;
  const origin = resolveReleaseOrigin(issue.body);
  if (!origin) return null;
  const kind = RELEASE_ORIGIN_KIND_LABEL[origin.kind];
  if (origin.kind === "deploy_recovery") {
    return { label: kind, title: `本番リリースの処理が作ったIssue（${RELEASE_ORIGIN_KIND_DESCRIPTION[origin.kind]}）` };
  }
  const ref = origin.releasePrNumber === null ? "リリース" : `リリース #${origin.releasePrNumber}`;
  return {
    label: `${ref}・${kind}`,
    title: `本番リリースの処理が作ったIssue（${origin.releasePrNumber === null ? "" : `リリース候補 #${origin.releasePrNumber} の`}${RELEASE_ORIGIN_KIND_DESCRIPTION[origin.kind]}）`,
  };
}
