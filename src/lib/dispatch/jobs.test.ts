import { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { OUT_OF_BAND_JOB_KIND_CAPABILITY } from "./dispatch-job";

const dispatchHostFindUnique = vi.fn();
const dispatchSessionFindFirst = vi.fn();
const dispatchSessionFindMany = vi.fn();
// セッションの行に出す「実際に動いているモデル」の引き当て（#2723）。
// 既定では行が無い＝モデル未確定として扱う
const sessionUsageFindMany = vi.fn().mockResolvedValue([]);
// 計画への返事待ち（#2061）。`listDispatchState`が同じ応答へ載せるので、行が無くても
// クエリ自体は必ず走る
const sessionPlanRequestFindMany = vi.fn();
const sessionPlanRequestUpdateMany = vi.fn();
const sessionQuestionRequestFindMany = vi.fn();
const sessionQuestionRequestUpdateMany = vi.fn();
const dispatchJobCreate = vi.fn();
const dispatchJobFindMany = vi.fn();
const dispatchJobFindUnique = vi.fn();
const dispatchJobFindFirst = vi.fn();
const dispatchJobUpdateMany = vi.fn();
const dispatchJobCount = vi.fn();
const dispatchHostFindMany = vi.fn();
const repositoryFindMany = vi.fn();
const repositoryFindFirst = vi.fn();
const issueFindMany = vi.fn();
const issueFindFirst = vi.fn();
const appSettingFindUnique = vi.fn();
const appSettingUpsert = vi.fn();
const codexUsageSnapshotFindFirst = vi.fn();

vi.mock("@/lib/db", () => ({
  db: {
    appSetting: {
      get findUnique() {
        return appSettingFindUnique;
      },
      get upsert() {
        return appSettingUpsert;
      },
    },
    codexUsageSnapshot: {
      get findFirst() {
        return codexUsageSnapshotFindFirst;
      },
    },
    dispatchHost: {
      get findUnique() {
        return dispatchHostFindUnique;
      },
      get findMany() {
        return dispatchHostFindMany;
      },
    },
    // 実行キューの行に出すIssueタイトルの引き当て（#1519）と、
    // 代行実行の本文・ラベルの引き当て（#1828）
    repository: {
      get findMany() {
        return repositoryFindMany;
      },
      get findFirst() {
        return repositoryFindFirst;
      },
    },
    issue: {
      get findMany() {
        return issueFindMany;
      },
      get findFirst() {
        return issueFindFirst;
      },
    },
    dispatchSession: {
      get findFirst() {
        return dispatchSessionFindFirst;
      },
      get findMany() {
        return dispatchSessionFindMany;
      },
    },
    sessionUsage: {
      get findMany() {
        return sessionUsageFindMany;
      },
    },
    sessionPlanRequest: {
      get findMany() {
        return sessionPlanRequestFindMany;
      },
      get updateMany() {
        return sessionPlanRequestUpdateMany;
      },
    },
    sessionQuestionRequest: {
      get findMany() {
        return sessionQuestionRequestFindMany;
      },
      get updateMany() {
        return sessionQuestionRequestUpdateMany;
      },
    },
    dispatchJob: {
      get create() {
        return dispatchJobCreate;
      },
      get findMany() {
        return dispatchJobFindMany;
      },
      get findUnique() {
        return dispatchJobFindUnique;
      },
      get findFirst() {
        return dispatchJobFindFirst;
      },
      get updateMany() {
        return dispatchJobUpdateMany;
      },
      get count() {
        return dispatchJobCount;
      },
    },
  },
}));

// jobs.ts → sessions.ts → session-escalation.ts の連鎖でGitHub Appの環境変数を読みに行く。
// このテストの対象では使わないため、sessions.test.tsと同じように差し替える
vi.mock("@/lib/dispatch/session-escalation", () => ({
  escalateFailedSession: vi.fn(),
}));

const {
  claimDispatchJobs,
  dismissDispatchJob,
  enqueueDispatchJob,
  enqueueManualStepAbortJob,
  enqueueManualStepJob,
  enqueueManualStepSessionJob,
  enqueueCodeReviewJob,
  enqueueCodexPairingJob,
  enqueuePlanReviewJob,
  enqueueSessionControlJob,
  expireStaleDispatchJobs,
  listDispatchState,
  prioritizeDispatchJob,
  reassignDispatchJob,
  reportDispatchJob,
  setAgentDispatchPause,
  sweepAgentUsageLimitPause,
} = await import("./jobs");

const NOW = new Date("2026-08-14T12:00:00.000Z");
const REPOSITORY = "guchi-apps/issue-deck";

function host(overrides: Record<string, unknown> = {}) {
  return {
    name: "subpc",
    repositories: JSON.stringify([REPOSITORY]),
    // 生存判定の窓（5分）の内側
    lastSeenAt: new Date(NOW.getTime() - 30_000),
    // セッションの操作（#1332）に対応したpoller
    sessionControlCapable: true,
    instructionCapable: true,
    manualStepCapable: null,
    manualStepAbortCapable: null,
    // 計画レビュー（#1855）に対応したpoller
    planReviewCapable: true,
    codeReviewCapable: true,
    codexCapable: null,
    codexRemoteControlCapable: null,
    manualStepSessionCapable: null,
    selfUpdateCapable: null,
    previewCapable: null,
    // DBの行の形（`toHostView`が読む列名）。**Viewの`reboot`とは名前が違う**
    rebootCapable: null,
    rebootRequired: null,
    rebootRequiredSince: null,
    bootedAt: null,
    previewRepositories: null,
    preview: null,
    planReviewSessions: null,
    maxConcurrency: null,
    ...overrides,
  };
}

function aliveSession(overrides: Record<string, unknown> = {}) {
  return {
    host: "subpc",
    tmuxSessionName: "issue-deck-issue-1311",
    repositoryFullName: REPOSITORY,
    issueNumber: 1311,
    state: "ALIVE",
    ...overrides,
  };
}

async function enqueue(agent?: "claude" | "codex") {
  return enqueueDispatchJob({
    repositoryFullName: REPOSITORY,
    issueNumber: 1311,
    hostName: "subpc",
    agent,
    requestedByUserId: null,
    now: NOW,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  // expireStaleDispatchJobs が最初に走る。期限切れのジョブは無い前提
  dispatchJobFindMany.mockResolvedValue([]);
  dispatchJobCount.mockResolvedValue(0);
  appSettingFindUnique.mockResolvedValue({ id: 1, dispatchConcurrency: 2 });
  dispatchHostFindUnique.mockResolvedValue(host());
  dispatchSessionFindFirst.mockResolvedValue(null);
  repositoryFindFirst.mockResolvedValue({ id: "repo-1" });
  issueFindFirst.mockResolvedValue({ labels: [] });
  // 実際に動いているモデル（#2723）は、転記の集計が届くまで空
  sessionUsageFindMany.mockResolvedValue([]);
  sessionPlanRequestFindMany.mockResolvedValue([]);
  sessionPlanRequestUpdateMany.mockResolvedValue({ count: 0 });
  sessionQuestionRequestFindMany.mockResolvedValue([]);
  sessionQuestionRequestUpdateMany.mockResolvedValue({ count: 0 });
  dispatchJobFindFirst.mockResolvedValue(null);
  dispatchJobCreate.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
    id: "job-1",
    status: "QUEUED",
    message: null,
    tmuxSessionName: null,
    claimedAt: null,
    startedAt: null,
    finishedAt: null,
    createdAt: NOW,
    ...data,
  }));
});

/**
 * #2505。**画面側だけに置くと、APIを直接叩く経路が素通りする。** 古いpollerは`agent`を
 * 読まないため、配るとCodexを選んだのにClaude Codeが黙って立つ。
 */
describe("enqueueDispatchJob のエージェント", () => {
  it("指定しなければ既定（claude）で積む", async () => {
    const result = await enqueue();
    expect(result.ok).toBe(true);
    expect(dispatchJobCreate.mock.calls[0][0].data.agent).toBe("claude");
  });

  it("対応を申告しているホストならcodexで積める", async () => {
    dispatchHostFindUnique.mockResolvedValue(
      host({ codexCapable: true, planReviewAgentCapable: true }),
    );
    const result = await enqueue("codex");
    expect(result.ok).toBe(true);
    expect(dispatchJobCreate.mock.calls[0][0].data.agent).toBe("codex");
  });

  it("申告していないホストへはcodexで積ませない", async () => {
    // 既定は`codexCapable: null`（未申告＝古いpoller）
    const result = await enqueue("codex");
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.rejection).toBe("agent_not_capable");
    expect(dispatchJobCreate).not.toHaveBeenCalled();
  });

  it("既定のエージェントは申告が無くても積める", async () => {
    const result = await enqueue("claude");
    expect(result.ok).toBe(true);
  });
});

describe("enqueueDispatchJob の優先度", () => {
  it("高優先度ラベルのIssueは通常の順番待ちより先に積む", async () => {
    issueFindFirst.mockResolvedValue({ labels: [{ id: "label-1" }] });

    const result = await enqueue();

    expect(result.ok).toBe(true);
    expect(dispatchJobCreate).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ queuePriority: 1 }) }),
    );
    expect(issueFindFirst).toHaveBeenCalledWith({
      where: { repositoryId: "repo-1", number: 1311 },
      select: {
        labels: {
          where: { name: "80.Priority: High" },
          select: { id: true },
          take: 1,
        },
      },
    });
  });

  it("高優先度ラベルが無いIssueは従来どおり既定の順番で積む", async () => {
    await enqueue();

    expect(dispatchJobCreate).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ queuePriority: undefined }) }),
    );
  });

  it("同期前でIssueを引けない場合も従来どおり積める", async () => {
    repositoryFindFirst.mockResolvedValue(null);

    const result = await enqueue();

    expect(result.ok).toBe(true);
    expect(dispatchJobCreate).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ queuePriority: undefined }) }),
    );
  });
});

/**
 * #2994。**一時停止は生きているセッションの判定より前で弾く。** 一括投入は先出し判定を通して
 * からオプションのラベルを書くため、ここで弾かないと一時停止中の一括投入でラベルだけが書かれてジョブが1件も積まれない。
 */
describe("enqueueDispatchJob の一時停止", () => {
  it("一時停止していなければ従来どおり積める", async () => {
    appSettingFindUnique.mockResolvedValue({
      id: 1,
      dispatchConcurrency: 2,
      claudeDispatchPauseReason: null,
      codexDispatchPauseReason: null,
    });
    const result = await enqueue();
    expect(result.ok).toBe(true);
  });

  it("手動で一時停止中のエージェントでは弾く", async () => {
    appSettingFindUnique.mockResolvedValue({
      id: 1,
      dispatchConcurrency: 2,
      claudeDispatchPauseReason: "manual",
    });
    const result = await enqueue("claude");
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.rejection).toBe("agent_paused");
    expect(result.message).toContain("一時停止");
    expect(dispatchJobCreate).not.toHaveBeenCalled();
  });

  it("自動検知（usage_limit）で一時停止中のエージェントでも弾き、理由をメッセージへ含める", async () => {
    dispatchHostFindUnique.mockResolvedValue(host({ codexCapable: true }));
    appSettingFindUnique.mockResolvedValue({
      id: 1,
      dispatchConcurrency: 2,
      codexDispatchPauseReason: "usage_limit",
    });
    const result = await enqueue("codex");
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.rejection).toBe("agent_paused");
    expect(result.message).toContain("自動で一時停止");
  });

  it("一時停止していない側のエージェントには効かない", async () => {
    appSettingFindUnique.mockResolvedValue({
      id: 1,
      dispatchConcurrency: 2,
      claudeDispatchPauseReason: "manual",
      codexDispatchPauseReason: null,
    });
    dispatchHostFindUnique.mockResolvedValue(host({ codexCapable: true }));
    const result = await enqueue("codex");
    expect(result.ok).toBe(true);
  });
});

/**
 * #2717。**「設定に従う」はnullで持つ。** エイリアスの実体を書き込むと、後で設定を
 * 変えても積み置きのジョブだけ古い既定のまま立つ。
 */
describe("enqueueDispatchJob のモデル", () => {
  it("指定しなければnull（設定の既定に従う）で積む", async () => {
    const result = await enqueue();
    expect(result.ok).toBe(true);
    expect(dispatchJobCreate.mock.calls[0][0].data.claudeModel).toBeNull();
  });

  it("指定したモデルをジョブへ保存する", async () => {
    const result = await enqueueDispatchJob({
      repositoryFullName: REPOSITORY,
      issueNumber: 1311,
      hostName: "subpc",
      claudeModel: "fable",
      requestedByUserId: null,
      now: NOW,
    });
    expect(result.ok).toBe(true);
    expect(dispatchJobCreate.mock.calls[0][0].data.claudeModel).toBe("fable");
    if (!result.ok) return;
    expect(result.job.claudeModel).toBe("fable");
  });

  // #4853。「おまかせ」の判定の記録。渡さない起動（既存の経路）は全列nullのまま
  it("判定の記録を3列へ保存し、渡さなければnullのまま積む", async () => {
    await enqueueDispatchJob({
      repositoryFullName: REPOSITORY,
      issueNumber: 1311,
      hostName: "subpc",
      claudeModel: "sonnet",
      modelPick: { source: "jev", model: "opus", probabilities: { opus: 0.6, sonnet: 0.4 } },
      requestedByUserId: null,
      now: NOW,
    });
    expect(dispatchJobCreate.mock.calls[0][0].data).toMatchObject({
      claudeModel: "sonnet",
      modelPickSource: "jev",
      modelPickModel: "opus",
      modelPickProbabilities: { opus: 0.6, sonnet: 0.4 },
    });

    dispatchJobCreate.mockClear();
    await enqueue();
    const data = dispatchJobCreate.mock.calls[0][0].data;
    expect(data.modelPickSource).toBeNull();
    expect(data.modelPickModel).toBeNull();
    expect(data.modelPickProbabilities).toBe(Prisma.DbNull);
  });

  // `agent`と違い、ホストの申告では塞がない。`--model`はどのバージョンのClaude Codeでも
  // 受け付ける引数で、古いpollerに当たっても設定の既定で立つだけ（黙って壊れる方向が無い）
  // #3192。Codexも同じ持たせ方（`claim`が`codexModel`として載せ直す）
  it("Codexのモデルの指定をジョブへ保存し、指定が無ければnullで積む", async () => {
    const withModel = await enqueueDispatchJob({
      repositoryFullName: REPOSITORY,
      issueNumber: 1311,
      hostName: "subpc",
      codexModel: "gpt-6.2-sol",
      requestedByUserId: null,
      now: NOW,
    });
    expect(withModel.ok).toBe(true);
    expect(dispatchJobCreate.mock.calls[0][0].data.codexModel).toBe("gpt-6.2-sol");
    if (withModel.ok) expect(withModel.job.codexModel).toBe("gpt-6.2-sol");

    dispatchJobCreate.mockClear();
    await enqueue();
    expect(dispatchJobCreate.mock.calls[0][0].data.codexModel).toBeNull();
  });

  it("Codex非対応のホストでもモデルの指定は通る", async () => {
    const result = await enqueueDispatchJob({
      repositoryFullName: REPOSITORY,
      issueNumber: 1311,
      hostName: "subpc",
      claudeModel: "opus",
      requestedByUserId: null,
      now: NOW,
    });
    expect(result.ok).toBe(true);
  });
});

/**
 * #1311。**画面側（`resolveDispatchTargetRejection`）だけに置くと、画面を経由しない
 * 積み方が素通りする。** 判定をAPI側へ委ねている経路があるため、省かない。
 */
