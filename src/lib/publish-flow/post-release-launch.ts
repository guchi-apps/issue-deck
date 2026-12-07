/**
 * 公開が完了した後の「公開後に対応すること」の実装を自動で起動する（#5896）。pollerの巡回が呼び、
 * 起動先は呼んだホスト。**一度でも起動ジョブがあるIssueは対象外**なので、状態は別に持たない。
 * 起動できない理由（起動中の例外を含む）は公開の履歴に残し、起動しないまま期限が過ぎたことは、
 * 巡回が一度も届かなかった場合も含めて知らせる（#5905・#5915）。
 */
import type { Prisma } from "@prisma/client";

import { db } from "@/lib/db";
import { CHECK_USER_LABEL } from "@/lib/github/approval-labels";
import { addIssueLabels, createComment, fetchIssue, updateIssue } from "@/lib/github/issues-api";
import { LOCAL_LABEL_NAME } from "@/lib/github/project-status-dispatch";
import { resolveProgressStatus } from "@/lib/issue-progress";
import { loadFixContext, recordPublicationEvent, withPublicationLock } from "@/lib/publish-flow/fix";
import { POST_RELEASE_TITLE_PREFIX } from "@/lib/publish-flow/tasks";
import { enqueueFixImplementation } from "@/lib/release-fix-dispatch";

/** 完了からこの時間を過ぎた公開の分は起動しない（古いIssueを後から一斉に起こさない） */
const LAUNCH_WINDOW_MS = 24 * 60 * 60 * 1000;
/** 期限切れを知らせるのは、完了からこの時間までの公開の分 */
const EXPIRY_NOTICE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

const FAILED_EVENT = "post_release_launch_failed";
const EXPIRED_EVENT = "post_release_launch_expired";
/** 例外の文面は毎回変わり得るので、この見出しが同じ記録は1回だけにする */
const EXCEPTION_REASON = "起動中にエラーが起きました";
const EXCEPTION_DETAIL_LENGTH = 200;
/** すでに起動が進んでいるだけの拒否。失敗として残さない */
const IN_PROGRESS_REJECTIONS: readonly string[] = ["already_queued", "launch_awaiting_session", "session_alive"];

const GUIDE_MARKER = "<!-- issue-deck:post-release-guide -->";
const GUIDE = [
  GUIDE_MARKER,
  "### 進め方",
  "",
  "- 各項目を最新の`develop`で確かめ、直すべきものは直す",
  "- 直さない項目（対応済み・指摘が当たらないなど）は、理由をIssueコメントに残す",
  "- 人の操作が要る項目（タグの配布・本番の設定など）は、別のIssueに起票して追えるようにする",
  "- 人の判断を待つときは`AskUserQuestion`で質問する。選択肢で聞けない相談は、Issueコメントに書いたうえで`00.check-user`と`01.check-blocked`を付けて止まる",
  "- 文章で問いかけたり、「残りは人の操作が必要」と書いたりするだけで終えない（画面に質問待ちとして出ず、誰にも気付かれない）",
].join("\n");

type PublicationWithTasks = Prisma.PublicationGetPayload<{ include: { tasks: true } }>;
type Target = { publication: PublicationWithTasks; issueNumber: number };

/** 完了した公開と、その引き継ぎ元（デプロイ失敗で修正だけの公開へ移ったもの）の公開後の作業 */
async function findTargets(where: Prisma.PublicationWhereInput): Promise<Target[]> {
  const done = await db.publication.findMany({ where: { ...where, status: "done" }, include: { tasks: true } });
  const targets = new Map<string, Target>();
  for (const publication of done) {
    const seen = new Set<string>();
    let current: PublicationWithTasks | null = publication;
    while (current && !seen.has(current.id)) {
      seen.add(current.id);
      for (const task of current.tasks) {
        if (task.kind !== "post_release" || !task.title.startsWith(POST_RELEASE_TITLE_PREFIX)) continue;
        const target = { publication, issueNumber: task.issueNumber };
        targets.set(targetKey(target), target);
      }
      current = current.originPublicationId
        ? await db.publication.findUnique({ where: { id: current.originPublicationId }, include: { tasks: true } })
        : null;
    }
  }
  return [...targets.values()];
}

