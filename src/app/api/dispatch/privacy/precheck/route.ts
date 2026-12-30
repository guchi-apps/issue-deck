import { NextResponse, type NextRequest } from "next/server";

import { db } from "@/lib/db";
import { authorizeDispatch } from "@/lib/dispatch/dispatch-auth";
import { inspectPrivacy, isPrivacyHit } from "@/lib/privacy/check";
import { privacyTermCategoryLabel } from "@/lib/privacy/match";
import { parsePrivacyPrecheckPayload } from "@/lib/privacy/precheck";

/**
 * リモートセッションの起票前の点検（#6225）。サブPCのClaude Codeが`gh issue create`などを
 * 実行する直前に、`PreToolUse`フック（`scripts/privacy-gh-precheck-hook.sh`）がコマンド文字列
 * （と`--body-file`の中身）を送ってくる。判定はIssue作成画面と同じ`inspectPrivacy`。
 *
 * **語も抜粋もホストへ返さない**（#6213と同じ）。返すのは分類・件数・AIの確率だけで、フックは
 * それを根拠に書き手へ確認を求める（作成するかは本人が決める）。抜粋は本文の一部＝該当した語を
 * 含むため、フックの出力（Claude Codeの転記）へ残さない。
 *
 * 公開リポジトリ以外（未登録・非公開）は`checked: false`で返し、点検しない。記録（`PrivacyFinding`）
 * は作らない——作成されればWebhookの投稿時の点検が記録する。認証は`DISPATCH_SECRET`。
 */
export async function POST(request: NextRequest) {
  const auth = await authorizeDispatch(request.headers.get("authorization"));
  if (auth === "not_configured") return NextResponse.json({ error: "not_configured" }, { status: 503 });
  if (auth === "unauthorized") return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const payload = parsePrivacyPrecheckPayload(await request.json().catch(() => null));
  if (!payload) return NextResponse.json({ error: "invalid_request" }, { status: 400 });

  const repository = await db.repository.findFirst({
    where: { fullName: payload.repositoryFullName },
    select: { private: true },
  });
  if (!repository) return NextResponse.json({ checked: false, reason: "not_registered", hit: false });
  if (repository.private) return NextResponse.json({ checked: false, reason: "private", hit: false });

  const inspection = await inspectPrivacy(payload.text);
  return NextResponse.json(
    {
      checked: true,
      hit: isPrivacyHit(inspection),
      termMatches: inspection.termMatches.map((match) => ({
        category: match.category,
        categoryLabel: privacyTermCategoryLabel(match.category),
        count: match.count,
      })),
      aiProbability: inspection.aiProbability,
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
