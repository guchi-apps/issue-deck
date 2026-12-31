import { beforeEach, describe, expect, it, vi } from "vitest";

const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const NOW = new Date("2026-10-10T12:00:00Z");

const hostFindMany = vi.fn();
const jobFindFirst = vi.fn();
const jobCreate = vi.fn();
const jobUpdateMany = vi.fn();
const verificationUpdateMany = vi.fn();
const verificationFindFirst = vi.fn();
const settingFindUnique = vi.fn();
const hostFindUnique = vi.fn();
const publicationFindFirst = vi.fn();

vi.mock("@/lib/db", () => ({
  db: {
    dispatchHost: { findMany: hostFindMany, findUnique: hostFindUnique },
    dispatchJob: { findFirst: jobFindFirst, create: jobCreate, updateMany: jobUpdateMany },
    releaseVerification: { updateMany: verificationUpdateMany, findFirst: verificationFindFirst },
    appSetting: { findUnique: settingFindUnique },
    publication: { findFirst: publicationFindFirst },
  },
}));
vi.mock("@/lib/dispatch/jobs", () => ({ expireStaleDispatchJobs: vi.fn().mockResolvedValue(0) }));
vi.mock("@/lib/dispatch/wake-notify", () => ({ notifyDispatchHostWake: vi.fn() }));

const { applyReleaseReviewReport, buildReleaseReviewActiveKey, requestReleaseReviewJob, rerunReleaseReviewJob } = await import(
  "./release-review-jobs"
);

const target = { repoFullName: "guchi-apps/issue-deck", prNumber: 9, baseSha: BASE, headSha: HEAD };
const host = (overrides = {}) => ({
  name: "subpc",
  lastSeenAt: NOW,
  releaseReviewCapable: true,
  codexCapable: true,
  repositories: JSON.stringify(["guchi-apps/issue-deck"]),
  ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  verificationUpdateMany.mockResolvedValue({ count: 1 });
  verificationFindFirst.mockResolvedValue(null);
  jobFindFirst.mockResolvedValue(null);
  jobUpdateMany.mockResolvedValue({ count: 0 });
  settingFindUnique.mockResolvedValue({ appAiModelReasoning: "claude-opus-5-6", aiExecutionProvider: "claude" });
  hostFindUnique.mockResolvedValue({ checkoutStartedCommit: null });
  publicationFindFirst.mockResolvedValue(null);
});

