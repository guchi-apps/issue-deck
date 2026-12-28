import { isAnyCloseReasonLabel } from "@/lib/github/issue-close";
import {
  addIssueLabels,
  fetchIssueLabelNames,
  fetchRepositoryLabelNames,
  removeIssueLabel,
} from "@/lib/github/issues-api";

/**
 * クローズ理由ラベルを、今回の1枚だけにする（#6524）。`label`がnullなら前回の分を外すだけ。
 *
 * **クローズより先に呼ぶ。** 後だと`updateIssue`が返すペイロードに反映されず、古いラベルが
 * 次の同期までDBへ残る。
 *
 * **失敗しても投げない。** ラベルの都合でクローズを失敗させない。リポジトリに定義が無い
 * ラベルは付けない（付与エンドポイントがその場で作ってしまう。#1490）。
 */
export async function replaceCloseReasonLabel(
  owner: string,
  repo: string,
  number: number,
  token: string,
  label: string | null,
): Promise<void> {
  try {
    const current = await fetchIssueLabelNames(owner, repo, number, token);
    for (const name of current) {
      if (name !== label && isAnyCloseReasonLabel(name)) {
        await removeIssueLabel(owner, repo, number, token, name);
      }
    }
    if (!label || current.includes(label)) return;
    const defined = await fetchRepositoryLabelNames(owner, repo, token);
    if (defined.has(label)) await addIssueLabels(owner, repo, number, token, [label]);
  } catch (error) {
    console.error(
      `[issue-close-reason] クローズ理由ラベルを更新できませんでした（${owner}/${repo}#${number}）`,
      error,
    );
  }
}
