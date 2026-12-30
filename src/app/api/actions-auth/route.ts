import { NextResponse, type NextRequest } from "next/server";

import { sharedWorkflowName } from "@/lib/actions-auth";
import { verifyActionsOidcToken } from "@/lib/actions-oidc";

/**
 * 短期の値が使えるかをワークフローが確かめる口（#6622）。何も読み書きしない。
 *
 * ワークフローは200が返ったときだけ短期の値を使い、それ以外（この口が無い古い本番を含む）は
 * 固定の値に戻す。操作ごとの可否は各APIが判定する。
 */
export async function GET(request: NextRequest) {
  const authorization = request.headers.get("authorization");
  const claims = authorization?.startsWith("Bearer ")
    ? await verifyActionsOidcToken(authorization.slice(7))
    : null;
  if (!claims) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  if (!sharedWorkflowName(claims)) return NextResponse.json({ error: "forbidden" }, { status: 403 });
  return NextResponse.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
}