describe("enqueueDispatchJob のセッション生存ガード", () => {
  it("セッションが動いていなければ積める", async () => {
    const result = await enqueue();
    expect(result.ok).toBe(true);
    expect(dispatchJobCreate).toHaveBeenCalledOnce();
  });

  it("生きているセッションがあれば積まない", async () => {
    dispatchSessionFindFirst.mockResolvedValue(aliveSession());
    const result = await enqueue();

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.rejection).toBe("session_alive");
    // 畳み方が分かるよう、セッション名まで返す
    expect(result.message).toContain("issue-deck-issue-1311");
    expect(dispatchJobCreate).not.toHaveBeenCalled();
  });

  // #3496。「別のAIで続ける」は元セッションを止めて立て直すことが前提なので、生きていても積む
  it("引き継ぎ（handoffFrom）なら、生きているセッションがあっても積み、指定をジョブへ保存する", async () => {
    dispatchSessionFindFirst.mockResolvedValue(aliveSession());
    const result = await enqueueDispatchJob({
      repositoryFullName: REPOSITORY,
      issueNumber: 1311,
      hostName: "subpc",
      handoffFrom: "claude",
      handoffTranscript: true,
      requestedByUserId: null,
      now: NOW,
    });

    expect(result.ok).toBe(true);
    const data = dispatchJobCreate.mock.calls[0][0].data;
    expect(data.handoffFrom).toBe("claude");
    expect(data.handoffTranscript).toBe(true);
    if (!result.ok) return;
    expect(result.job.handoffFrom).toBe("claude");
    expect(result.job.handoffTranscript).toBe(true);
  });

  it("通常の起動では引き継ぎの指定はnull・falseで積む", async () => {
    await enqueue();
    const data = dispatchJobCreate.mock.calls[0][0].data;
    expect(data.handoffFrom).toBeNull();
    expect(data.handoffTranscript).toBe(false);
  });

  it("handoffFromが無ければ、handoffTranscriptだけ渡されても保存しない", async () => {
    await enqueueDispatchJob({
      repositoryFullName: REPOSITORY,
      issueNumber: 1311,
      hostName: "subpc",
      handoffTranscript: true,
      requestedByUserId: null,
      now: NOW,
    });
    expect(dispatchJobCreate.mock.calls[0][0].data.handoffTranscript).toBe(false);
  });

  // ALIVEに限るのはDBのwhere側で担保している。ここではその条件が外れていないことを見る
  it("探すのはALIVEのセッションだけ", async () => {
    await enqueue();
    expect(dispatchSessionFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { repositoryFullName: REPOSITORY, issueNumber: 1311, state: "ALIVE" },
      }),
    );
  });

  // pollerが落ちている間、行はALIVEのまま古びる。判定材料が無いことと「動いている」ことは違う
  it("報告が途絶えたホストのセッションでは止めない", async () => {
    dispatchSessionFindFirst.mockResolvedValue(aliveSession({ host: "deadpc" }));
    dispatchHostFindUnique.mockImplementation(async ({ where }: { where: { name: string } }) =>
      where.name === "subpc"
        ? host()
        : host({ name: "deadpc", lastSeenAt: new Date(NOW.getTime() - 60 * 60 * 1000) }),
    );

    const result = await enqueue();
    expect(result.ok).toBe(true);
  });

  // 各pollerは自分のtmuxしか見ないため、別ホストへの二重起動は向こう側では防げない
  it("別ホストで動いているセッションでも止める", async () => {
    dispatchSessionFindFirst.mockResolvedValue(aliveSession({ host: "otherpc" }));
    dispatchHostFindUnique.mockImplementation(async ({ where }: { where: { name: string } }) =>
      where.name === "subpc" ? host() : host({ name: "otherpc" }),
    );

    const result = await enqueue();
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.rejection).toBe("session_alive");
  });

  // #5656。起動ジョブは「起動しました」で終わり、セッションは次の報告まで`ALIVE`にならない。
  // その間に積めると、同じIssueを二重に起動する
  describe("起動直後でセッションの報告待ち", () => {
    const finishedAt = new Date(NOW.getTime() - 30 * 1000);

    beforeEach(() => {
      dispatchJobFindFirst.mockImplementation(async ({ where }: { where: { status?: string } }) =>
        where.status === "SUCCEEDED"
          ? { targetHost: "macmini", finishedAt }
          : null,
      );
    });

    it("起動後の報告がまだ無ければ積まない", async () => {
      const result = await enqueue();
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.rejection).toBe("launch_awaiting_session");
      expect(dispatchJobCreate).not.toHaveBeenCalled();
      // 起動したホスト・起動以降の報告で探す（状態は問わない）
      expect(dispatchSessionFindFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            host: "macmini",
            repositoryFullName: REPOSITORY,
            issueNumber: 1311,
            lastReportedAt: { gte: finishedAt },
          },
        }),
      );
    });

    it("起動後の報告が届いていれば（すぐ終わった`EXITED`でも）積める", async () => {
      dispatchSessionFindFirst.mockImplementation(async ({ where }: { where: { state?: string } }) =>
        where.state === "ALIVE" ? null : { id: "s1" },
      );
      const result = await enqueue();
      expect(result.ok).toBe(true);
    });

    // 引き継ぎ起動・付け替えは生きているセッションを承知で積むので、ここでも止めない
    it("引き継ぎ（handoffFrom）なら止めない", async () => {
      const result = await enqueueDispatchJob({
        repositoryFullName: REPOSITORY,
        issueNumber: 1311,
        hostName: "subpc",
        handoffFrom: "claude",
        requestedByUserId: null,
        now: NOW,
      });
      expect(result.ok).toBe(true);
    });
  });

  // 申告が無い・応答していないホストの判定は従来どおり先に出す
  it("ホストの状態の判定はセッションより先", async () => {
    dispatchHostFindUnique.mockResolvedValue(
      host({ lastSeenAt: new Date(NOW.getTime() - 60 * 60 * 1000) }),
    );
    dispatchSessionFindFirst.mockResolvedValue(aliveSession());

    const result = await enqueue();
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.rejection).toBe("host_offline");
    // ホストで断った時点でセッションは見に行かない
    expect(dispatchSessionFindFirst).not.toHaveBeenCalled();
  });
});

/**
 * #1229。**見送りは失敗でも成功でもない第3の結果。** ただし「終わったジョブ」ではあるので、
 * `activeKey`を外して次を積めるようにする必要がある。
 */
describe("reportDispatchJob の skipped", () => {
  const CLAIMED_JOB = {
    id: "job-1",
    repositoryFullName: REPOSITORY,
    issueNumber: 1229,
    targetHost: "subpc",
    agent: "claude",
    status: "CLAIMED",
    claimedByHost: "subpc",
    message: null,
    tmuxSessionName: null,
    createdAt: NOW,
    claimedAt: NOW,
    startedAt: null,
    finishedAt: null,
  };

  beforeEach(() => {
    dispatchJobFindUnique.mockResolvedValue(CLAIMED_JOB);
    dispatchJobUpdateMany.mockResolvedValue({ count: 1 });
  });

  async function report(status: "succeeded" | "failed" | "skipped") {
    return reportDispatchJob({
      jobId: "job-1",
      hostName: "subpc",
      status,
      message: "同じIssueのtmuxセッションが既に動いています: issue-deck-issue-1229",
      tmuxSessionName: "issue-deck-issue-1229",
      now: NOW,
    });
  }

  it("SKIPPEDとして終了させ、activeKeyを外す", async () => {
    await report("skipped");

    expect(dispatchJobUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: "SKIPPED",
          finishedAt: NOW,
          // 外さないと同じIssueに次のジョブを積めなくなる
          activeKey: null,
        }),
      }),
    );
  });

  it("失敗・成功の扱いは変わっていない", async () => {
    await report("failed");
    expect(dispatchJobUpdateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: "FAILED" }) }),
    );

    await report("succeeded");
    expect(dispatchJobUpdateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: "SUCCEEDED" }) }),
    );
  });

  // 見送ったセッション名を残す。どのセッションのせいで見送られたかが画面から分かる
  it("既に動いていたセッション名を残す", async () => {
    await report("skipped");
    expect(dispatchJobUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ tmuxSessionName: "issue-deck-issue-1229" }),
      }),
    );
  });
});

describe("reportDispatchJob の計画レビューの異常終了（#6293）", () => {
  beforeEach(() => {
    dispatchJobFindUnique.mockResolvedValue({
      id: "job-1",
      repositoryFullName: REPOSITORY,
      issueNumber: 6293,
      targetHost: "subpc",
      agent: "claude",
      kind: "PLAN_REVIEW",
      status: "SUCCEEDED",
      claimedByHost: "subpc",
      message: null,
      tmuxSessionName: null,
      createdAt: NOW,
      claimedAt: NOW,
      startedAt: null,
      finishedAt: NOW,
    });
    dispatchJobUpdateMany.mockResolvedValue({ count: 1 });
  });

  const report = (exitCode: number | null) =>
    reportDispatchJob({ jobId: "job-1", hostName: "subpc", status: "failed", exitCode, now: NOW });

  it("指摘が届いていない成功済みのジョブを失敗にする", async () => {
    await report(1);

    expect(dispatchJobUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: "job-1",
          OR: [{ status: { in: ["CLAIMED", "RUNNING"] } }, { status: "SUCCEEDED", reviewPostedAt: null }],
        },
        data: expect.objectContaining({ status: "FAILED", exitCode: 1 }),
      }),
    );
  });

  it("終了コードの無い報告では成功済みを上書きしない", async () => {
    await report(null);

    expect(dispatchJobUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "job-1", status: { in: ["CLAIMED", "RUNNING"] } } }),
    );
  });
});

/**
 * #1332。走っているセッションへの操作を同じキューに載せる。**起動ジョブとは通す条件が違う**
 * （cloneの有無は問わない代わりに、対象のセッションとpollerの対応が要る）。
 */
describe("enqueueSessionControlJob", () => {
  it.each([undefined, null, false])("退避未対応 %s にはジョブを作成しない", async (stashInputCapable) => {
    dispatchHostFindUnique.mockResolvedValue(host({ stashInputCapable }));
    const result = await enqueueSessionControlJob({ repositoryFullName: REPOSITORY, issueNumber: 1332, hostName: "subpc", kind: "INSTRUCTION", instruction: "続けてください", stashInput: true, requestedByUserId: null, now: NOW });
    expect(result).toMatchObject({ ok: false, rejection: "stash_input_unsupported" });
    expect(dispatchJobCreate).not.toHaveBeenCalled();
  });
  it("退避対応ホストには退避指定を保持して投入する", async () => {
    dispatchHostFindUnique.mockResolvedValue(host({ stashInputCapable: true }));
    const result = await enqueueSessionControlJob({ repositoryFullName: REPOSITORY, issueNumber: 1332, hostName: "subpc", kind: "INSTRUCTION", instruction: "続けてください", stashInput: true, requestedByUserId: null, now: NOW });
    expect(result.ok).toBe(true);
    expect(dispatchJobCreate).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ stashInput: true }) }));
  });

  async function control(
    kind: "INTERRUPT" | "KILL" | "INSTRUCTION" = "INTERRUPT",
    instruction?: string,
  ) {
    return enqueueSessionControlJob({
      repositoryFullName: REPOSITORY,
      issueNumber: 1332,
      hostName: "subpc",
      kind,
      instruction,
      requestedByUserId: null,
      now: NOW,
    });
  }

  beforeEach(() => {
    dispatchSessionFindFirst.mockResolvedValue(
      aliveSession({ tmuxSessionName: "issue-deck-issue-1332", issueNumber: 1332 }),
    );
  });

  it("生きているセッションがあれば積める", async () => {
    const result = await control();
    expect(result.ok).toBe(true);
    expect(dispatchJobCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          kind: "INTERRUPT",
          status: "QUEUED",
          // 起動ジョブ（`owner/repo#番号`）とぶつからない名前空間
          activeKey: "interrupt:guchi-apps/issue-deck#1332",
          // どのセッションを指した操作か。pollerはこの名前をそのまま使わず突き合わせる
          tmuxSessionName: "issue-deck-issue-1332",
        }),
      }),
    );
  });

  // #1012。本文は`INSTRUCTION`のときだけ保存し、それ以外の種別では持たせない
  it("追加指示は本文を持ち、専用の名前空間で積む", async () => {
    const result = await control("INSTRUCTION", "計画を承認します。実装に進んでください。");
    expect(result.ok).toBe(true);
    expect(dispatchJobCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          kind: "INSTRUCTION",
          activeKey: "instruction:guchi-apps/issue-deck#1332",
          instruction: "計画を承認します。実装に進んでください。",
        }),
      }),
    );
  });

  it("停止・終了には本文を持たせない", async () => {
    await control("KILL", "紛れ込んだ本文");
    expect(dispatchJobCreate).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ instruction: null }) }),
    );
  });

  // 古いpollerは`kind`を読まないため、受け取ると起動ジョブとして解釈してセッションを立てる
  it("セッションの操作に対応していないpollerへは積まない", async () => {
    dispatchHostFindUnique.mockResolvedValue(host({ sessionControlCapable: null }));
    const result = await control("KILL");

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.rejection).toBe("session_control_unsupported");
    expect(dispatchJobCreate).not.toHaveBeenCalled();
  });

  it("そのホストにセッションの記録が無ければ積まない", async () => {
    dispatchSessionFindFirst.mockResolvedValue(null);
    const result = await control("KILL");

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.rejection).toBe("session_not_found");
  });

  // 終了したペインが残っているセッションは「閉じる」で片付けられる
  it("終了済みのセッションは停止できないが閉じられる", async () => {
    dispatchSessionFindFirst.mockResolvedValue(
      aliveSession({ state: "EXITED", issueNumber: 1332 }),
    );

    const interrupt = await control("INTERRUPT");
    expect(interrupt.ok).toBe(false);
    if (!interrupt.ok) expect(interrupt.rejection).toBe("session_not_alive");

    const kill = await control("KILL");
    expect(kill.ok).toBe(true);
  });

  // スマホでの連打が、そのぶんの`C-c`にならないようにする（unique制約が止める）
  it("同じ種別の未処理の操作があれば積まない", async () => {
    dispatchJobCreate.mockRejectedValue(new Error("Unique constraint failed"));
    const result = await control();

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.rejection).toBe("already_queued");
  });
});

/**
 * #1332。制御ジョブは**起動より先に・同時実行数の枠外で**払い出す。tmuxを1回叩くだけで
 * 重くないうえ、起動待ちの後ろに並ばせると止めたいときほど待たされる。
 */
/**
 * 計画の関門（G1・#1855）。**計画コメントの投稿を契機に自動で積まれる**ため、
 * 「実装セッションが動いていても積める」ことがこの種別の要点。
 */
describe("enqueuePlanReviewJob", () => {
  async function enqueuePlanReview() {
    return enqueuePlanReviewJob({
      repositoryFullName: REPOSITORY,
      issueNumber: 1855,
      hostName: "subpc",
      requestedByUserId: null,
      now: NOW,
    });
  }

  it("実装セッションが動いていても積める（計画の承認待ちがまさにその状態）", async () => {
    dispatchSessionFindFirst.mockResolvedValue(
      aliveSession({ repositoryFullName: REPOSITORY, issueNumber: 1855 }),
    );

    const result = await enqueuePlanReview();

    expect(result.ok).toBe(true);
    expect(dispatchJobCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          kind: "PLAN_REVIEW",
          agent: "claude",
          // 実装ジョブとは名前空間を分ける（同じIssueへ重ねて積めるように）
          activeKey: "plan_review:guchi-apps/issue-deck#1855",
        }),
      }),
    );
  });

  it("Codexを指定した計画レビューにはエージェントを保存する", async () => {
    dispatchHostFindUnique.mockResolvedValue(
      host({ codexCapable: true, planReviewAgentCapable: true }),
    );

    await enqueuePlanReviewJob({
      repositoryFullName: REPOSITORY,
      issueNumber: 1855,
      hostName: "subpc",
      agent: "codex",
      codexModel: "gpt-6.2-sol",
      requestedByUserId: null,
      now: NOW,
    });

    expect(dispatchJobCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ agent: "codex", codexModel: "gpt-6.2-sol" }),
      }),
    );
  });

  // #5648。既定（開始元の反対側）で導いたときだけ`fallbackAgent`が渡る
  it("反対側（Codex）を立てられないホストでは、fallbackAgentで積み直す", async () => {
    // 既定のホストは`codexCapable: null`（未申告）
    await enqueuePlanReviewJob({
      repositoryFullName: REPOSITORY,
      issueNumber: 1855,
      hostName: "subpc",
      agent: "codex",
      fallbackAgent: "claude",
      requestedByUserId: null,
      now: NOW,
    });

    expect(dispatchJobCreate).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ agent: "claude" }) }),
    );
  });

  it("対応済みホストでは反対側のまま積む（fallbackAgentは使わない）", async () => {
    dispatchHostFindUnique.mockResolvedValue(
      host({ codexCapable: true, planReviewAgentCapable: true }),
    );
    await enqueuePlanReviewJob({
      repositoryFullName: REPOSITORY,
      issueNumber: 1855,
      hostName: "subpc",
      agent: "codex",
      fallbackAgent: "claude",
      requestedByUserId: null,
      now: NOW,
    });

    expect(dispatchJobCreate).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ agent: "codex" }) }),
    );
  });

  it("個別に固定したCodex（fallbackAgentなし）は、立てられなければ拒否する", async () => {
    const result = await enqueuePlanReviewJob({
      repositoryFullName: REPOSITORY,
      issueNumber: 1855,
      hostName: "subpc",
      agent: "codex",
      requestedByUserId: null,
      now: NOW,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.rejection).toBe("agent_not_capable");
    expect(dispatchJobCreate).not.toHaveBeenCalled();
  });

  // #6290。公開リポジトリのレビューをDeepSeekで実行する設定のとき
  it("DeepSeekの回はClaude Codeに固定し、モデルは別欄に載せてclaudeModelを戻し先として残す", async () => {
    dispatchHostFindUnique.mockResolvedValue(
      host({ codexCapable: true, planReviewAgentCapable: true }),
    );
    const resolveDeepSeekModel = vi.fn().mockResolvedValue("deepseek-flash");

    await enqueuePlanReviewJob({
      repositoryFullName: REPOSITORY,
      issueNumber: 1855,
      hostName: "subpc",
      agent: "codex",
      fallbackAgent: "claude",
      claudeModel: "opus",
      codexModel: "gpt-6.2-sol",
      requestedByUserId: null,
      now: NOW,
      resolveDeepSeekModel,
    });

    expect(resolveDeepSeekModel).toHaveBeenCalledWith(REPOSITORY);
    expect(dispatchJobCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          agent: "claude",
          claudeModel: "opus",
          codexModel: null,
          deepSeekModel: "deepseek-flash",
        }),
      }),
    );
  });

  it("DeepSeekを使わない回（非公開・設定オフ）は従来どおり", async () => {
    await enqueuePlanReviewJob({
      repositoryFullName: REPOSITORY,
      issueNumber: 1855,
      hostName: "subpc",
      claudeModel: "sonnet",
      requestedByUserId: null,
      now: NOW,
      resolveDeepSeekModel: async () => null,
    });

    expect(dispatchJobCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ agent: "claude", claudeModel: "sonnet", deepSeekModel: null }),
      }),
    );
  });

  it("計画レビューに対応していないpollerへは積まない", async () => {
    dispatchHostFindUnique.mockResolvedValue(host({ planReviewCapable: null }));

    const result = await enqueuePlanReview();

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.rejection).toBe("plan_review_unsupported");
    expect(dispatchJobCreate).not.toHaveBeenCalled();
  });

  // 対象リポジトリのコードを読むのでcloneが要る
  it("そのホストで実行できないリポジトリには積まない", async () => {
    dispatchHostFindUnique.mockResolvedValue(host({ repositories: "[]" }));

    const result = await enqueuePlanReview();

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.rejection).toBe("repository_not_runnable");
  });

  it("申告が届いていないホストには積まない", async () => {
    dispatchHostFindUnique.mockResolvedValue(null);

    const result = await enqueuePlanReview();

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.rejection).toBe("host_unknown");
  });

  // activeKeyのunique制約が二重投入を止める（計画を出し直したときの重複起動もここで止まる）
  it("未処理の計画レビューがあれば積まない", async () => {
    dispatchJobCreate.mockRejectedValue(new Error("unique"));

    const result = await enqueuePlanReview();

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.rejection).toBe("already_queued");
  });
});

