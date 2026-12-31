import { db } from "@/lib/db";
import { buildDispatchActiveKey } from "@/lib/dispatch/dispatch-job";
import { MANUAL_STEP_LABEL } from "@/lib/github/approval-labels";
import { getPendingDispatchAt, getPendingDispatchAtByIssue } from "@/lib/dispatch/pending-dispatch";
import { loadManualStepAutomation } from "@/lib/manual-step-auto-start-run";
import { listManualStepHostApplications } from "@/lib/manual-step-host-application";
import { listManualStepVerifiedAtByIssue } from "@/lib/manual-step-verification-patrol";
import { selectPendingCommandApprovalKeys, selectPlanReviewHoldKeys } from "@/lib/notifications/check-user-push";
import { dbIssueToDisplayIssue } from "@/lib/github/issue-mapper";
import { getParentRunChildMarksByIssue, toParentRunChildMark } from "@/lib/parent-run/child-state-query";
import type { Issue } from "@/types/issue";

/**
 * 一覧に載せる本文の範囲（#3390）。
 *
 * - `open`: openのIssueだけ本文を持たせ、closedは外す（`bodyOmitted`）。デッキ本体
 *   （`/dashboard`・`GET /api/issues`）が使う。前提条件の待ち（`manual-step-prerequisites.ts`）・
 *   手作業の案内・一覧の検索はopenの本文を一覧から直接読むので、openまでは外さない
 * - `none`: 全件の本文を外す。`/issues/new`は`#123`補完に番号とタイトルしか使わない
 */
export type IssueListBodies = "open" | "none";

/** 一覧の本体クエリで1回に読む件数（#6513） */
export const ISSUE_LIST_BATCH_SIZE = 500;

export async function getIssuesForUser(
  userId: string,
  options: { bodies: IssueListBodies } = { bodies: "open" },
): Promise<Issue[]> {
  // 未完了ジョブ（#1347）はIssueの件数によらず1本で引ける。Issueごとに引くとN+1になる
  const where = { repository: { installation: { userInstallations: { some: { userId } } } } };
  const [openBodies, pendingDispatchAt, manualStepVerifiedAt, parentRunChildMarks] = await Promise.all([
    options.bodies === "open"
      ? db.issue
          .findMany({ where: { ...where, state: "OPEN" }, select: { id: true, body: true } })
          .then((rows) => new Map(rows.map((r) => [r.id, r.body])))
      : Promise.resolve(new Map<string, string | null>()),
    getPendingDispatchAtByIssue(),
    // 完了確認の巡回の結果（#2008）も1本で引く。Issueごとに引くと順番待ちと同じくN+1になる
    listManualStepVerifiedAtByIssue(),
    // 親の自動実行の対象の子（#4953）も1本で引く
    getParentRunChildMarksByIssue(),
  ]);

  // 本体は500件ずつ読み、バッチごとに表示用の形へ変換して生の行を手放す（#6513）。
  // 1回で全件読むとRSSが膨らんだまま戻らない。後段で要るものだけをバッチの中で集める
  const issues: Issue[] = [];
  const manualStepTargets: { repositoryFullName: string; number: number; body: string | null }[] = [];
  const checkUserTargets: { repositoryFullName: string; issueNumber: number }[] = [];
  let lastId: string | undefined;
  for (;;) {
    const rows = await db.issue.findMany({
      // Prismaの`cursor`は、カーソルの行が読み取りの途中で削除されると以降が空になるため使わない
      where: lastId === undefined ? where : { ...where, id: { gt: lastId } },
      // 並びを固定する。`GET /api/issues`は一覧のハッシュをETagにしており（#3387）、
      // 内容が同じでも並びが揺れると304にならず、毎回まるごと送り直すことになる
      orderBy: { id: "asc" },
      take: ISSUE_LIST_BATCH_SIZE,
      // 本文はDBから読まない（#4255）。読んでから捨てると、閉じたIssueの本文が一覧の取得のたびに
      // 全件ぶんヒープへ載る。openの本文だけは上の別クエリで引いて合流する
      omit: { body: true },
      include: {
        labels: { orderBy: { id: "asc" } },
        repository: true,
        commentReadBy: { where: { userId } },
      },
    });

    // openの本文を読んだ後に作成・再オープンされた行は`openBodies`に無いので、その分だけ読み足す（#6521）
    if (options.bodies === "open") {
      const missingIds = rows
        .filter((row) => row.state === "OPEN" && !openBodies.has(row.id))
        .map((row) => row.id);
      if (missingIds.length > 0) {
        const missing = await db.issue.findMany({
          where: { id: { in: missingIds } },
          select: { id: true, body: true },
        });
        for (const { id, body } of missing) openBodies.set(id, body);
      }
    }

    for (const row of rows) {
      const body = openBodies.get(row.id) ?? null;
      if (row.state === "OPEN") {
        const repositoryFullName = row.repository.fullName;
        if (options.bodies === "open" && row.labels.some((label) => label.name === MANUAL_STEP_LABEL)) {
          manualStepTargets.push({ repositoryFullName, number: row.number, body });
        }
        if (row.checkUserLabeledAt !== null) {
          checkUserTargets.push({ repositoryFullName, issueNumber: row.number });
        }
      }

      const readCommentCount = row.commentReadBy[0]?.readCommentCount ?? 0;
      const activeKey = buildDispatchActiveKey(row.repository.fullName, row.number);
      const parentRunChild = parentRunChildMarks.get(`${row.repository.fullName}#${row.number}`);
      // 親の実行で起動済みの子は、Statusが`Ready`のままでも「実行中」へ振り分ける（#4953）
      const dispatchedAt =
        pendingDispatchAt.get(activeKey) ??
        (parentRunChild?.kind === "running" ? new Date(parentRunChild.at) : undefined);
      const verifiedAt = manualStepVerifiedAt.get(activeKey);
      const issue: Issue = {
        ...dbIssueToDisplayIssue(row.repository, { ...row, body }),
        hasUnreadComments: row.commentCount > readCommentCount,
        dispatchPendingAt: dispatchedAt?.toISOString() ?? null,
        parentRunChild: toParentRunChildMark(parentRunChild),
        manualStepVerifiedAt: verifiedAt?.toISOString() ?? null,
        // 下の2つは全件を読み終えてから埋める
        manualStepHostApplications: null,
        planReviewPending: false,
        commandApprovalPending: false,
      };
      issues.push(shouldOmitBody(issue, options.bodies) ? omitIssueBody(issue) : issue);
    }

    if (rows.length < ISSUE_LIST_BATCH_SIZE) break;
    lastId = rows[rows.length - 1].id;
  }

  // 全ホストで揃える手作業のホストごとの適用状況（#5568）。openの手作業Issueの本文だけ見て、1回で引く
  const hostApplications =
    options.bodies === "open" ? await listManualStepHostApplications(manualStepTargets) : new Map();

  // アプリ内下部の確認待ち通知を、計画レビューが終わるまで保留させる印（#6284）。判定はPush通知と同じ。
  // **取得に失敗しても一覧は返す**（通知が早く出るだけで、一覧を止める理由にしない）
  const planReviewPendingKeys = await selectPlanReviewHoldKeys(checkUserTargets, new Date(), {
    holdWithoutPlanRequest: true,
  }).catch((error) => {
    console.error("[getIssuesForUser] 計画レビュー待ちを判定できませんでした:", error);
    return new Set<string>();
  });

  // コマンドの実行許可待ちか（#6754）。取れなければ理由ラベルどおりの文言になるだけ
  const commandApprovalKeys = await selectPendingCommandApprovalKeys(checkUserTargets, new Date()).catch(
    (error) => {
      console.error("[getIssuesForUser] コマンドの承認待ちを判定できませんでした:", error);
      return new Set<string>();
    },
  );

  // 自動で進行中の手作業か（#6678）。**判定に失敗しても一覧は返す**（人の番として数えられる側へ倒れる）
  const manualStepAutomation =
    options.bodies === "open"
      ? await loadManualStepAutomation(issues, issues).catch((error) => {
          console.error("[getIssuesForUser] 手作業の自動の進み具合を判定できませんでした:", error);
          return null;
        })
      : null;

  for (const issue of issues) {
    const key = `${issue.repositoryFullName}#${issue.number}`;
    issue.manualStepAutomation = manualStepAutomation?.get(issue.id) ?? null;
    issue.manualStepHostApplications = hostApplications.get(key) ?? null;
    issue.planReviewPending = planReviewPendingKeys.has(key);
    issue.commandApprovalPending = commandApprovalKeys.has(key);
  }
  return issues;
}

