// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { SecretsSection } from "@/components/dashboard/settings/secrets-section";
import type { DispatchStateHandle } from "@/hooks/use-dispatch-state";

afterEach(cleanup);

const handle = (overrides: Partial<DispatchStateHandle>) =>
  ({ secretInputs: [], isLoaded: true, fetchedAt: 1, isFetching: false, refresh: vi.fn(), ...overrides }) as unknown as DispatchStateHandle;

describe("SecretsSection", () => {
  it("取得できて依頼が無ければ、空の案内を出す", () => {
    render(<SecretsSection dispatch={handle({})} />);
    expect(screen.queryByText("依頼中の秘密値はありません。")).not.toBeNull();
  });

  it("一度も取得できていなければ、空の案内ではなく失敗と再読み込みを出す", () => {
    const refresh = vi.fn();
    render(<SecretsSection dispatch={handle({ fetchedAt: null, refresh })} />);
    expect(screen.queryByText("依頼中の秘密値はありません。")).toBeNull();
    expect(screen.getByRole("alert").textContent).toContain("取得できませんでした");
    fireEvent.click(screen.getByRole("button", { name: "再読み込み" }));
    expect(refresh).toHaveBeenCalled();
  });
});
