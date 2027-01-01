// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CheckFlowOverlay } from "@/components/dashboard/check-flow/check-flow-overlay";
import { FlowActions } from "@/components/dashboard/check-flow/flow-actions";
import type { CheckFlowKey } from "@/lib/check-flow/queue";

afterEach(cleanup);

function Harness({ liveKeys, onClose }: { liveKeys: CheckFlowKey[]; onClose: () => void }) {
  return (
    <CheckFlowOverlay
      value="issue:1"
      liveKeys={liveKeys}
      ready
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

describe("確認待ちのモーダル（#6677・#6789）", () => {
  it("指定した1件だけを出し、主操作を下端へ出す。順送りの操作は無い", () => {
    render(<Harness liveKeys={["issue:1", "issue:2"]} onClose={vi.fn()} />);
    expect(screen.getByRole("dialog").textContent).toContain("項目 issue:1");
    expect(screen.getByTestId("check-flow-actions").textContent).toBe("主操作 issue:1");
    expect(screen.queryByRole("button", { name: "あとで" })).toBeNull();
    expect(screen.queryByRole("button", { name: "次へ" })).toBeNull();
  });

  it("片付いたら下端の「閉じる」で下の画面へ戻る。暗幕でも閉じる", () => {
    const onClose = vi.fn();
    const view = render(<Harness liveKeys={["issue:1"]} onClose={onClose} />);
    view.rerender(<Harness liveKeys={[]} onClose={onClose} />);
    const closes = screen.getAllByRole("button", { name: "閉じる" });
    expect(closes).toHaveLength(2);
    fireEvent.click(closes[1]);
    fireEvent.click(document.querySelector("[data-check-flow-backdrop]")!);
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});
