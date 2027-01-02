import { beforeEach, describe, expect, it, vi } from "vitest";
import { CLAUDE_LOCAL_MODEL_DEFAULT, CODEX_MODEL_DEFAULT } from "@/lib/app-settings";

const recordImplementationRun = vi.fn();
vi.mock("@/lib/dispatch/implementation-provider", () => ({ recordImplementationRun: (...args: unknown[]) => recordImplementationRun(...args) }));

const findMany = vi.fn();
const findUnique = vi.fn();
const upsert = vi.fn();
const updateMany = vi.fn();
const deleteMany = vi.fn();
const escalateFailedSession = vi.fn();
const escalateNotStartedSession = vi.fn();
const escalateInterruptedSession = vi.fn();
const resolveNotStartedSession = vi.fn();
const resolveInterruptedSession = vi.fn();
const postSessionWrapupComment = vi.fn();
// 実際に動いているモデルの引き当て（#2723）と起動時モデルの補完（#6864）
const sessionUsageFindMany = vi.fn();
const dispatchJobFindMany = vi.fn();
const timelineCreate = vi.fn();

vi.mock("@/lib/db", () => ({
  db: {
    dispatchSession: {
      get findMany() {
        return findMany;
      },
      get findUnique() {
        return findUnique;
      },
      get upsert() {
        return upsert;
      },
      get updateMany() {
        return updateMany;
      },
      get deleteMany() {
        return deleteMany;
      },
    },
    sessionUsage: {
      get findMany() {
        return sessionUsageFindMany;
      },
    },
    dispatchJob: {
      get findMany() {
        return dispatchJobFindMany;
      },
    },
    dispatchSessionTimelineEvent: {
      get create() {
        return timelineCreate;
      },
    },
  },
}));

vi.mock("@/lib/dispatch/session-escalation", () => ({
  get escalateFailedSession() {
    return escalateFailedSession;
  },
  get escalateInterruptedSession() {
    return escalateInterruptedSession;
  },
  get escalateNotStartedSession() {
    return escalateNotStartedSession;
  },
  get resolveNotStartedSession() {
    return resolveNotStartedSession;
  },
  get resolveInterruptedSession() {
    return resolveInterruptedSession;
  },
}));

vi.mock("@/lib/dispatch/session-wrapup", () => ({
  get postSessionWrapupComment() {
    return postSessionWrapupComment;
  },
}));

const {
  clearDispatchSessionWaitingTool,
  listDispatchSessions,
  markDispatchSessionEnded,
  recordDispatchSessionActivity,
  reportDispatchSessions,
} = await import("./sessions");

const NOW = new Date("2026-08-14T12:00:00.000Z");

function existingRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "row-1",
    host: "subpc",
    tmuxSessionName: "issue-deck-issue-1217",
    repositoryFullName: "guchi-apps/issue-deck",
    issueNumber: 1217,
    state: "ALIVE",
    exitStatus: null,
    firstSeenAt: NOW,
    lastReportedAt: NOW,
    escalatedState: null,
    escalatedAt: null,
    ...overrides,
  };
}

function report(overrides: Record<string, unknown> = {}) {
  return {
    tmuxSessionName: "issue-deck-issue-1217",
    repositoryFullName: "guchi-apps/issue-deck",
    issueNumber: 1217,
    paneDead: false,
    paneDeadStatus: null,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  // 1回目は既存行の取得、2回目は保存後の読み直し
  findMany.mockResolvedValue([]);
  findUnique.mockResolvedValue(existingRow());
  escalateFailedSession.mockResolvedValue(true);
  escalateNotStartedSession.mockResolvedValue(true);
  escalateInterruptedSession.mockResolvedValue(true);
  resolveNotStartedSession.mockResolvedValue(true);
  resolveInterruptedSession.mockResolvedValue({ removed: true, rerunPullRequest: null });
  postSessionWrapupComment.mockResolvedValue(false);
  sessionUsageFindMany.mockResolvedValue([]);
  dispatchJobFindMany.mockResolvedValue([]);
  upsert.mockImplementation(async ({ create, update }) => ({ ...existingRow(), ...create, ...update }));
  timelineCreate.mockResolvedValue({});
});

