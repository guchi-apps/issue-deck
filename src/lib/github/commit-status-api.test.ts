import { beforeEach, describe, expect, it, vi } from "vitest";

const githubFetch = vi.hoisted(() => vi.fn());
vi.mock("@/lib/github/request", () => ({ GITHUB_API: "https://api", githubFetch }));

import { fetchLatestCommitStatus } from "@/lib/github/commit-status-api";

const read = () => fetchLatestCommitStatus("o", "r", "sha1", "app/deploy", "token");

describe("fetchLatestCommitStatus", () => {
  beforeEach(() => githubFetch.mockReset());

  it("名前の一致するstatusだけを返し、無ければnull", async () => {
    const other = { context: "other", state: "failure", description: null, created_at: "t0" };
    githubFetch.mockResolvedValueOnce(
      Response.json({ statuses: [other, { context: "app/deploy", state: "success", description: "稼働中", created_at: "t1" }] }),
    );
    expect(await read()).toEqual({ state: "success", description: "稼働中", createdAt: "t1" });
    githubFetch.mockResolvedValueOnce(Response.json({ statuses: [other] }));
    expect(await read()).toBeNull();
  });
  it("API失敗は「付いていない」にせず投げる", async () => {
    githubFetch.mockResolvedValueOnce(new Response("", { status: 403 }));
    await expect(read()).rejects.toMatchObject({ status: 403 });
  });
});
