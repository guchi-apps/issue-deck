import type { ReleaseFixSeries } from "@prisma/client";

import { parseClaudeLocalModel, parseCodexLocalModel, resolveAiExecutionAgent } from "@/lib/app-settings";
import { db } from "@/lib/db";
import { enqueueDispatchJob } from "@/lib/dispatch/jobs";

/** 修正Issueの実装を、既定のエージェント・モデルでこのホストへ積む */
export async function enqueueFixImplementation(
  series: Pick<ReleaseFixSeries, "repositoryFullName" | "issueNumber" | "createdByUserId">,
  hostName: string,
) {
  const setting = await db.appSetting.findUnique({
    where: { id: 1 },
    select: { defaultDispatchAgent: true, aiExecutionProvider: true, claudeLocalModel: true, codexModel: true },
  });
  return enqueueDispatchJob({
    repositoryFullName: series.repositoryFullName,
    issueNumber: series.issueNumber,
    hostName,
    agent: resolveAiExecutionAgent(setting?.defaultDispatchAgent, setting?.aiExecutionProvider),
    claudeModel: parseClaudeLocalModel(setting?.claudeLocalModel),
    codexModel: parseCodexLocalModel(setting?.codexModel),
    requestedByUserId: series.createdByUserId,
  });
}
