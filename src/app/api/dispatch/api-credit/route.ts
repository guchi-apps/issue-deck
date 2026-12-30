import { NextResponse, type NextRequest } from "next/server";

import { readApiCreditMode } from "@/lib/claude/credit";
import { decideApiCreditUse } from "@/lib/claude/credit-policy";
import { peekClaudeUsage } from "@/lib/claude/usage";
import { authorizeDispatch } from "@/lib/dispatch/dispatch-auth";

/**
 * サブPC・Mac miniの`scripts/claude-credit-run.sh`が、`claude -p`の実行のたびにAPIクレジットを
 * 使うかを問い合わせる口（#6011）。判定は画面と同じ`decideApiCreditUse`。
 *
 * **キーの有無はここでは見ない**（`claude -p`のキーは各ホストのファイルにあり、サーバーからは
 * 見えない）。返すのは「キーがあればクレジットで実行するか」だけ。ラッパーは`mode`を手元に残し、
 * ここへ届かないときはそれに従う（`never`ならキーを使わない）。
 *
 * 認証は共有シークレット`DISPATCH_SECRET`（`POST /api/dispatch/claim`と同じ）。
 */
export async function GET(request: NextRequest) {
  const auth = await authorizeDispatch(request.headers.get("authorization"));
  if (auth === "not_configured") {
    return NextResponse.json({ error: "not_configured" }, { status: 503 });
  }
  if (auth === "unauthorized") {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const mode = await readApiCreditMode();
  const decision = decideApiCreditUse({ mode, usage: peekClaudeUsage(), nowMs: Date.now() });
  return NextResponse.json(
    { use: decision.use, mode, reason: decision.reason },
    { headers: { "Cache-Control": "no-store" } },
  );
}
