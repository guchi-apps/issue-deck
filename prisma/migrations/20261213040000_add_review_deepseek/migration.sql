-- AlterTable
ALTER TABLE `AppSetting` ADD COLUMN `reviewDeepSeekModel` VARCHAR(191) NOT NULL DEFAULT 'off',
    ADD COLUMN `reviewDeepSeekTargets` VARCHAR(191) NOT NULL DEFAULT 'plan_review,code_review';

-- AlterTable
ALTER TABLE `DispatchJob` ADD COLUMN `deepSeekModel` VARCHAR(32) NULL;
