-- CreateTable
-- コミットで見つかった伏せたい語（#6213）。キーにSHAを含めず、作り直したコミットでも「問題なし」が効く。
CREATE TABLE `PrivacyCommitFinding` (
    `id` VARCHAR(191) NOT NULL,
    `repositoryFullName` VARCHAR(255) NOT NULL,
    `findingKey` VARCHAR(64) NOT NULL,
    `commitSha` VARCHAR(64) NOT NULL,
    `location` VARCHAR(1000) NOT NULL,
    `line` INTEGER NOT NULL,
    `termId` VARCHAR(191) NOT NULL,
    `category` VARCHAR(32) NOT NULL,
    `excerpt` TEXT NOT NULL,
    `status` VARCHAR(16) NOT NULL DEFAULT 'open',
    `source` VARCHAR(16) NOT NULL,
    `detectedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,
    `dismissedAt` DATETIME(3) NULL,

    INDEX `PrivacyCommitFinding_status_detectedAt_idx`(`status`, `detectedAt`),
    UNIQUE INDEX `PrivacyCommitFinding_repositoryFullName_findingKey_key`(`repositoryFullName`, `findingKey`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
