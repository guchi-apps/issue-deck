-- 共有トークンの使用状況チェックの結果（#6294）。
CREATE TABLE `SharedTokenInspection` (
    `sharedTokenId` VARCHAR(191) NOT NULL,
    `references` JSON NOT NULL,
    `incompleteReason` TEXT NULL,
    `purpose` TEXT NULL,
    `checkedAt` DATETIME(3) NOT NULL,

    PRIMARY KEY (`sharedTokenId`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `SharedTokenInspection` ADD CONSTRAINT `SharedTokenInspection_sharedTokenId_fkey` FOREIGN KEY (`sharedTokenId`) REFERENCES `SharedToken`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
