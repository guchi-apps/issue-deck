import type { ManualStepCommandApproval } from "@prisma/client";

import { db } from "@/lib/db";
import {
  COMMAND_APPROVAL_LOST_MS,
  type CommandApprovalDecision,
  type CommandApprovalRejection,
  type CommandApprovalStatus,
  type CommandApprovalView,
} from "@/lib/dispatch/command-approval";
import { resolveSessionPlanCheckUser } from "@/lib/dispatch/session-plan";
import type { ManualStepCommandTarget } from "@/lib/manual-step-approval";

/**
 * 手作業セッションのコマンド承認（#6678）のうち、DBに触る部分。
 *
 * **1行が1回のツール呼び出しに対応する。** 質問（`question-requests.ts`）と違って、新しい依頼が
 * 来ても同じIssueの古い依頼を畳まない——サブエージェントなどから同時に来た依頼は、どれも
 * 自分の答えを待っている。
 */

function toView(
  row: ManualStepCommandApproval,
  previous: ManualStepCommandApproval | null = null,
): CommandApprovalView {
  return {
    id: row.id,
    repositoryFullName: row.repositoryFullName,
    issueNumber: row.issueNumber,
    hostName: row.hostName,
    toolName: row.toolName,
    command: row.command,
    description: row.description,
    cwd: row.cwd,
    target: row.target as ManualStepCommandTarget,
    impact: row.impact.split("\n").filter((line) => line !== ""),
    status: row.status,
    expiresAt: row.expiresAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
    previous: previous?.decidedAt
      ? {
          toolName: previous.toolName,
          command: previous.command,
          decidedAt: previous.decidedAt.toISOString(),
          delivered: previous.deliveredAt !== null,
        }
      : null,
  };
}

export async function createCommandApproval(params: {
  repositoryFullName: string;
  issueNumber: number;
  hostName: string | null;
  toolName: string;
  command: string;
  description: string | null;
  cwd: string | null;
  target: ManualStepCommandTarget;
  impact: readonly string[];
  waitSeconds: number;
  now?: Date;
}): Promise<string> {
  const now = params.now ?? new Date();
  const created = await db.manualStepCommandApproval.create({
    data: {
      repositoryFullName: params.repositoryFullName,
      issueNumber: params.issueNumber,
      hostName: params.hostName,
      toolName: params.toolName,
      command: params.command,
      description: params.description,
      cwd: params.cwd,
      target: params.target,
      impact: params.impact.map((line) => line.replace(/\s+/g, " ")).join("\n"),
      lastPolledAt: now,
      expiresAt: new Date(now.getTime() + params.waitSeconds * 1000),
    },
    select: { id: true },
  });
  return created.id;
}

/** 待ちの生存を書く間隔。フックは数秒おきに来るので、毎回は書かない */
const POLL_TOUCH_INTERVAL_MS = 60 * 1000;

/** フックが結論を取りに来る。行が無ければ`null` */
export async function pollCommandApproval(
  id: string,
  now: Date = new Date(),
): Promise<CommandApprovalStatus | null> {
  const row = await db.manualStepCommandApproval.findUnique({ where: { id } });
  if (!row) return null;

  if (row.status === "WAITING") {
    if (row.expiresAt.getTime() > now.getTime()) {
      if (now.getTime() - row.lastPolledAt.getTime() >= POLL_TOUCH_INTERVAL_MS) {
        await db.manualStepCommandApproval.updateMany({
          where: { id, status: "WAITING" },
          data: { lastPolledAt: now },
        });
      }
      return "WAITING";
    }
    await expire([row], now);
    // 期限と同時に押されていれば、そちらの結論が残っている
    return (await db.manualStepCommandApproval.findUnique({ where: { id } }))?.status ?? null;
  }
  if (row.deliveredAt === null) {
    await db.manualStepCommandApproval.update({ where: { id }, data: { deliveredAt: now } });
  }
  return row.status;
}

/** フックが待つのをやめた。**押しても誰も受け取らない依頼を残さない** */
export async function releaseCommandApproval(id: string, now: Date = new Date()): Promise<void> {
  const row = await db.manualStepCommandApproval.findUnique({ where: { id } });
  if (row?.status === "WAITING") await expire([row], now);
}

/** 画面から押した結果を書き込む。**`WAITING`のときだけ通す**（1回で確定する） */
export async function decideCommandApproval(params: {
  id: string;
  decision: CommandApprovalDecision;
  decidedByUserId: string;
  now?: Date;
}): Promise<{ ok: true; approval: CommandApprovalView } | { ok: false; rejection: CommandApprovalRejection }> {
  const now = params.now ?? new Date();
  const updated = await db.manualStepCommandApproval.updateMany({
    where: { id: params.id, status: "WAITING", expiresAt: { gt: now } },
    data: {
      status: params.decision === "approve" ? "APPROVED" : "REJECTED",
      decidedByUserId: params.decidedByUserId,
      decidedAt: now,
    },
  });
  const row = await db.manualStepCommandApproval.findUnique({ where: { id: params.id } });
  if (!row) return { ok: false, rejection: "not_found" };
  if (updated.count === 0) {
    return { ok: false, rejection: row.status === "WAITING" || row.status === "EXPIRED" ? "expired" : "already_decided" };
  }
  await resolveCheckUserIfSettled(row);
  return { ok: true, approval: toView(row) };
}

