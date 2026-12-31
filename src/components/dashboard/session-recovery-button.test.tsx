// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SessionRecoveryButton } from "@/components/dashboard/session-recovery-button";
import type { DispatchStateHandle } from "@/hooks/use-dispatch-state";
import type { DispatchHostView, DispatchJobView } from "@/lib/dispatch/dispatch-job";
import type { DispatchSessionView } from "@/lib/dispatch/session-state";
import type { Issue, IssueLabel } from "@/types/issue";

const updateIssue = vi.fn();

vi.mock("@/hooks/use-issue-mutations", () => ({
  useIssueMutations: () => ({
    updateIssue,
    isSubmitting: false,
    error: null,
  }),
}));

const enqueue = vi.fn();
const startManualStepSession = vi.fn();

function makeHost(overrides: Partial<DispatchHostView> = {}): DispatchHostView {
  return {
    name: "subpc",
    repositories: ["guchi-apps/issue-deck"],
    contractVersion: 2,
    online: true,
    lastSeenAt: "2026-08-17T00:00:00Z",
    sessionControlCapable: true,
    instructionCapable: true,
    manualStepCapable: null,
    manualStepAbortCapable: null,
    manualStepValuesCapable: null,
    manualStepVpsCapable: null,
    planReviewCapable: null,
    codeReviewCapable: null,
    codexCapable: null,
    codexRemoteControlCapable: null,
    manualStepSessionCapable: null,
    chatCodexCapable: null,
    selfUpdateCapable: null,
    previewCapable: null,
    rebootCapable: null,
    reboot: null,
    previewRepositories: null,
    preview: null,
    maxSessions: 12,
    liveSessions: 0,
    metrics: null,
    launchHold: null,
    checkout: null,
    ...overrides,
  };
}

function makeSession(overrides: Partial<DispatchSessionView> = {}): DispatchSessionView {
  return {
    host: "subpc",
    tmuxSessionName: "issue-deck-issue-1830",
    repositoryFullName: "guchi-apps/issue-deck",
    issueNumber: 1830,
    issueTitle: null,
    issueId: null,
    state: "GONE",
    exitStatus: null,
    firstSeenAt: "2026-08-17T00:00:00Z",
    lastReportedAt: "2026-08-17T00:30:00Z",
    activity: "WAITING_INPUT",
    activityAt: "2026-08-17T00:10:00Z",
    remoteControlUrl: null,
    previewUrl: null,
    answerInApp: false,
    reapAt: null,
    reapReason: null,
    codexThreadKnown: null,
    step: null,
    stepAt: null,
    stepSeenAt: null,
    interruptedReason: null,
    interruptedAt: null,
    waitingTool: null,
    waitingTarget: null,
    models: [],
    ...overrides,
  };
}

function makeIssue(overrides: Partial<Issue> = {}): Issue {
  return {
    id: "1",
    number: 1830,
    title: "Claude Codeのセッション自動クローズ後の復旧機能を追加",
    body: "",
    state: "open",
    stateReason: null,
    repositoryFullName: "guchi-apps/issue-deck",
    repositoryPrivate: false,
    repositoryArchived: false,
    author: { login: "guchi", avatarUrl: "" },
    assignee: null,
    labels: [],
    milestone: null,
    commentCount: 0,
    createdAt: "2026-08-17T00:00:00Z",
    updatedAt: "2026-08-17T00:00:00Z",
    closedAt: null,
    checkUserLabeledAt: null,
    qaAnswerPendingAt: null,
    lastCommentAt: null,
    projectStatus: null,
    htmlUrl: "https://github.com/guchi-apps/issue-deck/issues/1830",
    favorite: false,
    hasUnreadComments: false,
    ...overrides,
  } as Issue;
}

function label(name: string): IssueLabel {
  return { name, color: "#000000", description: null } as IssueLabel;
}

function makeDispatch(overrides: Partial<DispatchStateHandle> = {}): DispatchStateHandle {
  return {
    hosts: [makeHost()],
    jobs: [] as DispatchJobView[],
    sessions: [],
    concurrency: 2,
    error: null,
    setError: vi.fn(),
    isSubmitting: false,
    enqueue,
    startManualStepSession,
    sendSessionControl: vi.fn(),
    cancel: vi.fn(),
    ...overrides,
  } as DispatchStateHandle;
}

function renderButton({
  issue = makeIssue(),
  session = makeSession(),
  dispatch = makeDispatch(),
  actionsRun = null,
}: {
  issue?: Issue;
  session?: DispatchSessionView;
  dispatch?: DispatchStateHandle;
  actionsRun?: { status: string } | null;
} = {}) {
  return render(
    <SessionRecoveryButton
      issue={issue}
      session={session}
      dispatch={dispatch}
      actionsRun={actionsRun}
      onIssueUpdated={vi.fn()}
    />,
  );
}

