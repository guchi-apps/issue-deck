/**
 * Issue・リポジトリの再同期の進捗（#6680）。
 *
 * `POST /api/sync/*`は、1行に1つのJSON（NDJSON）を順に返す。途中経過が`progress`、
 * 最後に必ず`done`（全体が落ちた場合は`fatal`）が1行来る。どちらも来ずに応答が
 * 終わったら、通信が切れたとみなす。
 */

/** listing: 対象を数えている / syncing: 1件ずつ取り込み中 / linking: Project連携中 */
export type SyncPhase = "listing" | "syncing" | "linking";

export type SyncProgress = {
  phase: SyncPhase;
  done: number;
  total: number;
  /** 直前に完了したリポジトリ */
  current?: string;
  /** Issueの再同期だけが持つ */
  issueCount?: number;
};

export type SyncResult = {
  synced: number;
  total: number;
  issueCount?: number;
  errors: { label: string; message: string }[];
  /** 失敗があるときの見出し */
  summary?: string;
};

export type SyncEvent =
  | ({ type: "progress" } & SyncProgress)
  | ({ type: "done" } & SyncResult)
  | { type: "fatal"; message: string };

/**
 * 割合（0〜99）。件数が基準にならない工程は`null`。
 * 100%は`done`が届くまで出さない（取り込み後にも処理が続くため）。
 */
export function syncPercent({ phase, done, total }: SyncProgress): number | null {
  if (phase !== "syncing" || total <= 0) return null;
  return Math.min(99, Math.floor((done / total) * 100));
}

/**
 * 進捗を流す応答を作る。**受け取り側が切断しても`run`は最後まで走らせる**
 * （画面を閉じただけで再同期が途中で止まらないようにする）。
 */
export function syncProgressResponse(
  run: (report: (progress: SyncProgress) => void) => Promise<SyncResult>,
): Response {
  const encoder = new TextEncoder();
  let closed = false;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (event: SyncEvent) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
        } catch {
          closed = true;
        }
      };

      void (async () => {
        try {
          const result = await run((progress) => send({ type: "progress", ...progress }));
          send({ type: "done", ...result });
        } catch (error) {
          console.error("[sync] 再同期に失敗しました", error);
          send({ type: "fatal", message: error instanceof Error ? error.message : String(error) });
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
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      // 前段のプロキシに溜め込ませない
      "X-Accel-Buffering": "no",
    },
  });
}

/** NDJSONの応答を1行ずつ読む。 */
export async function readSyncEvents(
  body: ReadableStream<Uint8Array>,
  onEvent: (event: SyncEvent) => void,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (line) onEvent(JSON.parse(line) as SyncEvent);
    }
  }
}
