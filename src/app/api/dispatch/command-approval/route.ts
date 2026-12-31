import { NextResponse, type NextRequest } from "next/server";

import { getCurrentUser } from "@/lib/auth-user";
import { describeCommandApprovalRejection, parseCommandApprovalDecision } from "@/lib/dispatch/command-approval";
import { decideCommandApproval } from "@/lib/dispatch/command-approvals";
import { canAccessCommandApproval } from "@/lib/dispatch/repository-access";
import { previewModeGuard } from "@/lib/preview-mode";

/**
 * 手作業セッションのコマンドを、画面から許可・却下する入口（#6678）。
 *
 * **効くのはその1回の呼び出しだけ**で、以後の同じコマンドも改めて承認が要る。端末へキーは送らず、
 * 待っているフックが結論を受け取る。Issueコメントにも残さない（コマンドは公開しない）。
 */
export async function POST(request: NextRequest) {
  const guarded = previewModeGuard();
  if (guarded) return guarded;

  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const payload = await request.json().catch(() => null);
  const id = typeof payload?.id === "string" ? payload.id : null;
  const decision = parseCommandApprovalDecision(payload?.decision);
  if (!id || !decision) return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  if (!(await canAccessCommandApproval(user.id, id))) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  const result = await decideCommandApproval({ id, decision, decidedByUserId: user.id });
  if (!result.ok) {
    return NextResponse.json(
      { error: result.rejection, message: describeCommandApprovalRejection(result.rejection) },
      { status: 409 },
    );
  }
  return NextResponse.json({ approval: result.approval });
}
