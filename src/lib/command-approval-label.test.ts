import { describe, expect, it } from "vitest";

import { resolveCheckUserTodo } from "@/lib/check-user-todo";
import { checkUserReasonText } from "@/lib/github/approval-labels";
import { resolveCheckUserGuidance } from "@/lib/github/check-user-guidance";
import { resolveIssueAttention } from "@/lib/issue-attention-state";
import { resolveManualStepPrimaryAction } from "@/lib/manual-step-phase";
import { resolvePublishTaskState } from "@/lib/publish-flow/task-state";

// コマンドの実行許可待ちを「質問」と呼ばない（#6754）
describe("コマンドの実行許可待ちの表示", () => {
  const attention = resolveIssueAttention({
    permissionPending: false,
    questionPending: false,
    commandPending: true,
    planPending: false,
    mergePending: false,
    planReviewState: null,
    reserved: false,
    running: true,
    notStarted: false,
  });

  it("代表状態と確認待ちカードの文言が実行許可になる", () => {
    expect(attention).toMatchObject({
      kind: "command",
      label: "実行の許可待ち",
      openButtonLabel: "コマンドを確認",
    });
    const todo = resolveCheckUserTodo({
      attention,
      reason: "input",
      dependencyWait: null,
      canStashResume: false,
      hasRemoteControl: false,
      mergeChecksRunning: false,
      agentRunning: false,
      manualStep: true,
    });
    expect(todo.button?.label).toBe("コマンドを確認");
  });

  it("理由の短い文言は、許可待ちのときだけ差し替える", () => {
    expect(checkUserReasonText("input", true)).toBe("コマンドの実行許可");
    expect(checkUserReasonText(null, true)).toBe("コマンドの実行許可");
    expect(checkUserReasonText("merge", true)).toBe("マージ待ち");
    expect(checkUserReasonText("input")).toBe("質問への回答");
    expect(checkUserReasonText(null)).toBeNull();
  });

  it("詳細の見出しとバッジが実行許可になる", () => {
    expect(
      resolveCheckUserGuidance({ reason: "input", placement: "status", commandApprovalPending: true }),
    ).toMatchObject({
      heading: "コマンドの実行許可が必要です",
      badgeText: "コマンドの実行許可",
    });
  });

  it("操作の一覧の承認では、一覧のボタン名を案内する", () => {
    const buttons = (commandPlanPending: boolean) =>
      resolveCheckUserGuidance({
        reason: "input",
        placement: "status",
        commandApprovalPending: true,
        commandPlanPending,
      })?.buttons;
    expect(buttons(true)).toContain("承認して進める");
    expect(buttons(true)).not.toContain("許可して実行");
    expect(buttons(false)).toContain("許可して実行");
  });

  it("手作業パネルの主操作は承認欄へ向ける", () => {
    expect(resolveManualStepPrimaryAction("user_action", false, true, true)).toBe("approve_command");
  });

  it("公開画面はラベルが`input`でも実行許可と言う", () => {
    expect(
      resolvePublishTaskState({
        issue: {
          state: "OPEN",
          projectStatus: "Implementation",
          labels: ["00.check-user", "01.check-input"],
        },
        questionWaiting: false,
        commandWaiting: true,
        session: null,
      }),
    ).toMatchObject({ kind: "command", label: "実行の許可待ち" });
  });
});
