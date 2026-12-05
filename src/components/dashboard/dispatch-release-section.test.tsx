// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { DispatchReleaseSection } from "@/components/dashboard/dispatch-release-section";
import type { ActiveReleaseView } from "@/lib/dispatch/release-activity-rows";

const release: ActiveReleaseView = {
  id: "pub-1",
  repositoryFullName: "guchi-apps/issue-deck",
  label: "公開 #31",
  source: "publication",
  status: "running",
  statusLabel: "進行中",
  step: "release",
  note: null,
  pullRequestNumber: 5831,
  checks: [],
};

afterEach(cleanup);

describe("DispatchReleaseSection", () => {
  it("進行中が無ければ節ごと出さない", () => {
    const { container } = render(<DispatchReleaseSection releases={[]} rows={[]} orphanRows={[]} />);
    expect(container.innerHTML).toBe("");
  });

  it("ジョブが無い間はGitHub Actionsを出し、工程バーと公開PRリンクは出さない", () => {
    render(<DispatchReleaseSection releases={[release]} rows={[]} orphanRows={[]} />);
    expect(screen.getByText("ホスト以外の本番リリース 1")).toBeTruthy();
    expect(screen.getByText("GitHub Actions・AIなし")).toBeTruthy();
    expect(screen.queryByText("最終確認")).toBeNull();
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("枠の無いホスト宛てのジョブはホスト名つきで残す", () => {
    render(
      <DispatchReleaseSection
        releases={[]}
        rows={[]}
        orphanRows={[
          {
            jobId: "job-1",
            repositoryFullName: "guchi-apps/issue-deck",
            host: "unknown-host",
            queued: true,
            title: "issue-deck PR #42",
            stage: "全体レビュー",
            agent: null,
            model: null,
            assignee: "AIなし",
            since: "2026-12-05T00:00:00.000Z",
            prNumber: 42,
          },
        ]}
      />,
    );
    expect(screen.getByText("全体レビューの起動待ち")).toBeTruthy();
    expect(screen.getByText(/unknown-host/)).toBeTruthy();
  });
});
