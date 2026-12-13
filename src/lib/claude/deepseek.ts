import type { ClaudeApiFeature } from "@/lib/claude/api-usage";
import { db } from "@/lib/db";
import { readSharedTokenValue } from "@/lib/shared-token-reader";

/**
 * アプリ内AIからDeepSeek APIを呼ぶための部品（#6283。`docs/deepseek.md`）。
 *
 * **DeepSeekへ送るのは、公開リポジトリが対象だと確かめられた呼び出しだけ。** 確かめられないもの
 * （対象リポジトリが分からない・非公開・判定に失敗した・画像を含む）は、呼び出し元の`request.ts`が
 * Claudeの既定モデルで実行する。
 */

/** 共有トークン画面に登録する名前 */
export const DEEPSEEK_TOKEN_NAME = "DEEPSEEK_API_KEY";

const DEEPSEEK_API = "https://api.deepseek.com";
const PUBLIC_CACHE_TTL_MS = 10 * 60_000;
const BALANCE_TIMEOUT_MS = 10_000;

/**
 * DeepSeekへ回せる機能。ここに無い機能は設定がDeepSeekでもClaudeで動く。
 *
 * 外しているもの: `plan_usage`（Claudeの利用枠の探り）、`new_app_consult`・`issue_image_extract`
 * （対象リポジトリが無い）、`ios_widget_preview`（構造化出力にDeepSeekが対応しない）、
 * `manual_step_fix`（ホストで実行した出力を含み、公開情報ではない）、`release_review_recommend`
 * （指摘の本文が非公開の連携先の資料を引用しうるうえ、利用者が書いた判断理由も含む。#6298）
 */
export const DEEPSEEK_FEATURES: ReadonlySet<ClaudeApiFeature> = new Set<ClaudeApiFeature>([
  "comment_summary",
  "issue_body_cleanup",
  "issue_suggest",
  "issue_search",
  "manual_step_normalize",
  "deploy_failure_analysis",
  "model_pick",
]);

const publicCache = new Map<string, { isPublic: boolean; expiresAt: number }>();

export function clearDeepSeekPublicCache(): void {
  publicCache.clear();
}

/**
 * DBの`Repository.private`は同期のときにしか変わらないので、公開だと出たときもGitHubへ聞き直す
 * （非公開へ切り替えた直後に送らないため）。
 */
async function isPublicRepository(fullName: string, now: number): Promise<boolean> {
  const hit = publicCache.get(fullName);
  if (hit && hit.expiresAt > now) return hit.isPublic;

  const repository = await db.repository.findFirst({
    where: { fullName },
    select: { private: true, installation: { select: { installationId: true } } },
  });
  if (!repository || repository.private) return false;

  // `app-auth`は読み込み時にGitHub Appの環境変数を要求するので、必要になってから読む
  const { getInstallationToken } = await import("@/lib/github/app-auth");
  const token = await getInstallationToken(repository.installation.installationId);
  const res = await fetch(`https://api.github.com/repos/${fullName}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json" },
    cache: "no-store",
  });
  if (!res.ok) return false;
  const json = (await res.json()) as { private?: unknown };
  const isPublic = json.private === false;
  publicCache.set(fullName, { isPublic, expiresAt: now + PUBLIC_CACHE_TTL_MS });
  return isPublic;
}

/** 1件以上あり、すべて公開リポジトリのときだけtrue。判定に失敗したらfalse（送らない側へ倒す） */
export async function areAllRepositoriesPublic(
  repositories: readonly string[] | undefined,
  now: number = Date.now(),
): Promise<boolean> {
  if (!repositories || repositories.length === 0) return false;
  try {
    const results = await Promise.all([...new Set(repositories)].map((name) => isPublicRepository(name, now)));
    return results.every(Boolean);
  } catch (error) {
    console.error("[deepseek] リポジトリの公開状態を確かめられませんでした", error);
    return false;
  }
}

/** メッセージに画像が含まれるか。添付画像は公開されていないので、含むものは送らない */
export function hasImageBlock(body: Record<string, unknown>): boolean {
  const messages = Array.isArray(body.messages) ? (body.messages as { content?: unknown }[]) : [];
  return messages.some(
    (message) =>
      Array.isArray(message.content) && message.content.some((block: { type?: unknown }) => block?.type === "image"),
  );
}

export async function readDeepSeekKey(): Promise<string | null> {
  return (await readSharedTokenValue(DEEPSEEK_TOKEN_NAME))?.trim() || null;
}

/** DeepSeekのAnthropic互換APIへPOSTする。鍵が無ければ投げる（Claudeへは戻さない） */
export async function sendToDeepSeek(
  model: string,
  body: Record<string, unknown>,
  timeoutMs?: number,
): Promise<Response> {
  const key = await readDeepSeekKey();
  if (!key) throw new Error(`DeepSeekのAPIキー（共有トークン ${DEEPSEEK_TOKEN_NAME}）が登録されていません`);
  return fetch(`${DEEPSEEK_API}/anthropic/v1/messages`, {
    method: "POST",
    headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    // 思考は既定で有効で、思考ぶんも`max_tokens`を消費する。各機能の上限は短い答えに合わせてあるので切る
    body: JSON.stringify({ ...body, thinking: { type: "disabled" }, model }),
    cache: "no-store",
    ...(timeoutMs === undefined ? {} : { signal: AbortSignal.timeout(timeoutMs) }),
  });
}

export type DeepSeekBalance = {
  currency: string;
  total: number;
  granted: number;
  toppedUp: number;
};

export type DeepSeekBalanceResult = {
  keyRegistered: boolean;
  /** 残高でAPIを呼べるか。取得できなければnull */
  isAvailable: boolean | null;
  balances: DeepSeekBalance[];
};

/** DeepSeekの残高。鍵が無い・取得に失敗した場合は`isAvailable: null`で返し、投げない */
export async function readDeepSeekBalance(): Promise<DeepSeekBalanceResult> {
  const key = await readDeepSeekKey();
  if (!key) return { keyRegistered: false, isAvailable: null, balances: [] };
  const unknown = { keyRegistered: true, isAvailable: null, balances: [] };
  try {
    const res = await fetch(`${DEEPSEEK_API}/user/balance`, {
      headers: { Authorization: `Bearer ${key}` },
      cache: "no-store",
      signal: AbortSignal.timeout(BALANCE_TIMEOUT_MS),
    });
    if (!res.ok) return unknown;
    const json = (await res.json()) as {
      is_available?: boolean;
      balance_infos?: { currency?: string; total_balance?: string; granted_balance?: string; topped_up_balance?: string }[];
    };
    return {
      keyRegistered: true,
      isAvailable: json.is_available ?? null,
      balances: (json.balance_infos ?? []).map((info) => ({
        currency: info.currency ?? "",
        total: Number(info.total_balance ?? 0),
        granted: Number(info.granted_balance ?? 0),
        toppedUp: Number(info.topped_up_balance ?? 0),
      })),
    };
  } catch (error) {
    console.error("[deepseek] 残高を取得できませんでした", error);
    return unknown;
  }
}
