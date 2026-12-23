// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CheckUserBadge } from "@/components/dashboard/check-user-badge";
import { focusCheckUserTarget } from "@/lib/check-user-focus";
import { resolveCheckUserGuidance } from "@/lib/github/check-user-guidance";

vi.mock("@/lib/check-user-focus", () => ({ focusCheckUserTarget: vi.fn() }));

const labels = ["00.check-user", "01.check-plan"].map((name) => ({
  name,
  color: "d73a4a",
  description: null,
}));

describe("CheckUserBadge（#6021）", () => {
  afterEach(cleanup);

  it("押すと操作する場所へ移動する", () => {
    render(
      <CheckUserBadge
        labels={labels}
        guidance={resolveCheckUserGuidance({
          reason: "plan",
          placement: "status",
          planDecisionPending: true,
        })}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "確認待ち（計画の承認）" }));
    expect(focusCheckUserTarget).toHaveBeenCalledWith("plan");
  });

  it("行き先が分からないときは表示だけにする", () => {
    render(<CheckUserBadge labels={labels} />);
    expect(screen.getByText("確認待ち（計画の承認）")).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  });
});