describe("requestReleaseReviewJob", () => {
  it("設定の担当（opus）で積み、古い待機中ジョブを取り消す", async () => {
    hostFindMany.mockResolvedValue([host()]);
    jobCreate.mockResolvedValue({ id: "j1", targetHost: "subpc" });
    const result = await requestReleaseReviewJob(target, NOW);
    expect(result).toMatchObject({ ok: true, outcome: "queued" });
    expect(jobCreate.mock.calls[0][0].data).toMatchObject({
      kind: "RELEASE_REVIEW",
      agent: "claude",
      claudeModel: "opus",
      activeKey: buildReleaseReviewActiveKey(target),
      issueNumber: 9,
    });
    expect(jobUpdateMany.mock.calls[0][0].data.status).toBe("CANCELED");
  });

  it("公開の確認で選んだAIは、設定より優先する（#6788）", async () => {
    publicationFindFirst.mockResolvedValue({ reviewModel: "codex:gpt-6.2-sol" });
    hostFindMany.mockResolvedValue([host()]);
    jobCreate.mockResolvedValue({ id: "j1", targetHost: "subpc" });
    await requestReleaseReviewJob(target, NOW);
    expect(jobCreate.mock.calls[0][0].data).toMatchObject({ agent: "codex", codexModel: "gpt-6.2-sol", claudeModel: null });
  });

  it("担当がCodexなら、Codex未対応のホストには積まない", async () => {
    settingFindUnique.mockResolvedValue({ appAiModelReasoning: "gpt-6-sol" });
    hostFindMany.mockResolvedValue([host({ codexCapable: false })]);
    const result = await requestReleaseReviewJob(target, NOW);
    expect(result).toMatchObject({ ok: false, rejection: "no_host" });
    expect(verificationUpdateMany.mock.calls[0][0]).toMatchObject({ data: { state: "failed" } });
  });

  it("対応ホストが無ければai_reviewをfailedで記録する", async () => {
    hostFindMany.mockResolvedValue([host({ releaseReviewCapable: null })]);
    await requestReleaseReviewJob(target, NOW);
    expect(verificationUpdateMany.mock.calls[0][0].where).toMatchObject({ kind: "ai_review" });
  });

  it("自動再評価（#4664）: 指定したホストにだけ積む", async () => {
    hostFindMany.mockResolvedValue([host({ name: "a-host" }), host({ name: "verify-host" })]);
    jobCreate.mockImplementation(({ data }) => Promise.resolve({ id: "j1", ...data }));
    const result = await requestReleaseReviewJob(target, NOW, { requiredHost: "verify-host", recordNoHost: false });
    expect(result).toMatchObject({ ok: true, outcome: "queued" });
    expect(jobCreate.mock.calls[0][0].data.targetHost).toBe("verify-host");
  });

  it("自動再評価（#4664）: 指定ホストが不適格なら、有効な結果を失敗で上書きせずに見送る", async () => {
    hostFindMany.mockResolvedValue([host({ name: "a-host" }), host({ name: "verify-host", releaseReviewCapable: false })]);
    const result = await requestReleaseReviewJob(target, NOW, { requiredHost: "verify-host", recordNoHost: false });
    expect(result).toMatchObject({ ok: false, rejection: "no_host" });
    expect(jobCreate).not.toHaveBeenCalled();
    expect(verificationUpdateMany).not.toHaveBeenCalled();
  });

  it("統合検証の完了後の開始（#4763）: 優先ホストが適格ならそこへ、不適格なら既定の先頭へ積む", async () => {
    hostFindMany.mockResolvedValue([host({ name: "a-host" }), host({ name: "verify-host" })]);
    jobCreate.mockImplementation(({ data }) => Promise.resolve({ id: "j1", ...data }));
    await requestReleaseReviewJob(target, NOW, { preferredHost: "verify-host" });
    expect(jobCreate.mock.calls[0][0].data.targetHost).toBe("verify-host");

    hostFindMany.mockResolvedValue([host({ name: "a-host" }), host({ name: "verify-host", releaseReviewCapable: false })]);
    await requestReleaseReviewJob(target, NOW, { preferredHost: "verify-host" });
    expect(jobCreate.mock.calls[1][0].data.targetHost).toBe("a-host");
  });

  it("優先指定が無ければ、名前順で先のMac miniよりDeskMiniに積む（#5657）", async () => {
    hostFindMany.mockResolvedValue([host({ name: "macmini" }), host({ name: "subpc" })]);
    jobCreate.mockImplementation(({ data }) => Promise.resolve({ id: "j1", ...data }));
    await requestReleaseReviewJob(target, NOW);
    expect(jobCreate.mock.calls[0][0].data.targetHost).toBe("subpc");

    await requestReleaseReviewJob(target, NOW, { preferredHost: "offline-host" });
    expect(jobCreate.mock.calls[1][0].data.targetHost).toBe("subpc");
  });

  it.each([
    ["オフライン", { lastSeenAt: new Date(0) }],
    ["未対応", { releaseReviewCapable: false }],
    ["リポジトリ未登録", { repositories: JSON.stringify([]) }],
  ])("DeskMiniが%sなら他のホストに積む（#5657）", async (_label, overrides) => {
    hostFindMany.mockResolvedValue([host({ name: "macmini" }), host({ name: "subpc", ...overrides })]);
    jobCreate.mockImplementation(({ data }) => Promise.resolve({ id: "j1", ...data }));
    await requestReleaseReviewJob(target, NOW);
    expect(jobCreate.mock.calls[0][0].data.targetHost).toBe("macmini");
  });

  it("同じ対象の未完了ジョブがあれば積まない", async () => {
    jobFindFirst.mockResolvedValue({ id: "j0" });
    expect(await requestReleaseReviewJob(target, NOW)).toMatchObject({ outcome: "already_queued" });
    expect(jobCreate).not.toHaveBeenCalled();
  });
});

