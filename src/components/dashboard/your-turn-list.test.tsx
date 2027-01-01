// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { YourTurnPinnedRows } from "@/components/dashboard/your-turn-list";
import type { PullRequestSummary } from "@/types/pull-request";

afterEach(cleanup);

const pullRequest = {
  id: "owner/app#10",
  repositoryFullName: "owner/app",
  number: 10,
  title: "サンプル",
  kind: "issue",
  ciState: "success",
  mergeable: true,
  linkedIssueNumber: 1,
  updatedAt: "2026-01-01T00:00:00Z",
} as PullRequestSummary;

describe("承認待ちの公開・PRの行（#6789）", () => {
  it("行を押すと詳細、主ボタンは処理を開く", () => {
    const onSelectPullRequest = vi.fn();
    const onOpenPullRequest = vi.fn();
    const onOpenPublish = vi.fn();
    render(
      <YourTurnPinnedRows
        publishEntries={[{ repositoryFullName: "owner/web", target: "screen" }]}
        pullRequests={[pullRequest]}
        selectedPullRequestId={null}
        onOpenPublish={onOpenPublish}
        onSelectPullRequest={onSelectPullRequest}
        onOpenPullRequest={onOpenPullRequest}
      />,
    );

    expect(screen.getByText("Issue #1 に対応")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "#10 サンプル" }));
    fireEvent.click(screen.getByRole("button", { name: "PRを確認" }));
    fireEvent.click(screen.getByRole("button", { name: "公開画面を開く" }));

    expect(onSelectPullRequest).toHaveBeenCalledTimes(1);
    expect(onOpenPullRequest).toHaveBeenCalledTimes(1);
    expect(onOpenPublish).toHaveBeenCalledWith({ repositoryFullName: "owner/web", target: "screen" });
  });
});
