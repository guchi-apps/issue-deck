import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const save = vi.fn().mockResolvedValue({ id: "artifact-1" });
vi.mock("@/lib/dispatch/session-artifacts", () => ({ saveSessionArtifact: (...args: unknown[]) => save(...args) }));

const legacyUpsert = vi.fn();
vi.mock("@/lib/db", () => ({
  db: {
    dispatchHostKey: { findUnique: async () => null },
    dispatchLegacyKeyUsage: { upsert: (...args: unknown[]) => legacyUpsert(...args) },
  },
}));

const { POST: issueToken } = await import("./route");
const { POST: registerArtifact } = await import("../artifact/route");
const { authorizeDispatch } = await import("@/lib/dispatch/dispatch-auth");

function post(path: string, secret: string, body: unknown) {
  return new NextRequest(`http://localhost${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${secret}` },
    body: JSON.stringify(body),
  });
}

const artifact = (issue: number) => ({ repository: "example/app", issue, sourcePath: "/tmp/a.html", html: "<p>a</p>" });

describe("成果物登録用の値の発行と利用", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.DISPATCH_SECRET = "dispatch-secret";
  });

  it("共通の鍵が無ければ発行しない", async () => {
    const res = await issueToken(post("/api/dispatch/sessions/artifact-token", "wrong", artifact(1)));
    expect(res.status).toBe(401);
  });

  it("発行した値は対象のIssueの登録だけに使える", async () => {
    const issued = await issueToken(post("/api/dispatch/sessions/artifact-token", "dispatch-secret", artifact(1)));
    const { token } = (await issued.json()) as { token: string };

    const own = await registerArtifact(post("/api/dispatch/sessions/artifact", token, artifact(1)));
    const other = await registerArtifact(post("/api/dispatch/sessions/artifact", token, artifact(2)));
    expect([own.status, other.status]).toEqual([200, 401]);
    // ほかの口（共通の鍵の照合）には通らない
    expect(await authorizeDispatch(`Bearer ${token}`)).toBe("unauthorized");
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("短期の値の登録は、共通の鍵の利用として記録しない（#6643）", async () => {
    const issued = await issueToken(post("/api/dispatch/sessions/artifact-token", "dispatch-secret", artifact(3)));
    const { token } = (await issued.json()) as { token: string };
    legacyUpsert.mockClear();
    await registerArtifact(post("/api/dispatch/sessions/artifact", token, { ...artifact(3), hostName: "token-host" }));
    expect(legacyUpsert).not.toHaveBeenCalled();
  });

  it("偽の値は本文を読まずに拒否する", async () => {
    const request = post("/api/dispatch/sessions/artifact", "art2.fake", artifact(1));
    const json = vi.spyOn(request, "json");
    expect((await registerArtifact(request)).status).toBe(401);
    expect(json).not.toHaveBeenCalled();
  });
});
