import { beforeEach, describe, expect, it, vi } from "vitest";

/** 新方式への切り替えは、版上げcallerと参照先の本体が揃うまで受け付けない（#5886） */

const store = vi.hoisted(() => ({
  files: new Map<string, { kind: "found"; text: string } | { kind: "missing" } | { kind: "error"; status: number | null }>(),
  upsert: vi.fn(async () => ({})),
}));

vi.mock("@/lib/db", () => ({
  db: {
    publication: { findFirst: async () => null },
    repository: { findFirst: async () => ({ ownerLogin: "guchi-apps", name: "morrow", installation: { installationId: 1 } }) },
    publishFlowSetting: { upsert: store.upsert },
  },
}));
vi.mock("@/lib/github/app-auth", () => ({ getInstallationToken: async () => "t" }));
vi.mock("@/lib/github/release-api", () => ({
  fetchOpenPullRequestsForBase: async () => [],
  fetchRepositoryFileText: async (owner: string, repo: string, path: string, ref: string) =>
    store.files.get(`${owner}/${repo}/${path}@${ref}`) ?? { kind: "missing" },
}));

import { setPublishFlowEnabled } from "@/lib/publish-flow/view";

const CALLER = "guchi-apps/morrow/.github/workflows/release-flow-version.yml@develop";
const REUSABLE = "guchi-apps/issue-deck/.github/workflows/reusable-release-flow-version.yml@workflows/v57";
const remoteCaller = { kind: "found" as const, text: "jobs:\n  bump:\n    uses: guchi-apps/issue-deck/.github/workflows/reusable-release-flow-version.yml@workflows/v57\n" };

beforeEach(() => {
  store.files.clear();
  vi.clearAllMocks();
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
});
