-- 手作業セッションが、これから行う操作を一覧にしてまとめて承認を取る（#6760）
ALTER TABLE `ManualStepCommandApproval` ADD COLUMN `sessionId` VARCHAR(64) NULL;

CREATE TABLE `ManualStepCommandPlanItem` (
    `id` VARCHAR(191) NOT NULL,
    `approvalId` VARCHAR(191) NOT NULL,
    `position` INTEGER NOT NULL,
    `title` TEXT NOT NULL,
    `condition` TEXT NULL,
    `undo` TEXT NULL,
    `command` MEDIUMTEXT NOT NULL,
    `target` VARCHAR(191) NOT NULL,
    `impact` TEXT NOT NULL,
    `maxUses` INTEGER NOT NULL,
    `uses` INTEGER NOT NULL DEFAULT 0,
    `lastUsedAt` DATETIME(3) NULL,
    `approved` BOOLEAN NOT NULL DEFAULT false,

    INDEX `ManualStepCommandPlanItem_approvalId_position_idx`(`approvalId`, `position`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `ManualStepCommandPlanItem` ADD CONSTRAINT `ManualStepCommandPlanItem_approvalId_fkey` FOREIGN KEY (`approvalId`) REFERENCES `ManualStepCommandApproval`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
