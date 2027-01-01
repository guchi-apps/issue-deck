ALTER TABLE `DispatchHost` ADD COLUMN `geminiCapable` BOOLEAN NULL;
ALTER TABLE `DispatchSession` ADD COLUMN `agent` VARCHAR(191) NULL;
ALTER TABLE `AppSetting` ADD COLUMN `geminiDispatchPauseReason` VARCHAR(191) NULL;
