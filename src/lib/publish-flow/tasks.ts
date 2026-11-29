/**
 * 新方式の公開フローの起票（#5714）。公開前の手作業は1件ずつ、公開後の作業と止めない指摘は
 * 1リリースにつき1件にまとめる。**起票の前に、同じ目印を持つopenなIssueを探して使い回す。**
 */
import type { Publication } from "@prisma/client";

import { db } from "@/lib/db";
import { createIssue } from "@/lib/github/issues-api";
import type { ReportedTask } from "@/lib/publish-flow/fix-report";
import { findRecentOpenIssueByMarker } from "@/lib/publish-flow/github";
import { reviewFindingId } from "@/lib/release-review-result";

type Context = { owner: string; repo: string; token: string };

const MANUAL_STEP_LABEL = "71.manual-step";

/** 本文の目印を持つopenなIssue。無ければnull */
async function findOpenIssue(repositoryFullName: string, marker: string): Promise<number | null> {
  const row = await db.issue.findFirst({
    where: { repository: { fullName: repositoryFullName }, state: "OPEN", body: { contains: marker } },
    select: { number: true },
  });
  return row?.number ?? null;
}

async function record(publicationId: string, kind: "manual" | "post_release", issueNumber: number, title: string): Promise<void> {
  await db.publicationTask.upsert({
    where: { publicationId_issueNumber: { publicationId, issueNumber } },
    create: { publicationId, kind, issueNumber, title: title.slice(0, 255) },
    update: {},
  });
}

async function file(
  ctx: Context,
  publication: Publication,
  input: { kind: "manual" | "post_release"; title: string; body: string; marker: string; labels?: string[] },
): Promise<{ issueNumber: number; title: string }> {
  const number =
    (await findOpenIssue(publication.repositoryFullName, input.marker)) ??
    (await findRecentOpenIssueByMarker(ctx.owner, ctx.repo, input.marker, ctx.token)) ??
    (
      await createIssue(ctx.owner, ctx.repo, ctx.token, {
        title: input.title,
        body: `${input.body}\n\n本番リリース ${publication.branch}（PR #${publication.pullRequestNumber}）で起票しました。\n\n${input.marker}`,
        ...(input.labels ? { labels: input.labels } : {}),
      })
    ).number;
  await record(publication.id, input.kind, number, input.title);
  return { issueNumber: number, title: input.title };
}

/** 公開前の手作業を起票する */
export async function fileManualTasks(ctx: Context, publication: Publication, tasks: readonly ReportedTask[]) {
  const filed: { issueNumber: number; title: string }[] = [];
  for (const task of tasks) {
    const title = `[手作業] ${task.title}`;
    const marker = `<!-- issue-deck:publication-manual:${reviewFindingId({ title: task.title, file: null, line: null })} -->`;
    filed.push(await file(ctx, publication, { kind: "manual", title, body: task.body, marker, labels: [MANUAL_STEP_LABEL] }));
  }
  return filed;
}

/** 公開後に直すもの（利用者が「後で直して公開」「この変更を外す」と答えた分）を起票する */
export function fileFollowUp(ctx: Context, publication: Publication, input: { key: string; title: string; body: string }) {
  return file(ctx, publication, {
    kind: "post_release",
    title: input.title,
    body: input.body,
    marker: `<!-- issue-deck:publication-followup:${publication.id}:${input.key} -->`,
  });
}

/**
 * 公開後の作業と、公開を止めなかった指摘を1件にまとめて起票する。同じ指摘がopenなIssueに
 * 載っていれば足さない。起票するものが無ければ何もしない
 */
export async function filePostRelease(
  ctx: Context,
  publication: Publication,
  input: { suggestions: readonly { title: string; file: string | null; detail: string }[]; notes: readonly ReportedTask[] },
): Promise<number | null> {
  const items = [
    ...input.suggestions.map((s) => ({
      key: reviewFindingId({ title: s.title, file: s.file, line: null }),
      line: `- [ ] ${s.title}${s.file ? `（${s.file}）` : ""}${s.detail ? `: ${s.detail.slice(0, 400)}` : ""}`,
    })),
    ...input.notes.map((n) => ({
      key: reviewFindingId({ title: n.title, file: null, line: null }),
      line: `- [ ] ${n.title}: ${n.body.slice(0, 400)}`,
    })),
  ];
  const fresh: { key: string; line: string }[] = [];
  for (const item of items) {
    if (fresh.some((f) => f.key === item.key)) continue;
    if ((await findOpenIssue(publication.repositoryFullName, `<!-- issue-deck:publication-item:${item.key} -->`)) === null) {
      fresh.push(item);
    }
  }
  if (fresh.length === 0) return null;
  const filed = await fileFollowUp(ctx, publication, {
    key: "post-release",
    title: `公開後に対応すること（${publication.branch}）`,
    body: ["公開は止めていません。", "", ...fresh.map((f) => `${f.line} <!-- issue-deck:publication-item:${f.key} -->`)].join("\n"),
  });
  return filed.issueNumber;
}
