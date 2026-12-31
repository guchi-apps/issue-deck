import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  create: vi.fn(),
  item: { updateMany: vi.fn(), count: vi.fn() },
  approval: { findUnique: vi.fn(), findFirst: vi.fn(), findMany: vi.fn(), updateMany: vi.fn(), update: vi.fn(), count: vi.fn() },
  questionCount: vi.fn(),
  repositories: vi.fn(),
  session: vi.fn(),
  sessions: vi.fn(),
  resolve: vi.fn(),
}));
vi.mock("@/lib/db", () => ({
  db: {
    manualStepCommandApproval: { ...h.approval, create: h.create },
    manualStepCommandPlanItem: h.item,
    $transaction: (run: (tx: unknown) => unknown) =>
      run({ manualStepCommandApproval: h.approval, manualStepCommandPlanItem: h.item }),
    sessionQuestionRequest: { count: h.questionCount },
    repository: { findMany: h.repositories },
    dispatchSession: { findFirst: h.session, findMany: h.sessions },
  },
}));
vi.mock("@/lib/dispatch/session-plan", () => ({ resolveSessionPlanCheckUser: h.resolve }));

import {
  consumeCommandPlanItem,
  decideCommandApproval,
  listActiveCommandPlans,
  listWaitingCommandApprovals,
  pollCommandApproval,
} from "@/lib/dispatch/command-approvals";

const NOW = new Date("2026-12-31T12:00:00.000Z");
const row = (overrides: object = {}) => ({
  id: "a1",
  repositoryFullName: "example/sample",
  issueNumber: 10,
  hostName: "samplehost",
  toolName: "Bash",
  command: "pm2 restart sample",
  description: null,
  cwd: null,
  target: "vps",
  impact: "再起動",
  status: "WAITING",
  expiresAt: new Date(NOW.getTime() + 60_000),
  lastPolledAt: NOW,
  deliveredAt: null,
  createdAt: NOW,
  ...overrides,
});

beforeEach(() => {
  vi.resetAllMocks();
  h.approval.updateMany.mockResolvedValue({ count: 1 });
  h.approval.count.mockResolvedValue(0);
  h.questionCount.mockResolvedValue(0);
});

const decide = (decision: "approve" | "reject" = "approve") =>
  decideCommandApproval({ id: "a1", decision, decidedByUserId: "u1", now: NOW });

describe("コマンドの承認（#6678）", () => {
  it("待っている間だけ答えを書き込み、最後の1件なら確認待ちを外す", async () => {
    h.approval.findUnique.mockResolvedValue(row({ status: "APPROVED" }));
    expect(await decide()).toMatchObject({ ok: true });
    expect(h.approval.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "a1", status: "WAITING", expiresAt: { gt: NOW } } }),
    );
    expect(h.resolve).toHaveBeenCalledOnce();
  });

  it("ほかの承認・質問が待っていれば、確認待ちは外さない", async () => {
    h.approval.findUnique.mockResolvedValue(row({ status: "REJECTED" }));
    h.questionCount.mockResolvedValue(1);
    await decide("reject");
    expect(h.resolve).not.toHaveBeenCalled();
  });

  it.each([
    [null, "not_found"],
    [row({ status: "APPROVED" }), "already_decided"],
    [row({ status: "EXPIRED" }), "expired"],
    [row({ expiresAt: new Date(NOW.getTime() - 1) }), "expired"],
  ])("遅れて押したものは通さない（%#）", async (current, rejection) => {
    h.approval.updateMany.mockResolvedValue({ count: 0 });
    h.approval.findUnique.mockResolvedValue(current);
    expect(await decide()).toEqual({ ok: false, rejection });
  });

  it("期限を過ぎた待ちは、許可ではなく期限切れを返す", async () => {
    h.approval.findUnique
      .mockResolvedValueOnce(row({ expiresAt: new Date(NOW.getTime() - 1) }))
      .mockResolvedValueOnce(row({ status: "EXPIRED" }));
    expect(await pollCommandApproval("a1", NOW)).toBe("EXPIRED");
    h.approval.findUnique.mockResolvedValueOnce(null);
    expect(await pollCommandApproval("none", NOW)).toBeNull();
  });

  it("一覧には、連携しているリポジトリの依頼だけを返す", async () => {
    h.approval.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([row(), row({ id: "a2", repositoryFullName: "example/other" })]);
    h.repositories.mockResolvedValue([{ fullName: "example/sample" }]);
    expect((await listWaitingCommandApprovals("u1", NOW)).map((view) => view.id)).toEqual(["a1"]);
  });

  const listPrevious = async (previous: object, sessionStartedAt: Date | null = null) => {
    h.approval.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([row()]);
    h.repositories.mockResolvedValue([{ fullName: "example/sample" }]);
    h.approval.findFirst.mockResolvedValue(previous);
    h.session.mockResolvedValue(sessionStartedAt ? { firstSeenAt: sessionStartedAt } : null);
    return (await listWaitingCommandApprovals("u1", NOW))[0]?.previous;
  };
  const DECIDED_AT = new Date(NOW.getTime() - 60_000);
  const approved = () => row({ id: "a0", status: "APPROVED", decidedAt: DECIDED_AT });

  it("直前の依頼が許可されていれば「直前の操作」として返す", async () => {
    expect(await listPrevious(approved())).toMatchObject({ decidedAt: DECIDED_AT.toISOString() });
    expect(h.approval.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: { not: "a1" }, status: { not: "WAITING" } }),
        orderBy: { createdAt: "desc" },
      }),
    );
  });

  it.each(["REJECTED", "EXPIRED"])("直前の依頼が%sなら、それより前の許可を出さない", async (status) => {
    expect(await listPrevious(row({ id: "a0", status, decidedAt: DECIDED_AT }))).toBeNull();
  });

  it("前のセッションで許可したものは出さない", async () => {
    expect(await listPrevious(approved(), new Date(NOW.getTime() - 30_000))).toBeNull();
  });
});

