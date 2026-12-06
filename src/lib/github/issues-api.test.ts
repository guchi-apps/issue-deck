import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { GithubApiError } from "@/lib/github/github-api-error";
import {
  fetchIssueState,
  fetchIssueStateOrThrow,
  fetchRepositoryComments,
  hasReopenedEvent,
  IssueTransferPartialError,
  transferIssue,
} from "@/lib/github/issues-api";

function jsonResponse(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(),
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

describe("transferIssue", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("移動後の再取得が最初から成功する場合はそのまま結果を返す", async () => {
    const fetchMock = vi
      .fn()
      // 移動元Issueのnode_id取得
      .mockResolvedValueOnce(jsonResponse(200, { node_id: "issue-node" }))
      // 移動先リポジトリのnode_id取得
      .mockResolvedValueOnce(jsonResponse(200, { node_id: "repo-node" }))
      // GraphQL transferIssue
      .mockResolvedValueOnce(
        jsonResponse(200, { data: { transferIssue: { issue: { number: 5 } } } }),
      )
      // 移動後の再取得
      .mockResolvedValueOnce(jsonResponse(200, { id: 999, number: 5 }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await transferIssue("owner", "repo", 1, "new-owner", "new-repo", "token");

    expect(result).toEqual({ id: 999, number: 5 });
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("移動後の再取得が一時的に404になっても、リトライの末に成功すれば結果を返す", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, { node_id: "issue-node" }))
      .mockResolvedValueOnce(jsonResponse(200, { node_id: "repo-node" }))
      .mockResolvedValueOnce(
        jsonResponse(200, { data: { transferIssue: { issue: { number: 5 } } } }),
      )
      // 再取得: 1回目・2回目は404、3回目で成功
      .mockResolvedValueOnce(jsonResponse(404, { message: "Not Found" }))
      .mockResolvedValueOnce(jsonResponse(404, { message: "Not Found" }))
      .mockResolvedValueOnce(jsonResponse(200, { id: 999, number: 5 }));
    vi.stubGlobal("fetch", fetchMock);

    const promise = transferIssue("owner", "repo", 1, "new-owner", "new-repo", "token");
    await vi.runAllTimersAsync();
    const result = await promise;

    expect(result).toEqual({ id: 999, number: 5 });
    expect(fetchMock).toHaveBeenCalledTimes(6);
  });

  it("再取得がリトライ上限まで失敗し続けた場合はIssueTransferPartialErrorを投げる", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, { node_id: "issue-node" }))
      .mockResolvedValueOnce(jsonResponse(200, { node_id: "repo-node" }))
      .mockResolvedValueOnce(
        jsonResponse(200, { data: { transferIssue: { issue: { number: 5 } } } }),
      )
      .mockResolvedValue(jsonResponse(404, { message: "Not Found" }));
    vi.stubGlobal("fetch", fetchMock);

    const promise = transferIssue("owner", "repo", 1, "new-owner", "new-repo", "token");
    const expectation = expect(promise).rejects.toBeInstanceOf(IssueTransferPartialError);
    await vi.runAllTimersAsync();
    await expectation;

    const error = (await promise.catch((e: unknown) => e)) as IssueTransferPartialError;
    expect(error.newNumber).toBe(5);
  });

  const label = (name: string) => ({ id: 1, name, color: "ededed", description: null });

  /** 移動そのものが成功するところまでの応答を積む */
  function transferMock(sourceLabels: string[]) {
    return vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse(200, { node_id: "issue-node", labels: sourceLabels.map(label) }),
      )
      .mockResolvedValueOnce(jsonResponse(200, { node_id: "repo-node" }))
      .mockResolvedValueOnce(
        jsonResponse(200, { data: { transferIssue: { issue: { number: 5 } } } }),
      )
      .mockResolvedValueOnce(jsonResponse(200, { id: 999, number: 5, labels: [] }));
  }

  it("移動先に同名の定義があるラベルだけを付け直して、取り直した結果を返す", async () => {
    const restored = { id: 999, number: 5, labels: [label("Bug")] };
    const fetchMock = transferMock(["bug", "only-source"])
      // 移動先のラベル定義
      .mockResolvedValueOnce(jsonResponse(200, [label("Bug"), label("only-destination")]))
      // ラベル付与
      .mockResolvedValueOnce(jsonResponse(200, [label("Bug")]))
      // 付与後の再取得
      .mockResolvedValueOnce(jsonResponse(200, restored));
    vi.stubGlobal("fetch", fetchMock);

    const result = await transferIssue("owner", "repo", 1, "new-owner", "new-repo", "token");

    expect(result).toEqual(restored);
    const [url, init] = fetchMock.mock.calls[5];
    expect(url).toContain("/repos/new-owner/new-repo/issues/5/labels");
    expect(JSON.parse(init.body)).toEqual({ labels: ["Bug"] });
  });

  it("移動先に同名のラベルが無ければ書き込まない", async () => {
    const fetchMock = transferMock(["only-source"]).mockResolvedValueOnce(
      jsonResponse(200, [label("only-destination")]),
    );
    vi.stubGlobal("fetch", fetchMock);

    const result = await transferIssue("owner", "repo", 1, "new-owner", "new-repo", "token");

    expect(result).toEqual({ id: 999, number: 5, labels: [] });
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  it("ラベルの付与に失敗しても移動結果を返す", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const fetchMock = transferMock(["bug"])
      .mockResolvedValueOnce(jsonResponse(200, [label("bug")]))
      .mockResolvedValueOnce(jsonResponse(403, { message: "Forbidden" }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await transferIssue("owner", "repo", 1, "new-owner", "new-repo", "token");

    expect(result).toEqual({ id: 999, number: 5, labels: [] });
    expect(consoleError).toHaveBeenCalled();
    consoleError.mockRestore();
  });
});

describe("fetchRepositoryComments", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function pageResponse(body: unknown, next?: string) {
    return {
      ok: true,
      status: 200,
      headers: new Headers(next ? { link: `<${next}>; rel="next"` } : {}),
      json: async () => body,
      text: async () => JSON.stringify(body),
    };
  }

  it("`since`・`sort=updated`・`direction=asc`を付けて引く", async () => {
    const fetchMock = vi.fn().mockResolvedValue(pageResponse([]));
    vi.stubGlobal("fetch", fetchMock);

    await fetchRepositoryComments("guchi-apps", "issue-deck", "token", {
      since: new Date("2026-08-01T00:00:00.000Z"),
      maxPages: 3,
    });

    const url = new URL(fetchMock.mock.calls[0][0] as string);
    expect(url.pathname).toBe("/repos/guchi-apps/issue-deck/issues/comments");
    expect(url.searchParams.get("since")).toBe("2026-08-01T00:00:00.000Z");
    // ページングの最中に更新が入っても取りこぼさない向き（`desc`にすると読み飛ばす）
    expect(url.searchParams.get("sort")).toBe("updated");
    expect(url.searchParams.get("direction")).toBe("asc");
    expect(url.searchParams.get("per_page")).toBe("100");
  });

  it("一度も読んでいなければ`since`を付けない（全件から読む）", async () => {
    const fetchMock = vi.fn().mockResolvedValue(pageResponse([]));
    vi.stubGlobal("fetch", fetchMock);

    await fetchRepositoryComments("guchi-apps", "issue-deck", "token", {
      since: null,
      maxPages: 3,
    });

    expect(new URL(fetchMock.mock.calls[0][0] as string).searchParams.has("since")).toBe(false);
  });

  it("ページ数の上限で打ち切り、続きが残っていることを返す", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(pageResponse([{ id: 1 }], "https://api.github.com/next-1"))
      .mockResolvedValueOnce(pageResponse([{ id: 2 }], "https://api.github.com/next-2"))
      .mockResolvedValueOnce(pageResponse([{ id: 3 }], "https://api.github.com/next-3"));
    vi.stubGlobal("fetch", fetchMock);

    const result = await fetchRepositoryComments("guchi-apps", "issue-deck", "token", {
      since: null,
      maxPages: 2,
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result.comments.map((comment) => comment.id)).toEqual([1, 2]);
    expect(result.hasMore).toBe(true);
  });
});