describe("applyReleaseReviewReport", () => {
  const job = { repositoryFullName: target.repoFullName, prNumber: 9, baseSha: BASE, headSha: HEAD, agent: "claude", claudeModel: "opus" };

  it("指摘ありはneeds_checkで、担当AIと対象SHAを残す", async () => {
    await applyReleaseReviewReport(job, "succeeded", null, {
      state: "passed",
      findings: [{ title: "退行", severity: "high" }],
    });
    const arg = verificationUpdateMany.mock.calls[0][0];
    expect(arg.where).toMatchObject({ ...target, kind: "ai_review" });
    expect(arg.data).toMatchObject({ state: "needs_check", agent: "claude:opus" });
    expect(arg.data.findings).toMatchObject({ targetHeadSha: HEAD, targetBaseSha: BASE });
  });

  it("結果の無い成功はfailed", async () => {
    await applyReleaseReviewReport(job, "succeeded", null, undefined);
    expect(verificationUpdateMany.mock.calls[0][0].data.state).toBe("failed");
  });

  it("失敗の診断は対象SHA付きで残し、報告の本文のSHAは使わない（#4300）", async () => {
    await applyReleaseReviewReport(job, "failed", "全体レビューを完走できませんでした", {
      diagnostic: { cause: "timeout", stage: "review", exitCode: 124, excerpt: "Bearer abcdef1234567890", targetHeadSha: "x" },
    });
    const data = verificationUpdateMany.mock.calls[0][0].data;
    expect(data.state).toBe("failed");
    expect(data.findings.diagnostic).toMatchObject({ cause: "timeout", targetHeadSha: HEAD, targetBaseSha: BASE });
    expect(data.findings.diagnostic.excerpt).not.toContain("abcdef1234567890");
  });

  it("診断の無い失敗（古い実行側）は旧診断を持ち越さず、指摘も残さない", async () => {
    await applyReleaseReviewReport(job, "failed", "失敗", undefined);
    const data = verificationUpdateMany.mock.calls[0][0].data;
    expect(data.state).toBe("failed");
    expect(JSON.stringify(data.findings)).not.toContain("targetHeadSha");
  });

  it("結果を記録するとき、再実行で退避したpreviousRunを引き継ぐ（#4632）", async () => {
    const previousRun = { state: "needs_check", at: "2026-10-13T09:00:00.000Z", unverifiedScope: "x", summary: null };
    verificationFindFirst.mockResolvedValue({ findings: { previousRun } });
    await applyReleaseReviewReport(job, "failed", "失敗", { diagnostic: { cause: "unknown" } });
    expect(verificationUpdateMany.mock.calls[0][0].data.findings).toMatchObject({ previousRun });
  });

  it("別PRの結果を引き継がなかった理由（#5956）も結果へ持ち越す", async () => {
    const reuseSkipped = { prNumber: 5771, reason: "PR #5771の全体レビューは担当・モデルが違います" };
    verificationFindFirst.mockResolvedValue({ findings: { reuseSkipped } });
    await applyReleaseReviewReport(job, "failed", "失敗", { diagnostic: { cause: "unknown" } });
    expect(verificationUpdateMany.mock.calls[0][0].data.findings).toMatchObject({ reuseSkipped });
  });

  it("自動再評価の印（#4664）も結果へ引き継ぎ、同じ証跡で繰り返さない", async () => {
    const autoReevaluation = { integrationAt: "2026-10-16T05:25:00.000Z", requestedAt: "2026-10-16T05:25:10.000Z" };
    verificationFindFirst.mockResolvedValue({ findings: { autoReevaluation } });
    await applyReleaseReviewReport(job, "succeeded", null, { state: "passed", findings: [] });
    expect(verificationUpdateMany.mock.calls[0][0].data.findings).toMatchObject({ autoReevaluation });
  });

  it("skippedは、記録がwaitingでなければ何も書かない", async () => {
    verificationFindFirst.mockResolvedValue({ state: "needs_check", updatedAt: NOW });
    expect(await applyReleaseReviewReport(job, "skipped", null, null)).toBe(false);
    expect(verificationUpdateMany).not.toHaveBeenCalled();
  });

  it("skippedで記録がwaitingのまま取り残されるなら、実行障害のfailedにする（#5707）", async () => {
    const continuation = { count: 1, pendingBatches: 3, host: "subpc", requestedAt: NOW.toISOString() };
    verificationFindFirst.mockResolvedValue({ state: "waiting", updatedAt: NOW, findings: { continuation } });
    const message = "同じ対象の全体レビューが既に動いています: issue-deck-release-review-9-aaaaaaaaaaaa";
    expect(await applyReleaseReviewReport(job, "skipped", message, null)).toBe(false);
    const arg = verificationUpdateMany.mock.calls[0][0];
    // 待機中のまま別の結果が入っていれば上書きしない
    expect(arg.where).toMatchObject({ ...target, kind: "ai_review", state: "waiting", updatedAt: NOW });
    expect(arg.data.state).toBe("failed");
    expect(arg.data.message).toContain(message);
    // 指摘0件の失敗（完了系列が1回だけ自動で再実行できる）。続きの印は持ち越す
    expect(arg.data.findings.findings).toBeUndefined();
    expect(arg.data.findings).toMatchObject({ continuation, diagnostic: { cause: "unknown", targetHeadSha: HEAD } });
  });

  it("skippedでも、同じ対象の未完了ジョブがあれば（その実行が報告する）触らない", async () => {
    verificationFindFirst.mockResolvedValue({ state: "waiting", updatedAt: NOW });
    jobFindFirst.mockResolvedValue({ id: "j9" });
    await applyReleaseReviewReport(job, "skipped", "x", null);
    expect(verificationUpdateMany).not.toHaveBeenCalled();
  });
});