describe("操作の一覧（#6760）", () => {
  const item = (overrides: object = {}) => ({
    id: "i1", approvalId: "p1", position: 0, title: "起動し直す", condition: null, undo: null,
    command: "pm2 restart sample", target: "local", impact: "再起動", maxUses: 1, uses: 0, lastUsedAt: null,
    approved: true, ...overrides,
  });
  const plan = (items: object[], overrides: object = {}) =>
    row({
      id: "p1", toolName: "CommandPlan", status: "APPROVED", sessionId: "s1", cwd: "/work",
      decidedByUserId: "u1", decidedAt: NOW, planItems: items, ...overrides,
    });
  const consume = (overrides: object = {}) =>
    consumeCommandPlanItem({
      repositoryFullName: "example/sample", issueNumber: 10, hostName: "samplehost", sessionId: "s1",
      toolName: "Bash", command: "pm2 restart sample", cwd: "/work", now: NOW, ...overrides,
    });

  beforeEach(() => {
    h.create.mockResolvedValue({ id: "a9" });
    h.item.updateMany.mockResolvedValue({ count: 1 });
    h.item.count.mockResolvedValue(1);
    h.approval.findMany.mockResolvedValue([plan([item()])]);
    h.sessions.mockResolvedValue([alive(-1000)]);
  });
  const alive = (offsetMs: number) => ({
    repositoryFullName: "example/sample", issueNumber: 10, firstSeenAt: new Date(NOW.getTime() + offsetMs),
  });

  it("載っている実行は、1回ぶんを使って許可済みの依頼を作る", async () => {
    expect(await consume()).toBe("a9");
    expect(h.item.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "i1", approved: true, uses: 0 } }),
    );
    expect(h.create.mock.calls[0][0].data).toMatchObject({ status: "APPROVED", decidedByUserId: "u1" });
    // 期限・承認の状態・セッションはDBの条件で絞る
    expect(h.approval.findMany.mock.calls[0][0].where).toMatchObject({
      sessionId: "s1", status: "APPROVED", decidedAt: { gt: new Date(NOW.getTime() - 3 * 60 * 60 * 1000) },
    });
  });

  it.each([
    ["1文字違い", { command: "pm2 restart sample2" }],
    ["大文字違い", { command: "PM2 restart sample" }],
    ["末尾の空白", { command: "pm2 restart sample " }],
    ["別の場所", { cwd: "/other" }],
    ["別のセッション", { sessionId: "s2" }],
    ["セッション不明", { sessionId: null }],
    ["別のツール", { toolName: "Monitor" }],
  ])("%sなら通さない", async (_name, overrides) => {
    expect(await consume(overrides)).toBeNull();
    expect(h.create).not.toHaveBeenCalled();
  });

  it("回数を使い切ったもの・同時の取り消しに負けたものは通さない", async () => {
    h.approval.findMany.mockResolvedValueOnce([plan([item({ uses: 1 })])]);
    expect(await consume()).toBeNull();
    h.item.updateMany.mockResolvedValueOnce({ count: 0 });
    expect(await consume()).toBeNull();
    expect(h.create).not.toHaveBeenCalled();
  });

  it.each([
    ["起こし直したセッション", [1000]],
    ["動いているセッションが無いとき", []],
  ])("%sでは、前に承認した一覧を使わない", async (_name, offsets) => {
    h.sessions.mockResolvedValue(offsets.map(alive));
    expect(await consume()).toBeNull();
    expect(h.item.updateMany).not.toHaveBeenCalled();
  });

  it("選んだ操作だけを承認し、選ばれていなければ一覧を承認済みにしない", async () => {
    h.approval.findUnique.mockResolvedValue(plan([item()]));
    await decideCommandApproval({ id: "p1", decision: "approve", decidedByUserId: "u1", itemIds: ["i1"], now: NOW });
    expect(h.item.updateMany).toHaveBeenCalledWith({
      where: { approvalId: "p1", id: { in: ["i1"] } }, data: { approved: true },
    });
    h.approval.updateMany.mockClear();
    h.item.count.mockResolvedValue(0);
    expect(await decideCommandApproval({ id: "p1", decision: "approve", decidedByUserId: "u1", now: NOW })).toEqual({
      ok: false, rejection: "no_items",
    });
    expect(h.approval.updateMany).not.toHaveBeenCalled();
  });

  it("画面へは、承認より前から動いているセッションの一覧だけを返す", async () => {
    h.repositories.mockResolvedValue([{ fullName: "example/sample" }]);
    const session = { repositoryFullName: "example/sample", issueNumber: 10 };
    h.sessions.mockResolvedValueOnce([{ ...session, firstSeenAt: new Date(NOW.getTime() - 1000) }]);
    expect((await listActiveCommandPlans("u1", NOW)).map((view) => view.id)).toEqual(["p1"]);
    h.sessions.mockResolvedValueOnce([{ ...session, firstSeenAt: new Date(NOW.getTime() + 1000) }]);
    expect(await listActiveCommandPlans("u1", NOW)).toEqual([]);
    h.sessions.mockResolvedValueOnce([]);
    expect(await listActiveCommandPlans("u1", NOW)).toEqual([]);
  });
});
