/**
 * リリース修正のPR（修正系列 #4317）がdevelopとコンフリクトしたときの扱い（#5865）。**純関数だけ**を置く。
 *
 * 修正PRはコンフリクトの自動解消に掛けない。解消のコミットでPRの先端が変わると内部確認（#4410）が無効になり、
 * developだけにある変更へ依存する解消をされると、候補への取り込み（`cherry-pick -m 1`）が衝突するため。
 * 代わりに修正の担当へ、取り込めることを確かめながら解消する手順を知らせる。
 */

/** 同じPRの同じ先端へ2回知らせないための目印（進行中の系列の担当へ知らせたもの） */
export function releaseFixConflictMarker(headSha: string): string {
  return `<!-- issue-deck-release-fix-conflict:${headSha} -->`;
}

/**
 * 止まった・終わった系列向けの知らせの目印（#5886）。進行中向けと分けないと、進行中に知らせた先端のまま系列が
 * 止まったとき、扱いの判断を求める知らせが重複とみなされて出ない
 */
export function inactiveReleaseFixConflictMarker(headSha: string): string {
  return `<!-- issue-deck-release-fix-conflict-inactive:${headSha} -->`;
}

const INACTIVE_NOTICE_TEXT = "このIssueの修正系列は停止・終了しているため";

/** この先端について、止まった・終わった系列向けの知らせを出し済みか。目印を分ける前の知らせは本文で見分ける */
export function hasInactiveReleaseFixConflictNotice(bodies: readonly (string | null | undefined)[], headSha: string): boolean {
  const marker = inactiveReleaseFixConflictMarker(headSha);
  const legacy = releaseFixConflictMarker(headSha);
  return bodies.some((body) => !!body && (body.includes(marker) || (body.includes(legacy) && body.includes(INACTIVE_NOTICE_TEXT))));
}

export function buildReleaseFixConflictComment(input: {
  issueNumber: number;
  fixPrNumber: number;
  releasePrNumber: number;
  headSha: string;
  /** 内部確認を求める系列か */
  internalReview: boolean;
  /** 担当セッションの起動を受け付けたか。falseは人が伝える必要がある */
  recalled: boolean;
}): string {
  const redo = input.internalReview
    ? "解消をpushするとPRの先端が変わり、いままでの内部確認は使えなくなります。**独立レビューとテストをやり直し**、同じ内容で完了させてください（担当は`claim`で取り直します）。"
    : "解消後はテストをやり直してください。";
  return [
    `修正PR #${input.fixPrNumber} がdevelopとコンフリクトしています。リリース候補の修正PRは**コンフリクトを自動解消しません**（内部確認が無効になり、候補への取り込みも失敗しうるため。#5865）。`,
    input.recalled
      ? "担当セッションの起動を受け付けました。このコメントの手順で解消してください。"
      : `**担当セッションは自動で呼び戻せていません**（動作中、または起動できる状態にありません）。担当セッションへ「#${input.issueNumber} のコメントを読んで対応して」と伝えてください。`,
    "## 解消の手順",
    [
      `1. 解消中に自動マージされないよう、PRをドラフトへ戻す: \`gh pr ready ${input.fixPrNumber} --undo\``,
      `2. \`issue-${input.issueNumber}\`ブランチで \`git fetch origin develop && git merge origin/develop\`。**解消は修正の差分に必要な範囲に限り、developだけにある変更へ依存する書き換えをしない**`,
      `3. コミットしたあと、凍結した候補へ取り込めることを試す（作業ツリーは変わらない）: \`git fetch origin pull/${input.releasePrNumber}/head && git merge-tree --write-tree --merge-base=origin/develop FETCH_HEAD HEAD\``,
      "4. 3が終了コード0以外なら取り込みも衝突します。**マージへ進めず**ドラフトのまま止め、衝突するファイルと必要そうな先行PRを報告して、`00.check-user`と`01.check-blocked`を付けて判断を仰ぐ",
      `5. 3が終了コード0ならpushする。${redo}`,
      `6. そろったら \`gh pr ready ${input.fixPrNumber}\` でレビュー待ちへ戻す。このコメントで付いた\`00.check-user\`・\`01.check-blocked\`は外す`,
    ].join("\n"),
    releaseFixConflictMarker(input.headSha),
  ].join("\n\n");
}

/** 止まった・終わった系列の修正PRがコンフリクトしたときの知らせ（#5875）。取り込まないので、解消の手順ではなく扱いの判断を求める */
export function buildInactiveReleaseFixConflictComment(input: { fixPrNumber: number; headSha: string }): string {
  return [
    `修正PR #${input.fixPrNumber} がdevelopとコンフリクトしています。リリース候補の修正PRは**コンフリクトを自動解消しません**（#5865）。`,
    `${INACTIVE_NOTICE_TEXT}、このPRが候補へ取り込まれることもありません。次のどちらかを判断してください。`,
    [
      "- 変更が不要なら、PRと修正Issueを閉じる",
      "- developへ入れたい場合は、担当セッションで`git merge origin/develop`して解消し、テストをやり直してpushする",
    ].join("\n"),
    inactiveReleaseFixConflictMarker(input.headSha),
  ].join("\n\n");
}
