import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  approval: { findUnique: vi.fn(), findFirst: vi.fn(), findMany: vi.fn(), updateMany: vi.fn(), update: vi.fn(), count: vi.fn() },
  questionCount: vi.fn(),
  repositories: vi.fn(),
  session: vi.fn(),
  resolve: vi.fn(),
}));
vi.mock("@/lib/db", () => ({
  db: {
    manualStepCommandApproval: h.approval,
    sessionQuestionRequest: { count: h.questionCount },
    repository: { findMany: h.repositories },
    dispatchSession: { findFirst: h.session },
  },
}));
vi.mock("@/lib/dispatch/session-plan", () => ({ resolveSessionPlanCheckUser: h.resolve }));

import {
  decideCommandApproval,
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
