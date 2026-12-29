import { afterEach, describe, expect, it, vi } from "vitest";

const githubFetch = vi.fn();
vi.mock("@/lib/github/request", () => ({ GITHUB_API: "https://api.github.com", githubFetch }));

const { withWriterAssociation } = await import("@/lib/github/author-write-permission");

const permission = (value: string) => ({ ok: true, json: async () => ({ permission: value }) });
const item = (login: string, association?: string) => ({ user: { login }, author_association: association });

afterEach(() => {
  githubFetch.mockReset();
  vi.restoreAllMocks();
});

describe("withWriterAssociation（#6608）", () => {
  it("CONTRIBUTORで返っても、書き込み権限があればCOLLABORATORにする", async () => {
    githubFetch.mockResolvedValue(permission("admin"));
    const result = await withWriterAssociation("example/a", [item("owner", "CONTRIBUTOR")], "t");
    expect(result[0].author_association).toBe("COLLABORATOR");
    expect(githubFetch).toHaveBeenCalledWith("https://api.github.com/repos/example/a/collaborators/owner/permission", "t");
  });

  it("書き込み権限の無い投稿者は、届いた値のままにする", async () => {
    githubFetch.mockResolvedValue(permission("read"));
    const result = await withWriterAssociation("example/b", [item("stranger", "NONE")], "t");
    expect(result[0].author_association).toBe("NONE");
  });

  it("信頼できる値・Bot・値の無いものは権限を引かない", async () => {
    const items = [item("m", "MEMBER"), item("claude[bot]", "NONE"), item("x")];
    expect(await withWriterAssociation("example/c", items, "t")).toBe(items);
    expect(githubFetch).not.toHaveBeenCalled();
  });

  it("同じ投稿者の権限は1回だけ引く", async () => {
    githubFetch.mockResolvedValue(permission("write"));
    await withWriterAssociation("example/d", [item("w", "CONTRIBUTOR"), item("w", "CONTRIBUTOR")], "t");
    await withWriterAssociation("example/d", [item("w", "CONTRIBUTOR")], "t");
    expect(githubFetch).toHaveBeenCalledTimes(1);
  });

  it("確認できなかったときは通さず、次に引き直す", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    githubFetch.mockResolvedValueOnce({ ok: false, status: 502 }).mockResolvedValueOnce(permission("admin"));
    const first = await withWriterAssociation("example/e", [item("owner", "CONTRIBUTOR")], "t");
    expect(first[0].author_association).toBe("CONTRIBUTOR");
    const second = await withWriterAssociation("example/e", [item("owner", "CONTRIBUTOR")], "t");
    expect(second[0].author_association).toBe("COLLABORATOR");
  });
});
