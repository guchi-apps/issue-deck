-- iOSウィジェットの中身の見本図（#6014）
CREATE TABLE `IosWidgetPreview` (
    `id` VARCHAR(191) NOT NULL,
    `repositoryId` VARCHAR(191) NOT NULL,
    `featureHash` CHAR(64) NOT NULL,
    `sourceHash` CHAR(64) NOT NULL,
    `preview` JSON NOT NULL,
    `generatedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `IosWidgetPreview_repositoryId_featureHash_key`(`repositoryId`, `featureHash`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `IosWidgetPreview` ADD CONSTRAINT `IosWidgetPreview_repositoryId_fkey` FOREIGN KEY (`repositoryId`) REFERENCES `Repository`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
