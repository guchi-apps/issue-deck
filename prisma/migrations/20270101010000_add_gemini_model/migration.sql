-- AlterTable
ALTER TABLE `DispatchJob` ADD COLUMN `geminiModel` VARCHAR(191) NULL;

-- AlterTable
ALTER TABLE `NightlyRunEntry` ADD COLUMN `geminiModel` VARCHAR(191) NULL;
