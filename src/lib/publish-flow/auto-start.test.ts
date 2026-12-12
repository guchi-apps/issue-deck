import { describe, expect, it } from "vitest";

import {
  decideAutoPublish,
  isAutoTriggerRevoked,
  readAutoPublishResult,
  sessionLastMovedAt,
  type AutoPublishFacts,
  type AutoPublishSessionRow,
  type AutoPublishSettings,
} from "@/lib/publish-flow/auto-start";

const NOW = new Date("2026-12-12T12:00:00Z");
const hoursAgo = (hours: number) => new Date(NOW.getTime() - hours * 3_600_000).toISOString();

const settings: AutoPublishSettings = {
  enabled: true,
  minPending: 3,
  maxWaitHours: 24,
  idleMinutes: 120,
  requireNoWork: true,
  featureTrigger: true,
  stallMinutes: 60,
  maxFiveHourUsagePercent: 80,
  maxWeeklyUsagePercent: 90,
  enabledByUserId: "user-1",
  enabledAt: new Date("2026-12-01T00:00:00Z"),
};

function facts(overrides: Partial<AutoPublishFacts> = {}): AutoPublishFacts {
  return {
    developSha: "d".repeat(40),
    workPullRequests: [
      { number: 1, mergedAt: hoursAgo(10), intent: "batch" },
      { number: 2, mergedAt: hoursAgo(5), intent: "batch" },
      { number: 3, mergedAt: hoursAgo(4), intent: "batch" },
    ],
    lastWorkAt: new Date(hoursAgo(3)),
    openWorkPullRequests: [],
    aliveSessions: [],
    activePublication: false,
    openMainPullRequest: null,
    lastTriedSha: null,
    starterHasAccess: true,
    now: NOW,
    ...overrides,
  };
}

