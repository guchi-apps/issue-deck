// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it } from "vitest";

import { ScreenMemoryProvider, useRememberedScroll, useRememberedState } from "@/components/dashboard/screen-memory";

afterEach(cleanup);

function Screen() {
  const [element, setElement] = useState<HTMLDivElement | null>(null);
  const [count, setCount] = useRememberedState("count", 0);
  useRememberedScroll(element, "scroll");
  return (
    <div ref={setElement} data-testid="scroller">
      <button type="button" onClick={() => setCount(count + 1)}>
        {count}
      </button>
    </div>
  );
}

function Host({ shown }: { shown: boolean }) {
  return <ScreenMemoryProvider>{shown ? <Screen /> : <p>詳細</p>}</ScreenMemoryProvider>;
}

describe("ScreenMemoryProvider", () => {
  it("画面を離れて戻ると、状態とスクロール位置が元に戻る", () => {
    const view = render(<Host shown />);
    fireEvent.click(view.getByRole("button"));
    const scroller = view.getByTestId("scroller");
    act(() => {
      scroller.scrollTop = 240;
      fireEvent.scroll(scroller);
    });
    view.rerender(<Host shown={false} />);
    view.rerender(<Host shown />);
    expect(view.getByRole("button").textContent).toBe("1");
    expect(view.getByTestId("scroller").scrollTop).toBe(240);
  });
});
