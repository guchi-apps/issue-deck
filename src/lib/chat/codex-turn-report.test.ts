import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  job: null as null | { kind: string; claimedByHost: string; status: string },
  appRun: null as null | { id: string; feature: string; stepRequest: unknown; currentJobId: string; stepResult?: string | null; stepError?: string | null; status?: string },
  reports: [] as { status: string; message?: string }[],
  usage: [] as unknown[],
}));

vi.mock("@/lib/github/app-auth", () => ({ getInstallationToken: vi.fn() }));
vi.mock("@/lib/claude/api-usage", () => ({ recordClaudeApiCall: (call: unknown) => state.usage.push(call) }));
vi.mock("@/lib/dispatch/jobs", () => ({
  reportDispatchJob: async (params: { status: string }) => {
    state.reports.push(params);
    return { ok: true };
  },
}));
vi.mock("@/lib/db", () => ({
  db: {
    dispatchJob: { findUnique: async () => state.job },
    appAiCodexRun: {
      findFirst: async () => state.appRun,
      updateMany: async ({ data }: { data: Record<string, unknown> }) => {
        if (state.appRun) Object.assign(state.appRun, data);
        return { count: state.appRun ? 1 : 0 };
      },
    },
  },
}));

import { fetchChatTurnRequest, reportChatTurnResult } from "@/lib/chat/codex-turn-report";

beforeEach(() => {
  state.job = { kind: "CHAT_TURN", claimedByHost: "subpc", status: "CLAIMED" };
  state.appRun = null;
  state.reports = [];
  state.usage = [];
});

describe("アプリ内AIの単発実行（#5067）", () => {
  const appRequest = {
    model: "gpt-6-luna",
    system: "要約係",
    messages: [{ role: "user", content: "コメントを要約して" }],
    schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false },
    textWrapped: true,
  };

  beforeEach(() => {
    state.appRun = { id: "app1", feature: "comment_summary", stepRequest: appRequest, currentJobId: "job1", status: "running" };
  });

  it("単発の依頼として渡し、ジョブを実行中にする", async () => {
    const result = await fetchChatTurnRequest({ jobId: "job1", host: "subpc" });
    expect(result.ok && result.body).toMatchObject({ model: "gpt-6-luna", schema: appRequest.schema });
    expect(result.ok && result.body.prompt).toContain("コメントを要約して");
    expect(result.ok && result.body.prompt).toContain("text 欄");
    expect(state.reports[0]).toMatchObject({ status: "running", message: expect.stringContaining("アプリ内AI") });
  });

  it("成功は待ち手へ書き、呼び出した機能の`codex-cli/<model>`として使用量を記録する", async () => {
    await reportChatTurnResult({ jobId: "job1", host: "subpc", status: "succeeded", output: '{"text":"要約"}', errorKind: null, usage: { input_tokens: 7, output_tokens: 3 } });
    expect(state.appRun).toMatchObject({ stepResult: '{"text":"要約"}', status: "succeeded" });
    expect(state.usage[0]).toMatchObject({ feature: "comment_summary", model: "codex-cli/gpt-6-luna", tokens: { inputTokens: 7, outputTokens: 3 } });
  });

  it("失敗は種別を待ち手へ書き、使用量は記録しない", async () => {
    await reportChatTurnResult({ jobId: "job1", host: "subpc", status: "failed", output: null, errorKind: "usage_limit", usage: null });
    expect(state.appRun).toMatchObject({ stepError: "usage_limit", status: "failed" });
    expect(state.usage).toHaveLength(0);
  });

  it("取ったホストにだけプロンプトを渡す", async () => {
    expect(await fetchChatTurnRequest({ jobId: "job1", host: "other" })).toMatchObject({ ok: false, status: 403 });
  });

  it("CHAT_TURN以外のジョブからは読ませない", async () => {
    state.job = { kind: "LAUNCH", claimedByHost: "subpc", status: "CLAIMED" };
    expect(await fetchChatTurnRequest({ jobId: "job1", host: "subpc" })).toMatchObject({ ok: false, status: 404 });
  });

  it("空の成功は bad_output にし、未知の失敗種別は codex_error にする", async () => {
    await reportChatTurnResult({ jobId: "job1", host: "subpc", status: "succeeded", output: "  ", errorKind: null, usage: null });
    expect(state.appRun).toMatchObject({ stepError: "bad_output", status: "failed" });
    await reportChatTurnResult({ jobId: "job1", host: "subpc", status: "failed", output: null, errorKind: "rm -rf", usage: null });
    expect(state.appRun).toMatchObject({ stepError: "codex_error" });
  });

  describe("画像付きの依頼（#5068）", () => {
    const images = () =>
      ((globalThis as { __issueDeckAppAiCodexImages?: Map<string, unknown> }).__issueDeckAppAiCodexImages ??= new Map());

    beforeEach(() => {
      state.appRun = {
        id: "app1",
        feature: "issue_image_extract",
        stepRequest: { ...appRequest, imageCount: 1 },
        currentJobId: "job1",
        status: "running",
      };
      images().set("app1", [{ mediaType: "image/png", data: "AAAA" }]);
    });

    it("画像を受け取れるスクリプトには、待ち手のメモリから画像を渡す", async () => {
      const result = await fetchChatTurnRequest({ jobId: "job1", host: "subpc", acceptsImages: true });
      expect(result.ok && result.body.images).toEqual([{ mediaType: "image/png", data: "AAAA" }]);
      expect(result.ok && result.body.prompt).toContain("画像を1枚添付している");
      expect(state.reports[0]?.status).toBe("running");
    });

    it("古いスクリプトには渡さず、待ち手へ image_host_outdated を書いてジョブを閉じる", async () => {
      const result = await fetchChatTurnRequest({ jobId: "job1", host: "subpc" });
      expect(result).toMatchObject({ ok: false, status: 409, error: "images_unsupported" });
      expect(state.appRun).toMatchObject({ stepError: "image_host_outdated", status: "failed" });
      expect(state.reports.map((r) => r.status)).toEqual(["failed"]);
    });

    it("待ち手のメモリに画像が無ければ（再起動など）渡さない", async () => {
      images().delete("app1");
      expect(await fetchChatTurnRequest({ jobId: "job1", host: "subpc", acceptsImages: true })).toMatchObject({
        ok: false,
        error: "request_missing",
      });
      expect(state.reports).toHaveLength(0);
    });
  });
});