/** 画面が読む一覧（待っているものだけ）。取りに来なくなった・期限の過ぎた待ちはここで畳む */
export async function listWaitingCommandApprovals(
  userId: string,
  now: Date = new Date(),
): Promise<CommandApprovalView[]> {
  await sweepCommandApprovals(now);
  const rows = await db.manualStepCommandApproval.findMany({
    where: { status: "WAITING" },
    // 先に来た依頼から並べる。後から来たものが割り込むと、押す直前に中身が入れ替わる
    orderBy: { createdAt: "asc" },
    take: 50,
  });
  if (rows.length === 0) return [];
  // コマンドの全文を返すので、**連携しているリポジトリのぶんだけ**にする
  const accessible = await db.repository.findMany({
    where: {
      fullName: { in: [...new Set(rows.map((row) => row.repositoryFullName))] },
      installation: { userInstallations: { some: { userId } } },
    },
    select: { fullName: true },
  });
  const names = new Set(accessible.map((repository) => repository.fullName));
  return Promise.all(
    rows
      .filter((row) => names.has(row.repositoryFullName))
      .map(async (row) => toView(row, await findPreviousApproved(row, now))),
  );
}

/** これより前の許可は「直前」として出さない（承認の待ち時間より長く空いたもの） */
const PREVIOUS_APPROVAL_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * 画面の「直前の操作は許可済み」に出す依頼。**直前の依頼が許可されたときだけ返す**——直前が却下・
 * 期限切れなのに、さらに前の許可を遡って出さない（#6738）。前のセッションで許可したものも出さない。
 */
async function findPreviousApproved(
  row: ManualStepCommandApproval,
  now: Date,
): Promise<ManualStepCommandApproval | null> {
  const issue = { repositoryFullName: row.repositoryFullName, issueNumber: row.issueNumber };
  const [previous, session] = await Promise.all([
    db.manualStepCommandApproval.findFirst({
      where: { ...issue, id: { not: row.id }, status: { not: "WAITING" }, createdAt: { lte: row.createdAt } },
      orderBy: { createdAt: "desc" },
    }),
    // いまのセッションがいつ始まったか。同じ名前で起こし直した行は`firstSeenAt`が入れ直される
    db.dispatchSession.findFirst({
      where: issue,
      orderBy: { firstSeenAt: "desc" },
      select: { firstSeenAt: true },
    }),
  ]);
  if (previous?.status !== "APPROVED" || !previous.decidedAt) return null;
  const since = Math.max(
    now.getTime() - PREVIOUS_APPROVAL_MAX_AGE_MS,
    session?.firstSeenAt.getTime() ?? 0,
  );
  return previous.decidedAt.getTime() >= since ? previous : null;
}

export async function sweepCommandApprovals(now: Date = new Date()): Promise<void> {
  const rows = await db.manualStepCommandApproval.findMany({
    where: {
      status: "WAITING",
      OR: [
        { expiresAt: { lte: now } },
        { lastPolledAt: { lte: new Date(now.getTime() - COMMAND_APPROVAL_LOST_MS) } },
      ],
    },
  });
  if (rows.length > 0) await expire(rows, now);
}

async function expire(rows: ManualStepCommandApproval[], now: Date): Promise<void> {
  const issues = new Map<string, ManualStepCommandApproval>();
  for (const row of rows) {
    const updated = await db.manualStepCommandApproval.updateMany({
      where: { id: row.id, status: "WAITING" },
      data: { status: "EXPIRED", deliveredAt: now },
    });
    if (updated.count > 0) issues.set(`${row.repositoryFullName}#${row.issueNumber}`, row);
  }
  for (const row of issues.values()) await resolveCheckUserIfSettled(row);
}

/** 同じIssueに答えを待つものが残っていなければ、依頼のときに付けた`00.check-user`を外す */
async function resolveCheckUserIfSettled(row: {
  repositoryFullName: string;
  issueNumber: number;
}): Promise<void> {
  const where = {
    repositoryFullName: row.repositoryFullName,
    issueNumber: row.issueNumber,
    status: "WAITING" as const,
  };
  const [approvals, questions] = await Promise.all([
    db.manualStepCommandApproval.count({ where }),
    db.sessionQuestionRequest.count({ where }),
  ]);
  if (approvals + questions > 0) return;
  await resolveSessionPlanCheckUser({
    repositoryFullName: row.repositoryFullName,
    issueNumber: row.issueNumber,
  });
}
