/**
 * 新方式の公開フロー（#5713）の通知。鳴らすのは「あなたの番」と公開完了だけ（#5712）。
 * 種類は「あなたの番」が「本番マージ待ち」（`release-merge`）、公開完了が「リリース完了」（`release`）。
 * 例外は投げない。
 */
import { checkFlowKey, withCheckFlow } from "@/lib/check-flow/queue";
import { db } from "@/lib/db";
import { isPushConfigured, sendPushNotification, type PushNotificationPayload } from "@/lib/notifications/push";
import { notMutedWhere } from "@/lib/notifications/push-kinds";
import { PUBLISH_DONE_TAG_PREFIX, PUBLISH_TAG_PREFIX } from "@/lib/notifications/stale-push";
import { publishScreenHref } from "@/lib/publish-flow/branch";
import { getNoDeployRelease } from "@/lib/publish-flow/manual-release";

export type PublishPush = {
  repositoryFullName: string;
  publicationId: string;
  kind: "your_turn" | "done";
  version: string | null;
  reason: string | null;
  /** 稼働版の照合が無く、利用者の確認で完了した（#6416）。機械で照合したように書かない */
  confirmedByUser?: boolean;
};

export function buildPublishPushPayload(push: PublishPush): PushNotificationPayload {
  const name = push.repositoryFullName.split("/")[1] ?? push.repositoryFullName;
  const version = push.version ? ` v${push.version}` : "";
  return {
    title: `${name}${version} ・ ${push.kind === "done" ? "公開が完了しました" : "あなたの番です"}`,
    body:
      push.kind === "done"
        ? push.confirmedByUser
          ? "利用者の確認で公開を完了しました"
          : (getNoDeployRelease(push.repositoryFullName)?.pushBody ?? "本番の稼働版を確認しました")
        : (push.reason?.split("\n")[0] ?? "公開の画面で理由を確認してください"),
    // 「あなたの番」はスマホで全画面の確認待ちに直接開く（#6677）
    url:
      push.kind === "your_turn"
        ? withCheckFlow(
            publishScreenHref(push.repositoryFullName),
            checkFlowKey("publish", push.repositoryFullName),
          )
        : publishScreenHref(push.repositoryFullName),
    // 公開完了は「あなたの番」とタグを分け、リリース履歴を開いたら閉じられるようにする（#6241）。
    // `replaces`を添えて、完了の通知が同じ公開の「あなたの番」を置き換える動きは保つ
    ...(push.kind === "done"
      ? {
          tag: `${PUBLISH_DONE_TAG_PREFIX}${push.publicationId}`,
          replaces: `${PUBLISH_TAG_PREFIX}${push.publicationId}`,
        }
      : { tag: `${PUBLISH_TAG_PREFIX}${push.publicationId}` }),
  };
}

export async function sendPublishPush(push: PublishPush): Promise<void> {
  try {
    if (!isPushConfigured()) return;
    const repository = await db.repository.findFirst({
      where: { fullName: push.repositoryFullName },
      select: { id: true, installationId: true },
    });
    if (!repository) return;
    const targets = await db.pushSubscription.findMany({
      where: {
        user: {
          userInstallations: { some: { installationId: repository.installationId } },
          hiddenRepositories: { none: { repositoryId: repository.id } },
          ...notMutedWhere(push.kind === "done" ? "release" : "release-merge"),
        },
      },
      select: { id: true, endpoint: true, p256dh: true, auth: true },
    });
    if (targets.length > 0) await sendPushNotification(targets, buildPublishPushPayload(push));
  } catch (error) {
    console.error("[publish-flow] Push通知に失敗しました", push.repositoryFullName, error);
  }
}
