/** 自動公開（#6229）の共通設定の読み出し。保存は`/api/settings/auto-publish` */
import { db } from "@/lib/db";
import type { AutoPublishSettings } from "@/lib/publish-flow/auto-start";

export const AUTO_PUBLISH_DEFAULTS: AutoPublishSettings = {
  enabled: false,
  minPending: 5,
  maxWaitHours: 24,
  idleMinutes: 180,
  requireNoWork: true,
  featureTrigger: true,
  stallMinutes: 60,
  enabledByUserId: null,
  enabledAt: null,
};

export const AUTO_PUBLISH_SELECT = {
  autoPublishEnabled: true,
  autoPublishMinPending: true,
  autoPublishMaxWaitHours: true,
  autoPublishIdleMinutes: true,
  autoPublishRequireNoWork: true,
  autoPublishFeatureTrigger: true,
  autoPublishStallMinutes: true,
  autoPublishEnabledByUserId: true,
  autoPublishEnabledAt: true,
} as const;

type Row = {
  autoPublishEnabled: boolean;
  autoPublishMinPending: number;
  autoPublishMaxWaitHours: number;
  autoPublishIdleMinutes: number;
  autoPublishRequireNoWork: boolean;
  autoPublishFeatureTrigger: boolean;
  autoPublishStallMinutes: number;
  autoPublishEnabledByUserId: string | null;
  autoPublishEnabledAt: Date | null;
};

export function toAutoPublishSettings(row: Row | null): AutoPublishSettings {
  if (!row) return AUTO_PUBLISH_DEFAULTS;
  return {
    enabled: row.autoPublishEnabled,
    minPending: row.autoPublishMinPending,
    maxWaitHours: row.autoPublishMaxWaitHours,
    idleMinutes: row.autoPublishIdleMinutes,
    requireNoWork: row.autoPublishRequireNoWork,
    featureTrigger: row.autoPublishFeatureTrigger,
    stallMinutes: row.autoPublishStallMinutes,
    enabledByUserId: row.autoPublishEnabledByUserId,
    enabledAt: row.autoPublishEnabledAt,
  };
}

export async function readAutoPublishSettings(): Promise<AutoPublishSettings> {
  return toAutoPublishSettings(await db.appSetting.findUnique({ where: { id: 1 }, select: AUTO_PUBLISH_SELECT }));
}