const isHeld = (labels: readonly string[]) => labels.includes(LOCAL_LABEL_NAME) || labels.includes(CHECK_USER_LABEL);

const targetKey = ({ publication, issueNumber }: Target) => `${publication.repositoryFullName}#${issueNumber}`;

/** この公開の履歴にある、このIssueについての出来事 */
const findIssueEvent = ({ publication, issueNumber }: Target, type: string) =>
  db.publicationEvent.findFirst({
    where: { publicationId: publication.id, type, message: { startsWith: `#${issueNumber} ` } },
    orderBy: { createdAt: "desc" },
    select: { message: true },
  });

/** まだ誰も手を付けていない（自動で起動してよい）Issueと、その読み書きに使う情報。対象外はnull */
async function loadUntouched({ publication, issueNumber }: Target) {
  const repositoryFullName = publication.repositoryFullName;
  const key = { repositoryFullName, issueNumber };
  if (await db.dispatchJob.findFirst({ where: { ...key, kind: "LAUNCH" }, select: { id: true } })) return null;
  if (await db.nightlyRunEntry.findFirst({ where: { ...key, status: "QUEUED" }, select: { id: true } })) return null;

  // 手元のDBで外れるものは、GitHubを呼ばずに落とす。まだ同期されていなければ次の巡回へ回す
  const cached = await db.issue.findFirst({
    where: { repository: { fullName: repositoryFullName }, number: issueNumber },
    select: { state: true, projectStatus: true, labels: { select: { name: true } } },
  });
  if (!cached || cached.state !== "OPEN" || resolveProgressStatus(cached) !== "ready") return null;
  if (isHeld(cached.labels.map((l) => l.name))) return null;

  const ctx = await loadFixContext(repositoryFullName);
  if (!ctx) return null;
  const issue = await fetchIssue(ctx.owner, ctx.repo, issueNumber, ctx.token);
  if (!issue || issue.state !== "open") return null;
  if (isHeld(issue.labels.map((l) => (typeof l === "string" ? l : l.name)))) return null;
  return { ctx, issue };
}

async function launch(target: Target, hostName: string): Promise<boolean> {
  const { publication, issueNumber } = target;
  const repositoryFullName = publication.repositoryFullName;
  const untouched = await loadUntouched(target);
  if (!untouched) return false;
  const { ctx, issue } = untouched;

  // セッションは起動時に本文を読むので、積む前に足す
  const body = issue.body ?? "";
  if (!body.includes(GUIDE_MARKER)) {
    await updateIssue(ctx.owner, ctx.repo, issueNumber, ctx.token, { body: `${body}\n\n${GUIDE}` });
  }
  const enqueued = await enqueueFixImplementation(
    { repositoryFullName, issueNumber, createdByUserId: publication.startedByUserId },
    hostName,
  );
  // ホストの都合などで積めなければ、次の巡回でやり直す
  if (!enqueued.ok) {
    if (!IN_PROGRESS_REJECTIONS.includes(enqueued.rejection)) await recordFailure(target, enqueued.message);
    return false;
  }

  // 付けられなくてもやり直さない。起動スクリプトがセッション開始時に付け直し、二重起動は起動ジョブの有無で防ぐ
  const labelled = await addIssueLabels(ctx.owner, ctx.repo, issueNumber, ctx.token, [LOCAL_LABEL_NAME]).then(
    () => true,
    (error: unknown) => {
      console.error("[publish-flow] 11.localを付けられませんでした", repositoryFullName, issueNumber, error);
      return false;
    },
  );
  const note = labelled ? "" : `（${LOCAL_LABEL_NAME}は付けられませんでした。セッションの開始時に付け直します）`;
  // 積んだ後の記録の失敗は、起動の失敗にしない
  await recordPublicationEvent(publication.id, "post_release_launched", `#${issueNumber} の実装を自動で起動しました${note}`).catch(
    (error: unknown) => console.error("[publish-flow] 起動を履歴に残せませんでした", repositoryFullName, issueNumber, error),
  );
  return true;
}

