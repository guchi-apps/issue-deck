// @vitest-environment jsdom
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { MobileSettingsButton, MobileSettingsContext } from "./mobile-settings-button";

describe("モバイルの設定ボタン", () => {
  it("ヘッダーから共通の設定操作を呼び出す", () => {
    const openSettings = vi.fn();
    render(
      <MobileSettingsContext.Provider value={openSettings}>
        <MobileSettingsButton />
      </MobileSettingsContext.Provider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "設定" }));
    expect(openSettings).toHaveBeenCalledOnce();
  });
});
