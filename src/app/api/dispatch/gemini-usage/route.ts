import { NextResponse, type NextRequest } from "next/server";

import { authorizeDispatch, rejectForeignDispatchHost } from "@/lib/dispatch/dispatch-auth";
import { parseDispatchHostName } from "@/lib/dispatch/dispatch-job";
import { parseGeminiUsageReport, storeGeminiUsage } from "@/lib/dispatch/gemini-usage";

/** Gemini（Antigravity CLI）を実行するホストから、最新の利用枠スナップショットを受け取る（#6874）。 */
export async function POST(request: NextRequest) {
  const auth = await authorizeDispatch(request.headers.get("authorization"));
  if (auth === "not_configured") return NextResponse.json({ error: "not_configured" }, { status: 503 });
  if (auth === "unauthorized") return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const payload = await request.json().catch(() => null);
  const host = parseDispatchHostName((payload as { host?: unknown } | null)?.host);
  const report = parseGeminiUsageReport(payload);
  if (!host || !report) return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  const foreign = await rejectForeignDispatchHost(request.headers.get("authorization"), host);
  if (foreign) return foreign;

  await storeGeminiUsage(host, report);
  return NextResponse.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
}
