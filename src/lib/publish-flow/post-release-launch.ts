/**
 * 公開が完了した後の「公開後に対応すること」の実装を自動で起動する（#5896）。pollerの巡回が呼び、
 * 起動先は呼んだホスト。**一度でも起動ジョブがあるIssueは対象外**なので、状態は別に持たない。
 */
import type { Prisma } from "@prisma/client";

import { db } from "@/lib/db";
import { CHECK_USER_LABEL } from "@/lib/github/approval-labels";
import { addIssueLabels, fetchIssue, updateIssue } from "@/lib/github/issues-api";
import { LOCAL_LABEL_NAME } from "@/lib/github/project-status-dispatch";
import { resolveProgressStatus } from "@/lib/issue-progress";
import { loadFixContext, recordPublicationEvent } from "@/lib/publish-flow/fix";
import { POST_RELEASE_TITLE_PREFIX } from "@/lib/publish-flow/tasks";
import { enqueueFixImplementation } from "@/lib/release-fix-dispatch";

/** 完了からこの時間を過ぎた公開の分は起動しない（古いIssueを後から一斉に起こさない） */
const LAUNCH_WINDOW_MS = 24 * 60 * 60 * 1000;

const GUIDE_MARKER = "<!-- issue-deck:post-release-guide -->";
const GUIDE = [
  GUIDE_MARKER,
  "### 進め方",
  "",
  "- 各項目を最新の`develop`で確かめ、直すべきものは直す",
  "- 直さない項目（対応済み・指摘が当たらないなど）は、理由をIssueコメントに残す",
  "- 人の操作が要る項目（タグの配布・本番の設定など）は、質問するか別のIssueに起票して追えるようにする",
].join("\n");

type PublicationWithTasks = Prisma.PublicationGetPayload<{ include: { tasks: true } }>;
type Target = { publication: PublicationWithTasks; issueNumber: number };

/** 完了した公開と、その引き継ぎ元（デプロイ失敗で修正だけの公開へ移ったもの）の公開後の作業 */
async function findTargets(now: Date): Promise<Target[]> {
  const done = await db.publication.findMany({
    where: { status: "done", finishedAt: { gte: new Date(now.getTime() - LAUNCH_WINDOW_MS) } },
    include: { tasks: true },
  });
  const targets = new Map<string, Target>();
  for (const publication of done) {
    const seen = new Set<string>();
    let current: PublicationWithTasks | null = publication;
    while (current && !seen.has(current.id)) {
      seen.add(current.id);
      for (const task of current.tasks) {
        if (task.kind !== "post_release" || !task.title.startsWith(POST_RELEASE_TITLE_PREFIX)) continue;
        targets.set(`${publication.repositoryFullName}#${task.issueNumber}`, { publication, issueNumber: task.issueNumber });
      }
      current = current.originPublicationId
        ? await db.publication.findUnique({ where: { id: current.originPublicationId }, include: { tasks: true } })
        : null;
    }
  }
  return [...targets.values()];
}

const isHeld = (labels: readonly string[]) => labels.includes(LOCAL_LABEL_NAME) || labels.includes(CHECK_USER_LABEL);

async function launch({ publication, issueNumber }: Target, hostName: string): Promise<boolean> {
  const repositoryFullName = publication.repositoryFullName;
  const key = { repositoryFullName, issueNumber };
  if (await db.dispatchJob.findFirst({ where: { ...key, kind: "LAUNCH" }, select: { id: true } })) return false;
  if (await db.nightlyRunEntry.findFirst({ where: { ...key, status: "QUEUED" }, select: { id: true } })) return false;

  // 手元のDBで外れるものは、GitHubを呼ばずに落とす。まだ同期されていなければ次の巡回へ回す
  const cached = await db.issue.findFirst({
    where: { repository: { fullName: repositoryFullName }, number: issueNumber },
    select: { state: true, projectStatus: true, labels: { select: { name: true } } },
  });
  if (!cached || cached.state !== "OPEN" || resolveProgressStatus(cached) !== "ready") return false;
  if (isHeld(cached.labels.map((l) => l.name))) return false;

  const ctx = await loadFixContext(repositoryFullName);
  if (!ctx) return false;
  const issue = await fetchIssue(ctx.owner, ctx.repo, issueNumber, ctx.token);
  if (!issue || issue.state !== "open") return false;
  if (isHeld(issue.labels.map((l) => (typeof l === "string" ? l : l.name)))) return false;

  // セッションは起動時に本文を読むので、積む前に足す
  const body = issue.body ?? "";
  if (!body.includes(GUIDE_MARKER)) {
    await updateIssue(ctx.owner, ctx.repo, issueNumber, ctx.token, { body: `${body}\n\n${GUIDE}` });
  }
  const enqueued = await enqueueFixImplementation({ ...key, createdByUserId: publication.startedByUserId }, hostName);
  // ホストの都合などで積めなければ、次の巡回でやり直す
  if (!enqueued.ok) return false;

  await addIssueLabels(ctx.owner, ctx.repo, issueNumber, ctx.token, [LOCAL_LABEL_NAME]).catch((error: unknown) => {
    console.error("[publish-flow] 11.localを付けられませんでした", repositoryFullName, issueNumber, error);
  });
  await recordPublicationEvent(publication.id, "post_release_launched", `#${issueNumber} の実装を自動で起動しました`);
  return true;
}

/** 起動した件数を返す。1件の失敗で残りを止めない */
export async function launchPostReleaseTasks({ hostName, now = new Date() }: { hostName: string; now?: Date }): Promise<number> {
  let launched = 0;
  for (const target of await findTargets(now)) {
    try {
      if (await launch(target, hostName)) launched += 1;
    } catch (error) {
      console.error("[publish-flow] 公開後の作業を起動できませんでした", target.publication.repositoryFullName, target.issueNumber, error);
    }
  }
  return launched;
}
