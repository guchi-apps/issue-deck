import { beforeEach, describe, expect, it, vi } from "vitest";

/** 新方式への切り替えは、版上げcallerと参照先の本体が揃うまで受け付けない（#5886） */

const store = vi.hoisted(() => ({
  files: new Map<string, { kind: "found"; text: string } | { kind: "missing" } | { kind: "error"; status: number | null }>(),
  upsert: vi.fn(async () => ({})),
  publication: null as Record<string, unknown> | null,
  appSetting: null as Record<string, unknown> | null,
  issues: [] as Record<string, unknown>[],
  questions: [] as Record<string, unknown>[],
  sessions: [] as Record<string, unknown>[],
  issueFindMany: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  db: {
    publication: { findFirst: async () => store.publication },
    publicationEvent: { findMany: async () => [] },
    issue: { findMany: store.issueFindMany },
    sessionQuestionRequest: { findMany: async () => store.questions },
    dispatchSession: { findMany: async () => store.sessions },
    repository: { findFirst: async () => ({ ownerLogin: "guchi-apps", name: "morrow", installation: { installationId: 1 } }) },
    publishFlowSetting: { upsert: store.upsert, findUnique: async () => ({ enabled: true }) },
    appSetting: { findUnique: async () => store.appSetting },
  },
}));
vi.mock("@/lib/github/app-auth", () => ({ getInstallationToken: async () => "t" }));
vi.mock("@/lib/github/release-api", () => ({
  fetchOpenPullRequestsForBase: async () => [],
  fetchRepositoryFileText: async (owner: string, repo: string, path: string, ref: string) =>
    store.files.get(`${owner}/${repo}/${path}@${ref}`) ?? { kind: "missing" },
}));

import { loadPublishFlowView, setPublishFlowEnabled } from "@/lib/publish-flow/view";

const CALLER = "guchi-apps/morrow/.github/workflows/release-flow-version.yml@develop";
const LABELS = "guchi-apps/morrow/.github/workflows/issue-labels.yml@develop";
const REUSABLE ="guchi-apps/issue-deck/.github/workflows/reusable-release-flow-version.yml@workflows/v57";
const remoteCaller = { kind: "found" as const, text: "jobs:\n  bump:\n    uses: guchi-apps/issue-deck/.github/workflows/reusable-release-flow-version.yml@workflows/v57\n" };

beforeEach(() => {
  store.files.clear();
  store.publication = null;
  store.issues = [];
  store.questions = [];
  store.sessions = [];
  vi.clearAllMocks();
  store.issueFindMany.mockImplementation(async () => store.issues);
});

describe("setPublishFlowEnabled（#5886）", () => {
  it("callerがdevelopに無ければ切り替えない", async () => {
    const result = await setPublishFlowEnabled("guchi-apps/morrow", true, "u1");
    expect(result).toMatchObject({ ok: false, message: expect.stringContaining("developにありません") });
    expect(store.upsert).not.toHaveBeenCalled();
  });

  it("参照タグに本体が無ければ（タグを配る前）切り替えない", async () => {
    store.files.set(CALLER, remoteCaller);
    const result = await setPublishFlowEnabled("guchi-apps/morrow", true, "u1");
    expect(result).toMatchObject({ ok: false, message: expect.stringContaining("guchi-apps/issue-deck@workflows/v57") });
    expect(store.upsert).not.toHaveBeenCalled();
  });

  it("読めなかったときは、無いと断定せず切り替えない", async () => {
    store.files.set(CALLER, { kind: "error", status: 502 });
    expect(await setPublishFlowEnabled("guchi-apps/morrow", true, "u1")).toMatchObject({ ok: false, message: expect.stringContaining("確かめられませんでした") });
  });

  it("callerと参照先の本体が揃えば切り替える。旧方式へ戻すときは確かめない", async () => {
    store.files.set(CALLER, remoteCaller);
    store.files.set(REUSABLE, { kind: "found", text: "on: workflow_call" });
    expect(await setPublishFlowEnabled("guchi-apps/morrow", true, "u1")).toEqual({ ok: true });
    store.files.clear();
    expect(await setPublishFlowEnabled("guchi-apps/morrow", false, "u1")).toEqual({ ok: true });
    expect(store.upsert).toHaveBeenCalledTimes(2);
  });

  it("issue-labels.ymlの参照タグがv57より古ければ切り替えない（#5919）", async () => {
    store.files.set(CALLER, remoteCaller);
    store.files.set(REUSABLE, { kind: "found", text: "on: workflow_call" });
    const labels = (tag: string) => ({
      kind: "found" as const,
      text: `jobs:\n  labels:\n    uses: guchi-apps/issue-deck/.github/workflows/reusable-issue-labels.yml@workflows/${tag}\n`,
    });
    store.files.set(LABELS, labels("v56"));
    expect(await setPublishFlowEnabled("guchi-apps/morrow", true, "u1")).toMatchObject({ ok: false, message: expect.stringContaining("workflows/v56") });
    expect(store.upsert).not.toHaveBeenCalled();
    store.files.set(LABELS, labels("v57"));
    expect(await setPublishFlowEnabled("guchi-apps/morrow", true, "u1")).toEqual({ ok: true });
  });
});

