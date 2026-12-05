// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { useAppBadgeIncludeRelease } from "@/hooks/use-app-badge-include-release";

afterEach(() => window.localStorage.clear());

describe("useAppBadgeIncludeRelease（#5961）", () => {
  it("未設定なら数える。切り替えは別の呼び出し元（バッジ側）へすぐ伝わり、端末に残る", () => {
    const settings = renderHook(() => useAppBadgeIncludeRelease());
    const badge = renderHook(() => useAppBadgeIncludeRelease());
    expect(badge.result.current[0]).toBe(true);

    act(() => settings.result.current[1](false));

    expect(badge.result.current[0]).toBe(false);
    expect(renderHook(() => useAppBadgeIncludeRelease()).result.current[0]).toBe(false);
  });
});
