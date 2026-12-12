import { NextResponse, type NextRequest } from "next/server";

import { requireUserId } from "@/lib/auth-user";
import { db } from "@/lib/db";
import { previewModeGuard } from "@/lib/preview-mode";
import { clampAutoPublishNumber } from "@/lib/publish-flow/auto-start";
import { AUTO_PUBLISH_SELECT, toAutoPublishSettings } from "@/lib/publish-flow/auto-settings";
import type { AutoPublishSettings } from "@/lib/publish-flow/auto-start";

/**
 * 条件付きの自動公開（#6229）の共通設定。歯車の設定「自動化」から読み書きする。
 *
 * **ONにした人が、その後に自動で開始する公開の承認者になる**（`Publication.startedByUserId`）。
 * そのため、OFF→ONの切り替えでだけ`autoPublishEnabledByUserId`・`autoPublishEnabledAt`を書き換え、
 * 条件だけの変更では承認者を変えない。OFFにしたら両方を消す（進行中の自動公開はmainへのマージ前に止まる）
 */
async function toResponse(settings: AutoPublishSettings) {
  const user = settings.enabledByUserId
    ? await db.user.findUnique({ where: { id: settings.enabledByUserId }, select: { name: true, githubLogin: true } })
    : null;
  return {
    enabled: settings.enabled,
    minPending: settings.minPending,
    maxWaitHours: settings.maxWaitHours,
    idleMinutes: settings.idleMinutes,
    requireNoWork: settings.requireNoWork,
    featureTrigger: settings.featureTrigger,
    stallMinutes: settings.stallMinutes,
    maxFiveHourUsagePercent: settings.maxFiveHourUsagePercent,
    maxWeeklyUsagePercent: settings.maxWeeklyUsagePercent,
    enabledBy: settings.enabledByUserId ? (user?.githubLogin ?? user?.name ?? "不明なユーザー") : null,
    enabledAt: settings.enabledAt?.toISOString() ?? null,
  };
}

export async function GET() {
  const userId = await requireUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const row = await db.appSetting.findUnique({ where: { id: 1 }, select: AUTO_PUBLISH_SELECT });
  return NextResponse.json(await toResponse(toAutoPublishSettings(row)), { headers: { "Cache-Control": "no-store" } });
}

export async function PATCH(request: NextRequest) {
  const guard = previewModeGuard();
  if (guard) return guard;
  const userId = await requireUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const payload = await request.json().catch(() => null);
  const body: Record<string, unknown> = payload !== null && typeof payload === "object" ? payload : {};

  const data: Record<string, unknown> = {};
  if ("enabled" in body) {
    if (typeof body.enabled !== "boolean") return NextResponse.json({ error: "invalid_request" }, { status: 400 });
    const current = await db.appSetting.findUnique({ where: { id: 1 }, select: { autoPublishEnabled: true } });
    if (body.enabled && !current?.autoPublishEnabled) {
      Object.assign(data, { autoPublishEnabled: true, autoPublishEnabledByUserId: userId, autoPublishEnabledAt: new Date() });
    } else if (!body.enabled) {
      Object.assign(data, { autoPublishEnabled: false, autoPublishEnabledByUserId: null, autoPublishEnabledAt: null });
    }
  }
  for (const [key, column] of [
    ["minPending", "autoPublishMinPending"],
    ["maxWaitHours", "autoPublishMaxWaitHours"],
    ["idleMinutes", "autoPublishIdleMinutes"],
    ["stallMinutes", "autoPublishStallMinutes"],
    ["maxFiveHourUsagePercent", "autoPublishMaxFiveHourPercent"],
    ["maxWeeklyUsagePercent", "autoPublishMaxWeeklyPercent"],
  ] as const) {
    if (!(key in body)) continue;
    const value = clampAutoPublishNumber(key, body[key]);
    if (value === null) return NextResponse.json({ error: "invalid_request" }, { status: 400 });
    data[column] = value;
  }
  if ("requireNoWork" in body) {
    if (typeof body.requireNoWork !== "boolean") return NextResponse.json({ error: "invalid_request" }, { status: 400 });
    data.autoPublishRequireNoWork = body.requireNoWork;
  }
  if ("featureTrigger" in body) {
    if (typeof body.featureTrigger !== "boolean") return NextResponse.json({ error: "invalid_request" }, { status: 400 });
    data.autoPublishFeatureTrigger = body.featureTrigger;
  }
  if (Object.keys(data).length === 0 && !("enabled" in body)) {
    return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  }

  const updated = await db.appSetting.upsert({ where: { id: 1 }, create: { id: 1, ...data }, update: data, select: AUTO_PUBLISH_SELECT });
  return NextResponse.json(await toResponse(toAutoPublishSettings(updated)));
}
