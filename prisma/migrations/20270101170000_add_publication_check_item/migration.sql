-- 公開後の確認チェックリスト（#6815）
CREATE TABLE `PublicationCheckItem` (
    `id` VARCHAR(191) NOT NULL,
    `publicationId` VARCHAR(191) NOT NULL,
    `itemKey` VARCHAR(64) NOT NULL,
    `source` VARCHAR(32) NOT NULL,
    `candidateKey` VARCHAR(81) NULL,
    `title` VARCHAR(255) NOT NULL,
    `detail` TEXT NOT NULL,
    `status` VARCHAR(24) NOT NULL DEFAULT 'pending',
    `checkedBy` VARCHAR(16) NULL,
    `evidence` TEXT NULL,
    `autoCheckNote` TEXT NULL,
    `autoCheckedAt` DATETIME(3) NULL,
    `resolvedAt` DATETIME(3) NULL,
    `resolvedByUserId` VARCHAR(40) NULL,
    `linkedIssueNumber` INTEGER NULL,
    `linkedIssueUrl` VARCHAR(500) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `PublicationCheckItem_status_idx`(`status`),
    INDEX `PublicationCheckItem_publicationId_status_idx`(`publicationId`, `status`),
    UNIQUE INDEX `PublicationCheckItem_publicationId_itemKey_key`(`publicationId`, `itemKey`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `PublicationCheckItem` ADD CONSTRAINT `PublicationCheckItem_publicationId_fkey` FOREIGN KEY (`publicationId`) REFERENCES `Publication`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
