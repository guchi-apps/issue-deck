import { NextResponse, type NextRequest } from "next/server";

import { parseClaudeLocalModel, parseCodexLocalModel } from "@/lib/app-settings";
import { requireUserId } from "@/lib/auth-user";
import { db } from "@/lib/db";
import { isDispatchHostOnline } from "@/lib/dispatch/dispatch-job";
import { formatDispatchHostName, sortDispatchHosts } from "@/lib/dispatch/host-label";
import { describeReleaseReviewAssignee, resolveReleaseReviewAssignee } from "@/lib/release-review-assignee";
import {
  parseReleaseReviewAgent,
  parseReleaseReviewHost,
  readReleaseReviewTarget,
} from "@/lib/release-review-execution";

/**
 * 本番レビュー（統合検証・全体レビュー）の担当と実行ホストの設定（#5721）。画面の設定カードから読み書きする口。
 * 読む側（ジョブを積む処理）はDBを直接読む。部分更新で、省略した項目は変えない。
 *
 * GETは選択肢に出すホスト（統合検証か全体レビューができると申告したことのあるホスト）と、その状態も返す。
 */
const SETTING_SELECT = {
  appAiModelReasoning: true,
  aiExecutionProvider: true,
  releaseReviewAgent: true,
  releaseReviewClaudeModel: true,
  releaseReviewCodexModel: true,
  releaseReviewHost: true,
  releaseReviewHostFallback: true,
} as const;

type SettingRow = Partial<Record<keyof typeof SETTING_SELECT, unknown>> | null;

async function buildResponse(setting: SettingRow) {
  const now = new Date();
  const hosts = await db.dispatchHost.findMany({
    where: { OR: [{ releaseVerifyCapable: true }, { releaseReviewCapable: true }] },
    // ジョブを積む側と同じ順（名前順→表示順）に並べる。実効ホストの表示が先頭を選ぶため
    orderBy: { name: "asc" },
    select: { name: true, lastSeenAt: true, releaseVerifyCapable: true, releaseReviewCapable: true, codexCapable: true },
  });
  const assignee = resolveReleaseReviewAssignee(setting);
  return {
    ...readReleaseReviewTarget(setting),
    // 「アプリ内AI（推論）に従う」のときの担当。明示したときは実際の担当と同じになる
    inheritedAssignee: describeReleaseReviewAssignee(
      resolveReleaseReviewAssignee({
        appAiModelReasoning: setting?.appAiModelReasoning,
        aiExecutionProvider: setting?.aiExecutionProvider,
      }),
    ),
    effectiveAssignee: describeReleaseReviewAssignee(assignee),
    effectiveAgent: assignee.agent,
    hosts: sortDispatchHosts(hosts).map((host) => ({
      name: host.name,
      label: formatDispatchHostName(host.name),
      online: isDispatchHostOnline(host.lastSeenAt, now),
      verify: host.releaseVerifyCapable === true,
      review: host.releaseReviewCapable === true,
      codex: host.codexCapable === true,
    })),
  };
}

export async function GET() {
  const userId = await requireUserId();
  if (!userId) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const setting = await db.appSetting.findUnique({ where: { id: 1 }, select: SETTING_SELECT });
  return NextResponse.json(await buildResponse(setting));
}

export async function PATCH(request: NextRequest) {
  const userId = await requireUserId();
  if (!userId) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const payload = await request.json().catch(() => null);
  const body: Record<string, unknown> = payload !== null && typeof payload === "object" ? payload : {};

  const data: {
    releaseReviewAgent?: string;
    releaseReviewClaudeModel?: string;
    releaseReviewCodexModel?: string;
    releaseReviewHost?: string;
    releaseReviewHostFallback?: boolean;
  } = {};
  const fields: [string, (value: unknown) => unknown, keyof typeof data][] = [
    ["agent", parseReleaseReviewAgent, "releaseReviewAgent"],
    ["claudeModel", parseClaudeLocalModel, "releaseReviewClaudeModel"],
    ["codexModel", parseCodexLocalModel, "releaseReviewCodexModel"],
    ["host", parseReleaseReviewHost, "releaseReviewHost"],
    ["hostFallback", (value) => (typeof value === "boolean" ? value : null), "releaseReviewHostFallback"],
  ];
  for (const [key, parse, column] of fields) {
    if (!(key in body)) continue;
    const parsed = parse(body[key]);
    if (parsed === null) {
      return NextResponse.json({ error: "invalid_request", field: key }, { status: 400 });
    }
    (data as Record<string, unknown>)[column] = parsed;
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
