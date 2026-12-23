import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, unknown> & { id: string };
const { requests, jobs, repositories, closedIssues } = vi.hoisted(() => ({
  closedIssues: [] as { number: number; repository: { fullName: string } }[],
  requests: [] as Row[],
  jobs: [] as Row[],
  repositories: [] as Row[],
}));
let hosts: Record<string, unknown>[] = [];
let seq = 0;

function matches(row: Row, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([key, cond]) => {
    if (key === "OR") return (cond as Record<string, unknown>[]).some((w) => matches(row, w));
    if (key === "AND") return (cond as Record<string, unknown>[]).every((w) => matches(row, w));
    if (key === "installation") return true;
    const value = row[key] ?? null;
    if (cond && typeof cond === "object" && !(cond instanceof Date)) {
      const c = cond as Record<string, unknown>;
      if ("in" in c) return (c.in as unknown[]).includes(value);
      if ("not" in c) return value !== c.not;
      if ("lte" in c) return value !== null && (value as Date) <= (c.lte as Date);
      if ("gte" in c) return value !== null && (value as Date) >= (c.gte as Date);
    }
    if (cond instanceof Date) return (value as Date)?.getTime() === cond.getTime();
    return value === cond;
  });
}

function table(rows: Row[], prefix: string, defaults: () => Record<string, unknown>) {
  return {
    findUnique: async ({ where }: { where: Record<string, unknown> }) => {
      const row = rows.find((r) => matches(r, where));
      return row ? { ...row } : null;
    },
    findFirst: async ({ where }: { where: Record<string, unknown> }) => {
      const row = rows.find((r) => matches(r, where));
      return row ? { ...row } : null;
    },
    findMany: async ({ where }: { where: Record<string, unknown> }) =>
      rows.filter((r) => matches(r, where)).map((r) => ({ ...r })),
    count: async ({ where }: { where: Record<string, unknown> }) => rows.filter((r) => matches(r, where)).length,
    create: async ({ data }: { data: Record<string, unknown> }) => {
      const row = { ...defaults(), ...data, id: `${prefix}${(seq += 1)}` } as Row;
      rows.push(row);
      return { ...row };
    },
    update: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
      const row = rows.find((r) => matches(r, where))!;
      Object.assign(row, data);
      return { ...row };
    },
    updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
      const hit = rows.filter((r) => matches(r, where));
      hit.forEach((r) => Object.assign(r, data));
      return { count: hit.length };
    },
  };
}

vi.mock("@/lib/db", () => {
  const db: Record<string, unknown> = {
    secretInputRequest: table(requests, "req", () => ({
      status: "waiting",
      replaceExisting: false,
      createdAt: new Date("2026-01-01T00:00:00Z"),
      updatedAt: new Date("2026-01-01T00:00:00Z"),
    })),
    dispatchJob: table(jobs, "job", () => ({ message: null })),
    dispatchHost: { findMany: async () => hosts },
    issue: { findMany: async () => closedIssues },
    repository: table(repositories, "repo", () => ({})),
  };
  db.$transaction = async (run: (tx: unknown) => unknown) => run(db);
  return { db };
});

const enqueue = vi.fn();
vi.mock("@/lib/dispatch/jobs", () => ({ enqueueSessionControlJob: (...a: unknown[]) => enqueue(...a) }));
const findSession = vi.fn();
vi.mock("@/lib/dispatch/sessions", () => ({ findDispatchSessionForIssue: () => findSession() }));
vi.mock("@/lib/dispatch/installation-token", () => ({ resolveInstallationToken: async () => "tok" }));
vi.mock("@/lib/dispatch/wake-notify", () => ({ notifyDispatchHostWake: vi.fn() }));
const addCheckUser = vi.fn<(...a: unknown[]) => Promise<unknown>>(async () => []);
vi.mock("@/lib/dispatch/check-user-labels", () => ({ addCheckUserWithReason: (...a: unknown[]) => addCheckUser(...a) }));
const clearCheckUser = vi.fn<(...a: unknown[]) => Promise<unknown>>(async () => true);
vi.mock("@/lib/dispatch/session-escalation", () => ({
  resolveFixedInstructionCheckUser: (...a: unknown[]) => clearCheckUser(...a),
}));
const createComment = vi.fn<(...a: unknown[]) => Promise<unknown>>(async () => ({}));
vi.mock("@/lib/github/issues-api", () => ({ createComment: (...a: unknown[]) => createComment(...a) }));
const fetchFile = vi.fn();
vi.mock("@/lib/github/release-api", () => ({ fetchFileTextAtRef: (...a: unknown[]) => fetchFile(...a) }));
vi.mock("@/lib/ios-extension-sources", () => ({ fetchBranchHeadSha: async () => "a".repeat(40) }));
vi.mock("@/lib/github/app-auth", () => ({ getInstallationToken: async () => "tok" }));

