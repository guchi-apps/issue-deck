import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const areAllRepositoriesPublic = vi.fn();
const readSharedTokenValue = vi.fn();

vi.mock("@/lib/claude/deepseek", () => ({
  DEEPSEEK_TOKEN_NAME: "DEEPSEEK_API_KEY",
  get areAllRepositoriesPublic() {
    return areAllRepositoriesPublic;
  },
}));

vi.mock("@/lib/shared-token-reader", () => ({
  get readSharedTokenValue() {
    return readSharedTokenValue;
  },
}));

const { GET } = await import("./route");

function getRequest(repository: string | null, authorization = "Bearer secret-value") {
  const url = new URL("http://localhost/api/dispatch/deepseek-key");
  if (repository !== null) url.searchParams.set("repository", repository);
  return new NextRequest(url, { headers: { authorization } });
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.DISPATCH_SECRET = "secret-value";
  areAllRepositoriesPublic.mockResolvedValue(true);
  readSharedTokenValue.mockResolvedValue("sk-test");
});

describe("GET /api/dispatch/deepseek-key（#6289）", () => {
  it("DISPATCH_SECRETが違えば401で、キーを読まない", async () => {
    const res = await GET(getRequest("o/r", "Bearer wrong"));
    expect(res.status).toBe(401);
    expect(readSharedTokenValue).not.toHaveBeenCalled();
  });

  it("リポジトリ名の形が違えば400", async () => {
    const res = await GET(getRequest("not-a-repo"));
    expect(res.status).toBe(400);
  });

  it("非公開リポジトリ（判定できない場合を含む）にはキーを返さない", async () => {
    areAllRepositoriesPublic.mockResolvedValue(false);
    const res = await GET(getRequest("o/private"));
    expect(res.status).toBe(403);
    expect(readSharedTokenValue).not.toHaveBeenCalled();
    expect(JSON.stringify(await res.json())).not.toContain("sk-test");
  });

  it("公開リポジトリなら共有トークンのキーを返す", async () => {
    const res = await GET(getRequest("o/public"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ key: "sk-test" });
    expect(areAllRepositoriesPublic).toHaveBeenCalledWith(["o/public"]);
    expect(readSharedTokenValue).toHaveBeenCalledWith("DEEPSEEK_API_KEY");
  });

  it("キーが未登録なら503", async () => {
    readSharedTokenValue.mockResolvedValue(null);
    const res = await GET(getRequest("o/public"));
    expect(res.status).toBe(503);
  });
});
