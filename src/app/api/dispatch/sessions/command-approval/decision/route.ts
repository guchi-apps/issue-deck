import { NextResponse, type NextRequest } from "next/server";

import { db } from "@/lib/db";
import { pollCommandApproval, releaseCommandApproval } from "@/lib/dispatch/command-approvals";
import { authorizeDispatch, rejectForeignDispatchRecord } from "@/lib/dispatch/dispatch-auth";

const NO_STORE = { headers: { "Cache-Control": "no-store" } };

async function authorize(request: NextRequest, id: string | null) {
  const authorization = request.headers.get("authorization");
  const auth = await authorizeDispatch(authorization);
  if (auth === "not_configured") return NextResponse.json({ error: "not_configured" }, { status: 503 });
  if (auth === "unauthorized") return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  if (!id) return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  return rejectForeignDispatchRecord(
    authorization,
    async () =>
      (await db.manualStepCommandApproval.findUnique({ where: { id }, select: { hostName: true } }))?.hostName,
  );
}

/** コマンドの承認の結論を、待っているフックが受け取る口（#6678）。`APPROVED`以外は実行しない */
export async function GET(request: NextRequest) {
  const id = request.nextUrl.searchParams.get("id");
  const rejected = await authorize(request, id);
  if (rejected) return rejected;
  return NextResponse.json({ status: (await pollCommandApproval(id as string)) ?? "GONE" }, NO_STORE);
}

/** フックが待つのをやめた申告。以後は画面から押せなくなる */
export async function POST(request: NextRequest) {
  const payload = await request.json().catch(() => null);
  const id = typeof payload?.id === "string" ? payload.id : null;
  const rejected = await authorize(request, id);
  if (rejected) return rejected;
  await releaseCommandApproval(id as string);
  return NextResponse.json({ ok: true }, NO_STORE);
}
