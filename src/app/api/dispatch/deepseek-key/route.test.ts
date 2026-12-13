import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { auth, loadSetting, isPublic, readKey } = vi.hoisted(() => ({
  auth: vi.fn(),
  loadSetting: vi.fn(),
  isPublic: vi.fn(),
  readKey: vi.fn(),
}));
vi.mock("@/lib/dispatch/dispatch-auth", () => ({ authorizeDispatch: auth }));
vi.mock("@/lib/review-deepseek-server", () => ({ loadReviewDeepSeekSetting: loadSetting }));
vi.mock("@/lib/claude/deepseek", () => ({ areAllRepositoriesPublic: isPublic, readDeepSeekKey: readKey }));

import { GET } from "./route";

const get = (query: string) =>
  GET(
    new NextRequest(`http://localhost/api/dispatch/deepseek-key?${query}`, {
      headers: { authorization: "Bearer x" },
    }),
  );

beforeEach(() => {
  vi.resetAllMocks();
  auth.mockReturnValue("ok");
  loadSetting.mockResolvedValue({ model: "deepseek-flash", targets: ["plan_review"] });
  isPublic.mockResolvedValue(true);
  readKey.mockResolvedValue("sk-test");
});

describe("DeepSeekの鍵の受け渡し（#6290）", () => {
  it.each([
    ["unauthorized", 401],
    ["not_configured", 503],
  ])("認証失敗%sでは鍵を読まない", async (reason, code) => {
    auth.mockReturnValue(reason);
    expect((await get("repositories=o/a")).status).toBe(code);
    expect(readKey).not.toHaveBeenCalled();
  });

  it("リポジトリ名が無い・不正なら400", async () => {
    for (const query of ["", "repositories=", "repositories=../etc", "repositories=o/a,bad name"]) {
      expect((await get(query)).status).toBe(400);
    }
  });

  it("渡されたリポジトリがすべて公開なら鍵を返す（キャッシュさせない）", async () => {
    const res = await get("repositories=o/a,o/b,o/a");
    expect(await res.json()).toEqual({ allowed: true, key: "sk-test" });
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(isPublic).toHaveBeenCalledWith(["o/a", "o/b"]);
  });

  it("設定が「使わない」・非公開・鍵なしのときは鍵を返さない", async () => {
    loadSetting.mockResolvedValueOnce({ model: "off", targets: [] });
    expect(await (await get("repositories=o/a")).json()).toEqual({ allowed: false, reason: "disabled" });
    isPublic.mockResolvedValueOnce(false);
    expect(await (await get("repositories=o/a")).json()).toEqual({ allowed: false, reason: "not_public" });
    readKey.mockResolvedValueOnce(null);
    expect(await (await get("repositories=o/a")).json()).toEqual({ allowed: false, reason: "no_key" });
  });
});

describe("実装セッション向けの単一リポジトリ指定（#6289）", () => {
  it("公開なら、レビュー設定が「使わない」でも鍵だけを返す", async () => {
    loadSetting.mockResolvedValue({ model: "off", targets: [] });
    const res = await get("repository=o/public");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ key: "sk-test" });
    expect(isPublic).toHaveBeenCalledWith(["o/public"]);
  });

  it("非公開は403で、鍵を読まない", async () => {
    isPublic.mockResolvedValue(false);
    expect((await get("repository=o/private")).status).toBe(403);
    expect(readKey).not.toHaveBeenCalled();
  });

  it("形が不正なら400、鍵が未登録なら503", async () => {
    expect((await get("repository=not-a-repo")).status).toBe(400);
    readKey.mockResolvedValue(null);
    expect((await get("repository=o/public")).status).toBe(503);
  });
});
