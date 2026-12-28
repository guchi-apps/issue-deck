import { beforeEach, describe, expect, it, vi } from "vitest";

const createAlert = vi.fn();
const updateManyAlert = vi.fn();
const findSubscriptions = vi.fn();
const sendPush = vi.fn();
const pushConfigured = vi.fn();

vi.mock("@/lib/db", () => ({
  db: {
    sharedTokenConsumerAlert: {
      get create() {
        return createAlert;
      },
      get updateMany() {
        return updateManyAlert;
      },
    },
    pushSubscription: {
      get findMany() {
        return findSubscriptions;
      },
    },
  },
}));
vi.mock("@/lib/notifications/push", () => ({
  isPushConfigured: () => pushConfigured(),
  sendPushNotification: (...args: unknown[]) => sendPush(...args),
}));

const { notifyUnexpectedSharedTokenConsumer, SHARED_TOKEN_ALERT_INTERVAL_MS } = await import(
  "./shared-token-consumer-alert"
);

const now = new Date("2026-10-25T03:00:00Z");
const token = { id: "token-1", name: "EXAMPLE_WRITE_API_KEY", expectedConsumers: ["app-a", "app-b"] };
const uniqueError = Object.assign(new Error("unique"), { code: "P2002" });
const targets = [{ id: "s1", endpoint: "https://push.example.test/1", p256dh: "p", auth: "a" }];

describe("notifyUnexpectedSharedTokenConsumer", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    createAlert.mockResolvedValue({});
    updateManyAlert.mockResolvedValue({ count: 1 });
    findSubscriptions.mockResolvedValue(targets);
    pushConfigured.mockReturnValue(true);
    sendPush.mockResolvedValue({ sent: 1, removed: 0, failed: 0 });
  });

  it("想定内の利用元・想定利用元が未設定のトークンでは何もしない", async () => {
    expect(await notifyUnexpectedSharedTokenConsumer(token, "APP-A", { now })).toBe("expected");
    expect(await notifyUnexpectedSharedTokenConsumer({ ...token, expectedConsumers: null }, "other-app", { now })).toBe(
      "expected",
    );
    expect(sendPush).not.toHaveBeenCalled();
    expect(createAlert).not.toHaveBeenCalled();
  });

  it("Pushが未設定・購読が無ければ記録を取らずに終える", async () => {
    pushConfigured.mockReturnValueOnce(false);
    expect(await notifyUnexpectedSharedTokenConsumer(token, "other-app", { now })).toBe("not_configured");
    findSubscriptions.mockResolvedValueOnce([]);
    expect(await notifyUnexpectedSharedTokenConsumer(token, "other-app", { now })).toBe("not_configured");
    expect(createAlert).not.toHaveBeenCalled();
    expect(sendPush).not.toHaveBeenCalled();
  });

  it("想定外の利用元をトークン名・利用元・時刻だけでPush通知する", async () => {
    expect(await notifyUnexpectedSharedTokenConsumer(token, "Other-App", { now })).toBe("notified");
    expect(createAlert).toHaveBeenCalledWith({
      data: { sharedTokenId: "token-1", consumer: "other-app", lastNotifiedAt: now },
    });
    expect(findSubscriptions.mock.calls[0][0].where).toEqual({
      user: { pushMutedKinds: { none: { kind: "shared-token" } } },
    });
    const [sentTo, payload] = sendPush.mock.calls[0];
    expect(sentTo).toBe(targets);
    expect(payload.body).toContain("EXAMPLE_WRITE_API_KEY");
    expect(payload.body).toContain("Other-App");
    expect(payload.body).toContain("2026/10/25 12:00");
    expect(payload.tag).toBe("shared-token:token-1:other-app");
  });

  it("同じ組は間隔内なら鳴らさず、間隔が空いた記録だけを更新して鳴らす", async () => {
    createAlert.mockRejectedValue(uniqueError);
    updateManyAlert.mockResolvedValueOnce({ count: 0 });
    expect(await notifyUnexpectedSharedTokenConsumer(token, "other-app", { now })).toBe("suppressed");
    expect(sendPush).not.toHaveBeenCalled();
    expect(updateManyAlert).toHaveBeenCalledWith({
      where: {
        sharedTokenId: "token-1",
        consumer: "other-app",
        lastNotifiedAt: { lt: new Date(now.getTime() - SHARED_TOKEN_ALERT_INTERVAL_MS) },
      },
      data: { lastNotifiedAt: now },
    });

    expect(await notifyUnexpectedSharedTokenConsumer(token, "other-app", { now })).toBe("notified");
    expect(sendPush).toHaveBeenCalledTimes(1);
  });

  it("1件も届かなければ記録を戻し、次の取得で鳴らし直せるようにする", async () => {
    sendPush.mockResolvedValue({ sent: 0, removed: 0, failed: 1 });
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(await notifyUnexpectedSharedTokenConsumer(token, "other-app", { now })).toBe("failed");
    expect(updateManyAlert).toHaveBeenCalledWith({
      where: { sharedTokenId: "token-1", consumer: "other-app", lastNotifiedAt: now },
      data: { lastNotifiedAt: new Date(0) },
    });
  });
});
