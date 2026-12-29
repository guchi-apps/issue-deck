import { createHash, randomBytes } from "node:crypto";

import { db } from "@/lib/db";
import { authorizeSharedTokenApi } from "@/lib/shared-token-auth";
import {
  parseSharedTokenConsumer,
  SHARED_TOKEN_CONSUMER_MAX_LENGTH,
  SHARED_TOKEN_NAME_MAX_LENGTH,
} from "@/lib/shared-tokens";

/**
 * 共有トークンAPIの利用元ごとの鍵（#6617）。
 *
 * この鍵（`stk_`で始まる値）で呼ぶと、利用元は鍵から決まり、登録した名前だけを読み書きできる。
 * 利用側は`SHARED_TOKEN_API_SECRET`の値をこの鍵へ差し替えるだけでよい（ヘッダーの形は同じ）。
 * 従来の共通の鍵は、利用元の切り替えが済むまで併用する。
 */

const CLIENT_KEY_PREFIX = "stk_";
export const SHARED_TOKEN_CLIENT_NAMES_MAX = 200;

export function generateSharedTokenClientKey(): string {
  return `${CLIENT_KEY_PREFIX}${randomBytes(32).toString("base64url")}`;
}

export function hashSharedTokenClientKey(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

export type SharedTokenCaller =
  | { kind: "client"; consumer: string; readableNames: string[]; writableNames: string[] }
  | { kind: "legacy"; consumer: string };

export type SharedTokenCallerResult =
  | { ok: true; caller: SharedTokenCaller }
  | { ok: false; status: 400 | 401 | 503; error: "invalid_request" | "unauthorized" | "not_configured" };

export async function authenticateSharedTokenCaller(
  authorization: string | null,
  consumerHeader: string | null,
): Promise<SharedTokenCallerResult> {
  const bearer = authorization?.startsWith("Bearer ") ? authorization.slice("Bearer ".length) : "";
  if (bearer.startsWith(CLIENT_KEY_PREFIX)) {
    const client = await db.sharedTokenClient.findUnique({ where: { keyHash: hashSharedTokenClientKey(bearer) } });
    if (client) {
      await db.sharedTokenClient.update({ where: { id: client.id }, data: { lastUsedAt: new Date() } });
      return {
        ok: true,
        caller: {
          kind: "client",
          consumer: client.consumer,
          readableNames: readClientNames(client.readableNames),
          writableNames: readClientNames(client.writableNames),
        },
      };
    }
    // 共通の鍵が偶然同じ接頭辞でも通るよう、見つからなければ下の照合へ進む
  }

  const legacy = authorizeSharedTokenApi(authorization);
  if (legacy !== "ok") return { ok: false, status: legacy === "not_configured" ? 503 : 401, error: legacy };
  const consumer = parseSharedTokenConsumer(consumerHeader);
  if (!consumer) return { ok: false, status: 400, error: "invalid_request" };
  return { ok: true, caller: { kind: "legacy", consumer } };
}

/** この呼び出し元が、その名前を読んでよいか／書いてよいか。共通の鍵は従来どおり名前で制限しない */
export function callerCanAccess(caller: SharedTokenCaller, access: "read" | "write", name: string): boolean {
  if (caller.kind === "legacy") return true;
  return (access === "read" ? caller.readableNames : caller.writableNames).includes(name);
}

/** 名前の一覧の入力（配列、またはカンマ・空白区切り）。不正ならundefined */
export function parseClientNames(value: unknown): string[] | undefined {
  const items = typeof value === "string" ? value.split(/[\s,、]+/) : Array.isArray(value) ? value : null;
  if (!items || !items.every((item) => typeof item === "string")) return undefined;
  const names = [...new Set(items.map((item) => item.trim()).filter(Boolean))];
  if (names.length > SHARED_TOKEN_CLIENT_NAMES_MAX) return undefined;
  return names.every((name) => name.length <= SHARED_TOKEN_NAME_MAX_LENGTH) ? names : undefined;
}

/** DBのJSON列から読む。壊れた値は空（何も許さない）にする */
export function readClientNames(value: unknown): string[] {
  return parseClientNames(value ?? []) ?? [];
}

export function parseClientConsumer(value: unknown): string | null {
  const consumer = typeof value === "string" ? value.trim().toLowerCase() : "";
  return consumer && consumer.length <= SHARED_TOKEN_CONSUMER_MAX_LENGTH && !/\s/.test(consumer) ? consumer : null;
}
