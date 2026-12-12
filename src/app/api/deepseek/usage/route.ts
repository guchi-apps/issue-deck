import { NextResponse, type NextRequest } from "next/server";

import { authorizeAiUsage } from "@/lib/ai-usage-export";
import { parseSince } from "@/lib/api-credit-usage";
import { getDeepSeekUsage } from "@/lib/deepseek-usage";

/** StatusHubへ、DeepSeekの残高と`since`以降に使った概算額を公開する（#6283）。 */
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

  return NextResponse.json(await getDeepSeekUsage(since), {
    headers: { "Cache-Control": "no-store" },
  });
}
