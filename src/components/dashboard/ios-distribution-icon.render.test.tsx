// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  IosDistributingBadge,
  useIosDistributionState,
} from "@/components/dashboard/ios-distribution-icon";

const SHA = "abcdef1234567890";

function stub(runStatus: "in_progress" | "completed", signState: "running" | "unknown" = "running") {
  const body = {
    available: true,
    latestDeliveredBuild: null,
    release: { sha: SHA, merged: true, isMainTip: true, webDeploy: "success", deliveredBuild: null },
    runs: [
      {
        id: 1,
        htmlUrl: "https://github.com/o/r/actions/runs/1",
        headSha: SHA,
        headBranch: "main",
        event: "workflow_dispatch",
        createdAt: "2026-10-03T00:00:00Z",
        updatedAt: "2026-10-03T00:01:00Z",
        status: runStatus,
        conclusion: runStatus === "completed" ? "failure" : null,
        verdict: runStatus === "completed" ? { kind: "failed", failedStage: null } : { kind: "running" },
        stages: [{ key: "sign", label: "署名", state: signState, startedAt: null, completedAt: null }],
        notes: [],
      },
    ],
  };
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => body })));
}

function Probe({ enabled = true }: { enabled?: boolean }) {
  const state = useIosDistributionState("o", "r", 5, enabled);
  return (
    <div>
      {state.running && <IosDistributingBadge judging={state.judging} />}
    </div>
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("iOS配布中バッジ（#3806）", () => {
  it("配布のworkflowが実行中ならバッジを出す", async () => {
    stub("in_progress");
    render(<Probe />);
    expect(await screen.findByText("iOS配布中")).toBeTruthy();
  });

  it("配布するかを判定している間は「iOS判定中」にする（#5980）", async () => {
    stub("in_progress", "unknown");
    render(<Probe />);
    expect(await screen.findByText("iOS判定中")).toBeTruthy();
    expect(screen.queryByText("iOS配布中")).toBeNull();
  });

  it("実行中でなければバッジを出さない（失敗はバッジにしない）", async () => {
    stub("completed");
    render(<Probe />);
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    // 応答が画面へ反映されるまで待ってから、出ていないことを確かめる
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(screen.queryByText("iOS配布中")).toBeNull();
  });

  it("enabledがfalseなら取得しない", () => {
    stub("in_progress");
    render(<Probe enabled={false} />);
    expect(fetch).not.toHaveBeenCalled();
  });
});