describe("reportDispatchSessions", () => {
  it("回収後も使える実装担当を開始時刻とともに保存する", async () => {
    findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    await reportDispatchSessions({ hostName: "subpc", sessions: [report({ codexThreadKnown: false })], now: NOW });
    expect(recordImplementationRun).toHaveBeenCalledWith(expect.objectContaining({
      repositoryFullName: "guchi-apps/issue-deck", agent: "codex", source: "local", startedAt: NOW,
    }));
  });
  it("未開始のセッションを実装担当として記録しない", async () => {
    findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    upsert.mockResolvedValueOnce(existingRow({ activity: "NOT_STARTED" }));
    await reportDispatchSessions({ hostName: "subpc", sessions: [report()], now: NOW });
    expect(recordImplementationRun).not.toHaveBeenCalled();
  });
  it("stepを送らない古いpollerの報告では、保存済みstepの履歴を重複して追加しない", async () => {
    findMany
      .mockResolvedValueOnce([existingRow({ step: "テスト中" })])
      .mockResolvedValueOnce([]);

    await reportDispatchSessions({ hostName: "subpc", sessions: [report()], now: NOW });

    expect(timelineCreate).not.toHaveBeenCalled();
  });

  it("状態・stepの履歴にはサーバー側の記録元を付ける", async () => {
    findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([]);

    await reportDispatchSessions({ hostName: "subpc", sessions: [report()], now: NOW });

    expect(timelineCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ source: "session", title: "セッション開始" }),
    });
  });

  it("正常終了でstepを明示的に消したときは、終了イベントを記録する", async () => {
    findMany
      .mockResolvedValueOnce([existingRow({ step: "テスト中" })])
      .mockResolvedValueOnce([]);

    await reportDispatchSessions({
      hostName: "subpc",
      sessions: [report({ paneDead: true, paneDeadStatus: 0, step: null })],
      now: NOW,
    });

    expect(timelineCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ kind: "event", title: "セッション終了" }),
    });
  });

  it("異常終了でstepを明示的に消したときは、異常終了イベントを記録する", async () => {
    findMany
      .mockResolvedValueOnce([existingRow({ step: "テスト中" })])
      .mockResolvedValueOnce([]);

    await reportDispatchSessions({
      hostName: "subpc",
      sessions: [report({ paneDead: true, paneDeadStatus: 1, step: null })],
      now: NOW,
    });

    expect(timelineCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ kind: "event", title: "セッション異常終了" }),
    });
  });

  it("報告に含まれない既存行をGONEへ倒す（削除はしない）", async () => {
    findMany
      .mockResolvedValueOnce([
        existingRow(),
        existingRow({ id: "row-2", tmuxSessionName: "dayspan-issue-5" }),
      ])
      .mockResolvedValueOnce([]);

    await reportDispatchSessions({
      hostName: "subpc",
      sessions: [report()],
      now: NOW,
    });

    expect(updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          host: "subpc",
          tmuxSessionName: { in: ["dayspan-issue-5"] },
        }),
        data: expect.objectContaining({ state: "GONE" }),
      }),
    );
  });

  /**
   * #1119。`SIGKILL`・ホストの再起動で`trap`（`markDispatchSessionEnded`）を通らなかった
   * セッションを、ここで拾う。**報告に含まれていた行は締めない**（まだ生きている）。
   */
  it("報告から消えた行についてだけ締めコメントを試みる", async () => {
    findMany
      .mockResolvedValueOnce([
        existingRow(),
        existingRow({ id: "row-2", tmuxSessionName: "dayspan-issue-5", issueNumber: 5 }),
      ])
      .mockResolvedValueOnce([]);

    await reportDispatchSessions({ hostName: "subpc", sessions: [report()], now: NOW });

    expect(postSessionWrapupComment).toHaveBeenCalledTimes(1);
    expect(postSessionWrapupComment).toHaveBeenCalledWith(
      expect.objectContaining({ tmuxSessionName: "dayspan-issue-5", issueNumber: 5 }),
    );
  });

  it("既にGONEの行は繰り返し更新しない", async () => {
    findMany
      .mockResolvedValueOnce([existingRow({ state: "GONE" })])
      .mockResolvedValueOnce([]);

    await reportDispatchSessions({ hostName: "subpc", sessions: [], now: NOW });

    expect(updateMany).not.toHaveBeenCalled();
  });

  it("GONEにする際は引き上げの記録も落とす（同名で起動し直して再び落ちたときに拾えるように）", async () => {
    findMany
      .mockResolvedValueOnce([existingRow({ state: "FAILED", escalatedState: "FAILED" })])
      .mockResolvedValueOnce([]);

    await reportDispatchSessions({ hostName: "subpc", sessions: [], now: NOW });

    expect(updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ state: "GONE", escalatedState: null }),
      }),
    );
  });

  it("異常終了で引き上げる", async () => {
    findMany.mockResolvedValueOnce([existingRow()]).mockResolvedValueOnce([]);

    const result = await reportDispatchSessions({
      hostName: "subpc",
      sessions: [report({ paneDead: true, paneDeadStatus: 3 })],
      now: NOW,
    });

    expect(escalateFailedSession).toHaveBeenCalledWith({
      repositoryFullName: "guchi-apps/issue-deck",
      issueNumber: 1217,
      hostName: "subpc",
      tmuxSessionName: "issue-deck-issue-1217",
      exitStatus: 3,
    });
    expect(result.escalated).toBe(1);
  });

  it("異常終了が続く間は引き上げ直さない", async () => {
    findMany
      .mockResolvedValueOnce([
        existingRow({ state: "FAILED", escalatedState: "FAILED", exitStatus: 3 }),
      ])
      .mockResolvedValueOnce([]);

    const result = await reportDispatchSessions({
      hostName: "subpc",
      sessions: [report({ paneDead: true, paneDeadStatus: 3 })],
      now: NOW,
    });

    expect(escalateFailedSession).not.toHaveBeenCalled();
    expect(result.escalated).toBe(0);
  });

  it("正常終了して残っているペインでは引き上げない（tmux 3.2未満では正常終了でも残る）", async () => {
    findMany.mockResolvedValueOnce([existingRow()]).mockResolvedValueOnce([]);

    const result = await reportDispatchSessions({
      hostName: "subpc",
      sessions: [report({ paneDead: true, paneDeadStatus: 0 })],
      now: NOW,
    });

    expect(escalateFailedSession).not.toHaveBeenCalled();
    expect(result.escalated).toBe(0);
    expect(upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({ state: "EXITED" }),
      }),
    );
  });

  it("引き上げに失敗しても例外を投げない", async () => {
    findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    escalateFailedSession.mockResolvedValue(false);

    const result = await reportDispatchSessions({
      hostName: "subpc",
      sessions: [report({ paneDead: true, paneDeadStatus: 1 })],
      now: NOW,
    });

    expect(result.escalated).toBe(0);
  });

  /**
   * #1353。行は`(host, tmuxSessionName)`で引き、名前はIssueごとに固定で、消えた行も24時間残す。
   * そのため**同じIssueで起動し直すと前のセッションの行がそのまま再利用される**。
   * 入力待ちのまま畳んだセッションのオレンジのバッジが、次のセッションの起動直後に復活していた。
   */
  describe("同じ名前で立ち上がり直した行（#1353）", () => {
    it("前のセッションが残した入力待ち・Remote ControlのURLを捨てる", async () => {
      findMany
        .mockResolvedValueOnce([
          existingRow({
            state: "GONE",
            activity: "WAITING_INPUT",
            activityAt: new Date("2026-08-14T09:00:00.000Z"),
            remoteControlUrl: "https://claude.ai/code/old",
          }),
        ])
        .mockResolvedValueOnce([]);

      await reportDispatchSessions({ hostName: "subpc", sessions: [report()], now: NOW });

      expect(upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          update: expect.objectContaining({
            state: "ALIVE",
            activity: null,
            activityAt: null,
            remoteControlUrl: null,
            firstSeenAt: NOW,
          }),
        }),
      );
    });

    it("プレビューURLは残す（報告は起動時の1回だけで、捨てると二度と載らない）", async () => {
      findMany
        .mockResolvedValueOnce([existingRow({ state: "GONE" })])
        .mockResolvedValueOnce([]);

      await reportDispatchSessions({ hostName: "subpc", sessions: [report()], now: NOW });

      expect(upsert.mock.calls[0]?.[0]?.update).not.toHaveProperty("previewUrl");
    });

    it("ALIVEが続いている間は同じセッションなので捨てない", async () => {
      findMany
        .mockResolvedValueOnce([existingRow({ state: "ALIVE", activity: "WAITING_INPUT" })])
        .mockResolvedValueOnce([]);

      await reportDispatchSessions({ hostName: "subpc", sessions: [report()], now: NOW });

      expect(upsert.mock.calls[0]?.[0]?.update).not.toHaveProperty("activity");
    });

    // #1817。前のセッションに出ていた「あと3分」が、起動し直した直後の別の
    // セッションにそのまま出るのを防ぐ（古いpollerで予定が報告されない場合も含む）
    it("前のセッションの畳む予定を捨てる", async () => {
      findMany
        .mockResolvedValueOnce([
          existingRow({ state: "GONE", reapAt: NOW, reapReason: "PR_MERGED" }),
        ])
        .mockResolvedValueOnce([]);

      await reportDispatchSessions({ hostName: "subpc", sessions: [report()], now: NOW });

      expect(upsert.mock.calls[0]?.[0]?.update).toMatchObject({
        reapAt: null,
        reapReason: null,
      });
    });
  });

  /**
   * #1817。畳む予定は毎巡の報告に載るので、**送ってきた値でそのまま置き換える**。
   * 条件を満たさなくなったセッションに終了予告が残ると、いつまでも終わらない予告になる。
   */
  describe("畳む予定（#1817）", () => {
    it("報告された予定をそのまま保存する", async () => {
      findMany.mockResolvedValueOnce([existingRow()]).mockResolvedValueOnce([]);

      await reportDispatchSessions({
        hostName: "subpc",
        sessions: [report({ reapAt: "2026-08-14T12:05:00.000Z", reapReason: "PR_MERGED" })],
        now: NOW,
      });

      expect(upsert.mock.calls[0]?.[0]?.update).toMatchObject({
        reapAt: new Date("2026-08-14T12:05:00.000Z"),
        reapReason: "PR_MERGED",
      });
    });

    it("予定が無い報告（null）で、前の巡の予定を消す", async () => {
      findMany
        .mockResolvedValueOnce([existingRow({ reapAt: NOW, reapReason: "PR_MERGED" })])
        .mockResolvedValueOnce([]);

      await reportDispatchSessions({
        hostName: "subpc",
        sessions: [report({ reapAt: null, reapReason: null })],
        now: NOW,
      });

      expect(upsert.mock.calls[0]?.[0]?.update).toMatchObject({
        reapAt: null,
        reapReason: null,
      });
    });

    it("Codexのセッションの宛先を、送ってきた巡の値で置き換える（#2519）", async () => {
      findMany.mockResolvedValueOnce([existingRow()]).mockResolvedValueOnce([]);

      await reportDispatchSessions({
        hostName: "subpc",
        sessions: [report({ codexThreadKnown: false })],
        now: NOW,
      });

      expect(upsert.mock.calls[0]?.[0]?.update).toMatchObject({ codexThreadKnown: false });
    });

    it("検証済みのCodexスレッドUUIDを保存し、nullの報告で消す", async () => {
      findMany.mockResolvedValueOnce([existingRow()]).mockResolvedValueOnce([]);
      await reportDispatchSessions({
        hostName: "subpc",
        sessions: [
          report({ codexThreadId: "a0b1c2d3-1234-4abc-9def-0123456789ab" }),
        ],
        now: NOW,
      });
      expect(upsert.mock.calls[0]?.[0]?.update).toMatchObject({
        codexThreadId: "a0b1c2d3-1234-4abc-9def-0123456789ab",
      });
    });

    // 古いpollerはこの項目を送ってこない。**キーごと渡さない**ので既存の値が消えない
    it("宛先を申告しない古いpollerでは、その列を書き換えない（#2519）", async () => {
      findMany.mockResolvedValueOnce([existingRow()]).mockResolvedValueOnce([]);

      await reportDispatchSessions({ hostName: "subpc", sessions: [report()], now: NOW });

      expect(upsert.mock.calls[0]?.[0]?.update).not.toHaveProperty("codexThreadKnown");
    });

    it("項目を送ってこない古いpollerでは既存の値を触らない", async () => {
      findMany.mockResolvedValueOnce([existingRow()]).mockResolvedValueOnce([]);

      await reportDispatchSessions({ hostName: "subpc", sessions: [report()], now: NOW });

      expect(upsert.mock.calls[0]?.[0]?.update).not.toHaveProperty("reapAt");
    });

    // 「セッション終了」の確認ダイアログへ出す未コミットの件数（#4881）
    it("未コミットの件数は送ってきた巡の値で置き換え、送らない古いpollerでは触らない", async () => {
      findMany.mockResolvedValueOnce([existingRow()]).mockResolvedValueOnce([]);
      await reportDispatchSessions({
        hostName: "subpc",
        sessions: [report({ worktreeChangeCount: 3 })],
        now: NOW,
      });
      expect(upsert.mock.calls[0]?.[0]?.update).toMatchObject({ worktreeChangeCount: 3 });

      findMany.mockResolvedValueOnce([existingRow()]).mockResolvedValueOnce([]);
      await reportDispatchSessions({ hostName: "subpc", sessions: [report()], now: NOW });
      expect(upsert.mock.calls[1]?.[0]?.update).not.toHaveProperty("worktreeChangeCount");
    });
  });

  /**
   * #1465。フォルダの信頼確認で止まっている間はフックが1つも飛ばないため、pollerが持ち込む
   * `claudeStarting`だけが判断材料になる。**入り直さない**ことが、毎分コメントが増えないことの担保。
   */
  describe("Claude Codeが開始していないセッション（#1465）", () => {
    it("NOT_STARTEDを立て、Issueへ知らせて00.check-userを付ける", async () => {
      findMany.mockResolvedValueOnce([existingRow()]).mockResolvedValueOnce([]);

      const result = await reportDispatchSessions({
        hostName: "subpc",
        sessions: [report({ claudeStarting: true })],
        now: NOW,
      });

      expect(upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          update: expect.objectContaining({ activity: "NOT_STARTED", activityAt: NOW }),
        }),
      );
      expect(escalateNotStartedSession).toHaveBeenCalledWith(
        expect.objectContaining({ tmuxSessionName: "issue-deck-issue-1217", issueNumber: 1217 }),
      );
      expect(result.escalated).toBe(1);
    });

    it("実際のエージェントを引き上げへ渡す（#6876）", async () => {
      findMany.mockResolvedValueOnce([existingRow()]).mockResolvedValueOnce([]);

      await reportDispatchSessions({
        hostName: "subpc",
        sessions: [report({ claudeStarting: true, agent: "gemini" })],
        now: NOW,
      });

      expect(escalateNotStartedSession).toHaveBeenCalledWith(expect.objectContaining({ agent: "gemini" }));
    });

    it("同じ報告が続く間は知らせ直さない", async () => {
      findMany
        .mockResolvedValueOnce([existingRow({ activity: "NOT_STARTED" })])
        .mockResolvedValueOnce([]);

      await reportDispatchSessions({
        hostName: "subpc",
        sessions: [report({ claudeStarting: true })],
        now: NOW,
      });

      expect(escalateNotStartedSession).not.toHaveBeenCalled();
      expect(upsert.mock.calls[0]?.[0]?.update).not.toHaveProperty("activity");
    });

    it("人が答えて開始したら、様子を戻して00.check-userを外す", async () => {
      findMany
        .mockResolvedValueOnce([existingRow({ activity: "NOT_STARTED" })])
        .mockResolvedValueOnce([]);

      await reportDispatchSessions({
        hostName: "subpc",
        sessions: [report({ claudeStarting: false })],
        now: NOW,
      });

      expect(upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          update: expect.objectContaining({ activity: null, activityAt: null }),
        }),
      );
      expect(resolveNotStartedSession).toHaveBeenCalledWith(
        expect.objectContaining({ issueNumber: 1217 }),
      );
    });

    it("報告しないpoller（古いホスト）では何もしない", async () => {
      findMany
        .mockResolvedValueOnce([existingRow({ activity: "NOT_STARTED" })])
        .mockResolvedValueOnce([]);

      await reportDispatchSessions({ hostName: "subpc", sessions: [report()], now: NOW });

      expect(escalateNotStartedSession).not.toHaveBeenCalled();
      expect(resolveNotStartedSession).not.toHaveBeenCalled();
      expect(upsert.mock.calls[0]?.[0]?.update).not.toHaveProperty("activity");
    });

    it("知らせられなくても件数に数えないだけで、報告そのものは成功する", async () => {
      findMany.mockResolvedValueOnce([existingRow()]).mockResolvedValueOnce([]);
      escalateNotStartedSession.mockResolvedValue(false);

      const result = await reportDispatchSessions({
        hostName: "subpc",
        sessions: [report({ claudeStarting: true })],
        now: NOW,
      });

      expect(result.escalated).toBe(0);
    });
  });

  describe("失敗した引き上げのやり直し（#6836）", () => {
    const AT = new Date("2026-08-14T11:50:00.000Z");
    const notStartedRow = existingRow({
      activity: "NOT_STARTED",
      activityAt: AT,
      notStartedEscalationPending: true,
    });
    const interruptedRow = existingRow({
      interruptedReason: "api_error",
      interruptedAt: AT,
      interruptedDetail: "3回試しました",
      interruptedEscalationPending: true,
    });

    async function run(row: Record<string, unknown>, overrides: Record<string, unknown> = {}) {
      findMany.mockResolvedValueOnce([row]).mockResolvedValueOnce([]);
      upsert.mockImplementationOnce(async ({ update }) => ({ ...row, ...update }));
      return reportDispatchSessions({ hostName: "subpc", sessions: [report(overrides)], now: NOW });
    }

    it("起動確認: 失敗したら印を立て、NOT_STARTEDは消さない", async () => {
      escalateNotStartedSession.mockResolvedValue(false);
      await run(existingRow(), { claudeStarting: true });

      expect(updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ data: { notStartedEscalationPending: true } }),
      );
      expect(upsert.mock.calls[0]?.[0]?.update).toHaveProperty("activity", "NOT_STARTED");
    });

    it("起動確認: 次の報告でやり直し、通ったら印を下ろす", async () => {
      const result = await run(notStartedRow, { claudeStarting: true });

      expect(escalateNotStartedSession).toHaveBeenCalledWith(expect.objectContaining({ retrySince: AT }));
      expect(updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ data: { notStartedEscalationPending: false } }),
      );
      expect(result.escalated).toBe(1);
    });

    it("起動確認: 人が答えて始まったらやり直さない", async () => {
      await run(notStartedRow, { claudeStarting: false });

      expect(escalateNotStartedSession).not.toHaveBeenCalled();
    });

    it("中断: 停滞したままならやり直し、通ったら印を下ろす", async () => {
      await run(interruptedRow);

      expect(escalateInterruptedSession).toHaveBeenCalledWith(
        expect.objectContaining({ reason: "api_error", detail: "3回試しました", retrySince: AT }),
      );
      expect(updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ data: { interruptedEscalationPending: false } }),
      );
    });

    it("中断: また失敗したら印を残す", async () => {
      escalateInterruptedSession.mockResolvedValue(false);
      await run(interruptedRow);

      expect(updateMany).not.toHaveBeenCalledWith(
        expect.objectContaining({ data: { interruptedEscalationPending: false } }),
      );
    });

    it("中断: 動き出したセッションは引き上げず、印だけ下ろす", async () => {
      await run(interruptedRow, {
        step: "TESTING",
        stepAt: NOW.toISOString(),
        stepSeenAt: NOW.toISOString(),
      });

      expect(escalateInterruptedSession).not.toHaveBeenCalled();
      expect(updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ data: { interruptedEscalationPending: false } }),
      );
    });
  });

  it("別ホストの行には触らない", async () => {
    findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([]);

    await reportDispatchSessions({ hostName: "subpc", sessions: [], now: NOW });

    expect(findMany).toHaveBeenNthCalledWith(1, { where: { host: "subpc" } });
  });
});