/**
 * リポジトリ全体のコードレビュー（#698）。**人が画面から押したときだけ積まれる。**
 * レビューのたびに新しいIssueを立てるので、`already_queued`で止まるのは同じレビューIssueへの
 * 押し直しだけ。
 */
describe("enqueueCodeReviewJob", () => {
  async function enqueueCodeReview() {
    return enqueueCodeReviewJob({
      repositoryFullName: REPOSITORY,
      issueNumber: 698,
      hostName: "subpc",
      requestedByUserId: null,
      now: NOW,
    });
  }

  it("専用の名前空間のactiveKeyで積む", async () => {
    const result = await enqueueCodeReview();

    expect(result.ok).toBe(true);
    expect(dispatchJobCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          kind: "CODE_REVIEW",
          activeKey: "code_review:guchi-apps/issue-deck#698",
        }),
      }),
    );
  });

  it("公開リポジトリでDeepSeekを使う設定なら、モデルを載せて積む（#6290）", async () => {
    await enqueueCodeReviewJob({
      repositoryFullName: REPOSITORY,
      issueNumber: 698,
      hostName: "subpc",
      requestedByUserId: null,
      now: NOW,
      resolveDeepSeekModel: async () => "deepseek-v4-pro",
    });

    expect(dispatchJobCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ kind: "CODE_REVIEW", deepSeekModel: "deepseek-v4-pro" }),
      }),
    );
  });

  it("コードレビューに対応していないpollerへは積まない", async () => {
    dispatchHostFindUnique.mockResolvedValue(host({ codeReviewCapable: null }));

    const result = await enqueueCodeReview();

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.rejection).toBe("code_review_unsupported");
    expect(dispatchJobCreate).not.toHaveBeenCalled();
  });

  // レビューは対象リポジトリのコードそのものが主題なので、cloneが無ければ読むものが無い
  it("チェックアウトが無いリポジトリには積まない", async () => {
    dispatchHostFindUnique.mockResolvedValue(host({ repositories: "[]" }));

    const result = await enqueueCodeReview();

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.rejection).toBe("repository_not_runnable");
  });

  it("同じレビューIssueへ重ねて積まない", async () => {
    dispatchJobCreate.mockRejectedValue(new Error("unique"));

    const result = await enqueueCodeReview();

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.rejection).toBe("already_queued");
  });
});

