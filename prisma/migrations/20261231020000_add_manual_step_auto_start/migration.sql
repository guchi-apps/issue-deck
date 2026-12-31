-- AlterTable
ALTER TABLE `AppSetting` ADD COLUMN `manualStepAutoStartEnabled` BOOLEAN NOT NULL DEFAULT true,
    ADD COLUMN `manualStepAutoStartSweptAt` DATETIME(3) NULL;

-- AlterTable
ALTER TABLE `DispatchHost` ADD COLUMN `manualStepApprovalCapable` BOOLEAN NULL;

-- CreateTable
CREATE TABLE `ManualStepAutoStart` (
    `id` VARCHAR(191) NOT NULL,
    `repositoryFullName` VARCHAR(191) NOT NULL,
    `issueNumber` INTEGER NOT NULL,
    `status` ENUM('PENDING', 'STARTING', 'STARTED', 'BLOCKED', 'GAVE_UP') NOT NULL DEFAULT 'PENDING',
    `attempts` INTEGER NOT NULL DEFAULT 0,
    `jobId` VARCHAR(191) NULL,
    `message` TEXT NULL,
    `startedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `ManualStepAutoStart_status_idx`(`status`),
    UNIQUE INDEX `ManualStepAutoStart_repositoryFullName_issueNumber_key`(`repositoryFullName`, `issueNumber`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ManualStepCommandApproval` (
    `id` VARCHAR(191) NOT NULL,
    `repositoryFullName` VARCHAR(191) NOT NULL,
    `issueNumber` INTEGER NOT NULL,
    `hostName` VARCHAR(191) NULL,
    `toolName` VARCHAR(191) NOT NULL,
    `command` MEDIUMTEXT NOT NULL,
    `description` TEXT NULL,
    `cwd` TEXT NULL,
    `target` VARCHAR(191) NOT NULL,
    `impact` TEXT NOT NULL,
    `status` ENUM('WAITING', 'APPROVED', 'REJECTED', 'EXPIRED') NOT NULL DEFAULT 'WAITING',
    `decidedByUserId` VARCHAR(191) NULL,
    `decidedAt` DATETIME(3) NULL,
    `expiresAt` DATETIME(3) NOT NULL,
    `lastPolledAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `deliveredAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `ManualStepCommandApproval_repositoryFullName_issueNumber_idx`(`repositoryFullName`, `issueNumber`),
    INDEX `ManualStepCommandApproval_status_expiresAt_idx`(`status`, `expiresAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

