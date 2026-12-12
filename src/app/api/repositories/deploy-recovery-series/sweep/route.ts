import { NextResponse, type NextRequest } from "next/server";

import { runDeployRecoverySweep } from "@/lib/deploy-recovery-series-run";
import { authorizeDispatch } from "@/lib/dispatch/dispatch-auth";
import { withGithubApiFeature } from "@/lib/github/api-usage";
import { previewModeGuard } from "@/lib/preview-mode";
import { advanceActivePublications } from "@/lib/publish-flow/advance";
import { runAutoPublishSweep } from "@/lib/publish-flow/auto-start-run";
import { launchPostReleaseTasks } from "@/lib/publish-flow/post-release-launch";
import { runReleaseAutopilotSweep } from "@/lib/release-autopilot-run";
import { runReleaseCompletionSweep } from "@/lib/release-completion-run";
import { runDevelopSyncSweep } from "@/lib/release-develop-sync-run";
import { runRcProductionSweep } from "@/lib/release-rc-reconcile";
import { settleWithin } from "@/lib/settle-within";

/**
 * 全自動の巡回を待つ上限。推奨のAI生成を含むと長くなり、pollerの`curl --max-time 30`を超え得るので、
 * 超えた分は応答を返した後も裏で続ける（同じ候補はプロセス内の実行中の印で重ねない。#5688）
 */
const AUTOPILOT_WAIT_MS = 5 * 1000;

/**
 * サブPCのpollerが本番復旧系列（#3998）を進めるための内部入口。`host`は呼んだpollerのホスト名で、
 * 修正の実装はそのホストで起動する。
 *
 * リリース完了系列（#4480）の巡回もここに相乗りする（修正Issueの起動に`host`が要るため。pollerは変更しない）。
 * 世代の進行（作り直し・再検証）は従来どおり`release/fix-series/sweep`が持つ。
 * 本番公開後のdevelop同期（#4641）の追跡も相乗りする（候補の完了・取消の後も、同期済みを確かめるまで追う）。
 * 「本番公開を開始」した候補の全自動（指摘の確定・自動修正・公開承認）も相乗りする。
 * mainへ出た候補の本番反映・稼働確認（#5404）も相乗りする（完了系列が閉じた後・人が手でマージした後も追う）。
 * 新方式の公開フロー（#5713）の`advance`も相乗りする。
 * 条件付きの自動公開（#6229）の判定・開始も、`advance`の前に相乗りする（開始した公開を同じ巡回で進めるため）。
 * 公開が完了した後の「公開後に対応すること」の実装の自動起動（#5896）も相乗りする（起動先に`host`が要るため）。
 */
export async function POST(request: NextRequest) {
  const guard = previewModeGuard();
  if (guard) return guard;
  const auth = authorizeDispatch(request.headers.get("authorization"));
  if (auth === "not_configured") return NextResponse.json({ error: "not_configured" }, { status: 503 });
  if (auth === "unauthorized") return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const payload = await request.json().catch(() => null);
  const hostName = typeof payload?.host === "string" ? payload.host : "";
  if (!hostName) return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  try {
    const recovery = await withGithubApiFeature("deploy_recovery_sweep", () => runDeployRecoverySweep({ hostName }));
    // 片方の障害で他方を止めない
    // 承認を出した候補の自動公開の系列を、同じ巡回で進められるよう完了系列より先に回す
    const autopilot = await settleWithin(
      withGithubApiFeature("release_autopilot_sweep", () => runReleaseAutopilotSweep()).catch((error: unknown) => {
        console.error("[POST /api/repositories/deploy-recovery-series/sweep] release autopilot", error);
        return null;
      }),
      AUTOPILOT_WAIT_MS,
    );
    const completion = await withGithubApiFeature("release_completion_sweep", () => runReleaseCompletionSweep({ hostName })).catch((error: unknown) => {
      console.error("[POST /api/repositories/deploy-recovery-series/sweep] release completion", error);
      return null;
    });
    const developSync = await withGithubApiFeature("develop_sync_sweep", () => runDevelopSyncSweep()).catch((error: unknown) => {
      console.error("[POST /api/repositories/deploy-recovery-series/sweep] develop sync", error);
      return null;
    });
    const rcProduction = await withGithubApiFeature("rc_production_sweep", () => runRcProductionSweep()).catch((error: unknown) => {
      console.error("[POST /api/repositories/deploy-recovery-series/sweep] rc production", error);
      return null;
    });
    const autoPublish = await settleWithin(
      withGithubApiFeature("publish_flow", () => runAutoPublishSweep()).catch((error: unknown) => {
        console.error("[POST /api/repositories/deploy-recovery-series/sweep] auto publish", error);
        return null;
      }),
      AUTOPILOT_WAIT_MS,
    );
    const publications = await settleWithin(
      withGithubApiFeature("publish_flow", () => advanceActivePublications()).catch((error: unknown) => {
        console.error("[POST /api/repositories/deploy-recovery-series/sweep] publish flow", error);
        return null;
      }),
      AUTOPILOT_WAIT_MS,
    );
    const postRelease = await settleWithin(
      withGithubApiFeature("publish_flow", () => launchPostReleaseTasks({ hostName })).catch((error: unknown) => {
        console.error("[POST /api/repositories/deploy-recovery-series/sweep] post release launch", error);
        return null;
      }),
      AUTOPILOT_WAIT_MS,
    );
    return NextResponse.json(
      { ok: true, ...recovery, releaseAutopilot: autopilot, releaseCompletion: completion, developSync, rcProduction, autoPublish, publications, postRelease },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    console.error("[POST /api/repositories/deploy-recovery-series/sweep]", error);
    return NextResponse.json({ error: "sweep_failed" }, { status: 500 });
  }
}
