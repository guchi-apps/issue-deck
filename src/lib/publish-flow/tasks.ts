/**
 * 新方式の公開フローの起票（#5714）。公開前の手作業は1件ずつ、公開後の作業と止めない指摘は
 * 1リリースにつき1件にまとめる。**起票の前に、同じ目印を持つopenなIssueを探して使い回す。**
 */
import { createHash } from "node:crypto";

import type { Publication } from "@prisma/client";

import { db } from "@/lib/db";
import { createIssue, fetchIssue, updateIssue } from "@/lib/github/issues-api";
import type { ReportedTask } from "@/lib/publish-flow/fix-report";
import { findRecentOpenIssueByMarker } from "@/lib/publish-flow/github";
import { reviewFindingId } from "@/lib/release-review-result";

type Context = { owner: string; repo: string; token: string };

const MANUAL_STEP_LABEL = "71.manual-step";
/** 公開前の手作業の本文へ必ず足す断り。公開後の確認が混ざると、公開とIssueのcloseが待ち合う */
const MANUAL_TASK_NOTE =
  "公開はこのIssueのcloseを待っています。公開した後にしか確かめられない確認は完了条件に含めず、別のIssueへ分けてからcloseしてください。";
/** `filePostRelease`が起票するIssueの題の先頭。自動起動（`post-release-launch.ts`）の対象はこの題だけ */
export const POST_RELEASE_TITLE_PREFIX = "公開後に対応すること";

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

const followUpMarker = (publicationId: string, key: string) => `<!-- issue-deck:publication-followup:${publicationId}:${key} -->`;
/** 作業の識別子。題が同じでも手順が違えば別の作業、同じ内容の再報告は同じ作業 */
const taskKey = (task: ReportedTask) => createHash("sha256").update(`${task.title}\n${task.body}`).digest("hex").slice(0, 16);
const itemMarker = (key: string) => `<!-- issue-deck:publication-item:${key} -->`;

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
    const marker = `<!-- issue-deck:publication-manual:${taskKey(task)} -->`;
    filed.push(await file(ctx, publication, { kind: "manual", title, body: `${task.body}\n\n${MANUAL_TASK_NOTE}`, marker, labels: [MANUAL_STEP_LABEL] }));
  }
  return filed;
}

/** 起票した内容の目印。同じIssueへ追記するときに、同じ内容を二重に足さないために使う */
const followUpContentMarker = (body: string) =>
  `<!-- issue-deck:publication-followup-content:${createHash("sha256").update(body).digest("hex").slice(0, 16)} -->`;

/**
 * 公開後に直すもの（利用者が「後で直して公開」「この変更を外す」と答えた分）を起票する。同じ目印（同じhead・
 * 同じPR）のopenなIssueがあれば、内容が違うときだけ本文へ追記する（#5748。同じheadで2回「後で直して公開」と
 * 答えると、2回目の指摘が既存Issueに載らないまま消えていた）
 */
export async function fileFollowUp(ctx: Context, publication: Publication, input: { key: string; title: string; body: string }) {
  const marker = followUpMarker(publication.id, input.key);
  const content = followUpContentMarker(input.body);
  // 手元のDBは反映が遅れうるので、GitHubを先に見て、本文と状態は実物を読む
  const number =
    (await findRecentOpenIssueByMarker(ctx.owner, ctx.repo, marker, ctx.token)) ??
    (await findOpenIssue(publication.repositoryFullName, marker));
  const existing = number === null ? null : await fetchIssue(ctx.owner, ctx.repo, number, ctx.token);
  if (number !== null && existing?.state === "open") {
    const body = existing.body ?? "";
    // 目印を入れる前に起票した本文は、内容そのもので判定する
    if (!body.includes(content) && !body.includes(input.body)) {
      await updateIssue(ctx.owner, ctx.repo, number, ctx.token, { body: [body, "", "---", "", input.body, "", content].join("\n") });
    }
    await record(publication.id, "post_release", number, input.title);
    return { issueNumber: number, title: input.title };
  }
  return file(ctx, publication, { kind: "post_release", title: input.title, body: `${input.body}\n\n${content}`, marker });
}

/**
 * 公開後の作業と、公開を止めなかった指摘を1件にまとめて起票する。この公開で起票済みのIssueがあれば
 * 本文へ追記する。同じ指摘（作業は題と内容が同じもの）がopenなIssueに載っていれば足さない。足すものが無ければ何もしない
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
      key: taskKey(n),
      line: `- [ ] ${n.title}: ${n.body.slice(0, 400)}`,
    })),
  ];
  const fresh: { key: string; line: string }[] = [];
  for (const item of items) {
    if (fresh.some((f) => f.key === item.key)) continue;
    if ((await findOpenIssue(publication.repositoryFullName, itemMarker(item.key))) === null) {
      fresh.push(item);
    }
  }
  if (fresh.length === 0) return null;
  const title = `${POST_RELEASE_TITLE_PREFIX}（${publication.branch}）`;
  const lines = (list: typeof fresh) => list.map((f) => `${f.line} ${itemMarker(f.key)}`);

  const marker = followUpMarker(publication.id, "post-release");
  // 手元のDBは反映が遅れうるので、GitHubを先に見て、本文と状態は実物を読む
  const number =
    (await findRecentOpenIssueByMarker(ctx.owner, ctx.repo, marker, ctx.token)) ??
    (await findOpenIssue(publication.repositoryFullName, marker));
  const existing = number === null ? null : await fetchIssue(ctx.owner, ctx.repo, number, ctx.token);
  if (number !== null && existing?.state === "open") {
    const body = existing.body ?? "";
    const missing = fresh.filter((f) => !body.includes(itemMarker(f.key)));
    if (missing.length === 0) return null;
    await updateIssue(ctx.owner, ctx.repo, number, ctx.token, { body: [body, "", ...lines(missing)].join("\n") });
    await record(publication.id, "post_release", number, title);
    return number;
  }

  const created = await createIssue(ctx.owner, ctx.repo, ctx.token, {
    title,
    body: [
      "公開は止めていません。",
      "",
      ...lines(fresh),
      "",
      `本番リリース ${publication.branch}（PR #${publication.pullRequestNumber}）で起票しました。`,
      "",
      marker,
    ].join("\n"),
  });
  await record(publication.id, "post_release", created.number, title);
  return created.number;
}
