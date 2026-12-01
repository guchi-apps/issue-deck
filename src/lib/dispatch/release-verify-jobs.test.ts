import { beforeEach, describe, expect, it, vi } from "vitest";

const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const NOW = new Date("2026-10-10T12:00:00Z");

const hostFindMany = vi.fn();
const jobFindFirst = vi.fn();
const jobCreate = vi.fn();
const jobUpdateMany = vi.fn();
const verificationUpdateMany = vi.fn();
const settingFindUnique = vi.fn();
const jobFindUnique = vi.fn();
const jobCount = vi.fn();
const jobFindMany = vi.fn();
const verificationFindMany = vi.fn();
const candidateFindFirst = vi.fn();

vi.mock("@/lib/db", () => ({
  db: {
    dispatchHost: { findMany: hostFindMany },
    dispatchJob: { findMany: jobFindMany, findUnique: jobFindUnique, findFirst: jobFindFirst, create: jobCreate, updateMany: jobUpdateMany, count: jobCount },
    releaseCandidate: { findFirst: candidateFindFirst },
    releaseVerification: { findMany: verificationFindMany, updateMany: verificationUpdateMany },
    appSetting: { findUnique: settingFindUnique },
  },
}));
vi.mock("@/lib/dispatch/jobs", () => ({ expireStaleDispatchJobs: vi.fn().mockResolvedValue(0) }));
vi.mock("@/lib/dispatch/wake-notify", () => ({ notifyDispatchHostWake: vi.fn() }));

const { classifyIntegrationFailure } = await import("@/lib/release-fix-series");
const { RELEASE_VERIFICATION_REPOS } = await import("@/lib/release-verification-config");
const {
  applyReleaseVerifyReport,
  buildReleaseVerifyActiveKey,
  recoverLostIntegrationRetries,
  requestReleaseVerifyJob,
  retryReleaseVerifyJob,
  saveReleaseVerifyReport,
} = await import("./release-verify-jobs");

const target = { repoFullName: "guchi-apps/issue-deck", prNumber: 9, baseSha: BASE, headSha: HEAD };
const host = (overrides = {}) => ({
  name: "subpc",
  lastSeenAt: NOW,
  releaseVerifyCapable: true,
  repositories: JSON.stringify(["guchi-apps/issue-deck"]),
  ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  verificationUpdateMany.mockResolvedValue({ count: 1 });
  jobFindFirst.mockResolvedValue(null);
  jobUpdateMany.mockResolvedValue({ count: 0 });
  settingFindUnique.mockResolvedValue(null);
});

describe("buildReleaseVerifyActiveKey", () => {
  it("リポジトリ・PR・base・head・種別を含む", () => {
    expect(buildReleaseVerifyActiveKey(target, "integration")).toBe(
      `release_verify:guchi-apps/issue-deck#9@${BASE}:${HEAD}:integration`,
    );
  });
});

