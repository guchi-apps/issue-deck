-- 本番へ公開した版の記録（#6073）
CREATE TABLE `ProductionRelease` (
    `id` VARCHAR(191) NOT NULL,
    `repositoryFullName` VARCHAR(191) NOT NULL,
    `tagName` VARCHAR(64) NOT NULL,
    `publishedAt` DATETIME(3) NOT NULL,
    `recordedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `ProductionRelease_publishedAt_idx`(`publishedAt`),
    UNIQUE INDEX `ProductionRelease_repositoryFullName_tagName_key`(`repositoryFullName`, `tagName`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