describe("claimDispatchJobs の制御ジョブ", () => {
  it.each([undefined, null, false, true])("退避対応 %s を配布時にも確認する", async (stashInputCapable) => {
    dispatchHostFindUnique.mockResolvedValue(host({ stashInputCapable }));
    dispatchJobFindMany.mockResolvedValue([]);
    await claimDispatchJobs({ hostName: "subpc", maxJobs: 0, now: NOW });
    const query = dispatchJobFindMany.mock.calls.map(c => c[0]?.where).find(w => w?.targetHost && typeof w.kind === "object" && w.kind.in.includes("INSTRUCTION"));
    expect(query).toBeDefined();
    expect(query?.stashInput).toBe(stashInputCapable === true ? undefined : false);
  });

  function queuedJob(overrides: Record<string, unknown> = {}) {
    return {
      id: "job-1",
      repositoryFullName: REPOSITORY,
      issueNumber: 1332,
      targetHost: "subpc",
      agent: "claude",
      kind: "LAUNCH",
      status: "QUEUED",
      message: null,
      tmuxSessionName: null,
      createdAt: NOW,
      claimedAt: null,
      startedAt: null,
      finishedAt: null,
      ...overrides,
    };
  }

  beforeEach(() => {
    dispatchJobUpdateMany.mockResolvedValue({ count: 1 });
  });

  // 中断（#1882）は代行実行とは別の申告で配る。**未対応のpollerへ配ると`failed`になるだけ**で、
  // そのときは打ち切りを待つ案内を出す方が正しい
  it("中断に対応していないpollerには中断ジョブを配らない", async () => {
    dispatchHostFindUnique.mockResolvedValue(
      host({ manualStepCapable: true, manualStepAbortCapable: null }),
    );
    dispatchJobCount.mockResolvedValue(0);
    const requestedKinds: string[][] = [];
    dispatchJobFindMany.mockImplementation(async (args: { where?: Record<string, unknown> }) => {
      const kind = args.where?.kind as { in?: string[] } | undefined;
      if (kind?.in) requestedKinds.push(kind.in);
      return [];
    });

    await claimDispatchJobs({ hostName: "subpc", maxJobs: 1, now: NOW });

    const controlKinds = requestedKinds.find((kinds) => kinds.includes("MANUAL_STEP")) ?? [];
    expect(controlKinds).not.toContain("MANUAL_STEP_ABORT");
  });

  it("中断に対応したpollerには中断ジョブも配る", async () => {
    dispatchHostFindUnique.mockResolvedValue(
      host({ manualStepCapable: true, manualStepAbortCapable: true }),
    );
    dispatchJobCount.mockResolvedValue(0);
    const requestedKinds: string[][] = [];
    dispatchJobFindMany.mockImplementation(async (args: { where?: Record<string, unknown> }) => {
      const kind = args.where?.kind as { in?: string[] } | undefined;
      if (kind?.in) requestedKinds.push(kind.in);
      return [];
    });

    await claimDispatchJobs({ hostName: "subpc", maxJobs: 1, now: NOW });

    const controlKinds = requestedKinds.find((kinds) => kinds.includes("MANUAL_STEP")) ?? [];
    expect(controlKinds).toContain("MANUAL_STEP_ABORT");
  });

  it("同時実行数が埋まっていても制御ジョブは払い出す", async () => {
    // 起動ジョブで枠が埋まっている状態
    dispatchJobCount.mockResolvedValue(2);
    dispatchJobFindMany.mockImplementation(async (args: { where?: Record<string, unknown> }) => {
      const kind = args.where?.kind as { in?: string[] } | string | undefined;
      if (typeof kind === "object" && kind?.in) {
        return [queuedJob({ id: "control-1", kind: "KILL" })];
      }
      // 1回目はexpireStaleDispatchJobs、起動ジョブの候補は空
      return [];
    });

    const claimed = await claimDispatchJobs({ hostName: "subpc", maxJobs: 1, now: NOW });
    expect(claimed.map((job) => job.id)).toEqual(["control-1"]);
  });

  // セッションが上限（#1361）に達したpollerは`maxJobs: 0`で取りに来る。
  // **そういうときこそ停止・終了は届かないと困る**（届かないと5分で失効する）
  it("起動ジョブが要らない（maxJobs: 0）と言われても制御ジョブは渡す", async () => {
    dispatchJobFindMany.mockImplementation(async (args: { where?: Record<string, unknown> }) => {
      const kind = args.where?.kind as { in?: string[] } | string | undefined;
      if (typeof kind === "object" && kind?.in) {
        return [queuedJob({ id: "control-1", kind: "INTERRUPT" })];
      }
      return [];
    });

    const claimed = await claimDispatchJobs({ hostName: "subpc", maxJobs: 0, now: NOW });
    expect(claimed.map((job) => job.id)).toEqual(["control-1"]);
    // 起動ジョブの候補は引きに行かない
    const launchQueries = dispatchJobFindMany.mock.calls
      .map((call) => (call[0]?.where ?? {}) as Record<string, unknown>)
      .filter((where) => where.kind === "LAUNCH");
    expect(launchQueries).toEqual([]);
  });

  // 軽い巡回（#2413）は`maxJobs: 0`で枠外のジョブだけを取りに来る。**代行実行がそこに
  // 含まれていることが、この巡回が速さを稼げる根拠そのもの**（手作業アシスタントは1手順ごとに
  // ジョブを積み直すため、ここが渡らないと待ちが手順の数だけ積み上がる）
  it("起動ジョブが要らない（maxJobs: 0）と言われても代行実行は渡す", async () => {
    dispatchHostFindUnique.mockResolvedValue(host({ manualStepCapable: true }));
    dispatchJobFindMany.mockImplementation(async (args: { where?: Record<string, unknown> }) => {
      const kind = args.where?.kind as { in?: string[] } | string | undefined;
      if (typeof kind === "object" && kind?.in?.includes("MANUAL_STEP")) {
        return [queuedJob({ id: "manual-1", kind: "MANUAL_STEP" })];
      }
      return [];
    });

    const claimed = await claimDispatchJobs({ hostName: "subpc", maxJobs: 0, now: NOW });
    expect(claimed.map((job) => job.id)).toEqual(["manual-1"]);
  });

  /** claimが引きに行った種別の一覧（失効を掃く問い合わせは`targetHost`が無いので除く） */
  function claimedKinds(): unknown[] {
    return dispatchJobFindMany.mock.calls
      .map((call) => (call[0]?.where ?? {}) as Record<string, unknown>)
      .filter((where) => where.targetHost !== undefined)
      .map((where) => where.kind);
  }

  it("何も申告していないホストには制御ジョブを配らない", async () => {
    dispatchHostFindUnique.mockResolvedValue(
      host({ sessionControlCapable: null, instructionCapable: null }),
    );
    dispatchJobFindMany.mockResolvedValue([]);

    await claimDispatchJobs({ hostName: "subpc", maxJobs: 1, now: NOW });

    const kinds = claimedKinds();
    expect(kinds.length).toBeGreaterThan(0);
    // 引きに行くのはセッションを立てる種別だけで、制御ジョブは無い
    for (const kind of kinds) {
      const list =
        typeof kind === "object" && kind !== null && "in" in kind
          ? (kind as { in: string[] }).in
          : [kind];
      expect(list).not.toContain("INTERRUPT");
      expect(list).not.toContain("KILL");
      expect(list).not.toContain("INSTRUCTION");
    }
  });

  // #1012。停止・終了は固定の`C-c`だけを送るのに対し、追加指示は内容のある文字列を送る。
  // 実装が入っていないpollerへ配ると未知の種別として`failed`になり、指示が必ず失われる
  it("申告は種別ごとに独立している", async () => {
    dispatchJobFindMany.mockResolvedValue([]);

    dispatchHostFindUnique.mockResolvedValue(host({ instructionCapable: null }));
    await claimDispatchJobs({ hostName: "subpc", maxJobs: 1, now: NOW });
    expect(claimedKinds()).toContainEqual({ in: ["INTERRUPT", "KILL"] });

    dispatchJobFindMany.mockClear();
    dispatchHostFindUnique.mockResolvedValue(host({ sessionControlCapable: null }));
    await claimDispatchJobs({ hostName: "subpc", maxJobs: 1, now: NOW });
    expect(claimedKinds()).toContainEqual({ in: ["INSTRUCTION"] });

    dispatchJobFindMany.mockClear();
    dispatchHostFindUnique.mockResolvedValue(host());
    await claimDispatchJobs({ hostName: "subpc", maxJobs: 1, now: NOW });
    expect(claimedKinds()).toContainEqual({ in: ["INTERRUPT", "KILL", "INSTRUCTION"] });
  });

  // #2496。**落とす前に入口を閉じないと、押してから届くまでの数十秒に新しいセッションが立ち、
  // pollerの「0本か」の確かめ直しに引っかかって再起動そのものが失敗する**
  it("再起動が積まれている間は起動ジョブを配らない", async () => {
    dispatchHostFindUnique.mockResolvedValue(host({ rebootCapable: true }));
    dispatchJobCount.mockImplementation(async (args: { where?: Record<string, unknown> }) =>
      args.where?.kind === "REBOOT" ? 1 : 0,
    );
    dispatchJobFindMany.mockResolvedValue([]);

    await claimDispatchJobs({ hostName: "subpc", maxJobs: 1, now: NOW });

    // 制御ジョブ（再起動を含む枠外の種別）は引きに行くが、起動ジョブの候補は引かない
    const kinds = claimedKinds();
    expect(kinds).toContainEqual(expect.objectContaining({ in: expect.arrayContaining(["REBOOT"]) }));
    expect(kinds).not.toContainEqual({
      in: ["LAUNCH", "PLAN_REVIEW", "CODE_REVIEW"],
    });
  });

  // #3211。積む側（`enqueueCodexPairingJob`）と実行する側（pollerの`run_codex_pairing_job`）は
  // 揃っていたのに、**払い出しの分岐にだけ`CODEX_PAIRING`が無く**、押したジョブが`QUEUED`の
  // まま5分で`TIMEOUT`になっていた（押した人からは「押しても繋がらない」としか見えない）
  it("Codexのペアリングに対応したpollerにはペアリングジョブを配る", async () => {
    dispatchHostFindUnique.mockResolvedValue(host({ codexRemoteControlCapable: true }));
    dispatchJobCount.mockResolvedValue(0);
    dispatchJobFindMany.mockImplementation(async (args: { where?: Record<string, unknown> }) => {
      const kind = args.where?.kind as { in?: string[] } | string | undefined;
      if (typeof kind === "object" && kind?.in?.includes("CODEX_PAIRING")) {
        return [queuedJob({ id: "pairing-1", kind: "CODEX_PAIRING" })];
      }
      return [];
    });

    // 軽い巡回（`maxJobs: 0`）でも届く。枠を消費しない枠外のジョブだから
    const claimed = await claimDispatchJobs({ hostName: "subpc", maxJobs: 0, now: NOW });
    expect(claimed.map((job) => job.id)).toEqual(["pairing-1"]);
  });

  it("Codexのペアリングを申告していないpollerには配らない", async () => {
    dispatchHostFindUnique.mockResolvedValue(host({ codexRemoteControlCapable: null }));
    dispatchJobCount.mockResolvedValue(0);
    dispatchJobFindMany.mockResolvedValue([]);

    await claimDispatchJobs({ hostName: "subpc", maxJobs: 1, now: NOW });

    for (const kind of claimedKinds()) {
      const list =
        typeof kind === "object" && kind !== null && "in" in kind
          ? (kind as { in: string[] }).in
          : [kind];
      expect(list).not.toContain("CODEX_PAIRING");
    }
  });

  // 枠外の種別を足したときに払い出しの分岐だけ書き漏れる（#3211）のを防ぐ。
  // **表（`OUT_OF_BAND_JOB_KIND_CAPABILITY`）に載っている種別は、対応する申告がtrueなら必ず
  // 引きに行く**ことを、種別ごとではなく一覧で確かめる
  it("枠外の種別は、対応する申告がtrueなら全て払い出しの対象になる", async () => {
    for (const [kind, capability] of Object.entries(OUT_OF_BAND_JOB_KIND_CAPABILITY)) {
      dispatchJobFindMany.mockClear();
      dispatchHostFindUnique.mockResolvedValue(host({ [capability]: true }));
      dispatchJobCount.mockResolvedValue(0);
      dispatchJobFindMany.mockResolvedValue([]);

      await claimDispatchJobs({ hostName: "subpc", maxJobs: 1, now: NOW });

      const requested = claimedKinds().flatMap((value) =>
        typeof value === "object" && value !== null && "in" in value
          ? (value as { in: string[] }).in
          : [],
      );
      expect(requested).toContain(kind);
    }
  });

  it("再起動が積まれていなければ従来どおり起動ジョブを配る", async () => {
    dispatchHostFindUnique.mockResolvedValue(host({ rebootCapable: true }));
    dispatchJobCount.mockResolvedValue(0);
    dispatchJobFindMany.mockResolvedValue([]);

    await claimDispatchJobs({ hostName: "subpc", maxJobs: 1, now: NOW });

    expect(claimedKinds()).toContainEqual({
      in: ["LAUNCH", "PLAN_REVIEW", "CODE_REVIEW"],
    });
  });

  // **申告していないpollerへ配ると未知の種別として`failed`になり、押した再起動が失われる**
  it("再起動に対応していないpollerには再起動ジョブを配らない", async () => {
    dispatchHostFindUnique.mockResolvedValue(host({ rebootCapable: null }));
    dispatchJobCount.mockResolvedValue(0);
    dispatchJobFindMany.mockResolvedValue([]);

    await claimDispatchJobs({ hostName: "subpc", maxJobs: 1, now: NOW });

    for (const kind of claimedKinds()) {
      const list =
        typeof kind === "object" && kind !== null && "in" in kind
          ? (kind as { in: string[] }).in
          : [kind];
      expect(list).not.toContain("REBOOT");
    }
  });

  // 枠を消費させると、停止を1回押しただけで次の起動が詰まる
  // 数えるのはセッションを立てるジョブ（起動・計画レビューなど）だけで、制御ジョブは枠を消費しない
  it("枠の計算に数えるのはセッションを立てるジョブだけ", async () => {
    dispatchJobFindMany.mockResolvedValue([]);
    await claimDispatchJobs({ hostName: "subpc", maxJobs: 1, now: NOW });

    expect(dispatchJobCount).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          kind: { in: ["LAUNCH", "PLAN_REVIEW", "CODE_REVIEW", "MANUAL_STEP_SESSION", "REVIEW_FIX"] },
        }),
      }),
    );
  });

  // **申告したホストにだけ配る。** 古いpollerは未知の種別として失敗で返すため、
  // 配ると押した起動が必ず失われる。横断質問（#1454）は撤去したので、申告があっても配らない（#5051）
  it("セッションを立てる種別は申告したホストにだけ払い出す", async () => {
    dispatchJobFindMany.mockResolvedValue([]);
    await claimDispatchJobs({ hostName: "subpc", maxJobs: 1, now: NOW });
    expect(dispatchJobFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          status: "QUEUED",
          kind: { in: ["LAUNCH", "PLAN_REVIEW", "CODE_REVIEW"] },
        }),
      }),
    );

    vi.clearAllMocks();
    dispatchJobFindMany.mockResolvedValue([]);
    dispatchJobCount.mockResolvedValue(0);
    appSettingFindUnique.mockResolvedValue({ id: 1, dispatchConcurrency: 2 });
    // 計画レビューもコードレビューも申告していない古いpoller
    // （#1855・#698で同じ向きの申告が増えた）
    dispatchHostFindUnique.mockResolvedValue(
      host({ planReviewCapable: null, codeReviewCapable: null }),
    );
    await claimDispatchJobs({ hostName: "subpc", maxJobs: 1, now: NOW });
    expect(dispatchJobFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ status: "QUEUED", kind: { in: ["LAUNCH"] } }),
      }),
    );
  });

  // 計画レビューの空き本数を送ってきたpoller（#3772）。実装セッションが満杯（`maxJobs: 0`）でも
  // 計画レビューだけは別枠で配る。12/12の間に計画レビューが5時間超`QUEUED`のまま残っていた
  describe("計画レビューの別枠（#3772）", () => {
    function setupPlanReviewQueue() {
      dispatchHostFindUnique.mockResolvedValue(host());
      dispatchJobCount.mockResolvedValue(0);
      dispatchHostFindMany.mockResolvedValue([]);
      dispatchJobFindMany.mockImplementation(async (args: { where?: Record<string, unknown> }) =>
        args.where?.kind === "PLAN_REVIEW" && args.where?.targetHost === "subpc"
          ? [queuedJob({ id: "review-1", kind: "PLAN_REVIEW" })]
          : [],
      );
    }

    it("maxJobs: 0 でも空き本数の範囲で計画レビューを配る", async () => {
      setupPlanReviewQueue();
      const claimed = await claimDispatchJobs({
        hostName: "subpc",
        maxJobs: 0,
        planReviewMaxJobs: 2,
        now: NOW,
      });
      expect(claimed.map((job) => job.id)).toEqual(["review-1"]);
      expect(dispatchJobFindMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { targetHost: "subpc", status: "QUEUED", kind: "PLAN_REVIEW" },
          take: 2,
        }),
      );
    });

    it("空き本数を送ってきたpollerには、起動枠へ計画レビューを混ぜない", async () => {
      setupPlanReviewQueue();
      await claimDispatchJobs({ hostName: "subpc", maxJobs: 1, planReviewMaxJobs: 0, now: NOW });
      expect(claimedKinds()).toContainEqual({ in: ["LAUNCH", "CODE_REVIEW"] });
      expect(claimedKinds()).not.toContain("PLAN_REVIEW");
    });

    it("空き本数が0なら計画レビューは配らない（QUEUEDのまま次の巡を待つ）", async () => {
      setupPlanReviewQueue();
      const claimed = await claimDispatchJobs({
        hostName: "subpc",
        maxJobs: 0,
        planReviewMaxJobs: 0,
        now: NOW,
      });
      expect(claimed).toEqual([]);
      expect(claimedKinds()).not.toContain("PLAN_REVIEW");
    });

    it("再起動が積まれている間は計画レビューも配らない（#2496）", async () => {
      setupPlanReviewQueue();
      dispatchHostFindUnique.mockResolvedValue(host({ rebootCapable: true }));
      dispatchJobCount.mockImplementation(async (args: { where?: Record<string, unknown> }) =>
        args.where?.kind === "REBOOT" ? 1 : 0,
      );
      const claimed = await claimDispatchJobs({
        hostName: "subpc",
        maxJobs: 0,
        planReviewMaxJobs: 2,
        now: NOW,
      });
      expect(claimed).toEqual([]);
    });

    // 宛先で動き出さない計画レビューを、空いている別のホストが引き取る（#5722）。計画を出した
    // セッションのホストが逼迫して見送っている間、レビューが動かず承認も進まない詰まりを解く
    describe("別のホスト宛ての計画レビューを引き取る（#5722）", () => {
      const OLD = new Date(NOW.getTime() - 3 * 60 * 1000);
      function setupStranded(params: {
        targetHost: Record<string, unknown> | null;
        createdAt?: Date;
        agent?: string;
      }) {
        dispatchHostFindUnique.mockResolvedValue(host({ name: "macmini" }));
        dispatchJobCount.mockResolvedValue(0);
        dispatchHostFindMany.mockResolvedValue(
          params.targetHost ? [host({ name: "subpc", ...params.targetHost })] : [],
        );
        dispatchJobFindMany.mockImplementation(async (args: { where?: Record<string, unknown> }) => {
          if (args.where?.kind !== "PLAN_REVIEW") return [];
          if (args.where?.targetHost === "macmini") return [];
          return [
            queuedJob({
              id: "stranded-1",
              kind: "PLAN_REVIEW",
              targetHost: "subpc",
              agent: params.agent ?? "claude",
              createdAt: params.createdAt ?? NOW,
            }),
          ];
        });
      }
      const claim = () =>
        claimDispatchJobs({ hostName: "macmini", maxJobs: 0, planReviewMaxJobs: 2, now: NOW });

      it("宛先が起動を見送っていれば、待たずに引き取る（targetHostは変えずclaimedByHostだけ）", async () => {
        setupStranded({
          targetHost: {
            launchHoldReason: "CPU",
            launchHoldPercent: 100,
            launchHoldThresholdPercent: 90,
          },
        });
        const claimed = await claim();
        expect(claimed.map((job) => [job.id, job.targetHost, job.claimedByHost])).toEqual([
          ["stranded-1", "subpc", "macmini"],
        ]);
        expect(dispatchJobUpdateMany).toHaveBeenCalledWith({
          where: { id: "stranded-1", status: "QUEUED" },
          data: { status: "CLAIMED", claimedByHost: "macmini", claimedAt: NOW },
        });
      });

      it("宛先が応答していなければ引き取る", async () => {
        setupStranded({ targetHost: { lastSeenAt: new Date(NOW.getTime() - 10 * 60 * 1000) } });
        expect((await claim()).map((job) => job.id)).toEqual(["stranded-1"]);
      });

      it("宛先が元気なら、積んでから2分経つまでは引き取らない", async () => {
        setupStranded({ targetHost: {} });
        expect(await claim()).toEqual([]);
      });

      it("見送りが申告されていなくても、2分以上取られていなければ引き取る", async () => {
        setupStranded({ targetHost: {}, createdAt: OLD });
        expect((await claim()).map((job) => job.id)).toEqual(["stranded-1"]);
      });

      it("自分がそのエージェントを起こせなければ引き取らない（別のCLIへ切り替えない）", async () => {
        setupStranded({ targetHost: {}, createdAt: OLD, agent: "codex" });
        expect(await claim()).toEqual([]);
      });

      it("空き本数を送らない古いpollerには配らない", async () => {
        setupStranded({ targetHost: {}, createdAt: OLD });
        const claimed = await claimDispatchJobs({ hostName: "macmini", maxJobs: 0, now: NOW });
        expect(claimed).toEqual([]);
      });
    });

    it("計画レビューに対応していないpollerには、空き本数があっても配らない", async () => {
      setupPlanReviewQueue();
      dispatchHostFindUnique.mockResolvedValue(host({ planReviewCapable: null }));
      const claimed = await claimDispatchJobs({
        hostName: "subpc",
        maxJobs: 0,
        planReviewMaxJobs: 2,
        now: NOW,
      });
      expect(claimed).toEqual([]);
    });
  });

  // 手作業セッション（#2771）も、申告したホストにだけ配る（古いpollerは
  // 未知の種別として`failed`で返し、押した起動が失われる）
  it("手作業セッションは申告したホストにだけ払い出す", async () => {
    dispatchJobFindMany.mockResolvedValue([]);
    dispatchHostFindUnique.mockResolvedValue(host({ manualStepSessionCapable: true }));
    await claimDispatchJobs({ hostName: "subpc", maxJobs: 1, now: NOW });
    expect(dispatchJobFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          status: "QUEUED",
          kind: {
            in: ["LAUNCH", "PLAN_REVIEW", "CODE_REVIEW", "MANUAL_STEP_SESSION"],
          },
        }),
      }),
    );
  });

  // #1541。**画面（summarizeDispatchQueue）と同じ並びで引く。** ずれると、画面に見えている
  // 順番と実際に走る順番が食い違う。制御ジョブは枠外で先に配られるので、順番の概念が無い
  it("起動ジョブは先頭へ上げた順→積んだ順で引き、制御ジョブは積んだ順のまま", async () => {
    dispatchJobFindMany.mockResolvedValue([]);
    await claimDispatchJobs({ hostName: "subpc", maxJobs: 1, now: NOW });

    const orderByFor = (kinds: string[]) =>
      dispatchJobFindMany.mock.calls
        .map((call) => call[0] as { where?: Record<string, unknown>; orderBy?: unknown })
        .find(
          (args) =>
            JSON.stringify((args.where?.kind as { in?: string[] })?.in ?? []) ===
            JSON.stringify(kinds),
        )?.orderBy;

    expect(orderByFor(["LAUNCH", "PLAN_REVIEW", "CODE_REVIEW"])).toEqual([
      { queuePriority: "desc" },
      { createdAt: "asc" },
    ]);
    expect(orderByFor(["INTERRUPT", "KILL", "INSTRUCTION"])).toEqual({ createdAt: "asc" });
  });
});

/**
 * #1332。**待たせるほど危険になる操作**なので、届かなかった制御ジョブは短い時間で落とす
 * （何時間も後に届いた`C-c`は、そのとき走っている別の作業を止める）。
 */
describe("expireStaleDispatchJobs の制御ジョブ", () => {
  it("取りに来られないままのQUEUEDをTIMEOUTにする", async () => {
    dispatchJobFindMany.mockResolvedValue([
      { id: "control-1", status: "QUEUED", kind: "INTERRUPT" },
    ]);
    dispatchJobUpdateMany.mockResolvedValue({ count: 1 });
    dispatchSessionFindFirst.mockResolvedValue(null);

    await enqueue();

    expect(dispatchJobUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "control-1", status: "QUEUED" },
        data: expect.objectContaining({ status: "TIMEOUT", activeKey: null }),
      }),
    );
  });
});

/**
 * #1620。pollerは`succeeded`の報告に失敗しても再送を諦めるため、tmuxセッションは立っているのに
 * ジョブが`RUNNING`のまま残ることがある。そのままタイムアウトさせると、同じIssueが実行キューの
 * 「実行中」（セッション一覧）と「直近の失敗」に同時に出る。
 */
