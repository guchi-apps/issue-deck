/**
 * 終わったものから順に後処理へ回す（#6700）。
 *
 * `shouldBatch`が偽のものは届き次第1件で処理する。真のもの（まとめて問い合わせたいもの）は
 * 溜めておき、`flushAfterMs`の各時刻と全件の完了時にまとめて処理する。時刻を過ぎた時点で
 * 溜まりが無ければ、次に届いたものをすぐ処理する。**まとめ処理の回数は
 * `flushAfterMs.length + 1`を超えない。**
 */
export async function processAsReady<T>(
  tasks: Promise<T>[],
  options: {
    shouldBatch: (item: T) => boolean;
    flushAfterMs: readonly number[];
    process: (items: T[]) => Promise<void>;
  },
): Promise<void> {
  let pending: T[] = [];
  let due = false;
  const running: Promise<void>[] = [];
  let failure: { error: unknown } | null = null;

  const run = (items: T[]) => {
    running.push(
      options.process(items).catch((error: unknown) => {
        failure ??= { error };
      }),
    );
  };
  const flush = () => {
    if (pending.length === 0) return;
    run(pending);
    pending = [];
    due = false;
  };

  const timers = options.flushAfterMs.map((ms) =>
    setTimeout(() => {
      due = true;
      flush();
    }, ms),
  );

  try {
    await Promise.all(
      tasks.map(async (task) => {
        const item = await task;
        if (!options.shouldBatch(item)) {
          run([item]);
          return;
        }
        pending.push(item);
        if (due) flush();
      }),
    );
    flush();
    await Promise.all(running);
  } finally {
    timers.forEach(clearTimeout);
  }

  const failed = failure as { error: unknown } | null;
  if (failed) throw failed.error;
}
