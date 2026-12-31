// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { NavCount } from "@/components/dashboard/nav-count";

afterEach(cleanup);

describe("NavCount（#6667）", () => {
  it("読み込み中は読み込み中の表示を出す", () => {
    render(<NavCount count="loading" />);
    expect(screen.getByText("件数を読み込み中")).toBeTruthy();
  });

  it("失敗は「—」にして点滅させない", () => {
    const { container } = render(<NavCount count="failed" />);
    expect(screen.getByText("—")).toBeTruthy();
    expect(container.querySelector('[data-slot="count-loading"]')).toBeNull();
  });

  it("0は数字で出し、nullは何も出さない", () => {
    const { container, rerender } = render(<NavCount count={0} />);
    expect(container.textContent).toBe("0");
    rerender(<NavCount count={null} />);
    expect(container.textContent).toBe("");
  });
});
