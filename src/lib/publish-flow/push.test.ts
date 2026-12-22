import { beforeEach, describe, expect, it, vi } from "vitest";

import { db } from "@/lib/db";
import { buildPublishPushPayload, sendPublishPush, type PublishPush } from "@/lib/publish-flow/push";

vi.mock("@/lib/db", () => ({
  db: { repository: { findFirst: vi.fn() }, pushSubscription: { findMany: vi.fn() } },
}));
vi.mock("@/lib/notifications/push", () => ({
  isPushConfigured: () => true,
  sendPushNotification: vi.fn(),
}));

const PUSH = {
  repositoryFullName: "guchi-apps/issue-deck",
  publicationId: "p1",
  version: "1.0.0",
  reason: null,
};

async function mutedKindCondition(kind: PublishPush["kind"]) {
  await sendPublishPush({ ...PUSH, kind });
  const args = vi.mocked(db.pushSubscription.findMany).mock.calls[0][0];
  return args?.where?.user;
}

describe("sendPublishPush", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.repository.findFirst).mockResolvedValue({ id: "r1", installationId: "i1" } as never);
    vi.mocked(db.pushSubscription.findMany).mockResolvedValue([]);
  });

  it("公開完了は「リリース完了」をOFFにしたユーザーへ送らない", async () => {
    expect(await mutedKindCondition("done")).toMatchObject({
      pushMutedKinds: { none: { kind: "release" } },
    });
  });

  it("「あなたの番」は「本番マージ待ち」の設定に従う", async () => {
    expect(await mutedKindCondition("your_turn")).toMatchObject({
      pushMutedKinds: { none: { kind: "release-merge" } },
    });
  });
});

describe("buildPublishPushPayload", () => {
  it("公開完了はタグを分け、同じ公開の「あなたの番」を置き換える（#6241）", () => {
    expect(buildPublishPushPayload({ ...PUSH, kind: "done" })).toMatchObject({
      tag: "publish-done:p1",
      replaces: "publish:p1",
    });
  });

  it("利用者の確認で完了したときは、機械で照合したように書かない（#6416）", () => {
    expect(buildPublishPushPayload({ ...PUSH, kind: "done" }).body).toBe("本番の稼働版を確認しました");
    expect(buildPublishPushPayload({ ...PUSH, repositoryFullName: "guchi-apps/kakitori", kind: "done" }).body).toBe(
      "TestFlightへの配布とReleaseの公開を確認しました",
    );
    expect(buildPublishPushPayload({ ...PUSH, kind: "done", confirmedByUser: true }).body).toBe("利用者の確認で公開を完了しました");
  });

  it("「あなたの番」は何も置き換えない", () => {
    const payload = buildPublishPushPayload({ ...PUSH, kind: "your_turn" });
    expect(payload.tag).toBe("publish:p1");
    expect(payload.replaces).toBeUndefined();
  });
});
