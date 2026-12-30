/**
 * issue-deck の共有トークン API から、StatusHub の登録時に書き込まれたアプリ別トークンを読む。
 * **値と Bearer はログ・例外へ出さない。**
 */
const CACHE_MS = 10 * 60 * 1000;
const TIMEOUT_MS = 5_000;
const CONSUMER = "__APP_ID__";

const caches = new Map<string, { value: string; fetchedAtMs: number }>();

/** キャッシュ付きで取得する。取得に失敗したら直前の値、無ければ null（＝全員拒否になる） */
export async function getSharedToken(name: string): Promise<string | null> {
  const cached = caches.get(name);
  if (cached && Date.now() - cached.fetchedAtMs < CACHE_MS) return cached.value;

  const baseUrl = process.env.ISSUE_DECK_URL?.trim();
  const secret = process.env.SHARED_TOKEN_API_SECRET?.trim();
  if (!baseUrl || !secret) return cached?.value ?? null;

  try {
    const url = `${baseUrl.replace(/\/+$/, "")}/api/shared-tokens?name=${encodeURIComponent(name)}`;
    const response = await fetch(url, {
      headers: { authorization: `Bearer ${secret}`, "x-shared-token-consumer": CONSUMER },
      cache: "no-store",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const { value } = (await response.json()) as { value?: unknown };
    if (typeof value !== "string" || !value.trim()) throw new Error("unexpected payload");
    caches.set(name, { value: value.trim(), fetchedAtMs: Date.now() });
    return value.trim();
  } catch (error) {
    console.error(`共有トークンの取得に失敗しました(${name}):`, error instanceof Error ? error.message : "unknown error");
    return cached?.value ?? null;
  }
}

/** 再発行で失効した値を握り続けないよう、認証の401で呼ぶ */
export function forgetSharedToken(name: string): void {
  caches.delete(name);
}
