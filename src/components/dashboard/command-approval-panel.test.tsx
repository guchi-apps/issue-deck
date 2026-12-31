// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CommandApprovalPanel } from "@/components/dashboard/command-approval-panel";
import type { CommandApprovalView } from "@/lib/dispatch/command-approval";

const decideCommandApproval = vi.fn();
const onCheckUserResolved = vi.fn();
const approval: CommandApprovalView = {
  id: "a1",
  repositoryFullName: "example/sample",
  issueNumber: 10,
  hostName: "subpc",
  toolName: "Bash",
  command: "pm2 restart sample\u202e",
  description: "サーバーを再起動する",
  cwd: "/work",
  target: "vps",
  impact: ["サーバー・プロセスを止める／再起動する"],
  status: "WAITING",
  expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  createdAt: new Date().toISOString(),
  previous: null,
  planItems: [],
};
const show = (waitingCount = 1, shown: CommandApprovalView = approval) =>
  render(
    <CommandApprovalPanel
      approval={shown}
      waitingCount={waitingCount}
      dispatch={{ decideCommandApproval }}
      onCheckUserResolved={onCheckUserResolved}
    />,
  );

beforeEach(() => {
  decideCommandApproval.mockReset().mockResolvedValue({ ok: true });
  onCheckUserResolved.mockReset();
});
afterEach(cleanup);

describe("CommandApprovalPanel（#6678）", () => {
  it("コマンドの全文・実行先・影響を出し、見えない文字は読める形にする", () => {
    show();
    expect(screen.getByText("pm2 restart sample⟦U+202E⟧")).toBeTruthy();
    expect(screen.getByText(/SSHの接続先/)).toBeTruthy();
    expect(screen.getByText("サーバー・プロセスを止める／再起動する")).toBeTruthy();
    expect(screen.getByText("サーバーを再起動する")).toBeTruthy();
  });

  it("説明があればコマンドを畳み、無ければ開いて出す（#6760）", () => {
    const { container, unmount } = show();
    expect(container.querySelector("details")?.open).toBe(false);
    unmount();
    expect(show(1, { ...approval, description: null }).container.querySelector("details")?.open).toBe(true);
  });

  it("1回押すだけで許可できる", async () => {
    show();
    fireEvent.click(screen.getByRole("button", { name: "許可して実行" }));
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("許可しました"));
    expect(decideCommandApproval).toHaveBeenCalledExactlyOnceWith({ id: "a1", decision: "approve" });
    expect(onCheckUserResolved).toHaveBeenCalledOnce();
  });

  it("ほかの依頼が残っていれば、確認待ちの表示を外さない", async () => {
    show(2);
    fireEvent.click(screen.getByRole("button", { name: "却下" }));
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("却下しました"));
    expect(onCheckUserResolved).not.toHaveBeenCalled();
  });

  it("失敗したら理由を出し、押し直せる", async () => {
    decideCommandApproval.mockResolvedValue({ ok: false, message: "この依頼にはもう答えが出ています。" });
    show();
    fireEvent.click(screen.getByRole("button", { name: "許可して実行" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("もう答えが出ています"));
    expect(screen.getByRole("button", { name: "許可して実行" })).toHaveProperty("disabled", false);
  });

  it("直前に許可した操作があれば、実行済みと別の依頼であることを出す（#6716）", () => {
    const previous = { toolName: "Bash", command: "systemctl --user status sample", decidedAt: new Date().toISOString(), delivered: true };
    show(1, { ...approval, previous });
    expect(screen.getByText(/許可済みです/).textContent).toContain("実行へ進みました");
    expect(screen.getByText("systemctl --user status sample")).toBeTruthy();
    expect(screen.getByRole("heading").textContent).toContain("次の別の操作");
  });

  it("直前と同じコマンドなら、もう一度の依頼だと分かる（#6716）", () => {
    const previous = { toolName: "Bash", command: approval.command, decidedAt: new Date().toISOString(), delivered: false };
    show(1, { ...approval, previous });
    expect(screen.getByText(/許可済みです/).textContent).toContain("受け取り待ち");
    expect(screen.getByRole("heading").textContent).toContain("同じ操作をもう一度");
  });
});
