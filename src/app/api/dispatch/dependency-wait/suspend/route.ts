import { NextResponse, type NextRequest } from "next/server";

import { reportDependencyWaitSuspend, type SuspendPhase } from "@/lib/dispatch/dependency-wait-suspend";
import { authorizeDispatch, rejectForeignDispatchHost } from "@/lib/dispatch/dispatch-auth";
import { previewModeGuard } from "@/lib/preview-mode";

const PHASES: readonly string[] = ["claim", "done", "release"];

/** pollerが依存待ちのセッションを閉じる前後に呼ぶ内部入口（#6690） */
export async function POST(request: NextRequest) {
  const guard = previewModeGuard();
  if (guard) return guard;
  const auth = await authorizeDispatch(request.headers.get("authorization"));
  if (auth === "not_configured") return NextResponse.json({ error: "not_configured" }, { status: 503 });
  if (auth === "unauthorized") return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  if (
    !body ||
    typeof body.id !== "string" ||
    typeof body.host !== "string" ||
    typeof body.session !== "string" ||
    typeof body.phase !== "string" ||
    !PHASES.includes(body.phase)
  ) {
    return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  }
  const foreign = await rejectForeignDispatchHost(request.headers.get("authorization"), body.host);
  if (foreign) return foreign;
  try {
    return NextResponse.json(
      await reportDependencyWaitSuspend({
        id: body.id,
        hostName: body.host,
        tmuxSessionName: body.session,
        phase: body.phase as SuspendPhase,
      }),
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    console.error("[POST /api/dispatch/dependency-wait/suspend]", error);
    return NextResponse.json({ error: "suspend_failed" }, { status: 500 });
  }
}