/** 起動できない理由を残す。巡回のたびに増えないよう、同じ理由（`detail`を除く）は1回だけ */
async function recordFailure({ publication, issueNumber }: Target, reason: string, detail?: string): Promise<void> {
  const key = `#${issueNumber} の実装を自動で起動できませんでした。公開の完了から24時間は再試行します: ${reason}`;
  const recorded = await db.publicationEvent.findFirst({
    where: { publicationId: publication.id, type: FAILED_EVENT, message: detail === undefined ? key : { startsWith: key } },
    select: { id: true },
  });
  if (!recorded) await recordPublicationEvent(publication.id, FAILED_EVENT, detail === undefined ? key : `${key}（${detail}）`);
}

/** 起動しないまま期限が過ぎたIssueを、Issueのコメントと公開の履歴で1回だけ知らせる */
async function noticeExpired(target: Target): Promise<void> {
  const { publication, issueNumber } = target;
  if (await findIssueEvent(target, EXPIRED_EVENT)) return;
  const untouched = await loadUntouched(target);
  if (!untouched) return;
  const { ctx } = untouched;
  const failed = await findIssueEvent(target, FAILED_EVENT);
  const cause = failed
    ? `最後の失敗: ${failed.message}`
    : "失敗の記録はありません（巡回が届かなかったか、期限内は自動起動の対象外でした）";
  await withPublicationLock(publication.id, async () => {
    if (await findIssueEvent(target, EXPIRED_EVENT)) return;
    const message = `#${issueNumber} の実装を自動で起動しないまま24時間が過ぎたため、自動起動をやめました。画面の「実装を開始」から起動してください`;
    await createComment(ctx.owner, ctx.repo, issueNumber, ctx.token, {
      body: `公開後の作業の自動起動をやめました。\n\n${message}\n\n${cause}`,
    });
    await recordPublicationEvent(publication.id, EXPIRED_EVENT, message);
  });
}

/** 起動した件数を返す。1件の失敗で残りを止めない */
export async function launchPostReleaseTasks({ hostName, now = new Date() }: { hostName: string; now?: Date }): Promise<number> {
  const since = (ms: number) => new Date(now.getTime() - ms);
  const logError = (what: string, target: Target, error: unknown) =>
    console.error(`[publish-flow] ${what}`, target.publication.repositoryFullName, target.issueNumber, error);

  const targets = await findTargets({ finishedAt: { gte: since(LAUNCH_WINDOW_MS) } });
  let launched = 0;
  for (const target of targets) {
    try {
      if (await launch(target, hostName)) launched += 1;
    } catch (error) {
      logError("公開後の作業を起動できませんでした", target, error);
      const detail = (error instanceof Error ? error.message : String(error)).trim().split("\n")[0].slice(0, EXCEPTION_DETAIL_LENGTH);
      await recordFailure(target, EXCEPTION_REASON, detail).catch((recordError: unknown) =>
        logError("起動できない理由を履歴に残せませんでした", target, recordError),
      );
    }
  }

  const active = new Set(targets.map(targetKey));
  // 巡回が一度も届かなければ失敗の記録も無いので、記録の有無では絞らない
  const expired = await findTargets({ finishedAt: { gte: since(EXPIRY_NOTICE_WINDOW_MS), lt: since(LAUNCH_WINDOW_MS) } });
  for (const target of expired) {
    if (active.has(targetKey(target))) continue;
    try {
      await noticeExpired(target);
    } catch (error) {
      logError("公開後の作業の期限切れを知らせられませんでした", target, error);
    }
  }
  return launched;
}
