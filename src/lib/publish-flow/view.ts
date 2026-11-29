/** 新方式の公開フロー（#5713）の画面用の読み出しと切り替え */
import { db } from "@/lib/db";
import { getInstallationToken } from "@/lib/github/app-auth";
import { fetchOpenPullRequestsForBase } from "@/lib/github/release-api";
import { supportsPublishFlow } from "@/lib/publish-flow/branch";
import { isPublishFlowEnabled } from "@/lib/publish-flow/flow-setting";
import type {
  PublicationView,
  PublishCheckKind,
  PublishCheckState,
  PublishFlowView,
  PublishStatus,
  PublishStep,
} from "@/lib/publish-flow/types";

export async function loadPublishFlowView(repositoryFullName: string): Promise<PublishFlowView> {
  if (!supportsPublishFlow(repositoryFullName)) return { available: false, enabled: false, publication: null };
  const enabled = await isPublishFlowEnabled(repositoryFullName);
  const row = await db.publication.findFirst({
    where: { repositoryFullName },
    orderBy: { sequence: "desc" },
    include: { checks: { orderBy: { updatedAt: "desc" } }, events: { orderBy: { createdAt: "desc" }, take: 20 } },
  });
  if (!row) return { available: true, enabled, publication: null };

  // 現在の対象（head・base）の点検結果だけを出す
  const checks = row.checks.filter((c) => c.headSha === row.headSha && c.baseSha === row.baseSha);
  const publication: PublicationView = {
    id: row.id,
    sequence: row.sequence,
    status: row.status as PublishStatus,
    step: row.step as PublishStep,
    branch: row.branch,
    pullRequestNumber: row.pullRequestNumber,
    version: row.version,
    reason: row.reason,
    needsConfirm: row.reasonKind === "confirm",
    merged: row.mergeSha !== null,
    startedAt: row.createdAt.toISOString(),
    finishedAt: row.finishedAt?.toISOString() ?? null,
    checks: checks.map((c) => ({ kind: c.kind as PublishCheckKind, state: c.state as PublishCheckState, message: c.message })),
    events: row.events.map((e) => ({ message: e.message, createdAt: e.createdAt.toISOString() })),
  };
  return { available: true, enabled, publication };
}

/** 切り替え。新旧を同じリポジトリで同時に動かさないよう、どちらかが進行中なら拒む */
export async function setPublishFlowEnabled(
  repositoryFullName: string,
  enabled: boolean,
  userId: string,
): Promise<{ ok: true } | { ok: false; message: string }> {
  if (await db.publication.findFirst({ where: { activeKey: repositoryFullName }, select: { id: true } })) {
    return { ok: false, message: "進行中の公開があります。完了か中止の後に切り替えてください" };
  }
  if (enabled) {
    const repository = await db.repository.findFirst({ where: { fullName: repositoryFullName }, include: { installation: true } });
    if (!repository) return { ok: false, message: "リポジトリが見つかりません" };
    const token = await getInstallationToken(repository.installation.installationId);
    const open = await fetchOpenPullRequestsForBase(repository.ownerLogin, repository.name, "main", token);
    if (open.length > 0) {
      return { ok: false, message: `main向けのPR（#${open[0].number}）が開いています。旧方式のリリースを終えてから切り替えてください` };
    }
  }
  await db.publishFlowSetting.upsert({
    where: { repositoryFullName },
    create: { repositoryFullName, enabled, updatedByUserId: userId },
    update: { enabled, updatedByUserId: userId },
  });
  return { ok: true };
}