describe("requestReleaseVerifyJob", () => {
  it("台帳に無いリポジトリは対象外にせず、設定不足としてfailedで記録する", async () => {
    const result = await requestReleaseVerifyJob({ ...target, repoFullName: "guchi-apps/other" }, NOW);
    expect(result).toMatchObject({ ok: false, rejection: "not_configured" });
    expect(jobCreate).not.toHaveBeenCalled();
    expect(verificationUpdateMany.mock.calls[0][0].data).toMatchObject({ state: "failed" });
  });

  it("前提が未整備のリポジトリはジョブを積まず、failedで理由を残す", async () => {
    const repo = "guchi-apps/gap-fixture";
    (RELEASE_VERIFICATION_REPOS as Record<string, unknown>)[repo] = {
      enforced: false,
      integrationCommands: ["npm ci"],
      setupGaps: ["テスト用の前提不足"],
    };
    try {
      const result = await requestReleaseVerifyJob({ ...target, repoFullName: repo }, NOW);
      expect(result).toMatchObject({ ok: false, rejection: "not_configured" });
      expect(jobCreate).not.toHaveBeenCalled();
      expect(verificationUpdateMany.mock.calls[0][0].data).toMatchObject({ state: "failed" });
    } finally {
      delete (RELEASE_VERIFICATION_REPOS as Record<string, unknown>)[repo];
    }
  });

  it("前提不足の無いasset-managerは静的に止まらず、検証ジョブを積める", async () => {
    hostFindMany.mockResolvedValue([host({ repositories: JSON.stringify(["guchi-apps/asset-manager"]) })]);
    jobCreate.mockResolvedValue({ id: "job1" });
    const result = await requestReleaseVerifyJob({ ...target, repoFullName: "guchi-apps/asset-manager" }, NOW);
    expect(result).not.toMatchObject({ rejection: "not_configured" });
    expect(jobCreate).toHaveBeenCalled();
  });

  it("MySQLを要る検証は、macminiにも積める（#5564。requiredHostsで固定しない）", async () => {
    hostFindMany.mockResolvedValue([host({ name: "macmini", repositories: JSON.stringify(["guchi-apps/asset-manager"]) })]);
    jobCreate.mockResolvedValue({ id: "job2" });
    const result = await requestReleaseVerifyJob({ ...target, repoFullName: "guchi-apps/asset-manager" }, NOW);
    expect(result).toMatchObject({ ok: true, outcome: "queued" });
    expect(jobCreate).toHaveBeenCalled();
  });

  it("設定の実行ホスト（#5721）があれば、DeskMiniより先にそのホストへ積む", async () => {
    hostFindMany.mockResolvedValue([host(), host({ name: "macmini" })]);
    settingFindUnique.mockResolvedValue({ releaseReviewHost: "macmini", releaseReviewHostFallback: true });
    jobCreate.mockResolvedValue({ id: "j3" });
    await requestReleaseVerifyJob(target, NOW);
    expect(jobCreate.mock.calls[0][0].data).toMatchObject({ targetHost: "macmini" });
  });

  it("設定の実行ホストが使えず「実行しない」なら、積まずに理由付きのfailedを残す（#5721）", async () => {
    hostFindMany.mockResolvedValue([host()]);
    settingFindUnique.mockResolvedValue({ releaseReviewHost: "macmini", releaseReviewHostFallback: false });
    const result = await requestReleaseVerifyJob(target, NOW);
    expect(result).toMatchObject({ ok: false, rejection: "no_host" });
    expect(jobCreate).not.toHaveBeenCalled();
    expect(verificationUpdateMany.mock.calls[0][0].data).toMatchObject({ state: "failed" });
    expect(verificationUpdateMany.mock.calls[0][0].data.message).toContain("Mac mini");
  });

  it("根拠付きの対象外（アーカイブ等）だけがnot_applicableになる", async () => {
    const result = await requestReleaseVerifyJob({ ...target, repoFullName: "guchi-apps/trainroute" }, NOW);
    expect(result).toMatchObject({ ok: true, outcome: "not_applicable" });
    expect(jobCreate).not.toHaveBeenCalled();
    expect(verificationUpdateMany.mock.calls[0][0].data).toMatchObject({ state: "not_applicable" });
  });

  it("対応ホストへ積み、古い対象の待機中ジョブを取り消す", async () => {
    hostFindMany.mockResolvedValue([host()]);
    jobCreate.mockResolvedValue({ id: "j1", targetHost: "subpc" });
    const result = await requestReleaseVerifyJob(target, NOW);
    expect(result).toMatchObject({ ok: true, outcome: "queued" });
    expect(jobCreate.mock.calls[0][0].data).toMatchObject({
      kind: "RELEASE_VERIFY",
      prNumber: 9,
      baseSha: BASE,
      headSha: HEAD,
      issueNumber: 9,
    });
    expect(jobUpdateMany.mock.calls[0][0].data.status).toBe("CANCELED");
  });

  it("同じ対象の未完了ジョブがあれば積まない", async () => {
    jobFindFirst.mockResolvedValue({ id: "j0" });
    const result = await requestReleaseVerifyJob(target, NOW);
    expect(result).toMatchObject({ ok: true, outcome: "already_queued" });
    expect(jobCreate).not.toHaveBeenCalled();
  });

  it("対応ホストが無ければfailedで記録して断る", async () => {
    hostFindMany.mockResolvedValue([host({ releaseVerifyCapable: null })]);
    const result = await requestReleaseVerifyJob(target, NOW);
    expect(result).toMatchObject({ ok: false, rejection: "no_host" });
    expect(verificationUpdateMany.mock.calls[0][0].data).toMatchObject({ state: "failed" });
  });
});

