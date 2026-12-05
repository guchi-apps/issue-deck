import { afterEach, describe, expect, it, vi } from "vitest";

const fetchClaudeUsage = vi.fn();
vi.mock("@/lib/claude/usage", () => ({
  fetchClaudeUsage: (...args: unknown[]) => fetchClaudeUsage(...args),
  peekClaudeUsage: () => null,
}));
vi.mock("@/lib/claude/working-session", () => ({ hasWorkingClaudeSession: async () => false }));
vi.mock("@/lib/auth-user", () => ({ requireUserId: async () => "user" }));

const { GET, POST } = await import("./route");

describe("/api/claude/usage/indicator", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    fetchClaudeUsage.mockReset();
  });

  it("GETは使っていない間は推論を送らない", async () => {
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "token");
    expect(await (await GET()).json()).toEqual({ windows: [], fetchedAt: null, stale: false });
    expect(fetchClaudeUsage).not.toHaveBeenCalled();
  });

  it("POSTはキャッシュを飛ばして取り直す", async () => {
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "token");
    vi.stubEnv("PREVIEW_MODE", "false");
    fetchClaudeUsage.mockResolvedValue({ windows: [], fetchedAt: 1, stale: true });
    expect(await (await POST()).json()).toMatchObject({ stale: true });
    expect(fetchClaudeUsage).toHaveBeenCalledWith("token", { force: true });
  });

  it("PREVIEW_MODEではPOSTを拒み、取得しない", async () => {
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "token");
    vi.stubEnv("PREVIEW_MODE", "true");
    expect((await POST()).status).toBe(403);
    expect(fetchClaudeUsage).not.toHaveBeenCalled();
  });
});