describe("hasReopenedEvent", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function eventsResponse(events: { event: string }[]) {
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => events,
      text: async () => JSON.stringify(events),
    };
  }

  it("reopenイベントがあればtrue", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(eventsResponse([{ event: "closed" }, { event: "reopened" }])),
    );

    await expect(hasReopenedEvent("guchi-apps", "issue-deck", 1, "token")).resolves.toBe(true);
  });

  it("一度もcloseされていなければfalse", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(eventsResponse([{ event: "labeled" }])));

    await expect(hasReopenedEvent("guchi-apps", "issue-deck", 1, "token")).resolves.toBe(false);
  });

  it("取得に失敗したらnull（確かめられないものは閉じない）", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: false,
        status: 404,
        headers: { get: () => null },
        json: async () => ({}),
        text: async () => "not found",
      }),
    );

    await expect(hasReopenedEvent("guchi-apps", "issue-deck", 1, "token")).resolves.toBeNull();
  });
});

describe("fetchIssueState", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("open・closedをそのまま返し、404はnullにする", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(jsonResponse(200, { state: "open" }))
        .mockResolvedValueOnce(jsonResponse(200, { state: "closed" }))
        .mockResolvedValueOnce(jsonResponse(404, { message: "Not Found" })),
    );
    expect(await fetchIssueState("o", "r", 1, "t")).toBe("open");
    expect(await fetchIssueState("o", "r", 1, "t")).toBe("closed");
    expect(await fetchIssueState("o", "r", 1, "t")).toBeNull();
  });

  it("401はnullに畳まずGithubApiErrorを投げる（トークンの延長を呼び出し側に任せる。#3148）", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(401, { message: "Bad credentials" })));
    const error = await fetchIssueState("o", "r", 1, "t").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GithubApiError);
    expect((error as GithubApiError).status).toBe(401);
  });
});

describe("fetchIssueStateOrThrow（#4488）", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("存在しない（404）はnull、open・closedはそのまま返す", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(jsonResponse(200, { state: "open" }))
        .mockResolvedValueOnce(jsonResponse(404, { message: "Not Found" })),
    );
    expect(await fetchIssueStateOrThrow("o", "r", 1, "t")).toBe("open");
    expect(await fetchIssueStateOrThrow("o", "r", 1, "t")).toBeNull();
  });

  it.each([403, 429, 500, 503])("%dは「存在しない」に畳まずGithubApiErrorを投げる", async (status) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(status, { message: "x" })));
    const error = await fetchIssueStateOrThrow("o", "r", 1, "t").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GithubApiError);
    expect((error as GithubApiError).status).toBe(status);
  });

  it.each([
    ["JSONでない本文", { ok: true, status: 200, json: async () => { throw new SyntaxError("Unexpected token"); } }],
    ["stateが無い", jsonResponse(200, { number: 1 })],
    ["stateが想定外", jsonResponse(200, { state: "locked" })],
    ["本文がnull", jsonResponse(200, null)],
  ])("200でも%sなら「存在しない」に畳まずGithubApiErrorを投げる", async (_label, response) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));
    const error = await fetchIssueStateOrThrow("o", "r", 1, "t").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GithubApiError);
  });
});
