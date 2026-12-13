import { NextResponse, type NextRequest } from "next/server";

import { areAllRepositoriesPublic, DEEPSEEK_TOKEN_NAME } from "@/lib/claude/deepseek";
import { authorizeDispatch } from "@/lib/dispatch/dispatch-auth";
import { parseRepositoryFullName } from "@/lib/local-session";
import { readSharedTokenValue } from "@/lib/shared-token-reader";

/**
 * ローカルの実装セッションをDeepSeekで起動するときに、`scripts/run-issue-session.sh`がAPIキーを
 * 受け取る口（#6289。`docs/deepseek.md`）。
 *
 * **キーはホストに置かない。** 共有トークン`DEEPSEEK_API_KEY`を正とし、起動のたびにここから受け取って
 * そのセッションの環境変数にだけ渡す（`SHARED_TOKEN_API_SECRET`をホストへ配ると、他の共有トークンまで
 * 読めるようになるため、それは使わない）。
 *
 * **公開リポジトリが対象のときだけ返す。** 判定は`areAllRepositoriesPublic`（DBとGitHubの両方を見る）。
 * 認証は共有シークレット`DISPATCH_SECRET`（`POST /api/dispatch/claim`と同じ）。
 */
export async function GET(request: NextRequest) {
  const auth = authorizeDispatch(request.headers.get("authorization"));
  if (auth === "not_configured") {
    return NextResponse.json({ error: "not_configured" }, { status: 503 });
  }
  if (auth === "unauthorized") {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const repository = request.nextUrl.searchParams.get("repository")?.trim() ?? "";
  if (parseRepositoryFullName(repository) === null) {
    return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  }
  if (!(await areAllRepositoriesPublic([repository]))) {
    return NextResponse.json(
      { error: "private_repository", message: "DeepSeekは公開リポジトリでだけ使えます" },
      { status: 403, headers: { "Cache-Control": "no-store" } },
    );
  }

  const key = await readSharedTokenValue(DEEPSEEK_TOKEN_NAME);
  if (!key) {
    return NextResponse.json(
      { error: "key_not_configured", message: `共有トークン${DEEPSEEK_TOKEN_NAME}が登録されていません` },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }
  return NextResponse.json({ key }, { headers: { "Cache-Control": "no-store" } });
}
