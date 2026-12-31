import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const findUnique = vi.fn();
const createUsage = vi.fn();
const create = vi.fn();
const update = vi.fn();
const findClient = vi.fn();
const updateClient = vi.fn();

vi.mock("@/lib/db", () => ({
  db: {
    sharedToken: {
      get findUnique() {
        return findUnique;
      },
      get create() {
        return create;
      },
      get update() {
        return update;
      },
    },
    sharedTokenClient: {
      get findUnique() {
        return findClient;
      },
      get update() {
        return updateClient;
      },
    },
    sharedTokenUsage: {
      get create() {
        return createUsage;
      },
    },
  },
}));

const notifyUnexpected = vi.fn().mockResolvedValue("expected");
vi.mock("@/lib/shared-token-consumer-alert", () => ({
  notifyUnexpectedSharedTokenConsumer: (...args: unknown[]) => notifyUnexpected(...args),
}));
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: (fn: () => void) => void fn(),
}));

vi.mock("@/lib/crypto/secret-cipher", () => ({
  encryptSecret: (value: string) => `encrypted:${value}`,
  decryptSecret: (value: string) => value.replace(/^encrypted:/, ""),
}));

const { GET, POST, PUT } = await import("./route");
const { hashSharedTokenClientKey } = await import("@/lib/shared-token-clients");

function request(path: string, init: ConstructorParameters<typeof NextRequest>[1] = {}) {
  return new NextRequest(`http://localhost${path}`, init);
}

