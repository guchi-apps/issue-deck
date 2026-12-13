-- AlterTable
ALTER TABLE `SessionUsage` ADD COLUMN `releaseRepository` VARCHAR(191) NULL,
    ADD COLUMN `releaseSequence` INTEGER NULL;
