/**
 * StatusHubのアプリ登録API（新規アプリをオーナー専用で登録する。#6616）の呼び出し。
 * 資格情報は専用の`ACCESS_REGISTRATION_TOKEN`。**値はログ・戻り値へ出さない。**
 */

import type { SharedLoginRegistration } from "@/lib/new-app/shared-login";

const DEFAULT_ACCESS_API_URL = "https://admin.gucchii.com";
const TIMEOUT_MS = 30_000;

export type AppRegistrationResult = { ok: true } | { ok: false; reason: string };

/** 失敗は例外にせず理由を返す。登録できるまでアプリは誰も入れないので、立ち上げは続けてよい */
export async function registerSharedLoginApp(
  registration: SharedLoginRegistration,
): Promise<AppRegistrationResult> {
  const token = process.env.ACCESS_REGISTRATION_TOKEN;
  if (!token) return { ok: false, reason: "ACCESS_REGISTRATION_TOKEN が未設定です" };

  const baseUrl = (process.env.ACCESS_API_URL || DEFAULT_ACCESS_API_URL).replace(/\/+$/, "");
  try {
    const response = await fetch(`${baseUrl}/api/access/v1/registrations`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(registration),
      cache: "no-store",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (response.ok) return { ok: true };
    const body = (await response.json().catch(() => null)) as { error?: unknown } | null;
    const detail = typeof body?.error === "string" ? `: ${body.error}` : "";
    return { ok: false, reason: `HTTP ${response.status}${detail}` };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : "unknown error" };
  }
}
