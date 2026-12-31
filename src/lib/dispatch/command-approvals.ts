import type { ManualStepCommandApproval, ManualStepCommandPlanItem } from "@prisma/client";

import { db } from "@/lib/db";
import {
  COMMAND_APPROVAL_LOST_MS,
  type ActiveCommandPlanView,
  type CommandApprovalDecision,
  type CommandApprovalRejection,
  type CommandApprovalStatus,
  type CommandApprovalView,
  type CommandPlanItemView,
} from "@/lib/dispatch/command-approval";
import { resolveSessionPlanCheckUser } from "@/lib/dispatch/session-plan";
import type { ManualStepCommandTarget } from "@/lib/manual-step-approval";
import {
  COMMAND_PLAN_TOOL_NAME,
  COMMAND_PLAN_VALID_MS,
  type CommandPlanItem,
} from "@/lib/manual-step-command-plan";

/**
 * 手作業セッションのコマンド承認（#6678）のうち、DBに触る部分。
 *
 * **1行が1回のツール呼び出しに対応する。** 質問（`question-requests.ts`）と違って、新しい依頼が
 * 来ても同じIssueの古い依頼を畳まない——サブエージェントなどから同時に来た依頼は、どれも
 * 自分の答えを待っている。
 */

const splitImpact = (impact: string) => impact.split("\n").filter((line) => line !== "");
const joinImpact = (impact: readonly string[]) => impact.map((line) => line.replace(/\s+/g, " ")).join("\n");

function toItemView(item: ManualStepCommandPlanItem): CommandPlanItemView {
  return {
    id: item.id,
    title: item.title,
    condition: item.condition,
    undo: item.undo,
    command: item.command,
    target: item.target as ManualStepCommandTarget,
    impact: splitImpact(item.impact),
    maxUses: item.maxUses,
    uses: item.uses,
    lastUsedAt: item.lastUsedAt?.toISOString() ?? null,
  };
}

function toView(
  row: ManualStepCommandApproval & { planItems?: ManualStepCommandPlanItem[] },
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
    impact: splitImpact(row.impact),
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
    planItems: (row.planItems ?? []).map(toItemView),
  };
}

export async function createCommandApproval(params: {
  repositoryFullName: string;
  issueNumber: number;
  hostName: string | null;
  sessionId?: string | null;
  toolName: string;
  command: string;
  description: string | null;
  cwd: string | null;
  target: ManualStepCommandTarget;
  impact: readonly string[];
  waitSeconds: number;
  /** これから行う操作の一覧（#6760） */
  planItems?: readonly CommandPlanItem[];
  now?: Date;
}): Promise<string> {
  const now = params.now ?? new Date();
  const created = await db.manualStepCommandApproval.create({
    data: {
      repositoryFullName: params.repositoryFullName,
      issueNumber: params.issueNumber,
      hostName: params.hostName,
      sessionId: params.sessionId ?? null,
      toolName: params.toolName,
      command: params.command,
      description: params.description,
      cwd: params.cwd,
      target: params.target,
      impact: joinImpact(params.impact),
      lastPolledAt: now,
      expiresAt: new Date(now.getTime() + params.waitSeconds * 1000),
      ...(params.planItems && {
        planItems: {
          create: params.planItems.map((item, position) => ({ ...item, position, impact: joinImpact(item.impact) })),
        },
      }),
    },
    select: { id: true },
  });
  return created.id;
}

/**
 * 承認済みの一覧（#6760）に載っている実行なら、1回ぶんを使い、許可済みの依頼を作ってidを返す。
 * フックは普通の承認と同じく結論を取りに来る。載っていなければ`null`（1件ずつ聞く）。
 *
 * **同じIssue・同じセッション・同じ場所で、コマンドが1文字も違わないときだけ。** 比較はここで行う
 * （DBの照合順序は、大文字小文字や末尾の空白の違いを同じとみなす）。
 * 画面の帯（`listActiveCommandPlans`）に出ない一覧は使わない——起こし直して同じ会話へ戻った
 * セッションは`sessionId`が変わらず、取り消せないまま効いてしまう（#6777）。
 */