import { SECRET_CANCELED_INSTRUCTION } from "@/lib/dispatch/secret-input";
import {
  cancelSecretInput,
  listSecretInputViews,
  notifySecretRegistered,
  requestSecretInput,
  settleSecretNotify,
  settleSecretProvision,
  submitSecretInput,
  sweepSecretInputs,
  takeSecretValue,
} from "@/lib/dispatch/secret-input-run";

const VALUE = "dummy-secret-value-123";
const REPO = "guchi-apps/sample";
const TARGET = { repositoryFullName: REPO, issueNumber: 5 };
const MANIFEST = [
  "KEY_A\trepo\tsecret\tKEY_A\top://apps/sample/key-a",
  "KEY_B\trepo\tsecret\tKEY_B\top://apps/sample/key-b",
  "KEY_C\trepo\tsecret\tKEY_C\top://apps/Server/key-c",
].join("\n");

async function request(key = "KEY_A") {
  const result = await requestSecretInput({ ...TARGET, key, purpose: "サンプルAPIの呼び出し", ref: "issue-5" });
  if (!result.ok) throw new Error(result.message);
  return result.id;
}
const row = (id: string) => requests.find((r) => r.id === id)!;
const submit = (id: string, replace = false) => submitSecretInput({ id, userId: "u1", value: VALUE, replace });

/** 値を送り、ジョブをsubpcが取った状態にする */
async function submitted(key = "KEY_A") {
  const id = await request(key);
  expect(await submit(id)).toEqual({ ok: true });
  const jobId = row(id).jobId as string;
  Object.assign(jobs.find((j) => j.id === jobId)!, { status: "CLAIMED", claimedByHost: "subpc" });
  return { id, jobId };
}

beforeEach(() => {
  requests.length = 0;
  jobs.length = 0;
  repositories.length = 0;
  closedIssues.length = 0;
  repositories.push({ id: "r1", fullName: REPO, defaultBranch: "main", archived: false, installation: { installationId: 1 } });
  hosts = [{ name: "subpc", secretProvisionCapable: true, lastSeenAt: new Date(), priority: 1 }];
  vi.clearAllMocks();
  vi.stubEnv("GITHUB_USER_TOKEN_ENCRYPTION_KEY", Buffer.alloc(32, 7).toString("base64"));
  fetchFile.mockResolvedValue(MANIFEST);
  findSession.mockResolvedValue({ host: "subpc", state: "ALIVE" });
  enqueue.mockImplementation(async () => {
    const job = { id: `notify${(seq += 1)}`, status: "QUEUED", message: null };
    jobs.push(job);
    return { ok: true, job };
  });
});

describe("依頼", () => {
  it("登録先をコミットに固定し、コメントと確認待ちを付ける", async () => {
    const id = await request();
    expect(row(id)).toMatchObject({ commitSha: "a".repeat(40), opReference: "op://apps/sample/key-a", status: "waiting" });
    expect(createComment).toHaveBeenCalledTimes(1);
    expect(addCheckUser).toHaveBeenCalledWith("guchi-apps", "sample", 5, "tok", "input");
  });

  it("行が無いキーは断り、同じキーの依頼し直しは1件のまま", async () => {
    const missing = await requestSecretInput({ ...TARGET, key: "NONE", purpose: "x", ref: "issue-5" });
    expect(missing.ok).toBe(false);
    expect(await request()).toBe(await request());
    expect(requests).toHaveLength(1);
  });
});

