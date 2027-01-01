import { NextResponse, type NextRequest } from "next/server";

import { authorizeDispatch, rejectForeignDispatchHost } from "@/lib/dispatch/dispatch-auth";
import { parseDispatchHostName, parseDispatchTarget } from "@/lib/dispatch/dispatch-job";
import { parseDispatchSessionName } from "@/lib/dispatch/session-state";
import { recordTurnEnd } from "@/lib/dispatch/turn-end";

/**
 * 返事の終了をフック（`scripts/session-notify.sh`の`Stop`）が問い合わせる受け口（#6809）。
 *
 * 返すのは`needsAsk`（人に頼める先が無い）だけで、差し戻すかどうか・何回までかはフックが決める。
 * 認証は他のセッションの受け口と同じ`DISPATCH_SECRET`。失敗しても呼び出し側は実装を止めない。
 */
export async function POST(request: NextRequest) {
  const auth = await authorizeDispatch(request.headers.get("authorization"));
  if (auth === "not_configured") {
    return NextResponse.json({ error: "not_configured" }, { status: 503 });
  }
  if (auth === "unauthorized") {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const payload = await request.json().catch(() => null);
  const target = parseDispatchTarget(payload?.repository, payload?.issue);
  const hostName = parseDispatchHostName(payload?.hostName);
  const tmuxSessionName = parseDispatchSessionName(payload?.tmuxSessionName);
  if (!target || !hostName || !tmuxSessionName) {
    return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  }
  const foreign = await rejectForeignDispatchHost(request.headers.get("authorization"), hostName);
  if (foreign) return foreign;

  const verdict = await recordTurnEnd({
    repositoryFullName: target.repositoryFullName,
    issueNumber: target.issueNumber,
    hostName,
    tmuxSessionName,
    busy: payload?.busy === true,
    ignoreCheckUserLabel: payload?.ignoreCheckUserLabel === true,
    lastMessage: payload?.lastMessage,
  });

  return NextResponse.json(verdict, { headers: { "Cache-Control": "no-store" } });
}
