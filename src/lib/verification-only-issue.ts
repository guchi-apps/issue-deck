import { isManualStepIssue } from "@/lib/github/approval-labels";
import { RELEASE_LEFTOVER_REASON, resolveReleaseLeftover } from "@/lib/issue-progress";
import { PUBLICATION_MANUAL_TASK_MARKER_PREFIX } from "@/lib/manual-step-prerequisites";
import type { Issue, ReleaseLeftover } from "@/types/issue";

type VerificationSource = Pick<Issue, "title" | "body" | "bodyOmitted" | "labels">;

/** 題の末尾が確認の動詞。「登録・確認する」のような併記は作業を含むので外す */
const ENDS_WITH_VERIFICATION = /(?:確かめる|(?<!・)確認する|測る)$/;
/** 「実機で確かめる: …」のように、確認であることを題の先頭で言うもの */
const STARTS_WITH_VERIFICATION = /^(?:[^\s:：]*で)?(?:確かめる|確認する)[:：]/;
/**
 * 確認の前に別の作業があるもの。順に、連用形＋読点（「反映し、」）・て形（「作って」「入れて」）・
 * 読点の無い「し」（「登録し動作を確認する」）。複合語や副詞にも当たりうるが、作業待ちに残る側へ倒れる。
 * 「について」「として」「対して」「関して」は作業ではないので、「て」まで読んでから除く
 * （動詞の「落として」は作業なので残す）
 */
const HAS_PRECEDING_WORK =
  /[しびりえいきちみ]、|(?:[しっいえけせげべめれ]て(?<!について|(?<!落)として|対して|関して)|んで)(?!いる|いない|も)|[一-龠ァ-ヶー]し(?=[一-龠ァ-ヶ])/;

/**
 * 「動くか確かめるだけ」の手作業Issueか（#6538）。
 *
 * 「ユーザーの作業待ち」は、鍵の登録のようにやらないと機能が使えない作業を見る場所で、確認だけの
 * ものが混ざると埋もれる。専用のラベルは全リポジトリへの配布が要るため、題で見分ける。
 * **言い切れないものは偽にして作業待ちに残す**（作業を見落とさない側へ倒す）。
 *
 * - 公開がcloseを待っている手作業（本文の目印）は、題にかかわらず偽。通知も止めると公開が進まない
 * - 本文を外した版（`bodyOmitted`）は、この目印の有無が分からないので偽
 * - `30.bug`付きは、題が確認でも直す作業が続くので偽
 */
export function isVerificationOnlyIssue(issue: VerificationSource): boolean {
  if (!isManualStepIssue(issue.labels)) return false;
  if (issue.labels.some((label) => label.name === "30.bug")) return false;
  if (issue.bodyOmitted || issue.body?.includes(PUBLICATION_MANUAL_TASK_MARKER_PREFIX)) return false;
  const title = issue.title
    .replace(/^\s*\[手作業\]\s*/, "")
    // 末尾の補足（`(#123)`・`（release/19）`）は判定に使わない
    .replace(/\s*(?:\([^()]*\)|（[^（）]*）)\s*$/, "")
    .trim();
  if (HAS_PRECEDING_WORK.test(title)) return false;
  return ENDS_WITH_VERIFICATION.test(title) || STARTS_WITH_VERIFICATION.test(title);
}

/** 「公開済み・残作業」に並ぶ理由。`verification`＝動作の確認だけが残っている */
export type LeftoverViewReason = ReleaseLeftover | "verification";

export const LEFTOVER_VIEW_REASON: Record<LeftoverViewReason, string> = {
  ...RELEASE_LEFTOVER_REASON,
  verification: "動作の確認のみ",
};

/** 「公開済み・残作業」に並ぶIssueなら理由を返す。一覧・件数・集計APIが同じ判定を使う */
export function resolveLeftoverViewReason(
  issue: Parameters<typeof resolveReleaseLeftover>[0] & VerificationSource,
): LeftoverViewReason | null {
  const leftover = resolveReleaseLeftover(issue);
  if (leftover) return leftover;
  return issue.state === "open" && isVerificationOnlyIssue(issue) ? "verification" : null;
}
