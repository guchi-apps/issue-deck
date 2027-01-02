import type { Publication, PublicationFix } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  publications: [] as Record<string, unknown>[],
  checkItems: [] as Record<string, unknown>[],
  fixes: [] as Record<string, unknown>[],
  events: [] as Record<string, unknown>[],
}));

const mocks = vi.hoisted(() => ({
  requestReleaseFixJob: vi.fn(),
  createIssue: vi.fn(),
  findIssueByBodyMarker: vi.fn(),
}));

function matches(row: Record<string, unknown>, where: Record<string, unknown> = {}): boolean {
  return Object.entries(where).every(([key, value]) => {
    if (key === "OR" && Array.isArray(value)) {
      return value.some((sub) => matches(row, sub as Record<string, unknown>));
    }
    if (value && typeof value === "object" && !(value instanceof Date)) {
      const cond = value as { in?: unknown[]; not?: unknown; gte?: Date };
      if (cond.in) return cond.in.includes(row[key]);
      if ("not" in cond) return (row[key] ?? null) !== cond.not;
      if (cond.gte) return row[key] instanceof Date && (row[key] as Date).getTime() >= cond.gte.getTime();
    }
    return (row[key] ?? null) === value;
  });
}

vi.mock("@/lib/db", () => {
  const db: Record<string, unknown> = {
    $transaction: async <T>(fn: (tx: Record<string, unknown>) => Promise<T>) => fn(db),
    publication: {
      findMany: async ({ where }: { where?: Record<string, unknown> } = {}) =>
        state.publications.filter((p) => matches(p, where)).map((p) => ({ ...p })),
      findUnique: async ({ where }: { where: { id: string } }) =>
        state.publications.find((p) => p.id === where.id) ?? null,
    },
    publicationCheckItem: {
      findUnique: async ({ where }: { where: { id: string } }) => {
        const hit = state.checkItems.find((i) => i.id === where.id);
        return hit ? { linkedIssueNumber: null, ...hit } : null;
      },
      findMany: async ({ where }: { where?: Record<string, unknown> } = {}) =>
        state.checkItems.filter((i) => matches(i, where)).map((i) => ({ ...i })),
      deleteMany: async ({ where }: { where?: Record<string, unknown> } = {}) => {
        const before = state.checkItems.length;
        state.checkItems = state.checkItems.filter((i) => !matches(i, where));
        return { count: before - state.checkItems.length };
      },
      upsert: async ({
        where,
        create,
        update,
      }: {
        where: { publicationId_itemKey: { publicationId: string; itemKey: string } };
        create: Record<string, unknown>;
        update: Record<string, unknown>;
      }) => {
        const hit = state.checkItems.find(
          (i) =>
            i.publicationId === where.publicationId_itemKey.publicationId &&
            i.itemKey === where.publicationId_itemKey.itemKey,
        );
        if (hit) {
          Object.assign(hit, update);
          return hit;
        }
        const row = {
          id: `ci${state.checkItems.length + 1}`,
          status: "pending",
          checkedBy: null,
          evidence: null,
          autoCheckNote: null,
          autoCheckedAt: null,
          resolvedAt: null,
          linkedIssueNumber: null,
          linkedIssueUrl: null,
          ...create,
        };
        state.checkItems.push(row);
        return row;
      },
      updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        const hits = state.checkItems.filter((i) => matches(i, where));
        for (const hit of hits) Object.assign(hit, data);
        return { count: hits.length };
      },
    },
    publicationFix: {
      findFirst: async ({ where }: { where?: Record<string, unknown> } = {}) =>
        state.fixes.find((f) => matches(f, where)) ?? null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: `fix${state.fixes.length + 1}`, ...data };
        state.fixes.push(row);
        return row;
      },
      delete: async ({ where }: { where: { id: string } }) => {
        state.fixes = state.fixes.filter((f) => f.id !== where.id);
      },
    },
    publicationEvent: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        state.events.push(data);
        return data;
      },
    },
  };
  return { db };
});

vi.mock("@/lib/dispatch/release-fix-jobs", () => ({
  requestReleaseFixJob: mocks.requestReleaseFixJob,
}));

vi.mock("@/lib/github/app-auth", () => ({
  getInstallationToken: vi.fn().mockResolvedValue("tok"),
}));

vi.mock("@/lib/github/issues-api", () => ({
  createIssue: mocks.createIssue,
  findIssueByBodyMarker: mocks.findIssueByBodyMarker,
}));

import {
  applyPostReleaseCheckReport,
  createCheckItemIssueOnce,
  launchPostReleaseChecks,
  POST_RELEASE_VERIFY_MODE,
  replaceReviewUnverifiedItems,
  withCheckItemIssueLock,
} from "@/lib/publish-flow/post-release-check-run";

