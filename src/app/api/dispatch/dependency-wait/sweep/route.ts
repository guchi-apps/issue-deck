import { NextResponse, type NextRequest } from "next/server";

import { runDependencyWaitSweep } from "@/lib/dispatch/dependency-wait-run";
import { listDependencyWaitSessionsForHost } from "@/lib/dispatch/dependency-wait-suspend";
import { authorizeDispatch, rejectForeignDispatchHost } from "@/lib/dispatch/dispatch-auth";
import { withGithubApiFeature } from "@/lib/github/api-usage";
import { previewModeGuard } from "@/lib/preview-mode";

/**
 * サブPCのpollerが依存待ち（#4321）を定期照合する内部入口。イベントの欠落・サービス再起動で
 * 取りこぼした条件成立を回収し、再開の追跡（送信→実際の再開確認）も進める。
 */
export async function POST(request: NextRequest) {
  const guard = previewModeGuard();
  if (guard) return guard;
  const auth = await authorizeDispatch(request.headers.get("authorization"));
  if (auth === "not_configured") return NextResponse.json({ error: "not_configured" }, { status: 503 });
  if (auth === "unauthorized") return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  // ホスト名を送るpollerにだけ、閉じる候補を返す（#6690。古いpollerは空のオブジェクトを送る）
  const body = (await request.json().catch(() => null)) as { host?: unknown } | null;
  const host = typeof body?.host === "string" && body.host ? body.host : null;
  const foreign = await rejectForeignDispatchHost(request.headers.get("authorization"), host);
  if (foreign) return foreign;
  try {
    const sweep = await withGithubApiFeature("dependency_wait_sweep", () => runDependencyWaitSweep());
    const sessions = host ? await listDependencyWaitSessionsForHost(host) : {};
    return NextResponse.json(
      { ok: true, ...sweep, ...sessions },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    console.error("[POST /api/dispatch/dependency-wait/sweep]", error);
    return NextResponse.json({ error: "sweep_failed" }, { status: 500 });
  }
}
