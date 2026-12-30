import { NextResponse, type NextRequest } from "next/server";

import { areAllRepositoriesPublic, readDeepSeekKey } from "@/lib/claude/deepseek";
import { authorizeDispatch } from "@/lib/dispatch/dispatch-auth";
import { parseRepositoryFullName } from "@/lib/local-session";
import { REVIEW_DEEPSEEK_OFF } from "@/lib/review-deepseek";
import { loadReviewDeepSeekSetting } from "@/lib/review-deepseek-server";

/**
 * DeepSeekのAPIキーを渡す口。認証は`DISPATCH_SECRET`（`POST /api/dispatch/claim`と同じ）。
 * **鍵を返すのは、渡されたリポジトリがすべて公開だと確かめられたときだけ。**
 *
 * - `repositories=<a/b,c/d>`（#6290）: サブPCのレビュー（`scripts/lib/deepseek-review.sh`）。連携資料の
 *   取得元も含めて渡す。設定が「使わない」のときは鍵を返さない（`allowed: false`）
 * - `repository=<owner/repo>`（#6289）: ローカルの実装セッション（`scripts/lib/deepseek-session.sh`）。
 *   起動のたびに受け取り、ホストへ鍵を置かない。公開でなければ403、鍵が無ければ503
 */
const MAX_REPOSITORIES = 30;

export async function GET(request: NextRequest) {
  const auth = await authorizeDispatch(request.headers.get("authorization"));
  if (auth === "not_configured") {
    return NextResponse.json({ error: "not_configured" }, { status: 503 });
  }
  if (auth !== "ok") {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const noStore = { headers: { "Cache-Control": "no-store" } };
  const single = request.nextUrl.searchParams.get("repository")?.trim() ?? "";
  if (single !== "") {
    if (parseRepositoryFullName(single) === null) {
      return NextResponse.json({ error: "invalid_request" }, { status: 400 });
    }
    if (!(await areAllRepositoriesPublic([single]))) {
      return NextResponse.json(
        { error: "private_repository", message: "DeepSeekは公開リポジトリでだけ使えます" },
        { status: 403, ...noStore },
      );
    }
    const sessionKey = await readDeepSeekKey();
    if (!sessionKey) {
      return NextResponse.json(
        { error: "key_not_configured", message: "共有トークンDEEPSEEK_API_KEYが登録されていません" },
        { status: 503, ...noStore },
      );
    }
    return NextResponse.json({ key: sessionKey }, noStore);
  }

  const raw = request.nextUrl.searchParams.get("repositories") ?? "";
  const names = [...new Set(raw.split(",").map((name) => name.trim()).filter((name) => name !== ""))];
  if (
    names.length === 0 ||
    names.length > MAX_REPOSITORIES ||
    !names.every((name) => parseRepositoryFullName(name) !== null)
  ) {
    return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  }

  const setting = await loadReviewDeepSeekSetting();
  if (setting.model === REVIEW_DEEPSEEK_OFF) {
    return NextResponse.json({ allowed: false, reason: "disabled" }, noStore);
  }
  if (!(await areAllRepositoriesPublic(names))) {
    return NextResponse.json({ allowed: false, reason: "not_public" }, noStore);
  }
  const key = await readDeepSeekKey();
  if (!key) {
    return NextResponse.json({ allowed: false, reason: "no_key" }, noStore);
  }
  return NextResponse.json({ allowed: true, key }, noStore);
}
