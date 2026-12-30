import type { User } from "@supabase/supabase-js";

import {
  createAccessClient,
  parseAccessResponse,
  type AccessDecision,
  type AccessFetcher,
  type AccessSubject,
} from "@/lib/access/decision";
import { forgetSharedToken, getSharedToken } from "@/lib/shared-token";

const TIMEOUT_MS = 5_000;
/** StatusHub へのアプリ登録時に、issue-deck の共有トークンへこの名前で書き込まれる */
const TOKEN_NAME = "__APP_TOKEN_NAME__";

/** StatusHub のオリジン。`ACCESS_API_URL` は開発などで別の宛先へ向けるときだけ使う */
export function accessApiBaseUrl(): string {
  return (process.env.ACCESS_API_URL || "https://admin.gucchii.com").replace(/\/+$/, "");
}

function post(url: string, token: string, body: unknown): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
    cache: "no-store",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
}

/**
 * アプリ別トークンを付けて StatusHub へ POST する。トークンが取れなければ通信せず失敗にする
 * （未設定が「誰でも通す」に化けない）。401 ならキャッシュを捨てて1回だけ再試行する。
 */
export async function fetchWithAppToken(url: string, body: unknown): Promise<Response> {
  const token = await getSharedToken(TOKEN_NAME);
  if (!token) throw new Error(`${TOKEN_NAME} が未設定`);

  let response = await post(url, token, body);
  if (response.status === 401) {
    forgetSharedToken(TOKEN_NAME);
    const renewed = await getSharedToken(TOKEN_NAME);
    if (renewed && renewed !== token) response = await post(url, renewed, body);
  }
  return response;
}

const fetcher: AccessFetcher = async (body) => {
  const response = await fetchWithAppToken(`${accessApiBaseUrl()}/api/access/v1/decision`, body);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return parseAccessResponse(await response.json(), body.subject !== undefined);
};

// 開発サーバーの再読み込みで状態が消えないよう globalThis に置く
const globalForAccess = globalThis as unknown as { __accessClient?: ReturnType<typeof createAccessClient> };

function client() {
  globalForAccess.__accessClient ??= createAccessClient(fetcher, undefined, Date.now, (error) => {
    console.error("アクセス判定の取得に失敗:", error instanceof Error ? error.message : "unknown error");
  });
  return globalForAccess.__accessClient;
}

/**
 * Supabase がサーバーで検証したユーザーから、判定APIへ送る主体を作る。
 * **`user_metadata` は根拠にしない**（本人が書き換えられる）。
 */
export function toAccessSubject(user: Pick<User, "id" | "email" | "email_confirmed_at">): AccessSubject {
  return { sub: user.id, email: user.email ?? "", emailVerified: Boolean(user.email_confirmed_at) };
}

export function decideAccess(subject: AccessSubject): Promise<AccessDecision> {
  return client().decide(subject);
}

export function sendAccessHeartbeat(): Promise<boolean> {
  return client().heartbeat();
}
