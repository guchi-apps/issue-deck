import { beforeEach, describe, expect, it, vi } from "vitest";

const reportDispatchJob = vi.fn();
const resolveFixedInstructionCheckUser = vi.fn();
const resumePrReviewMerge = vi.fn();
const applyReleaseFixReport = vi.fn();
const finishReleaseFixReportDelivery = vi.fn();
const saveReleaseVerifyReport = vi.fn();

vi.mock("@/lib/dispatch/release-verify-jobs", () => ({
  get saveReleaseVerifyReport() {
    return saveReleaseVerifyReport;
  },
}));

vi.mock("@/lib/dispatch/repair-handoff-run", () => ({ reportRepairHandoffJobFailure: vi.fn() }));
vi.mock("@/lib/dispatch/review-fix-handoff", () => ({ handOffReviewFixJob: vi.fn() }));
vi.mock("@/lib/publish-flow/advance", () => ({ advanceActivePublications: vi.fn() }));
vi.mock("@/lib/publish-flow/fix", () => ({
  get applyReleaseFixReport() {
    return applyReleaseFixReport;
  },
  get finishReleaseFixReportDelivery() {
    return finishReleaseFixReportDelivery;
  },
}));

vi.mock("@/lib/dispatch/dispatch-auth", () => ({
  authorizeDispatch: () => "ok",
  rejectForeignDispatchHost: async () => null,
}));

vi.mock("@/lib/dispatch/jobs", () => ({
  get reportDispatchJob() {
    return reportDispatchJob;
  },
}));

vi.mock("@/lib/dispatch/session-escalation", () => ({
  get resolveFixedInstructionCheckUser() {
    return resolveFixedInstructionCheckUser;
  },
}));

vi.mock("@/lib/dispatch/pr-review-jobs", () => ({
  get resumePrReviewMerge() {
    return resumePrReviewMerge;
  },
}));

vi.mock("@/lib/manual-step-run", () => ({ advanceManualStepRun: vi.fn() }));
vi.mock("@/lib/manual-step-verification-patrol", () => ({
  advanceManualStepVerificationCheck: vi.fn(),
  recordManualStepVerificationPass: vi.fn(),
}));

const { POST } = await import("./route");
const { handOffReviewFixJob } = await import("@/lib/dispatch/review-fix-handoff");
const { REVIEW_FIX_SESSION_INSTRUCTION } = await import("@/lib/dispatch/review-fix-session");

function job(overrides: Record<string, unknown> = {}) {
  return {
    id: "job-1",
    kind: "INSTRUCTION",
    recovery: true,
    instruction: "固定の復旧指示",
    repositoryFullName: "guchi-apps/issue-deck",
    issueNumber: 2919,
    ...overrides,
  };
}

function postRequest(body: unknown) {
  return new Request("http://localhost/api/dispatch/report", {
    method: "POST",
    headers: { authorization: "Bearer token" },
    body: JSON.stringify(body),
  }) as unknown as Parameters<typeof POST>[0];
}

const succeeded = { jobId: "job-1", host: "subpc", status: "succeeded" };

/**
 * 停滞からの復旧で送られる文面（#2886）。
 */
const STALL_RECOVERY_BODY =
  "直前の応答がAPIエラーで中断しました。中断したところから作業を続けてください。";

beforeEach(() => {
  vi.clearAllMocks();
  reportDispatchJob.mockResolvedValue({ ok: true, applied: true, job: job() });
  resolveFixedInstructionCheckUser.mockResolvedValue(true);
  resumePrReviewMerge.mockResolvedValue("resumed");
  applyReleaseFixReport.mockResolvedValue(null);
  saveReleaseVerifyReport.mockResolvedValue(undefined);
});

/**
 * 固定文面が届いた時点の確認待ちの片付け（#2886）。
 */
describe("POST /api/dispatch/report の確認待ち解除", () => {
  it("復旧指示が届いても01.check-mergeは外さない", async () => {
    await POST(postRequest(succeeded));
    expect(resolveFixedInstructionCheckUser).toHaveBeenCalledWith({
      repositoryFullName: "guchi-apps/issue-deck",
      issueNumber: 2919,
      allowMergeReason: false,
    });
  });

  it("停滞からの復旧では01.check-mergeを外させない", async () => {
    reportDispatchJob.mockResolvedValue({
      ok: true,
      applied: true,
      job: job({ instruction: STALL_RECOVERY_BODY }),
    });
    await POST(postRequest(succeeded));
    expect(resolveFixedInstructionCheckUser).toHaveBeenCalledWith(
      expect.objectContaining({ allowMergeReason: false }),
    );
  });

  it("PRのレビュー指摘の修正依頼（#5493）が届いたら01.check-mergeまで外す", async () => {
    reportDispatchJob.mockResolvedValue({
      ok: true,
      applied: true,
      job: job({ instruction: REVIEW_FIX_SESSION_INSTRUCTION }),
    });
    await POST(postRequest(succeeded));
    expect(resolveFixedInstructionCheckUser).toHaveBeenCalledWith(
      expect.objectContaining({ allowMergeReason: true }),
    );
  });

  it("recoveryが立っていないINSTRUCTIONでは何も外さない", async () => {
    reportDispatchJob.mockResolvedValue({
      ok: true,
      applied: true,
      job: job({ recovery: false }),
    });
    await POST(postRequest(succeeded));
    expect(resolveFixedInstructionCheckUser).not.toHaveBeenCalled();
  });

  it("succeeded以外では何も外さない（見送られた報告で札を消さない）", async () => {
    await POST(postRequest({ ...succeeded, status: "skipped" }));
    expect(resolveFixedInstructionCheckUser).not.toHaveBeenCalled();
  });
});

