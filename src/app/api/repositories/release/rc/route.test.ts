import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ createReleaseRc: vi.fn(async () => ({ ok: true, candidateId: "c1", existing: false })) }));

vi.mock("@/lib/auth-user", () => ({ requireUserId: vi.fn(async () => "u1") }));
vi.mock("@/lib/preview-mode", () => ({ previewModeGuard: () => null }));
vi.mock("@/lib/db", () => ({ db: { repository: { findFirst: vi.fn(async () => ({ fullName: "o/r", installation: { installationId: 1 } })) } } }));
vi.mock("@/lib/github/app-auth", () => ({ getInstallationToken: vi.fn(async () => "t") }));
vi.mock("@/lib/release-rc-run", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/release-rc-run")>()),
  createReleaseRc: mocks.createReleaseRc,
}));

import { POST } from "@/app/api/repositories/release/rc/route";

const post = (body: Record<string, unknown>) =>
  POST(new NextRequest("http://localhost/api/repositories/release/rc", { method: "POST", body: JSON.stringify({ owner: "o", repo: "r", action: "create", requestKey: "rc-key-12345", ...body }) }));

describe("候補の作成は公開承認の明示を要る（#5687）", () => {
  beforeEach(() => vi.clearAllMocks());

  it("明示の無い要求（古い画面）は、候補を作らず再読み込みを案内する", async () => {
    const res = await post({});
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ ok: false, error: "approval_required", message: expect.stringContaining("再読み込み") });
    expect(mocks.createReleaseRc).not.toHaveBeenCalled();
  });

  it("明示のある要求は、押した人の名義で候補を作る", async () => {
    expect((await post({ approvePublish: true })).status).toBe(200);
    expect(mocks.createReleaseRc).toHaveBeenCalledWith(expect.objectContaining({ userId: "u1", requestKey: "rc-key-12345" }));
  });
});