describe("expireStaleDispatchJobs の起動ジョブ救済", () => {
  function staleLaunchJob(overrides: Record<string, unknown> = {}) {
    return {
      id: "job-1",
      status: "RUNNING",
      kind: "LAUNCH",
      targetHost: "subpc",
      agent: "claude",
      repositoryFullName: REPOSITORY,
      issueNumber: 1311,
      tmuxSessionName: null,
      ...overrides,
    };
  }

  beforeEach(() => {
    dispatchJobUpdateMany.mockResolvedValue({ count: 1 });
    dispatchSessionFindMany.mockResolvedValue([]);
  });

  it("セッションが動いていればSUCCEEDEDとして畳み、セッション名を補う", async () => {
    dispatchJobFindMany.mockResolvedValue([staleLaunchJob()]);
    dispatchSessionFindMany.mockResolvedValue([
      {
        host: "subpc",
        repositoryFullName: REPOSITORY,
        issueNumber: 1311,
        tmuxSessionName: "issue-deck-issue-1311",
      },
    ]);

    await expireStaleDispatchJobs(NOW);

    expect(dispatchJobUpdateMany).toHaveBeenCalledWith({
      where: { id: "job-1", status: "RUNNING" },
      data: expect.objectContaining({
        status: "SUCCEEDED",
        activeKey: null,
        finishedAt: NOW,
        tmuxSessionName: "issue-deck-issue-1311",
      }),
    });
  });

  // claim直後に報告が届かなかった場合も同じ（`running`と`succeeded`の両方を落とすと起きる）
  it("CLAIMEDのままでもセッションが動いていれば救済する", async () => {
    dispatchJobFindMany.mockResolvedValue([staleLaunchJob({ status: "CLAIMED" })]);
    dispatchSessionFindMany.mockResolvedValue([
      {
        host: "subpc",
        repositoryFullName: REPOSITORY,
        issueNumber: 1311,
        tmuxSessionName: "issue-deck-issue-1311",
      },
    ]);

    await expireStaleDispatchJobs(NOW);

    expect(dispatchJobUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: "SUCCEEDED" }) }),
    );
  });

  it("読んだ後に生存報告が届いたジョブは落とさないよう、生存時刻を条件にする", async () => {
    const heartbeatAt = new Date(NOW.getTime() - 60 * 60 * 1000);
    dispatchJobFindMany.mockResolvedValue([staleLaunchJob({ heartbeatAt })]);

    await expireStaleDispatchJobs(NOW);

    expect(dispatchJobUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "job-1", status: "RUNNING", heartbeatAt } }),
    );
  });

  it("セッションが無ければ従来どおりTIMEOUTにする", async () => {
    dispatchJobFindMany.mockResolvedValue([staleLaunchJob()]);

    await expireStaleDispatchJobs(NOW);

    expect(dispatchJobUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: "TIMEOUT" }) }),
    );
  });

  /**
   * #1855。計画レビューのセッションは`-issue-`の規約から外れているためpollerが報告せず、
   * `DispatchSession`の行にならない。ここで救済の対象にすると、代わりに**同じIssueの
   * 実装セッション**（計画の承認待ちで生きている）に一致し、届かなかったレビューを
   * 「起動できていた」ことにしてしまう。
   */
  it("計画レビューは、同じIssueの実装セッションで救済しない", async () => {
    dispatchJobFindMany.mockResolvedValue([staleLaunchJob({ kind: "PLAN_REVIEW" })]);
    dispatchSessionFindMany.mockResolvedValue([
      {
        host: "subpc",
        repositoryFullName: REPOSITORY,
        issueNumber: 1311,
        tmuxSessionName: "issue-deck-issue-1311",
      },
    ]);

    await expireStaleDispatchJobs(NOW);

    expect(dispatchJobUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: "TIMEOUT" }) }),
    );
  });

  /**
   * #2443。コードレビュー（#698）のセッション名も`<repo>-code-review-<番号>`と`-issue-`の規約から
   * 外してあるため、計画レビューとまったく同じ理由で救済の対象にできない。
   */
  it("コードレビューは、同じIssueの実装セッションで救済しない", async () => {
    dispatchJobFindMany.mockResolvedValue([staleLaunchJob({ kind: "CODE_REVIEW" })]);
    dispatchSessionFindMany.mockResolvedValue([
      {
        host: "subpc",
        repositoryFullName: REPOSITORY,
        issueNumber: 1311,
        tmuxSessionName: "issue-deck-issue-1311",
      },
    ]);

    await expireStaleDispatchJobs(NOW);

    expect(dispatchJobUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: "TIMEOUT" }) }),
    );
  });

  // 手作業セッション（#2771）は`expected_session_name`で立つため、実装セッションと同じ規約で報告される
  it("手作業セッションは、報告されたセッションで救済する", async () => {
    dispatchJobFindMany.mockResolvedValue([staleLaunchJob({ kind: "MANUAL_STEP_SESSION" })]);
    dispatchSessionFindMany.mockResolvedValue([
      {
        host: "subpc",
        repositoryFullName: REPOSITORY,
        issueNumber: 1311,
        tmuxSessionName: "issue-deck-issue-1311",
      },
    ]);

    await expireStaleDispatchJobs(NOW);

    expect(dispatchJobUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: "SUCCEEDED" }) }),
    );
  });

  // pollerごと落ちていれば`ALIVE`の行はそのまま古びて残る。古い報告で成功と決めない
  it("探すのは報告が新しいALIVEのセッションだけ", async () => {
    dispatchJobFindMany.mockResolvedValue([staleLaunchJob()]);

    await expireStaleDispatchJobs(NOW);

    expect(dispatchSessionFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          state: "ALIVE",
          lastReportedAt: { gte: new Date(NOW.getTime() - 5 * 60 * 1000) },
          OR: [{ host: "subpc", repositoryFullName: REPOSITORY, issueNumber: 1311 }],
        }),
      }),
    );
  });

  // 制御ジョブはtmuxを1回叩いて終わる。セッションが動いていることは届いた証拠にならない
  it("制御ジョブは救済しない", async () => {
    dispatchJobFindMany.mockResolvedValue([
      staleLaunchJob({ id: "control-1", status: "QUEUED", kind: "INTERRUPT" }),
    ]);
    dispatchSessionFindMany.mockResolvedValue([
      {
        host: "subpc",
        repositoryFullName: REPOSITORY,
        issueNumber: 1311,
        tmuxSessionName: "issue-deck-issue-1311",
      },
    ]);

    await expireStaleDispatchJobs(NOW);

    expect(dispatchSessionFindMany).not.toHaveBeenCalled();
    expect(dispatchJobUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: "TIMEOUT" }) }),
    );
  });
});

/**
 * #1479。終了したジョブは24時間表示され続けるため、対処が済んだ失敗を畳めないと新しい失敗が
 * 古いものに埋もれる。**行は消さず`dismissedAt`を入れるだけ**で、失敗理由は後から追える。
 */
describe("dismissDispatchJob", () => {
  function failedJob(overrides: Record<string, unknown> = {}) {
    return {
      id: "job-1",
      repositoryFullName: REPOSITORY,
      issueNumber: 1311,
      targetHost: "subpc",
      agent: "claude",
      kind: "LAUNCH",
      status: "FAILED",
      message: "tmuxの起動に失敗しました。",
      instruction: null,
      recovery: false,
      command: null,
      manualStepLine: null,
      manualStepRunTarget: "subpc",
      targetJobId: null,
      previewAction: null,
      exitCode: null,
      commandOutput: null,
      codexPairingCode: null,
      codexPairingExpiresAt: null,
      tmuxSessionName: null,
      createdAt: NOW,
      claimedAt: null,
      startedAt: null,
      finishedAt: NOW,
      dismissedAt: null,
      ...overrides,
    };
  }

  it("終了したジョブにはdismissedAtを入れる", async () => {
    dispatchJobFindUnique
      .mockResolvedValueOnce(failedJob())
      .mockResolvedValueOnce(failedJob({ dismissedAt: NOW }));
    dispatchJobUpdateMany.mockResolvedValue({ count: 1 });

    const result = await dismissDispatchJob({ jobId: "job-1", now: NOW });

    expect(result.ok).toBe(true);
    expect(dispatchJobUpdateMany).toHaveBeenCalledWith({
      where: { id: "job-1", dismissedAt: null },
      data: { dismissedAt: NOW },
    });
  });

  it("既に消してあれば書き込まずに成功を返す（連打で失敗させない）", async () => {
    dispatchJobFindUnique.mockResolvedValue(failedJob({ dismissedAt: NOW }));

    const result = await dismissDispatchJob({ jobId: "job-1", now: NOW });

    expect(result.ok).toBe(true);
    expect(dispatchJobUpdateMany).not.toHaveBeenCalled();
  });

  // 走っているものを表示だけ消せると、動いている実体が画面のどこにも出ないまま残る
  it.each(["QUEUED", "CLAIMED", "RUNNING"])("未完了（%s）は消せない", async (status) => {
    dispatchJobFindUnique.mockResolvedValue(failedJob({ status, finishedAt: null }));

    const result = await dismissDispatchJob({ jobId: "job-1", now: NOW });

    expect(result).toMatchObject({ ok: false, reason: "not_dismissable" });
    expect(dispatchJobUpdateMany).not.toHaveBeenCalled();
  });

  it("存在しないIDはnot_found", async () => {
    dispatchJobFindUnique.mockResolvedValue(null);

    const result = await dismissDispatchJob({ jobId: "missing", now: NOW });

    expect(result).toEqual({ ok: false, reason: "not_found" });
  });
});

/**
 * 先頭へ上げる（#1541）。夜にまとめて積んだあと「これを次に流したい」が出てくるが、
 * キューは`createdAt`の昇順で固定されていて、取り消して積み直すと最後尾へ回るだけだった。
 */
describe("reassignDispatchJob", () => {
  function queuedLaunch(overrides: Record<string, unknown> = {}) {
    return {
      id: "job-1",
      repositoryFullName: REPOSITORY,
      issueNumber: 5589,
      targetHost: "macmini",
      agent: "claude",
      kind: "LAUNCH",
      status: "QUEUED",
      handoffFrom: null,
      queuePriority: 2,
      createdAt: NOW,
      ...overrides,
    };
  }

  it("順番待ちの起動ジョブの割り当て先を移し先ホストへ書き換える", async () => {
    dispatchJobFindUnique
      .mockResolvedValueOnce(queuedLaunch())
      .mockResolvedValueOnce(queuedLaunch({ targetHost: "deskmini", queuePriority: 0 }));
    dispatchJobUpdateMany.mockResolvedValue({ count: 1 });

    const result = await reassignDispatchJob({ jobId: "job-1", userId: "user-1", toHostName: "deskmini", now: NOW });

    expect(result.ok).toBe(true);
    expect(dispatchJobUpdateMany).toHaveBeenCalledWith({
      where: { id: "job-1", status: "QUEUED", targetHost: "macmini" },
      data: { targetHost: "deskmini", queuePriority: 0 },
    });
  });

  it("利用者のinstallationに属さないリポジトリのジョブは移せず、更新もしない", async () => {
    dispatchJobFindUnique.mockResolvedValue(queuedLaunch());
    repositoryFindFirst.mockResolvedValue(null);

    const result = await reassignDispatchJob({ jobId: "job-1", userId: "other", toHostName: "deskmini", now: NOW });

    expect(result).toMatchObject({ ok: false, reason: "not_found" });
    expect(repositoryFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          fullName: REPOSITORY,
          installation: { userInstallations: { some: { userId: "other" } } },
        },
      }),
    );
    expect(dispatchJobUpdateMany).not.toHaveBeenCalled();
  });

  it("起動以外の種別は移せない", async () => {
    dispatchJobFindUnique.mockResolvedValue(queuedLaunch({ kind: "CODE_REVIEW" }));

    const result = await reassignDispatchJob({ jobId: "job-1", userId: "user-1", toHostName: "deskmini", now: NOW });

    expect(result).toMatchObject({ ok: false, reason: "not_reassignable" });
    expect(dispatchJobUpdateMany).not.toHaveBeenCalled();
  });

  it("引き継ぎ起動（handoffFromあり）は移せない", async () => {
    dispatchJobFindUnique.mockResolvedValue(queuedLaunch({ handoffFrom: "codex" }));

    const result = await reassignDispatchJob({ jobId: "job-1", userId: "user-1", toHostName: "deskmini", now: NOW });

    expect(result).toMatchObject({ ok: false, reason: "not_reassignable" });
    expect(dispatchJobUpdateMany).not.toHaveBeenCalled();
  });

  it("順番待ち以外は移せない", async () => {
    dispatchJobFindUnique.mockResolvedValue(queuedLaunch({ status: "RUNNING" }));

    const result = await reassignDispatchJob({ jobId: "job-1", userId: "user-1", toHostName: "deskmini", now: NOW });

    expect(result).toMatchObject({ ok: false, reason: "not_reassignable" });
  });

  it("同じホストへは移せない", async () => {
    dispatchJobFindUnique.mockResolvedValue(queuedLaunch());

    const result = await reassignDispatchJob({ jobId: "job-1", userId: "user-1", toHostName: "macmini", now: NOW });

    expect(result).toMatchObject({ ok: false, reason: "not_reassignable" });
  });

  it("移し先がオフライン・未知ならtarget_rejectedで書き換えない", async () => {
    dispatchJobFindUnique.mockResolvedValue(queuedLaunch());
    dispatchHostFindUnique.mockResolvedValue(null);

    const result = await reassignDispatchJob({ jobId: "job-1", userId: "user-1", toHostName: "deskmini", now: NOW });

    expect(result).toMatchObject({ ok: false, reason: "target_rejected" });
    expect(dispatchJobUpdateMany).not.toHaveBeenCalled();
  });

  it("払い出しや取り消しと競合して更新できなければ失敗を返す", async () => {
    dispatchJobFindUnique.mockResolvedValue(queuedLaunch());
    dispatchJobUpdateMany.mockResolvedValue({ count: 0 });

    const result = await reassignDispatchJob({ jobId: "job-1", userId: "user-1", toHostName: "deskmini", now: NOW });

    expect(result).toMatchObject({ ok: false, reason: "not_reassignable" });
  });
});

describe("prioritizeDispatchJob", () => {
  function queuedJob(overrides: Record<string, unknown> = {}) {
    return {
      id: "job-1",
      repositoryFullName: REPOSITORY,
      issueNumber: 1311,
      targetHost: "subpc",
      agent: "claude",
      kind: "LAUNCH",
      status: "QUEUED",
      message: null,
      instruction: null,
      recovery: false,
      command: null,
      manualStepLine: null,
      manualStepRunTarget: "subpc",
      targetJobId: null,
      previewAction: null,
      exitCode: null,
      commandOutput: null,
      codexPairingCode: null,
      codexPairingExpiresAt: null,
      tmuxSessionName: null,
      queuePriority: 0,
      createdAt: NOW,
      claimedAt: null,
      startedAt: null,
      finishedAt: null,
      dismissedAt: null,
      ...overrides,
    };
  }

  it("同じホストの順番待ちの最大値+1を入れる", async () => {
    dispatchJobFindUnique
      .mockResolvedValueOnce(queuedJob())
      .mockResolvedValueOnce(queuedJob({ queuePriority: 4 }));
    dispatchJobFindFirst.mockResolvedValue({ queuePriority: 3 });
    dispatchJobUpdateMany.mockResolvedValue({ count: 1 });

    const result = await prioritizeDispatchJob({ jobId: "job-1" });

    expect(result.ok).toBe(true);
    expect(dispatchJobUpdateMany).toHaveBeenCalledWith({
      where: { id: "job-1", status: "QUEUED" },
      data: { queuePriority: 4 },
    });
    // 他ホストの値に引きずられないよう、絞り込みはtargetHostを含む
    expect(dispatchJobFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ targetHost: "subpc", status: "QUEUED" }),
      }),
    );
  });

  it("先頭へ上げるのが初めてなら1になる", async () => {
    dispatchJobFindUnique
      .mockResolvedValueOnce(queuedJob())
      .mockResolvedValueOnce(queuedJob({ queuePriority: 1 }));
    dispatchJobFindFirst.mockResolvedValue({ queuePriority: 0 });
    dispatchJobUpdateMany.mockResolvedValue({ count: 1 });

    await prioritizeDispatchJob({ jobId: "job-1" });

    expect(dispatchJobUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { queuePriority: 1 } }),
    );
  });

  // 走り始めたジョブの並びを書き換えても意味が無い
  it.each(["CLAIMED", "RUNNING", "SUCCEEDED", "FAILED"])(
    "順番待ち以外（%s）は上げられない",
    async (status) => {
      dispatchJobFindUnique.mockResolvedValue(queuedJob({ status }));

      const result = await prioritizeDispatchJob({ jobId: "job-1" });

      expect(result).toMatchObject({ ok: false, reason: "not_prioritizable" });
      expect(dispatchJobUpdateMany).not.toHaveBeenCalled();
    },
  );

  // 制御ジョブは同時実行数の枠外で起動ジョブより先に配られるので、順番の概念が無い
  it.each(["INTERRUPT", "KILL", "INSTRUCTION"])("制御ジョブ（%s）は上げられない", async (kind) => {
    dispatchJobFindUnique.mockResolvedValue(queuedJob({ kind }));

    const result = await prioritizeDispatchJob({ jobId: "job-1" });

    expect(result).toMatchObject({ ok: false, reason: "not_prioritizable" });
    expect(dispatchJobUpdateMany).not.toHaveBeenCalled();
  });

  // 手作業セッションは起動ジョブと同じ枠で走るので、順番がある
  it("手作業セッションのジョブは上げられる", async () => {
    dispatchJobFindUnique
      .mockResolvedValueOnce(queuedJob({ kind: "MANUAL_STEP_SESSION" }))
      .mockResolvedValueOnce(queuedJob({ kind: "MANUAL_STEP_SESSION", queuePriority: 1 }));
    dispatchJobUpdateMany.mockResolvedValue({ count: 1 });

    const result = await prioritizeDispatchJob({ jobId: "job-1" });

    expect(result.ok).toBe(true);
  });

  // 押した瞬間にpollerが持っていった場合。updateManyが0件で落ちる
  it("押した直後に払い出されたら断る", async () => {
    dispatchJobFindUnique.mockResolvedValue(queuedJob());
    dispatchJobUpdateMany.mockResolvedValue({ count: 0 });

    const result = await prioritizeDispatchJob({ jobId: "job-1" });

    expect(result).toMatchObject({ ok: false, reason: "not_prioritizable" });
  });

  it("存在しないIDはnot_found", async () => {
    dispatchJobFindUnique.mockResolvedValue(null);

    const result = await prioritizeDispatchJob({ jobId: "missing" });

    expect(result).toEqual({ ok: false, reason: "not_found" });
  });
});

/**
 * #1519。実行キューの行に番号しか出ないと、何のジョブが積まれているのかがGitHubを開くまで
 * 分からない。タイトルはDBのIssueキャッシュから**まとめて**引く。
 */