describe("loadPublishFlowViewの公開対象（#5904）", () => {
  it("同期PRと、取り込み済みの「変更を外す」で外したPRを分けて返す", async () => {
    const fix = (mode: string, status: string, instruction: string) => ({
      mode,
      status,
      instruction,
      userOrdered: true,
      costUsd: 0,
      budgetUsd: 0,
      finishedAt: null,
    });
    store.publication = {
      contents: { pullRequests: [1, 2, 3], issues: [], systemPullRequests: [3] },
      checks: [],
      events: [],
      tasks: [],
      questions: [],
      fixes: [
        fix("drop", "applied", "利用者の回答により、#2の変更を公開から外す"),
        fix("drop", "failed", "利用者の回答により、#1の変更を公開から外す"),
      ],
      status: "running",
      createdAt: new Date("2026-11-29T00:00:00Z"),
      finishedAt: null,
    };
    const { publication } = await loadPublishFlowView("guchi-apps/morrow");
    expect(publication).toMatchObject({
      contents: { pullRequests: [1, 2, 3], issues: [] },
      systemPullRequests: [3],
      droppedPullRequests: [2],
    });
  });
});

describe("loadPublishFlowViewの起票した作業の状態（#6100）", () => {
  const done = (tasks: { kind: string; issueNumber: number; title: string }[]) => ({
    contents: { pullRequests: [], issues: [], systemPullRequests: [] },
    checks: [],
    events: [],
    tasks,
    questions: [],
    fixes: [],
    status: "done",
    createdAt: new Date("2026-11-29T00:00:00Z"),
    finishedAt: new Date("2026-11-29T01:00:00Z"),
  });

  it("回答待ち・生きているセッション・closeを各Issueの状態にする", async () => {
    store.publication = done([
      { kind: "post_release", issueNumber: 90, title: "公開後に対応すること（release/3）" },
      { kind: "manual", issueNumber: 91, title: "[手作業] VPS: 設定を足す" },
      { kind: "post_release", issueNumber: 92, title: "公開後に対応すること（release/2）" },
    ]);
    store.issues = [
      { number: 90, state: "OPEN", projectStatus: "Implementation", labels: [{ name: "11.local" }] },
      { number: 91, state: "CLOSED", projectStatus: "Ready", labels: [] },
      { number: 92, state: "OPEN", projectStatus: "Implementation", labels: [] },
    ];
    store.questions = [{ issueNumber: 90 }];
    // 92は古い終了済みより、生きているセッションを優先する
    store.sessions = [
      { issueNumber: 92, state: "EXITED", activity: null },
      { issueNumber: 92, state: "ALIVE", activity: "WORKING" },
    ];
    const { publication } = await loadPublishFlowView("guchi-apps/morrow");
    expect(publication?.tasks.map((t) => [t.issueNumber, t.state?.kind ?? null])).toEqual([
      [90, "question"],
      [91, "done"],
      [92, "running"],
    ]);
  });

  it("読めなくても公開の表示は止めず、状態を出さない", async () => {
    store.publication = done([{ kind: "post_release", issueNumber: 90, title: "公開後に対応すること（release/3）" }]);
    store.issueFindMany.mockRejectedValue(new Error("db down"));
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { publication } = await loadPublishFlowView("guchi-apps/morrow");
    expect(publication?.tasks).toEqual([
      { kind: "post_release", issueNumber: 90, title: "公開後に対応すること（release/3）", state: null },
    ]);
    spy.mockRestore();
  });
});
