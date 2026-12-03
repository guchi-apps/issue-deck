// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MobileReleaseSheet } from "@/components/dashboard/mobile/mobile-release-sheet";
import type { ReleaseStatus } from "@/hooks/use-release-status";
import type { ConnectedRepository } from "@/types/repository";

const preparationState = vi.hoisted(() => ({ prepState: "idle" as string }));
vi.mock("@/hooks/use-release-preparation", () => ({
  useReleasePreparation: () => ({ failure: null, prepState: preparationState.prepState, reload: async () => {} }),
}));

const modeState = vi.hoisted(() => ({ mode: { mode: "legacy", label: "未対応" } as { mode: string; label: string } | null }));
vi.mock("@/hooks/use-release-start-mode", () => ({ useReleaseStartMode: () => modeState.mode }));

type AvailableReleaseStatus = Extract<ReleaseStatus, { available: true }>;

function makeStatus(overrides: Partial<AvailableReleaseStatus> = {}): AvailableReleaseStatus {
  return {
    available: true,
    mainVersion: "1.0.0",
    developVersion: "1.0.0",
    phase: "none",
    workflowRun: null,
    deployWorkflowRun: null,
    bumpPullRequest: null,
    releasePullRequest: null,
    otherPullRequests: [],
    ...overrides,
  };
}

function makeRepository(fullName: string): ConnectedRepository {
  return {
    id: fullName,
    name: fullName.split("/")[1]!,
    fullName,
    private: false,
    archived: false,
    hasClaudeWorkflow: true,
    hasLocalStartScript: true,
    dispatchRunnable: false,
    hidden: false,
    favorite: false,
    excludedFromIssueCreation: false,
    releaseCheckSince: null,
  };
}

const baseProps = {
  open: true,
  onOpenChange: () => {},
  issues: [],
  releaseStatusLoading: false,
  releaseStatusError: null,
  triggerRelease: vi.fn(async () => true),
  isTriggeringRelease: false,
};

