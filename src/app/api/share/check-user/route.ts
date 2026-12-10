import { NextResponse, type NextRequest } from "next/server";

import { loadDevelopmentSummary } from "@/lib/aide-development-summary-load";
import { authenticateShareToken } from "@/lib/share-token/auth";
import { buildSnoozeMap } from "@/lib/snooze";
import { buildWidgetCheckUser } from "@/lib/widget-check-user";

/** 端末側（`CheckUserAPI`）の打ち切り25秒より先に、「PRは不明」として返せる長さにする */
const PULL_REQUEST_TIMEOUT_MS = 10_000;

/**
 * iOSホーム画面の「確認待ち」ウィジェット（#6151）が読む一覧。**共有トークンで呼ぶ読み取り専用**で、
 * 材料はAIDE向けサマリ（#3999）と同じ読み取り（ジョブの起動・既読化・推論はしない）。
 */
export async function GET(request: NextRequest) {
  const user = await authenticateShareToken(request.headers.get("authorization"));
  if (!user) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const now = new Date();
  try {
    const loaded = await loadDevelopmentSummary({
      userId: user.id,
      userLogin: user.githubLogin,
      now,
      // 完了の集計は使わないので空の期間を渡す
      period: { from: now, to: now },
      includePullRequests: true,
      includeDeployEvidence: false,
      pullRequestTimeoutMs: PULL_REQUEST_TIMEOUT_MS,
    });
    const body = buildWidgetCheckUser({
      summary: loaded.summary,
      pullRequests: loaded.pullRequests,
      failedPullRequestRepositories: loaded.failedPullRequestRepositories,
      pullRequestSnoozes: buildSnoozeMap(loaded.pullRequestSnoozes),
      now,
    });
    return NextResponse.json(body, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error("[share check-user] 確認待ちを集計できませんでした", error);
    return NextResponse.json({ error: "unavailable" }, { status: 503 });
  }
}