describe("decideAutoPublish（#6229）", () => {
  it("OFFなら判定しない", () => {
    expect(decideAutoPublish({ ...settings, enabled: false }, facts())).toBeNull();
  });

  it("件数・無作業・作業中なしを満たせば、根拠つきで開始する", () => {
    const decision = decideAutoPublish(settings, facts());
    expect(decision?.kind).toBe("start");
    expect(decision?.trigger).toMatchObject({
      enabledByUserId: "user-1",
      reason: "count",
      pending: 3,
      minPending: 3,
      developSha: "d".repeat(40),
    });
    expect(decision?.trigger?.oldestHours).toBeCloseTo(10);
  });

  it("件数に満たなくても、最古の未公開から上限時間が経てば開始する", () => {
    const decision = decideAutoPublish(settings, facts({ workPullRequests: [{ number: 1, mergedAt: hoursAgo(30), intent: "batch" }] }));
    expect(decision?.kind).toBe("start");
    expect(decision?.trigger?.reason).toBe("max_wait");
  });

  it("最古からの上限が0なら、件数に満たない間は待つ", () => {
    const decision = decideAutoPublish({ ...settings, maxWaitHours: 0 }, facts({ workPullRequests: [{ number: 1, mergedAt: hoursAgo(30), intent: "batch" }] }));
    expect(decision?.kind).toBe("wait");
    expect(decision?.message).toContain("未公開 1/3件");
  });

  it("最後の作業から待つ時間が経っていなければ待つ", () => {
    const decision = decideAutoPublish(settings, facts({ lastWorkAt: new Date(hoursAgo(0.5)) }));
    expect(decision?.kind).toBe("wait");
    expect(decision?.message).toContain("最後の作業から 30分");
  });

  it("待つ時間は分で判定する（#6265）", () => {
    const after = (minutes: number) =>
      decideAutoPublish({ ...settings, idleMinutes: 15 }, facts({ lastWorkAt: new Date(hoursAgo(minutes / 60)) }));
    expect(after(14)?.message).toContain("最後の作業から 14分（15分待ちます）");
    expect(after(15)?.kind).toBe("start");
    expect(decideAutoPublish({ ...settings, idleMinutes: 90 }, facts({ lastWorkAt: new Date(hoursAgo(1)) }))?.message).toContain(
      "最後の作業から 1時間（1時間30分待ちます）",
    );
  });

  it("作業中のPR・セッションがあれば待ち、設定で外せば開始する", () => {
    const busy = facts({
      openWorkPullRequests: [{ number: 9, updatedAt: hoursAgo(0.2) }],
      aliveSessions: [{ issueNumber: 8, lastMovedAt: new Date(hoursAgo(0.1)) }],
    });
    expect(decideAutoPublish(settings, busy)?.message).toContain("作業中のPR 1件・作業中のセッション 1件");
    expect(decideAutoPublish({ ...settings, requireNoWork: false }, busy)?.kind).toBe("start");
  });

  it("動きが止まって停滞時間を過ぎたPR・セッションは作業中に数えない（#6252）", () => {
    const stalled = facts({
      openWorkPullRequests: [{ number: 9, updatedAt: hoursAgo(1.5) }],
      aliveSessions: [{ issueNumber: 8, lastMovedAt: new Date(hoursAgo(2)) }],
    });
    expect(decideAutoPublish(settings, stalled)?.kind).toBe("start");
    // 停滞時間0は常に数える
    expect(decideAutoPublish({ ...settings, stallMinutes: 0 }, stalled)?.message).toContain("作業中のPR 1件・作業中のセッション 1件");
  });

  describe("公開を進めるPR（#6252）", () => {
    const featureOnly = facts({
      workPullRequests: [
        { number: 1, mergedAt: hoursAgo(4), intent: "now" },
        { number: 2, mergedAt: hoursAgo(4), intent: "batch" },
      ],
    });

    it("件数・最古の待ち時間に満たなくても、公開を進めるPRがあれば開始する", () => {
      const decision = decideAutoPublish(settings, featureOnly);
      expect(decision?.kind).toBe("start");
      expect(decision?.trigger).toMatchObject({ reason: "feature", nowPullRequests: [1], featureTrigger: true });
      expect(decision?.message).toContain("公開を進めるPR #1");
      expect(decision?.intents).toEqual([
        { number: 1, intent: "now" },
        { number: 2, intent: "batch" },
      ]);
    });

    it("まとめて公開のPRだけなら、従来の件数・待ち時間を待つ", () => {
      const decision = decideAutoPublish(settings, facts({ workPullRequests: [{ number: 2, mergedAt: hoursAgo(4), intent: "batch" }] }));
      expect(decision?.kind).toBe("wait");
      expect(decision?.message).toContain("公開を進めるPRなし・未公開 1/3件");
    });

    it("設定でOFFにすれば、公開を進めるPRでも件数を待つ", () => {
      const decision = decideAutoPublish({ ...settings, featureTrigger: false }, featureOnly);
      expect(decision?.kind).toBe("wait");
      expect(decision?.message).toBe("待機中 — 未公開 2/3件・最古 4時間");
    });

    it("最後の作業からの待ち時間と作業中なしの関門は迂回しない", () => {
      const recent = { ...featureOnly, lastWorkAt: new Date(hoursAgo(0.5)) };
      expect(decideAutoPublish(settings, recent)?.kind).toBe("wait");
      const busy = { ...featureOnly, aliveSessions: [{ issueNumber: 8, lastMovedAt: new Date(hoursAgo(0.1)) }] };
      const decision = decideAutoPublish(settings, busy);
      expect(decision?.kind).toBe("wait");
      expect(decision?.message).toContain("公開を進めるPR 1件");
      expect(decision?.message).toContain("動きが止まって1時間で作業中から外れます");
    });
  });

  it("進行中の公開・未公開なし・前回と同じ先端では静かに待つ", () => {
    expect(decideAutoPublish(settings, facts({ activePublication: true }))?.kind).toBe("wait");
    expect(decideAutoPublish(settings, facts({ workPullRequests: [] }))?.kind).toBe("wait");
    expect(decideAutoPublish(settings, facts({ lastTriedSha: "d".repeat(40) }))?.message).toContain("前回自動で開始した公開と同じ内容");
  });

  it("ONにした人が不明・アクセスを失った・main向けPRが開いているときは人の対応を求める", () => {
    expect(decideAutoPublish({ ...settings, enabledByUserId: null }, facts())?.kind).toBe("blocked");
    expect(decideAutoPublish(settings, facts({ starterHasAccess: false }))?.kind).toBe("blocked");
    expect(decideAutoPublish(settings, facts({ openMainPullRequest: 7 }))?.message).toContain("#7");
  });

  it("保存した判定を読み戻せる", () => {
    const decision = decideAutoPublish(settings, facts())!;
    const { trigger: _trigger, ...result } = decision;
    expect(readAutoPublishResult(JSON.parse(JSON.stringify(result)))).toEqual(result);
    expect(readAutoPublishResult({ kind: "unknown" })).toBeNull();
  });
});

