/**
 * `work`を`ms`まで待つ。間に合えば結果、超えればnullを返し、**`work`は打ち切らずに続ける**
 * （常駐のNodeサーバー前提）。`work`は呼び出し側で失敗を握っておくこと。
 */
export async function settleWithin<T>(work: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
