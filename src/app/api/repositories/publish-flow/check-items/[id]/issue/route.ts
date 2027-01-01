import { NextResponse, type NextRequest } from "next/server";

import { requireUserId } from "@/lib/auth-user";
import { db } from "@/lib/db";
import { createIssue } from "@/lib/github/issues-api";
import { withUserGithubToken } from "@/lib/github/with-user-github-token";
import { previewModeGuard } from "@/lib/preview-mode";
import { buildCheckItemIssueDraft } from "@/lib/publish-flow/post-release-check";
import { findCheckItemPublication } from "@/lib/publish-flow/post-release-check-run";

/**
 * 公開後の確認チェックリスト項目から、不具合・追加作業のIssueを起案して項目へ紐付ける（#6815）。
 * - `POST { title?: string, note?: string }`
 */
export async function POST(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  const guard = previewModeGuard();
  if (guard) return guard;
  const userId = await requireUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const { id } = await context.params;
  const found = await findCheckItemPublication(id);
  if (!found) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const repository = await db.repository.findFirst({
    where: {
      fullName: found.publication.repositoryFullName,
      installation: { userInstallations: { some: { userId } } },
    },
    select: { ownerLogin: true, name: true },
  });
  if (!repository) return NextResponse.json({ error: "not_found" }, { status: 404 });

  if (found.item.linkedIssueNumber !== null) {
    return NextResponse.json(
      {
        error: "already_linked",
        message: `すでに #${found.item.linkedIssueNumber} が起案されています`,
        issueNumber: found.item.linkedIssueNumber,
        issueUrl: found.item.linkedIssueUrl,
      },
      { status: 409 },
    );
  }

  const user = await db.user.findUnique({
    where: { id: userId },
    select: { id: true, githubAccessToken: true, githubRefreshToken: true },
  });
  if (!user) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const payload = await request.json().catch(() => null);
  const customTitle =
    typeof payload?.title === "string" && payload.title.trim() !== ""
      ? payload.title.trim().slice(0, 250)
      : null;
  const userNote =
    typeof payload?.note === "string" && payload.note.trim() !== ""
      ? payload.note.trim().slice(0, 4000)
      : null;

  const draft = buildCheckItemIssueDraft({
    repositoryFullName: found.publication.repositoryFullName,
    version: found.publication.version,
    branch: found.publication.branch,
    pullRequestNumber: found.publication.pullRequestNumber,
    title: found.item.title,
    detail: found.item.detail,
    autoCheckNote: found.item.autoCheckNote,
    evidence: found.item.evidence,
    userNote,
  });

  const result = await withUserGithubToken(
    user,
    "[POST /api/repositories/publish-flow/check-items/[id]/issue]",
    (token) =>
      createIssue(repository.ownerLogin, repository.name, token, {
        title: customTitle ?? draft.title,
        body: draft.body,
      }),
  );
  if ("errorResponse" in result) return result.errorResponse;

  const issueNumber = result.value.number;
  const issueUrl = `https://github.com/${repository.ownerLogin}/${repository.name}/issues/${issueNumber}`;
  const now = new Date();

  const updated = await db.publicationCheckItem.update({
    where: { id: found.item.id },
    data: {
      status: "issue_created",
      checkedBy: "manual",
      evidence: userNote ?? found.item.evidence,
      resolvedAt: now,
      resolvedByUserId: userId,
      linkedIssueNumber: issueNumber,
      linkedIssueUrl: issueUrl,
    },
  });

  await db.publicationEvent.create({
    data: {
      publicationId: found.publication.id,
      type: "post_release_check_issue_created",
      message: `公開後の確認項目「${updated.title}」から #${issueNumber} を起案しました`,
    },
  });

  return NextResponse.json({
    ok: true,
    issueNumber,
    issueUrl,
    item: {
      id: updated.id,
      publicationId: updated.publicationId,
      itemKey: updated.itemKey,
      source: updated.source,
      title: updated.title,
      detail: updated.detail,
      status: updated.status,
      checkedBy: updated.checkedBy,
      evidence: updated.evidence,
      autoCheckNote: updated.autoCheckNote,
      autoCheckedAt: updated.autoCheckedAt?.toISOString() ?? null,
      resolvedAt: updated.resolvedAt?.toISOString() ?? null,
      linkedIssueNumber: updated.linkedIssueNumber,
      linkedIssueUrl: updated.linkedIssueUrl,
    },
  });
}
