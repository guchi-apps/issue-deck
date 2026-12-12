import { NextResponse, type NextRequest } from "next/server";

import { requireUserId } from "@/lib/auth-user";
import { db } from "@/lib/db";
import { withGithubApiFeature } from "@/lib/github/api-usage";
import { parsePrivacyScanCursor, runPrivacyScanStep } from "@/lib/privacy/scan";

/**
 * 既存のIssue・コメントの一括点検を1歩進める（#6212）。画面がリポジトリごとに`next`が
 * nullになるまで呼び直す。公開リポジトリだけが対象で、GitHubへは読むだけ。
 */
export function POST(request: NextRequest) {
  return withGithubApiFeature("privacy_scan", () => handlePOST(request));
}

async function handlePOST(request: NextRequest) {
  const userId = await requireUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const payload = await request.json().catch(() => null);
  const repositoryFullName = payload?.repositoryFullName;
  const cursor = parsePrivacyScanCursor(payload?.cursor);
  if (typeof repositoryFullName !== "string" || !cursor) {
    return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  }
  const repository = await db.repository.findFirst({
    where: {
      fullName: repositoryFullName,
      archived: false,
      installation: { userInstallations: { some: { userId } } },
    },
    select: { id: true, fullName: true, private: true, installation: { select: { installationId: true } } },
  });
  if (!repository) return NextResponse.json({ error: "not_found" }, { status: 404 });
  if (repository.private) return NextResponse.json({ error: "private_repository" }, { status: 400 });

  try {
    const step = await runPrivacyScanStep(
      { id: repository.id, fullName: repository.fullName, installationId: repository.installation.installationId },
      cursor,
    );
    return NextResponse.json(step);
  } catch (error) {
    console.error("[privacy/scan] 一括点検に失敗しました", repositoryFullName, error);
    return NextResponse.json({ error: "scan_failed" }, { status: 502 });
  }
}
