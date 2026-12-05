import { NextResponse, type NextRequest } from "next/server";

import { getApiCreditUsage, parseSince } from "@/lib/api-credit-usage";
import { authorizeAiUsage } from "@/lib/ai-usage-export";

/** StatusHubへ、月次APIクレジットで`since`以降に使った概算額を公開する（#5953）。 */
export async function GET(request: NextRequest) {
  const auth = await authorizeAiUsage(request.headers.get("authorization"));
  if (auth === "not_configured") {
    return NextResponse.json({ error: "not_configured" }, { status: 503 });
  }
  if (auth === "unauthorized") {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const since = parseSince(new URL(request.url).searchParams.get("since"));
  if (!since) {
    return NextResponse.json({ error: "invalid_since" }, { status: 400 });
  }

  return NextResponse.json(await getApiCreditUsage(since), {
    headers: { "Cache-Control": "no-store" },
  });
}
