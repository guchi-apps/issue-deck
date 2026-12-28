import { NextResponse, type NextRequest } from "next/server";

import { requireUserId } from "@/lib/auth-user";
import { db } from "@/lib/db";
import { withGithubApiFeature } from "@/lib/github/api-usage";
import { getInstallationToken } from "@/lib/github/app-auth";
import { fetchPullRequestRollup } from "@/lib/github/check-rollup";

/**
 * PR1件のCIのチェック一覧を返す（公開画面の「CI」の内訳。#6537）。
 * GraphQL 1回だけで、画面で内訳を開いている間だけ呼ばれる。
 */
export function GET(request: NextRequest) {
  return withGithubApiFeature("workflow_run_progress", () => handleGET(request));
}

async function handleGET(request: NextRequest) {
  const userId = await requireUserId();
  if (!userId) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const { searchParams } = new URL(request.url);
  const owner = searchParams.get("owner");
  const repo = searchParams.get("repo");
  const number = Number(searchParams.get("number"));
  if (!owner || !repo || !Number.isSafeInteger(number) || number <= 0) {
    return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  }

  const repository = await db.repository.findFirst({
    where: {
      fullName: `${owner}/${repo}`,
      installation: { userInstallations: { some: { userId } } },
    },
    include: { installation: true },
  });
  if (!repository) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  try {
    const token = await getInstallationToken(repository.installation.installationId);
    const { rollup } = await fetchPullRequestRollup(owner, repo, number, token);
    // 取得できなかったのを「チェック無し」と返さない
    if (!rollup) return NextResponse.json({ error: "github_api_error" }, { status: 502 });
    return NextResponse.json({ ciChecks: rollup.ciChecks });
  } catch (error) {
    console.error(`[GET /api/pull-requests/checks] ${owner}/${repo}#${number}:`, error);
    return NextResponse.json({ error: "github_api_error" }, { status: 502 });
  }
}
