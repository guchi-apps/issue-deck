import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ findUnique: vi.fn(), upsert: vi.fn() }));
vi.mock("@/lib/db", () => ({ db: { issueDetailCache: mocks } }));

import { applyCommentEventToCache } from "@/lib/issue-detail-cache";

const stored = { id: 1, user: { login: "a" }, body: "一", created_at: "2026-01-01T00:00:00Z" };

beforeEach(() => vi.resetAllMocks());

const savedBodies = () =>
  mocks.upsert.mock.calls[0][0].update.comments.map((c: { body: string }) => c.body);

describe("applyCommentEventToCache（#6669）", () => {
  it("写しが無いIssueには作らない", async () => {
    mocks.findUnique.mockResolvedValue(null);
    await applyCommentEventToCache("r", 1, "created", { ...stored, id: 2 });
    expect(mocks.upsert).not.toHaveBeenCalled();
  });

  it.each([
    ["created", 2, ["一", "二"]],
    ["edited", 1, ["二"]],
    ["deleted", 1, []],
  ])("%sを反映する", async (action, id, expected) => {
    mocks.findUnique.mockResolvedValue({ comments: [stored] });
    await applyCommentEventToCache("r", 1, action, { ...stored, id, body: "二" });
    expect(savedBodies()).toEqual(expected);
  });

  it("保存に失敗しても例外を投げない", async () => {
    mocks.findUnique.mockRejectedValue(new Error("db"));
    await expect(applyCommentEventToCache("r", 1, "created", stored)).resolves.toBeUndefined();
  });
});
