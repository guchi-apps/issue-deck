-- 公開リポジトリの新着コミットの点検（#6219）。

-- AlterTable
ALTER TABLE `AppSetting` ADD COLUMN `privacyCommitWatchRanAt` DATETIME(3) NULL;

-- CreateTable
CREATE TABLE `PrivacyCommitWatch` (
    `id` VARCHAR(191) NOT NULL,
    `repositoryFullName` VARCHAR(255) NOT NULL,
    `branch` VARCHAR(255) NOT NULL,
    `sha` VARCHAR(64) NOT NULL,
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `PrivacyCommitWatch_repositoryFullName_branch_key`(`repositoryFullName`, `branch`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `PrivacyScannedCommit` (
    `id` VARCHAR(191) NOT NULL,
    `repositoryFullName` VARCHAR(255) NOT NULL,
    `sha` VARCHAR(64) NOT NULL,
    `scannedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `PrivacyScannedCommit_scannedAt_idx`(`scannedAt`),
    UNIQUE INDEX `PrivacyScannedCommit_repositoryFullName_sha_key`(`repositoryFullName`, `sha`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
