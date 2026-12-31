// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CommandApprovalPanel } from "@/components/dashboard/command-approval-panel";
import { CommandPlanBands } from "@/components/dashboard/command-plan-band";
import type { CommandApprovalView, CommandPlanItemView } from "@/lib/dispatch/command-approval";

const decideCommandApproval = vi.fn();
const item = (overrides: Partial<CommandPlanItemView>): CommandPlanItemView => ({
  id: "i1", title: "サービスを起動する", condition: null, undo: null, command: "systemctl start sample",
  target: "local", impact: ["起動し直します"], maxUses: 1, uses: 0, lastUsedAt: null, ...overrides,
});
const items = [
  item({}),
  item({ id: "i2", title: "古いフォルダを消す", condition: "容量が足りない場合だけ", maxUses: 2, impact: ["削除を含みます"] }),
];
const approval: CommandApprovalView = {
  id: "p1", repositoryFullName: "example/sample", issueNumber: 10, hostName: "subpc", toolName: "CommandPlan",
  command: "サンプルを常駐させる", description: null, cwd: "/work", target: "local", impact: [], status: "WAITING",
  expiresAt: new Date(Date.now() + 3_600_000).toISOString(), createdAt: new Date().toISOString(), previous: null,
  planItems: items,
};

beforeEach(() => decideCommandApproval.mockReset().mockResolvedValue({ ok: true }));
afterEach(cleanup);

describe("操作の一覧の承認（#6760）", () => {
  const show = () => render(<CommandApprovalPanel approval={approval} waitingCount={1} dispatch={{ decideCommandApproval }} />);

  it("文章・条件・影響を出し、コマンドは畳む", () => {
    const { container } = show();
    expect(screen.getByText("サンプルを常駐させる")).toBeTruthy();
    expect(screen.getByText("容量が足りない場合だけ・最大2回")).toBeTruthy();
    expect(screen.getByText("影響: 削除を含みます")).toBeTruthy();
    expect([...container.querySelectorAll("details")].map((element) => element.open)).toEqual([false, false]);
  });

  it("チェックを外した操作は送らない", async () => {
    show();
    fireEvent.click(screen.getByRole("checkbox", { name: "古いフォルダを消す" }));
    fireEvent.click(screen.getByRole("button", { name: "1件を承認して進める" }));
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("1件を承認しました"));
    expect(decideCommandApproval).toHaveBeenCalledExactlyOnceWith({ id: "p1", decision: "approve", itemIds: ["i1"] });
  });

  it("すべて外すと承認を押せない", () => {
    show();
    for (const checkbox of screen.getAllByRole("checkbox")) fireEvent.click(checkbox);
    expect(screen.getByRole("button", { name: "0件を承認して進める" })).toHaveProperty("disabled", true);
  });
});

describe("承認後の帯（#6760）", () => {
  const show = (planItems: CommandPlanItemView[]) =>
    render(
      <CommandPlanBands
        repositoryFullName="example/sample"
        issueNumber={10}
        dispatch={{
          decideCommandApproval,
          commandPlans: [
            { id: "p1", repositoryFullName: "example/sample", issueNumber: 10, items: planItems,
              validUntil: new Date(Date.now() + 3_600_000).toISOString() },
          ],
        }}
      />,
    );

  it("進み具合を出し、残りを取り消せる", async () => {
    show([item({ uses: 1, lastUsedAt: new Date().toISOString() }), items[1]]);
    expect(screen.getByText(/承認済みの操作 1 \/ 2 件/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "残りを取り消す" }));
    await waitFor(() => expect(decideCommandApproval).toHaveBeenCalledWith({ id: "p1", decision: "revoke" }));
  });

  it("使い切っていれば取り消しは出さない", () => {
    show([item({ uses: 1 })]);
    expect(screen.queryByRole("button", { name: "残りを取り消す" })).toBeNull();
  });
});
