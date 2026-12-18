import { NextResponse, type NextRequest } from "next/server";

import { authorizeTypeSafeUsage } from "@/lib/typesafe/usage-auth";
import {
  getTypeSafeDailyUsage,
  getTypeSafeTotalInputTokens,
  getTypeSafeUsageSummary,
} from "@/lib/typesafe/usage";

/** ops-dashboardへ、Jevだけの実測呼出回数・入力トークン数を公開する。 */
export async function GET(request: NextRequest) {
  const auth = await authorizeTypeSafeUsage(request.headers.get("authorization"));
  if (auth === "not_configured") {
    return NextResponse.json({ error: "not_configured" }, { status: 503 });
  }
  if (auth === "unauthorized") {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const [totalInputTokens, daily] = await Promise.all([
    getTypeSafeTotalInputTokens(),
    getTypeSafeDailyUsage(),
  ]);
  const summary = getTypeSafeUsageSummary();
  // DBから読めなかった項目は載せない
  return NextResponse.json(
    { ...summary, ...(totalInputTokens === undefined ? {} : { totalInputTokens }), ...daily },
    { headers: { "Cache-Control": "no-store" } },
  );
}
