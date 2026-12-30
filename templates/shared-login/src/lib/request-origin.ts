import type { NextRequest } from "next/server";

/**
 * ブラウザから見た origin を Host ヘッダーから組み立てる。本番は Apache のリバースプロキシ配下で、
 * `request.url` は待ち受けアドレスになるため使えない（`X-Forwarded-Proto` は vhost が付ける）。
 */
export function getRequestOrigin(request: NextRequest): string {
  const host = request.headers.get("host");
  const proto = request.headers.get("x-forwarded-proto") ?? "http";
  return host ? `${proto}://${host}` : new URL(request.url).origin;
}

/** ログイン後の戻り先として安全に使えるパスか（オープンリダイレクト対策） */
export function safeNextPath(value: string | null, fallback = "/"): string {
  // URL の解釈では "\\" は "/" と同じで、タブ・改行は取り除かれる。"/\\host" なども別ホストになる
  if (value && value.startsWith("/") && !/^\/[\t\n\r]*[/\\]/.test(value)) return value;
  return fallback;
}