export async function consumeCommandPlanItem(params: {
  repositoryFullName: string;
  issueNumber: number;
  hostName: string | null;
  sessionId: string | null;
  toolName: string;
  command: string;
  cwd: string;
  now?: Date;
}): Promise<string | null> {
  const { sessionId, command, cwd, toolName } = params;
  if (!sessionId || toolName !== "Bash") return null;
  const now = params.now ?? new Date();
  const plans = await db.manualStepCommandApproval.findMany({
    where: {
      repositoryFullName: params.repositoryFullName,
      issueNumber: params.issueNumber,
      sessionId,
      toolName: COMMAND_PLAN_TOOL_NAME,
      status: "APPROVED",
      decidedAt: { gt: new Date(now.getTime() - COMMAND_PLAN_VALID_MS) },
    },
    include: { planItems: { where: { approved: true }, orderBy: { position: "asc" } } },
    orderBy: { createdAt: "asc" },
  });
  if (plans.length === 0) return null;
  const sessions = await findAliveSessions([params]);
  for (const plan of plans) {
    if (plan.sessionId !== sessionId || plan.cwd !== cwd || !isPlanOfAliveSession(plan, sessions)) continue;
    for (const item of plan.planItems) {
      if (item.command !== command || item.uses >= item.maxUses) continue;
      // 同時に来た実行と取り消しに負けたら、使ったことにしない
      const used = await db.manualStepCommandPlanItem.updateMany({
        where: { id: item.id, approved: true, uses: item.uses },
        data: { uses: { increment: 1 }, lastUsedAt: now },
      });
      if (used.count === 0) continue;
      const created = await db.manualStepCommandApproval.create({
        data: {
          repositoryFullName: params.repositoryFullName,
          issueNumber: params.issueNumber,
          hostName: params.hostName,
          sessionId,
          toolName,
          command,
          description: item.title,
          cwd,
          target: item.target,
          impact: item.impact,
          status: "APPROVED",
          decidedByUserId: plan.decidedByUserId,
          decidedAt: now,
          lastPolledAt: now,
          expiresAt: now,
        },
        select: { id: true },
      });
      return created.id;
    }
  }
  return null;
}

/** 承認済みの一覧の、まだ使っていない分を取り消す（#6760） */
export async function revokeCommandPlan(approvalId: string): Promise<void> {
  await db.manualStepCommandPlanItem.updateMany({
    where: { approvalId, approved: true },
    data: { approved: false },
  });
}

type IssueKey = { repositoryFullName: string; issueNumber: number };

function findAliveSessions(issues: readonly IssueKey[]) {
  return db.dispatchSession.findMany({
    where: {
      state: "ALIVE",
      repositoryFullName: { in: [...new Set(issues.map((issue) => issue.repositoryFullName))] },
      issueNumber: { in: [...new Set(issues.map((issue) => issue.issueNumber))] },
    },
    select: { repositoryFullName: true, issueNumber: true, firstSeenAt: true },
  });
}

/** 一覧を承認した時点から動き続けているセッションがあるか。起こし直すと`firstSeenAt`が入れ直される */
function isPlanOfAliveSession(
  plan: IssueKey & { decidedAt: Date | null },
  sessions: Awaited<ReturnType<typeof findAliveSessions>>,
): boolean {
  const { decidedAt } = plan;
  return (
    decidedAt !== null &&
    sessions.some(
      (session) =>
        session.repositoryFullName === plan.repositoryFullName &&
        session.issueNumber === plan.issueNumber &&
        session.firstSeenAt <= decidedAt,
    )
  );
}

