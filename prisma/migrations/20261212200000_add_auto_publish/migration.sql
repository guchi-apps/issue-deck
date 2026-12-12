-- 条件付きの自動公開（#6229）
ALTER TABLE `AppSetting`
    ADD COLUMN `autoPublishEnabled` BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN `autoPublishMinPending` INTEGER NOT NULL DEFAULT 5,
    ADD COLUMN `autoPublishMaxWaitHours` INTEGER NOT NULL DEFAULT 24,
    ADD COLUMN `autoPublishIdleHours` INTEGER NOT NULL DEFAULT 3,
    ADD COLUMN `autoPublishRequireNoWork` BOOLEAN NOT NULL DEFAULT true,
    ADD COLUMN `autoPublishEnabledByUserId` VARCHAR(40) NULL,
    ADD COLUMN `autoPublishEnabledAt` DATETIME(3) NULL;

ALTER TABLE `PublishFlowSetting`
    ADD COLUMN `autoLastSweepAt` DATETIME(3) NULL,
    ADD COLUMN `autoLastTriedSha` VARCHAR(40) NULL,
    ADD COLUMN `autoLastResult` JSON NULL;

ALTER TABLE `Publication`
    ADD COLUMN `autoTrigger` JSON NULL;
