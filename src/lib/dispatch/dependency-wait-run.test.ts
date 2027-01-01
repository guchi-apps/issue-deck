import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, unknown> & { id: string };
const rows: Row[] = [];
const jobs = new Map<string, { status: string; message?: string | null; finishedAt?: Date | null; claimedAt?: Date | null; targetHost?: string; tmuxSessionName?: string | null }>();
let seq = 0;

function copy(row: Row | null): Row | null {
  return row ? { ...row } : null;
}

function matches(row: Row, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([key, cond]) => {
    if (key === "OR") return (cond as Record<string, unknown>[]).some((w) => matches(row, w));
    const value = row[key];
    if (cond && typeof cond === "object" && !(cond instanceof Date)) {
      const c = cond as Record<string, unknown>;
      if ("in" in c) return (c.in as unknown[]).includes(value);
      if ("notIn" in c) return value != null && !(c.notIn as unknown[]).includes(value);
      if ("not" in c) return c.not === null ? value != null : value !== c.not;
      if ("lt" in c) return value != null && (value as Date) < (c.lt as Date);
    }
    if (cond instanceof Date) return value instanceof Date && value.getTime() === cond.getTime();
    return value === (cond ?? null) || (cond === null && value == null);
  });
}

vi.mock("@/lib/db", () => ({
  db: {
    sessionDependencyWait: {
      findUnique: async ({ where }: { where: Record<string, unknown> }) =>
        copy(rows.find((r) => matches(r, where)) ?? null),
      findMany: async ({ where }: { where: Record<string, unknown> }) =>
        rows.filter((r) => matches(r, where)).map((r) => ({ ...r })),
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: `w${(seq += 1)}`, createdAt: new Date(), updatedAt: new Date(), ...data } as Row;
        rows.push(row);
        return { ...row };
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const row = rows.find((r) => r.id === where.id)!;
        Object.assign(row, Object.fromEntries(Object.entries(data).filter(([, v]) => v !== undefined)));
        return { ...row };
      },
      updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        const hit = rows.filter((r) => matches(r, where));
        hit.forEach((r) => Object.assign(r, data));
        return { count: hit.length };
      },
    },
    dispatchJob: {
      findUnique: async ({ where }: { where: { id: string } }) => jobs.get(where.id) ?? null,
      findFirst: (...a: unknown[]) => findLaunch(...a),
    },
  },
}));

const enqueue = vi.fn();
const launch = vi.fn();
const findLaunch = vi.fn();
vi.mock("@/lib/dispatch/jobs", () => ({
  enqueueSessionControlJob: (...a: unknown[]) => enqueue(...a),
  enqueueDispatchJob: (...a: unknown[]) => launch(...a),
}));
const findSession = vi.fn();
vi.mock("@/lib/dispatch/sessions", () => ({ findDispatchSessionForIssue: (...a: unknown[]) => findSession(...a) }));
vi.mock("@/lib/dispatch/installation-token", () => ({ resolveInstallationToken: async () => "tok" }));
const createComment = vi.fn(async (..._args: unknown[]) => ({}));
const fetchTimeline = vi.fn();
const fetchLabels = vi.fn();
vi.mock("@/lib/github/issues-api", () => ({
  fetchIssueLabelNames: (...a: unknown[]) => fetchLabels(...a),
  createComment: (...a: unknown[]) => createComment(...a),
  fetchIssueState: vi.fn(),
  fetchIssueTimeline: (...a: unknown[]) => fetchTimeline(...a),
}));
const rerunAutoMerge = vi.fn(async (..._args: unknown[]) => 117 as number | null);
vi.mock("@/lib/github/pull-request-auto-merge-rerun-for-issue", () => ({
  rerunAutoMergeForIssue: (...a: unknown[]) => rerunAutoMerge(...a),
}));
vi.mock("@/lib/github/pull-requests-api", () => ({ fetchPullRequest: vi.fn() }));
const reportProgress = vi.fn(async (..._args: unknown[]) => ({ applied: true }));
vi.mock("@/lib/github/report-progress", () => ({ reportProgressStatus: (...a: unknown[]) => reportProgress(...a) }));
const removeCheckUser = vi.fn(async (..._args: unknown[]) => true);
vi.mock("@/lib/dispatch/check-user-labels", () => ({
  addCheckUserWithReason: vi.fn(async () => []),
  removeCheckUserWithReason: (...a: unknown[]) => removeCheckUser(...a),
}));

import {
  advanceDependencyWait,
  cancelDependencyWait,
  cancelDependencyWaitsForClosedIssue,
  registerDateWait,
  registerDependencyWait,
  runDependencyWaitSweep,
  scheduleDependencyWait,
  type OwnIssueObservation,
} from "@/lib/dispatch/dependency-wait-run";
import { addCheckUserWithReason } from "@/lib/dispatch/check-user-labels";
import type { DependencyObservation, DependencyRef } from "@/lib/dispatch/dependency-wait";
import { DEPENDENCY_RESUME_FAILED_MARKER } from "@/lib/dispatch/dependency-wait-check-user";

const issueDep: DependencyRef = { repository: "guchi-apps/aide", number: 614, kind: "issue" };
const target = { repositoryFullName: "guchi-apps/asset-manager", issueNumber: 687 };

function depsWith(observation: DependencyObservation | Error, at = new Date("2026-10-10T12:00:00Z")) {
  return {
    observe: async () => {
      if (observation instanceof Error) throw observation;
      return observation;
    },
    now: () => at,
  };
}
const open: DependencyObservation = { state: "open", merged: null, baseRef: null, inProduction: null };
const closed: DependencyObservation = { state: "closed", merged: null, baseRef: null, inProduction: null };

