import { beforeEach, describe, expect, it, vi } from "vitest";

import { CLAUDE_MODEL_VALUES, DEEPSEEK_LOCAL_MODEL_VALUES } from "@/lib/app-settings";

const db = vi.hoisted(() => ({
  dispatchJob: { findMany: vi.fn() },
  sessionUsage: { findMany: vi.fn() },
  implementationRun: { findMany: vi.fn() },
}));
vi.mock("@/lib/db", () => ({ db }));

import { resolveAuthorTrust, untrustedJobModel, untrustedUsedModel } from "./author-trust";

const job = (agent: string, claudeModel: string | null = null, codexModel: string | null = null) => ({
  agent,
  claudeModel,
  codexModel,
});

beforeEach(() => {
  db.dispatchJob.findMany.mockReset().mockResolvedValue([]);
  db.sessionUsage.findMany.mockReset().mockResolvedValue([]);
  db.implementationRun.findMany.mockReset().mockResolvedValue([]);
});

describe("untrustedJobModel", () => {
  it("Claude・Codex・Geminiは信頼する", () => {
    for (const model of [null, "haiku", ...CLAUDE_MODEL_VALUES]) {
      expect(untrustedJobModel(job("claude", model))).toBeNull();
    }
    expect(untrustedJobModel(job("codex", null, "gpt-6.2-sol"))).toBeNull();
    expect(untrustedJobModel(job("gemini"))).toBeNull();
  });

  it("DeepSeekと、知らないモデル・エージェントは信頼しない", () => {
    for (const model of [...DEEPSEEK_LOCAL_MODEL_VALUES, "new-model"]) {
      expect(untrustedJobModel(job("claude", model))).toBe(model);
    }
    expect(untrustedJobModel(job("new-agent"))).toBe("new-agent");
  });
});

describe("untrustedUsedModel", () => {
  it("実際に使ったモデルで判定する", () => {
    expect(untrustedUsedModel('["claude-opus-5","api-credit/claude-opus-5","<synthetic>"]')).toBeNull();
    expect(untrustedUsedModel('["claude-opus-5","deepseek-v4-pro"]')).toBe("deepseek-v4-pro");
    expect(untrustedUsedModel("broken")).not.toBeNull();
  });
});

describe("resolveAuthorTrust", () => {
  it("一度でもDeepSeekで起動したIssueは、後からClaudeで直しても信頼しない", async () => {
    db.dispatchJob.findMany.mockResolvedValue([job("claude", "sonnet"), job("claude", "deepseek-flash")]);
    expect((await resolveAuthorTrust("o/r", 1)).trust).toBe("untrusted");
  });

  it("起動指定がClaudeでも、使用量にDeepSeekがあれば信頼しない", async () => {
    db.dispatchJob.findMany.mockResolvedValue([job("claude", "sonnet")]);
    db.sessionUsage.findMany.mockResolvedValue([{ models: '["deepseek-flash"]' }]);
    expect((await resolveAuthorTrust("o/r", 1)).trust).toBe("untrusted");
  });

  it("記録のあるClaudeのIssueは、リポジトリに他の起動があっても信頼する", async () => {
    db.dispatchJob.findMany.mockResolvedValueOnce([job("claude", "sonnet")]);
    expect((await resolveAuthorTrust("o/r", 1)).trust).toBe("trusted");
    expect(db.dispatchJob.findMany).toHaveBeenCalledTimes(1);
  });

  it.each([1, null])("記録の無いPR(Issue %s)は、直近にDeepSeekを起動していれば信頼しない", async (issue) => {
    db.dispatchJob.findMany.mockImplementation(async ({ where }) =>
      where.issueNumber ? [] : [job("claude", "deepseek-v4-pro")],
    );
    expect((await resolveAuthorTrust("o/r", issue)).trust).toBe("untrusted");
  });

  it("実行記録だけではモデルを確認できないので、直近にDeepSeekを起動していれば信頼しない", async () => {
    db.implementationRun.findMany.mockResolvedValue([{ agent: "claude" }]);
    db.dispatchJob.findMany.mockImplementation(async ({ where }) =>
      where.issueNumber ? [] : [job("claude", "deepseek-v4-pro")],
    );
    expect((await resolveAuthorTrust("o/r", 1)).trust).toBe("untrusted");
  });

  it.each(["[]", '["<synthetic>"]'])("モデルの分からない使用量記録(%s)だけでは信頼しない", async (models) => {
    db.sessionUsage.findMany.mockResolvedValue([{ models }]);
    db.dispatchJob.findMany.mockImplementation(async ({ where }) =>
      where.issueNumber ? [] : [job("claude", "deepseek-v4-pro")],
    );
    expect((await resolveAuthorTrust("o/r", 1)).trust).toBe("untrusted");
  });

  it("使用量で信頼するモデルを確認できれば、ジョブが無くても信頼する", async () => {
    db.sessionUsage.findMany.mockResolvedValue([{ models: '["claude-opus-5"]' }]);
    db.dispatchJob.findMany.mockImplementation(async ({ where }) =>
      where.issueNumber ? [] : [job("claude", "deepseek-v4-pro")],
    );
    expect((await resolveAuthorTrust("o/r", 1)).trust).toBe("trusted");
  });

  it("実行記録のエージェントが許可リスト外なら信頼しない", async () => {
    db.implementationRun.findMany.mockResolvedValue([{ agent: "new-agent" }]);
    expect((await resolveAuthorTrust("o/r", 1)).trust).toBe("untrusted");
  });

  it("使用量の記録は、ownerが一致する行とownerの分からない同名の行を引く", async () => {
    await resolveAuthorTrust("o/r", 1);
    expect(db.sessionUsage.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          issueNumber: 1,
          kind: "implementation",
          OR: [{ repositoryFullName: "o/r" }, { repositoryFullName: null, repository: "r" }],
        },
      }),
    );
  });

  it("ownerの分からない記録にDeepSeekがあれば、起動がClaudeでも信頼しない", async () => {
    db.dispatchJob.findMany.mockResolvedValue([job("claude", "sonnet")]);
    db.sessionUsage.findMany.mockResolvedValue([{ models: '["deepseek-flash"]', repositoryFullName: null }]);
    expect((await resolveAuthorTrust("o/r", 1)).trust).toBe("untrusted");
  });

  it("ownerの分からない記録は、信頼する根拠にしない", async () => {
    db.sessionUsage.findMany.mockResolvedValue([{ models: '["claude-opus-5"]', repositoryFullName: null }]);
    db.dispatchJob.findMany.mockImplementation(async ({ where }) =>
      where.issueNumber ? [] : [job("claude", "deepseek-v4-pro")],
    );
    expect((await resolveAuthorTrust("o/r", 1)).trust).toBe("untrusted");
  });

  it("実装の判定には実装の起動ジョブだけを使う", async () => {
    await resolveAuthorTrust("o/r", 1);
    for (const [args] of db.dispatchJob.findMany.mock.calls) {
      expect(args.where.kind).toBe("LAUNCH");
    }
  });

  it("記録の無いPRでも、直近の起動が無ければ従来どおり", async () => {
    expect((await resolveAuthorTrust("o/r", null)).trust).toBe("trusted");
  });
});
