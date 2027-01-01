import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  sessionPlanRequest: { findFirst: vi.fn() },
  sessionQuestionRequest: { findFirst: vi.fn() },
  manualStepCommandApproval: { findFirst: vi.fn() },
  sessionDependencyWait: { findFirst: vi.fn() },
  secretInputRequest: { findFirst: vi.fn() },
  dispatchJob: { findFirst: vi.fn() },
  dispatchSession: { findMany: vi.fn(), findFirst: vi.fn(), updateMany: vi.fn() },
}));
const github = vi.hoisted(() => ({ fetchIssue: vi.fn(), githubFetch: vi.fn() }));
const escalate = vi.hoisted(() => vi.fn());

vi.mock("@/lib/db", () => ({ db }));
vi.mock("@/lib/dispatch/installation-token", () => ({
  resolveInstallationToken: vi.fn(async () => "token"),
}));
vi.mock("@/lib/dispatch/session-escalation", () => ({ escalateInterruptedSession: escalate }));
vi.mock("@/lib/dispatch/sessions", () => ({ recordDispatchSessionInterruption: vi.fn() }));
vi.mock("@/lib/github/issues-api", () => ({ fetchIssue: github.fetchIssue }));
vi.mock("@/lib/github/request", () => ({ GITHUB_API: "https://api.github.com", githubFetch: github.githubFetch }));
vi.mock("@/lib/privacy/check", () => ({
  loadPrivacyTermValues: vi.fn(async () => [{ id: "1", value: "架空社", category: "company" }]),
}));

import {
  buildTurnEndExcerpt,
  hasSomewhereToAsk,
  sweepUnattendedTurnEnds,
} from "@/lib/dispatch/turn-end";

const target = { repositoryFullName: "octo/app", issueNumber: 7 };

function pulls(list: unknown[]) {
  github.githubFetch.mockResolvedValue({ ok: true, json: async () => list });
}

beforeEach(() => {
  vi.clearAllMocks();
  for (const model of Object.values(db)) {
    if ("findFirst" in model) model.findFirst.mockResolvedValue(null);
  }
  github.fetchIssue.mockResolvedValue({ state: "open", labels: [] });
  pulls([]);
  db.dispatchSession.updateMany.mockResolvedValue({ count: 1 });
  db.dispatchSession.findFirst.mockResolvedValue({ id: "s" });
  escalate.mockResolvedValue(true);
});

describe("hasSomewhereToAsk", () => {
  it("PRも待ちも無いopenなIssueでは頼める先が無い", async () => {
    await expect(hasSomewhereToAsk(target)).resolves.toBe(false);
  });

  it("下書きでないopenなPR・マージ済みPRは頼める先になり、下書きはならない", async () => {
    pulls([{ state: "open", draft: true, merged_at: null }]);
    await expect(hasSomewhereToAsk(target)).resolves.toBe(false);
    pulls([{ state: "open", draft: false, merged_at: null }]);
    await expect(hasSomewhereToAsk(target)).resolves.toBe(true);
    pulls([{ state: "closed", merged_at: "2026-01-01T00:00:00Z" }]);
    await expect(hasSomewhereToAsk(target)).resolves.toBe(true);
  });

  it("close済み・確認待ちのIssue、登録済みの待ちは対象外", async () => {
    github.fetchIssue.mockResolvedValue({ state: "closed", labels: [] });
    await expect(hasSomewhereToAsk(target)).resolves.toBe(true);
    github.fetchIssue.mockResolvedValue({ state: "open", labels: [{ name: "00.check-user" }] });
    await expect(hasSomewhereToAsk(target)).resolves.toBe(true);
    await expect(hasSomewhereToAsk({ ...target, ignoreCheckUserLabel: true })).resolves.toBe(false);
    db.sessionDependencyWait.findFirst.mockResolvedValue({ id: "w" });
    await expect(hasSomewhereToAsk({ ...target, ignoreCheckUserLabel: true })).resolves.toBe(true);
  });

  it("GitHubを確かめられないときはnull", async () => {
    github.githubFetch.mockResolvedValue({ ok: false });
    await expect(hasSomewhereToAsk(target)).resolves.toBeNull();
  });
});

describe("buildTurnEndExcerpt", () => {
  it("公開しない語に当たる返事は載せない", async () => {
    await expect(buildTurnEndExcerpt("架空社の件をお願いします")).resolves.toBeNull();
    await expect(buildTurnEndExcerpt("ラベルを外してください")).resolves.toBe("ラベルを外してください");
  });
});

describe("sweepUnattendedTurnEnds", () => {
  const now = new Date("2026-01-01T01:00:00Z");
  const session = {
    id: "s",
    host: "host",
    tmuxSessionName: "app-issue-7",
    ...target,
    state: "ALIVE",
    activity: "RESPONDED",
    activityAt: null,
    stepSeenAt: null,
    interruptedAt: null,
    reapReason: null,
    remoteControlUrl: null,
    turnEndedAt: new Date("2026-01-01T00:40:00Z"),
    turnEndExcerpt: "お願いします",
  };

  it("動きが無ければ引き上げる", async () => {
    db.dispatchSession.findMany.mockResolvedValue([session]);
    await expect(sweepUnattendedTurnEnds(now)).resolves.toBe(1);
    expect(escalate).toHaveBeenCalledWith(
      expect.objectContaining({ reason: "turn_end_unattended", excerpt: "お願いします" }),
    );
  });

  it("確認中に次の返事が終わったら、古い返事では引き上げない", async () => {
    db.dispatchSession.findMany.mockResolvedValue([session]);
    db.dispatchSession.findFirst.mockResolvedValue(null);
    await expect(sweepUnattendedTurnEnds(now)).resolves.toBe(0);
    expect(escalate).not.toHaveBeenCalled();
    expect(db.dispatchSession.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ turnEndedAt: session.turnEndedAt }) }),
    );
  });

  it("引き上げに失敗した行は判定済みにせず、次の回でやり直せる", async () => {
    db.dispatchSession.findMany.mockResolvedValue([session]);
    escalate.mockResolvedValue(false);
    await expect(sweepUnattendedTurnEnds(now)).resolves.toBe(0);
    // 判定を始めた印だけで、`turnEndedAt`は消さない
    expect(db.dispatchSession.updateMany).toHaveBeenCalledTimes(1);
  });

  it("ツールが走っている・人が終了させた・頼める先ができたセッションは引き上げない", async () => {
    db.dispatchSession.findMany.mockResolvedValue([
      { ...session, stepSeenAt: now },
      { ...session, state: "GONE" },
    ]);
    await expect(sweepUnattendedTurnEnds(now)).resolves.toBe(0);
    db.dispatchSession.findMany.mockResolvedValue([session]);
    db.sessionQuestionRequest.findFirst.mockResolvedValue({ id: "q" });
    await expect(sweepUnattendedTurnEnds(now)).resolves.toBe(0);
    expect(escalate).not.toHaveBeenCalled();
  });
});
