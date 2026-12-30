import { createHash, randomBytes } from "node:crypto";

import { NextResponse } from "next/server";

import { db } from "@/lib/db";
import { authorizeBearerSecret, type SharedSecretAuthResult } from "@/lib/shared-secret-auth";

/**
 * ディスパッチAPI（`/api/dispatch/*`ほか、常駐ホストから呼ぶ受け口）の認証（#1179・#6621）。
 *
 * 呼ぶのはサブPCのpoller（`scripts/subpc-dispatch-poller.sh`）とセッション用のスクリプトで、
 * ログインセッションを持たない。
 *
 * - **ホストごとの鍵**（`dsk_`で始まる値。設定画面で発行）: ホストは鍵から決まる。ホスト名を受け取る
 *   受け口は`rejectForeignDispatchHost`で、別のホスト名を名乗る呼び出しを403にする。
 *   ホスト側は`DISPATCH_SECRET`の値を差し替えるだけでよい
 * - **共通の鍵**（環境変数`DISPATCH_SECRET`）: ホストの切り替えが済むまで併用し、使われた時刻を残す。
 *   この値は成果物登録の短期の値の署名にも使うため、停止は値を作り直して配らないことで行う
 *
 * **`PROGRESS_REPORT_SECRET`は流用しない**（organization secretとして各ワークフローから読める値に、
 * ジョブを取り出す権限を載せないため）。共通の鍵が未設定なら`not_configured`（503）。
 */

const HOST_KEY_PREFIX = "dsk_";
/** 最終利用の書き込みを間引く間隔 */
const TOUCH_INTERVAL_MS = 60_000;

export function generateDispatchHostKey(): string {
  return `${HOST_KEY_PREFIX}${randomBytes(32).toString("base64url")}`;
}

export function hashDispatchHostKey(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

async function findHostKey(authorizationHeader: string | null) {
  const bearer = authorizationHeader?.startsWith("Bearer ") ? authorizationHeader.slice("Bearer ".length) : "";
  if (!bearer.startsWith(HOST_KEY_PREFIX)) return null;
  return db.dispatchHostKey.findUnique({ where: { keyHash: hashDispatchHostKey(bearer) } });
}

const legacyRecordedAt = new Map<string, number>();

/** 共通の鍵の利用を記録する。記録に失敗しても認証の結果は変えない */
async function recordLegacyUsage(source: string): Promise<void> {
  const now = Date.now();
  if (now - (legacyRecordedAt.get(source) ?? 0) < TOUCH_INTERVAL_MS) return;
  legacyRecordedAt.set(source, now);
  try {
    const lastUsedAt = new Date(now);
    await db.dispatchLegacyKeyUsage.upsert({
      where: { source },
      create: { source, lastUsedAt },
      update: { lastUsedAt },
    });
  } catch (error) {
    console.warn("[dispatch-auth] 共通の鍵の利用を記録できませんでした", error);
  }
}

export async function authorizeDispatch(authorizationHeader: string | null): Promise<SharedSecretAuthResult> {
  const key = await findHostKey(authorizationHeader);
  if (key) {
    if (Date.now() - (key.lastUsedAt?.getTime() ?? 0) >= TOUCH_INTERVAL_MS) {
      await db.dispatchHostKey.update({ where: { id: key.id }, data: { lastUsedAt: new Date() } });
    }
    return "ok";
  }
  const result = authorizeBearerSecret(authorizationHeader, process.env.DISPATCH_SECRET);
  if (result === "ok") await recordLegacyUsage("");
  return result;
}

/** ホストごとの鍵で呼ばれていれば、そのホスト名。共通の鍵・ログイン中の呼び出しはnull */
export async function boundDispatchHost(authorizationHeader: string | null): Promise<string | null> {
  return (await findHostKey(authorizationHeader))?.host ?? null;
}

/** IDで指す対象（ジョブ・待ち）が別のホストのものなら403を返す。ホストの読み出しは鍵で呼ばれたときだけ行う */
export async function rejectForeignDispatchRecord(
  authorizationHeader: string | null,
  loadHost: () => Promise<string | null | undefined>,
): Promise<NextResponse | null> {
  const bound = await boundDispatchHost(authorizationHeader);
  if (bound === null) return null;
  const host = await loadHost();
  if (!host || host === bound) return null;
  return NextResponse.json({ error: "host_mismatch" }, { status: 403 });
}

/**
 * 鍵に結び付いたホスト以外を対象にする呼び出しなら403を返す。それ以外はnull。
 *
 * `host`は呼び出しが名乗ったホスト名か、対象の記録（ジョブ・待ち）が持つホスト名。
 * 対象がホストを持たない場合（null）は通す。
 */
export async function rejectForeignDispatchHost(
  authorizationHeader: string | null,
  host: string | null | undefined,
): Promise<NextResponse | null> {
  const bound = await boundDispatchHost(authorizationHeader);
  if (bound === null) {
    if (host) await recordLegacyUsage(host);
    return null;
  }
  if (!host || host === bound) return null;
  return NextResponse.json({ error: "host_mismatch" }, { status: 403 });
}
