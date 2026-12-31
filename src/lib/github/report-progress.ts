import { db } from "@/lib/db";
import { importIssueByNumber } from "@/lib/github/issue-import";
import {
  dispatchKnowledgePromotion,
  isPromotionTriggerStatus,
} from "@/lib/github/knowledge-promotion-dispatch";
import {
  getProgressStatusDef,
  matchProjectStatus,
  type ProgressStatusKey,
} from "@/lib/issue-progress";
import type { ProgressReportFailureReason } from "@/lib/progress-report-message";

/**
 * 進捗の変化をDB（`Issue.projectStatus`）へ書き込む（#991 Phase 2・#6670）。
 *
 * **進捗の正はこの列だけ。** 以前はGitHub Projects v2のStatusが正で、DBはその写しだった。
 * 実行基盤（GitHub Actions・ミニPC・VS Code・Claudeアプリ）は進捗を直接書かず、ここへ報告する。
 * 設計の一次情報源は docs/progress-status-architecture.md。
 */

/**
 * 報告の結果。呼び出し側は失敗しても処理を止めない前提のため、理由を返して判断材料にする。
 * 理由ごとの意味と画面表示用の日本語は`@/lib/progress-report-message`にある
 * （画面から呼ぶ経路がこのモジュール＝`db`込みをimportせずに済むよう分けている）。
 */
export type ProgressReportResult =
  | { applied: true; from: string | null; to: string }
  | { applied: false; reason: ProgressReportFailureReason };

/** 読んでから書くまでの間に他の更新が入ったとき、読み直して判定し直す回数の上限 */
const MAX_ATTEMPTS = 5;

/**
 * 報告されたIssueの進捗を書き込む。
 *
 * **判定に使った値を更新の条件に含める**（compare-and-set）。同じIssueへの報告やcloseが
 * 同時に来ても、古い値で判断した側は0件更新になり、読み直して判定からやり直す。
 */
export async function reportProgressStatus(params: {
  repositoryFullName: string;
  issueNumber: number;
  status: ProgressStatusKey;
  /**
   * 指定すると、**現在の進捗がこの中にあるときだけ書き込む**（#1856）。
   * close起点の終端への遷移のように「特定の段階にいるものだけを動かす」報告で使う。
   */
  onlyFrom?: readonly ProgressStatusKey[];
}): Promise<ProgressReportResult> {
  const repository = await db.repository.findFirst({
    where: { fullName: params.repositoryFullName },
    include: { installation: true },
  });
  if (!repository) return { applied: false, reason: "unknown_repository" };

  const targetStatus = getProgressStatusDef(params.status).projectStatus;

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const issue = await db.issue.findUnique({
      where: { repositoryId_number: { repositoryId: repository.id, number: params.issueNumber } },
      select: { id: true, state: true, projectStatus: true },
    });

    if (!issue) {
      // 行が無い＝現在の進捗が存在しないので、どの`onlyFrom`にも一致しない
      if (params.onlyFrom) return { applied: false, reason: "status_mismatch" };
      // 起票直後で、`issues` Webhookより先に報告が届いた場合。取り込んでから読み直す
      const imported = await importIssueByNumber(repository, params.issueNumber);
      if (imported === null) return { applied: false, reason: "not_in_project" };
      continue;
    }

    // closedなIssueの進捗は終端（`Done`・`Closed`）以外へ動かさない（#1348・#1856）。
    //
    // `Done`でcloseされた後も、同じブランチ（issue-<番号>）からdevelopへPRがマージされると
    // issue-labels.ymlのdevelop-pr-mergedがブランチ名だけを見て`develop`を報告するため、
    // closedのまま進捗が`Develop`へ巻き戻る。**この状態からは二度と`Done`へ戻れない。**
    // 一括遷移の対象を引く`queryIssuesByProgressStatus`はopenなIssueしか返さず、以降の
    // リリースが何度走ってもこのIssueを拾わないため、画面の「本番へ反映する内容」に
    // 恒久的に残り続ける（#1181が実際にこうなった）。
    //
    // `done`を通すのは、main-pr-mergedが「closeしてから`done`を報告する」順序で
    // 動いているため（.github/workflows/reusable-issue-labels.yml）。ここで一律に弾くと
    // 正規のDone遷移そのものが書き込めなくなる。`closed`（対応終了）も同じで、close起点の
    // 終端への遷移（#1856）は定義上closedなIssueに対してしか起きない。
    if (issue.state === "CLOSED" && params.status !== "done" && params.status !== "closed") {
      return { applied: false, reason: "issue_closed" };
    }

    if (params.onlyFrom) {
      const current = issue.projectStatus ? matchProjectStatus(issue.projectStatus) : null;
      if (!current || !params.onlyFrom.includes(current)) {
        return { applied: false, reason: "status_mismatch" };
      }
    }

    if (issue.projectStatus === targetStatus) return { applied: false, reason: "unchanged" };

    const updated = await db.issue.updateMany({
      where: { id: issue.id, state: issue.state, projectStatus: issue.projectStatus },
      data: { projectStatus: targetStatus },
    });
    if (updated.count === 0) continue;

    // 共通知識の格上げ判定を都度起動する（#3814）。待たず、失敗しても報告の結果に影響させない
    if (isPromotionTriggerStatus(params.status)) void dispatchKnowledgePromotion();

    return { applied: true, from: issue.projectStatus, to: targetStatus };
  }

  // 報告APIは500になり、呼び出し側（ワークフロー）の再試行に任せる
  throw new Error(
    `進捗の更新が競合し続けました（${params.repositoryFullName}#${params.issueNumber}）`,
  );
}
