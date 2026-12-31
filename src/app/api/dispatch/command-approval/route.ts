import { NextResponse, type NextRequest } from "next/server";

import { getCurrentUser } from "@/lib/auth-user";
import { describeCommandApprovalRejection, parseCommandApprovalDecision } from "@/lib/dispatch/command-approval";
import { decideCommandApproval, revokeCommandPlan } from "@/lib/dispatch/command-approvals";
import { canAccessCommandApproval } from "@/lib/dispatch/repository-access";
import { previewModeGuard } from "@/lib/preview-mode";

/**
 * 手作業セッションのコマンドを、画面から許可・却下する入口（#6678）。
 *
 * **効くのはその1回の呼び出しだけ**で、以後の同じコマンドも改めて承認が要る。操作の一覧（#6760）では、
 * `itemIds`で選んだ操作だけが、書かれた回数まで承認済みになる（`revoke`で残りを取り消す）。端末へキーは送らず、
 * 待っているフックが結論を受け取る。Issueコメントにも残さない（コマンドは公開しない）。
 */
export async function POST(request: NextRequest) {
  const guarded = previewModeGuard();
  if (guarded) return guarded;

  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const payload = await request.json().catch(() => null);
  const id = typeof payload?.id === "string" ? payload.id : null;
  const revoke = payload?.decision === "revoke";
  const decision = parseCommandApprovalDecision(payload?.decision);
  if (!id || !(decision || revoke)) return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  if (!(await canAccessCommandApproval(user.id, id))) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  if (!decision) {
    await revokeCommandPlan(id);
    return NextResponse.json({ ok: true });
  }
  const itemIds = Array.isArray(payload?.itemIds)
    ? payload.itemIds.filter((itemId: unknown): itemId is string => typeof itemId === "string").slice(0, 100)
    : undefined;
  const result = await decideCommandApproval({ id, decision, decidedByUserId: user.id, itemIds });
  if (!result.ok) {
    return NextResponse.json(
      { error: result.rejection, message: describeCommandApprovalRejection(result.rejection) },
      { status: 409 },
    );
  }
  return NextResponse.json({ approval: result.approval });
}
