import { NextResponse, type NextRequest } from "next/server";

import { authorizeDispatch, rejectForeignDispatchHost } from "@/lib/dispatch/dispatch-auth";
import { withGithubApiFeature } from "@/lib/github/api-usage";
import { previewModeGuard } from "@/lib/preview-mode";
import { advanceActivePublications } from "@/lib/publish-flow/advance";
import { runAutoPublishSweep } from "@/lib/publish-flow/auto-start-run";
import { launchPostReleaseChecks } from "@/lib/publish-flow/post-release-check-run";
import { launchPostReleaseTasks } from "@/lib/publish-flow/post-release-launch";
import { settleWithin } from "@/lib/settle-within";

/** 巡回を待つ上限。pollerの`curl --max-time 30`を超え得るので、超えた分は応答を返した後も裏で続ける（#5688） */
const SWEEP_WAIT_MS = 5 * 1000;

/**
 * サブPCのpollerが公開フロー（#5713）を進めるための内部入口。`host`は呼んだpollerのホスト名で、
 * 公開が完了した後の「公開後に対応すること」の実装（#5896）はそのホストで起動する。
 * 条件付きの自動公開（#6229）の判定・開始は`advance`の前に行う（開始した公開を同じ巡回で進めるため）。
 *
 * パスの`deploy-recovery-series`は本番復旧系列（#3998。#6536で削除）の名残で、稼働中のpollerが
 * 呼び続けるため変えていない。
 */
export async function POST(request: NextRequest) {
  const guard = previewModeGuard();
  if (guard) return guard;
  const auth = await authorizeDispatch(request.headers.get("authorization"));
  if (auth === "not_configured") return NextResponse.json({ error: "not_configured" }, { status: 503 });
  if (auth === "unauthorized") return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const payload = await request.json().catch(() => null);
  const hostName = typeof payload?.host === "string" ? payload.host : "";
  if (!hostName) return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  const foreign = await rejectForeignDispatchHost(request.headers.get("authorization"), hostName);
  if (foreign) return foreign;

  // 片方の障害で他方を止めない
  const run = <T>(label: string, task: () => Promise<T>) =>
    settleWithin(
      withGithubApiFeature("publish_flow", task).catch((error: unknown) => {
        console.error(`[POST /api/repositories/deploy-recovery-series/sweep] ${label}`, error);
        return null;
      }),
      SWEEP_WAIT_MS,
    );
  const autoPublish = await run("auto publish", () => runAutoPublishSweep());
  const publications = await run("publish flow", () => advanceActivePublications());
  const postRelease = await run("post release launch", () => launchPostReleaseTasks({ hostName }));
  const postReleaseChecks = await run("post release checks", () => launchPostReleaseChecks());
  return NextResponse.json(
    { ok: true, autoPublish, publications, postRelease, postReleaseChecks },
    { headers: { "Cache-Control": "no-store" } },
  );
}
