import { NextResponse, type NextRequest } from "next/server";

import { requireUserId } from "@/lib/auth-user";
import { db } from "@/lib/db";
import { withGithubApiFeature } from "@/lib/github/api-usage";
import { enqueueIosWidgetSnapshot } from "@/lib/ios-widget-snapshot-jobs";
import { IOS_EXTENSION_REPOSITORY_NAMES } from "@/lib/ios-extensions";

/**
 * 1つのアプリのウィジェットを、Macで実際に描画して取り込む（#6025）。画面のボタンを押したときだけ呼ぶ。
 * ここではジョブを積むだけで、描画と画像の保存はpoller側（`IOS_WIDGET_SNAPSHOT`）が行う
 */
export function POST(request: NextRequest) {
  return withGithubApiFeature("ios_extensions", () => handlePOST(request));
}

async function handlePOST(request: NextRequest) {
  const userId = await requireUserId();
  if (!userId) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const payload = await request.json().catch(() => null);
  const repositoryFullName: unknown = payload?.repositoryFullName;
  if (typeof repositoryFullName !== "string") {
    return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  }

  const repository = (IOS_EXTENSION_REPOSITORY_NAMES as readonly string[]).includes(repositoryFullName)
    ? await db.repository.findFirst({
        where: {
          fullName: repositoryFullName,
          archived: false,
          installation: { userInstallations: { some: { userId } } },
        },
        include: { installation: true },
      })
    : null;
  if (!repository) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  try {
    const result = await enqueueIosWidgetSnapshot({ repository, requestedByUserId: userId });
    if (!result.ok) {
      return NextResponse.json({ error: result.error, message: result.message }, { status: result.status });
    }
    return NextResponse.json({ run: result.run });
  } catch (error) {
    console.error(`[POST /api/repositories/ios-extensions/snapshots] ${repositoryFullName}:`, error);
    return NextResponse.json({ error: "enqueue_failed", message: "描画を依頼できませんでした" }, { status: 500 });
  }
}
