-- CreateTable
-- 公開リポジトリへ載せたくない語（#6212）。語は暗号化して保存し、画面には伏せ字だけを出す。
CREATE TABLE `PrivacyTerm` (
    `id` VARCHAR(191) NOT NULL,
    `encryptedValue` TEXT NOT NULL,
    `maskedValue` VARCHAR(100) NOT NULL,
    `category` VARCHAR(32) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
-- 公開リポジトリのIssue・コメントで見つかった該当（#6212）。GitHubへは何も書かない。
CREATE TABLE `PrivacyFinding` (
    `id` VARCHAR(191) NOT NULL,
    `repositoryFullName` VARCHAR(255) NOT NULL,
    `issueNumber` INTEGER NOT NULL,
    `commentId` VARCHAR(32) NOT NULL DEFAULT '',
    `htmlUrl` VARCHAR(500) NOT NULL,
    `contentHash` VARCHAR(64) NOT NULL,
    `termMatches` JSON NOT NULL,
    `aiProbability` DOUBLE NULL,
    `status` VARCHAR(16) NOT NULL DEFAULT 'open',
    `source` VARCHAR(16) NOT NULL,
    `detectedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,
    `dismissedAt` DATETIME(3) NULL,

    INDEX `PrivacyFinding_status_detectedAt_idx`(`status`, `detectedAt`),
    UNIQUE INDEX `PrivacyFinding_repositoryFullName_issueNumber_commentId_key`(`repositoryFullName`, `issueNumber`, `commentId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