describe("applyReleaseReviewReport の続きの自動投入（#5702）", () => {
  const job = {
    repositoryFullName: target.repoFullName,
    prNumber: 9,
    baseSha: BASE,
    headSha: HEAD,
    agent: "codex",
    codexModel: "m",
    claimedByHost: "subpc",
  };
  const partial = (pendingBatches: number, rerunBatches = 8) => ({
    state: "passed",
    findings: [],
    // 残りがある部分結果は、未確認のファイル（b.ts）を持つ
    totalFiles: pendingBatches > 0 ? 2 : 1,
    targetFiles: pendingBatches > 0 ? ["a.ts", "b.ts"] : ["a.ts"],
    fileReviews: [{ file: "a.ts", status: "reviewed", evidence: "読んだ" }],
    batches: pendingBatches + rerunBatches,
    pendingBatches,
    reusedBatches: 0,
    rerunBatches,
  });

  // 続きは報告の処理の時刻（現在時刻）で積むので、ホストは今オンラインにしておく
  const live = (name: string) => host({ name, lastSeenAt: new Date() });

  // 記録の読み取りは、現候補の判定（自分の行・より新しい別SHAの行）と、引き継ぐfindingsの読み取りに分かれる
  const records = ({ findings = null, newer = false }: { findings?: unknown; newer?: boolean } = {}) => {
    verificationFindFirst.mockImplementation(({ where, select }) => {
      if (where.createdAt) return Promise.resolve(newer ? { id: "newer" } : null);
      if (select?.createdAt) return Promise.resolve({ createdAt: NOW });
      if (select?.updatedAt) return Promise.resolve({ updatedAt: NOW });
      return Promise.resolve(findings ? { findings } : null);
    });
  };
  beforeEach(() => records());

  it("残りバッチがあれば、報告したホストにだけ続きを積み、印を残す", async () => {
    hostFindMany.mockResolvedValue([live("macmini"), live("subpc")]);
    jobCreate.mockResolvedValue({ id: "j3", targetHost: "subpc" });
    await applyReleaseReviewReport(job, "succeeded", null, partial(3));
    expect(jobCreate).toHaveBeenCalledTimes(1);
    expect(jobCreate.mock.calls[0][0].data).toMatchObject({ targetHost: "subpc", kind: "RELEASE_REVIEW" });
    // 部分結果を確定結果として記録せず、waitingのまま続ける（#5707）。書き込みは1回だけ
    expect(verificationUpdateMany).toHaveBeenCalledTimes(1);
    const arg = verificationUpdateMany.mock.calls[0][0];
    expect(arg.data.state).toBe("waiting");
    expect(arg.data.findings.continuation).toMatchObject({ count: 1, pendingBatches: 3, host: "subpc" });
    // 未確認範囲つきの`passed`（画面・ゲートは`needs_check`へ読み替える）を、現在の結果ではなく履歴として持つ
    expect(arg.data.findings.previousRun).toMatchObject({ state: "passed" });
    expect(arg.data.findings.previousRun.unverifiedScope).toContain("自動で続きから確認します");
    expect(arg.data.summary).toBeNull();
    // 続きのジョブが先に報告して記録が更新されていれば上書きしない
    expect(arg.where).toMatchObject({ updatedAt: NOW });
    // 続きは対象が替わっていないので、他のジョブを取り消さない（#5706）
    expect(jobUpdateMany).not.toHaveBeenCalled();
  });

  it("続きは、途中で設定を変えても始めたジョブの担当・モデルで積む（#5762）", async () => {
    settingFindUnique.mockResolvedValue({ releaseReviewAgent: "claude", releaseReviewClaudeModel: "opus" });
    hostFindMany.mockResolvedValue([live("subpc")]);
    jobCreate.mockResolvedValue({ id: "j3", targetHost: "subpc" });
    await applyReleaseReviewReport({ ...job, codexModel: "gpt-6.1-terra" }, "succeeded", null, partial(3));
    expect(jobCreate.mock.calls[0][0].data).toMatchObject({ agent: "codex", codexModel: "gpt-6.1-terra", claudeModel: null });
  });

  it("続きを積むとき、自動再評価・自動再実行の印は持ち越す（#5707）", async () => {
    hostFindMany.mockResolvedValue([live("subpc")]);
    jobCreate.mockResolvedValue({ id: "j3", targetHost: "subpc" });
    const autoRerun = { requestedAt: NOW.toISOString() };
    const previousRun = { state: "failed", at: NOW.toISOString(), unverifiedScope: null, summary: null };
    records({ findings: { autoRerun, previousRun } });
    await applyReleaseReviewReport(job, "succeeded", null, partial(3));
    const findings = verificationUpdateMany.mock.calls[0][0].data.findings;
    expect(findings.autoRerun).toEqual(autoRerun);
    expect(findings.previousRun.at).not.toBe(previousRun.at);
  });

  it("新しいheadのレビューが待機中に旧headの部分結果が届いても、続きを積まず新しいジョブを取り消さない（#5706）", async () => {
    hostFindMany.mockResolvedValue([live("subpc")]);
    records({ newer: true });
    expect(await applyReleaseReviewReport(job, "succeeded", null, partial(3))).toBe(true);
    expect(jobCreate).not.toHaveBeenCalled();
    expect(jobUpdateMany).not.toHaveBeenCalled();
    // 旧headの結果は旧headの行に記録するだけで、waitingへ戻さない
    expect(verificationUpdateMany).toHaveBeenCalledTimes(1);
    expect(verificationUpdateMany.mock.calls[0][0].where).toMatchObject({ headSha: HEAD });
  });

  it("報告したホストが使えなければ積まず、記録を失敗で上書きしない", async () => {
    hostFindMany.mockResolvedValue([live("macmini")]);
    await applyReleaseReviewReport(job, "succeeded", null, partial(3));
    expect(jobCreate).not.toHaveBeenCalled();
    expect(verificationUpdateMany).toHaveBeenCalledTimes(1);
    // 見送ったときは、自動で続くと案内しない（#5705）
    const { unverifiedScope } = verificationUpdateMany.mock.calls[0][0].data;
    expect(unverifiedScope).toContain("自動では続きません（再実行してください）");
    expect(unverifiedScope).not.toContain("自動で続きから");
  });

  it("直前の続きから残りが減っていなければ積まない（進捗の無い反復を止める）", async () => {
    hostFindMany.mockResolvedValue([live("subpc")]);
    records({ findings: { continuation: { count: 1, pendingBatches: 3, host: "subpc", requestedAt: NOW.toISOString() } } });
    await applyReleaseReviewReport(job, "succeeded", null, partial(3));
    expect(jobCreate).not.toHaveBeenCalled();
  });

  it("残りが無ければ積まず、続きの印も結果から落とす", async () => {
    hostFindMany.mockResolvedValue([live("subpc")]);
    records({ findings: { continuation: { count: 1, pendingBatches: 3, host: "subpc", requestedAt: NOW.toISOString() } } });
    await applyReleaseReviewReport(job, "succeeded", null, partial(0, 3));
    expect(jobCreate).not.toHaveBeenCalled();
    expect(verificationUpdateMany.mock.calls[0][0].data.findings.continuation).toBeUndefined();
  });

  it("失敗の報告では続きを積まない", async () => {
    hostFindMany.mockResolvedValue([live("subpc")]);
    await applyReleaseReviewReport(job, "failed", "失敗", { diagnostic: { cause: "unknown" } });
    expect(jobCreate).not.toHaveBeenCalled();
  });
});

