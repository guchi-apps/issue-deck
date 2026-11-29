-- AlterTable
ALTER TABLE `AppSetting`
  ADD COLUMN `releaseReviewAgent` VARCHAR(191) NOT NULL DEFAULT 'inherit',
  ADD COLUMN `releaseReviewClaudeModel` VARCHAR(191) NOT NULL DEFAULT 'sonnet',
  ADD COLUMN `releaseReviewCodexModel` VARCHAR(191) NOT NULL DEFAULT 'gpt-6.1-terra',
  ADD COLUMN `releaseReviewHost` VARCHAR(191) NOT NULL DEFAULT 'auto',
  ADD COLUMN `releaseReviewHostFallback` BOOLEAN NOT NULL DEFAULT true;