/**
 * #5326。停滞の引き上げ（`00.check-user`＋`01.check-blocked`）を受けたセッションが、端末・Remote
 * Controlから続けて動き出したら、引き上げの確認待ちを外す。残ると自動マージが止まっていた。
 */
describe("停滞から動き出したセッションの確認待ちを外す", () => {
  const INTERRUPTED_AT = new Date("2026-08-14T11:50:00.000Z");
  const stalledRow = existingRow({
    interruptedReason: "api_error",
    interruptedAt: INTERRUPTED_AT,
    activity: "WORKING",
    activityAt: new Date("2026-08-14T11:40:00.000Z"),
  });

  beforeEach(() => {
    upsert.mockImplementation(async ({ update }) => ({ ...stalledRow, ...update }));
  });

  it("pollerのステップ報告が引き上げを追い越したら外す", async () => {
    findMany.mockResolvedValueOnce([stalledRow]).mockResolvedValueOnce([]);

    await reportDispatchSessions({
      hostName: "subpc",
      sessions: [report({ step: "EDITING", stepAt: NOW.toISOString(), stepSeenAt: NOW.toISOString() })],
      now: NOW,
    });

    expect(resolveInterruptedSession).toHaveBeenCalledWith({
      repositoryFullName: "guchi-apps/issue-deck",
      issueNumber: 1217,
    });
  });

  it("まだ動いていない巡では外さない", async () => {
    findMany.mockResolvedValueOnce([stalledRow]).mockResolvedValueOnce([]);

    await reportDispatchSessions({ hostName: "subpc", sessions: [report()], now: NOW });

    expect(resolveInterruptedSession).not.toHaveBeenCalled();
  });

  it("フックの様子の報告で動き出したら外す", async () => {
    updateMany.mockResolvedValue({ count: 1 });
    findMany
      .mockResolvedValueOnce([stalledRow])
      .mockResolvedValueOnce([{ ...stalledRow, activity: "WORKING", activityAt: NOW }]);

    await recordDispatchSessionActivity({
      repositoryFullName: "guchi-apps/issue-deck",
      issueNumber: 1217,
      activity: "WORKING",
      now: NOW,
    });

    expect(resolveInterruptedSession).toHaveBeenCalledWith({
      repositoryFullName: "guchi-apps/issue-deck",
      issueNumber: 1217,
    });
  });

  it("停滞していない行では、前後を読み直さない", async () => {
    updateMany.mockResolvedValue({ count: 1 });
    findMany.mockResolvedValueOnce([]);

    await recordDispatchSessionActivity({
      repositoryFullName: "guchi-apps/issue-deck",
      issueNumber: 1217,
      activity: "WORKING",
      now: NOW,
    });

    expect(findMany).toHaveBeenCalledTimes(1);
    expect(resolveInterruptedSession).not.toHaveBeenCalled();
  });
});

