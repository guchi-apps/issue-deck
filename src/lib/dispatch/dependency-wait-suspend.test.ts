import { beforeEach, describe, expect, it, vi } from "vitest";

const findMany = vi.fn();
const findUnique = vi.fn();
const updateMany = vi.fn();
const findLaunch = vi.fn();
vi.mock("@/lib/db", () => ({
  db: {
    sessionDependencyWait: {
      findMany: (...a: unknown[]) => findMany(...a),
      findUnique: (...a: unknown[]) => findUnique(...a),
      updateMany: (...a: unknown[]) => updateMany(...a),
    },
    dispatchJob: { findFirst: (...a: unknown[]) => findLaunch(...a) },
  },
}));
const findSession = vi.fn();
const markEnded = vi.fn();
vi.mock("@/lib/dispatch/sessions", () => ({
  findDispatchSessionForIssue: (...a: unknown[]) => findSession(...a),
  markDispatchSessionEnded: (...a: unknown[]) => markEnded(...a),
}));

import {
  listDependencyWaitSessionsForHost,
  reportDependencyWaitSuspend,
} from "@/lib/dispatch/dependency-wait-suspend";

const now = new Date("2026-10-10T12:00:00Z");
const minutesAgo = (m: number) => new Date(now.getTime() - m * 60 * 1000);

function wait(overrides: Record<string, unknown> = {}) {
  return {
    id: "w1",
    repositoryFullName: "example/demo-app",
    issueNumber: 12,
    status: "WAITING",
    activeKey: "example/demo-app#12",
    registeredAt: minutesAgo(11),
    suspendedAt: null,
    suspendedHost: null,
    ...overrides,
  };
}

function session(overrides: Record<string, unknown> = {}) {
  return {
    host: "subpc",
    state: "ALIVE",
    tmuxSessionName: "demo-app-issue-12",
    codexThreadKnown: null,
    firstSeenAt: minutesAgo(60).toISOString(),
    activity: "RESPONDED",
    activityAt: minutesAgo(11).toISOString(),
    ...overrides,
  };
}

beforeEach(() => {
  findMany.mockReset();
  findUnique.mockReset();
  updateMany.mockReset();
  updateMany.mockResolvedValue({ count: 1 });
  findLaunch.mockReset();
  findLaunch.mockResolvedValue({ kind: "LAUNCH", claudeModel: "opus" });
  findSession.mockReset();
  findSession.mockResolvedValue(session());
  markEnded.mockReset();
});

async function candidates(row = wait()) {
  findMany.mockResolvedValue([row]);
  return listDependencyWaitSessionsForHost("subpc", now);
}

describe("listDependencyWaitSessionsForHost", () => {
  it("登録から10分経ったセッションを閉じる候補にする", async () => {
    expect((await candidates()).suspend).toEqual([
      { id: "w1", repository: "example/demo-app", issue: 12, session: "demo-app-issue-12" },
    ]);
  });

  it.each([
    ["登録から10分未満", wait({ registeredAt: minutesAgo(9) }), session()],
    ["条件が成立して再開中", wait({ status: "RESUME_REQUESTED" }), session()],
    ["応答したばかり", wait(), session({ activityAt: minutesAgo(1).toISOString() })],
    ["起こし直されたばかり", wait(), session({ firstSeenAt: minutesAgo(1).toISOString() })],
    ["別のホスト", wait(), session({ host: "macmini" })],
    ["Codex", wait(), session({ codexThreadKnown: true })],
  ])("%sは候補にしない", async (_, row, current) => {
    findSession.mockResolvedValue(current);
    expect((await candidates(row)).suspend).toEqual([]);
  });

  it("DeepSeekと手作業のセッションは候補にしない", async () => {
    for (const launch of [
      { kind: "LAUNCH", claudeModel: "deepseek-flash" },
      { kind: "MANUAL_STEP_SESSION", claudeModel: null },
    ]) {
      findLaunch.mockResolvedValue(launch);
      expect((await candidates()).suspend).toEqual([]);
    }
  });

  it("このホストで閉じたままのセッションは残す一覧に入れる", async () => {
    const result = await candidates(wait({ suspendedAt: minutesAgo(5), suspendedHost: "subpc" }));
    expect(result).toEqual({ suspend: [], keep: ["demo-app-issue-12"] });
  });
});

describe("reportDependencyWaitSuspend", () => {
  const params = { id: "w1", hostName: "subpc", tmuxSessionName: "demo-app-issue-12", now };

  it("claimは条件を確かめ直して閉じた印を付ける", async () => {
    findUnique.mockResolvedValue(wait());
    expect(await reportDependencyWaitSuspend({ ...params, phase: "claim" })).toEqual({ ok: true });
    expect(updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { suspendedAt: now, suspendedHost: "subpc", suspendedClaudeModel: "opus", suspendedEffort: null },
      }),
    );
  });

  it("条件を満たさなくなっていればclaimを断る", async () => {
    findUnique.mockResolvedValue(wait({ status: "RESUME_REQUESTED" }));
    expect(await reportDependencyWaitSuspend({ ...params, phase: "claim" })).toEqual({ ok: false });
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("releaseは印を外し、doneはセッションを終了扱いにする", async () => {
    findUnique.mockResolvedValue(wait({ suspendedAt: now, suspendedHost: "subpc" }));
    await reportDependencyWaitSuspend({ ...params, phase: "release" });
    expect(updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { suspendedAt: null, suspendedHost: null, suspendedClaudeModel: null, suspendedEffort: null } }),
    );
    await reportDependencyWaitSuspend({ ...params, phase: "done" });
    expect(markEnded).toHaveBeenCalledWith({ hostName: "subpc", tmuxSessionName: "demo-app-issue-12", now });
  });

  it("doneは別のIssueのセッション名を断る", async () => {
    findUnique.mockResolvedValue(wait({ suspendedAt: now, suspendedHost: "subpc" }));
    const result = await reportDependencyWaitSuspend({ ...params, tmuxSessionName: "demo-app-issue-13", phase: "done" });
    expect(result).toEqual({ ok: false });
    expect(markEnded).not.toHaveBeenCalled();
  });
});
