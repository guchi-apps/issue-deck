import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  escalate: vi.fn(),
  record: vi.fn(),
  markPending: vi.fn(),
}));

vi.mock("@/lib/dispatch/dispatch-auth", () => ({
  authorizeDispatch: async () => "ok",
  rejectForeignDispatchHost: async () => null,
}));
vi.mock("@/lib/dispatch/session-escalation", () => ({ escalateInterruptedSession: mocks.escalate }));
vi.mock("@/lib/dispatch/sessions", () => ({
  recordDispatchSessionInterruption: mocks.record,
  markInterruptionEscalationPending: mocks.markPending,
}));

const { POST } = await import("./route");

function request() {
  return new NextRequest("http://localhost/api/dispatch/sessions/interrupted", {
    method: "POST",
    body: JSON.stringify({
      repository: "guchi-apps/issue-deck",
      issue: 1,
      hostName: "subpc",
      tmuxSessionName: "issue-deck-issue-1",
    }),
  });
}

beforeEach(() => vi.clearAllMocks());

describe("POST /api/dispatch/sessions/interrupted（#6836）", () => {
  it("引き上げに失敗したら、やり直しの印を残す", async () => {
    mocks.escalate.mockResolvedValue(false);
    await POST(request());
    expect(mocks.markPending).toHaveBeenCalledWith({ hostName: "subpc", tmuxSessionName: "issue-deck-issue-1" });
  });

  it("引き上げられたら、印は残さない", async () => {
    mocks.escalate.mockResolvedValue(true);
    await POST(request());
    expect(mocks.markPending).not.toHaveBeenCalled();
  });
});