describe("post-release-check-run（#6815）", () => {
  beforeEach(() => {
    state.publications = [];
    state.checkItems = [];
    state.fixes = [];
    state.events = [];
    mocks.requestReleaseFixJob.mockReset();
    mocks.createIssue.mockReset();
    mocks.findIssueByBodyMarker.mockReset();
  });

  it("保存に失敗した回に作ったIssueがあれば、作り直さず再利用する（#6911）", async () => {
    const ctx = { owner: "example", repo: "app", token: "tok" };
    mocks.findIssueByBodyMarker.mockResolvedValue({ number: 7 });

    const issue = await createCheckItemIssueOnce(ctx, "ci1", { title: "t", body: "b" });

    expect(issue.number).toBe(7);
    expect(mocks.createIssue).not.toHaveBeenCalled();
  });

  it("同じ項目への起案は直列化し、先の回が失敗しても次を実行する（#6911）", async () => {
    const order: string[] = [];
    const first = withCheckItemIssueLock("ci1", async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      order.push("first");
      throw new Error("失敗");
    });
    const second = withCheckItemIssueLock("ci1", async () => {
      order.push("second");
    });

    await expect(first).rejects.toThrow("失敗");
    await second;
    expect(order).toEqual(["first", "second"]);
  });

  it("候補（candidateKey）が変わったら旧review_unverified項目を置き換える", async () => {
    await replaceReviewUnverifiedItems("p1", "base:headA", [
      {
        itemKey: "review:old",
        source: "review_unverified",
        candidateKey: "base:headA",
        title: "旧項目",
        detail: "Aの未確認",
      },
    ]);
    await replaceReviewUnverifiedItems("p1", "base:headB", [
      {
        itemKey: "review:new",
        source: "review_unverified",
        candidateKey: "base:headB",
        title: "新項目",
        detail: "Bの未確認",
      },
    ]);

    expect(state.checkItems.map((i) => i.itemKey)).toEqual(["review:new"]);
  });

  it("引き継ぎ元のcancelled公開の未確認項目も含め、done公開1件につき1回だけ自動確認を起動する", async () => {
    const finishedAt = new Date("2027-01-01T12:00:00Z");
    state.publications.push(
      {
        id: "origin",
        repositoryFullName: "example/app",
        sequence: 10,
        branch: "release/10",
        status: "cancelled",
        originPublicationId: null,
        finishedAt,
      },
      {
        id: "hotfix",
        repositoryFullName: "example/app",
        sequence: 11,
        branch: "release/11",
        status: "done",
        originPublicationId: "origin",
        pullRequestNumber: 55,
        baseSha: "base1",
        headSha: "head1",
        mergeSha: "merge1",
        frozenSha: "frozen1",
        finishedAt,
      },
    );
    state.checkItems.push({
      id: "ci1",
      publicationId: "origin",
      itemKey: "review:config_migration",
      source: "review_unverified",
      title: "設定・移行",
      detail: "確認内容",
      status: "pending",
      autoCheckedAt: null,
    });
    mocks.requestReleaseFixJob.mockResolvedValue({ ok: true, jobId: "job1" });

    const first = await launchPostReleaseChecks({ now: new Date("2027-01-01T13:00:00Z") });
    const second = await launchPostReleaseChecks({ now: new Date("2027-01-01T13:10:00Z") });

    expect(first).toBe(1);
    expect(second).toBe(0);
    expect(state.fixes).toHaveLength(1);
    expect(state.fixes[0].mode).toBe(POST_RELEASE_VERIFY_MODE);
    expect(mocks.requestReleaseFixJob).toHaveBeenCalledTimes(1);
  });

  it("報告結果に応じて自動確認済み・Issue起案・未確認維持を反映する", async () => {
    const pub = {
      id: "p1",
      repositoryFullName: "example/app",
      branch: "release/12",
      version: "1.2.3",
      pullRequestNumber: 90,
      originPublicationId: null,
    } as Publication;
    state.publications.push(pub);
    state.checkItems.push(
      {
        id: "i1",
        publicationId: "p1",
        itemKey: "review:a",
        source: "review_unverified",
        title: "項目A",
        detail: "確認A",
        status: "pending",
        linkedIssueNumber: null,
        autoCheckNote: null,
        evidence: null,
      },
      {
        id: "i2",
        publicationId: "p1",
        itemKey: "review:b",
        source: "review_unverified",
        title: "項目B",
        detail: "確認B",
        status: "pending",
        linkedIssueNumber: null,
        autoCheckNote: null,
        evidence: null,
      },
      {
        id: "i3",
        publicationId: "p1",
        itemKey: "review:c",
        source: "review_unverified",
        title: "項目C",
        detail: "確認C",
        status: "pending",
        linkedIssueNumber: null,
        autoCheckNote: null,
        evidence: null,
      },
    );
    mocks.createIssue.mockResolvedValue({ number: 777 });

    await applyPostReleaseCheckReport(
      { owner: "example", repo: "app", token: "tok" },
      pub,
      { id: "fix1" } as PublicationFix,
      {
        outcome: "verified",
        manualSteps: [],
        postRelease: [],
        resultSha: null,
        summary: "確認完了",
        costUsd: 0.2,
        question: null,
        checkResults: [
          { itemKey: "review:a", status: "passed", evidence: "run #12で適用確認" },
          { itemKey: "review:b", status: "failed", evidence: "不整合を検出" },
          { itemKey: "review:c", status: "passed", evidence: "" }, // 根拠なし→unconfirmed
        ],
      },
    );

    const byKey = new Map(state.checkItems.map((i) => [i.itemKey, i]));
    expect(byKey.get("review:a")).toMatchObject({
      status: "passed",
      checkedBy: "auto",
      evidence: "run #12で適用確認",
    });
    expect(byKey.get("review:b")).toMatchObject({
      status: "issue_created",
      checkedBy: "auto",
      linkedIssueNumber: 777,
      linkedIssueUrl: "https://github.com/example/app/issues/777",
    });
    expect(byKey.get("review:c")).toMatchObject({
      status: "pending",
      autoCheckNote: expect.stringContaining("根拠が無い"),
    });
  });
});
