// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SessionDetail } from "@/components/dashboard/session-detail";
import type { DispatchStateHandle } from "@/hooks/use-dispatch-state";
import type { DispatchHostView, DispatchJobView } from "@/lib/dispatch/dispatch-job";
import type { DispatchSessionView } from "@/lib/dispatch/session-state";

const sendSessionControl = vi.fn();

function session(overrides: Partial<DispatchSessionView> = {}): DispatchSessionView {
  return {
    host: "subpc",
    tmuxSessionName: "issue-deck-issue-3991",
    repositoryFullName: "guchi-apps/issue-deck",
    issueNumber: 3991,
    issueTitle: "セッション詳細画面のUIリデザイン",
    issueId: null,
    state: "ALIVE",
    exitStatus: null,
    activity: null,
    activityAt: null,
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
    firstSeenAt: new Date(Date.now() - 3_600_000).toISOString(),
    lastReportedAt: new Date().toISOString(),
    ...overrides,
  };
}

function dispatchHandle(): DispatchStateHandle {
  const host = {
    name: "subpc",
    repositories: ["guchi-apps/issue-deck"],
    contractVersion: 2,
    online: true,
    lastSeenAt: new Date().toISOString(),
    sessionControlCapable: true,
    instructionCapable: true,
  } as DispatchHostView;
  return {
    hosts: [host],
    jobs: [] as DispatchJobView[],
    sessions: [],
    isSubmitting: false,
    sendSessionControl,
  } as unknown as DispatchStateHandle;
}

beforeEach(() => {
  sendSessionControl.mockResolvedValue({ ok: true });
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: async () => ({ events: [] }) }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("SessionDetail（#3991）", () => {
  it("押すとモーダルが開き、日本語の詳細情報と操作が並ぶ", () => {
    render(<SessionDetail session={session({ models: [] })} dispatch={dispatchHandle()} />);
    fireEvent.click(screen.getByRole("button", { name: /詳細/ }));

    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(screen.getByText("セッションの情報")).toBeTruthy();
    expect(screen.getByText("issue-deck-issue-3991")).toBeTruthy();
    expect(screen.getByRole("button", { name: "作業を止める" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "セッションを終了" })).toBeTruthy();
  });

  it("書いた追加指示をそのセッションのホストへ送る", async () => {
    render(<SessionDetail session={session()} dispatch={dispatchHandle()} />);
    fireEvent.click(screen.getByRole("button", { name: /詳細/ }));
    fireEvent.change(screen.getByLabelText("追加指示の本文"), { target: { value: "続けてください" } });
    fireEvent.click(screen.getByRole("button", { name: "指示を送る" }));

    await waitFor(() =>
      expect(sendSessionControl).toHaveBeenCalledWith(
        expect.objectContaining({ kind: "instruction", instruction: "続けてください", hostName: "subpc" }),
      ),
    );
  });

  it("消えたセッションには操作を出さない", () => {
    render(<SessionDetail session={session({ state: "GONE" })} dispatch={dispatchHandle()} />);
    fireEvent.click(screen.getByRole("button", { name: /詳細/ }));

    expect(screen.queryByRole("button", { name: "作業を止める" })).toBeNull();
    expect(screen.queryByRole("button", { name: "セッションを終了" })).toBeNull();
  });

  it("実行詳細から開発環境を開ける", () => {
    render(<SessionDetail session={session({ previewUrl: "https://preview.example.test" })} dispatch={dispatchHandle()} />);
    fireEvent.click(screen.getByRole("button", { name: /詳細/ }));

    expect(screen.getByRole("link", { name: "開発環境を開く" }).getAttribute("href"))
      .toBe("https://preview.example.test");
  });

  it("「ターミナルで開く」は既定でホスト上のコマンドを出し、SSHタブで切り替わりコピーできる（#5574）", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    render(<SessionDetail session={session({ host: "macmini", tmuxSessionName: "aide-issue-888" })} dispatch={dispatchHandle()} />);
    fireEvent.click(screen.getByRole("button", { name: /詳細/ }));

    expect(screen.getByTestId("terminal-command").textContent).toBe("tmux attach -t aide-issue-888");
    fireEvent.click(screen.getByRole("button", { name: "コピー" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("tmux attach -t aide-issue-888"));

    fireEvent.click(screen.getByRole("button", { name: "別の端末から（SSH）" }));
    expect(screen.getByTestId("terminal-command").textContent).toContain("ssh -t macmini");
  });

  it("消えたセッションには「ターミナルで開く」を出さない（#5574）", () => {
    render(<SessionDetail session={session({ state: "GONE" })} dispatch={dispatchHandle()} />);
    fireEvent.click(screen.getByRole("button", { name: /詳細/ }));

    expect(screen.queryByText("ターミナルで開く")).toBeNull();
  });

  it("作業ログのステップコードを日本語で出す（#4124）", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          events: [
            { id: "1", occurredAt: new Date().toISOString(), kind: "step", title: "作業: EXPLORING", body: null },
            { id: "2", occurredAt: new Date().toISOString(), kind: "step", title: "作業: RUNNING", body: null },
          ],
        }),
      }),
    );
    render(<SessionDetail session={session({ id: "session-1" })} dispatch={dispatchHandle()} />);
    fireEvent.click(screen.getByRole("button", { name: /詳細/ }));

    const dialog = await screen.findByRole("dialog");
    await waitFor(() => expect(dialog.textContent).toContain("調査中— ファイル・コード・履歴を読んで調べています"));
    expect(dialog.textContent).toContain("コマンド実行中");
    expect(dialog.textContent).not.toMatch(/EXPLORING|RUNNING/);
  });
});

describe("SessionDetailの実行環境とAgent Pit（#6845）", () => {
  function openDetail(overrides: Parameters<typeof session>[0]) {
    render(<SessionDetail session={session(overrides)} dispatch={dispatchHandle()} />);
    fireEvent.click(screen.getByRole("button", { name: /詳細/ }));
  }

  it("端末・エージェント・モデル・エフォートを出し、Agent Pitと「アプリで答える」を並べる", () => {
    openDetail({ models: ["claude-opus-5"], effort: "medium" });

    const environment = screen.getByRole("list", { name: "実行環境" }).textContent;
    expect(environment).toContain("Claude Code");
    expect(environment).toContain("Opus");
    expect(environment).toContain("エフォート medium");
    const link = screen.getByRole("link", { name: "Agent Pitで開く" });
    expect(link.getAttribute("href")).toMatch(/^agentpit:\/\/session\?name=.+&host=subpc$/);
    expect(screen.getByRole("button", { name: "アプリで答える" })).toBeTruthy();
  });

  it("Geminiには「アプリで答える」を出さず、分からないエフォートは出さない", () => {
    openDetail({ agent: "gemini" });

    expect(screen.queryByRole("button", { name: "アプリで答える" })).toBeNull();
    expect(screen.getByRole("link", { name: "Agent Pitで開く" })).toBeTruthy();
    expect(screen.getByRole("list", { name: "実行環境" }).textContent).not.toContain("エフォート");
  });

  it("実モデル未確定でも起動時の指定モデルがあれば環境欄に出す（#6864）", () => {
    openDetail({ agent: "gemini", models: [], requestedModel: "gemini-helium-medium" });

    const environment = screen.getByRole("list", { name: "実行環境" }).textContent;
    expect(environment).toContain("Gemini");
    expect(environment).toContain("Gemini Helium（指定）");
  });

  it("生きていないセッションにはAgent Pitを出さない", () => {
    openDetail({ state: "GONE" });

    expect(screen.queryByRole("link", { name: "Agent Pitで開く" })).toBeNull();
  });
});
