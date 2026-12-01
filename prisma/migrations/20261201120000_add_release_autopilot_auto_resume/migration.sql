-- AlterTable
ALTER TABLE `ReleaseCandidate` ADD COLUMN `autoPublishResumedAt` DATETIME(3) NULL,
    ADD COLUMN `autoPublishStoppedHeadSha` VARCHAR(64) NULL,
    ADD COLUMN `autoPublishStoppedBaseSha` VARCHAR(64) NULL;
