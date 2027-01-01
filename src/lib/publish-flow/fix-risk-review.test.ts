import { beforeEach, describe, expect, it, vi } from "vitest";

import { runAppAiOnCodex } from "@/lib/claude/app-ai-codex";
import { reviewFixRisk } from "@/lib/publish-flow/fix-risk-review";

vi.mock("@/lib/claude/app-ai-codex", () => ({ runAppAiOnCodex: vi.fn() }));

const codex = vi.mocked(runAppAiOnCodex);
const filename = "src/auth.ts";
const files = [{ filename, previousFilename: null, status: "modified", sha: null }];
const patches = { [filename]: "@@ -1 +1 @@\n-const old = true;\n+const updated = true;" };

beforeEach(() => codex.mockReset());

describe("自動修正の差分を独立したAIに渡す", () => {
  it("Claudeの修正と完全な差分が揃った場合にCodexへ渡す", async () => {
    codex.mockResolvedValue({ text: '{"verdict":"same_scope"}', model: "codex" });
    await expect(reviewFixRisk("claude", files, patches)).resolves.toEqual({ verdict: "same_scope" });
    const { system, messages } = codex.mock.calls[0][0].body;
    expect(system).not.toContain(patches[filename]);
    expect(messages).toEqual([{ role: "user", content: JSON.stringify([
      { filename, previousFilename: null, status: "modified", patch: patches[filename] },
    ]) }]);
  });

  it("修正担当が不明な場合や差分が欠ける場合は判定を依頼しない", async () => {
    await expect(reviewFixRisk(null, files, patches)).resolves.toHaveProperty("error");
    await expect(reviewFixRisk("codex", files, patches)).resolves.toHaveProperty("error");
    await expect(reviewFixRisk("claude", files, {})).resolves.toHaveProperty("error");
    expect(codex).not.toHaveBeenCalled();
  });

  it("不明な判定と呼び出しの失敗を利用者の確認に戻す", async () => {
    codex.mockResolvedValueOnce({ text: '{"verdict":"ok"}', model: "codex" });
    codex.mockRejectedValueOnce(new Error("timeout"));
    await expect(reviewFixRisk("claude", files, patches)).resolves.toHaveProperty("error");
    await expect(reviewFixRisk("claude", files, patches)).resolves.toHaveProperty("error");
  });
});
