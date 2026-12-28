import { NextResponse, type NextRequest } from "next/server";

import { getCurrentUser } from "@/lib/auth-user";
import { withGithubApiFeature } from "@/lib/github/api-usage";
import { ensureInitialSetupIssue } from "@/lib/github/initial-setup-issue";
import { withUserGithubToken } from "@/lib/github/with-user-github-token";
import { collectWorkflowTags } from "@/lib/github/workflow-tags";
import { previewModeGuard } from "@/lib/preview-mode";

/**
 * 写し元のcallerが無いリポジトリへ、初回導入のIssueを1件作る（#6578）。
 *
 * **対象はサーバー側で確かめ直す**（画面から来たリポジトリ名をそのまま起票先にしない）。
 */
export function POST(request: NextRequest) {
  const guard = previewModeGuard();
  if (guard) return guard;
  return withGithubApiFeature("workflow_tags", () => handlePOST(request));
}

async function handlePOST(request: NextRequest) {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const payload = await request.json().catch(() => null);
  const repository = typeof payload?.repository === "string" ? payload.repository : "";
  if (!repository) {
    return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  }

  const overview = await collectWorkflowTags(user.id);
  if (!overview.repositories.some((s) => s.fullName === repository && s.needsInitialSetup)) {
    return NextResponse.json(
      { error: "not_target", message: "このリポジトリは初回設定の対象ではありません。" },
      { status: 409 },
    );
  }

  const result = await withUserGithubToken(user, "POST /api/workflow-tags/initial-setup", (token) =>
    ensureInitialSetupIssue(repository, token),
  );
  if ("errorResponse" in result) return result.errorResponse;
  return NextResponse.json(result.value);
}