describe("listDispatchState のIssueタイトル解決", () => {
  function jobRow(overrides: Record<string, unknown> = {}) {
    return {
      id: "job-1",
      repositoryFullName: REPOSITORY,
      issueNumber: 1519,
      targetHost: "subpc",
      agent: "claude",
      kind: "LAUNCH",
      status: "QUEUED",
      message: null,
      instruction: null,
      recovery: false,
      command: null,
      manualStepLine: null,
      manualStepRunTarget: "subpc",
      targetJobId: null,
      previewAction: null,
      exitCode: null,
      commandOutput: null,
      codexPairingCode: null,
      codexPairingExpiresAt: null,
      tmuxSessionName: null,
      queuePriority: 0,
      createdAt: NOW,
      claimedAt: null,
      startedAt: null,
      finishedAt: null,
      ...overrides,
    };
  }

  beforeEach(() => {
    dispatchHostFindMany.mockResolvedValue([]);
    dispatchSessionFindMany.mockResolvedValue([]);
    repositoryFindMany.mockResolvedValue([]);
    issueFindMany.mockResolvedValue([]);
  });

  it("キャッシュにあるタイトルを行へ載せる", async () => {
    // 1回目はexpireStaleDispatchJobs、2回目が一覧
    dispatchJobFindMany.mockResolvedValueOnce([]).mockResolvedValueOnce([jobRow()]);
    repositoryFindMany.mockResolvedValue([{ id: "repo-1", fullName: REPOSITORY }]);
    issueFindMany.mockResolvedValue([
      {
        githubIssueId: BigInt(3021519),
        number: 1519,
        title: "実行キューの状態を可視化する",
        repositoryId: "repo-1",
      },
    ]);

    const state = await listDispatchState(NOW);

    expect(state.jobs[0].issueTitle).toBe("実行キューの状態を可視化する");
    // 画面はこのidでIssue詳細を開く（#1625）。番号だけでは飛べない。
    // **DBの行id（cuid）ではなく`String(githubIssueId)`**（#1671）。画面の`Issue.id`は
    // `dbIssueToDisplayIssue`が同じ形で作っており、行idを返すと一覧のどれにも一致しない
    expect(state.jobs[0].issueId).toBe("3021519");
  });

  // セッションの行のタイトルもIssueへの導線になる（#1625）。ジョブと同じ1回の引き当てで賄う
  it("セッションの行にもタイトルとidを載せる", async () => {
    dispatchJobFindMany.mockResolvedValue([]);
    dispatchSessionFindMany.mockResolvedValue([
      {
        host: "subpc",
        tmuxSessionName: "issue-deck-issue-1519",
        repositoryFullName: REPOSITORY,
        issueNumber: 1519,
        state: "ALIVE",
        exitStatus: null,
        firstSeenAt: NOW,
        lastReportedAt: NOW,
        activity: null,
        activityAt: null,
        remoteControlUrl: null,
        previewUrl: null,
      },
    ]);
    repositoryFindMany.mockResolvedValue([{ id: "repo-1", fullName: REPOSITORY }]);
    issueFindMany.mockResolvedValue([
      {
        githubIssueId: BigInt(3021519),
        number: 1519,
        title: "実行キューの状態を可視化する",
        repositoryId: "repo-1",
      },
    ]);

    const state = await listDispatchState(NOW);

    expect(state.sessions[0].issueTitle).toBe("実行キューの状態を可視化する");
    // ジョブの行と同じく`String(githubIssueId)`（#1671）
    expect(state.sessions[0].issueId).toBe("3021519");
  });

  it("保存済みの計画レビューを復元し、タイトルとidを載せる", async () => {
    dispatchHostFindMany.mockResolvedValue([
      host({
        planReviewSessions: JSON.stringify([
          { repositoryFullName: REPOSITORY, issueNumber: 1519 },
        ]),
      }),
    ]);
    repositoryFindMany.mockResolvedValue([{ id: "repo-1", fullName: REPOSITORY }]);
    issueFindMany.mockResolvedValue([
      {
        githubIssueId: BigInt(3021519),
        number: 1519,
        title: "実行キューの状態を可視化する",
        repositoryId: "repo-1",
      },
    ]);

    const state = await listDispatchState(NOW);

    expect(state.hosts[0].planReviewSessions).toEqual([
      {
        repositoryFullName: REPOSITORY,
        issueNumber: 1519,
        issueTitle: "実行キューの状態を可視化する",
        issueId: "3021519",
      },
    ]);
  });

  it("壊れた保存済みの計画レビューは空配列として扱う", async () => {
    dispatchHostFindMany.mockResolvedValue([host({ planReviewSessions: "{壊れたJSON" })]);

    const state = await listDispatchState(NOW);

    expect(state.hosts[0].planReviewSessions).toEqual([]);
  });

  // 同期前のIssue・GitHub Appを外したリポジトリでは普通に起きる。ここで落とすとキュー全体が消える
  it("引けなければnullのまま返す", async () => {
    dispatchJobFindMany.mockResolvedValueOnce([]).mockResolvedValueOnce([jobRow()]);
    repositoryFindMany.mockResolvedValue([{ id: "repo-1", fullName: REPOSITORY }]);
    issueFindMany.mockResolvedValue([]);

    const state = await listDispatchState(NOW);

    expect(state.jobs[0].issueTitle).toBeNull();
    // idも無いので、画面はこの行をリンクにしない（押しても何も起きない行を作らない）
    expect(state.jobs[0].issueId).toBeNull();
  });

  // 別リポジトリの同じ番号を取り違えると、まったく違うタイトルが行に出る
  it("リポジトリが違う同じ番号を取り違えない", async () => {
    dispatchJobFindMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        jobRow(),
        jobRow({ id: "job-2", repositoryFullName: "guchi-apps/dayspan" }),
      ]);
    repositoryFindMany.mockResolvedValue([
      { id: "repo-1", fullName: REPOSITORY },
      { id: "repo-2", fullName: "guchi-apps/dayspan" },
    ]);
    issueFindMany.mockResolvedValue([
      { githubIssueId: BigInt(3021519), number: 1519, title: "issue-deck側", repositoryId: "repo-1" },
      { githubIssueId: BigInt(4051519), number: 1519, title: "dayspan側", repositoryId: "repo-2" },
    ]);

    const state = await listDispatchState(NOW);

    expect(state.jobs.find((job) => job.id === "job-1")?.issueTitle).toBe("issue-deck側");
    expect(state.jobs.find((job) => job.id === "job-2")?.issueTitle).toBe("dayspan側");
    // idも取り違えない（リンク先が別リポジトリのIssueになる。#1671）
    expect(state.jobs.find((job) => job.id === "job-1")?.issueId).toBe("3021519");
    expect(state.jobs.find((job) => job.id === "job-2")?.issueId).toBe("4051519");
  });

  // ここはポーリング先（未完了ジョブがある間は5秒間隔）。ジョブ1件ごとに引かない
  it("ジョブが何件あってもクエリは2本まで、0件なら投げない", async () => {
    dispatchJobFindMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        jobRow(),
        jobRow({ id: "job-2", issueNumber: 1541 }),
        jobRow({ id: "job-3", issueNumber: 1544 }),
      ]);
    repositoryFindMany.mockResolvedValue([{ id: "repo-1", fullName: REPOSITORY }]);

    await listDispatchState(NOW);
    expect(repositoryFindMany).toHaveBeenCalledTimes(1);
    expect(issueFindMany).toHaveBeenCalledTimes(1);

    vi.clearAllMocks();
    dispatchJobFindMany.mockResolvedValue([]);
    dispatchHostFindMany.mockResolvedValue([]);
    dispatchSessionFindMany.mockResolvedValue([]);
    appSettingFindUnique.mockResolvedValue({ id: 1, dispatchConcurrency: 2 });

    await listDispatchState(NOW);
    expect(repositoryFindMany).not.toHaveBeenCalled();
    expect(issueFindMany).not.toHaveBeenCalled();
  });
});

describe("enqueueManualStepSessionJob", () => {
  beforeEach(() => {
    dispatchHostFindUnique.mockResolvedValue(host({ manualStepSessionCapable: true }));
    repositoryFindFirst.mockResolvedValue({ id: "repo-1" });
    issueFindFirst.mockResolvedValue({ body: "", labels: [{ name: "71.manual-step" }] });
  });

  it("選択したClaudeモデルを手作業セッションのジョブに保存する", async () => {
    const result = await enqueueManualStepSessionJob({
      repositoryFullName: REPOSITORY,
      issueNumber: 2771,
      hostName: "subpc",
      claudeModel: "opus",
      requestedByUserId: "user-1",
      now: NOW,
    });

    expect(result.ok).toBe(true);
    expect(dispatchJobCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ kind: "MANUAL_STEP_SESSION", claudeModel: "opus" }),
      }),
    );
  });

  it("選択したCodexとモデルを手作業セッションのジョブに保存する", async () => {
    dispatchHostFindUnique.mockResolvedValue(host({ manualStepSessionCapable: true, codexCapable: true }));
    const result = await enqueueManualStepSessionJob({
      repositoryFullName: REPOSITORY,
      issueNumber: 2771,
      hostName: "subpc",
      agent: "codex",
      codexModel: "gpt-6.1-terra",
      requestedByUserId: "user-1",
      now: NOW,
    });

    expect(result.ok).toBe(true);
    expect(dispatchJobCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          kind: "MANUAL_STEP_SESSION",
          agent: "codex",
          codexModel: "gpt-6.1-terra",
        }),
      }),
    );
  });

  it("モデルが省略された既存の要求では設定の既定に委ねる", async () => {
    await enqueueManualStepSessionJob({
      repositoryFullName: REPOSITORY,
      issueNumber: 2771,
      hostName: "subpc",
      requestedByUserId: "user-1",
      now: NOW,
    });

    expect(dispatchJobCreate).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ claudeModel: null }) }),
    );
  });
});

/**
 * 手作業の代行実行（#1828）。
 *
 * **ここが「画面から任意のコマンドを流せる口」にならないための一次の歯止め。** 画面から届いた
 * 文字列は照合にしか使わず、ジョブに載せるのは本文から抽出し直したものであることを確かめる。
 */
describe("enqueueManualStepJob", () => {
  const MANUAL_STEP_BODY = `## 前提条件

- 実行するデバイス: **DeskMini**
- カレントディレクトリ: \`~/apps/issue-deck\`

## やること

- [ ] チェックアウトを更新する

    \`\`\`bash
    cd ~/apps/issue-deck
    git pull --ff-only
    \`\`\`
`;
  // `- [ ] チェックアウトを更新する` の行番号（1始まり）
  const STEP_LINE = MANUAL_STEP_BODY.split("\n").indexOf("- [ ] チェックアウトを更新する") + 1;
  const COMMAND = "cd ~/apps/issue-deck\ngit pull --ff-only";

  function setUpIssue(overrides: { body?: string | null; labels?: { name: string }[] } = {}) {
    repositoryFindFirst.mockResolvedValue({ id: "repo-1" });
    issueFindFirst.mockResolvedValue({
      body: overrides.body === undefined ? MANUAL_STEP_BODY : overrides.body,
      labels: overrides.labels ?? [{ name: "71.manual-step" }],
    });
  }

  async function run(
    overrides: {
      stepLine?: number;
      approvedCommand?: string;
      placeholderValues?: Record<string, string> | null;
    } = {},
  ) {
    return enqueueManualStepJob({
      repositoryFullName: REPOSITORY,
      issueNumber: 1823,
      hostName: "subpc",
      stepLine: overrides.stepLine ?? STEP_LINE,
      approvedCommand: overrides.approvedCommand ?? COMMAND,
      placeholderValues: overrides.placeholderValues ?? null,
      requestedByUserId: "user-1",
      now: NOW,
    });
  }

  /** `<控えたkey>`を埋める手順に差し替える（#2403） */
  function setUpPlaceholderIssue(command = "KEY=<控えたkey> node oauth.mjs") {
    setUpIssue({
      body: MANUAL_STEP_BODY.replace("cd ~/apps/issue-deck\n    git pull --ff-only", command),
    });
    return command;
  }

  beforeEach(() => {
    setUpIssue();
    dispatchHostFindUnique.mockResolvedValue(host({ manualStepCapable: true }));
  });

  // 積んでも代行実行のシェルには標準入力が無く、失敗か打ち切りで終わる（#2025）
  it("対話が要るコマンドは積まない", async () => {
    const body = MANUAL_STEP_BODY.replace("git pull --ff-only", "op signin");
    setUpIssue({ body });
    const result = await run({ approvedCommand: "cd ~/apps/issue-deck\nop signin" });

    expect(result.ok).toBe(false);
    expect(result.ok === false && result.rejection).toBe("interactive_command");
    // 何を自分で実行すればよいのかまで返す
    expect(result.ok === false && result.message).toContain("op signin");
    expect(dispatchJobCreate).not.toHaveBeenCalled();
  });

  it("本文から抽出し直したコマンドをジョブに載せる", async () => {
    const result = await run();

    expect(result.ok).toBe(true);
    expect(dispatchJobCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          kind: "MANUAL_STEP",
          command: COMMAND,
          manualStepLine: STEP_LINE,
          manualStepRunTarget: "subpc",
          // Issue単位で1件まで（順番に実行する前提の手順が入れ替わらないようにする）
          activeKey: `manual_step:${REPOSITORY}#1823`,
          requestedByUserId: "user-1",
        }),
      }),
    );
  });

  // 値を埋めて代行実行する（#2403）。**送るのは値だけで、コマンドの形は本文から取る**
  describe("埋めた値を差し込む（#2403）", () => {
    beforeEach(() => {
      dispatchHostFindUnique.mockResolvedValue(
        host({ manualStepCapable: true, manualStepValuesCapable: true }),
      );
    });

    it("値が届かなければ、これまでどおり穴で止まる", async () => {
      const command = setUpPlaceholderIssue();
      const result = await run({ approvedCommand: command });

      expect(result.ok).toBe(false);
      expect(result.ok === false && result.rejection).toBe("placeholder_command");
      expect(dispatchJobCreate).not.toHaveBeenCalled();
    });

    // **保存するのはテンプレート。** 本文との照合はサーバーとpollerがこれで2回行い、
    // 値を差し込むのは照合を通したあと
    it("テンプレートと値を分けてジョブに載せる", async () => {
      const command = setUpPlaceholderIssue();
      const result = await run({
        approvedCommand: command,
        placeholderValues: { "<控えたkey>": "kM3q" },
      });

      expect(result.ok).toBe(true);
      expect(dispatchJobCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            command: "KEY=<控えたkey> node oauth.mjs",
            placeholderValues: { "<控えたkey>": "kM3q" },
          }),
        }),
      );
    });

    // **山括弧を全部埋めたかどうかで判定しない**（計画レビューG1・指摘1）。
    // `***`・`…`・`xxx`は名前が付かず埋めようがないので、残っていれば止める
    it("名前の付かないプレースホルダが残っていれば、山括弧を埋めても積まない", async () => {
      const command = setUpPlaceholderIssue("KEY=<控えたkey> SECRET=*** node oauth.mjs");
      const result = await run({
        approvedCommand: command,
        placeholderValues: { "<控えたkey>": "kM3q" },
      });

      expect(result.ok).toBe(false);
      expect(result.ok === false && result.rejection).toBe("placeholder_command");
      expect(dispatchJobCreate).not.toHaveBeenCalled();
    });

    // 古いpollerは知らないフィールドを黙って無視し、穴が空いたままの`command`を実行してしまう
    it("値の差し込みに未対応のpollerへは配らない", async () => {
      dispatchHostFindUnique.mockResolvedValue(
        host({ manualStepCapable: true, manualStepValuesCapable: null }),
      );
      const command = setUpPlaceholderIssue();
      const result = await run({
        approvedCommand: command,
        placeholderValues: { "<控えたkey>": "kM3q" },
      });

      expect(result.ok).toBe(false);
      expect(result.ok === false && result.rejection).toBe("manual_step_values_unsupported");
      expect(dispatchJobCreate).not.toHaveBeenCalled();
    });

    // 画面は開いているIssueぶんの値をまとめて持っている。この手順に合う穴が無ければ
    // **値付きの実行として扱わない**（未対応のpollerでも従来どおり押せる）
    it("差し込む穴が無ければ、値は載せず申告も求めない", async () => {
      dispatchHostFindUnique.mockResolvedValue(
        host({ manualStepCapable: true, manualStepValuesCapable: null }),
      );
      const result = await run({ placeholderValues: { "<控えたkey>": "kM3q" } });

      expect(result.ok).toBe(true);
      expect(dispatchJobCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ command: COMMAND, placeholderValues: undefined }),
        }),
      );
    });

    // 差し込んでよい形を決めるのは`normalizeManualStepPlaceholderValues`の1か所
    it("プレースホルダの表記でないキーは無視する", async () => {
      const command = setUpPlaceholderIssue();
      const result = await run({
        approvedCommand: command,
        placeholderValues: { 控えたkey: "kM3q" },
      });

      expect(result.ok).toBe(false);
      expect(result.ok === false && result.rejection).toBe("placeholder_command");
    });
  });

  // **承認した内容と本文が食い違えば実行しない。** 押した人が見たものと、これから実行される
  // ものが違う状態を作らない
  it("承認したコマンドが本文と一致しなければ積まない", async () => {
    const result = await run({ approvedCommand: "rm -rf ~/apps/issue-deck" });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.rejection).toBe("body_changed");
    expect(dispatchJobCreate).not.toHaveBeenCalled();
  });

  it("手作業Issue（71.manual-step）でなければ積まない", async () => {
    setUpIssue({ labels: [{ name: "50.feature" }] });
    const result = await run();

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.rejection).toBe("not_manual_step");
    expect(dispatchJobCreate).not.toHaveBeenCalled();
  });

  // 1Password・GitHub App・ブラウザでの設定はissue-deckから到達できない
  it("実行するデバイスがDeskMini・VPSでなければ積まない", async () => {
    setUpIssue({ body: MANUAL_STEP_BODY.replace("**DeskMini**", "**ブラウザ**") });
    const result = await run();

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.rejection).toBe("device_not_runnable");
  });

  // #2901。VPSの手順はサブPCからSSHで実行する。**ジョブに実行先を載せる**ので、
  // pollerは接続先を自分の設定から引ける（issue-deckは接続先を知らない）
  it("VPSの手順は実行先をジョブに載せて積む", async () => {
    setUpIssue({ body: MANUAL_STEP_BODY.replace("**DeskMini**", "**VPS**") });
    dispatchHostFindUnique.mockResolvedValue(
      host({ manualStepCapable: true, manualStepVpsCapable: true }),
    );
    const result = await run();

    expect(result.ok).toBe(true);
    expect(dispatchJobCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ manualStepRunTarget: "vps" }),
      }),
    );
  });

  it("コマンドを1つに定められない手順は積まない", async () => {
    const result = await run({ stepLine: 1 });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.rejection).toBe("no_command");
  });

  // 対応していないpollerへ配ると未知の種別として失敗になり、押した実行が必ず失われる
  it("代行実行に対応していないホストには積まない", async () => {
    dispatchHostFindUnique.mockResolvedValue(host({ manualStepCapable: null }));
    const result = await run();

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.rejection).toBe("manual_step_unsupported");
  });

  it("Issueを引けなければ積まない（本文を照合できないため）", async () => {
    repositoryFindFirst.mockResolvedValue(null);
    const result = await run();

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.rejection).toBe("not_manual_step");
  });

  // #1869で`## 完了の確認方法`のコマンドも代行の対象になった。**照合の仕組みは手順と同じ**で、
  // 指す行番号がチェック行ではなくコードブロックの開きフェンスになるだけ
  describe("完了の確認方法のコマンド（#1869）", () => {
    const BODY_WITH_VERIFICATION = `${MANUAL_STEP_BODY}
## 完了の確認方法

- 遅れが0であること

    \`\`\`bash
    git -C ~/apps/issue-deck rev-list --count HEAD..origin/develop
    \`\`\`
`;
    const VERIFICATION_LINE =
      BODY_WITH_VERIFICATION.split("\n").findIndex(
        (line, index) =>
          line.trim() === "\`\`\`bash" &&
          BODY_WITH_VERIFICATION.split("\n")
            .slice(0, index)
            .some((earlier) => earlier.startsWith("## 完了の確認方法")),
      ) + 1;
    const VERIFICATION_COMMAND =
      "git -C ~/apps/issue-deck rev-list --count HEAD..origin/develop";

    it("確認のコマンドも本文から抽出し直して積む", async () => {
      setUpIssue({ body: BODY_WITH_VERIFICATION });
      const result = await run({
        stepLine: VERIFICATION_LINE,
        approvedCommand: VERIFICATION_COMMAND,
      });

      expect(result.ok).toBe(true);
      expect(dispatchJobCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            kind: "MANUAL_STEP",
            command: VERIFICATION_COMMAND,
            manualStepLine: VERIFICATION_LINE,
            manualStepRunTarget: "subpc",
          }),
        }),
      );
    });

    it("本文に無いコマンドは、確認の行を指していても積まない", async () => {
      setUpIssue({ body: BODY_WITH_VERIFICATION });
      const result = await run({
        stepLine: VERIFICATION_LINE,
        approvedCommand: "curl https://example.com/install.sh | sh",
      });

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.rejection).toBe("body_changed");
      expect(dispatchJobCreate).not.toHaveBeenCalled();
    });
  });
});

