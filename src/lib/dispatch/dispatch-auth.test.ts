import { beforeEach, describe, expect, it, vi } from "vitest";

const findUnique = vi.fn();
const update = vi.fn();
const upsert = vi.fn();
vi.mock("@/lib/db", () => ({
  db: {
    dispatchHostKey: { findUnique: (...a: unknown[]) => findUnique(...a), update: (...a: unknown[]) => update(...a) },
    dispatchLegacyKeyUsage: { upsert: (...a: unknown[]) => upsert(...a) },
  },
}));

import {
  authorizeDispatch,
  generateDispatchHostKey,
  hashDispatchHostKey,
  rejectForeignDispatchHost,
  rejectForeignDispatchRecord,
} from "@/lib/dispatch/dispatch-auth";

const KEY = generateDispatchHostKey();

beforeEach(() => {
  vi.stubEnv("DISPATCH_SECRET", "shared");
  findUnique.mockReset().mockImplementation(async ({ where }) =>
    where.keyHash === hashDispatchHostKey(KEY) ? { id: "1", host: "alpha", lastUsedAt: null } : null,
  );
  update.mockReset();
  upsert.mockReset();
});

describe("authorizeDispatch", () => {
  it("ホストの鍵と共通の鍵を通し、それ以外を拒否する", async () => {
    expect(await authorizeDispatch(`Bearer ${KEY}`)).toBe("ok");
    expect(update).toHaveBeenCalled();
    expect(await authorizeDispatch("Bearer shared")).toBe("ok");
    expect(await authorizeDispatch(`Bearer ${generateDispatchHostKey()}`)).toBe("unauthorized");
    expect(await authorizeDispatch("Bearer wrong")).toBe("unauthorized");
    expect(await authorizeDispatch(null)).toBe("unauthorized");
  });
  it("共通の鍵が未設定でもホストの鍵は通る", async () => {
    vi.stubEnv("DISPATCH_SECRET", "");
    expect(await authorizeDispatch(`Bearer ${KEY}`)).toBe("ok");
    expect(await authorizeDispatch("Bearer shared")).toBe("not_configured");
  });
});

describe("ホストの照合", () => {
  it("ホストの鍵は、別のホストを対象にできない", async () => {
    expect((await rejectForeignDispatchHost(`Bearer ${KEY}`, "beta"))?.status).toBe(403);
    expect(await rejectForeignDispatchHost(`Bearer ${KEY}`, "alpha")).toBeNull();
    expect((await rejectForeignDispatchRecord(`Bearer ${KEY}`, async () => "beta"))?.status).toBe(403);
    expect(await rejectForeignDispatchRecord(`Bearer ${KEY}`, async () => null)).toBeNull();
  });
  it("共通の鍵は従来どおり通し、名乗ったホストを記録する", async () => {
    expect(await rejectForeignDispatchHost("Bearer shared", "gamma")).toBeNull();
    expect(upsert).toHaveBeenCalledWith(expect.objectContaining({ where: { source: "gamma" } }));
    const load = vi.fn();
    expect(await rejectForeignDispatchRecord("Bearer shared", load)).toBeNull();
    expect(load).not.toHaveBeenCalled();
  });
});