describe("isAutoTriggerRevoked（#6229）", () => {
  const trigger = { enabledByUserId: "user-1", reason: "count" };

  it("手動の公開は対象外", () => {
    expect(isAutoTriggerRevoked(null, { enabled: false, enabledByUserId: null })).toBe(false);
  });

  it("OFFになった・ONにした人が変わったら失効する", () => {
    expect(isAutoTriggerRevoked(trigger, { enabled: true, enabledByUserId: "user-1" })).toBe(false);
    expect(isAutoTriggerRevoked(trigger, { enabled: false, enabledByUserId: null })).toBe(true);
    expect(isAutoTriggerRevoked(trigger, { enabled: true, enabledByUserId: "user-2" })).toBe(true);
  });

  it("人が確認した後は失効を問わない", () => {
    expect(isAutoTriggerRevoked({ ...trigger, confirmedAt: "2026-12-12T00:00:00Z" }, { enabled: false, enabledByUserId: null })).toBe(false);
  });
});

describe("sessionLastMovedAt（#6267）", () => {
  const at = (hours: number) => new Date(hoursAgo(hours));
  const row = (overrides: Partial<AutoPublishSessionRow> = {}): AutoPublishSessionRow => ({
    state: "ALIVE",
    activity: "RESPONDED",
    activityAt: at(2),
    stepSeenAt: at(3),
    interruptedAt: null,
    firstSeenAt: at(5),
    ...overrides,
  });

  it("応答を終えたままなら、pollerの報告ではなく様子・ツールの最後の時刻を返す", () => {
    expect(sessionLastMovedAt(row(), NOW)).toEqual(at(2));
    expect(sessionLastMovedAt(row({ activity: "WAITING_INPUT", activityAt: at(1.5), stepSeenAt: at(1.6) }), NOW)).toEqual(at(1.5));
  });

  it("様子・ツールの記録が無ければセッションの開始を返す", () => {
    expect(sessionLastMovedAt(row({ activity: "NOT_STARTED", activityAt: null, stepSeenAt: null }), NOW)).toEqual(at(5));
  });

  it("ターンの途中（長いコマンドの実行中を含む）は今動いているとみなす", () => {
    // RESPONDEDの後にツールが走り、そのまま長いコマンドで止まっている
    expect(sessionLastMovedAt(row({ activityAt: at(3), stepSeenAt: at(2) }), NOW)).toEqual(NOW);
    expect(sessionLastMovedAt(row({ activity: "WORKING" }), NOW)).toEqual(NOW);
    expect(sessionLastMovedAt(row({ activity: null, activityAt: null }), NOW)).toEqual(NOW);
  });

  it("停滞の引き上げが動きより新しければ、途中に見えても最後の動きを返す", () => {
    expect(sessionLastMovedAt(row({ activityAt: at(3), stepSeenAt: at(2), interruptedAt: at(1.8) }), NOW)).toEqual(at(2));
    // 引き上げの後に動き出したら途中に戻る
    expect(sessionLastMovedAt(row({ activityAt: at(3), stepSeenAt: at(0.5), interruptedAt: at(1.8) }), NOW)).toEqual(NOW);
  });

  it("終わったセッションは途中とみなさない", () => {
    expect(sessionLastMovedAt(row({ state: "EXITED", activity: "WORKING" }), NOW)).toEqual(at(2));
  });

  it("質問待ちで止まったセッションは停滞時間を過ぎると作業中から外れる", () => {
    const waiting = sessionLastMovedAt(row({ activity: "WAITING_INPUT", activityAt: at(2) }), NOW);
    const decision = decideAutoPublish(settings, facts({ aliveSessions: [{ issueNumber: 8, lastMovedAt: waiting }] }));
    expect(decision?.kind).toBe("start");
  });
});
