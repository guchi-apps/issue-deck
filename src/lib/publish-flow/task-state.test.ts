import { describe, expect, it } from "vitest";

import { resolvePublishTaskState, type PublishTaskStateInput } from "@/lib/publish-flow/task-state";

const base: PublishTaskStateInput = {
  issue: { state: "OPEN", projectStatus: "Implementation", labels: [] },
  questionWaiting: false,
  session: null,
};

const resolve = (patch: Partial<PublishTaskStateInput>) => resolvePublishTaskState({ ...base, ...patch });

describe("resolvePublishTaskState", () => {
  it("closeしたIssueは完了", () => {
    expect(resolve({ issue: { ...base.issue, state: "CLOSED", labels: ["00.check-user"] } })).toMatchObject({
      kind: "done",
      needsUser: false,
    });
  });

  it("回答待ちがあれば質問待ち", () => {
    expect(resolve({ questionWaiting: true, session: { state: "ALIVE", activity: "WAITING_INPUT" } })).toMatchObject({
      kind: "question",
      needsUser: true,
    });
  });

  it("待ちの行が無くても01.check-inputが付いていれば質問待ち", () => {
    expect(resolve({ issue: { ...base.issue, labels: ["00.check-user", "01.check-input"] } })).toMatchObject({
      kind: "question",
      needsUser: true,
    });
  });

  it("セッションが入力待ちなら入力待ち", () => {
    expect(resolve({ session: { state: "ALIVE", activity: "WAITING_INPUT" } })).toMatchObject({ kind: "input", needsUser: true });
  });

  it("01.check-blockedで止まっていれば確認待ち（セッションが生きていても）", () => {
    expect(
      resolve({
        issue: { ...base.issue, labels: ["00.check-user", "01.check-blocked"] },
        session: { state: "ALIVE", activity: "RESPONDED" },
      }),
    ).toEqual({ kind: "check-user", label: "確認待ち", tone: "needs-user", needsUser: true });
  });

  it("作業中のセッションは実行中", () => {
    expect(resolve({ session: { state: "ALIVE", activity: "WORKING" } })).toMatchObject({ kind: "running", needsUser: false });
  });

  it("Readyでセッションが無ければ未着手", () => {
    expect(resolve({ issue: { ...base.issue, projectStatus: "Ready" } })).toMatchObject({ kind: "not-started", needsUser: false });
  });

  it("進行中でセッションも待ちも無ければ何も出さない", () => {
    expect(resolve({ session: { state: "EXITED", activity: null } })).toBeNull();
  });

  it("セッションの失敗はエラー", () => {
    expect(resolve({ session: { state: "FAILED", activity: null } })).toMatchObject({ kind: "error", needsUser: true });
  });
});
