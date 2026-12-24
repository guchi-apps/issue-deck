import { db } from "@/lib/db";
import { buildPullRequestId } from "@/lib/github-reference";
import { notMutedWhere } from "@/lib/notifications/push-kinds";
import { publishScreenHref } from "@/lib/publish-flow/branch";
import { isPushConfigured, sendPushNotification, type PushNotificationPayload } from "@/lib/notifications/push";

/**
 * リリース完了系列（自動公開を含む）が止まって人へ渡したときのPush通知（#5325）。
 *
 * 以前は最新の修正Issueへ`00.check-user`＋`01.check-blocked`を付け、確認待ちのPush（`check-user-push.ts`）に
 * 鳴らしてもらっていた。確認する操作はリリース候補の画面にあるのに札は修正Issueに付くため、「ユーザーの確認待ち」に
 * 修正Issueが並んでいた。札を付けずに鳴らすため、止めた時点でここから直接送る。
 *
 * 種類は「本番マージ待ち」（`release-merge`）に含める。どちらも「リリース候補が人の番で止まっている」知らせで、
 * タップ先も同じ候補PRの詳細になる。送ったら`ReleaseMergePushNotice`の席も取り、同じ候補が巡回
 * （`release-merge-push.ts`。自動公開の停止は工程上も人の番になる）で続けて鳴り直さないようにする。
 *
 * 呼ぶのは系列を`needs_attention`へ移せた1回だけ（`handOff`）なので、ここでは重複を見ない。例外は投げない。
 */
export type ReleaseCompletionStopPush = {
  repositoryFullName: string;
  pullRequestNumber: number;
  /** 自動公開（公開承認から始めた系列）か */
  publish: boolean;
  /** 止めた理由の1行（`releaseCompletionStopMessage`） */
  reason: string | null;
};

export function buildReleaseCompletionStopPushPayload(stop: ReleaseCompletionStopPush): PushNotificationPayload {
  const repositoryName = stop.repositoryFullName.split("/")[1] ?? stop.repositoryFullName;
  const pullRequestId = buildPullRequestId(stop.repositoryFullName, stop.pullRequestNumber);
  const reason = stop.reason?.split("\n")[0]?.trim() || "リリース候補の画面で理由を確認してください";
  return {
    title: `${repositoryName} ・ ${stop.publish ? "自動公開が停止" : "リリースの自動対応が停止"}`,
    body: `#${stop.pullRequestNumber} ${reason}`,
    // 本番マージ待ちのPush（`buildReleaseMergePushPayload`）と同じ候補PRの詳細を開く
    url: `/dashboard?pane=pull-requests&pr=${encodeURIComponent(pullRequestId)}&mscreen=pull-requests`,
    tag: `release-merge:${pullRequestId}`,
  };
}

/** そのリポジトリの「本番マージ待ち」を受け取る購読。リポジトリが無ければnull */
async function findReleasePushTargets(repositoryFullName: string) {
  const repository = await db.repository.findFirst({
    where: { fullName: repositoryFullName },
    select: { id: true, installationId: true },
  });
  if (!repository) return null;
  return db.pushSubscription.findMany({
    where: {
      user: {
        userInstallations: { some: { installationId: repository.installationId } },
        hiddenRepositories: { none: { repositoryId: repository.id } },
        ...notMutedWhere("release-merge"),
      },
    },
    select: { id: true, endpoint: true, p256dh: true, auth: true },
  });
}

export async function sendReleaseCompletionStopPush(stop: ReleaseCompletionStopPush, now: Date = new Date()): Promise<void> {
  try {
    if (!isPushConfigured()) return;
    const targets = await findReleasePushTargets(stop.repositoryFullName);
    if (!targets) return;
    const key = { repositoryFullName: stop.repositoryFullName, pullRequestNumber: stop.pullRequestNumber };
    await db.releaseMergePushNotice.upsert({
      where: { repositoryFullName_pullRequestNumber: key },
      create: { ...key, notifiedAt: now },
      update: { notifiedAt: now },
    });
    if (targets.length === 0) return;
    await sendPushNotification(targets, buildReleaseCompletionStopPushPayload(stop));
  } catch (error) {
    console.error("[release-completion] 停止のPush通知に失敗しました", stop.repositoryFullName, stop.pullRequestNumber, error);
  }
}

export function buildReleaseCandidateFailurePushPayload(repositoryFullName: string, reason: string): PushNotificationPayload {
  const repositoryName = repositoryFullName.split("/")[1] ?? repositoryFullName;
  return {
    title: `${repositoryName} ・ リリース候補の作成に失敗`,
    body: reason.split("\n")[0].trim(),
    url: publishScreenHref(repositoryFullName),
    tag: `release-candidate-failed:${repositoryFullName}`,
  };
}

/** 候補の作成が失敗・期限切れになったときの通知（#5773）。PRがまだ無いのでリリース画面を開く。例外は投げない */
export async function sendReleaseCandidateFailurePush(repositoryFullName: string, reason: string): Promise<void> {
  try {
    if (!isPushConfigured()) return;
    const targets = await findReleasePushTargets(repositoryFullName);
    if (!targets || targets.length === 0) return;
    await sendPushNotification(targets, buildReleaseCandidateFailurePushPayload(repositoryFullName, reason));
  } catch (error) {
    console.error("[release-rc] 作成失敗のPush通知に失敗しました", repositoryFullName, error);
  }
}
