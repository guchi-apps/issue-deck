import { describe, expect, it } from "vitest";

import {
  decideAutoPublish,
  isAutoTriggerRevoked,
  readAutoPublishResult,
  type AutoPublishFacts,
  type AutoPublishSettings,
} from "@/lib/publish-flow/auto-start";

const NOW = new Date("2026-12-12T12:00:00Z");
const hoursAgo = (hours: number) => new Date(NOW.getTime() - hours * 3_600_000).toISOString();

const settings: AutoPublishSettings = {
  enabled: true,
  minPending: 3,
  maxWaitHours: 24,
  idleHours: 2,
  requireNoWork: true,
  enabledByUserId: "user-1",
  enabledAt: new Date("2026-12-01T00:00:00Z"),
};

function facts(overrides: Partial<AutoPublishFacts> = {}): AutoPublishFacts {
  return {
    developSha: "d".repeat(40),
    workPullRequests: [
      { number: 1, mergedAt: hoursAgo(10) },
      { number: 2, mergedAt: hoursAgo(5) },
      { number: 3, mergedAt: hoursAgo(4) },
    ],
    lastWorkAt: new Date(hoursAgo(3)),
    openWorkPullRequests: [],
    aliveSessionIssues: [],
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
    const decision = decideAutoPublish(settings, facts({ workPullRequests: [{ number: 1, mergedAt: hoursAgo(30) }] }));
    expect(decision?.kind).toBe("start");
    expect(decision?.trigger?.reason).toBe("max_wait");
  });

  it("最古からの上限が0なら、件数に満たない間は待つ", () => {
    const decision = decideAutoPublish({ ...settings, maxWaitHours: 0 }, facts({ workPullRequests: [{ number: 1, mergedAt: hoursAgo(30) }] }));
    expect(decision?.kind).toBe("wait");
    expect(decision?.message).toContain("未公開 1/3件");
  });

  it("最後の作業から待つ時間が経っていなければ待つ", () => {
    const decision = decideAutoPublish(settings, facts({ lastWorkAt: new Date(hoursAgo(0.5)) }));
    expect(decision?.kind).toBe("wait");
    expect(decision?.message).toContain("最後の作業から 30分");
  });

  it("作業中のPR・セッションがあれば待ち、設定で外せば開始する", () => {
    const busy = facts({ openWorkPullRequests: [9], aliveSessionIssues: [8] });
    expect(decideAutoPublish(settings, busy)?.message).toContain("作業中のPR 1件・動いているセッション 1件");
    expect(decideAutoPublish({ ...settings, requireNoWork: false }, busy)?.kind).toBe("start");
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