describe("DeepSeekの回の戻し先がCodexのジョブ（#6305）", () => {
  const job = {
    repositoryFullName: target.repoFullName,
    prNumber: 9,
    baseSha: BASE,
    headSha: HEAD,
    agent: "claude",
    claudeModel: "sonnet",
    codexModel: "gpt-6.1-terra",
    deepSeekModel: "deepseek-flash",
  };
  const body = { state: "passed", findings: [], totalFiles: 0, targetFiles: [], fileReviews: [] };
  const recordedAgent = () => verificationUpdateMany.mock.calls[0][0].data.agent;

  it("実行側がCodexへ戻した回は、担当をCodexで記録する", async () => {
    await applyReleaseReviewReport(job, "succeeded", null, { ...body, executedAgent: "codex" });
    expect(recordedAgent()).toBe("codex:gpt-6.1-terra");
  });

  it("戻していない回は、ジョブの担当で記録する", async () => {
    await applyReleaseReviewReport(job, "succeeded", null, body);
    expect(recordedAgent()).toBe("claude:sonnet");
  });
});

describe("rerunReleaseReviewJob", () => {
  it("積めたときだけai_reviewをwaitingへ戻し、旧診断・指摘を消す", async () => {
    hostFindMany.mockResolvedValue([host()]);
    jobCreate.mockResolvedValue({ id: "j2", targetHost: "subpc" });
    const result = await rerunReleaseReviewJob(target, NOW);
    expect(result).toMatchObject({ ok: true, outcome: "queued" });
    const arg = verificationUpdateMany.mock.calls[0][0];
    expect(arg.where).toMatchObject({ ...target, kind: "ai_review" });
    expect(arg.data).toMatchObject({ state: "waiting", message: null, summary: null, unverifiedScope: null });
  });

  it("旧結果は新テーブルを作らず、findingsのpreviousRunへ直前1件だけ退避する（#4632）", async () => {
    hostFindMany.mockResolvedValue([host()]);
    jobCreate.mockResolvedValue({ id: "j2", targetHost: "subpc" });
    verificationFindFirst.mockResolvedValue({
      state: "needs_check",
      summary: "旧要約",
      unverifiedScope: "統合検証の結果待ち",
      updatedAt: new Date("2026-10-13T09:00:00Z"),
    });
    await rerunReleaseReviewJob(target, NOW);
    expect(verificationUpdateMany.mock.calls[0][0].data.findings).toEqual({
      previousRun: {
        state: "needs_check",
        at: "2026-10-13T09:00:00.000Z",
        unverifiedScope: "統合検証の結果待ち",
        summary: "旧要約",
      },
    });
  });

  it("自動再評価（#4664）は印を残して積む", async () => {
    hostFindMany.mockResolvedValue([host()]);
    jobCreate.mockResolvedValue({ id: "j2", targetHost: "subpc" });
    const autoReevaluation = { integrationAt: "2026-10-16T05:25:00.000Z", requestedAt: "2026-10-16T05:25:10.000Z" };
    await rerunReleaseReviewJob(target, NOW, { requiredHost: "subpc", recordNoHost: false, autoReevaluation });
    expect(verificationUpdateMany.mock.calls[0][0].data.findings).toEqual({ autoReevaluation });
  });

  it("開始待ちのまま進まない記録（#5480。waiting＋結果なしで終了したジョブ）からも、pollerが受け取るジョブを積む", async () => {
    // 終了したジョブはactiveKeyを外しているので、activeKeyでの検索には当たらない
    hostFindMany.mockResolvedValue([host()]);
    jobCreate.mockResolvedValue({ id: "j3", targetHost: "subpc" });
    verificationFindFirst.mockResolvedValue({
      state: "waiting",
      summary: null,
      unverifiedScope: null,
      updatedAt: new Date("2026-10-10T10:19:00Z"),
      findings: { autoReevaluation: { integrationAt: "2026-10-10T07:00:00.000Z", requestedAt: "2026-10-10T07:01:00.000Z" } },
    });
    const result = await rerunReleaseReviewJob(target, NOW);
    expect(result).toMatchObject({ ok: true, outcome: "queued" });
    expect(jobCreate.mock.calls[0][0].data).toMatchObject({
      kind: "RELEASE_REVIEW",
      targetHost: "subpc",
      activeKey: buildReleaseReviewActiveKey(target),
    });
    // 待機中の記録は結果ではないので、previousRunへ退避しない。人の再実行は自動再評価の印を持ち越さない
    expect(verificationUpdateMany.mock.calls[0][0].data).toMatchObject({ state: "waiting" });
    expect(verificationUpdateMany.mock.calls[0][0].data.findings).not.toHaveProperty("previousRun");
  });

  it("実行中・待機中のジョブがあれば二重に積まず、記録も戻さない", async () => {
    jobFindFirst.mockResolvedValue({ id: "j0" });
    expect(await rerunReleaseReviewJob(target, NOW)).toMatchObject({ outcome: "already_queued" });
    expect(jobCreate).not.toHaveBeenCalled();
    expect(verificationUpdateMany).not.toHaveBeenCalled();
  });
});
