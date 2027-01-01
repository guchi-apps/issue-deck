/**
 * 人に頼むまま返事が終わったセッションを拾う（#6809）。
 *
 * 文章で「お願いします」と書いて返事を終えると`Stop`しか飛ばず、`00.check-user`が付かない。
 * 返事の終了時にフックがここへ問い合わせ、**頼める先が無ければ1回だけ差し戻す**（差し戻すかは
 * フックが決める）。それでも残れば`sweepUnattendedTurnEnds`が猶予のあとに引き上げる。
 *
 * 「頼める先がある」＝Issueがclose済み／`00.check-user`済み／マージ済みか下書きでないopenなPRが
 * ある／質問・計画・依存先・秘密値・コマンドの承認の待ちか、届ける途中のジョブがある。
 */

import { db } from "@/lib/db";
import { resolveInstallationToken } from "@/lib/dispatch/installation-token";
import { buildRepairOutputExcerpt } from "@/lib/dispatch/repair-handoff";
import { escalateInterruptedSession, hasStallEscalationComment } from "@/lib/dispatch/session-escalation";
import { recordDispatchSessionInterruption } from "@/lib/dispatch/sessions";
import { CHECK_USER_LABEL } from "@/lib/github/approval-labels";
import { fetchIssue } from "@/lib/github/issues-api";
import { GITHUB_API, githubFetch } from "@/lib/github/request";
import { parseRepositoryFullName } from "@/lib/local-session";
import { loadPrivacyTermValues } from "@/lib/privacy/check";
import { findPrivacyTermMatches } from "@/lib/privacy/match";

/** 返事が終わってから引き上げるまでの猶予 */
export const TURN_END_GRACE_MS = 10 * 60 * 1000;

/** 判定を終えられなかった（失敗・処理の中断）行を、やり直すまでの間隔 */
export const TURN_END_RETRY_MS = 10 * 60 * 1000;

/** 終了の前後で時計がずれても「動いた」と読まないための余裕 */
const CLOCK_SKEW_MS = 60 * 1000;

/** 1回の巡回で判定する件数（払い出しの応答を待たせないため） */
const SWEEP_LIMIT = 3;

const EXCERPT_MAX_LENGTH = 1000;

/** `null`は確かめられなかった（GitHubへ届かない・未接続） */
export async function hasSomewhereToAsk(params: {
  repositoryFullName: string;
  issueNumber: number;
  /** このセッション自身が付けた`00.check-user`をこれから外す場合は、ラベルを理由にしない */
  ignoreCheckUserLabel?: boolean;
  now?: Date;
}): Promise<boolean | null> {
  const { repositoryFullName, issueNumber } = params;
  const now = params.now ?? new Date();
  const target = { repositoryFullName, issueNumber };
  const waiting = { ...target, status: "WAITING" as const, expiresAt: { gt: now } };

  const waits = await Promise.all([
    db.sessionPlanRequest.findFirst({ where: waiting, select: { id: true } }),
    db.sessionQuestionRequest.findFirst({ where: waiting, select: { id: true } }),
    db.manualStepCommandApproval.findFirst({ where: waiting, select: { id: true } }),
    db.sessionDependencyWait.findFirst({
      where: { activeKey: `${repositoryFullName}#${issueNumber}` },
      select: { id: true },
    }),
    db.secretInputRequest.findFirst({
      where: { ...target, activeKey: { not: null } },
      select: { id: true },
    }),
    db.dispatchJob.findFirst({
      where: { ...target, status: { in: ["QUEUED", "CLAIMED", "RUNNING"] } },
      select: { id: true },
    }),
  ]);
  if (waits.some((row) => row !== null)) return true;

  const parsed = parseRepositoryFullName(repositoryFullName);
  if (!parsed) return null;
  try {
    const token = await resolveInstallationToken(repositoryFullName);
    if (!token) return null;

    const issue = await fetchIssue(parsed.owner, parsed.repo, issueNumber, token);
    if (!issue || issue.state === "closed") return true;
    const labels = issue.labels.map((label) => (typeof label === "string" ? label : label.name));
    if (!params.ignoreCheckUserLabel && labels.includes(CHECK_USER_LABEL)) return true;

    const head = encodeURIComponent(`${parsed.owner}:issue-${issueNumber}`);
    const res = await githubFetch(
      `${GITHUB_API}/repos/${parsed.owner}/${parsed.repo}/pulls?head=${head}&state=all&per_page=20`,
      token,
    );
    if (!res.ok) return null;
    const pulls = (await res.json()) as {
      state: string;
      draft?: boolean;
      merged_at: string | null;
    }[];
    return pulls.some((pull) => pull.merged_at !== null || (pull.state === "open" && !pull.draft));
  } catch (error) {
    console.error(
      `[dispatch] 返事の終了を確かめられませんでした（${repositoryFullName}#${issueNumber}）`,
      error,
    );
    return null;
  }
}

