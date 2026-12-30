import { NextResponse, type NextRequest } from "next/server";

import { getCurrentUser } from "@/lib/auth-user";
import { db } from "@/lib/db";
import { REVIEW_FIX_NOTE_MAX_LENGTH } from "@/lib/dispatch/review-fix-session";
import { requestReviewFixSession } from "@/lib/dispatch/review-fix-session-request";
import { withGithubApiFeature } from "@/lib/github/api-usage";
import { getInstallationToken } from "@/lib/github/app-auth";
import { GithubApiError } from "@/lib/github/issues-api";
import { githubApiErrorMessage } from "@/lib/github/network-error";
import { previewModeGuard } from "@/lib/preview-mode";

export function POST(request: NextRequest) {
  const guard = previewModeGuard();
  if (guard) return guard;
  return withGithubApiFeature("pull_request_review_fix_session", () => handlePOST(request));
}

/**
 * PRのレビュー指摘を、元Issueのセッションで直させる（#5493。設計は`review-fix-session.ts`）。
 *
 * **押すのは人で、セッションへ流す本文は受け取らない。** 受け取るのは対象PRと、Issueコメントへ
 * 足す任意の方針メモだけ。依頼コメントの文面はサーバーが作り、動いているセッションへは固定の
 * 1行（`REVIEW_FIX_SESSION_INSTRUCTION`）しか送らない（`docs/multi-agent/gates.md`の
 * 「固定文面を1クリックで送る」）。
 *
 * 順序は**コメント投稿 → ジョブ投入**。起動・再開ではセッションが起動時にIssueのコメントを読むため、
 * 先に投稿しておかないと依頼が載らない。ジョブを積めなかったら依頼へ失敗の印を付け、PR詳細を
 * 「中断」表示（再送できる）にする。
 *
 * **`00.check-user`はここでは外さない。** 動いているセッションへの1行は、届いた（`succeeded`の
 * 報告）時点で`POST /api/dispatch/report`が`01.check-merge`まで外す。再開・起動は既存の
 * 「セッションを復旧」と同じくラベルを触らない（`11.local`だけ付ける）。
 */
async function handlePOST(request: NextRequest) {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const payload: { owner?: unknown; repo?: unknown; number?: unknown; note?: unknown } = await request
    .json()
    .catch(() => ({}));
  const { owner, repo, number, note } = payload;
  if (
    typeof owner !== "string" ||
    !owner ||
    typeof repo !== "string" ||
    !repo ||
    typeof number !== "number" ||
    !Number.isInteger(number) ||
    number <= 0 ||
    (note !== undefined && typeof note !== "string") ||
    (typeof note === "string" && note.length > REVIEW_FIX_NOTE_MAX_LENGTH)
  ) {
    return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  }
  const repositoryFullName = `${owner}/${repo}`;

  const repository = await db.repository.findFirst({
    where: { fullName: repositoryFullName, installation: { userInstallations: { some: { userId: user.id } } } },
    include: { installation: true },
  });
  if (!repository) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  try {
    const token = await getInstallationToken(repository.installation.installationId);
    const result = await requestReviewFixSession({
      owner,
      repo,
      number,
      note: typeof note === "string" ? note : "",
      token,
      user,
    });
    if (!result.ok) {
      return NextResponse.json(
        { error: result.error, message: result.message },
        { status: result.status, headers: { "Cache-Control": "no-store" } },
      );
    }
    return NextResponse.json(result, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof GithubApiError && error.status === 404) {
      return NextResponse.json({ error: "not_found" }, { status: 404 });
    }
    console.error(`[POST /api/pull-requests/review-fix-session] ${repositoryFullName}#${number}:`, error);
    return NextResponse.json({ error: "github_api_error", message: githubApiErrorMessage(error) }, { status: 502 });
  }
}
