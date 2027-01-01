import { describe, expect, it } from "vitest";

import {
  isAttentionCoveredByCheckUserBadge,
  isAttentionMutedByCheckUser,
  resolveIssueAttention,
  resolveIssueDetailAttention,
  resolveIssueDetailAttentionFromState,
  resolveIssueLaunchProgress,
  resolveSessionAttentionFlags,
  type IssueAttention,
  type IssueAttentionInput,
  type IssueAttentionKind,
} from "@/lib/issue-attention-state";
import type { DispatchJobView } from "@/lib/dispatch/dispatch-job";
import type { DispatchSessionView } from "@/lib/dispatch/session-state";

const base: IssueAttentionInput = {
  permissionPending: false,
  questionPending: false,
  planPending: false,
  mergePending: false,
  planReviewState: null,
  reserved: false,
  running: false,
  notStarted: false,
};

describe("resolveIssueAttention", () => {
  it("何も無ければnull", () => {
    expect(resolveIssueAttention(base)).toBeNull();
  });

  it("着手前なら未着手", () => {
    expect(resolveIssueAttention({ ...base, notStarted: true })?.kind).toBe("not-started");
  });

  it("権限待ちは外部でしか解消できない旨を状態説明へ出し、遷移ボタンは持たない", () => {
    const a = resolveIssueAttention({ ...base, permissionPending: true, planPending: true });
    expect(a?.kind).toBe("permission");
    expect(a?.nextAction).toContain("この画面では解消できません");
    expect(a?.openButtonLabel).toBeNull();
  });

  it("入力待ち（権限待ちでない）は要対応で、質問・計画・マージ・権限より後に見る（#5025）", () => {
    const a = resolveIssueAttention({ ...base, inputPending: true, running: true });
    expect(a?.kind).toBe("input");
    expect(a?.needsUser).toBe(true);
    expect(resolveIssueAttention({ ...base, inputPending: true, questionPending: true })?.kind).toBe("question");
    expect(resolveIssueAttention({ ...base, inputPending: true, permissionPending: true })?.kind).toBe("permission");
  });

  it("入力待ちはALIVEのセッションだけ（落ちたセッションの古い値で残さない）", () => {
    const session = (state: string) =>
      ({ state, activity: "WAITING_INPUT", waitingTool: null }) as unknown as DispatchSessionView;
    expect(resolveSessionAttentionFlags(session("ALIVE")).inputPending).toBe(true);
    expect(resolveSessionAttentionFlags(session("DEAD")).inputPending).toBe(false);
    expect(resolveSessionAttentionFlags(null).inputPending).toBe(false);
  });

  it("遷移だけのボタンを「承認」「マージ」と呼ばない", () => {
    expect(resolveIssueAttention({ ...base, planPending: true })?.openButtonLabel).toBe("計画を確認");
    expect(resolveIssueAttention({ ...base, mergePending: true })?.openButtonLabel).toBe("PRを確認");
    expect(resolveIssueAttention({ ...base, questionPending: true })?.openButtonLabel).toBe("質問を確認");
  });

  it("質問は計画より、計画はマージより優先する", () => {
    expect(resolveIssueAttention({ ...base, questionPending: true, planPending: true })?.kind).toBe("question");
    expect(resolveIssueAttention({ ...base, planPending: true, mergePending: true })?.kind).toBe("plan");
  });

  it("計画レビュー作成中は人の操作が要らない", () => {
    const a = resolveIssueAttention({ ...base, planReviewState: "creating" });
    expect(a?.kind).toBe("plan-review-creating");
    expect(a?.needsUser).toBe(false);
  });

  it("猶予内の起動待ちは起動待ちと言い、超過した起動待ちは伏せない（#4869・#5667）", () => {
    expect(resolveIssueAttention({ ...base, planReviewState: "queued" })?.kind).toBe("plan-review-queued");
    expect(resolveIssueAttention({ ...base, planReviewState: "queued_overdue" })).toBeNull();
  });

  it("依存待ち・実行中・順番待ち・予約を区別する", () => {
    expect(resolveIssueAttention({ ...base, dependencyWaitLabel: "#1" })?.kind).toBe("dependency");
    expect(resolveIssueAttention({ ...base, running: true })?.kind).toBe("running");
    expect(resolveIssueAttention({ ...base, queueLabel: "順番待ち 2番目" })?.label).toBe("順番待ち 2番目");
    expect(resolveIssueAttention({ ...base, reserved: true })?.kind).toBe("reserved");
  });

  it("失敗は待機扱いにせず要対応にする", () => {
    const a = resolveIssueAttention({ ...base, failed: true, running: true });
    expect(a?.kind).toBe("error");
    expect(a?.needsUser).toBe(true);
  });
});

describe("応答終了・停止中の区別（#4562）", () => {
  it("応答を終えたセッションは「実行中・操作不要」ではなく応答終了にする", () => {
    const a = resolveIssueAttention({ ...base, running: true, responded: true });
    expect(a?.kind).toBe("responded");
    expect(a?.nextAction).not.toContain("実装を進めています");
    // 正常完了・PR作成後も同じ形なので、要対応にはしない
    expect(a?.needsUser).toBe(false);
  });

  it("停滞の引き上げを受けたセッションは要対応にし、理由の確認先を示す", () => {
    const a = resolveIssueAttention({ ...base, running: true, stalled: true });
    expect(a?.kind).toBe("stalled");
    expect(a?.needsUser).toBe(true);
    expect(a?.openButtonLabel).toBe("詳細を確認");
  });

  it("計画の承認待ち・質問・依存待ちは応答終了より優先する", () => {
    expect(resolveIssueAttention({ ...base, planPending: true, responded: true })?.kind).toBe("plan");
    expect(resolveIssueAttention({ ...base, questionPending: true, stalled: true })?.kind).toBe("question");
    expect(resolveIssueAttention({ ...base, dependencyWaitLabel: "#1", responded: true })?.kind).toBe(
      "dependency",
    );
  });
});

