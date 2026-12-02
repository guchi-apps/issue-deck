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

  it("工程・状態と、ジョブが無い間はGitHub Actionsを出す", () => {
    render(<DispatchReleaseSection releases={[release]} rows={[]} orphanRows={[]} />);
    expect(screen.getByText("本番リリース 1")).toBeTruthy();
    expect(screen.getByText("進行中")).toBeTruthy();
    expect(screen.getByText("GitHub Actions")).toBeTruthy();
    expect(screen.getByRole("link", { name: "公開PR #5831" })).toBeTruthy();
  });
});
