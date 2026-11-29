-- 新方式の公開の起票・変更の除外・競合解消（#5714）
ALTER TABLE `PublicationFix` ADD COLUMN `mode` VARCHAR(16) NOT NULL DEFAULT 'fix',
    ADD COLUMN `commits` TEXT NULL;

CREATE TABLE `PublicationTask` (
    `id` VARCHAR(191) NOT NULL,
    `publicationId` VARCHAR(191) NOT NULL,
    `kind` VARCHAR(24) NOT NULL,
    `issueNumber` INTEGER NOT NULL,
    `title` VARCHAR(255) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `PublicationTask_publicationId_issueNumber_key`(`publicationId`, `issueNumber`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `PublicationTask` ADD CONSTRAINT `PublicationTask_publicationId_fkey` FOREIGN KEY (`publicationId`) REFERENCES `Publication`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