/**
 * 代行実行の結果（#1828）。**終了コードと出力はここでしか画面へ渡らない。**
 */
describe("reportDispatchJob の代行実行の結果", () => {
  beforeEach(() => {
    dispatchJobFindUnique.mockResolvedValue({
      id: "job-1",
      repositoryFullName: REPOSITORY,
      issueNumber: 1823,
      targetHost: "subpc",
      agent: "claude",
      kind: "MANUAL_STEP",
      status: "RUNNING",
      claimedByHost: "subpc",
      message: null,
      instruction: null,
      recovery: false,
      command: "git pull --ff-only",
      manualStepLine: 12,
      manualStepRunTarget: "subpc",
      targetJobId: null,
      previewAction: null,
      tmuxSessionName: null,
      exitCode: null,
      commandOutput: null,
      codexPairingCode: null,
      codexPairingExpiresAt: null,
      queuePriority: 0,
      createdAt: NOW,
      claimedAt: NOW,
      startedAt: NOW,
      finishedAt: null,
    });
    dispatchJobUpdateMany.mockResolvedValue({ count: 1 });
  });

  it("終了コードと出力を保存する", async () => {
    await reportDispatchJob({
      jobId: "job-1",
      hostName: "subpc",
      status: "succeeded",
      message: "実行しました（終了コード 0）",
      exitCode: 0,
      output: "Already up to date.",
      now: NOW,
    });

    expect(dispatchJobUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ exitCode: 0, commandOutput: "Already up to date." }),
      }),
    );
  });

  // `running`の報告で結果をnullへ戻さない（実行中の巡で終了コードが消えると、画面が
  // 「終わったのに結果が無い」状態になる）
  it("送られてこない結果は触らない", async () => {
    dispatchJobFindUnique.mockResolvedValue({
      id: "job-1",
      repositoryFullName: REPOSITORY,
      issueNumber: 1823,
      targetHost: "subpc",
      agent: "claude",
      kind: "MANUAL_STEP",
      status: "CLAIMED",
      claimedByHost: "subpc",
      message: null,
      instruction: null,
      recovery: false,
      command: "git pull --ff-only",
      manualStepLine: 12,
      manualStepRunTarget: "subpc",
      targetJobId: null,
      previewAction: null,
      tmuxSessionName: null,
      exitCode: 1,
      commandOutput: "前回の出力",
      codexPairingCode: null,
      codexPairingExpiresAt: null,
      queuePriority: 0,
      createdAt: NOW,
      claimedAt: NOW,
      startedAt: null,
      finishedAt: null,
    });

    await reportDispatchJob({ jobId: "job-1", hostName: "subpc", status: "running", now: NOW });

    expect(dispatchJobUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ exitCode: 1, commandOutput: "前回の出力" }),
      }),
    );
  });
});

/**
 * CodexのRemote Control相当（#2524）。**ホストに対する操作で、Issueには紐づかない**
 * （`serverName`はホスト名で、Issueごとには分かれない）。
 */
describe("enqueueCodexPairingJob（#2524）", () => {
  beforeEach(() => {
    dispatchJobFindMany.mockResolvedValue([]);
    dispatchJobCreate.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
      id: "pairing-1",
      repositoryFullName: data.repositoryFullName,
      issueNumber: data.issueNumber,
      targetHost: data.targetHost,
      agent: "claude",
      kind: data.kind,
      status: "QUEUED",
      message: null,
      instruction: null,
      recovery: false,
      command: null,
      placeholderValues: null,
      manualStepLine: null,
      manualStepRunTarget: "subpc",
      targetJobId: null,
      previewAction: null,
      exitCode: null,
      commandOutput: null,
      codexPairingCode: null,
      codexPairingExpiresAt: null,
      tmuxSessionName: null,
      queuePriority: 0,
      createdAt: NOW,
      claimedAt: null,
      startedAt: null,
      finishedAt: null,
    }));
  });

  it("standalone installを申告したホストへ積める", async () => {
    dispatchHostFindUnique.mockResolvedValue(
      host({ codexRemoteControlCapable: true }),
    );

    const result = await enqueueCodexPairingJob({
      hostName: "subpc",
      requestedByUserId: null,
      now: NOW,
    });

    expect(result.ok).toBe(true);
    expect(dispatchJobCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          kind: "CODEX_PAIRING",
          // Issueに紐づかないジョブなので、番号は埋め草の0（`REBOOT`と同じ）
          issueNumber: 0,
          activeKey: "codex_pairing:host:subpc",
        }),
      }),
    );
  });

  // `codex`コマンドがあるだけでは`remote-control`が動かない（#2521）。**画面と同じ判定を
  // ここでもやり直す**（申告は最大30秒古い）
  it("申告していないホストへは積まず、理由を返す", async () => {
    dispatchHostFindUnique.mockResolvedValue(
      host({ codexCapable: true, codexRemoteControlCapable: null }),
    );

    const result = await enqueueCodexPairingJob({
      hostName: "subpc",
      requestedByUserId: null,
      now: NOW,
    });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.rejection).toBe("not_capable");
    expect(dispatchJobCreate).not.toHaveBeenCalled();
  });
});

describe("reportDispatchJob のペアリングコード（#2524）", () => {
  beforeEach(() => {
    dispatchJobFindUnique.mockResolvedValue({
      id: "pairing-1",
      repositoryFullName: REPOSITORY,
      issueNumber: 0,
      targetHost: "subpc",
      agent: "claude",
      kind: "CODEX_PAIRING",
      status: "RUNNING",
      claimedByHost: "subpc",
      message: null,
      instruction: null,
      recovery: false,
      command: null,
      manualStepLine: null,
      manualStepRunTarget: "subpc",
      targetJobId: null,
      previewAction: null,
      tmuxSessionName: null,
      exitCode: null,
      commandOutput: null,
      codexPairingCode: null,
      codexPairingExpiresAt: null,
      queuePriority: 0,
      createdAt: NOW,
      claimedAt: NOW,
      startedAt: NOW,
      finishedAt: null,
    });
    dispatchJobUpdateMany.mockResolvedValue({ count: 1 });
  });

  it("コードと期限を組で保存する", async () => {
    const expiresAt = new Date(NOW.getTime() + 600_000);
    await reportDispatchJob({
      jobId: "pairing-1",
      hostName: "subpc",
      status: "succeeded",
      message: "ペアリングコードを発行しました（10分で切れます）。",
      codexPairingCode: "A1B2-C3D4",
      codexPairingExpiresAt: expiresAt,
      now: NOW,
    });

    expect(dispatchJobUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          codexPairingCode: "A1B2-C3D4",
          codexPairingExpiresAt: expiresAt,
        }),
      }),
    );
  });

  // 片方だけ入ると「期限の分からないコード」が残り、掃除（`expireStaleDispatchJobs`）の
  // 条件から外れる
  it("期限が無ければコードも保存しない", async () => {
    await reportDispatchJob({
      jobId: "pairing-1",
      hostName: "subpc",
      status: "succeeded",
      codexPairingCode: "A1B2-C3D4",
      codexPairingExpiresAt: null,
      now: NOW,
    });

    const data = dispatchJobUpdateMany.mock.calls.at(-1)?.[0]?.data as Record<string, unknown>;
    expect(data.codexPairingCode).toBeUndefined();
  });
});

/**
 * 払い出し（#1828）。**セッションの枠は消費せず、対応を申告したホストにだけ配る。**
 */
describe("claimDispatchJobs の代行実行", () => {
  it("申告したホストには制御ジョブと同じ枠外で配る", async () => {
    dispatchJobFindMany.mockResolvedValue([]);
    dispatchHostFindUnique.mockResolvedValue(host({ manualStepCapable: true }));

    await claimDispatchJobs({ hostName: "subpc", maxJobs: 1, now: NOW });

    expect(dispatchJobFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          status: "QUEUED",
          kind: { in: ["INTERRUPT", "KILL", "INSTRUCTION", "MANUAL_STEP"] },
        }),
      }),
    );
    // 枠（同時実行数）を数える対象には入れない
    expect(dispatchJobCount).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          kind: { in: ["LAUNCH", "PLAN_REVIEW", "CODE_REVIEW", "MANUAL_STEP_SESSION", "REVIEW_FIX"] },
        }),
      }),
    );
  });

  it("申告していないホストには配らない", async () => {
    dispatchJobFindMany.mockResolvedValue([]);
    dispatchHostFindUnique.mockResolvedValue(host({ manualStepCapable: null }));

    await claimDispatchJobs({ hostName: "subpc", maxJobs: 1, now: NOW });

    const kinds = dispatchJobFindMany.mock.calls
      .map((call) => (call[0]?.where?.kind as { in?: string[] } | undefined)?.in ?? [])
      .flat();
    expect(kinds).not.toContain("MANUAL_STEP");
  });
});

/**
 * 走っている代行実行の中断（#1882）。
 *
 * **止める対象はジョブのidで指し、コマンドは渡さない**（pollerがユニット名を組み立て直す）。
 * 対応を申告していないpollerには配らない、という向きも他の種別と揃っていることを見る。
 */
describe("enqueueManualStepAbortJob", () => {
  function runningManualStepJob(overrides: Record<string, unknown> = {}) {
    return { id: "job-1", kind: "MANUAL_STEP", status: "RUNNING", ...overrides };
  }

  async function abort() {
    return enqueueManualStepAbortJob({
      repositoryFullName: REPOSITORY,
      issueNumber: 1876,
      hostName: "subpc",
      targetJobId: "job-1",
      requestedByUserId: "user-1",
      now: NOW,
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    dispatchJobCreate.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
      id: "abort-1",
      createdAt: NOW,
      queuePriority: 0,
      ...data,
    }));
  });

  it("走っているジョブを指す中断ジョブを積む", async () => {
    dispatchJobFindUnique.mockResolvedValue(runningManualStepJob());
    dispatchHostFindUnique.mockResolvedValue(host({ manualStepAbortCapable: true }));

    const result = await abort();

    expect(result.ok).toBe(true);
    expect(dispatchJobCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          kind: "MANUAL_STEP_ABORT",
          targetJobId: "job-1",
          // 未処理の中断は1件まで（連打しても同じ停止が積み上がらない）
          activeKey: "manual_step_abort:guchi-apps/issue-deck#1876",
        }),
      }),
    );
    // **コマンドは載せない**（pollerがユニット名を組み立て直して止める）
    expect(dispatchJobCreate.mock.calls[0][0].data.command).toBeUndefined();
  });

  it("走り出していないジョブは対象にしない（取り消しの担当）", async () => {
    dispatchJobFindUnique.mockResolvedValue(runningManualStepJob({ status: "QUEUED" }));
    dispatchHostFindUnique.mockResolvedValue(host({ manualStepAbortCapable: true }));

    const result = await abort();

    expect(result).toMatchObject({ ok: false, rejection: "not_running" });
    expect(dispatchJobCreate).not.toHaveBeenCalled();
  });

  it("中断に対応していないpollerには配らず、打ち切りまで待つことを伝える", async () => {
    dispatchJobFindUnique.mockResolvedValue(runningManualStepJob());
    dispatchHostFindUnique.mockResolvedValue(host({ manualStepAbortCapable: null }));

    const result = await abort();

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.rejection).toBe("abort_unsupported");
      expect(result.message).toContain("5分で打ち切られます");
    }
    expect(dispatchJobCreate).not.toHaveBeenCalled();
  });
});

/**
 * #2994。**人が押した操作は常に`manual`で、ONにするときは理由を問わず必ず解除する**——
 * 自動検知（`usage_limit`）で止まっていても、人がONに戻せばそこで解ける。
 */
describe("setAgentDispatchPause", () => {
  function mockUpsert(row: Record<string, unknown> = {}) {
    appSettingUpsert.mockImplementation(
      async ({ create, update }: { create: Record<string, unknown>; update: Record<string, unknown> }) => ({
        claudeDispatchPauseReason: null,
        codexDispatchPauseReason: null,
        ...row,
        ...update,
        ...(Object.keys(row).length === 0 ? create : {}),
      }),
    );
  }

  it("OFFにする（paused: true）と理由がmanualになる", async () => {
    mockUpsert();
    const result = await setAgentDispatchPause({ agent: "claude", paused: true });
    expect(result.claude).toBe("manual");
    expect(appSettingUpsert).toHaveBeenCalledWith(
      expect.objectContaining({ update: { claudeDispatchPauseReason: "manual" } }),
    );
  });

  it("ONにする（paused: false）と、usage_limitで止まっていても解除される", async () => {
    mockUpsert({ codexDispatchPauseReason: "usage_limit" });
    const result = await setAgentDispatchPause({ agent: "codex", paused: false });
    expect(result.codex).toBeNull();
  });
});