describe("resolveIssueDetailAttention: 実行状況の取得前（#5417）", () => {
  const base = {
    issue: { state: "open", projectStatus: "Planning" },
    session: null,
    permissionPending: false,
    planDecisionPending: false,
    questionAnswerPending: false,
    mergeApprovalPending: false,
    reserved: false,
  };
  it("取得前の保留では「計画レビュー作成中」を出さない", () => {
    expect(
      resolveIssueDetailAttention({ ...base, planReviewCreating: true, stateLoaded: false }),
    ).toBeNull();
  });
  it("取得後に実際に作成中なら出す", () => {
    expect(
      resolveIssueDetailAttention({ ...base, planReviewCreating: true, stateLoaded: true })?.kind,
    ).toBe("plan-review-creating");
  });
});

describe("isAttentionCoveredByCheckUserBadge（#6021）", () => {
  const attention = (kind: IssueAttentionKind): IssueAttention => ({
    kind,
    tone: "needs-user",
    label: "",
    nextAction: "",
    needsUser: true,
    openButtonLabel: null,
  });
  const covered = (
    kind: IssueAttentionKind,
    badgeReason: "plan" | "input" | "merge" | "blocked" | null,
    noticeShown = false,
  ) => isAttentionCoveredByCheckUserBadge({ attention: attention(kind), badgeReason, noticeShown });

  it("バッジの理由と同じことを言う帯は隠す", () => {
    expect(covered("plan", "plan")).toBe(true);
    expect(covered("question", "input")).toBe(true);
    expect(covered("merge", "merge")).toBe(true);
  });

  it("バッジが無い・理由が食い違うときは残す", () => {
    expect(covered("plan", null)).toBe(false);
    expect(covered("merge", "blocked")).toBe(false);
  });

  it("入力待ちは案内パネルが出ているときだけ隠す", () => {
    expect(covered("input", "input", true)).toBe(true);
    expect(covered("input", "input", false)).toBe(false);
  });

  it("バッジに無い情報を持つ帯は残す", () => {
    expect(covered("permission", "input", true)).toBe(false);
    expect(covered("stalled", "blocked", true)).toBe(false);
    expect(covered("error", "blocked", true)).toBe(false);
  });
});

describe("起動中・実行中を「未着手」と言わない（#6659）", () => {
  const issue = { state: "open", projectStatus: null, repositoryFullName: "o/r", number: 1 };
  const now = new Date();
  const job = (status: string) =>
    ({
      id: "j",
      kind: "MANUAL_STEP_SESSION",
      status,
      repositoryFullName: "o/r",
      issueNumber: 1,
      targetHost: "h",
      queuePriority: 0,
      createdAt: now.toISOString(),
      finishedAt: status === "SUCCEEDED" ? now.toISOString() : null,
    }) as unknown as DispatchJobView;
  const launch = (status: string) =>
    resolveIssueLaunchProgress({
      jobs: [job(status)],
      sessions: [],
      concurrency: null,
      repositoryFullName: "o/r",
      issueNumber: 1,
      now,
    });
  const detail = (params: { jobs?: DispatchJobView[]; stateLoaded?: boolean }) =>
    resolveIssueDetailAttentionFromState({
      issue,
      session: null,
      dependencyWaits: [],
      planDecisionPending: false,
      questionAnswerPending: false,
      mergeApprovalPending: false,
      planReviewCreating: false,
      stateLoaded: params.stateLoaded ?? true,
      reserved: false,
      dispatch: { jobs: params.jobs ?? [], sessions: [], concurrency: null },
    });

  it("手作業セッションの順番待ち・起動中・報告待ちを拾う", () => {
    expect(launch("QUEUED")).toEqual({ phase: "pending", label: "順番待ち" });
    expect(launch("RUNNING")).toEqual({ phase: "pending", label: "起動中" });
    expect(launch("SUCCEEDED")).toEqual({ phase: "awaiting-report", label: "起動中" });
    expect(launch("FAILED")).toBeNull();
  });

  it("詳細は起動の進み具合を出し、読み込み前は何も言わない", () => {
    expect(detail({ jobs: [job("SUCCEEDED")] })?.label).toBe("起動中");
    expect(detail({})?.kind).toBe("not-started");
    expect(detail({ stateLoaded: false })).toBeNull();
  });

  it("生きているセッションはrunning、異常終了はfailed", () => {
    const session = (state: string) => ({ state }) as unknown as DispatchSessionView;
    expect(resolveSessionAttentionFlags(session("FAILED"))).toMatchObject({ running: false, failed: true });
    expect(resolveSessionAttentionFlags(null)).toMatchObject({ running: false, failed: false });
  });
});

describe("isAttentionMutedByCheckUser", () => {
  const running = { kind: "running", needsUser: false } as never;

  it("確認待ちの間は、操作が要らない帯を出さない（#6829）", () => {
    expect(isAttentionMutedByCheckUser(running, true)).toBe(true);
    expect(isAttentionMutedByCheckUser(running, false)).toBe(false);
  });

  it("操作が要る帯と、計画レビュー作成中は残す", () => {
    expect(isAttentionMutedByCheckUser({ kind: "question", needsUser: true } as never, true)).toBe(false);
    expect(isAttentionMutedByCheckUser({ kind: "plan-review-creating", needsUser: false } as never, true)).toBe(false);
  });
});
