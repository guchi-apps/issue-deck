import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ db: {} }));

import { callReviewAgentTool, listReviewAgentTools } from "@/lib/review-agent/service";

const principal = { tokenId: "tokA", userId: "u1", name: "n", scopes: ["read" as const], repositories: ["o/r"] };

describe("外部エージェント向けのツール", () => {
  it("旧方式のツールを削除したので、公開しているツールは無い（#6550）", () => {
    expect(listReviewAgentTools()).toEqual([]);
  });

  it("削除したツール・未知のツールは404", async () => {
    for (const name of ["list_release_candidates", "get_release_candidate", "drop_table"]) {
      expect(await callReviewAgentTool(principal, name, { repository: "o/r" })).toMatchObject({ ok: false, status: 404, error: "unknown_tool" });
    }
  });
});
