import { NextResponse } from "next/server";

import { requireUserId } from "@/lib/auth-user";
import { withGithubApiFeature } from "@/lib/github/api-usage";
import { fetchPullRequestListForUser } from "@/lib/pull-request-list-fetch";
import { repositoryStreamResponse } from "@/lib/repository-stream";
import type {
  PullRequestListScope,
  PullRequestListStreamChunk,
  PullRequestListStreamDone,
} from "@/types/pull-request";

export function GET(request: Request) {
  return withGithubApiFeature("pull_request_list", () => handleGET(request));
}

async function handleGET(request: Request) {
  const userId = await requireUserId();
  if (!userId) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  // 既定はマージ待ち（open）のみ。`scope=all`のときだけクローズ済みも足す（#1312）。
  const { searchParams } = new URL(request.url);
  const scope: PullRequestListScope = searchParams.get("scope") === "all" ? "all" : "open";

  // `stream=1`は、取れたリポジトリから順に返す（#6700。公開画面の初回取得が使う）
  if (searchParams.get("stream") === "1") {
    return repositoryStreamResponse<PullRequestListStreamChunk, PullRequestListStreamDone>(
      async (send) => {
        const { fetchedAt, failedRepositories } = await fetchPullRequestListForUser(userId, scope, send);
        return { fetchedAt, failedRepositories };
      },
    );
  }

  return NextResponse.json(await fetchPullRequestListForUser(userId, scope));
}
