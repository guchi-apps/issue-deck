// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CheckFlowOverlay } from "@/components/dashboard/check-flow/check-flow-overlay";
import { FlowActions } from "@/components/dashboard/check-flow/flow-actions";
import { CHECK_FLOW_START, type CheckFlowKey } from "@/lib/check-flow/queue";

afterEach(cleanup);

function Harness({ liveKeys, onClose }: { liveKeys: CheckFlowKey[]; onClose: () => void }) {
  const [value, setValue] = useState(CHECK_FLOW_START);
  return (
    <CheckFlowOverlay
      value={value}
      liveKeys={liveKeys}
      ready
      onShow={setValue}
      onClose={onClose}
      renderItem={(key) => (
        <div>
          <p>項目 {key}</p>
          <FlowActions>
            <button type="button">主操作 {key}</button>
          </FlowActions>
        </div>
      )}
    />
  );
}

describe("確認待ちの全画面（#6677）", () => {
  it("位置を示し、主操作を下端へ出し、「あとで」で次へ進む", () => {
    render(<Harness liveKeys={["issue:1", "issue:2"]} onClose={vi.fn()} />);
    expect(screen.getByTestId("check-flow-position").textContent).toBe("1 / 2");
    expect(screen.getByTestId("check-flow-actions").textContent).toBe("主操作 issue:1");

    fireEvent.click(screen.getByRole("button", { name: "あとで" }));
    expect(screen.getByText("項目 issue:2")).toBeTruthy();
  });

  it("片付いた項目では「次へ」を出し、残りが無ければ終える", () => {
    const onClose = vi.fn();
    const view = render(<Harness liveKeys={["issue:1", "issue:2"]} onClose={onClose} />);
    view.rerender(<Harness liveKeys={["issue:2"]} onClose={onClose} />);
    fireEvent.click(screen.getByRole("button", { name: "次へ" }));
    expect(screen.getByText("項目 issue:2")).toBeTruthy();

    view.rerender(<Harness liveKeys={[]} onClose={onClose} />);
    fireEvent.click(screen.getByRole("button", { name: "確認を終える" }));
    expect(onClose).toHaveBeenCalled();
  });
});
