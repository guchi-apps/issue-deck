import { NextResponse, type NextRequest } from "next/server";

import { requireUserId } from "@/lib/auth-user";
import { db } from "@/lib/db";
import { previewModeGuard } from "@/lib/preview-mode";
import { findCheckItemPublication } from "@/lib/publish-flow/post-release-check-run";

/**
 * 公開後の確認チェックリスト1項目の更新（#6815）。
 * - `PATCH { status: "passed" | "pending", note?: string }`
 */
export async function PATCH(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  const guard = previewModeGuard();
  if (guard) return guard;
  const userId = await requireUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const { id } = await context.params;
  const found = await findCheckItemPublication(id);
  if (!found) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const allowed = await db.repository.findFirst({
    where: {
      fullName: found.publication.repositoryFullName,
      installation: { userInstallations: { some: { userId } } },
    },
    select: { id: true },
  });
  if (!allowed) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const payload = await request.json().catch(() => null);
  const nextStatus = payload?.status;
  if (nextStatus !== "passed" && nextStatus !== "pending") {
    return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  }
  const note =
    typeof payload?.note === "string" && payload.note.trim() !== ""
      ? payload.note.trim().slice(0, 2000)
      : null;

  if (found.item.status === "issue_created" && nextStatus === "passed") {
    return NextResponse.json(
      { error: "refused", message: "Issue起案済みの項目は、起案先のIssueで追跡してください" },
      { status: 409 },
    );
  }

  const now = new Date();
  const updated = await db.publicationCheckItem.update({
    where: { id: found.item.id },
    data:
      nextStatus === "passed"
        ? {
            status: "passed",
            checkedBy: "manual",
            evidence: note ?? found.item.evidence ?? "手動で確認済みにしました",
            resolvedAt: now,
            resolvedByUserId: userId,
          }
        : {
            status: "pending",
            checkedBy: null,
            resolvedAt: null,
            resolvedByUserId: null,
          },
  });

  await db.publicationEvent.create({
    data: {
      publicationId: found.publication.id,
      type: nextStatus === "passed" ? "post_release_check_passed" : "post_release_check_reopened",
      message:
        nextStatus === "passed"
          ? `公開後の確認項目「${updated.title}」を確認済みにしました`
          : `公開後の確認項目「${updated.title}」を未確認に戻しました`,
    },
  });

  return NextResponse.json({
    ok: true,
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
