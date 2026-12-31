import { describe, expect, it } from "vitest";

import {
  isManualStepAutomated,
  resolveAutoStartReadiness,
  resolveManualStepAutomation,
} from "@/lib/manual-step-auto-start";
import type { Issue } from "@/types/issue";

const NOW = new Date("2026-12-31T12:00:00.000Z");
const minutesAgo = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000);

const issue = (overrides: Partial<Issue> & { labelNames?: string[] } = {}): Issue => {
  const { labelNames = ["71.manual-step"], ...rest } = overrides;
  return {
    id: String(rest.number ?? 10),
    number: 10,
    title: "[手作業] 設定を足す",
    body: "",
    state: "open",
    repositoryFullName: "example/sample",
    repositoryArchived: false,
    labels: labelNames.map((name) => ({ name, color: "", description: null })),
    projectStatus: null,
    ...rest,
  } as Issue;
};
const prerequisite = (value: string) =>
  `## 前提条件\n\n- 先に完了している必要があるIssue・PR: ${value}\n`;

describe("resolveAutoStartReadiness", () => {
  it("前提が無い・すべて完了していれば起動できる", () => {
    expect(resolveAutoStartReadiness(issue(), [])).toEqual({ state: "ready" });
    const done = issue({ number: 5, labelNames: [], state: "closed", projectStatus: "Done" });
    expect(resolveAutoStartReadiness(issue({ body: prerequisite("#5") }), [done])).toEqual({ state: "ready" });
  });

  it("前提が未完了なら待つ", () => {
    const open = issue({ number: 5, labelNames: [], projectStatus: "Implementation" });
    expect(resolveAutoStartReadiness(issue({ body: prerequisite("#5") }), [open])).toEqual({ state: "waiting" });
  });

  it("状態の分からない前提があれば、起動しない側へ倒して理由を出す", () => {
    const result = resolveAutoStartReadiness(issue({ body: prerequisite("#5、example/other#7") }), []);
    expect(result).toMatchObject({ state: "blocked", numbers: [5] });
    expect(result.state === "blocked" && result.message).toContain("example/other#7");
  });

  it.each([
    ["手作業でない", { labelNames: [] }],
    ["closed", { state: "closed" as const }],
    ["アーカイブ済み", { repositoryArchived: true }],
    ["確認待ち", { labelNames: ["71.manual-step", "00.check-user"] }],
    ["ローカルで対応中", { labelNames: ["71.manual-step", "11.local"] }],
  ])("%sなら起動しない", (_name, overrides) => {
    expect(resolveAutoStartReadiness(issue(overrides), [])).toEqual({ state: "waiting" });
  });
});

describe("resolveManualStepAutomation", () => {
  type Params = Parameters<typeof resolveManualStepAutomation>[0];
  const state = (overrides: Partial<Params> = {}) =>
    resolveManualStepAutomation({
      now: NOW,
      session: null,
      hasWaitingRequest: false,
      hasDependencyWait: false,
      hasActiveJob: false,
      record: null,
      autoStartAvailable: true,
      readiness: () => ({ state: "ready" }),
      ...overrides,
    })?.state ?? null;
  const session = (activity: string | null, activityMinutes = 1, reportedMinutes = 0) =>
    ({
      activity,
      activityAt: minutesAgo(activityMinutes),
      firstSeenAt: minutesAgo(activityMinutes),
      lastReportedAt: minutesAgo(reportedMinutes),
    }) as Params["session"];

  it("起動待ち・作業中は自動で進行中", () => {
    expect(state()).toBe("starting");
    expect(state({ hasActiveJob: true })).toBe("starting");
    expect(state({ record: { status: "STARTED", startedAt: minutesAgo(1), message: null } })).toBe("starting");
    expect(state({ session: session("WORKING") })).toBe("running");
    expect(state({ session: session("RESPONDED", 2) })).toBe("running");
    expect(state({ session: session("RESPONDED", 60), hasDependencyWait: true })).toBe("running");
  });

  it("答え待ち・途中で止まったものは人の番", () => {
    expect(state({ session: session("WORKING"), hasWaitingRequest: true })).toBe("attention");
    expect(state({ session: session("WAITING_INPUT") })).toBe("attention");
    expect(state({ session: session("RESPONDED", 10) })).toBe("attention");
    expect(state({ session: session("WORKING", 60, 30) })).toBe("attention");
    expect(state({ session: session("NOT_STARTED", 20) })).toBe("attention");
    expect(state({ record: { status: "STARTED", startedAt: minutesAgo(30), message: null } })).toBe("attention");
  });

  it("起動を諦めた・前提を確かめられないときは、理由を残して人の番にする", () => {
    const record = { status: "GAVE_UP" as const, startedAt: null, message: "起動できませんでした" };
    expect(state({ record })).toBe("attention");
    expect(state({ record: { ...record, status: "BLOCKED" } })).toBe("attention");
  });

  it("自動起動が働かない・前提待ちなら、従来の数え方に任せる", () => {
    expect(state({ autoStartAvailable: false })).toBeNull();
    expect(state({ readiness: () => ({ state: "waiting" }) })).toBeNull();
  });
});

it("closeしたIssueは自動で進行中に数えない", () => {
  const manualStepAutomation = { state: "running" as const, note: null };
  expect(isManualStepAutomated({ state: "open", manualStepAutomation })).toBe(true);
  expect(isManualStepAutomated({ state: "closed", manualStepAutomation })).toBe(false);
});