beforeEach(() => {
  rows.length = 0;
  jobs.clear();
  seq = 0;
  enqueue.mockReset();
  launch.mockReset();
  launch.mockResolvedValue({ ok: true, job: { id: "launch1" } });
  findLaunch.mockReset();
  findLaunch.mockResolvedValue(null);
  fetchTimeline.mockReset();
  fetchTimeline.mockResolvedValue([]);
  fetchLabels.mockReset();
  fetchLabels.mockResolvedValue(["00.check-user", "01.check-input"]);
  rerunAutoMerge.mockClear();
  removeCheckUser.mockClear();
  createComment.mockClear();
  reportProgress.mockClear();
  vi.mocked(addCheckUserWithReason).mockClear();
  findSession.mockReset();
  findSession.mockResolvedValue({ host: "subpc", state: "ALIVE", activity: "RESPONDED", activityAt: null });
  enqueue.mockResolvedValue({ ok: true, job: { id: "job1" } });
});

const register = (conditions: ("closed" | "released")[], observation: DependencyObservation | Error) =>
  registerDependencyWait(
    { ...target, dependency: issueDep, conditions, reason: "aide#614待ち", source: "session" },
    depsWith(observation),
  );

describe("registerDependencyWait", () => {
  it("未成立なら待機を維持し、指示は積まない", async () => {
    const view = await register(["closed"], open);
    expect(view.status).toBe("WAITING");
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("登録時点で成立済みなら、古い情報で待たずにそのまま再開を要求する", async () => {
    const view = await register(["closed"], closed);
    expect(view.status).toBe("RESUME_REQUESTED");
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it("クローズだけでは本番反映まで済んだとみなさず、人の確認へ回す", async () => {
    const view = await register(["closed", "released"], closed);
    expect(view.status).toBe("NEEDS_CONFIRM");
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("登録すると、計画・実装中の進捗を未着手へ戻す（他の段は動かさない）", async () => {
    await register(["closed"], open);
    expect(reportProgress).toHaveBeenCalledWith({
      ...target,
      status: "ready",
      onlyFrom: ["planning", "implementation"],
    });
  });

  it("進捗の報告が失敗しても保留の登録は成功する", async () => {
    reportProgress.mockRejectedValueOnce(new Error("boom"));
    const view = await register(["closed"], open);
    expect(view.status).toBe("WAITING");
  });

  it("同じIssueの二重登録は1行にまとめる", async () => {
    await register(["closed"], open);
    await register(["closed"], open);
    expect(rows).toHaveLength(1);
  });

  it("取得に失敗しても待機は維持し、理由を残す", async () => {
    const view = await register(["closed"], new Error("接続できません"));
    expect(view.status).toBe("WAITING");
    expect(view.lastError).toContain("接続できません");
  });
});

describe("再開の追跡", () => {
  it("送信しただけでは再開済みにせず、動き出しを確認して初めてRESUMEDにする", async () => {
    await register(["closed"], closed);
    const id = rows[0].id;
    jobs.set("job1", { status: "SUCCEEDED", targetHost: "subpc", claimedAt: new Date("2026-10-10T12:00:00Z"), finishedAt: new Date("2026-10-10T12:00:05Z") });
    const sent = await advanceDependencyWait(id, { manual: false }, depsWith(closed));
    expect(sent?.status).toBe("RESUME_SENT");

    // まだ動き出していない
    const same = await advanceDependencyWait(id, { manual: false }, depsWith(closed));
    expect(same?.status).toBe("RESUME_SENT");

    findSession.mockResolvedValue({
      host: "subpc",
      state: "ALIVE",
      activity: "WORKING",
      activityAt: "2026-10-10T12:00:30Z",
    });
    const resumed = await advanceDependencyWait(id, { manual: false }, depsWith(closed, new Date("2026-10-10T12:01:00Z")));
    expect(resumed?.status).toBe("RESUMED");
    expect(rows[0].activeKey).toBeNull();
  });

  it("送信後に動き出さなければ失敗として理由付きで残す", async () => {
    await register(["closed"], closed);
    jobs.set("job1", { status: "SUCCEEDED", targetHost: "subpc", claimedAt: new Date("2026-10-10T12:00:00Z"), finishedAt: new Date("2026-10-10T12:00:05Z") });
    const id = rows[0].id;
    await advanceDependencyWait(id, { manual: false }, depsWith(closed));
    const failed = await advanceDependencyWait(id, { manual: false }, depsWith(closed, new Date("2026-10-10T13:00:00Z")));
    expect(failed?.status).toBe("RESUME_FAILED");
    expect(failed?.failureReason).toContain("確認できませんでした");
  });

  it("見送られた理由（未送信入力）をSKIPPEDだけにせず失敗理由へ載せる", async () => {
    await register(["closed"], closed);
    jobs.set("job1", { status: "SKIPPED", message: "入力欄に未送信の文字が残っているため送りませんでした" });
    const failed = await advanceDependencyWait(rows[0].id, { manual: false }, depsWith(closed));
    expect(failed?.status).toBe("RESUME_FAILED");
    expect(failed?.failureReason).toContain("未送信の文字が残");
    expect(failed?.failureReason).not.toBe("SKIPPED");
  });

  it("作業中・承認待ちの見送りは入力欄に触れる退避の対象として扱わない", async () => {
    await register(["closed"], closed);
    jobs.set("job1", { status: "SKIPPED", message: "承認プロンプトまたは選択フォームの表示中のため送りませんでした" });
    const failed = await advanceDependencyWait(rows[0].id, { manual: false }, depsWith(closed));
    expect(failed?.failureReason).toContain("承認プロンプト");
    expect(failed?.failureReason).not.toContain("未送信");
  });

  it("送信待ちのジョブが期限を過ぎても未処理なら、理由付きで止める", async () => {
    await register(["closed"], closed);
    jobs.set("job1", { status: "QUEUED" });
    rows[0].resumeRequestedAt = new Date("2026-10-10T12:00:00Z");
    const failed = await advanceDependencyWait(rows[0].id, { manual: false }, depsWith(closed, new Date("2026-10-10T13:00:00Z")));
    expect(failed?.status).toBe("RESUME_FAILED");
    expect(failed?.failureReason).toContain("期限");
  });

  it("手動の再開で確認済みのときだけ、退避付きで指示を積む", async () => {
    await register(["closed"], closed);
    jobs.set("job1", { status: "SKIPPED", message: "入力欄に未送信の文字が残っているため送りませんでした" });
    const id = rows[0].id;
    await advanceDependencyWait(id, { manual: false }, depsWith(closed));
    expect(enqueue.mock.calls[0][0].stashInput).toBe(false);

    enqueue.mockClear();
    enqueue.mockResolvedValue({ ok: true, job: { id: "job2" } });
    await advanceDependencyWait(id, { manual: true, stashInput: true }, depsWith(closed));
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue.mock.calls[0][0].stashInput).toBe(true);
    expect(enqueue.mock.calls[0][0].instruction).toContain("614");
  });

  it("自動の巡回は退避付きの指示を積まない", async () => {
    await register(["closed"], closed);
    const id = rows[0].id;
    jobs.set("job1", { status: "SKIPPED", message: "入力欄に未送信の文字が残っているため送りませんでした" });
    await advanceDependencyWait(id, { manual: false, stashInput: true }, depsWith(closed));
    // 失敗後に自動では再開しない（人の「作業を再開」を待つ）。stashInputだけ立っていても積まない
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it("セッションが終了していれば、待ちの記録を残したまま復旧を案内する", async () => {
    findSession.mockResolvedValue({ host: "subpc", state: "GONE", activity: null, activityAt: null });
    const view = await register(["closed"], closed);
    expect(view.status).toBe("RESUME_FAILED");
    expect(view.failureReason).toContain("作業を再開");
    expect(enqueue).not.toHaveBeenCalled();
    expect(launch).not.toHaveBeenCalled();
  });

  it("仕組みが閉じたセッションは、会話を引き継いで起こし直す", async () => {
    await register(["closed"], open);
    Object.assign(rows[0], { suspendedAt: new Date("2026-10-10T11:00:00Z"), suspendedHost: "subpc", suspendedClaudeModel: "opus" });
    findSession.mockResolvedValue(null);
    const view = await advanceDependencyWait(rows[0].id, { manual: false }, depsWith(closed));
    expect(view?.status).toBe("RESUME_REQUESTED");
    expect(launch).toHaveBeenCalledWith(
      expect.objectContaining({ hostName: "subpc", agent: "claude", claudeModel: "opus" }),
    );
    expect(enqueue).not.toHaveBeenCalled();
    expect(rows[0].resumeJobId).toBe("launch1");
  });

  it("人の「作業を再開」は、利用者が終了させたセッションも起こし直す", async () => {
    await register(["closed"], open);
    findSession.mockResolvedValue({ host: "subpc", state: "GONE", activity: null, activityAt: null });
    const view = await advanceDependencyWait(rows[0].id, { manual: true, userId: "u1" }, depsWith(closed));
    expect(view?.status).toBe("RESUME_REQUESTED");
    expect(launch).toHaveBeenCalledWith(expect.objectContaining({ hostName: "subpc" }));
  });

  it("Geminiを起こし直すときは、前回選んだモデルを引き継ぐ（#6826）", async () => {
    findLaunch.mockResolvedValue({ targetHost: "subpc", agent: "gemini", claudeModel: null, codexModel: null, geminiModel: "gemini-helium-medium" });
    await register(["closed"], open);
    findSession.mockResolvedValue({ host: "subpc", state: "GONE", activity: null, activityAt: null });
    await advanceDependencyWait(rows[0].id, { manual: true, userId: "u1" }, depsWith(closed));
    expect(launch).toHaveBeenCalledWith(expect.objectContaining({ agent: "gemini", geminiModel: "gemini-helium-medium" }));
  });

  it("起動の順番待ちは再開確認の期限で失敗にしない", async () => {
    await register(["closed"], open);
    Object.assign(rows[0], { suspendedAt: new Date("2026-10-10T11:00:00Z"), suspendedHost: "subpc" });
    findSession.mockResolvedValue(null);
    await advanceDependencyWait(rows[0].id, { manual: false }, depsWith(closed));
    jobs.set("launch1", { status: "QUEUED", kind: "LAUNCH" } as never);
    const view = await advanceDependencyWait(rows[0].id, { manual: false }, depsWith(closed, new Date("2026-10-10T13:00:00Z")));
    expect(view?.status).toBe("RESUME_REQUESTED");
  });

  it("指示の積み込みに失敗したら理由付きで失敗にする", async () => {
    enqueue.mockResolvedValue({ ok: false, rejection: "x", message: "ホストが応答していません" });
    const view = await register(["closed"], closed);
    expect(view.status).toBe("RESUME_FAILED");
    expect(view.failureReason).toBe("ホストが応答していません");
  });

  it("巡回と手動操作が重なっても指示は1回しか積まない", async () => {
    await register(["closed"], open);
    const id = rows[0].id;
    await Promise.all([
      advanceDependencyWait(id, { manual: false }, depsWith(closed)),
      advanceDependencyWait(id, { manual: true, userId: "u1" }, depsWith(closed)),
    ]);
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it("失敗の通知は同じ理由で繰り返さない", async () => {
    findSession.mockResolvedValue(null);
    launch.mockResolvedValue({ ok: false, rejection: "host_offline", message: "ホストが応答していません" });
    findLaunch.mockResolvedValue({ targetHost: "subpc", agent: "claude", claudeModel: null, codexModel: null });
    await register(["closed"], closed);
    const before = createComment.mock.calls.length;
    await advanceDependencyWait(rows[0].id, { manual: true, userId: "u1" }, depsWith(closed));
    await advanceDependencyWait(rows[0].id, { manual: true, userId: "u1" }, depsWith(closed));
    expect(createComment.mock.calls.length - before).toBeLessThanOrEqual(1);
  });
});

describe("runDependencyWaitSweep", () => {
  it("巡回で登録後の成立を拾って再開する", async () => {
    await register(["closed"], open);
    const result = await runDependencyWaitSweep(depsWith(closed));
    expect(result.actions).toEqual([{ id: rows[0].id, status: "RESUME_REQUESTED" }]);
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it("短い間隔の重複巡回は評価し直さない", async () => {
    await register(["closed"], open);
    await runDependencyWaitSweep(depsWith(open));
    const second = await runDependencyWaitSweep(depsWith(closed, new Date("2026-10-10T12:00:10Z")));
    expect(second.actions).toEqual([]);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("失敗した待ちは自動では蒸し返さない", async () => {
    findSession.mockResolvedValue(null);
    await register(["closed"], closed);
    enqueue.mockClear();
    findSession.mockResolvedValue({ host: "subpc", state: "ALIVE", activity: null, activityAt: null });
    await runDependencyWaitSweep(depsWith(closed, new Date("2026-10-10T14:00:00Z")));
    expect(enqueue).not.toHaveBeenCalled();
  });
});


describe("一時的な見送りの自動再試行（#5005）", () => {
  const unsent = "入力欄に未送信の文字が残っているため送りませんでした";
  const at = (minutes: number) => new Date(Date.parse("2026-10-10T12:00:00Z") + minutes * 60 * 1000);

  async function failOnce(jobId: string, minutes: number, message = unsent) {
    jobs.set(jobId, { status: "SKIPPED", message });
    return advanceDependencyWait(rows[0].id, { manual: false }, depsWith(closed, at(minutes)));
  }

  it("未送信入力で見送られたら確認待ちを付けず、間隔を空けて再試行し、入力が空になれば再開へ進む", async () => {
    await register(["closed"], closed);
    const failed = await failOnce("job1", 0);
    expect(failed?.status).toBe("RESUME_FAILED");
    expect(failed?.nextAutoRetryAt).toBe(at(2).toISOString());
    expect(addCheckUserWithReason).not.toHaveBeenCalled();
    expect(createComment).toHaveBeenCalledTimes(1);

    // 間隔の前は再試行しない
    await runDependencyWaitSweep(depsWith(closed, at(1)));
    expect(enqueue).toHaveBeenCalledTimes(1);

    enqueue.mockResolvedValue({ ok: true, job: { id: "job2" } });
    const result = await runDependencyWaitSweep(depsWith(closed, at(3)));
    expect(result.actions).toEqual([{ id: rows[0].id, status: "RESUME_REQUESTED" }]);
    expect(enqueue).toHaveBeenCalledTimes(2);
    // 自動の再試行は入力欄に触れない
    expect(enqueue.mock.calls[1][0].stashInput).toBe(false);
    expect(rows[0].autoRetryCount).toBe(1);
  });

  it("再試行を使い切ったら、確認待ち（blocked）を付けて人へ渡す", async () => {
    await register(["closed"], closed);
    await failOnce("job1", 0);
    let minutes = 0;
    for (const [i, delay] of [2, 5, 15].entries()) {
      minutes += delay + 1;
      enqueue.mockResolvedValue({ ok: true, job: { id: `retry${i}` } });
      await runDependencyWaitSweep(depsWith(closed, at(minutes)));
      expect(addCheckUserWithReason).not.toHaveBeenCalled();
      await failOnce(`retry${i}`, minutes);
    }
    expect(rows[0].autoRetryCount).toBe(3);
    expect(rows[0].status).toBe("RESUME_FAILED");
    expect(vi.mocked(addCheckUserWithReason).mock.calls[0][4]).toBe("blocked");
    // 見送りの案内1件と、使い切りの報告1件だけ
    expect(createComment).toHaveBeenCalledTimes(2);

    enqueue.mockClear();
    await runDependencyWaitSweep(depsWith(closed, at(minutes + 120)));
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("承認待ちの見送りは自動では再試行せず、すぐ確認待ちにする", async () => {
    await register(["closed"], closed);
    const failed = await failOnce("job1", 0, "承認プロンプトまたは選択フォームの表示中のため送りませんでした");
    expect(failed?.nextAutoRetryAt).toBeNull();
    expect(addCheckUserWithReason).toHaveBeenCalledTimes(1);
    await runDependencyWaitSweep(depsWith(closed, at(60)));
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it("再試行の時点で条件が崩れていたら待機へ戻す", async () => {
    await register(["closed"], closed);
    await failOnce("job1", 0);
    await runDependencyWaitSweep(depsWith(open, at(3)));
    expect(rows[0].status).toBe("WAITING");
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it("人が押した再開は再試行の回数を数え直す", async () => {
    await register(["closed"], closed);
    await failOnce("job1", 0);
    rows[0].autoRetryCount = 3;
    enqueue.mockResolvedValue({ ok: true, job: { id: "job2" } });
    await advanceDependencyWait(rows[0].id, { manual: true, userId: "u1" }, depsWith(closed, at(1)));
    expect(rows[0].autoRetryCount).toBe(0);
  });
});

describe("依存再開の活動照合の回帰", () => {
  const sentAt = new Date("2026-10-10T12:00:05Z");
  const checkedAt = new Date("2026-10-10T12:05:00Z");
  async function send() {
    await register(["closed"], closed);
    jobs.set("job1", {
      status: "SUCCEEDED", targetHost: "subpc", tmuxSessionName: "asset-manager-issue-687",
      claimedAt: new Date("2026-10-10T12:00:00Z"), finishedAt: sentAt,
    });
    return rows[0].id;
  }
  function session(overrides: Record<string, unknown> = {}) {
    return { host: "subpc", tmuxSessionName: "asset-manager-issue-687", state: "ALIVE",
      activity: "RESPONDED", activityAt: "2026-10-10T11:59:00Z", stepSeenAt: null, ...overrides };
  }

  it.each([
    { stepSeenAt: "2026-10-10T12:00:30Z" },
    { activity: "RESPONDED", activityAt: "2026-10-10T12:00:30Z" },
    // 送信成功のHTTP報告が届く前にツールが走るケースも拾う
    { stepSeenAt: "2026-10-10T12:00:03Z" },
  ])("巡回前の活動を再開の証拠として扱う: %j", async (activity) => {
    const id = await send();
    findSession.mockResolvedValue(session(activity));
    await advanceDependencyWait(id, { manual: false }, depsWith(closed, checkedAt));
    const view = await advanceDependencyWait(id, { manual: false }, depsWith(closed, checkedAt));
    expect(view?.resumeSentAt).toBe(sentAt.toISOString());
    expect(view?.status).toBe("RESUMED");
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it.each([
    { stepSeenAt: "2026-10-10T11:59:30Z" },
    { stepSeenAt: "invalid", activityAt: "invalid" },
    { activity: "WAITING_INPUT", activityAt: "2026-10-10T12:01:00Z" },
    { host: "otherpc", stepSeenAt: "2026-10-10T12:01:00Z" },
    { tmuxSessionName: "other-session", stepSeenAt: "2026-10-10T12:01:00Z" },
  ])("再開の証拠ではない活動を採用しない: %j", async (activity) => {
    const id = await send();
    findSession.mockResolvedValue(session(activity));
    await advanceDependencyWait(id, { manual: false }, depsWith(closed, checkedAt));
    const view = await advanceDependencyWait(id, { manual: false }, depsWith(closed, checkedAt));
    expect(view?.status).toBe("RESUME_SENT");
  });

  it("古いジョブIDを消してから再試行し、積み込み中に前の成功を採用しない", async () => {
    const id = await send();
    await advanceDependencyWait(id, { manual: false }, depsWith(closed, checkedAt));
    await advanceDependencyWait(id, { manual: false }, depsWith(closed, new Date("2026-10-10T13:00:00Z")));
    enqueue.mockImplementationOnce(async () => {
      expect(rows[0].resumeJobId).toBeNull();
      expect(rows[0].resumeSentAt).toBeNull();
      const pending = await advanceDependencyWait(id, { manual: false }, depsWith(closed, new Date("2026-10-10T13:00:01Z")));
      expect(pending?.status).toBe("RESUME_REQUESTED");
      return { ok: true, job: { id: "job2" } };
    });
    const view = await advanceDependencyWait(id, { manual: true }, depsWith(closed, new Date("2026-10-10T13:00:00Z")));
    expect(view?.status).toBe("RESUME_REQUESTED");
    expect(rows[0].resumeJobId).toBe("job2");
  });

  it("活動の取得中に待機が解除されても再開済みへ戻さない", async () => {
    const id = await send();
    await advanceDependencyWait(id, { manual: false }, depsWith(closed, checkedAt));
    findSession.mockImplementationOnce(async () => {
      await cancelDependencyWait(id);
      return session({ activity: "WORKING", activityAt: "2026-10-10T12:06:00Z" });
    });
    const view = await advanceDependencyWait(id, { manual: false }, depsWith(closed, checkedAt));
    expect(view?.status).toBe("CANCELLED");
    expect(rows[0].status).toBe("CANCELLED");
  });
});


describe("依存条件の取得中の競合", () => {
  it("古い観測結果で送信済みの試行を待機へ巻き戻さない", async () => {
    await register(["closed"], open);
    const id = rows[0].id;
    const delayed = {
      ...depsWith(closed),
      observe: async () => {
        await advanceDependencyWait(id, { manual: false }, depsWith(closed));
        return closed;
      },
    };
    const view = await advanceDependencyWait(id, { manual: false }, delayed);
    expect(view?.status).toBe("RESUME_REQUESTED");
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(rows[0].resumeJobId).toBe("job1");
  });

  it("依存条件の取得中に解除されたら指示を積まない", async () => {
    await register(["closed"], open);
    const id = rows[0].id;
    const cancelled = {
      ...depsWith(closed),
      observe: async () => { await cancelDependencyWait(id); return closed; },
    };
    const view = await advanceDependencyWait(id, { manual: false }, cancelled);
    expect(view?.status).toBe("CANCELLED");
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("活動取得中に解除されたらタイムアウト失敗にも戻さない", async () => {
    await register(["closed"], closed);
    const id = rows[0].id;
    jobs.set("job1", { status: "SUCCEEDED", targetHost: "subpc", finishedAt: new Date("2026-10-10T12:00:00Z") });
    await advanceDependencyWait(id, { manual: false }, depsWith(closed));
    createComment.mockClear();
    findSession.mockImplementationOnce(async () => { await cancelDependencyWait(id); return null; });
    const view = await advanceDependencyWait(id, { manual: false }, depsWith(closed, new Date("2026-10-10T13:00:00Z")));
    expect(view?.status).toBe("CANCELLED");
    expect(createComment).not.toHaveBeenCalled();
  });
});


describe("再開に失敗した待ちの回収（#5758）", () => {
  const at = (minutes: number) => new Date(Date.parse("2026-10-10T12:00:00Z") + minutes * 60 * 1000);
  const own: OwnIssueObservation = { state: "open", implementationPrCreatedAt: [] };
  const observeOwn = vi.fn(async () => own);
  const depsAt = (minutes: number, ownObs: OwnIssueObservation = own) => ({
    ...depsWith(closed, at(minutes)),
    observeOwn: vi.fn(async () => ownObs),
  });

  /** セッション終了で失敗した待ち（自動再試行の対象外）を作る */
  async function failedBySessionEnd() {
    findSession.mockResolvedValue(null);
    await registerDependencyWait(
      { ...target, dependency: issueDep, conditions: ["closed"], reason: "aide#614待ち", source: "session" },
      { ...depsWith(closed, at(0)), observeOwn },
    );
    expect(rows[0].status).toBe("RESUME_FAILED");
    createComment.mockClear();
    reportProgress.mockClear();
  }

  it("失敗の後にセッションが動いたら再開済みとして終え、進捗を実装中へ進める", async () => {
    await failedBySessionEnd();
    findSession.mockResolvedValue({ host: "subpc", state: "ALIVE", activity: "WORKING", activityAt: at(3).toISOString(), stepSeenAt: null });
    const result = await runDependencyWaitSweep(depsAt(6));
    expect(result.actions).toEqual([{ id: rows[0].id, status: "RESUMED" }]);
    expect(rows[0].activeKey).toBeNull();
    // 失敗理由は残し、画面の説明に使う
    expect(rows[0].failureReason).toContain("セッションが終了");
    expect(reportProgress).toHaveBeenCalledWith({ ...target, status: "implementation", onlyFrom: ["ready"] });
    expect(createComment).toHaveBeenCalledTimes(1);
    expect(enqueue).not.toHaveBeenCalled();
  });

  /** quiz-live#74の並び。失敗の後に、別のセッションの引き継ぎメモがある */
  const resumeFailureTimeline = [
    { event: "commented", actor: { login: "issue-deck[bot]" }, body: DEPENDENCY_RESUME_FAILED_MARKER },
    { event: "labeled", actor: { login: "issue-deck[bot]" }, label: { name: "00.check-user" } },
    { event: "labeled", actor: { login: "issue-deck[bot]" }, label: { name: "01.check-blocked" } },
    { event: "commented", actor: { login: "m-guchi" }, body: "引き継ぎ\n<!-- issue-deck-agent:implementer -->" },
  ];
  const working = { host: "subpc", state: "ALIVE", activity: "WORKING", activityAt: at(3).toISOString(), stepSeenAt: null };

  it("回収したら再開失敗の確認待ちを外し、PRの自動マージをやり直す（#6133）", async () => {
    await failedBySessionEnd();
    fetchTimeline.mockResolvedValue(resumeFailureTimeline);
    findSession.mockResolvedValue(working);
    await runDependencyWaitSweep(depsAt(6));
    expect(removeCheckUser).toHaveBeenCalledWith("guchi-apps", "asset-manager", 687, "tok", { onlyReasons: ["blocked"] });
    expect(rerunAutoMerge).toHaveBeenCalledTimes(1);
  });

  it("起点が再開失敗でなければ確認待ちを外さない（#6133）", async () => {
    await failedBySessionEnd();
    fetchTimeline.mockResolvedValue(resumeFailureTimeline.slice(1));
    findSession.mockResolvedValue(working);
    await runDependencyWaitSweep(depsAt(6));
    expect(rows[0].status).toBe("RESUMED");
    expect(removeCheckUser).not.toHaveBeenCalled();
    expect(rerunAutoMerge).not.toHaveBeenCalled();
  });

  it("応答を終えて止まったセッションで実装PRも無ければ、確認待ちを残す（#6133）", async () => {
    await failedBySessionEnd();
    fetchTimeline.mockResolvedValue(resumeFailureTimeline);
    findSession.mockResolvedValue({ ...working, activity: "RESPONDED" });
    await runDependencyWaitSweep(depsAt(6));
    expect(rows[0].status).toBe("RESUMED");
    expect(removeCheckUser).not.toHaveBeenCalled();
  });

  it("見直しは間引き、失敗の直後は観測しない", async () => {
    await failedBySessionEnd();
    const deps = depsAt(2);
    await runDependencyWaitSweep(deps);
    expect(deps.observeOwn).not.toHaveBeenCalled();
  });

  it("失敗より前の活動では終えない", async () => {
    await failedBySessionEnd();
    findSession.mockResolvedValue({ host: "subpc", state: "ALIVE", activity: "RESPONDED", activityAt: at(-1).toISOString(), stepSeenAt: null });
    await runDependencyWaitSweep(depsAt(6));
    expect(rows[0].status).toBe("RESUME_FAILED");
    expect(rows[0].lastCheckedAt).toEqual(at(6));
  });

  it("作業中で見送られた行は活動では終えず、条件成立後の実装PRで終える", async () => {
    await register(["closed"], closed);
    jobs.set("job1", { status: "SKIPPED", message: "セッションが作業中のため送りませんでした" });
    await advanceDependencyWait(rows[0].id, { manual: false }, depsWith(closed, at(0)));
    // 再試行を使い切った状態にする
    rows[0].autoRetryCount = 3;
    findSession.mockResolvedValue({ host: "subpc", state: "ALIVE", activity: "RESPONDED", activityAt: at(5).toISOString(), stepSeenAt: at(5).toISOString() });
    await runDependencyWaitSweep(depsAt(6));
    expect(rows[0].status).toBe("RESUME_FAILED");

    await runDependencyWaitSweep(depsAt(12, { state: "open", implementationPrCreatedAt: [at(10).toISOString()] }));
    expect(rows[0].status).toBe("RESUMED");
  });

  it("自動再試行が残っている行は活動では終えない", async () => {
    await register(["closed"], closed);
    jobs.set("job1", { status: "SKIPPED", message: "入力欄に未送信の文字が残っているため送りませんでした" });
    await advanceDependencyWait(rows[0].id, { manual: false }, depsWith(closed, at(0)));
    rows[0].autoRetryCount = 1; // 次の再試行は失敗から5分後
    rows[0].lastCheckedAt = at(-10);
    findSession.mockResolvedValue({ host: "subpc", state: "ALIVE", activity: "WORKING", activityAt: at(1).toISOString(), stepSeenAt: null });
    await runDependencyWaitSweep(depsAt(1));
    expect(rows[0].status).toBe("RESUME_FAILED");
  });

  it("条件成立より前に作られた実装PRは根拠にしない", async () => {
    await failedBySessionEnd();
    await runDependencyWaitSweep(depsAt(6, { state: "open", implementationPrCreatedAt: [at(-60).toISOString()] }));
    expect(rows[0].status).toBe("RESUME_FAILED");
  });

  it("待っているIssueがcloseされていれば解除する", async () => {
    await failedBySessionEnd();
    await runDependencyWaitSweep(depsAt(6, { state: "closed", implementationPrCreatedAt: [] }));
    expect(rows[0].status).toBe("CANCELLED");
    expect(rows[0].activeKey).toBeNull();
    expect(createComment).not.toHaveBeenCalled();
  });

  it("closeのWebhookからは状態を問わず待ちを解除する", async () => {
    await register(["closed"], open);
    expect(await cancelDependencyWaitsForClosedIssue(target.repositoryFullName, target.issueNumber)).toBe(1);
    expect(rows[0].status).toBe("CANCELLED");
    expect(rows[0].activeKey).toBeNull();
  });
});

describe("日時を決めて待つ（#6730）", () => {
  const scheduledAt = new Date("2026-10-17T00:00:00Z");
  const before = new Date("2026-10-11T00:00:00Z");
  const after = new Date("2026-10-18T00:00:00Z");
  const scheduled = (
    scheduledAction: "resume" | "confirm" | "ready",
    conditions: ("closed" | "verified")[] = ["closed", "verified"],
  ) =>
    registerDependencyWait(
      {
        ...target,
        dependency: issueDep,
        conditions,
        reason: "様子見",
        source: "manual",
        schedule: { scheduledAt, scheduledAction },
      },
      depsWith(closed),
    );

  it.each(["resume", "confirm", "ready"] as const)(
    "日時の前は、条件がそろっていても%sは何も起こさない",
    async (action) => {
      const view = await scheduled(action, ["closed"]);
      const rechecked = await advanceDependencyWait(view.id, { manual: false }, depsWith(closed, before));
      expect(rechecked?.status).toBe("WAITING");
      expect(enqueue).not.toHaveBeenCalled();
      expect(addCheckUserWithReason).not.toHaveBeenCalled();
    },
  );

  it("日時の前でも、人の「今すぐ再開」は再開する", async () => {
    const view = await scheduled("resume");
    const resumed = await advanceDependencyWait(view.id, { manual: true, userId: "u1" }, depsWith(closed, before));
    expect(resumed?.status).toBe("RESUME_REQUESTED");
    expect(enqueue.mock.calls[0][0].instruction).not.toContain("自分で確かめ");
  });

  it("resumeは日時が来たら検証を満たしたとみなし、自己確認を足して再開する", async () => {
    const view = await scheduled("resume");
    const resumed = await advanceDependencyWait(view.id, { manual: false }, depsWith(closed, after));
    expect(resumed?.status).toBe("RESUME_REQUESTED");
    expect(enqueue.mock.calls[0][0].instruction).toContain("自分で確かめ");
  });

  it("resumeでも、機械の条件が未成立なら待つ", async () => {
    const view = await scheduled("resume");
    const waiting = await advanceDependencyWait(view.id, { manual: false }, depsWith(open, after));
    expect(waiting?.status).toBe("WAITING");
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("confirmは日時が来たら要確認へ戻し、readyは待機を解除する", async () => {
    const confirm = await scheduled("confirm");
    const asked = await advanceDependencyWait(confirm.id, { manual: false }, depsWith(closed, after));
    expect(asked?.status).toBe("NEEDS_CONFIRM");
    expect(addCheckUserWithReason).toHaveBeenCalled();

    rows.length = 0;
    const ready = await scheduled("ready");
    const released = await advanceDependencyWait(ready.id, { manual: false }, depsWith(closed, after));
    expect(released?.status).toBe("CANCELLED");
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("confirmは検証の条件が無くても、日時が来たら自動で再開せず要確認にする", async () => {
    const view = await scheduled("confirm", ["closed"]);
    const asked = await advanceDependencyWait(view.id, { manual: false }, depsWith(closed, after));
    expect(asked?.status).toBe("NEEDS_CONFIRM");
    expect(enqueue).not.toHaveBeenCalled();
    expect(addCheckUserWithReason).toHaveBeenCalled();

    const resumed = await advanceDependencyWait(view.id, { manual: true, userId: "u1" }, depsWith(closed, after));
    expect(resumed?.status).toBe("RESUME_REQUESTED");
  });

  it("confirmで機械の条件が未成立なら要確認にし、人の「作業を再開」でも再開しない", async () => {
    const view = await scheduled("confirm", ["closed"]);
    const asked = await advanceDependencyWait(view.id, { manual: false }, depsWith(open, after));
    expect(asked?.status).toBe("NEEDS_CONFIRM");
    const pressed = await advanceDependencyWait(view.id, { manual: true, userId: "u1" }, depsWith(open, after));
    expect(pressed?.status).toBe("NEEDS_CONFIRM");
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("画面で日時を決めると、要確認を待ちへ戻して確認待ちを外す。入力待ちの間は外さない", async () => {
    const view = await registerDependencyWait(
      { ...target, dependency: issueDep, conditions: ["verified"], reason: "様子見", source: "session" },
      depsWith(closed),
    );
    const schedule = { scheduledAt: new Date(Date.now() + 86_400_000), scheduledAction: "resume" as const };
    const updated = await scheduleDependencyWait(view.id, schedule);
    expect(updated).toMatchObject({ status: "WAITING", scheduledAction: "resume" });
    expect(removeCheckUser).toHaveBeenCalledTimes(1);

    removeCheckUser.mockClear();
    findSession.mockResolvedValue({ host: "subpc", state: "ALIVE", activity: "WAITING_INPUT" });
    await scheduleDependencyWait(view.id, schedule);
    expect(removeCheckUser).not.toHaveBeenCalled();
  });

  it("日時なしで登録し直すと、前の指定は消える", async () => {
    await scheduled("resume");
    const view = await register(["closed"], open);
    expect(view.scheduledAt).toBeNull();
    expect(view.scheduledAction).toBeNull();
  });
});

describe("日時の前に押した再開の自動再試行（#6755）", () => {
  const scheduledAt = new Date("2026-10-17T00:00:00Z");

  it.each([["closed"], ["closed", "verified"]] as const)(
    "一時的に失敗しても待機へ戻さず、再開の指示を送り直す（%s）",
    async (...conditions) => {
      const wait = await registerDependencyWait(
        {
          ...target,
          dependency: issueDep,
          conditions: [...conditions],
          reason: "様子見",
          source: "manual",
          schedule: { scheduledAt, scheduledAction: "resume" },
        },
        depsWith(closed),
      );
      await advanceDependencyWait(wait.id, { manual: true, userId: "u" }, depsWith(closed));
      expect(enqueue).toHaveBeenCalledTimes(1);
      Object.assign(rows[0], {
        status: "RESUME_FAILED",
        failureReason: "再開の指示は見送られました: 入力欄に未送信の文字があります",
      });

      const view = await advanceDependencyWait(wait.id, { manual: false, autoRetry: true }, depsWith(closed));

      expect(view?.status).toBe("RESUME_REQUESTED");
      expect(enqueue).toHaveBeenCalledTimes(2);
    },
  );
});

describe("公開後の対応（#6797）", () => {
  const registeredAt = new Date("2026-10-10T12:00:00Z");
  const later = new Date("2026-10-10T12:10:00Z");
  const schedule = { scheduledAt: new Date("2026-10-20T00:00:00Z"), scheduledAction: "confirm" as const };
  const registerDate = () => registerDateWait({ ...target, reason: "様子見", schedule }, depsWith(open, registeredAt));
  const commentBodies = () => createComment.mock.calls.map((c) => (c.at(-1) as { body: string }).body);

  it("確認待ちを外せなければ外したと言わず、日時の前の巡回でやり直す", async () => {
    fetchLabels.mockRejectedValueOnce(new Error("boom"));
    const view = await registerDate();
    expect(view.lastError).toContain("外せませんでした");
    expect(commentBodies()[0]).not.toContain("確認待ちを外して");
    expect(removeCheckUser).not.toHaveBeenCalled();

    await runDependencyWaitSweep(depsWith(open, later));
    expect(removeCheckUser).toHaveBeenCalledTimes(1);
    expect(rows[0]).toMatchObject({ notifiedKey: null, lastError: null });
  });

  it("やり直しでは、登録より後に付いた確認待ちを外さない", async () => {
    fetchLabels.mockRejectedValueOnce(new Error("boom"));
    await registerDate();
    fetchTimeline.mockResolvedValue([
      { event: "labeled", label: { name: "01.check-input" }, created_at: "2026-10-10T12:05:00Z" },
    ]);
    await runDependencyWaitSweep(depsWith(open, later));
    expect(removeCheckUser).not.toHaveBeenCalled();
    expect(rows[0].notifiedKey).toBeNull();
  });

  it("読んだ直後に巡回が待ちを終えたら、終了済みの行を使わず作り直す", async () => {
    await registerDate();
    const { db } = await import("@/lib/db");
    const original = db.sessionDependencyWait.findUnique;
    const spy = vi.spyOn(db.sessionDependencyWait, "findUnique").mockImplementationOnce((async (args: never) => {
      const found = await original(args);
      Object.assign(rows[0], { status: "CANCELLED", activeKey: null });
      return found;
    }) as never);
    await registerDate();
    spy.mockRestore();
    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({ status: "WAITING", activeKey: "guchi-apps/asset-manager#687" });
  });

  it("コメントの投稿に失敗したら確認待ちを付けず、次の巡回で投稿し直す", async () => {
    createComment.mockRejectedValueOnce(new Error("boom"));
    await register(["closed", "released"], closed);
    expect(addCheckUserWithReason).not.toHaveBeenCalled();

    await runDependencyWaitSweep(depsWith(closed, later));
    expect(commentBodies()).toHaveLength(2);
    expect(addCheckUserWithReason).toHaveBeenCalledTimes(1);
    expect(rows[0].notifiedKey).toBe("needs_confirm");
  });

  it("投稿中のまま止まった通知は、時間を置いて投稿し直す", async () => {
    await register(["closed", "released"], closed);
    createComment.mockClear();
    vi.mocked(addCheckUserWithReason).mockClear();
    const claimedAt = Math.floor(later.getTime() / 1000).toString(36);
    rows[0].notifiedKey = `c:${claimedAt}:needs_confirm`;

    await advanceDependencyWait(rows[0].id, { manual: false }, depsWith(closed, later));
    expect(createComment).not.toHaveBeenCalled();

    await advanceDependencyWait(rows[0].id, { manual: false }, depsWith(closed, new Date("2026-10-10T12:20:00Z")));
    expect(createComment).toHaveBeenCalledTimes(1);
    expect(addCheckUserWithReason).toHaveBeenCalledTimes(1);
  });
});
