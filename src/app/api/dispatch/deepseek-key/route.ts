import { NextResponse, type NextRequest } from "next/server";

import { areAllRepositoriesPublic, readDeepSeekKey } from "@/lib/claude/deepseek";
import { authorizeDispatch } from "@/lib/dispatch/dispatch-auth";
import { parseRepositoryFullName } from "@/lib/local-session";
import { loadReviewDeepSeekSetting } from "@/lib/review-deepseek-server";
import { REVIEW_DEEPSEEK_OFF } from "@/lib/review-deepseek";

/**
 * サブPCのレビュー（`scripts/lib/deepseek-review.sh`）がDeepSeekのAPIキーを受け取る口（#6290）。
 *
 * **鍵を返すのは、渡されたリポジトリがすべて公開だと確かめられたときだけ。** 全体レビューは連携資料の
 * 取得元も含めて渡す。設定が「使わない」のとき・1件でも非公開か判定できないときは鍵を返さない
 * （`allowed: false`）。認証は`DISPATCH_SECRET`（`POST /api/dispatch/claim`と同じ）。
 */
const MAX_REPOSITORIES = 30;

export async function GET(request: NextRequest) {
  const auth = authorizeDispatch(request.headers.get("authorization"));
  if (auth === "not_configured") {
    return NextResponse.json({ error: "not_configured" }, { status: 503 });
  }
  if (auth === "unauthorized") {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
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

  const noStore = { headers: { "Cache-Control": "no-store" } };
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
