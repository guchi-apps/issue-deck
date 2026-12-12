import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const findFirst = vi.fn();
const inspectPrivacy = vi.fn();

vi.mock("@/lib/db", () => ({
  db: {
    repository: {
      get findFirst() {
        return findFirst;
      },
    },
  },
}));

vi.mock("@/lib/privacy/check", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/privacy/check")>()),
  get inspectPrivacy() {
    return inspectPrivacy;
  },
}));

import { POST } from "@/app/api/dispatch/privacy/precheck/route";

function request(body: unknown, secret = "s3cret") {
  return new NextRequest("http://localhost/api/dispatch/privacy/precheck", {
    method: "POST",
    headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("DISPATCH_SECRET", "s3cret");
  inspectPrivacy.mockResolvedValue({ termMatches: [], aiProbability: null });
});

describe("POST /api/dispatch/privacy/precheck", () => {
  it("DISPATCH_SECRETが違えば401", async () => {
    const res = await POST(request({ repositoryFullName: "o/r", text: "x" }, "wrong"));
    expect(res.status).toBe(401);
  });

  it("形が合わなければ400", async () => {
    expect((await POST(request({ repositoryFullName: "o/r" }))).status).toBe(400);
  });

  it("未登録・非公開のリポジトリは点検しない", async () => {
    findFirst.mockResolvedValueOnce(null);
    expect(await (await POST(request({ repositoryFullName: "o/r", text: "x" }))).json()).toEqual({
      checked: false,
      reason: "not_registered",
      hit: false,
    });
    findFirst.mockResolvedValueOnce({ private: true });
    expect(await (await POST(request({ repositoryFullName: "o/r", text: "x" }))).json()).toMatchObject({
      checked: false,
      reason: "private",
    });
    expect(inspectPrivacy).not.toHaveBeenCalled();
  });

  it("該当すれば分類と件数だけを返し、抜粋・語のIDは返さない", async () => {
    findFirst.mockResolvedValue({ private: false });
    inspectPrivacy.mockResolvedValue({
      termMatches: [{ termId: "t1", category: "employer", excerpt: "架空の語を含む文", count: 2 }],
      aiProbability: 0.9,
    });
    const res = await POST(request({ repositoryFullName: "o/r", text: "gh issue create --body 本文" }));
    const json = await res.json();
    expect(json).toMatchObject({ checked: true, hit: true, aiProbability: 0.9 });
    expect(json.termMatches).toEqual([{ category: "employer", categoryLabel: expect.any(String), count: 2 }]);
    expect(JSON.stringify(json)).not.toContain("架空の語");
    expect(JSON.stringify(json)).not.toContain("t1");
    expect(inspectPrivacy).toHaveBeenCalledWith("gh issue create --body 本文");
  });

  it("該当しなければhit: false", async () => {
    findFirst.mockResolvedValue({ private: false });
    expect(await (await POST(request({ repositoryFullName: "o/r", text: "x" }))).json()).toMatchObject({
      checked: true,
      hit: false,
      termMatches: [],
    });
  });
});