describe("applyReleaseVerifyReport", () => {
  const job = { repositoryFullName: target.repoFullName, prNumber: 9, baseSha: BASE, headSha: HEAD };

  it("完走して結果が付いていればその状態を記録する", async () => {
    await applyReleaseVerifyReport(job, "succeeded", null, { state: "passed", summary: "ok", unverifiedScope: "Mac" });
    expect(verificationUpdateMany.mock.calls[0][0]).toMatchObject({
      where: { ...target, kind: "integration" },
      data: { state: "passed", unverifiedScope: "Mac" },
    });
  });

  it("macの結果があれば統合検証とは別のkind=macの記録にし、統合検証の記録は変えない（#4366）", async () => {
    await applyReleaseVerifyReport(job, "succeeded", null, {
      state: "passed",
      summary: "ok",
      mac: { state: "needs_check", summary: "未接続", unverifiedScope: "Macへ接続できません" },
    });
    const calls = verificationUpdateMany.mock.calls.map(([arg]) => arg);
    expect(calls.map((c) => c.where.kind)).toEqual(["mac", "integration"]);
    expect(calls[0].data).toMatchObject({ state: "needs_check", unverifiedScope: "Macへ接続できません" });
    expect(calls[1].data).toMatchObject({ state: "passed" });
  });

  it("macを送らない旧版のランナーでは、macの記録を作らない", async () => {
    await applyReleaseVerifyReport(job, "succeeded", null, { state: "passed" });
    expect(verificationUpdateMany.mock.calls.map(([arg]) => arg.where.kind)).toEqual(["integration"]);
  });

  it("結果の無い成功はfailedにする", async () => {
    await applyReleaseVerifyReport(job, "succeeded", null, undefined);
    expect(verificationUpdateMany.mock.calls[0][0].data.state).toBe("failed");
  });

  it("失敗の報告はfailedで記録する", async () => {
    await applyReleaseVerifyReport(job, "failed", "落ちた", { state: "passed" });
    expect(verificationUpdateMany.mock.calls[0][0].data).toMatchObject({ state: "failed", message: "落ちた" });
  });

  it("skippedは、結果の出ていない記録だけを失敗にする（#5809）", async () => {
    await applyReleaseVerifyReport(job, "skipped", "同じ対象の統合検証が既に動いています: s", null);
    const [arg] = verificationUpdateMany.mock.calls[0];
    expect(arg.where).toEqual({ ...target, kind: "integration", state: { in: ["waiting", "running"] } });
    expect(arg.data.state).toBe("failed");
    expect(classifyIntegrationFailure(arg.data.message)).toBe("execution");
  });
});