/** 画面に出す、承認済みで効いている一覧（#6760）。動いているセッションのものだけ */
export async function listActiveCommandPlans(
  userId: string,
  now: Date = new Date(),
): Promise<ActiveCommandPlanView[]> {
  const rows = await db.manualStepCommandApproval.findMany({
    where: {
      toolName: COMMAND_PLAN_TOOL_NAME,
      status: "APPROVED",
      decidedAt: { gt: new Date(now.getTime() - COMMAND_PLAN_VALID_MS) },
      planItems: { some: { approved: true } },
    },
    include: { planItems: { where: { approved: true }, orderBy: { position: "asc" } } },
    orderBy: { createdAt: "asc" },
    take: 50,
  });
  if (rows.length === 0) return [];
  const [names, sessions] = await Promise.all([accessibleRepositoryNames(userId, rows), findAliveSessions(rows)]);
  return rows.flatMap((row) => {
    const { decidedAt } = row;
    if (!decidedAt || !isPlanOfAliveSession(row, sessions) || !names.has(row.repositoryFullName)) return [];
    return [
      {
        id: row.id,
        repositoryFullName: row.repositoryFullName,
        issueNumber: row.issueNumber,
        validUntil: new Date(decidedAt.getTime() + COMMAND_PLAN_VALID_MS).toISOString(),
        items: row.planItems.map(toItemView),
      },
    ];
  });
}

/** コマンドの全文を返すので、**連携しているリポジトリのぶんだけ**にする */
async function accessibleRepositoryNames(
  userId: string,
  rows: readonly { repositoryFullName: string }[],
): Promise<Set<string>> {
  const accessible = await db.repository.findMany({
    where: {
      fullName: { in: [...new Set(rows.map((row) => row.repositoryFullName))] },
      installation: { userInstallations: { some: { userId } } },
    },
    select: { fullName: true },
  });
  return new Set(accessible.map((repository) => repository.fullName));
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
  /** 一覧（#6760）で承認する操作。外したものは、行うときに改めて聞く */
  itemIds?: readonly string[];
  now?: Date;
}): Promise<{ ok: true; approval: CommandApprovalView } | { ok: false; rejection: CommandApprovalRejection }> {
  const now = params.now ?? new Date();
  const write = {
    where: { id: params.id, status: "WAITING" as const, expiresAt: { gt: now } },
    data: {
      status: params.decision === "approve" ? ("APPROVED" as const) : ("REJECTED" as const),
      decidedByUserId: params.decidedByUserId,
      decidedAt: now,
    },
  };
  const target = await db.manualStepCommandApproval.findUnique({ where: { id: params.id } });
  let updated: { count: number };
  if (target?.toolName === COMMAND_PLAN_TOOL_NAME && params.decision === "approve") {
    const chosen = { approvalId: params.id, id: { in: [...new Set(params.itemIds ?? [])] } };
    // 選んだ操作が1件も残っていないのに、一覧だけ承認済みにしない
    if ((await db.manualStepCommandPlanItem.count({ where: chosen })) === 0) {
      return { ok: false, rejection: "no_items" };
    }
    updated = await db.$transaction(async (tx) => {
      const result = await tx.manualStepCommandApproval.updateMany(write);
      if (result.count > 0) {
        await tx.manualStepCommandPlanItem.updateMany({ where: chosen, data: { approved: true } });
      }
      return result;
    });
  } else {
    updated = await db.manualStepCommandApproval.updateMany(write);
  }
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
    include: { planItems: { orderBy: { position: "asc" } } },
    // 先に来た依頼から並べる。後から来たものが割り込むと、押す直前に中身が入れ替わる
    orderBy: { createdAt: "asc" },
    take: 50,
  });
  if (rows.length === 0) return [];
  const names = await accessibleRepositoryNames(userId, rows);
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
  // 一覧の承認（#6760）は操作の実行ではない。進み具合は別の帯に出す
  if (previous?.status !== "APPROVED" || !previous.decidedAt || previous.toolName === COMMAND_PLAN_TOOL_NAME) return null;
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