/**
 * PRレビュー（#3990）が確定したら、最終マージ判定を再開する。
 */
describe("POST /api/dispatch/report のPRレビューの完了", () => {
  const review = job({ id: "job-1", kind: "PR_REVIEW", recovery: false, instruction: null });

  it("確定の報告で最終マージ判定の再開を試みる", async () => {
    reportDispatchJob.mockResolvedValue({ ok: true, applied: true, job: review });
    await POST(postRequest({ ...succeeded, reviewVerdict: "lgtm" }));
    expect(reportDispatchJob).toHaveBeenCalledWith(expect.objectContaining({ reviewVerdict: "lgtm" }));
    expect(resumePrReviewMerge).toHaveBeenCalledWith("job-1");
  });

  it("失敗の報告でも再開する（失敗として読み直して人へ渡すため）", async () => {
    reportDispatchJob.mockResolvedValue({ ok: true, applied: true, job: review });
    await POST(postRequest({ jobId: "job-1", host: "subpc", status: "failed", message: "x" }));
    expect(resumePrReviewMerge).toHaveBeenCalledWith("job-1");
  });

  it("実行中の生存報告では再開しない", async () => {
    reportDispatchJob.mockResolvedValue({ ok: true, applied: true, job: review });
    await POST(postRequest({ jobId: "job-1", host: "subpc", status: "running" }));
    expect(resumePrReviewMerge).not.toHaveBeenCalled();
  });

  it("未知の判定の語は受け取らない", async () => {
    reportDispatchJob.mockResolvedValue({ ok: true, applied: true, job: review });
    await POST(postRequest({ ...succeeded, reviewVerdict: "failed" }));
    expect(reportDispatchJob).toHaveBeenCalledWith(expect.objectContaining({ reviewVerdict: null }));
  });

  it("再開に失敗しても報告そのものは受け付ける（巡回が拾う）", async () => {
    reportDispatchJob.mockResolvedValue({ ok: true, applied: true, job: review });
    resumePrReviewMerge.mockRejectedValue(new Error("boom"));
    const response = await POST(postRequest({ ...succeeded, reviewVerdict: "lgtm" }));
    expect(response.status).toBe(200);
  });
});

/**
 * 自動修正（#5714）の結果は、ジョブの終了と揃えて確定する（#5753）。
 */
describe("POST /api/dispatch/report の自動修正の結果", () => {
  const saved = { fixId: "fix-1", publicationId: "p1", outcome: "pushed", message: null };

  it("ジョブの終了を書き込めたら、保存した結果を確定する", async () => {
    applyReleaseFixReport.mockResolvedValue(saved);
    await POST(postRequest(succeeded));
    expect(finishReleaseFixReportDelivery).toHaveBeenCalledWith(saved, true);
  });

  it("ジョブが期限切れで終わっていたら、保存した結果を戻す", async () => {
    applyReleaseFixReport.mockResolvedValue(saved);
    reportDispatchJob.mockResolvedValue({ ok: false, reason: "already_finished" });
    const res = await POST(postRequest(succeeded));
    expect(await res.json()).toMatchObject({ applied: false, reason: "already_finished" });
    expect(finishReleaseFixReportDelivery).toHaveBeenCalledWith(saved, false);
  });

  it("保存しなかった報告（自動修正以外・期限切れのジョブ）では何もしない", async () => {
    await POST(postRequest(succeeded));
    expect(finishReleaseFixReportDelivery).not.toHaveBeenCalled();
  });
});

describe("POST /api/dispatch/report の統合検証の結果（#5778）", () => {
  const body = { ...succeeded, releaseVerification: { state: "passed" } };

  it("ジョブを終了扱いにする前に保存する", async () => {
    const response = await POST(postRequest(body));
    expect(response.status).toBe(200);
    expect(saveReleaseVerifyReport).toHaveBeenCalledWith("job-1", "subpc", "succeeded", null, { state: "passed" });
    expect(saveReleaseVerifyReport.mock.invocationCallOrder[0]).toBeLessThan(
      reportDispatchJob.mock.invocationCallOrder[0],
    );
  });

  it("保存に失敗したら500を返し、ジョブを終了扱いにしない", async () => {
    saveReleaseVerifyReport.mockRejectedValue(new Error("db down"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const response = await POST(postRequest(body));
    expect(response.status).toBe(500);
    expect(reportDispatchJob).not.toHaveBeenCalled();
  });

  it("実行中の報告では保存しない", async () => {
    await POST(postRequest({ ...body, status: "running" }));
    expect(saveReleaseVerifyReport).not.toHaveBeenCalled();
  });
});

describe("POST /api/dispatch/report のレビュー修正の失敗（#6691）", () => {
  it("失敗した工程と出力を添えて引き継ぎへ渡す", async () => {
    reportDispatchJob.mockResolvedValue({ ok: true, applied: true, job: job({ kind: "REVIEW_FIX", recovery: false }) });
    await POST(
      postRequest({ ...succeeded, status: "failed", failure: { step: "検証（test）", output: "/home/someone/x.ts failed" } }),
    );
    expect(handOffReviewFixJob).toHaveBeenCalledWith(expect.objectContaining({ kind: "REVIEW_FIX" }), {
      step: "検証（test）",
      output: "~/x.ts failed",
    });
  });

  it("成功では引き継がない", async () => {
    reportDispatchJob.mockResolvedValue({ ok: true, applied: true, job: job({ kind: "REVIEW_FIX", recovery: false }) });
    await POST(postRequest(succeeded));
    expect(handOffReviewFixJob).not.toHaveBeenCalled();
  });
});
