import { describe, expect, it, vi } from "vitest";

import { isRepositoryStream, readRepositoryStream, repositoryStreamResponse } from "@/lib/repository-stream";

type Chunk = { name: string };
type Done = { total: number };

describe("repositoryStreamResponse（#6700）", () => {
  it("送った順にリポジトリを受け取り、最後の行を返す", async () => {
    const res = repositoryStreamResponse<Chunk, Done>(async (send) => {
      send({ name: "a" });
      send({ name: "b" });
      return { total: 2 };
    });
    expect(isRepositoryStream(res)).toBe(true);

    const names: string[] = [];
    const done = await readRepositoryStream<Chunk, Done>(res, (chunk) => names.push(chunk.name));

    expect(names).toEqual(["a", "b"]);
    expect(done.total).toBe(2);
  });

  it("途中で落ちた場合は、届いたぶんを渡したうえで失敗にする", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const res = repositoryStreamResponse<Chunk, Done>(async (send) => {
      send({ name: "a" });
      throw new Error("boom");
    });

    const names: string[] = [];
    await expect(
      readRepositoryStream<Chunk, Done>(res, (chunk) => names.push(chunk.name)),
    ).rejects.toThrow("取得に失敗しました");
    expect(names).toEqual(["a"]);
  });

  it("最後の行が無いまま終わったら失敗にする", async () => {
    const res = new Response('{"type":"repository","name":"a"}\n');
    await expect(readRepositoryStream(res, () => {})).rejects.toThrow("途中で切れました");
  });
});
