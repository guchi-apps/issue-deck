// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { useHistoryNavigation } from "@/hooks/use-history-navigation";
import { useUrlTab } from "@/hooks/use-url-tab";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ back: vi.fn() }),
  usePathname: () => window.location.pathname,
  useSearchParams: () => new URLSearchParams(window.location.search),
}));

const TABS = ["overview", "findings"] as const;

describe("useUrlTab（#6485）", () => {
  beforeEach(() => window.history.replaceState(null, "", "/dashboard?pr=a"));

  it("URLのタブで開き、切り替えをURLへ書く（既定値は残さない）", () => {
    window.history.replaceState(null, "", "/dashboard?pr=a&prtab=findings");
    const { result } = renderHook(() => useUrlTab("prtab", TABS, "overview"));
    expect(result.current[0]).toBe("findings");

    act(() => result.current[1]("overview"));
    expect(result.current[0]).toBe("overview");
    expect(window.location.search).toBe("?pr=a");

    act(() => result.current[1]("findings"));
    expect(window.location.search).toBe("?pr=a&prtab=findings");
  });

  it("知らない値は既定値にする", () => {
    window.history.replaceState(null, "", "/dashboard?prtab=unknown");
    const { result } = renderHook(() => useUrlTab("prtab", TABS, "overview"));
    expect(result.current[0]).toBe("overview");
  });

  it("別のPRを開くと前のPRのタブを落とし、同じPRなら残す", () => {
    window.history.replaceState(null, "", "/dashboard?pr=a&prtab=findings");
    const { result, rerender } = renderHook(() => useHistoryNavigation());

    act(() => result.current.navigateParams((params) => params.set("q", "x"), { history: "replace" }));
    expect(window.location.search).toBe("?pr=a&prtab=findings&q=x");

    rerender();
    act(() => result.current.navigateParams((params) => params.set("pr", "b"), { history: "replace" }));
    expect(window.location.search).toBe("?pr=b&q=x");
  });
});
