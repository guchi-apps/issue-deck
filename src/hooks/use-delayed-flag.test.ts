// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useDelayedFlag } from "@/hooks/use-delayed-flag";

describe("useDelayedFlag", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  const setup = () => renderHook(({ active }) => useDelayedFlag(active), { initialProps: { active: true } });

  it("1秒続くまでは偽、超えたら真になる", () => {
    const { result } = setup();
    act(() => vi.advanceTimersByTime(999));
    expect(result.current).toBe(false);
    act(() => vi.advanceTimersByTime(1));
    expect(result.current).toBe(true);
  });

  it("1秒以内に終われば一度も真にならない", () => {
    const { result, rerender } = setup();
    act(() => vi.advanceTimersByTime(500));
    rerender({ active: false });
    act(() => vi.advanceTimersByTime(2_000));
    expect(result.current).toBe(false);
  });

  it("終わった後にもう一度始まった場合は、改めて1秒待つ", () => {
    const { result, rerender } = setup();
    act(() => vi.advanceTimersByTime(1_000));
    rerender({ active: false });
    expect(result.current).toBe(false);
    rerender({ active: true });
    expect(result.current).toBe(false);
    act(() => vi.advanceTimersByTime(1_000));
    expect(result.current).toBe(true);
  });
});
