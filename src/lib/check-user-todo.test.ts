import { describe, expect, it } from "vitest";

import { resolveCheckUserTodo, type CheckUserTodoInput } from "@/lib/check-user-todo";
import { resolveIssueAttention, type IssueAttentionInput } from "@/lib/issue-attention-state";

const NO_ATTENTION: IssueAttentionInput = {
  permissionPending: false,
  questionPending: false,
  planPending: false,
  mergePending: false,
  planReviewState: null,
  reserved: false,
  running: false,
  notStarted: false,
};

function todo(
  attention: Partial<IssueAttentionInput> = {},
  rest: Partial<CheckUserTodoInput> = {},
) {
  return resolveCheckUserTodo({
    attention: resolveIssueAttention({ ...NO_ATTENTION, ...attention }),
    reason: null,
    dependencyWait: null,
    canStashResume: false,
    hasRemoteControl: false,
    mergeChecksRunning: false,
    agentRunning: false,
    manualStep: false,
    ...rest,
  });
}

const wait = (status: "WAITING" | "NEEDS_CONFIRM" | "RESUME_FAILED", nextAutoRetryAt: string | null = null) => ({
  status,
  nextAutoRetryAt,
  dependency: { repository: "example/app", number: 10, kind: "issue" as const },
});

describe("resolveCheckUserTodo", () => {
  it.each([
    ["質問", { questionPending: true }, "質問に回答"],
    ["計画", { planPending: true }, "計画を確認"],
    ["マージ", { mergePending: true }, "PRを確認"],
    ["失敗", { failed: true }, "詳細を確認"],
    ["停滞", { stalled: true }, "続け方を送る"],
  ])("%sは詳細を開くボタンになる", (_name, attention, label) => {
    expect(todo(attention).button).toEqual({ label, action: "open", primary: true });
  });

  it("権限待ちはアプリを開く。開けないときは詳細を開く", () => {
    expect(todo({ permissionPending: true }, { hasRemoteControl: true }).button?.action).toBe("remote");
    expect(todo({ permissionPending: true }).button?.action).toBe("open");
  });

  it("下書きが残って再開できないときは、退避して再開する", () => {
    const result = todo(
      { dependencyWaitLabel: "#10" },
      { dependencyWait: wait("RESUME_FAILED"), canStashResume: true },
    );
    expect(result.button).toEqual({ label: "下書きを退避して再開", action: "stash-resume", primary: true });
  });

  it("退避できない再開の失敗は作業を再開。自動再試行が残る間は目立たせない", () => {
    expect(todo({}, { dependencyWait: wait("RESUME_FAILED") }).button).toEqual({
      label: "作業を再開",
      action: "resume",
      primary: true,
    });
    expect(
      todo({}, { dependencyWait: wait("RESUME_FAILED", "2026-01-01T00:00:00Z") }).button?.primary,
    ).toBe(false);
  });

  it("依存待ちの要確認は作業を再開。待っているだけならボタンを出さない", () => {
    expect(todo({}, { dependencyWait: wait("NEEDS_CONFIRM") }).button?.action).toBe("resume");
    expect(todo({ dependencyWaitLabel: "#10" }, { dependencyWait: wait("WAITING") }).button).toBeNull();
  });

  it("質問があれば依存待ちより優先する", () => {
    expect(
      todo({ questionPending: true }, { dependencyWait: wait("RESUME_FAILED") }).button?.label,
    ).toBe("質問に回答");
  });

  it.each([
    ["plan", "計画を確認"],
    ["input", "内容を確認"],
    ["merge", "PRを確認"],
    ["blocked", "コメントを確認"],
    ["answered", "回答を確認"],
  ] as const)("状態が読めないときは理由ラベル%sで決める", (reason, label) => {
    expect(todo({}, { reason }).button?.label).toBe(label);
  });

  it("理由ラベルが無くても内容を確かめる操作を出す", () => {
    expect(todo().button?.label).toBe("詳細を開く");
  });

  it("エージェントの処理中・マージの判定中は操作を求めない", () => {
    expect(todo({}, { reason: "blocked", agentRunning: true }).button).toBeNull();
    expect(todo({}, { reason: "merge", mergeChecksRunning: true }).button?.primary).toBe(false);
  });

  it("手作業は手順を確認する", () => {
    expect(todo({}, { manualStep: true, reason: "input" }).button?.label).toBe("手順を確認");
  });
});
