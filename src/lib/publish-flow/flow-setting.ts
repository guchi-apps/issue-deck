/** 新方式の公開フロー（#5713）の切り替えと、旧方式の入口の排他 */
import { NextResponse } from "next/server";

import { db } from "@/lib/db";
import { PUBLISH_FLOW_ENABLED_MESSAGE, supportsPublishFlow } from "@/lib/publish-flow/branch";

export async function isPublishFlowEnabled(repositoryFullName: string): Promise<boolean> {
  if (!supportsPublishFlow(repositoryFullName)) return false;
  const row = await db.publishFlowSetting.findUnique({ where: { repositoryFullName }, select: { enabled: true } });
  return row?.enabled === true;
}

/** 新方式を使うリポジトリでは、旧方式の開始を拒む。使わないならnull */
export async function legacyReleaseRefusal(repositoryFullName: string): Promise<NextResponse | null> {
  if (!(await isPublishFlowEnabled(repositoryFullName))) return null;
  return NextResponse.json({ error: "publish_flow_enabled", message: PUBLISH_FLOW_ENABLED_MESSAGE }, { status: 409 });
}

/** このPRが進行中の公開のものか。手動マージを拒むために使う */
export async function isActivePublicationPullRequest(repositoryFullName: string, pullRequestNumber: number): Promise<boolean> {
  if (!supportsPublishFlow(repositoryFullName)) return false;
  const row = await db.publication.findFirst({
    where: { activeKey: repositoryFullName, pullRequestNumber },
    select: { id: true },
  });
  return row !== null;
}
