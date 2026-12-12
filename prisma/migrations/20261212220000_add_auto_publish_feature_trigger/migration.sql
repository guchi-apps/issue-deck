-- 自動公開の開始条件をPRの内容で分ける（#6252）
ALTER TABLE `AppSetting`
    ADD COLUMN `autoPublishFeatureTrigger` BOOLEAN NOT NULL DEFAULT true,
    ADD COLUMN `autoPublishStallHours` INTEGER NOT NULL DEFAULT 1;
