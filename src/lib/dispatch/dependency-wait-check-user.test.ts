import { describe, expect, it } from "vitest";

import {
  DEPENDENCY_RESUME_FAILED_MARKER,
  isSessionWorking,
  shouldClearResumeFailureCheckUser,
} from "@/lib/dispatch/dependency-wait-check-user";

const bot = { login: "issue-deck[bot]" };
const comment = (body: string) => ({ event: "commented", actor: bot, body });
const label = (name: string, event = "labeled") => ({ event, actor: bot, label: { name } });
const failed = [comment(DEPENDENCY_RESUME_FAILED_MARKER), label("00.check-user"), label("01.check-blocked")];

describe("shouldClearResumeFailureCheckUser", () => {
  it("再開失敗が付けた確認待ちは外せる", () => {
    expect(shouldClearResumeFailureCheckUser(failed)).toBe(true);
    expect(shouldClearResumeFailureCheckUser([...failed, comment("メモ <!-- issue-deck-agent:implementer -->")])).toBe(true);
  });

  it.each([
    ["人のコメント", comment("これは確認したい")],
    ["ワークフローのコメント", comment("断念 <!-- issue-deck-source:claude-ci-fix -->")],
    ["理由の付け替え", label("01.check-input")],
    ["付け直し", label("01.check-blocked")],
    ["一度外された", label("00.check-user", "unlabeled")],
  ])("後に%sがあれば外さない", (_name, event) => {
    expect(shouldClearResumeFailureCheckUser([...failed, event])).toBe(false);
  });

  it("起点が別のコメントなら外さない", () => {
    expect(shouldClearResumeFailureCheckUser([comment("CI修正を断念"), label("00.check-user")])).toBe(false);
    // 別の理由で先に付いていた確認待ちの後に、再開失敗が報告された
    expect(shouldClearResumeFailureCheckUser([label("00.check-user"), comment(DEPENDENCY_RESUME_FAILED_MARKER)])).toBe(false);
  });
});

describe("isSessionWorking", () => {
  const base = { state: "ALIVE", activity: "RESPONDED", activityAt: "2026-12-08T15:00:00Z" };

  it("応答の後にツールが走っていれば作業中", () => {
    expect(isSessionWorking({ ...base, stepSeenAt: "2026-12-08T15:10:00Z" })).toBe(true);
    expect(isSessionWorking({ ...base, stepSeenAt: "2026-12-08T14:59:00Z" })).toBe(false);
  });

  it("入力待ち・終了したセッションは作業中にしない", () => {
    expect(isSessionWorking({ ...base, activity: "WAITING_INPUT", stepSeenAt: "2026-12-08T15:10:00Z" })).toBe(false);
    expect(isSessionWorking({ ...base, state: "GONE", activity: "WORKING" })).toBe(false);
  });
});