describe("値の受け渡し", () => {
  it("暗号化して保存し、取ったホストへ1回だけ渡して消す", async () => {
    const { id, jobId } = await submitted();
    expect(row(id).encryptedValue).toEqual(expect.any(String));
    expect(JSON.stringify([requests, jobs])).not.toContain(VALUE);

    expect(await takeSecretValue({ jobId, host: "other" })).toBeNull();
    expect(await takeSecretValue({ jobId, host: "subpc" })).toMatchObject({ repository: REPO, key: "KEY_A", value: VALUE });
    expect(row(id).encryptedValue).toBeNull();
    expect(await takeSecretValue({ jobId, host: "subpc" })).toBeNull();
  });

  it("期限切れの値は渡さず、巡回で消す", async () => {
    const { id, jobId } = await submitted();
    const later = new Date(Date.now() + 6 * 60_000);
    expect(await takeSecretValue({ jobId, host: "subpc", now: later })).toBeNull();
    await sweepSecretInputs(later);
    expect(row(id).encryptedValue).toBeNull();
  });

  it("対応ホストがいなければ、値を保存せずに断る", async () => {
    hosts = [];
    const id = await request();
    expect((await submit(id)).ok).toBe(false);
    expect(row(id).encryptedValue ?? null).toBeNull();
    expect(jobs).toHaveLength(0);
  });

  it("画面へ返す形にもコメントにも、値・暗号文を含めない", async () => {
    const { id, jobId } = await submitted();
    const cipher = row(id).encryptedValue as string;
    const before = JSON.stringify(await listSecretInputViews("u1"));
    await settleSecretProvision({ jobId, succeeded: true, failure: "unknown" });
    const all = before + JSON.stringify(await listSecretInputViews("u1")) + JSON.stringify(createComment.mock.calls);
    expect(all).toContain("KEY_A");
    expect(all).not.toContain(VALUE);
    expect(all).not.toContain(cipher);
  });
});

