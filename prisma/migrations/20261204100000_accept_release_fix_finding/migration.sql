-- AlterTable
ALTER TABLE `ReleaseFixFinding` ADD COLUMN `acceptedAt` DATETIME(3) NULL,
    ADD COLUMN `acceptedBy` VARCHAR(191) NULL,
    ADD COLUMN `acceptedReason` TEXT NULL,
    ADD COLUMN `checkId` VARCHAR(64) NULL;
