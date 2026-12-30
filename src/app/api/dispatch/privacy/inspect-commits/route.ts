import { NextResponse, type NextRequest } from "next/server";

import { db } from "@/lib/db";
import { authorizeDispatch } from "@/lib/dispatch/dispatch-auth";
import { inspectCommitPatch, type CommitScanMode } from "@/lib/privacy/commit-scan";

/**
 * コミットに伏せたい語が入っていないかを照合する受け口（#6213）。
 *
 * 送るのはホストのpre-pushフック（`mode=push`）と履歴の一括点検（`mode=history`）で、本文は
 * `git log -p`の出力そのもの（形式は`src/lib/privacy/git-log.ts`）。**語はホストへ返さない**——
 * 返すのは場所・分類・伏せ字だけ（`inspectCommitPatch`）。
 *
 * 公開リポジトリ以外（未登録・非公開）は`checked: false`で返し、照合しない。ホスト側は
 * その場合pushを止めない。
 *
 * 認証は他のホスト向けの受け口と同じ`DISPATCH_SECRET`。GitHubへは何も書かない。
 */

/** 1回で受け取る本文の上限。履歴の一括点検はコミットを区切って送る */
const MAX_BODY_BYTES = 16 * 1024 * 1024;

const REPOSITORY_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

function parseMode(value: string | null): CommitScanMode | null {
  return value === "push" || value === "history" ? value : null;
}

export async function POST(request: NextRequest) {
  const auth = await authorizeDispatch(request.headers.get("authorization"));
  if (auth === "not_configured") return NextResponse.json({ error: "not_configured" }, { status: 503 });
  if (auth === "unauthorized") return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const repositoryFullName = request.nextUrl.searchParams.get("repository") ?? "";
  const mode = parseMode(request.nextUrl.searchParams.get("mode"));
  if (!REPOSITORY_PATTERN.test(repositoryFullName) || !mode) {
    return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  }
  const declaredLength = Number(request.headers.get("content-length") ?? "0");
  if (declaredLength > MAX_BODY_BYTES) return NextResponse.json({ error: "too_large" }, { status: 413 });
  const raw = await request.text();
  if (Buffer.byteLength(raw) > MAX_BODY_BYTES) return NextResponse.json({ error: "too_large" }, { status: 413 });

  // remoteのURLの大文字小文字の違いは、MySQLの照合順序（_ci）が吸収する
  const repository = await db.repository.findFirst({
    where: { fullName: repositoryFullName },
    select: { fullName: true, private: true, installationId: true },
  });
  if (!repository) return NextResponse.json({ checked: false, reason: "not_registered", hits: [] });
  if (repository.private) return NextResponse.json({ checked: false, reason: "private", hits: [] });

  try {
    const result = await inspectCommitPatch(
      { fullName: repository.fullName, installationId: repository.installationId },
      raw,
      mode,
    );
    return NextResponse.json({ checked: true, ...result }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error("[POST /api/dispatch/privacy/inspect-commits] 照合に失敗しました", repositoryFullName, error);
    return NextResponse.json({ error: "inspect_failed" }, { status: 500 });
  }
}