describe("結果の反映", () => {
  it("失敗したら値を消し、確認待ちを残したまま入れ直せる", async () => {
    const { id, jobId } = await submitted();
    await settleSecretProvision({ jobId, succeeded: false, failure: "sync_failed" });
    expect(row(id)).toMatchObject({ status: "failed", encryptedValue: null });
    expect(enqueue).not.toHaveBeenCalled();
    expect(clearCheckUser).not.toHaveBeenCalled();
    expect(await submit(id)).toEqual({ ok: true });
  });

  it("報告が届かないまま終わったジョブは、巡回が失敗へ進める", async () => {
    const { id, jobId } = await submitted();
    jobs.find((j) => j.id === jobId)!.status = "TIMEOUT";
    await sweepSecretInputs();
    expect(row(id)).toMatchObject({ status: "failed", failureKind: "not_processed", encryptedValue: null });
  });

  it("pollerの失敗報告の直後は、巡回が理由を上書きしない", async () => {
    const { id, jobId } = await submitted();
    Object.assign(jobs.find((j) => j.id === jobId)!, { status: "FAILED", finishedAt: new Date() });
    await sweepSecretInputs();
    expect(row(id).status).toBe("submitted");
    await settleSecretProvision({ jobId, succeeded: false, failure: "exists" });
    expect(row(id)).toMatchObject({ status: "failed", failureKind: "exists" });
  });

  it("依頼をすべて取り消したら知らせ、届いた時点で確認待ちを外す", async () => {
    const a = await request("KEY_A");
    const b = await request("KEY_B");
    await cancelSecretInput(a, "u1");
    expect(enqueue).not.toHaveBeenCalled();
    await cancelSecretInput(b, "u1");
    expect(enqueue.mock.calls[0][0]).toMatchObject({ instruction: SECRET_CANCELED_INSTRUCTION });
    await settleSecretNotify({ jobId: row(b).notifyJobId as string, status: "SUCCEEDED", message: null });
    expect(clearCheckUser).toHaveBeenCalledTimes(1);
    expect(await listSecretInputViews("u1")).toEqual([]);
  });

  it("取り消しを知らせられなければ送り直せて、依頼し直したら消える", async () => {
    findSession.mockResolvedValue(null);
    const id = await request();
    await cancelSecretInput(id, "u1");
    expect((await listSecretInputViews("u1"))[0]).toMatchObject({ status: "canceled", notify: "failed" });
    await request();
    expect((await listSecretInputViews("u1")).map((v) => v.status)).toEqual(["waiting"]);
  });

  it("closeされたIssueの依頼は画面へ返さない", async () => {
    await request();
    closedIssues.push({ number: 5, repository: { fullName: REPO } });
    expect(await listSecretInputViews("u1")).toEqual([]);
  });

  it("すべて登録してから1回だけ知らせ、届いた時点で確認待ちを外す", async () => {
    const a = await submitted("KEY_A");
    const b = await submitted("KEY_B");
    await settleSecretProvision({ jobId: a.jobId, succeeded: true, failure: "unknown" });
    expect(enqueue).not.toHaveBeenCalled();
    await settleSecretProvision({ jobId: b.jobId, succeeded: true, failure: "unknown" });
    await settleSecretProvision({ jobId: b.jobId, succeeded: true, failure: "unknown" });
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue.mock.calls[0][0]).toMatchObject({ kind: "INSTRUCTION", recovery: false });
    expect(clearCheckUser).not.toHaveBeenCalled();

    const notifyJobId = row(b.id).notifyJobId as string;
    await settleSecretNotify({ jobId: notifyJobId, status: "SUCCEEDED", message: null });
    expect(clearCheckUser).toHaveBeenCalledTimes(1);
    expect(row(a.id).notifiedAt).toBeInstanceOf(Date);
  });

  it("見送られたら確認待ちを残し、値を入れ直さずに送り直せる", async () => {
    const { id, jobId } = await submitted();
    await settleSecretProvision({ jobId, succeeded: true, failure: "unknown" });
    await settleSecretNotify({ jobId: row(id).notifyJobId as string, status: "SKIPPED", message: "セッションが作業中です" });
    expect(clearCheckUser).not.toHaveBeenCalled();
    expect((await listSecretInputViews("u1"))[0]).toMatchObject({ status: "registered", notify: "failed" });

    expect(await notifySecretRegistered(TARGET, "u1")).toEqual({ ok: true });
    await settleSecretNotify({ jobId: row(id).notifyJobId as string, status: "SUCCEEDED", message: null });
    expect(clearCheckUser).toHaveBeenCalledTimes(1);
  });

  it("連絡済みの後に送り直されても、何も送らない", async () => {
    const { id, jobId } = await submitted();
    await settleSecretProvision({ jobId, succeeded: true, failure: "unknown" });
    await settleSecretNotify({ jobId: row(id).notifyJobId as string, status: "SUCCEEDED", message: null });
    expect(await notifySecretRegistered(TARGET, "u1")).toEqual({ ok: true });
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it("セッションが終了していれば送らず、理由を残す", async () => {
    findSession.mockResolvedValue(null);
    const { jobId } = await submitted();
    await settleSecretProvision({ jobId, succeeded: true, failure: "unknown" });
    expect(enqueue).not.toHaveBeenCalled();
    expect((await listSecretInputViews("u1"))[0].notifyFailure).toContain("セッションを復旧");
  });

  it("残りを取り消すと、登録済みのぶんを知らせる", async () => {
    const a = await submitted("KEY_A");
    const other = await request("KEY_B");
    await settleSecretProvision({ jobId: a.jobId, succeeded: true, failure: "unknown" });
    expect(await cancelSecretInput(other, "u1")).toEqual({ ok: true });
    expect(enqueue).toHaveBeenCalledTimes(1);
  });
});

describe("置き換え", () => {
  async function stoppedByExisting(key: string) {
    const { id, jobId } = await submitted(key);
    await settleSecretProvision({ jobId, succeeded: false, failure: "exists" });
    return id;
  }

  it("既に値があって止まったとき以外は選べない", async () => {
    expect((await submit(await request(), true)).ok).toBe(false);
  });

  it("他から参照されていないアプリ自身の項目だけを許す", async () => {
    expect(await submit(await stoppedByExisting("KEY_A"), true)).toEqual({ ok: true });
    expect((await submit(await stoppedByExisting("KEY_C"), true)).ok).toBe(false);
  });

  it("他のリポジトリが参照していれば断り、確かめられないときも断る", async () => {
    repositories.push({ id: "r2", fullName: "guchi-apps/other", defaultBranch: "main", archived: false, installation: { installationId: 1 } });
    const id = await stoppedByExisting("KEY_A");
    fetchFile.mockResolvedValue("X\trepo\tsecret\tX\top://apps/sample/key-a");
    expect((await submit(id, true)).ok).toBe(false);
    fetchFile.mockRejectedValue(new Error("boom"));
    expect((await submit(id, true)).ok).toBe(false);
    fetchFile.mockResolvedValue(null);
    expect(await submit(id, true)).toEqual({ ok: true });
  });
});