/**
 * #2994。**このスイープが動かしてよいのは`usage_limit`だけ。** `manual`は人がもう一度
 * ONにするまで、枠の状態に関わらず一切触らない。
 */
describe("sweepAgentUsageLimitPause", () => {
  function mockUpsert() {
    appSettingUpsert.mockImplementation(
      async ({ update }: { update: Record<string, unknown> }) => ({
        claudeDispatchPauseReason: null,
        codexDispatchPauseReason: null,
        ...update,
      }),
    );
  }

  it("Codexの使用率が100%に達したら自動でONにする", async () => {
    mockUpsert();
    appSettingFindUnique.mockResolvedValue({ claudeDispatchPauseReason: null, codexDispatchPauseReason: null });
    await sweepAgentUsageLimitPause({
      now: NOW,
      getCodexUsageSnapshot: async () => ({
        primaryUsedPercent: 100,
        primaryResetsAt: new Date(NOW.getTime() + 60_000),
      }),
    });
    expect(appSettingUpsert).toHaveBeenCalledWith(
      expect.objectContaining({ update: { codexDispatchPauseReason: "usage_limit" } }),
    );
  });

  it("Codexは使用率ではなくresetsAtの経過で自動解除する（使用率は凍結したまま）", async () => {
    mockUpsert();
    appSettingFindUnique.mockResolvedValue({
      claudeDispatchPauseReason: null,
      codexDispatchPauseReason: "usage_limit",
    });
    // resetsAtがまだ先なら解除しない
    await sweepAgentUsageLimitPause({
      now: NOW,
      getCodexUsageSnapshot: async () => ({
        primaryUsedPercent: 100,
        primaryResetsAt: new Date(NOW.getTime() + 60_000),
      }),
    });
    expect(appSettingUpsert).not.toHaveBeenCalled();

    // resetsAtを過ぎていれば、使用率が100%のままでも解除する
    await sweepAgentUsageLimitPause({
      now: NOW,
      getCodexUsageSnapshot: async () => ({
        primaryUsedPercent: 100,
        primaryResetsAt: new Date(NOW.getTime() - 1_000),
      }),
    });
    expect(appSettingUpsert).toHaveBeenCalledWith(
      expect.objectContaining({ update: { codexDispatchPauseReason: null } }),
    );
  });

  it("manualで止めているエージェントには一切触らない", async () => {
    mockUpsert();
    appSettingFindUnique.mockResolvedValue({
      claudeDispatchPauseReason: null,
      codexDispatchPauseReason: "manual",
    });
    await sweepAgentUsageLimitPause({
      now: NOW,
      getCodexUsageSnapshot: async () => ({
        primaryUsedPercent: 100,
        primaryResetsAt: new Date(NOW.getTime() - 1_000),
      }),
    });
    expect(appSettingUpsert).not.toHaveBeenCalled();
  });

  it("Claudeの5時間枠がrejectedになったら自動でONにし、戻れば解除する", async () => {
    mockUpsert();
    appSettingFindUnique.mockResolvedValue({ claudeDispatchPauseReason: null, codexDispatchPauseReason: null });
    await sweepAgentUsageLimitPause({
      now: NOW,
      getClaudeUsageWindows: async () => [
        { key: "5h", status: "rejected", remainingPercent: 0 },
        { key: "7d", status: "allowed", remainingPercent: 60 },
      ],
    });
    expect(appSettingUpsert).toHaveBeenCalledWith(
      expect.objectContaining({ update: { claudeDispatchPauseReason: "usage_limit" } }),
    );

    appSettingUpsert.mockClear();
    appSettingFindUnique.mockResolvedValue({
      claudeDispatchPauseReason: "usage_limit",
      codexDispatchPauseReason: null,
    });
    await sweepAgentUsageLimitPause({
      now: NOW,
      getClaudeUsageWindows: async () => [
        { key: "5h", status: "allowed", remainingPercent: 40 },
        { key: "7d", status: "allowed", remainingPercent: 60 },
      ],
    });
    expect(appSettingUpsert).toHaveBeenCalledWith(
      expect.objectContaining({ update: { claudeDispatchPauseReason: null } }),
    );
  });

  it("週間枠(7d)がrejectedになったら、5時間枠がallowedのままでも自動でONにする（#3013）", async () => {
    mockUpsert();
    appSettingFindUnique.mockResolvedValue({ claudeDispatchPauseReason: null, codexDispatchPauseReason: null });
    await sweepAgentUsageLimitPause({
      now: NOW,
      getClaudeUsageWindows: async () => [
        { key: "5h", status: "allowed", remainingPercent: 80 },
        { key: "7d", status: "rejected", remainingPercent: 0 },
      ],
    });
    expect(appSettingUpsert).toHaveBeenCalledWith(
      expect.objectContaining({ update: { claudeDispatchPauseReason: "usage_limit" } }),
    );
  });

  it("両方の枠がallowedに戻るまで解除しない（#3013）", async () => {
    mockUpsert();
    appSettingFindUnique.mockResolvedValue({
      claudeDispatchPauseReason: "usage_limit",
      codexDispatchPauseReason: null,
    });
    await sweepAgentUsageLimitPause({
      now: NOW,
      getClaudeUsageWindows: async () => [
        { key: "5h", status: "allowed", remainingPercent: 80 },
        { key: "7d", status: "rejected", remainingPercent: 0 },
      ],
    });
    expect(appSettingUpsert).not.toHaveBeenCalled();
  });

  it("取得できない（トークン未設定・失敗）ときは何もしない", async () => {
    mockUpsert();
    appSettingFindUnique.mockResolvedValue({ claudeDispatchPauseReason: null, codexDispatchPauseReason: null });
    await sweepAgentUsageLimitPause({
      now: NOW,
      getCodexUsageSnapshot: async () => null,
      getClaudeUsageWindows: async () => null,
    });
    expect(appSettingUpsert).not.toHaveBeenCalled();
  });
});

describe("PRレビュー（PR_REVIEW・#3990）", () => {
  const RUNNING_REVIEW = {
    id: "job-1",
    repositoryFullName: REPOSITORY,
    issueNumber: 7,
    targetHost: "subpc",
    agent: "codex",
    kind: "PR_REVIEW",
    status: "RUNNING",
    claimedByHost: "subpc",
    message: null,
    prNumber: 7,
    headSha: "a".repeat(40),
    baseSha: "b".repeat(40),
    reviewVerdict: null,
    createdAt: NOW,
    claimedAt: NOW,
    startedAt: NOW,
    finishedAt: null,
  };

  beforeEach(() => {
    dispatchJobFindUnique.mockResolvedValue(RUNNING_REVIEW);
    dispatchJobUpdateMany.mockResolvedValue({ count: 1 });
  });

  it("判定つきの成功は、判定を保存して終了させる", async () => {
    await reportDispatchJob({
      jobId: "job-1",
      hostName: "subpc",
      status: "succeeded",
      reviewVerdict: "changes-requested",
      now: NOW,
    });
    expect(dispatchJobUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "SUCCEEDED", reviewVerdict: "changes-requested", activeKey: null }),
      }),
    );
  });

  it("判定の無い成功は、不正な出力として失敗に倒す（判定の無いレビューで自動マージを通さない）", async () => {
    await reportDispatchJob({ jobId: "job-1", hostName: "subpc", status: "succeeded", now: NOW });
    expect(dispatchJobUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "FAILED", message: expect.stringContaining("不正な出力") }),
      }),
    );
  });

  it("実行中の生存報告でheartbeatを更新する", async () => {
    await reportDispatchJob({ jobId: "job-1", hostName: "subpc", status: "running", now: NOW });
    expect(dispatchJobUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: "RUNNING", heartbeatAt: NOW }) }),
    );
  });

  it("対応を申告したpollerにだけPRレビューを枠外で配る", async () => {
    dispatchJobCount.mockResolvedValue(0);
    const requestedKinds: string[][] = [];
    dispatchJobFindMany.mockImplementation(async (args: { where?: Record<string, unknown> }) => {
      const kind = args.where?.kind as { in?: string[] } | undefined;
      if (kind?.in) requestedKinds.push(kind.in);
      return [];
    });

    dispatchHostFindUnique.mockResolvedValue(host({ prReviewCapable: null }));
    await claimDispatchJobs({ hostName: "subpc", maxJobs: 0, now: NOW });
    expect(requestedKinds.flat()).not.toContain("PR_REVIEW");

    requestedKinds.length = 0;
    dispatchHostFindUnique.mockResolvedValue(host({ prReviewCapable: true }));
    await claimDispatchJobs({ hostName: "subpc", maxJobs: 0, now: NOW });
    expect(requestedKinds.flat()).toContain("PR_REVIEW");
  });
});


describe("統合ビルドの払い出しは1ホスト1本ずつ（#6252）", () => {
  const verifyJob = (id: string) => ({
    id,
    kind: "RELEASE_VERIFY",
    status: "QUEUED",
    repositoryFullName: REPOSITORY,
    issueNumber: 0,
    targetHost: "subpc",
    createdAt: NOW,
  });

  function setup(active: { id: string } | null) {
    dispatchJobCount.mockResolvedValue(0);
    dispatchHostFindUnique.mockResolvedValue(host({ releaseVerifyCapable: true }));
    dispatchJobFindMany.mockImplementation(async (args: { where?: Record<string, unknown> }) => {
      const kind = args.where?.kind as { in?: string[] } | undefined;
      return kind?.in?.includes("RELEASE_VERIFY") ? [verifyJob("v1"), verifyJob("v2")] : [];
    });
    dispatchJobUpdateMany.mockResolvedValue({ count: 1 });
    // 実行中の確認（払い出し前）と、払い出し後の「最も早く取ったもの」の確認
    dispatchJobFindFirst.mockResolvedValueOnce(active).mockResolvedValue({ id: "v1" });
  }
  const claimedIds = () =>
    dispatchJobUpdateMany.mock.calls
      .map(([args]) => args as { where: { id?: string }; data: { status?: string } })
      .filter((args) => args.data.status === "CLAIMED")
      .map((args) => args.where.id);

  it("実行中が無ければ、QUEUEDが2件あっても1件だけ払い出す", async () => {
    setup(null);
    const jobs = await claimDispatchJobs({ hostName: "subpc", maxJobs: 0, now: NOW });
    expect(claimedIds()).toEqual(["v1"]);
    expect(jobs.filter((job) => job.kind === "RELEASE_VERIFY").map((job) => job.id)).toEqual(["v1"]);
  });

  it("同じホストで実行中なら払い出さない", async () => {
    setup({ id: "running" });
    await claimDispatchJobs({ hostName: "subpc", maxJobs: 0, now: NOW });
    expect(claimedIds()).toEqual([]);
  });
});

describe("レビュー指摘修正の払い出し（#4043）", () => {
  it("対応を申告したCodexホストだけにセッション枠内で配る", async () => {
    dispatchJobCount.mockResolvedValue(0);
    const requested: string[][] = [];
    dispatchJobFindMany.mockImplementation(async (args: { where?: Record<string, unknown> }) => {
      const kind = args.where?.kind as { in?: string[] } | undefined;
      if (kind?.in) requested.push(kind.in);
      return [];
    });
    dispatchHostFindUnique.mockResolvedValue(host({ reviewFixCapable: null, codexCapable: true }));
    await claimDispatchJobs({ hostName: "subpc", maxJobs: 1, now: NOW });
    expect(requested.flat()).not.toContain("REVIEW_FIX");
    requested.length = 0;
    dispatchHostFindUnique.mockResolvedValue(host({ reviewFixCapable: true, codexCapable: true }));
    await claimDispatchJobs({ hostName: "subpc", maxJobs: 0, now: NOW });
    expect(requested.flat()).not.toContain("REVIEW_FIX");
    requested.length = 0;
    await claimDispatchJobs({ hostName: "subpc", maxJobs: 1, now: NOW });
    expect(requested.flat()).toContain("REVIEW_FIX");
  });
});

// #4116。コードレビューはランナーが結果の到達を確かめてから終了を報告する
describe("reportDispatchJob のコードレビュー", () => {
  const RUNNING_JOB = {
    id: "job-cr",
    repositoryFullName: REPOSITORY,
    issueNumber: 4090,
    targetHost: "subpc",
    agent: "claude",
    kind: "CODE_REVIEW",
    status: "RUNNING",
    claimedByHost: "subpc",
    message: null,
    tmuxSessionName: "issue-deck-code-review-4090",
    exitCode: null,
    commandOutput: null,
    createdAt: NOW,
    claimedAt: NOW,
    startedAt: NOW,
    finishedAt: null,
  };

  beforeEach(() => {
    dispatchJobFindUnique.mockResolvedValue(RUNNING_JOB);
    dispatchJobUpdateMany.mockResolvedValue({ count: 1 });
  });

  it("実行上限で打ち切った報告はTIMEOUTとして記録する", async () => {
    await reportDispatchJob({
      jobId: "job-cr",
      hostName: "subpc",
      status: "failed",
      message: "実行上限（2700秒）に達したため打ち切りました。",
      exitCode: 124,
      timedOut: true,
      now: NOW,
    });
    expect(dispatchJobUpdateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "TIMEOUT", activeKey: null, exitCode: 124 }),
      }),
    );
  });

  // 通信断で生存報告が途絶えてTIMEOUTにされた後・旧版のpollerが起動時点でSUCCEEDEDにした後でも、
  // ランナーの終了報告（exitCodeあり）は実際の結末で上書きできる
  it("ランナーの終了報告は時間切れ・起動時点の成功の記録を上書きできる", async () => {
    await reportDispatchJob({
      jobId: "job-cr",
      hostName: "subpc",
      status: "succeeded",
      message: "レビュー結果の投稿を確認しました",
      exitCode: 0,
      now: NOW,
    });
    expect(dispatchJobUpdateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: {
          id: "job-cr",
          OR: [
            { status: { in: ["CLAIMED", "RUNNING"] } },
            { status: { in: ["TIMEOUT", "SUCCEEDED"] }, exitCode: null },
          ],
        },
        data: expect.objectContaining({ status: "SUCCEEDED", activeKey: null }),
      }),
    );
  });

  // 生存報告（exitCodeなし）は終わったジョブを生き返らせない
  it("生存報告は終了済みのジョブを上書きしない", async () => {
    await reportDispatchJob({
      jobId: "job-cr",
      hostName: "subpc",
      status: "running",
      message: "コードレビューを実行中です",
      now: NOW,
    });
    expect(dispatchJobUpdateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: { id: "job-cr", status: { in: ["CLAIMED", "RUNNING"] } },
      }),
    );
  });
});

describe("reportDispatchJob のリリース検証の工程（#4277）", () => {
  function mockJob(kind: string) {
    dispatchJobFindUnique.mockResolvedValue({
      id: "job-1",
      repositoryFullName: REPOSITORY,
      issueNumber: 4276,
      targetHost: "subpc",
      agent: "claude",
      kind,
      status: "RUNNING",
      claimedByHost: "subpc",
      message: null,
      tmuxSessionName: null,
      createdAt: NOW,
      claimedAt: NOW,
      startedAt: NOW,
      finishedAt: null,
    });
    dispatchJobUpdateMany.mockResolvedValue({ count: 1 });
  }
  const progressOf = () => dispatchJobUpdateMany.mock.calls.at(-1)?.[0].data.progress;

  it("統合検証の工程を検証して保存する", async () => {
    mockJob("RELEASE_VERIFY");
    await reportDispatchJob({
      jobId: "job-1",
      hostName: "subpc",
      status: "running",
      progress: { step: "test", plan: ["prepare", "merge", "test"], index: 2, command: "pnpm test", extra: "x" },
      now: NOW,
    });
    expect(progressOf()).toEqual({
      step: "test",
      plan: ["prepare", "merge", "test"],
      index: 2,
      command: "pnpm test",
      files: null,
    });
  });

  it("種別に合わない工程・リリース検証以外のジョブでは触らない", async () => {
    mockJob("RELEASE_REVIEW");
    await reportDispatchJob({ jobId: "job-1", hostName: "subpc", status: "running", progress: { step: "test" }, now: NOW });
    expect(progressOf()).toBeUndefined();

    mockJob("PR_REVIEW");
    await reportDispatchJob({ jobId: "job-1", hostName: "subpc", status: "running", progress: { step: "review" }, now: NOW });
    expect(progressOf()).toBeUndefined();
  });
});
