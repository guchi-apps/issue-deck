-- 自動公開の開始をAIの使用率で見送る（#6278）
ALTER TABLE `AppSetting`
    ADD COLUMN `autoPublishMaxFiveHourPercent` INTEGER NOT NULL DEFAULT 80,
    ADD COLUMN `autoPublishMaxWeeklyPercent` INTEGER NOT NULL DEFAULT 90;
