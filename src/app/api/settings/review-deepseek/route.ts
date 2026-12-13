import { NextResponse, type NextRequest } from "next/server";

import { requireUserId } from "@/lib/auth-user";
import { readDeepSeekBalance } from "@/lib/claude/deepseek";
import { db } from "@/lib/db";
import {
  parseReviewDeepSeekModelSetting,
  parseReviewDeepSeekTargets,
  readReviewDeepSeekSetting,
  serializeReviewDeepSeekTargets,
} from "@/lib/review-deepseek";

/**
 * 公開リポジトリのレビューをDeepSeekで実行する設定（#6290）。画面のカードから読み書きする口。
 * ジョブを積む側はDBを直接読む（`review-deepseek-server.ts`）。部分更新で、省略した項目は変えない。
 *
 * GETはAPIキーの登録状態と残高も返す（`readDeepSeekBalance`。取得できなければ`isAvailable: null`）。
 */
const SETTING_SELECT = { reviewDeepSeekModel: true, reviewDeepSeekTargets: true } as const;

async function buildResponse(row: { reviewDeepSeekModel?: unknown; reviewDeepSeekTargets?: unknown } | null) {
  return { ...readReviewDeepSeekSetting(row), balance: await readDeepSeekBalance() };
}

export async function GET() {
  const userId = await requireUserId();
  if (!userId) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const row = await db.appSetting.findUnique({ where: { id: 1 }, select: SETTING_SELECT });
  return NextResponse.json(await buildResponse(row));
}

export async function PATCH(request: NextRequest) {
  const userId = await requireUserId();
  if (!userId) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const payload = await request.json().catch(() => null);
  const body: Record<string, unknown> = payload !== null && typeof payload === "object" ? payload : {};
  const data: { reviewDeepSeekModel?: string; reviewDeepSeekTargets?: string } = {};

  if ("model" in body) {
    const model = parseReviewDeepSeekModelSetting(body.model);
    if (model === null) return NextResponse.json({ error: "invalid_request", field: "model" }, { status: 400 });
    data.reviewDeepSeekModel = model;
  }
  if ("targets" in body) {
    // 文字列（カンマ区切り）は受け取らない。画面は配列で送る
    const targets = Array.isArray(body.targets) ? parseReviewDeepSeekTargets(body.targets) : null;
    if (targets === null) return NextResponse.json({ error: "invalid_request", field: "targets" }, { status: 400 });
    data.reviewDeepSeekTargets = serializeReviewDeepSeekTargets(targets);
  }
  if (Object.keys(data).length === 0) {
    return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  }

  const updated = await db.appSetting.upsert({
    where: { id: 1 },
    create: { id: 1, ...data },
    update: data,
    select: SETTING_SELECT,
  });
  return NextResponse.json(await buildResponse(updated));
}
