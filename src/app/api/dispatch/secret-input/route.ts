import { NextResponse, type NextRequest } from "next/server";

import { requireUserId } from "@/lib/auth-user";
import { canAccessRepository } from "@/lib/dispatch/repository-access";
import { validateSecretValue } from "@/lib/dispatch/secret-input";
import {
  cancelSecretInput,
  findSecretInputTarget,
  notifySecretRegistered,
  submitSecretInput,
} from "@/lib/dispatch/secret-input-run";
import { previewModeGuard } from "@/lib/preview-mode";

/**
 * 秘密値の入力（#6452）の、画面からの操作。ログインとリポジトリの連携で認証する。
 *
 * - `submit`: 値を送る。**応答にもログにも値を出さない**
 * - `cancel`: 依頼を取り消す
 * - `notify`: 登録済みであることを、固定の1行でもう一度セッションへ知らせる（本文は受け取らない）
 */
function json(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

export async function POST(request: NextRequest) {
  const guard = previewModeGuard();
  if (guard) return guard;
  const userId = await requireUserId();
  if (!userId) return json({ error: "unauthorized" }, 401);

  const payload = await request.json().catch(() => null);
  const id = typeof payload?.id === "string" ? payload.id : "";
  const action = payload?.action;
  if (!id || (action !== "submit" && action !== "cancel" && action !== "notify")) {
    return json({ error: "invalid_request" }, 400);
  }

  try {
    const target = await findSecretInputTarget(id);
    if (!target || !(await canAccessRepository(userId, target.repositoryFullName))) {
      return json({ error: "not_found", message: "依頼が見つかりません。" }, 404);
    }
    if (action === "submit") {
      const checked = validateSecretValue(payload.value);
      if (!checked.ok) return json({ error: "invalid_value", message: checked.message }, 400);
      const result = await submitSecretInput({ id, userId, value: checked.value, replace: payload.replace === true });
      return result.ok ? json({ ok: true }) : json({ error: "rejected", message: result.message }, result.status);
    }
    const result = action === "cancel" ? await cancelSecretInput(id, userId) : await notifySecretRegistered(target, userId);
    return result.ok ? json({ ok: true }) : json({ error: "rejected", message: result.message }, result.status);
  } catch (error) {
    console.error(`[POST /api/dispatch/secret-input] ${action}に失敗しました`, error);
    return json({ error: "failed", message: "処理に失敗しました。" }, 500);
  }
}
