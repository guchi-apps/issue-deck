import { describe, expect, it } from "vitest";

import { isUserManualStepTurn } from "@/lib/manual-step-turn";
import type { Issue } from "@/types/issue";

const issue = {
  state: "open",
  labels: [{ name: "71.manual-step" }],
  body: "## やること\n",
  title: "[手作業] ブラウザ: 連携を有効にする",
  projectStatus: "Ready",
  manualStepAutomation: null,
} as unknown as Issue;
const idle = { issue, blocked: false, sessionAlive: false, launching: false };

describe("isUserManualStepTurn（#6734）", () => {
  it("前提がそろい、何も動いていない手作業はあなたの作業", () => {
    expect(isUserManualStepTurn(idle)).toBe(true);
  });

  it("前提待ち・セッション生存中・起動中・自動の起動中はあなたの番ではない", () => {
    expect(isUserManualStepTurn({ ...idle, blocked: true })).toBe(false);
    expect(isUserManualStepTurn({ ...idle, sessionAlive: true })).toBe(false);
    expect(isUserManualStepTurn({ ...idle, launching: true })).toBe(false);
    expect(
      isUserManualStepTurn({
        ...idle,
        issue: { ...issue, manualStepAutomation: { state: "starting", note: null } } as Issue,
      }),
    ).toBe(false);
  });

  it("手作業でないIssueは含まない", () => {
    expect(isUserManualStepTurn({ ...idle, issue: { ...issue, labels: [] } as Issue })).toBe(false);
  });
});
