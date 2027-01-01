import { NextResponse, type NextRequest } from "next/server";

import { actionsAuthStatusCode, authorizeActionsCall } from "@/lib/actions-auth";
import { resolveAuthorTrust } from "@/lib/dispatch/author-trust";

/**
 * develop向けPRを実装したモデルを信頼してよいかを返す（#6782）。呼ぶのは
 * `reusable-claude-review-develop.yml`の`risk-check`。
 *
 * リクエスト: `{ "repository": "owner/name", "issueNumber": 123 | null }`
 * レスポンス: `{ "trust": "trusted" | "untrusted", "reason": "…" }`
 */
export async function POST(request: NextRequest) {
  const auth = await authorizeActionsCall(request.headers.get("authorization"), "pr-author-trust");
  if (auth.status !== "ok") {
    return NextResponse.json({ error: auth.status }, { status: actionsAuthStatusCode(auth.status) });
  }
  const payload = await request.json().catch(() => null);
  const repositoryFullName = payload?.repository;
  const issueNumber = payload?.issueNumber;
  if (
    typeof repositoryFullName !== "string" ||
    repositoryFullName.length > 191 ||
    !/^[A-Za-z0-9][\w.-]*\/(?!\.{1,2}$)[\w.-]+$/.test(repositoryFullName) ||
    !(issueNumber === null || (Number.isSafeInteger(issueNumber) && issueNumber > 0))
  ) {
    return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  }
  if (!auth.permits(repositoryFullName)) {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }
  return NextResponse.json(await resolveAuthorTrust(repositoryFullName, issueNumber), {
    headers: { "Cache-Control": "no-store" },
  });
}