function shouldOmitBody(issue: Issue, bodies: IssueListBodies): boolean {
  return bodies === "none" || issue.state === "closed";
}

/** 本文を外した形にする（#3390）。空文字にしたうえで印を立て、「本文が無い」と区別する */
export function omitIssueBody(issue: Issue): Issue {
  return { ...issue, body: "", bodyOmitted: true };
}

/**
 * 1件ぶんの取得（#4396）。権限は一覧と同じ「ユーザーが見えるインストールのリポジトリ」。
 * 一覧を丸ごと作らずに、起動の導線が対象のIssueだけを読めるようにする
 */
export async function getIssueForUser(
  userId: string,
  repositoryFullName: string,
  number: number,
): Promise<Issue | null> {
  const row = await db.issue.findFirst({
    where: {
      number,
      repository: { fullName: repositoryFullName, installation: { userInstallations: { some: { userId } } } },
    },
    include: {
      labels: { orderBy: { id: "asc" } },
      repository: true,
      commentReadBy: { where: { userId } },
    },
  });
  if (!row) return null;
  const readCommentCount = row.commentReadBy[0]?.readCommentCount ?? 0;
  const parentRunChild = (await getParentRunChildMarksByIssue()).get(`${row.repository.fullName}#${row.number}`);
  const dispatchedAt =
    (await getPendingDispatchAt(buildDispatchActiveKey(row.repository.fullName, row.number))) ??
    (parentRunChild?.kind === "running" ? new Date(parentRunChild.at) : null);
  return {
    ...dbIssueToDisplayIssue(row.repository, row),
    hasUnreadComments: row.commentCount > readCommentCount,
    dispatchPendingAt: dispatchedAt?.toISOString() ?? null,
    parentRunChild: toParentRunChildMark(parentRunChild),
    manualStepVerifiedAt: null,
  };
}
