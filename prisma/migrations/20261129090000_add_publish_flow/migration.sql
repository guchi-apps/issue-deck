-- CreateTable
CREATE TABLE `PublishFlowSetting` (
    `repositoryFullName` VARCHAR(191) NOT NULL,
    `enabled` BOOLEAN NOT NULL DEFAULT false,
    `updatedByUserId` VARCHAR(40) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    PRIMARY KEY (`repositoryFullName`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `Publication` (
    `id` VARCHAR(191) NOT NULL,
    `repositoryFullName` VARCHAR(191) NOT NULL,
    `sequence` INTEGER NOT NULL,
    `status` VARCHAR(16) NOT NULL,
    `step` VARCHAR(16) NOT NULL,
    `activeKey` VARCHAR(191) NULL,
    `branch` VARCHAR(191) NOT NULL,
    `frozenSha` VARCHAR(40) NOT NULL,
    `baseSha` VARCHAR(40) NULL,
    `headSha` VARCHAR(40) NULL,
    `checkedSha` VARCHAR(40) NULL,
    `pullRequestNumber` INTEGER NULL,
    `version` VARCHAR(32) NULL,
    `mergeSha` VARCHAR(40) NULL,
    `contents` JSON NULL,
    `startedByUserId` VARCHAR(40) NOT NULL,
    `confirmedIssues` VARCHAR(512) NULL,
    `reason` TEXT NULL,
    `reasonKind` VARCHAR(24) NULL,
    `versionRequestedSha` VARCHAR(40) NULL,
    `versionRequestedAt` DATETIME(3) NULL,
    `lockedUntil` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,
    `finishedAt` DATETIME(3) NULL,

    UNIQUE INDEX `Publication_activeKey_key`(`activeKey`),
    INDEX `Publication_status_idx`(`status`),
    UNIQUE INDEX `Publication_repositoryFullName_sequence_key`(`repositoryFullName`, `sequence`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `PublicationCheck` (
    `id` VARCHAR(191) NOT NULL,
    `publicationId` VARCHAR(191) NOT NULL,
    `headSha` VARCHAR(40) NOT NULL,
    `baseSha` VARCHAR(40) NOT NULL,
    `kind` VARCHAR(24) NOT NULL,
    `state` VARCHAR(16) NOT NULL,
    `message` TEXT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `PublicationCheck_publicationId_headSha_baseSha_kind_key`(`publicationId`, `headSha`, `baseSha`, `kind`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `PublicationEvent` (
    `id` VARCHAR(191) NOT NULL,
    `publicationId` VARCHAR(191) NOT NULL,
    `type` VARCHAR(40) NOT NULL,
    `message` TEXT NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `PublicationEvent_publicationId_createdAt_idx`(`publicationId`, `createdAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `PublicationCheck` ADD CONSTRAINT `PublicationCheck_publicationId_fkey` FOREIGN KEY (`publicationId`) REFERENCES `Publication`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `PublicationEvent` ADD CONSTRAINT `PublicationEvent_publicationId_fkey` FOREIGN KEY (`publicationId`) REFERENCES `Publication`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