describe("MobileReleaseSheet iOSへの反映欄（#3579）", () => {
  beforeEach(() => {
    // 候補の状況と公開方式を読み終えるまで、操作は出ない（#5774）
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        String(url).startsWith("/api/repositories/release/rc?")
          ? new Response(JSON.stringify({ candidate: null, legacy: null, caller: { supported: true }, finalization: null }))
          : String(url).startsWith("/api/repositories/publish-flow")
            ? new Response(JSON.stringify({ available: true, enabled: false, publication: null }))
            : new Response("{}", { status: 404 }),
      ),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    cleanup();
    preparationState.prepState = "idle";
    modeState.mode = { mode: "legacy", label: "未対応" };
  });

  it("準備状態の取得前（unknown）は起動ボタンを無効にし、確認も開けない（#4556）", async () => {
    preparationState.prepState = "unknown";
    const triggerRelease = vi.fn(async () => true);
    render(
      <MobileReleaseSheet
        {...baseProps}
        triggerRelease={triggerRelease}
        repository={makeRepository("guchi-apps/issue-deck")}
        releaseStatus={makeStatus()}
      />,
    );
    const button = await screen.findByRole("button", { name: "準備状態を確認中" });
    expect(button.hasAttribute("disabled")).toBe(true);
    fireEvent.click(button);
    expect(screen.queryByRole("button", { name: "起動する" })).toBeNull();
    expect(triggerRelease).not.toHaveBeenCalled();
  });

  it("開始方式の取得中は確認を開けず、取得後は候補作成の説明になる", async () => {
    modeState.mode = null;
    const props = { ...baseProps, repository: makeRepository("guchi-apps/issue-deck"), releaseStatus: makeStatus() };
    const { rerender } = render(<MobileReleaseSheet {...props} />);
    const button = await screen.findByRole("button", { name: "開始方式を確認中" });
    expect((button as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(button);
    expect(screen.queryByRole("button", { name: "起動する" })).toBeNull();
    modeState.mode = { mode: "candidate", label: "候補" };
    rerender(<MobileReleaseSheet {...props} />);
    fireEvent.click(screen.getByRole("button", { name: "本番公開を開始" }));
    expect(screen.getByText("本番公開を開始しますか？")).toBeTruthy();
    expect(screen.queryByText(/公開承認になります/)).toBeNull();
  });

  it("aide-iosではMacの手順を出し、リリース開始ボタンは出さない", () => {
    render(
      <MobileReleaseSheet
        {...baseProps}
        repository={makeRepository("guchi-apps/aide-ios")}
        releaseStatus={makeStatus({ phase: "release_pending", developVersion: "1.1.0" })}
      />,
    );

    expect(screen.getByText("AIDE-iosを実機へ反映する手順")).not.toBeNull();
    expect(screen.queryByText("本番公開を開始")).toBeNull();
  });

  it("myroomではWeb/iOS本体の2種類の手順を出し、リリース開始ボタンは通常どおり出す", async () => {
    render(
      <MobileReleaseSheet
        {...baseProps}
        repository={makeRepository("guchi-apps/myroom")}
        releaseStatus={makeStatus()}
      />,
    );

    expect(screen.getByText("Webだけ更新（frontend・backendの変更）")).not.toBeNull();
    expect(
      screen.getByText("アプリ本体の入れ直し（ios/・アプリアイコンの変更）"),
    ).not.toBeNull();
    expect(await screen.findByText("本番公開を開始")).not.toBeNull();
  });

  it("iOSアプリを持たないリポジトリでは、どちらの案内も出さない（完了条件）", async () => {
    render(
      <MobileReleaseSheet
        {...baseProps}
        repository={makeRepository("guchi-apps/vps")}
        releaseStatus={makeStatus()}
      />,
    );

    expect(screen.queryByText("AIDE-iosを実機へ反映する手順")).toBeNull();
    expect(screen.queryByText(/Webだけ更新/)).toBeNull();
    expect(await screen.findByText("本番公開を開始")).not.toBeNull();
  });

  it("本番デプロイ失敗中は確認チェックを付けたときだけ手動上書きを渡す", async () => {
    const triggerRelease = vi.fn(async () => true);
    render(
      <MobileReleaseSheet
        {...baseProps}
        triggerRelease={triggerRelease}
        repository={makeRepository("guchi-apps/issue-deck")}
        releaseStatus={makeStatus({
          deployWorkflowRun: {
            status: "completed",
            conclusion: "failure",
            htmlUrl: "https://github.com/guchi-apps/issue-deck/actions/runs/1",
            createdAt: "2026-10-03T00:00:00Z",
          },
        })}
      />,
    );

    fireEvent.click(await screen.findByRole("button", { name: "修正リリース" }));
    const action = screen.getByRole("button", { name: "起動する" });
    expect(action.hasAttribute("disabled")).toBe(true);
    fireEvent.click(screen.getByRole("checkbox"));
    expect(action.hasAttribute("disabled")).toBe(false);
    fireEvent.click(action);
    expect(triggerRelease).toHaveBeenCalledWith(undefined, true);
  });
});

describe("MobileReleaseSheet mainマージ後の進捗カード（#5765）", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("リリースPRが無くても、進行中の全自動の候補のカードを出す", async () => {
    const candidate = {
      id: "c1",
      label: "RC 12",
      phase: "deploying",
      prNumber: 123,
      branch: "release-rc/12",
      frozenPrs: [],
      approvedExtraPrs: [],
      revisions: [],
      status: { status: "deploying", label: "本番反映中", attention: null },
      autoPublish: { active: true, stopCode: null, stopReason: null },
      createdAt: "2026-01-01T00:00:00Z",
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        String(url).startsWith("/api/repositories/release/rc?")
          ? new Response(JSON.stringify({ candidate, legacy: null, caller: { supported: true }, finalization: null }))
          : new Response("{}", { status: 404 }),
      ),
    );
    render(<MobileReleaseSheet {...baseProps} repository={makeRepository("guchi-apps/issue-deck")} releaseStatus={makeStatus()} />);
    expect(await screen.findByTestId("release-auto-publish-card")).toBeTruthy();
    expect(screen.getByText("本番へ反映しています")).toBeTruthy();
  });
});

describe("MobileReleaseSheet 自動公開中は進捗カード1つにする（#5782）", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    modeState.mode = { mode: "legacy", label: "未対応" };
  });

  it("作成中は進捗カードを出し、開始ボタン・黄色い枠・4段の進捗を重ねず、取り消しは残す", async () => {
    modeState.mode = {
      mode: "blocked",
      block: { candidateId: "c1", label: "RC-102", kind: "in_progress" },
    } as never;
    const candidate = {
      id: "c1",
      sequence: 102,
      label: "RC-102",
      phase: "creating",
      prNumber: null,
      branch: "release-rc/102",
      frozenPrs: [],
      approvedExtraPrs: [],
      revisions: [],
      status: { status: "creating", label: "作成中", attention: null },
      autoPublish: { active: true, stopCode: null, stopReason: null },
      createdAt: "2026-01-01T00:00:00Z",
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        String(url).startsWith("/api/repositories/release/rc?")
          ? new Response(JSON.stringify({ candidate, legacy: null, caller: { supported: true }, finalization: null }))
          : new Response("{}", { status: 404 }),
      ),
    );
    render(<MobileReleaseSheet {...baseProps} repository={makeRepository("guchi-apps/issue-deck")} releaseStatus={makeStatus()} />);
    expect(await screen.findByTestId("release-auto-publish-card")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "本番公開を開始" })).toBeNull();
    expect(screen.queryByTestId("release-block-notice")).toBeNull();
    expect(screen.getByRole("button", { name: /取り消/ })).toBeTruthy();
  });
});
