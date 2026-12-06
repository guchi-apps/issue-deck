import { NextResponse, type NextRequest } from "next/server";

import { authorizeDispatch } from "@/lib/dispatch/dispatch-auth";
import { parseDispatchHostName } from "@/lib/dispatch/dispatch-job";
import { saveIosWidgetSnapshotUpload } from "@/lib/ios-widget-snapshot-jobs";

/**
 * iOSウィジェットの実描画（#6025）の画像を受け取る。呼ぶのはpollerが起こす`scripts/run-ios-widget-snapshot.sh`だけで、
 * 認証はpollerと同じ`DISPATCH_SECRET`。本文は`{jobId, host, commitSha, manifest, images: {ファイル名: base64}}`。
 * ジョブの完了（`succeeded`）はランナーがこの後に`POST /api/dispatch/report`で報告する。
 */
const JOB_ID = /^[a-z0-9]{8,32}$/;
const COMMIT_SHA = /^[0-9a-f]{40}$/;

function json(body: unknown, init?: ResponseInit) {
  return NextResponse.json(body, { ...init, headers: { "Cache-Control": "no-store", ...init?.headers } });
}

export async function POST(request: NextRequest) {
  const auth = authorizeDispatch(request.headers.get("authorization"));
  if (auth === "not_configured") return json({ error: "not_configured" }, { status: 503 });
  if (auth === "unauthorized") return json({ error: "unauthorized" }, { status: 401 });

  const payload = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  const jobId = typeof payload?.jobId === "string" ? payload.jobId : "";
  const host = parseDispatchHostName(payload?.host);
  const commitSha = typeof payload?.commitSha === "string" ? payload.commitSha : "";
  const images = payload?.images;
  if (!JOB_ID.test(jobId) || !host || !COMMIT_SHA.test(commitSha) || !images || typeof images !== "object" || Array.isArray(images)) {
    return json({ error: "invalid_request" }, { status: 400 });
  }

  try {
    const result = await saveIosWidgetSnapshotUpload({
      jobId,
      host,
      commitSha,
      manifest: payload?.manifest,
      images: images as Record<string, unknown>,
    });
    if (!result.ok) return json({ error: result.error, message: result.message }, { status: result.status });
    return json({ ok: true, saved: result.saved, skipped: result.skipped });
  } catch (error) {
    console.error(`[POST /api/dispatch/ios-widget-snapshots] ${jobId}:`, error);
    return json({ error: "save_failed" }, { status: 500 });
  }
}
