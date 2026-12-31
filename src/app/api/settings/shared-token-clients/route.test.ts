import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const findMany = vi.fn();
const groupBy = vi.fn();
const create = vi.fn();

vi.mock("@/lib/db", () => ({
  db: {
    sharedTokenClient: {
      get findMany() {
        return findMany;
      },
      get create() {
        return create;
      },
    },
    sharedTokenUsage: {
      get groupBy() {
        return groupBy;
      },
    },
  },
}));
vi.mock("@/lib/auth-user", () => ({ requireUserId: async () => "user-1" }));

const { GET, POST } = await import("./route");

const at = (day: number) => new Date(Date.UTC(2026, 0, day));
const client = (consumer: string) => ({ id: consumer, consumer, readableNames: [], writableNames: [], lastUsedAt: null });

describe("GET /api/settings/shared-token-clients", () => {
  beforeEach(() => {
    findMany.mockResolvedValue(["done", "remaining", "unused"].map(client));
    groupBy.mockImplementation(async ({ where }: { where: { viaClientKey: boolean } }) =>
      where.viaClientKey
        ? [
            { consumer: "done", _min: { usedAt: at(10) } },
            { consumer: "remaining", _min: { usedAt: at(10) } },
          ]
        : [
            { consumer: "done", _max: { usedAt: at(9) } },
            { consumer: "remaining", _max: { usedAt: at(11) } },
            { consumer: "unused", _max: { usedAt: at(9) } },
            { consumer: "nokey", _max: { usedAt: at(9) } },
          ],
    );
  });

  it("鍵で呼んだあと共通の鍵の利用がない利用元だけを、切り替え済みにする", async () => {
    const body = await (await GET()).json();
    expect(body.switchedConsumers.map((c: { consumer: string }) => c.consumer)).toEqual(["done"]);
    expect(body.legacyConsumers.map((c: { consumer: string }) => c.consumer)).toEqual(["nokey", "remaining", "unused"]);
  });
});

describe("POST /api/settings/shared-token-clients", () => {
  const post = (body: unknown) =>
    POST(
      new NextRequest("http://localhost/api/settings/shared-token-clients", {
        method: "POST",
        body: JSON.stringify(body),
      }),
    );

  it("*_ACCESS_APP_TOKEN は書き込みにだけ登録できる", async () => {
    create.mockResolvedValue({});
    expect((await post({ consumer: "a", writableNames: ["*_ACCESS_APP_TOKEN"] })).status).toBe(201);
    expect((await post({ consumer: "a", readableNames: ["*_ACCESS_APP_TOKEN"] })).status).toBe(400);
    expect((await post({ consumer: "a", writableNames: ["*"] })).status).toBe(400);
    expect((await post({ consumer: "a", writableNames: ["*_SECRET"] })).status).toBe(400);
  });
});
