// @vitest-environment jsdom
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { usePublishFlow } from "@/hooks/use-publish-flow";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("usePublishFlow の切り替え判定（#5774）", () => {
  it("対象外のリポジトリは取得せず、判定済みとして扱う", () => {
    const { result } = renderHook(() => usePublishFlow("guchi-apps/other"));
    expect(result.current.loadState).toBe("ready");
  });

  it("取得前は読み込み中、失敗したら失敗にし、取り直しで判定済みになる", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("{}", { status: 500 }));
    vi.stubGlobal("fetch", fetchMock);
    const { result } = renderHook(() => usePublishFlow("guchi-apps/issue-deck"));
    expect(result.current.loadState).toBe("loading");
    await waitFor(() => expect(result.current.loadState).toBe("failed"));

    fetchMock.mockResolvedValue(new Response(JSON.stringify({ available: true, enabled: false, publication: null })));
    result.current.retry();
    await waitFor(() => expect(result.current.loadState).toBe("ready"));
    expect(result.current.hidesLegacy).toBe(false);
  });
});