function recoveryButton() {
  return screen.queryByRole("button", { name: "セッションを復旧" });
}

/** 「別のエージェント・モデルで復旧」メニューのトリガー */
function modelMenuTrigger() {
  return screen.queryByRole("button", { name: "別のエージェント・モデルで復旧" });
}

/** Radixのメニューがjsdomに無いAPIを呼ぶので埋めておく（`pull-request-actions-menu.test.tsx`と同じ） */
function stubPointerApis() {
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.setPointerCapture ??= () => {};
  Element.prototype.releasePointerCapture ??= () => {};
  Element.prototype.scrollIntoView ??= () => {};
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

/** 「…」を開く（Radixのメニューはpointerdownで開く） */
function openModelMenu() {
  fireEvent.pointerDown(modelMenuTrigger()!, {
    button: 0,
    ctrlKey: false,
    pointerType: "mouse",
  });
}

/**
 * #1830。回答が遅れているうちに畳まれたセッションを、終了した行のその場で呼び戻せるようにする。
 * 積むのは起動ジョブ（`LAUNCH`）そのもので、会話を引き継ぐかどうかを決めるのはサブPCの
 * ランチャー（`--continue`・#1541）。
 */
describe("SessionRecoveryButton", () => {
  beforeEach(() => {
    stubPointerApis();
    enqueue.mockResolvedValue(true);
    updateIssue.mockResolvedValue(makeIssue({ labels: [label("11.local")] }));
  });

  afterEach(() => {
    cleanup();
    enqueue.mockReset();
    updateIssue.mockReset();
  });

  it("動いているセッションには出さない（復旧する相手がいない）", () => {
    const { container } = renderButton({ session: makeSession({ state: "ALIVE" }) });
    expect(container.firstChild).toBeNull();
  });

  it("終了したセッションに出し、押すと同じホストへ起動ジョブを積む", async () => {
    renderButton();
    expect(recoveryButton()).not.toBeNull();
    fireEvent.click(recoveryButton()!);
    await waitFor(() => {
      expect(enqueue).toHaveBeenCalledWith({
        repositoryFullName: "guchi-apps/issue-deck",
        issueNumber: 1830,
        hostName: "subpc",
        agent: "claude",
      });
    });
  });

  it("Codexで実施したセッションは復旧時もCodex CLIを指定する", async () => {
    renderButton({ session: makeSession({ codexThreadKnown: false }) });
    fireEvent.click(recoveryButton()!);
    await waitFor(() => {
      expect(enqueue).toHaveBeenCalledWith({
        repositoryFullName: "guchi-apps/issue-deck",
        issueNumber: 1830,
        hostName: "subpc",
        agent: "codex",
      });
    });
  });

  // 付け直さないと、無人実行（claude-issue-dispatch.yml）と二重に動く余地が残る
  it("積めたら11.localを付け直す", async () => {
    renderButton();
    fireEvent.click(recoveryButton()!);
    await waitFor(() => {
      expect(updateIssue).toHaveBeenCalledWith({
        repositoryFullName: "guchi-apps/issue-deck",
        number: 1830,
        labels: ["11.local"],
      });
    });
  });

  it("積めなければラベルは付けない（拒否されたのにラベルだけ残さない）", async () => {
    enqueue.mockResolvedValue(false);
    renderButton();
    fireEvent.click(recoveryButton()!);
    await waitFor(() => expect(enqueue).toHaveBeenCalled());
    expect(updateIssue).not.toHaveBeenCalled();
  });

  it("押すと何が起きるかを常に添える", () => {
    renderButton();
    expect(screen.getByText(/前回の会話の続きから再開します/)).not.toBeNull();
  });

  // #1332の「停止」と同じ立場。導線ごと消すと、なぜ復旧できないのかが画面から分からない
  it("DeskMiniが申告していなければ、ボタンは残して理由を出す", () => {
    renderButton({ dispatch: makeDispatch({ hosts: [] }) });
    expect(recoveryButton()).not.toBeNull();
    expect(recoveryButton()!.hasAttribute("disabled")).toBe(true);
    expect(screen.getByText(/申告がまだ届いていません/)).not.toBeNull();
  });

  it("同じIssueで既にセッションが動いていれば押せない", () => {
    const alive = makeSession({ state: "ALIVE", tmuxSessionName: "issue-deck-issue-1830" });
    renderButton({ dispatch: makeDispatch({ sessions: [alive] }) });
    expect(recoveryButton()!.hasAttribute("disabled")).toBe(true);
  });

  // #2032。ローカルで着手したIssueは`11.local`を外して無人実行へ引き継ぐため、「終了した
  // セッションの行」と「Actionsの実行中」は日常的に重なる（セッションの記録は24時間残る）
  it("GitHub Actionsの実行中は押せず、理由を出す（#2032）", () => {
    renderButton({ actionsRun: { status: "in_progress" } });
    expect(recoveryButton()).not.toBeNull();
    expect(recoveryButton()!.hasAttribute("disabled")).toBe(true);
    expect(screen.getByText(/GitHub Actionsの実行が進行中です/)).not.toBeNull();
  });

  it("GitHub Actionsの実行が終わっていれば押せる（#2032）", () => {
    renderButton({ actionsRun: { status: "completed" } });
    expect(recoveryButton()!.hasAttribute("disabled")).toBe(false);
  });

  it("closedなIssueには出さない", () => {
    const { container } = renderButton({ issue: makeIssue({ state: "closed" }) });
    expect(container.firstChild).toBeNull();
  });

  describe("手作業Issue（71.manual-step・#4231）", () => {
    const manualIssue = () => makeIssue({ labels: [label("71.manual-step")] });
    const manualHost = () => makeHost({ manualStepSessionCapable: true, manualStepApprovalCapable: true });

    it("復旧すると手作業セッションのジョブを積む（起動ジョブは積まず、11.localも付けない）", async () => {
      renderButton({
        issue: manualIssue(),
        dispatch: makeDispatch({ hosts: [manualHost()] }),
      });
      fireEvent.click(recoveryButton()!);
      await waitFor(() => {
        expect(startManualStepSession).toHaveBeenCalledWith({
          repositoryFullName: "guchi-apps/issue-deck",
          issueNumber: 1830,
          hostName: "subpc",
          agent: "claude",
        });
      });
      expect(enqueue).not.toHaveBeenCalled();
      expect(updateIssue).not.toHaveBeenCalled();
    });

    it("手作業セッションに対応していないホストでは押せず、理由を出す", () => {
      renderButton({ issue: manualIssue() });
      expect(recoveryButton()!.hasAttribute("disabled")).toBe(true);
      expect(screen.getByText(/手作業セッションに対応していません/)).not.toBeNull();
    });
  });

  /**
   * 別のエージェント・モデルで復旧するメニュー（#3408）。「Claudeで実施していたが、
   * 別のモデル・別のエージェント（Codex＝ChatGPT）で実装したい」という要望に応える。
   */
  describe("別のエージェント・モデルで復旧するメニュー（#3408）", () => {
    it("Codex非対応ホストでは、Claudeのモデルだけを選べる", async () => {
      renderButton();
      openModelMenu();
      expect(await screen.findByRole("menuitem", { name: /Sonnet 5/ })).not.toBeNull();
      expect(screen.queryByText("Codex（ChatGPT）")).toBeNull();

      fireEvent.click(screen.getByRole("menuitem", { name: /Fable 5\.2/ }));
      await waitFor(() => {
        expect(enqueue).toHaveBeenCalledWith({
          repositoryFullName: "guchi-apps/issue-deck",
          issueNumber: 1830,
          hostName: "subpc",
          agent: "claude",
          model: "fable",
        });
      });
    });

    it("公開リポジトリではDeepSeekを選べ、そのモデルで起動する（#6311）", async () => {
      renderButton();
      openModelMenu();
      expect(await screen.findByText("DeepSeek（新しい会話で始まります）")).not.toBeNull();
      expect(screen.getByRole("menuitem", { name: /DeepSeek Flash/ })).not.toBeNull();

      fireEvent.click(screen.getByRole("menuitem", { name: /DeepSeek V4 Pro/ }));
      await waitFor(() => {
        expect(enqueue).toHaveBeenCalledWith({
          repositoryFullName: "guchi-apps/issue-deck",
          issueNumber: 1830,
          hostName: "subpc",
          agent: "claude",
          model: "deepseek-v4-pro",
        });
      });
    });

    it("非公開リポジトリではDeepSeekを出さない", async () => {
      renderButton({ issue: makeIssue({ repositoryPrivate: true }) });
      openModelMenu();
      expect(await screen.findByRole("menuitem", { name: /Sonnet 5/ })).not.toBeNull();
      expect(screen.queryByRole("menuitem", { name: /DeepSeek/ })).toBeNull();
    });

    it("Codex対応ホストでは、Codexのモデルも選べる", async () => {
      renderButton({ dispatch: makeDispatch({ hosts: [makeHost({ codexCapable: true })] }) });
      openModelMenu();
      const codexItem = await screen.findByRole("menuitem", { name: /Terra/ });
      fireEvent.click(codexItem);
      await waitFor(() => {
        expect(enqueue).toHaveBeenCalledWith(
          expect.objectContaining({ agent: "codex" }),
        );
      });
    });
  });
});
