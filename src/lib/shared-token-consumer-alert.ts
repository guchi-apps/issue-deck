import { db } from "@/lib/db";
import { notMutedWhere } from "@/lib/notifications/push-kinds";
import { isPushConfigured, sendPushNotification, type PushNotificationPayload } from "@/lib/notifications/push";
import { isUniqueConstraintError } from "@/lib/prisma-error";
import { isUnexpectedConsumer, readExpectedConsumers } from "@/lib/shared-tokens";

/**
 * 想定外の利用元が共有トークンを取得したときのPush通知（#4998・#6549）。
 *
 * `X-Shared-Token-Consumer`は認証ではなく自己申告で、`SHARED_TOKEN_API_SECRET`を持つ者は
 * 名前さえ分かれば全トークンを取得できる。**通知が出る時点で値は取得済み**なので、
 * これは止める仕組みではなく気づくための仕組み。想定内の名前を名乗られると検知できない。
 *
 * - 想定利用元が未設定のトークンは対象外（重要なものから設定して段階的に広げる）
 * - 本文はトークン名・利用元・時刻だけで、値は含めない
 * - 同じトークン×利用元の組は`SHARED_TOKEN_ALERT_INTERVAL_MS`に1回だけ鳴らす。記録はDBに置き、
 *   再起動・複数プロセスでも重複しないよう、条件付き更新で「鳴らす権利」を1つだけ取る
 * - 共有トークンはユーザーに紐づかないので、この種類をOFFにしていない全購読へ送る
 */

export const SHARED_TOKEN_ALERT_INTERVAL_MS = 24 * 60 * 60 * 1000;

export type SharedTokenAlertResult = "expected" | "not_configured" | "suppressed" | "notified" | "failed";

type AlertTarget = { id: string; name: string; expectedConsumers: unknown };

function formatJst(date: Date): string {
  return new Intl.DateTimeFormat("ja-JP", {
    timeZone: "Asia/Tokyo",
    dateStyle: "medium",
    timeStyle: "short",
  }).format(date);
}

export function buildSharedTokenAlertPushPayload(
  token: { id: string; name: string },
  consumer: string,
  now: Date,
): PushNotificationPayload {
  return {
    title: "想定外の利用元が共有トークンを取得しました",
    body: `${token.name} ・ 利用元 ${consumer} ・ ${formatJst(now)}（設定＞フリート運用の共有トークンで確認してください）`,
    url: "/dashboard",
    tag: `shared-token:${token.id}:${consumer.toLowerCase()}`,
  };
}

/** 鳴らす権利を取る。初回は行を作り、2回目以降は前回から間隔が空いているときだけ更新できる */
async function claimAlert(sharedTokenId: string, consumer: string, now: Date): Promise<boolean> {
  try {
    await db.sharedTokenConsumerAlert.create({ data: { sharedTokenId, consumer, lastNotifiedAt: now } });
    return true;
  } catch (error) {
    if (!isUniqueConstraintError(error)) throw error;
  }
  const { count } = await db.sharedTokenConsumerAlert.updateMany({
    where: {
      sharedTokenId,
      consumer,
      lastNotifiedAt: { lt: new Date(now.getTime() - SHARED_TOKEN_ALERT_INTERVAL_MS) },
    },
    data: { lastNotifiedAt: now },
  });
  return count > 0;
}

export async function notifyUnexpectedSharedTokenConsumer(
  token: AlertTarget,
  rawConsumer: string,
  { now = new Date() }: { now?: Date } = {},
): Promise<SharedTokenAlertResult> {
  if (!isUnexpectedConsumer(readExpectedConsumers(token.expectedConsumers), rawConsumer)) return "expected";
  if (!isPushConfigured()) return "not_configured";
  const targets = await db.pushSubscription.findMany({
    where: { user: notMutedWhere("shared-token") },
    select: { id: true, endpoint: true, p256dh: true, auth: true },
  });
  // 宛先が無いときは権利を取らず、購読が増えた後の取得で鳴らす
  if (targets.length === 0) return "not_configured";

  const consumer = rawConsumer.trim().toLowerCase();
  if (!(await claimAlert(token.id, consumer, now))) return "suppressed";

  try {
    const { sent } = await sendPushNotification(targets, buildSharedTokenAlertPushPayload(token, rawConsumer.trim(), now));
    if (sent > 0) return "notified";
  } catch {
    // 下で権利を返す
  }
  // 1件も届かなかったら権利を返し、次の取得で鳴らし直す
  await db.sharedTokenConsumerAlert
    .updateMany({ where: { sharedTokenId: token.id, consumer, lastNotifiedAt: now }, data: { lastNotifiedAt: new Date(0) } })
    .catch(() => undefined);
  console.warn(`[shared-token-alert] 想定外の利用元の通知に失敗しました（${token.name} / ${consumer}）`);
  return "failed";
}
