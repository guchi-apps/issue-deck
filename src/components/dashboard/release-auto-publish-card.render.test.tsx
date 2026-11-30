// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { ReleaseAutoPublishCard } from "@/components/dashboard/release-auto-publish-card";
import type { RcFinalizationOverview } from "@/lib/release-finalize-run";
import type { RcCandidateView } from "@/lib/release-rc-run";

afterEach(cleanup);

const candidate = {
  id: "c1",
  label: "RC-68",
  phase: "preparing",
  autoPublish: { active: true, stopCode: null, stopReason: null },
  revisions: [],
  createdAt: new Date().toISOString(),
} as unknown as RcCandidateView;

function renderCard(finalization: RcFinalizationOverview | null) {
  render(<ReleaseAutoPublishCard candidate={candidate} repositoryFullName="o/r" verification={null} finalization={finalization} onChanged={() => {}} />);
}

describe("ReleaseAutoPublishCard の内訳（#5759）", () => {
  it("記録の取得中は、回転する印と読み込み中の表示を出す", () => {
    renderCard(null);
    expect(screen.getByTestId("auto-publish-spinner")).toBeTruthy();
    expect(screen.getByRole("status").textContent).toContain("状況を取得しています");
  });

  it("公開準備の記録があれば、工程の内訳を出す", () => {
    renderCard({
      current: { status: "requested", createdAt: new Date().toISOString(), runUrl: null },
      checks: null,
    } as unknown as RcFinalizationOverview);
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByText("版の確定")).toBeTruthy();
    expect(screen.getAllByText("版の確定後に実行")).toHaveLength(3);
  });
});
