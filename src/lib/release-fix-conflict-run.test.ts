import { beforeEach, describe, expect, it, vi } from "vitest";

const store = vi.hoisted(() => ({
  rows: [] as { status: string }[],
  comments: [] as { body: string }[],
  createComment: vi.fn(),
  addIssueLabels: vi.fn(),
}));
vi.mock("@/lib/db", () => ({ db: { releaseFixSeries: { findMany: async () => store.rows } } }));
vi.mock("@/lib/github/issues-api", () => ({
  fetchCommentsForIssue: async () => store.comments,
  createComment: store.createComment,
  addIssueLabels: store.addIssueLabels,
}));

import { buildInactiveReleaseFixConflictComment, buildReleaseFixConflictComment, releaseFixConflictMarker } from "@/lib/release-fix-conflict";
import { notifyInactiveReleaseFixConflict } from "@/lib/release-fix-conflict-run";

const input = { owner: "o", repo: "r", token: "t", issueNumber: 1, fixPrNumber: 2, headSha: "abc" };

beforeEach(() => {
  vi.clearAllMocks();
  store.rows = [{ status: "stopped" }];
  store.comments = [];
});

describe("notifyInactiveReleaseFixConflict（#5875）", () => {
  it("止まった系列の修正PRは、先端ごとに1回知らせて確認待ちにする", async () => {
    expect(await notifyInactiveReleaseFixConflict(input)).toBe(true);
    expect(store.createComment).toHaveBeenCalledTimes(1);
    expect(store.addIssueLabels).toHaveBeenCalledTimes(1);
    store.comments = [{ body: buildInactiveReleaseFixConflictComment(input) }];
    expect(await notifyInactiveReleaseFixConflict(input)).toBe(false);
    expect(store.createComment).toHaveBeenCalledTimes(1);
  });

  it("進行中に担当へ知らせた先端でも、止まった後は改めて扱いの判断を求める（#5886）", async () => {
    const active = buildReleaseFixConflictComment({ issueNumber: 1, fixPrNumber: 2, releasePrNumber: 10, headSha: "abc", internalReview: true, recalled: true });
    store.comments = [{ body: active }];
    expect(await notifyInactiveReleaseFixConflict(input)).toBe(true);
    expect(store.createComment).toHaveBeenCalledTimes(1);
  });

  it("目印を分ける前に出した止まった系列向けの知らせは、出し済みとみなす", async () => {
    store.comments = [{ body: buildInactiveReleaseFixConflictComment(input).replace(/<!-- .* -->/, releaseFixConflictMarker("abc")) }];
    expect(await notifyInactiveReleaseFixConflict(input)).toBe(false);
  });

  it("進行中の系列があるものは、系列の巡回に任せる", async () => {
    store.rows = [{ status: "superseded" }, { status: "issue_created" }];
    expect(await notifyInactiveReleaseFixConflict(input)).toBe(false);
    expect(store.createComment).not.toHaveBeenCalled();
  });
});
