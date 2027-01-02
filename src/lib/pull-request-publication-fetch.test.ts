import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ rows: vi.fn(), file: vi.fn() }));
vi.mock("@/lib/db", () => ({ db: { publication: { findMany: mocks.rows } } }));
vi.mock("@/lib/github/release-api", () => ({ fetchFileTextAtRef: mocks.file }));
import { fetchPullRequestPublications } from "@/lib/pull-request-publication-fetch";

const pr = { repositoryFullName: "guchi-apps/issue-deck", number: 1, baseRef: "main", headRef: "release/1", headSha: "abc", state: "open" };
const row = { repositoryFullName: pr.repositoryFullName, pullRequestNumber: 1, status: "running", reason: null, reasonKind: null, step: "check", headSha: "abc", baseSha: "base" };
const token = async () => "token";

describe("公開PRの版の判定", () => {
  beforeEach(() => {
    mocks.rows.mockReset().mockResolvedValue([row]);
    mocks.file.mockReset().mockImplementation(async (_owner: string, _repo: string, path: string) =>
      path.startsWith(".github/") ? "" : '{"version":"1.0.0"}');
  });
  it("現在のHEADとmainが同じ版なら版上げ前とする", async () => {
    const result = await fetchPullRequestPublications([pr], token);
    expect(result.get(`${pr.repositoryFullName}#1`)?.beforeVersionBump).toBe(true);
  });
  it("版が異なる、取得失敗、HEAD不一致、最終確認のいずれも対象にしない", async () => {
    mocks.file.mockImplementation(async (_o: string, _r: string, path: string, ref: string) =>
      path.startsWith(".github/") ? "" : ref === "base" ? '{"version":"1.0.0"}' : '{"version":"1.0.1"}');
    expect((await fetchPullRequestPublications([pr], token)).get(`${pr.repositoryFullName}#1`)?.beforeVersionBump).toBe(false);
    mocks.file.mockRejectedValue(new Error("unavailable"));
    expect((await fetchPullRequestPublications([pr], token)).get(`${pr.repositoryFullName}#1`)?.beforeVersionBump).toBe(false);
    mocks.rows.mockResolvedValue([{ ...row, headSha: "old" }]);
    expect((await fetchPullRequestPublications([pr], token)).get(`${pr.repositoryFullName}#1`)?.beforeVersionBump).toBe(false);
    mocks.rows.mockResolvedValue([{ ...row, step: "final" }]);
    expect((await fetchPullRequestPublications([pr], token)).get(`${pr.repositoryFullName}#1`)?.beforeVersionBump).toBe(false);
  });
});
