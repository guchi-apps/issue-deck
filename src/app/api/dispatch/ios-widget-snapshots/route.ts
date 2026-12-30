import { NextResponse, type NextRequest } from "next/server";

import { authorizeDispatch, rejectForeignDispatchHost } from "@/lib/dispatch/dispatch-auth";
import { parseDispatchHostName } from "@/lib/dispatch/dispatch-job";
import { saveIosWidgetSnapshotUpload } from "@/lib/ios-widget-snapshot-jobs";

/**
 * iOSウィジェットの実描画（#6025）の画像を受け取る。呼ぶのはpollerが起こす`scripts/run-ios-widget-snapshot.sh`だけで、
 * 認証はpollerと同じ`DISPATCH_SECRET`。本文は`{jobId, host, commitSha, manifest, images: {ファイル名: base64}}`。
 * ジョブの完了（`succeeded`）はランナーがこの後に`POST /api/dispatch/report`で報告する。
 */
const JOB_ID = /^[a-z0-9]{8,32}$/;
const COMMIT_SHA = /^[0-9a-f]{40}$/;
/** リクエスト本文全体の上限。ランナー（`scripts/run-ios-widget-snapshot.sh`の`MAX_PAYLOAD_BYTES`）の既定とそろえる。 */
const MAX_PAYLOAD_BYTES = 9_000_000;

function json(body: unknown, init?: ResponseInit) {
  return NextResponse.json(body, { ...init, headers: { "Cache-Control": "no-store", ...init?.headers } });
}

export async function POST(request: NextRequest) {
  const auth = await authorizeDispatch(request.headers.get("authorization"));
  if (auth === "not_configured") return json({ error: "not_configured" }, { status: 503 });
  if (auth === "unauthorized") return json({ error: "unauthorized" }, { status: 401 });

  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_PAYLOAD_BYTES) {
    return json({ error: "payload_too_large" }, { status: 413 });
  }
  const text = await request.text().catch(() => null);
  if (text === null) return json({ error: "invalid_request" }, { status: 400 });
  // Content-Lengthが無い・偽られている場合に備えて、実際の本文の大きさでも確かめる
  if (Buffer.byteLength(text) > MAX_PAYLOAD_BYTES) {
    return json({ error: "payload_too_large" }, { status: 413 });
  }
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = null;
  }
  const payload = parsed as Record<string, unknown> | null;
  const jobId = typeof payload?.jobId === "string" ? payload.jobId : "";
  const host = parseDispatchHostName(payload?.host);
  const commitSha = typeof payload?.commitSha === "string" ? payload.commitSha : "";
  const images = payload?.images;
  if (!JOB_ID.test(jobId) || !host || !COMMIT_SHA.test(commitSha) || !images || typeof images !== "object" || Array.isArray(images)) {
    return json({ error: "invalid_request" }, { status: 400 });
  }
  const foreign = await rejectForeignDispatchHost(request.headers.get("authorization"), host);
  if (foreign) return foreign;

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
