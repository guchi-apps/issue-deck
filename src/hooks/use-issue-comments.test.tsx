// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { useIssueComments } from "@/hooks/use-issue-comments";
import type { Issue, IssueComment } from "@/types/issue";

const issue = {
  id: "i1",
  repositoryFullName: "guchi-apps/issue-deck",
  number: 1,
  qaAnswerPendingAt: null,
} as Issue;

function comment(id: string): IssueComment {
  return { id, body: id } as IssueComment;
}

function ok(comments: IssueComment[] | null) {
  return { ok: true, json: async () => ({ comments }) };
}

/** 保存した写し（`cached=1`）は`saved`を即返し、GitHubからの取得は呼び出し順に手動で返す */
function stubFetch(saved: IssueComment[] | null) {
  const pending: ((value: unknown) => void)[] = [];
  vi.stubGlobal("fetch", (url: string) =>
    url.includes("cached=1")
      ? Promise.resolve(ok(saved))
      : new Promise((resolve) => pending.push(resolve)),
  );
  return pending;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("useIssueComments の保存した写し（#6669）", () => {
  it("GitHubの応答を待たずに写しを出し、届いたら置き換える", async () => {
    const pending = stubFetch([comment("saved")]);
    const { result } = renderHook(() => useIssueComments(issue));

    await waitFor(() => expect(result.current.comments).toEqual([comment("saved")]));
    expect(result.current.isLoading).toBe(false);

    await act(async () => pending[0](ok([comment("fresh")])));
    expect(result.current.comments).toEqual([comment("fresh")]);
  });

  it("写しが無ければ、GitHubの応答まで読み込み中のまま", async () => {
    const pending = stubFetch(null);
    const { result } = renderHook(() => useIssueComments(issue));

    expect(result.current.isLoading).toBe(true);
    await act(async () => pending[0](ok([comment("fresh")])));
    expect(result.current.isLoading).toBe(false);
  });

  it("取り直しに失敗しても写しは残し、古いことを伝える", async () => {
    const pending = stubFetch([comment("saved")]);
    const { result } = renderHook(() => useIssueComments(issue));
    await waitFor(() => expect(result.current.comments).toHaveLength(1));

    await act(async () => pending[0]({ ok: false, status: 502, json: async () => ({}) }));

    expect(result.current.comments).toEqual([comment("saved")]);
    expect(result.current.isStale).toBe(true);
    expect(result.current.error).toBeNull();
  });

  it("取り直しの最中に画面で投稿したら、古い応答で消さず取り直す", async () => {
    const pending = stubFetch([comment("saved")]);
    const { result } = renderHook(() => useIssueComments(issue));
    await waitFor(() => expect(result.current.comments).toHaveLength(1));

    act(() => result.current.setComments((prev) => [...prev, comment("mine")]));
    await act(async () => pending[0](ok([comment("saved")])));
    expect(result.current.comments).toHaveLength(2);

    await act(async () => pending[1](ok([comment("saved"), comment("mine")])));
    expect(result.current.comments).toHaveLength(2);
  });
});
