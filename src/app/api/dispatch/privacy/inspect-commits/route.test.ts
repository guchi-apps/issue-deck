import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const findFirst = vi.fn();
const inspectCommitPatch = vi.fn();

vi.mock("@/lib/db", () => ({
  db: {
    repository: {
      get findFirst() {
        return findFirst;
      },
    },
  },
}));

vi.mock("@/lib/privacy/commit-scan", () => ({
  get inspectCommitPatch() {
    return inspectCommitPatch;
  },
}));

import { POST } from "@/app/api/dispatch/privacy/inspect-commits/route";

function request(query: string, body = "patch", secret = "s3cret") {
  return new NextRequest(`http://localhost/api/dispatch/privacy/inspect-commits?${query}`, {
    method: "POST",
    headers: { authorization: `Bearer ${secret}`, "content-type": "text/plain" },
    body,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("DISPATCH_SECRET", "s3cret");
  inspectCommitPatch.mockResolvedValue({ hits: [], opened: 0, scannedLines: 1 });
});

describe("POST /api/dispatch/privacy/inspect-commits", () => {
  it("DISPATCH_SECRETが違えば401", async () => {
    const res = await POST(request("repository=o/r&mode=push", "p", "wrong"));
    expect(res.status).toBe(401);
  });

  it("リポジトリ名かmodeが不正なら400", async () => {
    expect((await POST(request("repository=o&mode=push"))).status).toBe(400);
    expect((await POST(request("repository=o/r&mode=other"))).status).toBe(400);
  });

  it("未登録・非公開のリポジトリは照合しない", async () => {
    findFirst.mockResolvedValueOnce(null);
    expect(await (await POST(request("repository=o/r&mode=push"))).json()).toMatchObject({
      checked: false,
      reason: "not_registered",
    });
    findFirst.mockResolvedValueOnce({ fullName: "o/r", private: true, installationId: "i1" });
    expect(await (await POST(request("repository=o/r&mode=push"))).json()).toMatchObject({
      checked: false,
      reason: "private",
    });
    expect(inspectCommitPatch).not.toHaveBeenCalled();
  });

  it("公開リポジトリは本文をそのまま照合へ渡す", async () => {
    findFirst.mockResolvedValue({ fullName: "O/R", private: false, installationId: "i9" });
    const res = await POST(request("repository=o/r&mode=history", "\x01abc\nmsg\x02"));
    expect(await res.json()).toMatchObject({ checked: true, opened: 0 });
    expect(inspectCommitPatch).toHaveBeenCalledWith({ fullName: "O/R", installationId: "i9" }, "\x01abc\nmsg\x02", "history");
  });
});
