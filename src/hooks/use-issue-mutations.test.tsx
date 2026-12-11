// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { useIssueMutations, type CreateIssueInput } from "@/hooks/use-issue-mutations";
import { NETWORK_FAILURE_MESSAGE } from "@/lib/client-error-message";

const input: CreateIssueInput = {
  repositoryFullName: "guchi-apps/issue-deck",
  title: "件名",
  body: "",
  labels: [],
  assignee: null,
};

describe("useIssueMutations の作成の再送", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("打ち切り信号を渡さない呼び出し元は、待たずに1回だけ送り直す（#6180）", async () => {
    const fetchMock = vi.fn().mockRejectedValue(new TypeError("Load failed"));
    vi.stubGlobal("fetch", fetchMock);
    const { result } = renderHook(() => useIssueMutations());

    await act(async () => {
      await result.current.createIssue(input);
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result.current.error).toBe(NETWORK_FAILURE_MESSAGE);
  });
});
