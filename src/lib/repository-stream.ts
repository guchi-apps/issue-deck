/**
 * リポジトリ横断の取得を、取れたリポジトリから順に返す（#6700）。
 *
 * 1行に1つのJSON（NDJSON）で`repository`を順に流し、最後に`done`（全体が落ちた場合は`fatal`）を
 * 1行返す。どちらも来ずに応答が終わったら、通信が切れたとみなす。`done`はPRなどの本体を
 * 繰り返さない（受け取り側が`repository`の積み重ねから組み立てる）。
 */
export type RepositoryStreamEvent<Chunk, Done> =
  | ({ type: "repository" } & Chunk)
  | ({ type: "done" } & Done)
  | { type: "fatal"; message: string };

const CONTENT_TYPE = "application/x-ndjson";

/** `run`が`send`した順に行を流す。受け取り側が切断しても`run`は最後まで走らせる */
export function repositoryStreamResponse<Chunk extends object, Done extends object>(
  run: (send: (chunk: Chunk) => void) => Promise<Done>,
): Response {
  const encoder = new TextEncoder();
  let closed = false;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const write = (event: RepositoryStreamEvent<Chunk, Done>) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
        } catch {
          closed = true;
        }
      };

      void (async () => {
        try {
          const done = await run((chunk) => write({ type: "repository", ...chunk }));
          write({ type: "done", ...done });
        } catch (error) {
          console.error("[repository-stream] 取得に失敗しました", error);
          write({ type: "fatal", message: "取得に失敗しました" });
        }
        if (!closed) {
          closed = true;
          controller.close();
        }
      })();
    },
    cancel() {
      closed = true;
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": `${CONTENT_TYPE}; charset=utf-8`,
      // `no-transform`は付けない。圧縮が切れるとPR一覧の転送量が何倍にもなる
      "Cache-Control": "no-store",
      // 前段のプロキシに溜め込ませない
      "X-Accel-Buffering": "no",
    },
  });
}

export function isRepositoryStream(res: Response): boolean {
  return res.headers?.get("Content-Type")?.startsWith(CONTENT_TYPE) === true;
}

/** 応答を1行ずつ読み、`done`の中身を返す。`done`の前に終わったら失敗にする */
export async function readRepositoryStream<Chunk, Done>(
  res: Response,
  onRepository: (chunk: Chunk) => void,
): Promise<Done> {
  if (!res.body) throw new Error("応答の本文がありません");
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let done: Done | null = null;

  for (;;) {
    const read = await reader.read();
    if (read.done) break;
    buffer += decoder.decode(read.value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (!line) continue;
      const event = JSON.parse(line) as RepositoryStreamEvent<Chunk, Done>;
      if (event.type === "fatal") throw new Error(event.message);
      if (event.type === "done") done = event as unknown as Done;
      else onRepository(event as unknown as Chunk);
    }
  }

  if (done === null) throw new Error("通信が途中で切れました");
  return done;
}
