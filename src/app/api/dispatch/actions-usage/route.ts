import { NextResponse, type NextRequest } from "next/server";

import { parseActionsUsagePayload, storeActionsUsage } from "@/lib/dispatch/actions-usage";
import { actionsAuthStatusCode, authorizeActionsCall } from "@/lib/actions-auth";

/** GitHub ActionsからClaude Codeの数値だけを受け取る。計測失敗でActions本体を止めない。 */
export async function POST(request: NextRequest) {
  const auth = await authorizeActionsCall(request.headers.get("authorization"), "actions-usage.report");
  if (auth.status !== "ok") {
    return NextResponse.json({ error: auth.status }, { status: actionsAuthStatusCode(auth.status) });
  }
  const payload = await request.json().catch(() => null);
  const reports = parseActionsUsagePayload(payload);
  if (!reports) return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  if (!reports.every((report) => auth.permits(report.repository))) {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }
  const stored = await storeActionsUsage(reports);
  return NextResponse.json({ ok: true, stored }, { headers: { "Cache-Control": "no-store" } });
}
