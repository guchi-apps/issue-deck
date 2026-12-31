-- 依存待ちの「日時を決めて待つ」（#6730）
ALTER TABLE `SessionDependencyWait` ADD COLUMN `scheduledAt` DATETIME(3) NULL,
    ADD COLUMN `scheduledAction` VARCHAR(16) NULL;