/** Issueへ載せる最後の返事の末尾。秘密値などを伏せ、公開しない語に当たれば載せない */
export async function buildTurnEndExcerpt(raw: unknown): Promise<string | null> {
  const redacted = buildRepairOutputExcerpt(raw);
  if (!redacted) return null;
  const excerpt =
    redacted.length > EXCERPT_MAX_LENGTH ? `…${redacted.slice(-EXCERPT_MAX_LENGTH)}` : redacted;
  try {
    const full = typeof raw === "string" ? raw : "";
    if (findPrivacyTermMatches(full, await loadPrivacyTermValues()).length > 0) return null;
  } catch (error) {
    // 点検できないものは公開しない
    console.error("[dispatch] 返事の抜粋を点検できませんでした", error);
    return null;
  }
  return excerpt;
}

export type TurnEndVerdict = {
  /** 頼める先が無い。フックが1回だけ差し戻してよい */
  needsAsk: boolean;
};

/**
 * 返事の終了を記録し、頼める先があるかを返す。頼める先が無い（確かめられないを含む）ときは
 * 記録を残し、`sweepUnattendedTurnEnds`が後で判定し直す。
 */
export async function recordTurnEnd(params: {
  repositoryFullName: string;
  issueNumber: number;
  hostName: string;
  tmuxSessionName: string;
  /** 裏の処理が残っていて、あとで続きが走る */
  busy: boolean;
  ignoreCheckUserLabel: boolean;
  lastMessage: unknown;
  now?: Date;
}): Promise<TurnEndVerdict> {
  const now = params.now ?? new Date();
  const asked = params.busy
    ? true
    : await hasSomewhereToAsk({ ...params, now });
  const unattended = asked !== true;
  await db.dispatchSession.updateMany({
    where: { host: params.hostName, tmuxSessionName: params.tmuxSessionName },
    data: {
      turnEndedAt: unattended ? now : null,
      turnEndExcerpt: unattended ? await buildTurnEndExcerpt(params.lastMessage) : null,
      turnEndCheckedAt: null,
    },
  });
  // 確かめられないときは差し戻さない（フェイルオープン）
  return { needsAsk: asked === false };
}

/**
 * 猶予を過ぎても動きの無いセッションを引き上げる。pollerの`claim`に相乗りする。
 *
 * `turnEndCheckedAt`は判定を始めた印で、判定し終えたら`turnEndedAt`を消す。失敗や処理の中断で
 * 消せなかった行は、`TURN_END_RETRY_MS`の後にやり直す。
 */