/**
 * #1321。セッション自身が畳まれた瞬間に送ってくる1件。**pollerの一括報告を待たずに
 * `ALIVE`を降ろすためだけの入口**で、異常終了の判定はpollerの担当のまま。
 */
describe("markDispatchSessionEnded", () => {
  beforeEach(() => {
    updateMany.mockResolvedValue({ count: 1 });
  });

  it("そのホストのそのセッションだけをGONEへ倒す", async () => {
    const result = await markDispatchSessionEnded({
      hostName: "subpc",
      tmuxSessionName: "issue-deck-issue-1321",
      now: NOW,
    });

    expect(updateMany).toHaveBeenCalledWith({
      where: {
        host: "subpc",
        tmuxSessionName: "issue-deck-issue-1321",
        // 二重に報告されても2回目は0件。pollerが先にFAILEDを書いていればそれを消さない
        state: "ALIVE",
      },
      data: { state: "GONE", lastReportedAt: NOW, escalatedState: null },
    });
    expect(result).toEqual({ updated: 1 });
  });

  // 同名で起動し直して再び落ちたときに、2回目の引き上げが起きなくなる
  it("引き上げの記録も落とす", async () => {
    await markDispatchSessionEnded({ hostName: "subpc", tmuxSessionName: "s", now: NOW });
    expect(updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ escalatedState: null }) }),
    );
  });

  // pollerがまだ1巡していないなど、対象の行が無いことは普通に起きる
  it("対象の行が無ければ0件を返す（例外にしない）", async () => {
    updateMany.mockResolvedValue({ count: 0 });
    findUnique.mockResolvedValue(null);
    const result = await markDispatchSessionEnded({
      hostName: "subpc",
      tmuxSessionName: "issue-deck-issue-1321",
      now: NOW,
    });
    expect(result).toEqual({ updated: 0 });
  });

  /**
   * #1119。何も記録を残さずに終わったセッションを締める。投稿するかどうか（記録が残っているか）の
   * 判定は`session-wrapup.ts`側なので、ここでは「呼ぶ／呼ばない」だけを見る。
   */
  it("ALIVEから倒したときに締めコメントを試みる", async () => {
    await markDispatchSessionEnded({
      hostName: "subpc",
      tmuxSessionName: "issue-deck-issue-1217",
      now: NOW,
    });
    expect(postSessionWrapupComment).toHaveBeenCalledWith({
      repositoryFullName: "guchi-apps/issue-deck",
      issueNumber: 1217,
      hostName: "subpc",
      tmuxSessionName: "issue-deck-issue-1217",
      firstSeenAt: NOW,
      now: NOW,
    });
  });

  // 二重に報告された2回目は0件になる。ここで締めるとGitHubへの往復だけが増える
  it("既にGONEなら締めコメントを試みない", async () => {
    updateMany.mockResolvedValue({ count: 0 });
    await markDispatchSessionEnded({ hostName: "subpc", tmuxSessionName: "s", now: NOW });
    expect(postSessionWrapupComment).not.toHaveBeenCalled();
  });
});

