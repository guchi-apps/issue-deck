import { NextResponse, type NextRequest } from "next/server";

import { authorizeDispatch, rejectForeignDispatchHost } from "@/lib/dispatch/dispatch-auth";
import { parseDispatchHostName, parseDispatchTarget } from "@/lib/dispatch/dispatch-job";
import { parseSecretKey, parseSecretPurpose, parseSecretRef } from "@/lib/dispatch/secret-input";
import { requestSecretInput, takeSecretValue } from "@/lib/dispatch/secret-input-run";
import { previewModeGuard } from "@/lib/preview-mode";

/**
 * 秘密値の入力（#6452）の、ローカルのホスト側の受け口。認証は`DISPATCH_SECRET`。
 *
 * - `request`: 実装セッションが入力を依頼する（`scripts/request-secret-input.sh`）
 * - `take`: `SECRET_PROVISION`ジョブを取ったホストが値を受け取る（`scripts/run-secret-provision.sh`）。
 *   **値を返すのはここだけで、1回しか返さない**
 */
function json(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

export async function POST(request: NextRequest) {
  const guard = previewModeGuard();
  if (guard) return guard;
  const auth = await authorizeDispatch(request.headers.get("authorization"));
  if (auth === "not_configured") return json({ error: "not_configured" }, 503);
  if (auth === "unauthorized") return json({ error: "unauthorized" }, 401);

  const payload = await request.json().catch(() => null);
  try {
    if (payload?.action === "take") {
      const host = parseDispatchHostName(payload.host);
      const jobId = typeof payload.jobId === "string" && /^[a-z0-9]{8,32}$/.test(payload.jobId) ? payload.jobId : null;
      if (!host || !jobId) return json({ error: "invalid_request" }, 400);
      const foreign = await rejectForeignDispatchHost(request.headers.get("authorization"), host);
      if (foreign) return foreign;
      const handover = await takeSecretValue({ jobId, host });
      return handover ? json(handover) : json({ error: "not_available" }, 409);
    }
    if (payload?.action === "request") {
      const target = parseDispatchTarget(payload.repository, payload.issue);
      const key = parseSecretKey(payload.key);
      const purpose = parseSecretPurpose(payload.purpose);
      const ref = parseSecretRef(payload.ref);
      if (!target || !key || !purpose || !ref) {
        return json({ error: "invalid_request", message: "リポジトリ・Issue番号・キー名・用途・ブランチの形式を確かめてください。" }, 400);
      }
      const result = await requestSecretInput({ ...target, key, purpose, ref });
      if (!result.ok) return json({ error: "rejected", message: result.message }, result.status);
      return json({ ok: true, id: result.id });
    }
    return json({ error: "invalid_request" }, 400);
  } catch (error) {
    console.error("[POST /api/dispatch/sessions/secret-input]", error);
    return json({ error: "failed", message: "処理に失敗しました。" }, 500);
  }
}