export async function sweepUnattendedTurnEnds(now = new Date()): Promise<number> {
  const due = await db.dispatchSession.findMany({
    where: {
      OR: [
        { turnEndCheckedAt: null },
        { turnEndCheckedAt: { lte: new Date(now.getTime() - TURN_END_RETRY_MS) } },
      ],
      turnEndedAt: { not: null, lte: new Date(now.getTime() - TURN_END_GRACE_MS) },
    },
    orderBy: { turnEndedAt: "asc" },
    take: SWEEP_LIMIT,
  });

  let escalated = 0;
  for (const session of due) {
    // 取り合い（同時に届いた`claim`）を避けるため、先に印を立てる
    const claimed = await db.dispatchSession.updateMany({
      // `turnEndedAt`も照合する。取得後に次の返事の終了が記録されても印はnullのままのことがある
      where: {
        id: session.id,
        turnEndCheckedAt: session.turnEndCheckedAt,
        turnEndedAt: session.turnEndedAt,
      },
      data: { turnEndCheckedAt: now },
    });
    if (claimed.count === 0 || !session.turnEndedAt) continue;

    // その間に次の返事の終了が記録されていたら触らない
    const current = { id: session.id, turnEndCheckedAt: now, turnEndedAt: session.turnEndedAt };
    const finish = () =>
      db.dispatchSession.updateMany({
        where: current,
        data: { turnEndedAt: null, turnEndExcerpt: null },
      });

    const endedAt = session.turnEndedAt.getTime() + CLOCK_SKEW_MS;
    const moved =
      (session.stepSeenAt?.getTime() ?? 0) > endedAt ||
      (session.activity === "WORKING" && (session.activityAt?.getTime() ?? 0) > endedAt) ||
      (session.interruptedAt !== null && session.interruptedAt >= session.turnEndedAt);
    // 人が終了させたセッションは扱わない。仕組みが畳んだもの（`reapReason`あり）は扱う
    if (moved || (session.state !== "ALIVE" && session.reapReason === null)) {
      await finish();
      continue;
    }
    const killed = await db.dispatchJob.findFirst({
      where: {
        repositoryFullName: session.repositoryFullName,
        issueNumber: session.issueNumber,
        kind: "KILL",
        createdAt: { gte: session.turnEndedAt },
      },
      select: { id: true },
    });
    if (killed) {
      await finish();
      continue;
    }

    // 前回の引き上げがコメントまで進んでいたら、自分が付けた`00.check-user`を理由にしない
    let partlyEscalated: boolean | null = false;
    if (session.turnEndCheckedAt) {
      partlyEscalated = await hasStallEscalationComment({
        repositoryFullName: session.repositoryFullName,
        issueNumber: session.issueNumber,
        reason: "turn_end_unattended",
        since: session.turnEndedAt,
      });
      if (partlyEscalated === null) continue;
    }

    const asked = await hasSomewhereToAsk({
      repositoryFullName: session.repositoryFullName,
      issueNumber: session.issueNumber,
      ignoreCheckUserLabel: partlyEscalated,
      now,
    });
    // 確かめられない。印を残し、間隔を置いてやり直す
    if (asked === null) continue;
    if (asked) {
      await finish();
      continue;
    }

    // 確認している間に次の返事が終わっていたら、古い返事では引き上げない
    if (!(await db.dispatchSession.findFirst({ where: current, select: { id: true } }))) continue;

    const ok = await escalateInterruptedSession({
      repositoryFullName: session.repositoryFullName,
      issueNumber: session.issueNumber,
      hostName: session.host,
      tmuxSessionName: session.tmuxSessionName,
      detail: "人に頼む手段を使わずに返事が終わり、そのまま動いていません。",
      excerpt: session.turnEndExcerpt,
      remoteControlUrl: session.remoteControlUrl,
      reason: "turn_end_unattended",
    });
    if (!ok) continue;
    // 中断の記録は成功した後に残す（先に残すと、やり直しで「動いた」と読まれる）
    await recordDispatchSessionInterruption({
      hostName: session.host,
      tmuxSessionName: session.tmuxSessionName,
      reason: "turn_end_unattended",
      now,
    });
    await finish();
    escalated += 1;
  }
  return escalated;
}