describe("saveReleaseVerifyReport（#5778）", () => {
  const stored = {
    kind: "RELEASE_VERIFY",
    claimedByHost: "subpc",
    status: "RUNNING",
    repositoryFullName: target.repoFullName,
    prNumber: 9,
    baseSha: BASE,
    headSha: HEAD,
  };
  const save = () => saveReleaseVerifyReport("job-1", "subpc", "succeeded", null, { state: "passed" });

  it("担当ホストの未終了ジョブなら保存し、保存の失敗は呼び出し元へ投げる", async () => {
    jobFindUnique.mockResolvedValue(stored);
    await save();
    expect(verificationUpdateMany.mock.calls[0][0].data).toMatchObject({ state: "passed" });
    verificationUpdateMany.mockRejectedValue(new Error("db down"));
    await expect(save()).rejects.toThrow("db down");
  });

  it.each([
    ["別の種別", { kind: "RELEASE_REVIEW" }],
    ["別のホスト", { claimedByHost: "other" }],
    ["時間切れで終了済み", { status: "TIMEOUT" }],
  ])("%sのジョブでは保存しない", async (_label, overrides) => {
    jobFindUnique.mockResolvedValue({ ...stored, ...overrides });
    await save();
    expect(verificationUpdateMany).not.toHaveBeenCalled();
  });
});

describe("実行先の問題の失敗は1回だけやり直す（#5784）", () => {
  const stored = {
    kind: "RELEASE_VERIFY",
    claimedByHost: "subpc",
    status: "RUNNING",
    repositoryFullName: target.repoFullName,
    prNumber: 9,
    baseSha: BASE,
    headSha: HEAD,
  };
  const timedOut = { state: "failed", summary: "Test timed out in 5000ms." };
  const save = (body: unknown = timedOut) => saveReleaseVerifyReport("job-1", "subpc", "succeeded", null, body);
  const retry = { target, status: "succeeded" as const, message: null, body: timedOut };
  const states = () => verificationUpdateMany.mock.calls.map(([arg]) => arg.data.state);

  beforeEach(() => {
    jobFindUnique.mockResolvedValue(stored);
    jobCount.mockResolvedValue(1);
    candidateFindFirst.mockResolvedValue({ id: "c1" });
  });

  it("全自動の候補の初回は失敗を記録せず、やり直す内容を返す", async () => {
    expect(await save()).toEqual(retry);
    expect(verificationUpdateMany).not.toHaveBeenCalled();
  });

  it.each([
    ["2回目の失敗", () => jobCount.mockResolvedValue(2), timedOut],
    ["全自動でない・停止した候補", () => candidateFindFirst.mockResolvedValue(null), timedOut],
    ["コードの失敗", () => {}, { state: "failed", summary: "テストが失敗しました" }],
  ])("%sは従来どおり記録する", async (_label, arrange, body) => {
    arrange();
    expect(await save(body)).toBeNull();
    expect(states()).toEqual(["failed"]);
  });

  it("記録をwaitingへ戻してから積み直す（#5809）", async () => {
    hostFindMany.mockResolvedValue([host({ lastSeenAt: new Date() })]);
    jobCreate.mockResolvedValue({ id: "j2", targetHost: "subpc" });
    await retryReleaseVerifyJob(retry, true);
    expect(jobCreate).toHaveBeenCalledTimes(1);
    expect(states()).toEqual(["waiting"]);
    expect(verificationUpdateMany.mock.invocationCallOrder[0]).toBeLessThan(jobCreate.mock.invocationCallOrder[0]);
  });

  it("やり直しジョブが見送られたら、失敗を記録して待ちを残さない（#5809）", async () => {
    jobCount.mockResolvedValue(2);
    expect(await saveReleaseVerifyReport("job-2", "subpc", "skipped", "見送り", undefined)).toBeNull();
    expect(states()).toEqual(["failed"]);
  });

  it("積み直せなければ元の失敗を記録する", async () => {
    hostFindMany.mockResolvedValue([]);
    await retryReleaseVerifyJob(retry, true);
    expect(jobCreate).not.toHaveBeenCalled();
    expect(verificationUpdateMany.mock.calls.at(-1)![0].data).toMatchObject({ state: "failed", summary: "Test timed out in 5000ms." });
  });

  it("元のジョブを終了できなかったときも、積まずに失敗を記録する", async () => {
    await retryReleaseVerifyJob(retry, false);
    expect(jobCreate).not.toHaveBeenCalled();
    expect(states()).toEqual(["failed"]);
  });
});