/**
 * セッションが実際に使っているモデル（#2723）。**転記の集計（`SessionUsage`）から引く。**
 * 指定した値ではないので、「おまかせ」「CLIの既定」で立てたセッションでも実物が出る。
 */
describe("listDispatchSessions のモデル引き当て", () => {
  function usageRow(overrides: Record<string, unknown> = {}) {
    return {
      host: "subpc",
      agent: "claude",
      repositoryFullName: "guchi-apps/issue-deck",
      issueNumber: 1217,
      models: JSON.stringify(["claude-opus-5"]),
      endedAt: new Date("2026-08-14T11:00:00.000Z"),
      ...overrides,
    };
  }

  it("同じホスト・リポジトリ・Issueの行からモデルを載せる", async () => {
    findMany.mockResolvedValue([existingRow({ firstSeenAt: new Date("2026-08-14T10:00:00.000Z") })]);
    sessionUsageFindMany.mockResolvedValue([usageRow()]);

    const [session] = await listDispatchSessions(NOW);
    expect(session.models).toEqual(["claude-opus-5"]);
  });

  // 最初の応答が集計されるまでは何も分からない。「不明」と出さず、欄ごと消すために空で返す
  it("報告がまだ無ければ空", async () => {
    findMany.mockResolvedValue([existingRow()]);
    const [session] = await listDispatchSessions(NOW);
    expect(session.models).toEqual([]);
  });

  // 同じIssueで前に走ったセッションの値を出すと、いま動いているモデルを取り違える
  it("セッションが始まる前に終わった行は拾わない", async () => {
    findMany.mockResolvedValue([existingRow({ firstSeenAt: new Date("2026-08-14T11:30:00.000Z") })]);
    sessionUsageFindMany.mockResolvedValue([
      usageRow({ endedAt: new Date("2026-08-14T11:00:00.000Z"), models: '["claude-haiku-4-5"]' }),
    ]);

    const [session] = await listDispatchSessions(NOW);
    expect(session.models).toEqual([]);
  });

  it("転記が複数あれば新しい方を採る", async () => {
    findMany.mockResolvedValue([existingRow({ firstSeenAt: new Date("2026-08-14T10:00:00.000Z") })]);
    // 呼び出し側は endedAt の降順で受け取る
    sessionUsageFindMany.mockResolvedValue([
      usageRow({ endedAt: new Date("2026-08-14T11:30:00.000Z"), models: '["claude-sonnet-5"]' }),
      usageRow({ endedAt: new Date("2026-08-14T11:00:00.000Z") }),
    ]);

    const [session] = await listDispatchSessions(NOW);
    expect(session.models).toEqual(["claude-sonnet-5"]);
  });

  it("別のIssueの行は当てない", async () => {
    findMany.mockResolvedValue([existingRow({ firstSeenAt: new Date("2026-08-14T10:00:00.000Z") })]);
    sessionUsageFindMany.mockResolvedValue([usageRow({ issueNumber: 9999 })]);

    const [session] = await listDispatchSessions(NOW);
    expect(session.models).toEqual([]);
  });

  it("同名の別ownerのセッションへ、それぞれのモデルを載せる", async () => {
    const firstSeenAt = new Date("2026-08-14T10:00:00.000Z");
    findMany.mockResolvedValue([
      existingRow({ firstSeenAt }),
      existingRow({ firstSeenAt, tmuxSessionName: "other", repositoryFullName: "other-org/issue-deck" }),
    ]);
    sessionUsageFindMany.mockResolvedValue([
      usageRow(),
      usageRow({ repositoryFullName: "other-org/issue-deck", models: '["claude-sonnet-5"]' }),
    ]);

    const sessions = await listDispatchSessions(NOW);
    expect(sessions.map((session) => session.models)).toEqual([["claude-opus-5"], ["claude-sonnet-5"]]);
  });

  // 列はTextなので、壊れた値・古い形が入っていることがある
  it("JSONとして読めない値は無かったことにする", async () => {
    findMany.mockResolvedValue([existingRow({ firstSeenAt: new Date("2026-08-14T10:00:00.000Z") })]);
    sessionUsageFindMany.mockResolvedValue([usageRow({ models: "claude-opus-5" })]);

    const [session] = await listDispatchSessions(NOW);
    expect(session.models).toEqual([]);
  });
});

