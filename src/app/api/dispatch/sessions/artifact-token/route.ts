import { NextResponse, type NextRequest } from "next/server";

import { issueArtifactToken } from "@/lib/dispatch/artifact-token";
import { authorizeDispatch } from "@/lib/dispatch/dispatch-auth";
import { parseDispatchTarget } from "@/lib/dispatch/dispatch-job";

/** 起動スクリプトが、セッションへ渡す成果物登録用の値を受け取る（#6617） */
export async function POST(request: NextRequest) {
  const auth = await authorizeDispatch(request.headers.get("authorization"));
  if (auth === "not_configured") return NextResponse.json({ error: "not_configured" }, { status: 503 });
  if (auth === "unauthorized") return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const payload = await request.json().catch(() => null);
  const target = parseDispatchTarget(payload?.repository, payload?.issue);
  if (!target) return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  return NextResponse.json(issueArtifactToken(process.env.DISPATCH_SECRET!, target));
}