describe("共有トークンAPI", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.SHARED_TOKEN_API_SECRET = "shared-secret";
    process.env.SHARED_TOKEN_WRITE_SECRET = "write-secret";
  });

  it("未設定の認証値を503で区別する", async () => {
    delete process.env.SHARED_TOKEN_API_SECRET;
    const res = await GET(request("/api/shared-tokens?name=TOKEN"));
    expect(res.status).toBe(503);
    expect(findUnique).not.toHaveBeenCalled();
  });

  it("不正なBearer値を401で拒否する", async () => {
    const res = await GET(
      request("/api/shared-tokens?name=TOKEN", { headers: { authorization: "Bearer wrong" } }),
    );
    expect(res.status).toBe(401);
    expect(findUnique).not.toHaveBeenCalled();
  });

  it("取得時に利用元を記録し、暗号化前の値だけを返す", async () => {
    findUnique.mockResolvedValue({ id: "token-1", name: "TOKEN", encryptedValue: "encrypted:value" });
    createUsage.mockResolvedValue({});

    const res = await GET(
      request("/api/shared-tokens?name=TOKEN", {
        headers: {
          authorization: "Bearer shared-secret",
          "x-shared-token-consumer": "example-app",
        },
      }),
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ name: "TOKEN", value: "value" });
    expect(createUsage).toHaveBeenCalledWith({
      data: { sharedTokenId: "token-1", consumer: "example-app", action: "read", viaClientKey: false },
    });
    // 想定外の利用元の判定へは行と利用元だけを渡す（#4998）
    expect(notifyUnexpected).toHaveBeenCalledWith(expect.objectContaining({ id: "token-1", name: "TOKEN" }), "example-app");
  });

  it("想定外の利用元の通知が失敗しても取得は成功させる（#4998）", async () => {
    findUnique.mockResolvedValue({ id: "token-1", name: "TOKEN", encryptedValue: "encrypted:value" });
    createUsage.mockResolvedValue({});
    notifyUnexpected.mockRejectedValueOnce(new Error("db down"));
    const res = await GET(
      request("/api/shared-tokens?name=TOKEN", {
        headers: { authorization: "Bearer shared-secret", "x-shared-token-consumer": "hermes-agent" },
      }),
    );
    expect(res.status).toBe(200);
  });

  it("AIエージェントも認証済みなら登録でき、応答へ値を含めない", async () => {
    create.mockResolvedValue({ id: "token-1", name: "TOKEN" });
    const res = await POST(
      request("/api/shared-tokens", {
        method: "POST",
        headers: {
          authorization: "Bearer shared-secret",
          "content-type": "application/json",
          "x-shared-token-consumer": "ai-agent",
        },
        body: JSON.stringify({ name: "TOKEN", value: "secret-value" }),
      }),
    );

    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ id: "token-1", name: "TOKEN" });
    expect(create).toHaveBeenCalledWith({
      data: {
        name: "TOKEN",
        encryptedValue: "encrypted:secret-value",
        description: null,
        sourceReference: null,
        usages: { create: { consumer: "ai-agent", action: "create", viaClientKey: false } },
      },
    });
  });

  it("POSTで値を省略するとランダム値を生成して保存し、生成した値をその応答でだけ返す", async () => {
    create.mockResolvedValue({ id: "token-2", name: "AUTO" });
    const res = await POST(
      request("/api/shared-tokens", {
        method: "POST",
        headers: {
          authorization: "Bearer shared-secret",
          "content-type": "application/json",
          "x-shared-token-consumer": "ai-agent",
        },
        body: JSON.stringify({ name: "AUTO" }),
      }),
    );

    expect(res.status).toBe(201);
    const json = (await res.json()) as { generatedValue: string };
    expect(json.generatedValue).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(create.mock.calls[0][0].data.encryptedValue).toBe(`encrypted:${json.generatedValue}`);
  });

  const putRequest = (body: unknown) =>
    request("/api/shared-tokens", {
      method: "PUT",
      headers: {
        authorization: "Bearer shared-secret",
        "content-type": "application/json",
        "x-shared-token-consumer": "status-hub",
        "x-shared-token-write-authorization": "Bearer write-secret",
      },
      body: JSON.stringify(body),
    });

  it("PUTは値の省略（自動生成）を400で拒否する", async () => {
    const res = await PUT(putRequest({ name: "TOKEN" }));
    expect(res.status).toBe(400);
    expect(create).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it("PUTは既存の値を上書きし、操作updateを記録する（説明は省略時に保つ）", async () => {
    findUnique.mockResolvedValue({ id: "token-1", name: "TOKEN" });
    update.mockResolvedValue({ id: "token-1", name: "TOKEN" });
    const res = await PUT(putRequest({ name: "TOKEN", value: "new-value" }));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: "token-1", name: "TOKEN" });
    expect(update).toHaveBeenCalledWith({
      where: { id: "token-1" },
      data: {
        encryptedValue: "encrypted:new-value",
        usages: { create: { consumer: "status-hub", action: "update", viaClientKey: false } },
      },
    });
    expect(create).not.toHaveBeenCalled();
  });

  it("ログイン判定用トークンはStatusHub以外の利用元からPUT/POSTで書けない（#4164）", async () => {
    const headers = {
      authorization: "Bearer shared-secret",
      "content-type": "application/json",
      "x-shared-token-consumer": "example-app",
    };
    const body = JSON.stringify({ name: "ISSUE_DECK_ACCESS_APP_TOKEN", value: "bad" });
    const put = await PUT(request("/api/shared-tokens", { method: "PUT", headers, body }));
    const post = await POST(request("/api/shared-tokens", { method: "POST", headers, body }));
    expect(put.status).toBe(403);
    expect(post.status).toBe(403);
    expect(update).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it("ログイン判定用トークンはStatusHubの再発行経路からPUTできる", async () => {
    findUnique.mockResolvedValue({ id: "token-3", name: "ISSUE_DECK_ACCESS_APP_TOKEN" });
    update.mockResolvedValue({ id: "token-3", name: "ISSUE_DECK_ACCESS_APP_TOKEN" });
    const res = await PUT(putRequest({ name: "ISSUE_DECK_ACCESS_APP_TOKEN", value: "v" }));
    expect(res.status).toBe(200);
  });

  it.each(["status-hub", "statushub", "ops-dashboard"])("利用元%sを偽装しても専用認証なしではPOST/PUTできない", async (consumer) => {
    for (const handler of [POST, PUT]) {
      const res = await handler(request("/api/shared-tokens", {
        method: handler === POST ? "POST" : "PUT",
        headers: { authorization: "Bearer shared-secret", "x-shared-token-consumer": consumer },
        body: JSON.stringify({ name: "ISSUE_DECK_ACCESS_APP_TOKEN", value: "bad" }),
      }));
      expect(res.status).toBe(403);
    }
    expect(findUnique).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it.each([undefined, "shared-secret"])("専用認証の未設定・共用時はDBへ触れず停止する", async (secret) => {
    if (secret === undefined) delete process.env.SHARED_TOKEN_WRITE_SECRET;
    else process.env.SHARED_TOKEN_WRITE_SECRET = secret;
    const res = await PUT(putRequest({ name: "ISSUE_DECK_ACCESS_APP_TOKEN", value: "bad" }));
    expect(res.status).toBe(503);
    expect(findUnique).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it("PUTは無ければ作成する", async () => {
    findUnique.mockResolvedValue(null);
    create.mockResolvedValue({ id: "token-2", name: "NEW" });
    const res = await PUT(putRequest({ name: "NEW", value: "v" }));

    expect(res.status).toBe(201);
    expect(create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        name: "NEW",
        usages: { create: { consumer: "status-hub", action: "create", viaClientKey: false } },
      }),
    });
  });

  it.each(["POST", "PUT"])("正規のops-dashboardから専用認証付き%sを受け付け、不正値は拒否する", async (method) => {
    const name = "ISSUE_DECK_ACCESS_APP_TOKEN";
    findUnique.mockResolvedValue(null);
    create.mockResolvedValue({ id: "token-4", name });
    const handler = method === "POST" ? POST : PUT;
    const headers = {
      authorization: "Bearer shared-secret",
      "x-shared-token-consumer": "ops-dashboard",
      "x-shared-token-write-authorization": "Bearer wrong",
    };
    const body = JSON.stringify({ name, value: "new-token" });
    expect((await handler(request("/api/shared-tokens", { method, headers, body }))).status).toBe(403);
    expect(create).not.toHaveBeenCalled();
    expect(findUnique).not.toHaveBeenCalled();
    headers["x-shared-token-write-authorization"] = "Bearer write-secret";
    expect((await handler(request("/api/shared-tokens", { method, headers, body }))).status).toBe(201);
    expect(create).toHaveBeenCalled();
  });
});

describe("利用元ごとの鍵（#6617）", () => {
  const key = "stk_example-key";
  const headers = { authorization: `Bearer ${key}`, "x-shared-token-consumer": "someone-else" };
  const json = (body: unknown) => ({ headers, method: "POST", body: JSON.stringify(body) });

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.SHARED_TOKEN_API_SECRET = "shared-secret";
    findClient.mockImplementation(async ({ where }: { where: { keyHash: string } }) =>
      where.keyHash === hashSharedTokenClientKey(key)
        ? { id: "client-1", consumer: "example-app", readableNames: ["ALLOWED"], writableNames: ["WRITABLE"] }
        : null,
    );
  });

  it("許可した名前は読め、利用元はヘッダーではなく鍵から決まる", async () => {
    findUnique.mockResolvedValue({ id: "token-1", name: "ALLOWED", encryptedValue: "encrypted:value" });
    createUsage.mockResolvedValue({});

    const res = await GET(request("/api/shared-tokens?name=ALLOWED", { headers }));

    expect(res.status).toBe(200);
    expect(createUsage).toHaveBeenCalledWith({
      data: { sharedTokenId: "token-1", consumer: "example-app", action: "read", viaClientKey: true },
    });
  });

  it("許可していない名前は、DBを引かずに403で断る", async () => {
    const res = await GET(request("/api/shared-tokens?name=OTHER", { headers }));

    expect(res.status).toBe(403);
    expect(findUnique).not.toHaveBeenCalled();
  });

  it("読み取りだけ許した名前へは書き込めない", async () => {
    const post = await POST(request("/api/shared-tokens", json({ name: "ALLOWED", value: "v" })));
    const put = await PUT(request("/api/shared-tokens", { ...json({ name: "ALLOWED", value: "v" }), method: "PUT" }));

    expect([post.status, put.status]).toEqual([403, 403]);
    expect(create).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it("書き込みを許した名前は書ける", async () => {
    create.mockResolvedValue({ id: "token-2", name: "WRITABLE" });

    const res = await POST(request("/api/shared-tokens", json({ name: "WRITABLE", value: "v" })));

    expect(res.status).toBe(201);
  });

  it("知らない鍵は401で断る", async () => {
    const res = await GET(
      request("/api/shared-tokens?name=ALLOWED", { headers: { authorization: "Bearer stk_unknown" } }),
    );

    expect(res.status).toBe(401);
    expect(findUnique).not.toHaveBeenCalled();
  });

  it("共通の鍵を外した後も、利用元ごとの鍵は使える", async () => {
    delete process.env.SHARED_TOKEN_API_SECRET;
    findUnique.mockResolvedValue({ id: "token-1", name: "ALLOWED", encryptedValue: "encrypted:value" });
    createUsage.mockResolvedValue({});

    const res = await GET(request("/api/shared-tokens?name=ALLOWED", { headers }));

    expect(res.status).toBe(200);
  });
});

describe("書き込みの *_ACCESS_APP_TOKEN（#6620）", () => {
  const key = "stk_pattern";
  const put = (name: string) =>
    PUT(
      request("/api/shared-tokens", {
        method: "PUT",
        headers: { authorization: `Bearer ${key}` },
        body: JSON.stringify({ name, value: "v" }),
      }),
    );

  beforeEach(() => {
    findClient.mockImplementation(async ({ where }: { where: { keyHash: string } }) =>
      where.keyHash === hashSharedTokenClientKey(key)
        ? { id: "c1", consumer: "ops-dashboard", readableNames: [], writableNames: ["*_ACCESS_APP_TOKEN"] }
        : null,
    );
    findUnique.mockResolvedValue({ id: "t1", name: "x" });
    update.mockResolvedValue({ id: "t1", name: "x" });
  });

  it("接尾辞が合う名前だけ書け、読み取りは許さない", async () => {
    expect((await put("SAMPLE_ACCESS_APP_TOKEN")).status).toBe(200);
    expect((await put("SAMPLE_API_KEY")).status).toBe(403);
    expect((await put("_ACCESS_APP_TOKEN")).status).toBe(403);
    const read = await GET(
      request("/api/shared-tokens?name=SAMPLE_ACCESS_APP_TOKEN", { headers: { authorization: `Bearer ${key}` } }),
    );
    expect(read.status).toBe(403);
  });
});