describe("やり直しの取り残しを復旧する（#5808）", () => {
  const finished = (overrides = {}) => ({
    status: "FAILED",
    activeKey: null,
    finishedAt: new Date(NOW.getTime() - 10 * 60 * 1000),
    message: "tmux: セッションを作れませんでした",
    ...overrides,
  });
  const lastData = () => verificationUpdateMany.mock.calls.at(-1)![0].data;

  beforeEach(() => {
    verificationFindMany.mockResolvedValue([target]);
    jobFindMany.mockResolvedValue([finished()]);
    candidateFindFirst.mockResolvedValue({ id: "rc-1" });
  });

  it("最近更新された記録だけを、未完了の統合検証から探す", async () => {
    jobFindMany.mockResolvedValue([]);
    await recoverLostIntegrationRetries(NOW);
    const { where } = verificationFindMany.mock.calls[0][0];
    expect(where).toMatchObject({ kind: "integration", state: { in: ["waiting", "running"] } });
    expect(where.updatedAt.lt).toEqual(new Date(NOW.getTime() - 5 * 60 * 1000));
  });

  it("全自動の候補でジョブが1件だけなら、記録を戻して積み直す", async () => {
    hostFindMany.mockResolvedValue([host({ lastSeenAt: new Date() })]);
    jobCreate.mockResolvedValue({ id: "j2", targetHost: "subpc" });
    expect(await recoverLostIntegrationRetries(NOW)).toEqual([{ target, action: "requeued" }]);
    expect(jobCreate).toHaveBeenCalledTimes(1);
    expect(verificationUpdateMany.mock.calls[0][0].data).toMatchObject({ state: "waiting" });
  });

  it("積み直せる実行先が無ければ、その理由で失敗として記録する", async () => {
    hostFindMany.mockResolvedValue([]);
    expect(await recoverLostIntegrationRetries(NOW)).toEqual([{ target, action: "settled" }]);
    expect(jobCreate).not.toHaveBeenCalled();
    expect(lastData()).toMatchObject({ state: "failed" });
  });

  it("積み直しの途中でDBが落ちても、元の失敗を添えて失敗にする", async () => {
    hostFindMany.mockRejectedValue(new Error("db down"));
    expect(await recoverLostIntegrationRetries(NOW)).toEqual([{ target, action: "failed" }]);
    expect(lastData().state).toBe("failed");
    expect(classifyIntegrationFailure(lastData().message)).toBe("execution");
    expect(verificationUpdateMany.mock.calls.at(-1)![0].where.state).toEqual({ in: ["waiting", "running"] });
  });

  it.each([
    ["全自動でない候補", () => candidateFindFirst.mockResolvedValue(null)],
    ["2回目のジョブ", () => jobFindMany.mockResolvedValue([finished(), finished()])],
  ])("%sは積み直さず失敗にする", async (_label, arrange) => {
    arrange();
    expect(await recoverLostIntegrationRetries(NOW)).toEqual([{ target, action: "failed" }]);
    expect(jobCreate).not.toHaveBeenCalled();
    expect(lastData().message).toContain("tmux: セッションを作れませんでした");
  });

  it.each([
    ["ジョブが無い（未依頼）", []],
    ["動いているジョブがある", [finished({ activeKey: "k", status: "QUEUED", finishedAt: null })]],
    ["時間切れで終わった", [finished({ status: "TIMEOUT" })]],
    ["終わって間もない", [finished({ finishedAt: new Date(NOW.getTime() - 60 * 1000) })]],
  ])("%sときは触らない", async (_label, jobs) => {
    jobFindMany.mockResolvedValue(jobs);
    expect(await recoverLostIntegrationRetries(NOW)).toEqual([]);
    expect(verificationUpdateMany).not.toHaveBeenCalled();
    expect(jobCreate).not.toHaveBeenCalled();
  });
});