describe("listDispatchSessions の起動時モデル引き当て（#6864）", () => {
  const FIRST_SEEN = new Date("2026-08-14T10:05:00.000Z");

  function launchJob(overrides: Record<string, unknown> = {}) {
    return {
      claimedByHost: "subpc",
      repositoryFullName: "guchi-apps/issue-deck",
      issueNumber: 1217,
      agent: "claude",
      claudeModel: "opus",
      codexModel: null,
      geminiModel: null,
      claimedAt: new Date("2026-08-14T10:04:00.000Z"),
      ...overrides,
    };
  }

  it("未集計のセッションに一致するLAUNCHジョブのモデルを載せ、失敗・取消を除外して検索する", async () => {
    findMany.mockResolvedValue([existingRow({ firstSeenAt: FIRST_SEEN })]);
    dispatchJobFindMany.mockResolvedValue([launchJob()]);

    const [session] = await listDispatchSessions(NOW);
    expect(session.requestedModel).toBe("opus");
    expect(dispatchJobFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          kind: "LAUNCH",
          status: { in: ["CLAIMED", "RUNNING", "SUCCEEDED"] },
        }),
      }),
    );
  });

  it("Claude・Codexのnullは払い出しと同じ既定値で補完し、autoとGeminiのnullはnullにする", async () => {
    findMany.mockResolvedValue([
      existingRow({ id: "s1", issueNumber: 1, agent: "claude", codexThreadKnown: null, firstSeenAt: FIRST_SEEN }),
      existingRow({ id: "s2", issueNumber: 2, agent: "codex", codexThreadKnown: false, firstSeenAt: FIRST_SEEN }),
      existingRow({ id: "s3", issueNumber: 3, agent: "claude", codexThreadKnown: null, firstSeenAt: FIRST_SEEN }),
      existingRow({ id: "s4", issueNumber: 4, agent: "gemini", codexThreadKnown: null, firstSeenAt: FIRST_SEEN }),
      existingRow({ id: "s5", issueNumber: 5, agent: "gemini", codexThreadKnown: null, firstSeenAt: FIRST_SEEN }),
    ]);
    dispatchJobFindMany.mockResolvedValue([
      launchJob({ issueNumber: 1, agent: "claude", claudeModel: null }),
      launchJob({ issueNumber: 2, agent: "codex", claudeModel: null, codexModel: null }),
      launchJob({ issueNumber: 3, agent: "claude", claudeModel: "auto" }),
      launchJob({ issueNumber: 4, agent: "gemini", claudeModel: null, geminiModel: null }),
      launchJob({ issueNumber: 5, agent: "gemini", claudeModel: null, geminiModel: "gemini-helium-medium" }),
    ]);

    const sessions = await listDispatchSessions(NOW);
    expect(sessions.map((s) => s.requestedModel)).toEqual([
      CLAUDE_LOCAL_MODEL_DEFAULT,
      CODEX_MODEL_DEFAULT,
      null,
      null,
      "gemini-helium-medium",
    ]);
  });

  it("別ホスト・別エージェント・起動所要時間外・firstSeenAt以降のジョブは拾わない", async () => {
    findMany.mockResolvedValue([
      existingRow({ id: "s1", issueNumber: 1, host: "subpc", agent: "claude", codexThreadKnown: null, firstSeenAt: FIRST_SEEN }),
      existingRow({ id: "s2", issueNumber: 2, host: "subpc", agent: "codex", codexThreadKnown: false, firstSeenAt: FIRST_SEEN }),
      existingRow({ id: "s3", issueNumber: 3, host: "subpc", agent: "claude", codexThreadKnown: null, firstSeenAt: FIRST_SEEN }),
      existingRow({ id: "s4", issueNumber: 4, host: "subpc", agent: "claude", codexThreadKnown: null, firstSeenAt: FIRST_SEEN }),
    ]);
    dispatchJobFindMany.mockResolvedValue([
      // 別ホスト
      launchJob({ issueNumber: 1, claimedByHost: "macmini", claudeModel: "opus" }),
      // 別エージェント
      launchJob({ issueNumber: 2, agent: "claude", claudeModel: "opus" }),
      // 10分より前（過去の起動のあとに端末から手動起動されたケース）
      launchJob({ issueNumber: 3, claimedAt: new Date("2026-08-14T09:50:00.000Z"), claudeModel: "opus" }),
      // firstSeenAt より後
      launchJob({ issueNumber: 4, claimedAt: new Date("2026-08-14T10:06:00.000Z"), claudeModel: "opus" }),
    ]);

    const sessions = await listDispatchSessions(NOW);
    expect(sessions.map((s) => s.requestedModel)).toEqual([null, null, null, null]);
  });

  it("実モデルが既に集計済みのセッションでは起動ジョブを引かない", async () => {
    findMany.mockResolvedValue([existingRow({ firstSeenAt: new Date("2026-08-14T10:00:00.000Z") })]);
    sessionUsageFindMany.mockResolvedValue([
      {
        host: "subpc",
        agent: "claude",
        repositoryFullName: "guchi-apps/issue-deck",
        issueNumber: 1217,
        models: JSON.stringify(["claude-opus-5"]),
        endedAt: new Date("2026-08-14T11:00:00.000Z"),
      },
    ]);

    const [session] = await listDispatchSessions(NOW);
    expect(session.models).toEqual(["claude-opus-5"]);
    expect(session.requestedModel).toBeNull();
    expect(dispatchJobFindMany).not.toHaveBeenCalled();
  });
});

// #2985。計画・質問の待ちに入るときに、直前の許可待ちの説明だけを捨てる。
// **`activity`には触らない**——人を待っていること自体は続いており、理由が移っただけ。
describe("clearDispatchSessionWaitingTool", () => {
  it("生きている行の説明だけを消す", async () => {
    updateMany.mockResolvedValue({ count: 1 });

    const result = await clearDispatchSessionWaitingTool({
      repositoryFullName: "guchi-apps/issue-deck",
      issueNumber: 2985,
    });

    expect(result).toEqual({ updated: 1 });
    expect(updateMany).toHaveBeenCalledWith({
      where: {
        repositoryFullName: "guchi-apps/issue-deck",
        issueNumber: 2985,
        state: "ALIVE",
      },
      data: { waitingTool: null, waitingTarget: null },
    });
  });
});
